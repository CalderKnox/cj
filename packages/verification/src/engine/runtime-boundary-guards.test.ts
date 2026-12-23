import process from "node:process";
import { setImmediate as yieldImmediate } from "node:timers/promises";

import { DEFAULT_LIMITS, createSandbox, resolveConfig } from "@cj/engine";
import type { JsonObject } from "@cj/engine/hash.js";
import { createQuickJSSandbox } from "@cj/engine/quickjs-sandbox.js";
import { safeDump } from "@cj/engine/runtime/dump.js";
import {
  normalizeDrainPayload,
  normalizeLogs,
  normalizeResultPayload,
} from "@cj/engine/runtime/normalize.js";
import { describeThrown, sanitizeMessage } from "@cj/engine/runtime/result.js";
import { decodeValue, describeValue } from "@cj/engine/runtime/serialize.js";
import type { DecodedValue } from "@cj/engine/runtime/serialize.js";
import { browserScriptUrl } from "@cj/engine/shim/environment.js";
import { describe, expect, it } from "vitest";

import { recordOf, withSandbox } from "./sandbox-fixture.js";

const FALLBACK_URL = "https://example.com/";

function malformedPayloads() {
  return [
    ["null", null],
    ["array", []],
    ["missing node", { truncated: false }],
    ["malformed node", { node: null, truncated: false }],
    ["node without a string type", { node: { type: 7 }, truncated: false }],
    [
      "non-boolean truncated marker",
      { node: { type: "undefined" }, truncated: "false" },
    ],
  ] as const;
}

function malformedLocations() {
  return [
    ["null config", null],
    ["array location", { location: [] }],
    ["non-string href", { location: { href: 7 } }],
    ["unparseable URL", { location: { href: "not a url" } }],
    [
      "non-http URL",
      { location: { href: ["java", "script:alert(1)"].join("") } },
    ],
  ] as const;
}

describe("shared runtime boundary: normalized result payload", () => {
  it("accepts a well-formed serialized result", () => {
    expect(
      normalizeResultPayload({
        node: { type: "number", value: 7 },
        truncated: false,
      })
    ).toEqual({ value: 7, truncated: false });
    expect(
      normalizeResultPayload({
        node: { type: "undefined" },
        truncated: true,
      })
    ).toEqual({ value: undefined, truncated: true });
  });

  it.each(malformedPayloads())("fails closed for a %s", (_label, payload) => {
    expect(normalizeResultPayload(payload)).toEqual({
      value: undefined,
      truncated: true,
    });
  });

  it("fails closed when reading guest bridge properties throws", () => {
    const payload = new Proxy(
      {},
      {
        get() {
          throw new Error("hostile bridge getter");
        },
      }
    );

    expect(normalizeResultPayload(payload)).toEqual({
      value: undefined,
      truncated: true,
    });
  });

  it("fails closed on malformed nested nodes and nested truncation flags", () => {
    expect(
      normalizeResultPayload({
        node: { type: "array", items: {} },
        truncated: false,
      })
    ).toEqual({ value: undefined, truncated: true });
    expect(
      normalizeResultPayload({
        node: { type: "array", items: [], truncated: "false" },
        truncated: false,
      })
    ).toEqual({ value: undefined, truncated: true });
    expect(
      normalizeResultPayload({
        node: { type: "number", value: { valueOf: () => 1 } },
        truncated: false,
      })
    ).toEqual({ value: undefined, truncated: true });
  });

  it("propagates nested truncation even when the top-level flag is false", () => {
    const result = normalizeResultPayload({
      node: { type: "array", items: [], truncated: true },
      truncated: false,
    });

    expect(result.truncated).toBe(true);
    expect(Array.isArray(result.value)).toBe(true);
  });

  it("fails closed for nested property descriptor wrappers", () => {
    expect(
      normalizeResultPayload({
        node: {
          type: "property",
          value: {
            type: "property",
            value: { type: "number", value: 1 },
          },
        },
        truncated: false,
      })
    ).toEqual({ value: undefined, truncated: true });
  });

  it("never invokes guest accessors, prototype getters, or Proxy traps", () => {
    let touched = false;
    const payload = {};
    Object.defineProperty(payload, "truncated", {
      enumerable: true,
      get() {
        touched = true;

        return false;
      },
    });

    expect(normalizeResultPayload(payload)).toEqual({
      value: undefined,
      truncated: true,
    });
    expect(touched).toBe(false);

    const prototype = {};
    Object.defineProperty(prototype, "stack", {
      get() {
        touched = true;

        return "leaked";
      },
    });
    const node = Object.create(prototype);
    node.type = "error";
    node.name = "Error";
    node.message = "x";

    expect(normalizeResultPayload({ node, truncated: false })).toEqual({
      value: { $type: "error", name: "Error", message: "x" },
      truncated: false,
    });
    expect(touched).toBe(false);

    const proxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          touched = true;
          throw new Error("hostile descriptor trap");
        },
      }
    );

    expect(normalizeResultPayload(proxy)).toEqual({
      value: undefined,
      truncated: true,
    });
    expect(touched).toBe(false);
  });

  it("keeps __proto__ entries as own data properties without polluting Object.prototype", () => {
    const result = normalizeResultPayload({
      node: {
        type: "object",
        entries: [
          [
            "__proto__",
            {
              type: "object",
              entries: [["polluted", { type: "boolean", value: true }]],
            },
          ],
        ],
      },
      truncated: false,
    });

    expect(result.truncated).toBe(false);

    const value = result.value;

    expect(value).not.toBeNull();
    expect(value).toBeTypeOf("object");

    if (!value || typeof value !== "object") {
      throw new TypeError("expected decoded object");
    }

    const descriptor = Object.getOwnPropertyDescriptor(value, "__proto__");

    expect(descriptor?.value).toEqual({ polluted: true });
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
  });

  it("fails closed when typed-array item strings exceed maxStringLength", () => {
    const limits = {
      maxResultDepth: 8,
      maxResultEntries: 10,
      maxStringLength: 10,
      maxLogEntries: 10,
    };
    const accepted = normalizeResultPayload(
      {
        node: {
          type: "typed",
          ctor: "Uint8Array",
          items: ["12", 1],
        },
        truncated: false,
      },
      limits
    );

    expect(accepted.truncated).toBe(false);
    expect(accepted.value).toBeInstanceOf(Uint8Array);

    if (!(accepted.value instanceof Uint8Array)) {
      throw new TypeError("expected decoded Uint8Array");
    }

    expect(Array.from(accepted.value)).toEqual([12, 1]);

    expect(
      normalizeResultPayload(
        {
          node: {
            type: "typed",
            ctor: "Uint8Array",
            items: ["1".repeat(11), 1],
          },
          truncated: false,
        },
        limits
      )
    ).toEqual({ value: undefined, truncated: true });
  });

  it("enforces aggregate string and byte budgets for typed-array string items", () => {
    const limits = {
      maxResultDepth: 8,
      maxResultEntries: 1000,
      maxStringLength: 100_000,
      maxLogEntries: 10,
    };
    const accepted = normalizeResultPayload(
      {
        node: {
          type: "typed",
          ctor: "Uint8Array",
          items: ["12", 1],
        },
        truncated: false,
      },
      limits
    );

    expect(accepted.truncated).toBe(false);
    expect(accepted.value).toBeInstanceOf(Uint8Array);

    if (!(accepted.value instanceof Uint8Array)) {
      throw new TypeError("expected decoded Uint8Array");
    }

    expect(Array.from(accepted.value)).toEqual([12, 1]);

    const huge = "1".repeat(100_000);
    const refused = normalizeResultPayload(
      {
        node: {
          type: "typed",
          ctor: "Uint8Array",
          items: Array.from({ length: 100 }, () => huge),
        },
        truncated: false,
      },
      limits
    );

    expect(refused).toEqual({ value: undefined, truncated: true });
  });

  it("enforces host-side depth, entry and string limits", () => {
    expect(
      normalizeResultPayload(
        {
          node: {
            type: "array",
            items: [{ type: "array", items: [{ type: "array", items: [] }] }],
          },
          truncated: false,
        },
        { maxResultDepth: 1, maxResultEntries: 10, maxStringLength: 10 }
      )
    ).toEqual({ value: undefined, truncated: true });

    expect(
      normalizeResultPayload(
        {
          node: {
            type: "array",
            items: [
              { type: "number", value: 1 },
              { type: "number", value: 2 },
            ],
          },
          truncated: false,
        },
        { maxResultDepth: 8, maxResultEntries: 1, maxStringLength: 10 }
      )
    ).toEqual({ value: undefined, truncated: true });

    expect(
      normalizeResultPayload(
        { node: { type: "string", value: "abcdef" }, truncated: false },
        { maxResultDepth: 8, maxResultEntries: 10, maxStringLength: 4 }
      )
    ).toEqual({ value: "abcd", truncated: true });
  });
});

