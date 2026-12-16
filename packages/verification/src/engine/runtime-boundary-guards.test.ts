import { resolveConfig } from "@cj/engine";
import type { JsonObject } from "@cj/engine/hash.js";
import {
  normalizeDrainPayload,
  normalizeLogs,
  normalizeResultPayload,
} from "@cj/engine/runtime/normalize.js";
import { describeThrown, sanitizeMessage } from "@cj/engine/runtime/result.js";
import { decodeValue, describeValue } from "@cj/engine/runtime/serialize.js";
import { browserScriptUrl } from "@cj/engine/shim/environment.js";
import { describe, expect, it } from "vitest";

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