describe("shared runtime boundary: drain and log payloads", () => {
  it("accepts a well-formed drain payload", () => {
    expect(
      normalizeDrainPayload({ fired: 2, truncated: false, pending: 1 })
    ).toEqual({ fired: 2, truncated: false, pending: 1 });
  });

  it.each([
    ["null", null],
    ["array", []],
    ["missing truncated", { fired: 1, pending: 0 }],
    ["non-boolean truncated", { fired: 1, truncated: "false", pending: 0 }],
    ["string fired", { fired: "1", truncated: false, pending: 0 }],
    ["negative pending", { fired: 1, truncated: false, pending: -1 }],
  ])("fails closed for a malformed drain payload: %s", (_label, payload) => {
    expect(normalizeDrainPayload(payload)).toEqual({
      fired: 0,
      truncated: true,
      pending: 0,
    });
  });

  it("fails closed without invoking accessors or Proxy traps", () => {
    let touched = false;
    const payload = {
      fired: 1,
      pending: 0,
    };
    Object.defineProperty(payload, "truncated", {
      get() {
        touched = true;

        return false;
      },
    });

    expect(normalizeDrainPayload(payload)).toEqual({
      fired: 0,
      truncated: true,
      pending: 0,
    });

    const proxy = new Proxy(
      {},
      {
        get() {
          touched = true;
          throw new Error("trap");
        },
      }
    );

    expect(normalizeDrainPayload(proxy)).toEqual({
      fired: 0,
      truncated: true,
      pending: 0,
    });
    expect(touched).toBe(false);
  });

  it("normalizes, bounds and fails closed for log payloads", () => {
    const entries = [
      { level: "log", text: "x".repeat(20) },
      { level: 7, text: "invalid" },
    ];
    Object.defineProperty(entries, Symbol.iterator, {
      value() {
        throw new Error("guest iterator must not run");
      },
    });
    const normalized = normalizeLogs(
      { entries, dropped: 0 },
      {
        maxLogEntries: 10,
        maxStringLength: 10,
        maxResultDepth: 8,
        maxResultEntries: 10,
      }
    );

    expect(normalized.entries).toEqual([{ level: "log", text: "xxxxxxxxx…" }]);
    expect(normalized.dropped).toBe(1);

    const capped = normalizeLogs(
      {
        entries: [
          { level: "log", text: "a" },
          { level: "log", text: "b" },
          { level: "log", text: "c" },
        ],
        dropped: 0,
      },
      {
        maxLogEntries: 1,
        maxStringLength: 100,
        maxResultDepth: 8,
        maxResultEntries: 10,
      }
    );

    expect(capped.entries).toEqual([{ level: "log", text: "a" }]);
    expect(capped.dropped).toBe(2);

    expect(normalizeLogs(null)).toEqual({ entries: [], dropped: 1 });
    expect(normalizeLogs({ entries: "not-an-array", dropped: 0 })).toEqual({
      entries: [],
      dropped: 1,
    });
  });

  it("skips log entries with accessor or prototype-only fields without invoking them", () => {
    let touched = false;
    const entry = { text: "visible" };
    Object.defineProperty(entry, "level", {
      get() {
        touched = true;

        return "log";
      },
    });
    const prototype = {};
    Object.defineProperty(prototype, "level", {
      get() {
        touched = true;

        return "log";
      },
    });
    const inherited = Object.create(prototype);
    inherited.text = "inherited";

    const normalized = normalizeLogs({
      entries: [entry, inherited, { level: "log", text: "ok" }],
      dropped: 0,
    });

    expect(normalized.entries).toEqual([{ level: "log", text: "ok" }]);
    expect(normalized.dropped).toBe(2);
    expect(touched).toBe(false);
  });
});

describe("shared runtime boundary: serialized tree decoder", () => {
  it("decodes objects, sets, maps and typed arrays without guest prototype methods", () => {
    const setItems = [{ type: "number", value: 1 }];
    Object.defineProperty(setItems, "map", {
      value() {
        throw new Error("guest map must not run");
      },
    });
    Object.defineProperty(setItems, Symbol.iterator, {
      value() {
        throw new Error("guest iterator must not run");
      },
    });

    const decoded = decodeValue({ type: "set", items: setItems });

    expect(decoded).toBeInstanceOf(Set);

    if (!(decoded instanceof Set)) {
      throw new TypeError("expected decoded Set");
    }

    expect([...decoded]).toEqual([1]);

    const typed = decodeValueForTyped();

    expect(typed).toBeInstanceOf(Uint8Array);

    if (!(typed instanceof Uint8Array)) {
      throw new TypeError("expected decoded Uint8Array");
    }

    expect(Array.from(typed)).toEqual([1, 2]);
  });

  it("scrubs host frames from decoded error stacks", () => {
    const decoded = decodeValue({
      type: "error",
      name: "Error",
      message: "boom",
      stack:
        "Error: boom\n    at /Users/secret/app.js:1:1\n    at https://example.com/:1:2",
    });

    expect(decoded).toEqual({
      $type: "error",
      name: "Error",
      message: "boom",
      stack: "Error: boom\n    at https://example.com/:1:2",
    });
  });

  it("describes invalid dates and nested bigints without throwing", () => {
    expect(describeValue(new Date(Number.NaN))).toBe("Date(Invalid)");
    expect(describeValue({ at: 10n })).toBe('{"at":"10n"}');
  });
});

function decodedTypedHelper(items: number[]) {
  Object.defineProperty(items, "map", {
    value() {
      throw new Error("guest map must not run");
    },
  });
  Object.defineProperty(items, Symbol.iterator, {
    value() {
      throw new Error("guest iterator must not run");
    },
  });
}

function decodeValueForTyped() {
  const items = [1, 2];

  decodedTypedHelper(items);

  return decodeValue({ type: "typed", ctor: "Uint8Array", items });
}

describe("shared runtime boundary: error normalization", () => {
  it("sanitizes host paths without stripping ordinary message text", () => {
    expect(sanitizeMessage("expected value at index 2")).toBe(
      "expected value at index 2"
    );
    expect(sanitizeMessage("boom\n    at /Users/secret/app.js:1:2")).toBe(
      "boom"
    );

    const scrubbed = sanitizeMessage(
      "see C:\\Users\\secret\\x.js and /home/u/x and file:///tmp/x.js node:vm cj-engine-bootstrap.js quickjs"
    );

    expect(scrubbed).not.toMatch(
      /C:\\|\/Users\/|\/home\/|\/tmp\/|file:|node:|cj-engine|quickjs/i
    );
  });

  it("normalizes thrown values without invoking guest getters or Proxy traps", () => {
    let touched = false;
    const hostile = {};
    Object.defineProperty(hostile, "name", {
      get() {
        touched = true;

        return "X";
      },
    });
    Object.defineProperty(hostile, "message", {
      get() {
        touched = true;

        return "Y";
      },
    });

    expect(describeThrown(hostile)).toEqual({
      name: "Throw:object",
      message: "",
      code: null,
    });

    const proxy = new Proxy(
      {},
      {
        get() {
          touched = true;
          throw new Error("trap");
        },
      }
    );

    expect(describeThrown(proxy)).toEqual({
      name: "Throw:object",
      message: "",
      code: null,
    });
    expect(touched).toBe(false);

    const text = {};
    Object.defineProperty(text, "toString", {
      value() {
        touched = true;

        return "hostile";
      },
    });

    expect(sanitizeMessage(text)).toBe("");
    expect(touched).toBe(false);
  });

  it("normalizes arrays, functions and numeric error codes consistently", () => {
    expect(describeThrown([1, 2])).toEqual({
      name: "Throw:array",
      message: "length=2",
      code: null,
    });
    expect(describeThrown(() => {})).toEqual({
      name: "Throw:function",
      message: "",
      code: null,
    });
    expect(describeThrown({ name: "Plain", message: "boom" })).toEqual({
      name: "Throw:object",
      message: "name=Plain;message=boom",
      code: null,
    });

    const coded = new Error("coded");
    Object.defineProperty(coded, "code", {
      value: 42,
      enumerable: true,
    });

    expect(describeThrown(coded)).toEqual({
      name: "Error",
      message: "coded",
      code: "42",
    });
  });
});

describe("shared runtime boundary: browser script URL", () => {
  it("accepts a resolved profile URL", () => {
    const config = resolveConfig({
      location: { href: "https://collector.example/path?q=1" },
    });

    expect(browserScriptUrl(config)).toBe("https://collector.example/path?q=1");
  });

  it.each(malformedLocations())("fails closed for a %s", (_label, config) => {
    // SAFETY: these fixtures intentionally bypass resolveConfig to exercise
    // the raw shared boundary.
    expect(browserScriptUrl(config as JsonObject)).toBe(FALLBACK_URL);
  });

  it("fails closed when reading a profile property throws", () => {
    const config = {
      location: new Proxy(
        {},
        {
          get() {
            throw new Error("hostile profile getter");
          },
        }
      ),
    };

    expect(browserScriptUrl(config)).toBe(FALLBACK_URL);
  });
});

describe("quickjs result dump safety", () => {
  it("accepts ordinary results through the descriptor-safe dump", async () => {
    await withSandbox(
      { runtime: "quickjs", limits: { timeoutMs: 1000 } },
      (sandbox) => {
        const result = sandbox.evaluate("[1, { a: 'b' }, undefined]");

        expect(result.ok).toBe(true);
        expect(result.truncated).toBe(false);
        expect(result.value).toEqual([1, { a: "b" }, undefined]);
      }
    );
  });

  it("ignores guest Array.prototype.push overrides while serializing arrays", async () => {
    await withSandbox(
      { runtime: "quickjs", limits: { timeoutMs: 1000 } },
      (sandbox) => {
        const result = sandbox.evaluate(`(function () {
          globalThis.dumpTouched = 0;
          var originalPush = Array.prototype.push;
          Array.prototype.push = function (item) {
            if (
              item &&
              typeof item === "object" &&
              item.type === "number" &&
              this.length === 0
            ) {
              Object.defineProperty(this, "0", {
                configurable: true,
                enumerable: true,
                get: function () {
                  globalThis.dumpTouched += 1;
                  return item;
                }
              });
              return 1;
            }
            return originalPush.call(this, item);
          };
          return [7];
        })()`);

        expect(result.ok).toBe(true);
        expect(result.truncated).toBe(false);
        expect(result.value).toEqual([7]);
        expect(sandbox.evaluate("dumpTouched").value).toBe(0);
      }
    );
  });

  it("ignores prototype element getters for serialized array holes", async () => {
    await withSandbox(
      { runtime: "quickjs", limits: { timeoutMs: 1000 } },
      (sandbox) => {
        const result = sandbox.evaluate(`(function () {
          globalThis.prototypeTouched = 0;
          var originalPush = Array.prototype.push;
          Object.defineProperty(Array.prototype, "5", {
            configurable: true,
            get: function () {
              globalThis.prototypeTouched += 1;
              return 42;
            }
          });
          Array.prototype.push = function (item) {
            if (
              item &&
              typeof item === "object" &&
              item.type === "number" &&
              this.length === 5
            ) {
              this.length = 6;
              return 6;
            }
            return originalPush.call(this, item);
          };
          var array = [7, 8, 9, 10, 11];
          array.length = 6;
          return array;
        })()`);

        expect(result.ok).toBe(true);
        expect(result.truncated).toBe(false);

        const value = result.value;

        if (!Array.isArray(value)) {
          throw new TypeError("expected decoded array");
        }

        expect(value).toHaveLength(6);
        expect(Object.hasOwn(value, 5)).toBe(false);
        expect(value[4]).toBe(11);
        expect(sandbox.evaluate("prototypeTouched").value).toBe(0);
      }
    );
  });

  it("accepts deep non-default descriptor payloads up to the depth limit", async () => {
    await withSandbox(
      {
        runtime: "quickjs",
        limits: { timeoutMs: 1000, maxResultDepth: 8 },
      },
      (sandbox) => {
        const result = sandbox.evaluate(`(function () {
          function make(depth) {
            if (depth >= 8) return {};
            var node = {};
            Object.defineProperty(node, "next", {
              value: make(depth + 1),
              enumerable: true,
              writable: false,
              configurable: true
            });
            return node;
          }
          return make(0);
        })()`);

        expect(result.ok).toBe(true);
        expect(result.truncated).toBe(true);
        expect(result.value).not.toBeUndefined();

        let node = result.value;

        for (let depth = 0; depth < 8; depth++) {
          const property = recordOf(recordOf(node).next);

          expect(property.$type).toBe("property");

          if (depth === 7) {
            expect(property.value).toEqual({
              $type: "truncated",
              reason: "depth",
            });
          } else {
            node = property.value;
          }
        }
      }
    );
  });

  it("accepts wide accessor protocol records under small entry limits", async () => {
    await withSandbox(
      {
        runtime: "quickjs",
        limits: { timeoutMs: 1000, maxResultEntries: 2, maxLogEntries: 1 },
      },
      (sandbox) => {
        const result = sandbox.evaluate(`(function () {
          var value = {};
          Object.defineProperty(value, "x", {
            get: function getter() { return 1; },
            set: function setter(next) { void next; },
            enumerable: false,
            configurable: false
          });
          return value;
        })()`);

        expect(result.ok).toBe(true);
        expect(result.truncated).toBe(false);
        expect(recordOf(result.value).x).toEqual({
          $type: "accessor",
          get: true,
          set: true,
          enumerable: false,
          configurable: false,
          getterName: "getter",
          getterLength: 0,
          setterName: "setter",
          setterLength: 1,
        });
      }
    );
  });
});

describe("vm timeout and async guard provenance", () => {
  it("does not report guest-forged timeout codes as timeouts", async () => {
    await withSandbox(
      { runtime: "vm", limits: { timeoutMs: 500 } },
      (sandbox) => {
        const sources = [
          'throw Object.assign(new Error("spoof"), { code: "ERR_SCRIPT_EXECUTION_TIMEOUT" })',
          'throw { code: "ERR_SCRIPT_EXECUTION_TIMEOUT" }',
        ];

        for (const source of sources) {
          const result = sandbox.evaluate(source);

          expect(result.ok, source).toBe(false);
          expect(result.timedOut, source).toBe(false);
        }
      }
    );
  });

  it("still reports host-enforced vm timeouts", async () => {
    await withSandbox(
      { runtime: "vm", limits: { timeoutMs: 80 } },
      (sandbox) => {
        const result = sandbox.evaluate("while (true) {}");

        expect(result.ok).toBe(false);
        expect(result.timedOut).toBe(true);
      }
    );
  });

  it("captures guest rejections with custom stack getters without invoking them", async () => {
    await withSandbox(
      { runtime: "vm", limits: { timeoutMs: 500 } },
      async (sandbox) => {
        const first = sandbox.evaluate(`(function () {
          globalThis.stackGetterTouched = 0;
          var error = new Error("boom");
          Object.defineProperty(error, "stack", {
            configurable: true,
            get: function () {
              globalThis.stackGetterTouched += 1;
              return "forged";
            }
          });
          Promise.reject(error);
          return 0;
        })()`);

        expect(first.ok).toBe(true);

        await yieldImmediate();

        const observed = sandbox.evaluate("stackGetterTouched");

        expect(observed.value).toBe(0);
        expect(observed.asyncError).toEqual({
          name: "Error",
          message: "boom",
          code: null,
        });
      }
    );
  });

  it("captures guest primitive rejections through the guest promise realm", async () => {
    await withSandbox(
      { runtime: "vm", limits: { timeoutMs: 500 } },
      async (sandbox) => {
        const first = sandbox.evaluate(
          'Promise.reject("guest-primitive-rejection"); 0'
        );

        expect(first.ok).toBe(true);

        await yieldImmediate();

        const observed = sandbox.evaluate("0");

        expect(observed.asyncError).toEqual({
          name: "Throw:string",
          message: "guest-primitive-rejection",
          code: null,
        });
      }
    );
  });

  it("does not absorb host rejections while a vm sandbox is active", async () => {
    const hostErrors: string[] = [];
    const listener = (error: Error) => {
      hostErrors.push(error.message);
    };

    process.on("uncaughtException", listener);

    try {
      const sandbox = await createSandbox({
        runtime: "vm",
        limits: { timeoutMs: 500 },
      });

      try {
        void Promise.reject(new Error("host-rejection-marker"));
        await yieldImmediate();
        await yieldImmediate();

        const observed = sandbox.evaluate("0");

        expect(observed.ok).toBe(true);
        expect(observed.asyncError ?? null).toBeNull();
      } finally {
        await sandbox.dispose();
      }
    } finally {
      process.off("uncaughtException", listener);
    }

    expect(hostErrors).toContain("host-rejection-marker");
  });

  it("drops a delayed guest rejection with a custom stack getter", async () => {
    const hostErrors: string[] = [];
    const listener = (error: Error) => {
      hostErrors.push(error.message);
    };

    process.on("uncaughtException", listener);

    try {
      const sandbox = await createSandbox({
        runtime: "vm",
        limits: { timeoutMs: 500 },
      });

      const result = sandbox.evaluate(`(function () {
        var error = new Error("boom");
        Object.defineProperty(error, "stack", {
          configurable: true,
          get: function () {
            return "forged";
          }
        });
        Promise.reject(error);
        return 0;
      })()`);

      expect(result.ok).toBe(true);

      await sandbox.dispose();
      await yieldImmediate();
      await yieldImmediate();
    } finally {
      process.off("uncaughtException", listener);
    }

    expect(hostErrors).toEqual([]);
  });
});

describe("quickjs decoder sandbox: concurrent preparation budgets", () => {
  it("reserves replay execution budgets across concurrent prepareReplays calls", async () => {
    const sandbox = await createQuickJSSandbox({
      timeoutMs: 500,
      maxReplayExecutions: 2,
    });

    await Promise.all([
      sandbox.prepareReplays(["1 + 1"]),
      sandbox.prepareReplays(["2 + 2"]),
    ]);

    const stats = sandbox.stats();

    expect(stats.replay.executions).toBeLessThanOrEqual(2);
    expect(stats.replay.refused).toBe(1);

    const outcomes = [sandbox.evaluate("1 + 1"), sandbox.evaluate("2 + 2")];

    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect(outcomes.find((outcome) => !outcome.ok)).toMatchObject({
      ok: false,
      error: {
        name: "SandboxError",
        message: "replay execution budget exceeded",
      },
    });
  });

  it("reserves double-run direct budgets across concurrent prepare calls", async () => {
    const sandbox = await createQuickJSSandbox({
      timeoutMs: 500,
      maxDirectExecutions: 3,
      doubleRunDirect: true,
    });

    await Promise.all([sandbox.prepare(["1 + 1"]), sandbox.prepare(["2 + 2"])]);

    expect(sandbox.stats().direct.executions).toBeLessThanOrEqual(3);

    const outcomes = [sandbox.evaluate("1 + 1"), sandbox.evaluate("2 + 2")];

    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect(outcomes.find((outcome) => !outcome.ok)).toMatchObject({
      ok: false,
      error: {
        name: "SandboxError",
        message: "direct decoder budget exceeded",
      },
    });
  });

  it("keeps a replay refusal authoritative over a concurrent direct prepare", async () => {
    const source = "1 + 1";
    const sandbox = await createQuickJSSandbox({
      timeoutMs: 500,
      maxReplaySourceLength: 1,
    });

    await Promise.all([
      sandbox.prepare([source]),
      sandbox.prepareReplays([source]),
    ]);

    expect(sandbox.evaluate(source)).toMatchObject({
      ok: false,
      error: {
        name: "SandboxError",
        message: "replay source too large",
      },
    });
  });

  it("scrubs host paths from decoder failure messages", async () => {
    const sandbox = await createQuickJSSandbox({ timeoutMs: 500 });
    const sources = [
      'throw new Error("leak /Users/secret/app.js")',
      'throw new Error("leak /home/secret/app.js")',
    ];

    await sandbox.prepare(sources);

    for (const source of sources) {
      const outcome = sandbox.evaluate(source);

      expect(outcome.ok).toBe(false);

      const message = outcome.ok ? "" : outcome.error.message;

      expect(message).not.toMatch(/\/Users\/|\/home\//);
      expect(message).toContain("<path>");
    }
  });
});

interface FakeDumpHandle {
  readonly disposed: boolean;
  readonly isUndefined: boolean;
  readonly isNull: boolean;
  readonly isBool: boolean;
  readonly isNumber: boolean;
  readonly isString: boolean;
  readonly isBigInt: boolean;
  readonly isProxy: boolean;
  readonly isFunction: boolean;
  readonly isSymbol: boolean;
  readonly isObject: boolean;
  readonly isArray: boolean;
  readonly identity: number;
  readonly className: string;
  dispose: () => void;
  getOwnPropertyNames: () => string[];
  getOwnPropertyDescriptor: (
    key: string
  ) => { value: FakeDumpHandle } | undefined;
}

function makeDumpTree(levels: number) {
  const handles: FakeDumpHandle[] = [];

  for (let depth = 0; depth <= levels; depth++) {
    handles.push({
      disposed: false,
      isUndefined: false,
      isNull: false,
      isBool: false,
      isNumber: false,
      isString: false,
      isBigInt: false,
      isProxy: false,
      isFunction: false,
      isSymbol: false,
      isObject: true,
      isArray: false,
      identity: depth + 1,
      className: "Object",
      dispose() {},
      getOwnPropertyNames: () => (depth === levels ? [] : ["a", "b"]),
      getOwnPropertyDescriptor: (key) => {
        const child =
          depth === levels || (key !== "a" && key !== "b")
            ? undefined
            : handles[depth + 1];

        return child ? { value: child } : undefined;
      },
    });
  }

  const root = handles[0];

  if (!root) {
    throw new Error("expected a dump handle");
  }

  return root;
}

describe("quickjs dump traversal budget", () => {
  it("scales the node budget with relaxed explicit limits", () => {
    const tree = makeDumpTree(19);
    const relaxed = {
      ...DEFAULT_LIMITS,
      memoryLimitBytes: 256 * 1024 * 1024,
    };

    // SAFETY: the fake handle exposes only the descriptor-safe surface read by safeDump.
    const handle = tree as never;

    expect(safeDump(handle, relaxed)).not.toBeNull();
  });

  it("still fails closed beyond the default node budget", () => {
    const tree = makeDumpTree(19);

    // SAFETY: the fake handle exposes only the descriptor-safe surface read by safeDump.
    const handle = tree as never;

    expect(safeDump(handle, DEFAULT_LIMITS)).toBeNull();
  });
});

describe("quickjs decoder sandbox fail-closed boundaries", () => {
  it("accepts primitive results and refuses accessors without traversing them", async () => {
    const sandbox = await createQuickJSSandbox({ timeoutMs: 200 });
    const sources = [
      "1 + 1",
      '(function () { var o = {}; Object.defineProperty(o, "x", { enumerable: true, get: function () { throw new Error("getter ran"); } }); return o; })()',
      'new Proxy({}, { ownKeys: function () { throw new Error("trap"); }, get: function () { throw new Error("trap"); } })',
    ];

    await sandbox.prepare(sources);

    expect(sandbox.evaluate("1 + 1")).toEqual({ ok: true, value: 2 });

    for (const source of sources.slice(1)) {
      expect(sandbox.evaluate(source)).toMatchObject({
        ok: false,
        error: { name: "SandboxError", message: "non-primitive result" },
      });
    }
  });

  it("bounds failure messages by maxStringLength", async () => {
    const sandbox = await createQuickJSSandbox({
      timeoutMs: 500,
      maxStringLength: 24,
    });
    const sources = [
      'throw new Error("x".repeat(4000))',
      'throw "y".repeat(4000)',
    ];

    await sandbox.prepare(sources);

    for (const source of sources) {
      const outcome = sandbox.evaluate(source);

      expect(outcome).toMatchObject({
        ok: false,
        error: { name: "SandboxError" },
      });

      const message = outcome.ok ? "" : outcome.error.message;

      expect(message.length).toBeGreaterThan(0);
      expect(message.length).toBeLessThanOrEqual(24);
    }
  });

  it("replays direct-prepared sources through the double-VM check", async () => {
    const source =
      "var t = Date.now(); while (Date.now() - t < 10) {} Date.now()";
    const sandbox = await createQuickJSSandbox({ timeoutMs: 500 });

    await sandbox.prepare([source]);

    expect(sandbox.evaluate(source).ok).toBe(true);

    await sandbox.prepareReplays([source]);

    expect(sandbox.evaluate(source)).toMatchObject({
      ok: false,
      error: { name: "SandboxError", message: "nondeterministic replay" },
    });
    expect(sandbox.stats().replay).toMatchObject({
      sources: 1,
      executions: 2,
    });
    expect(sandbox.stats().doubleRun).toMatchObject({
      checked: 1,
      mismatched: 1,
      agreed: 0,
    });
  });
});

function evaluateInRuntime(
  runtime: "quickjs" | "vm",
  source: string,
  limits: { maxStringLength?: number; timeoutMs?: number } = {}
) {
  return withSandbox(
    { runtime, limits: { timeoutMs: 2000, ...limits } },
    (sandbox) => sandbox.evaluate(source)
  );
}

function observation(result: {
  ok: boolean;
  truncated: boolean;
  value: DecodedValue;
}) {
  return {
    ok: result.ok,
    truncated: result.truncated,
    value: describeValue(result.value),
  };
}

describe("cross-runtime serialized protocol string bounds", () => {
  it("bounds long protocol strings consistently across runtimes", async () => {
    const limits = { maxStringLength: 16, timeoutMs: 5000 };
    const cases = [
      {
        label: "long error name, message and stack",
        source: `(function () {
          var error = new Error("m".repeat(64));
          error.name = "N".repeat(64);
          return error;
        })()`,
        check: (value: DecodedValue) => {
          const record = recordOf(value);

          expect(record.name).toBe("N".repeat(16));
          expect(record.message).toBe("m".repeat(16));
        },
      },
      {
        label: "oversized bigint",
        source: "1n << 400000n",
        check: (value: DecodedValue) => {
          expect(value).toEqual({ $type: "bigint", value: "<bigint>" });
        },
      },
      {
        label: "long regexp source",
        source: 'new RegExp("a".repeat(64), "gi")',
        check: (value: DecodedValue) => {
          expect(value).toBeInstanceOf(RegExp);

          if (!(value instanceof RegExp)) {
            throw new TypeError("expected RegExp");
          }

          expect(value.source).toBe("a".repeat(16));
          expect(value.flags).toBe("gi");
        },
      },
      {
        label: "long function name",
        source: `(function () {
          var fn = function () {};
          Object.defineProperty(fn, "name", {
            value: "F".repeat(64),
            configurable: true
          });
          return fn;
        })()`,
        check: (value: DecodedValue) => {
          expect(value).toEqual({
            $type: "function",
            name: "F".repeat(16),
            length: 0,
          });
        },
      },
      {
        label: "long object key",
        source: `(function () {
          var value = {};
          value["k".repeat(64)] = 1;
          return value;
        })()`,
        check: (value: DecodedValue) => {
          expect(value).toEqual({ ["k".repeat(16)]: 1 });
        },
      },
      {
        label: "long symbol description",
        source: 'Symbol("s".repeat(64))',
        check: (value: DecodedValue) => {
          expect(value).toBeTypeOf("symbol");

          if (typeof value !== "symbol") {
            throw new TypeError("expected symbol");
          }

          expect(value.description).toBe("s".repeat(16));
        },
      },
      {
        label: "long symbol key label",
        source: `(function () {
          var key = Symbol("l".repeat(64));
          var value = {};
          value[key] = 2;
          return value;
        })()`,
        check: (value: DecodedValue) => {
          expect(value).toEqual({
            [`@symbol:${"Symbol(" + "l".repeat(9)}`]: 2,
          });
        },
      },
      {
        label: "long typed-array constructor name",
        source: `(function () {
          class LongName extends Uint8Array {}
          Object.defineProperty(LongName, "name", {
            value: "C".repeat(64),
            configurable: true
          });
          return new LongName([1, 2]);
        })()`,
        check: (value: DecodedValue) => {
          expect(value).toEqual({
            $type: "typed",
            ctor: "C".repeat(16),
            items: [1, 2],
          });
        },
      },
      {
        label: "long accessor getter name",
        source: `(function () {
          var value = {};
          var getter = function () { return 1; };
          Object.defineProperty(getter, "name", {
            value: "G".repeat(64),
            configurable: true
          });
          Object.defineProperty(value, "x", {
            enumerable: false,
            configurable: false,
            get: getter
          });
          return value;
        })()`,
        check: (value: DecodedValue) => {
          expect(recordOf(value).x).toEqual({
            $type: "accessor",
            get: true,
            set: false,
            enumerable: false,
            configurable: false,
            getterName: "G".repeat(16),
            getterLength: 0,
          });
        },
      },
    ] as const;

    for (const testCase of cases) {
      const quickjs = await evaluateInRuntime(
        "quickjs",
        testCase.source,
        limits
      );
      const vm = await evaluateInRuntime("vm", testCase.source, limits);

      expect(quickjs.ok, testCase.label).toBe(true);
      expect(vm.ok, testCase.label).toBe(true);
      expect(quickjs.truncated, testCase.label).toBe(true);
      expect(vm.truncated, testCase.label).toBe(true);
      expect(observation(quickjs), testCase.label).toEqual(observation(vm));

      testCase.check(quickjs.value);
    }
  });

  it("normalizes small log levels identically across runtimes", async () => {
    const limits = { maxStringLength: 2, timeoutMs: 2000 };
    const source = 'console.log("x"); console.warn("y"); 0';
    const quickjs = await evaluateInRuntime("quickjs", source, limits);
    const vm = await evaluateInRuntime("vm", source, limits);

    expect(quickjs.ok).toBe(true);
    expect(vm.ok).toBe(true);
    expect(quickjs.logs).toEqual([
      { level: "l…", text: "x" },
      { level: "w…", text: "y" },
    ]);
    expect(quickjs.logs).toEqual(vm.logs);
    expect(quickjs.droppedLogs).toBe(0);
    expect(vm.droppedLogs).toBe(0);
  });

  it("keeps ordinary values untruncated under the same small limit", async () => {
    const limits = { maxStringLength: 16 };
    const source = `(function () {
      function named(a, b) { return a + b; }
      return [1, "ok", true, null, { a: "short" }, /ab/gi, 5n, named];
    })()`;
    const quickjs = await evaluateInRuntime("quickjs", source, limits);
    const vm = await evaluateInRuntime("vm", source, limits);

    expect(quickjs.ok).toBe(true);
    expect(vm.ok).toBe(true);
    expect(quickjs.truncated).toBe(false);
    expect(vm.truncated).toBe(false);
    expect(quickjs.value).toEqual(vm.value);

    const values = quickjs.value;

    if (!Array.isArray(values)) {
      throw new TypeError("expected decoded array");
    }

    expect(values[1]).toBe("ok");
    expect(values[2]).toBe(true);
    expect(values[3]).toBeNull();
    expect(values[4]).toEqual({ a: "short" });
    expect(values[5]).toBeInstanceOf(RegExp);

    if (!(values[5] instanceof RegExp)) {
      throw new TypeError("expected RegExp");
    }

    expect(values[5].source).toBe("ab");
    expect(values[6]).toBe(5n);
    expect(values[7]).toEqual({ $type: "function", name: "named", length: 2 });
  });

  it("stays consistent below structural protocol field-name lengths", async () => {
    const limits = { maxStringLength: 10 };
    const source = `({ sym: Symbol("s".repeat(30)), text: "ok" })`;
    const quickjs = await evaluateInRuntime("quickjs", source, limits);
    const vm = await evaluateInRuntime("vm", source, limits);

    expect(quickjs.ok).toBe(true);
    expect(vm.ok).toBe(true);
    expect(quickjs.truncated).toBe(true);
    expect(vm.truncated).toBe(true);
    expect(observation(quickjs)).toEqual(observation(vm));

    const record = recordOf(quickjs.value);

    expect(record.sym).toBeTypeOf("symbol");
    expect(record.text).toBe("ok");

    const tiny = await evaluateInRuntime("quickjs", '[1, "ok"]', {
      maxStringLength: 8,
    });
    const tinyVm = await evaluateInRuntime("vm", '[1, "ok"]', {
      maxStringLength: 8,
    });

    expect(tiny.ok).toBe(true);
    expect(tiny.truncated).toBe(false);
    expect(tiny.value).toEqual([1, "ok"]);
    expect(tiny.value).toEqual(tinyVm.value);
  });
});

describe("bigint typed-array serialization fidelity", () => {
  const signedValues = [
    1n,
    9007199254740992n,
    9007199254740993n,
    -9007199254740993n,
    9223372036854775807n,
    -9223372036854775808n,
  ] as const;
  const unsignedValues = [
    0n,
    9007199254740992n,
    9007199254740993n,
    9223372036854775807n,
    18446744073709551615n,
  ] as const;

  it("round-trips exact signed and unsigned 64-bit values across runtimes", async () => {
    const source = `({
      signed: new BigInt64Array([
        1n,
        9007199254740992n,
        9007199254740993n,
        -9007199254740993n,
        9223372036854775807n,
        -9223372036854775808n
      ]),
      unsigned: new BigUint64Array([
        0n,
        9007199254740992n,
        9007199254740993n,
        9223372036854775807n,
        18446744073709551615n
      ])
    })`;
    const quickjs = await evaluateInRuntime("quickjs", source);
    const vm = await evaluateInRuntime("vm", source);

    for (const result of [quickjs, vm]) {
      expect(result.ok).toBe(true);
      expect(result.truncated).toBe(false);

      const record = recordOf(result.value);

      expect(record.signed).toBeInstanceOf(BigInt64Array);
      expect(record.unsigned).toBeInstanceOf(BigUint64Array);

      if (!(record.signed instanceof BigInt64Array)) {
        throw new TypeError("expected BigInt64Array");
      }
      if (!(record.unsigned instanceof BigUint64Array)) {
        throw new TypeError("expected BigUint64Array");
      }

      expect(Array.from(record.signed)).toEqual([...signedValues]);
      expect(Array.from(record.unsigned)).toEqual([...unsignedValues]);

      const signed = Array.from(record.signed);

      expect(signed[1]).not.toBe(signed[2]);

      const unsigned = Array.from(record.unsigned);

      expect(unsigned[1]).not.toBe(unsigned[2]);
    }

    expect(quickjs.value).toEqual(vm.value);
  });

  it("decodes marked bigint protocol nodes exactly and refuses ambiguous ones", () => {
    const limits = {
      maxResultDepth: 8,
      maxResultEntries: 10,
      maxStringLength: 32,
    };
    const accepted = normalizeResultPayload(
      {
        node: {
          type: "typed",
          ctor: "BigInt64Array",
          itemType: "bigint",
          items: ["9007199254740993", "-9223372036854775808"],
        },
        truncated: false,
      },
      limits
    );

    expect(accepted.truncated).toBe(false);
    expect(accepted.value).toBeInstanceOf(BigInt64Array);

    if (!(accepted.value instanceof BigInt64Array)) {
      throw new TypeError("expected BigInt64Array");
    }

    expect(Array.from(accepted.value)).toEqual([
      9007199254740993n,
      -9223372036854775808n,
    ]);

    const acceptedUnsigned = normalizeResultPayload(
      {
        node: {
          type: "typed",
          ctor: "BigUint64Array",
          itemType: "bigint",
          items: ["9223372036854775808", "18446744073709551615"],
        },
        truncated: false,
      },
      limits
    );

    expect(acceptedUnsigned.truncated).toBe(false);
    expect(acceptedUnsigned.value).toBeInstanceOf(BigUint64Array);

    if (!(acceptedUnsigned.value instanceof BigUint64Array)) {
      throw new TypeError("expected BigUint64Array");
    }

    expect(Array.from(acceptedUnsigned.value)).toEqual([
      9223372036854775808n,
      18446744073709551615n,
    ]);

    const refused = [
      {
        type: "typed",
        ctor: "BigInt64Array",
        items: ["1"],
      },
      {
        type: "typed",
        ctor: "BigInt64Array",
        itemType: "bigint",
        items: [1],
      },
      {
        type: "typed",
        ctor: "BigInt64Array",
        itemType: "bigint",
        items: ["9223372036854775808"],
      },
      {
        type: "typed",
        ctor: "BigInt64Array",
        itemType: "bigint",
        items: ["-9223372036854775809"],
      },
      {
        type: "typed",
        ctor: "BigUint64Array",
        itemType: "bigint",
        items: ["-1"],
      },
      {
        type: "typed",
        ctor: "BigUint64Array",
        itemType: "bigint",
        items: ["18446744073709551616"],
      },
      {
        type: "typed",
        ctor: "BigInt64Array",
        itemType: "bigint",
        items: ["0x10"],
      },
      {
        type: "typed",
        ctor: "BigInt64Array",
        itemType: "bigint",
        items: ["01"],
      },
      {
        type: "typed",
        ctor: "Uint8Array",
        itemType: "bigint",
        items: ["1"],
      },
      {
        type: "typed",
        ctor: "BigInt64Array",
        itemType: "number",
        items: ["1"],
      },
      {
        type: "typed",
        ctor: "BigInt64Array",
        itemType: "bigint",
        items: ["1".repeat(33)],
      },
    ] as const;

    for (const node of refused) {
      expect(
        normalizeResultPayload({ node, truncated: false }, limits),
        JSON.stringify(node)
      ).toEqual({ value: undefined, truncated: true });
    }
  });

  it("fails closed when a bigint element exceeds maxStringLength", async () => {
    const source = "new BigInt64Array([9223372036854775807n])";
    const quickjs = await evaluateInRuntime("quickjs", source, {
      maxStringLength: 10,
    });
    const vm = await evaluateInRuntime("vm", source, {
      maxStringLength: 10,
    });

    expect(quickjs.ok).toBe(true);
    expect(vm.ok).toBe(true);
    expect(quickjs.truncated).toBe(true);
    expect(vm.truncated).toBe(true);
    expect(quickjs.value).toEqual({ $type: "truncated", reason: "string" });
    expect(vm.value).toEqual(quickjs.value);
  });

  it("accepts negative integer arities and rejects non-integer arities", () => {
    expect(
      normalizeResultPayload({
        node: { type: "function", name: "f", length: -3 },
        truncated: false,
      })
    ).toEqual({
      value: { $type: "function", name: "f", length: -3 },
      truncated: false,
    });
    expect(
      normalizeResultPayload({
        node: {
          type: "accessor",
          get: true,
          set: false,
          getterName: "g",
          getterLength: -2,
        },
        truncated: false,
      })
    ).toEqual({
      value: {
        $type: "accessor",
        get: true,
        set: false,
        getterName: "g",
        getterLength: -2,
      },
      truncated: false,
    });
    expect(
      normalizeResultPayload({
        node: { type: "function", name: "f", length: 1.5 },
        truncated: false,
      })
    ).toEqual({ value: undefined, truncated: true });
    expect(
      normalizeResultPayload({
        node: {
          type: "accessor",
          get: true,
          set: false,
          getterName: "g",
          getterLength: -1.5,
        },
        truncated: false,
      })
    ).toEqual({ value: undefined, truncated: true });
  });
});
