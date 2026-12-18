import { setImmediate as yieldImmediate } from "node:timers/promises";

import {
  createSandbox,
  decodeValue,
  describeObservable,
  getRuntime,
  hashJson,
  normalizeLimits,
  resolveConfig,
  stableStringify,
  verifyEquivalence,
} from "@cj/engine";
import type { ReplayOptions } from "@cj/engine/equivalence.js";
import type { JsonSerializable } from "@cj/engine/hash.js";
import { normalizeResultPayload } from "@cj/engine/runtime/normalize.js";
import { describeThrown } from "@cj/engine/runtime/result.js";
import { describe, expect, it } from "vitest";

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- test helper intentionally mirrors non-JSON inputs
const jsonValue = (value: unknown) => {
  // SAFETY: tests intentionally feed non-JSON inputs to verify JSON mirroring.
  return value as JsonSerializable;
};

describe("wave 6: vm bridge and async guard hardening", () => {
  it("keeps working when guest code replaces globalThis with a Proxy", async () => {
    const sandbox = await createSandbox({
      runtime: "vm",
      limits: { timeoutMs: 500 },
    });

    try {
      const setup = sandbox.evaluate(`(function () {
        var root = globalThis;
        root.bridgeTraps = 0;
        root.globalThis = new Proxy({}, {
          get: function () {
            root.bridgeTraps += 1;
            return function () { return 999; };
          }
        });
        return 1;
      })()`);

      expect(setup.ok).toBe(true);
      expect(setup.value).toBe(1);
      expect(setup.truncated).toBe(false);

      const next = sandbox.evaluate("({ ok: 2 })");

      expect(next.ok).toBe(true);
      expect(next.value).toEqual({ ok: 2 });
      expect(next.truncated).toBe(false);
      expect(sandbox.evaluate("bridgeTraps").value).toBe(0);
    } finally {
      await sandbox.dispose();
    }
  });

  it("attributes async rejections to the originating vm sandbox", async () => {
    const first = await createSandbox({
      runtime: "vm",
      limits: { timeoutMs: 500 },
    });
    const second = await createSandbox({
      runtime: "vm",
      limits: { timeoutMs: 500 },
    });

    try {
      expect(
        first.evaluate('Promise.reject(new Error("first-error")); 0').ok
      ).toBe(true);
      expect(
        second.evaluate('Promise.reject(new Error("second-error")); 0').ok
      ).toBe(true);

      await yieldImmediate();

      const secondObserved = second.evaluate("0");
      const firstObserved = first.evaluate("0");

      expect(secondObserved.asyncError).toEqual({
        name: "Error",
        message: "second-error",
        code: null,
      });
      expect(firstObserved.asyncError).toEqual({
        name: "Error",
        message: "first-error",
        code: null,
      });
    } finally {
      await first.dispose();
      await second.dispose();
    }
  });
});

const CAPTURE_RUNTIMES = ["vm", "quickjs"] as const;
const CAPTURE_LIMITS = normalizeLimits({ timeoutMs: 500 });

async function openCaptureRuntime(
  runtimeId: (typeof CAPTURE_RUNTIMES)[number]
) {
  const instance = await getRuntime(runtimeId).create({
    config: resolveConfig({}),
    limits: CAPTURE_LIMITS,
  });
  const captureGlobal = instance.captureGlobal;
  const invokeCaptured = instance.invokeCaptured;

  if (!captureGlobal || !invokeCaptured) {
    throw new Error(`${runtimeId} runtime must expose capture APIs`);
  }

  return { instance, captureGlobal, invokeCaptured };
}

describe("wave 6: captured handle ownership contract", () => {
  for (const runtimeId of CAPTURE_RUNTIMES) {
    it(`${runtimeId}: captures, removes globals and invokes owned handles repeatedly`, async () => {
      const { instance, captureGlobal, invokeCaptured } =
        await openCaptureRuntime(runtimeId);

      try {
        const setup = instance.evaluate(`(function () {
          var root = globalThis;
          root.touched = 0;
          root.__cj_count = 0;
          Object.defineProperty(root, "__cj_getter", {
            configurable: true,
            get: function () {
              root.touched += 1;
              return function () { return 1; };
            }
          });
          root.__cj_target = function () {
            root.__cj_count += 1;
            return root.__cj_count * 7;
          };
          Object.defineProperty(root, "__cj_fixed", {
            value: function () {},
            configurable: false
          });
          root.globalThis = null;
          return 0;
        })()`);

        expect(setup.ok).toBe(true);
        expect(() => captureGlobal("__cj_getter")).toThrow(/missing bootstrap/);
        expect(instance.evaluate("touched").value).toBe(0);

        const handle = captureGlobal("__cj_target");

        for (const expected of [7, 14, 21]) {
          const invoked = invokeCaptured(handle);

          expect(invoked.ok).toBe(true);
          expect(invoked.value).toBe(expected);
          expect(invoked.truncated).toBe(false);
        }

        expect(instance.evaluate("typeof __cj_target").value).toBe("undefined");
        expect(instance.evaluate("__cj_count").value).toBe(3);

        expect(() => captureGlobal("__cj_fixed")).toThrow(/delete|remove/i);
        expect(instance.evaluate("typeof __cj_fixed").value).toBe("function");
      } finally {
        await instance.dispose();
      }
    });

    it(`${runtimeId}: refuses live foreign handles without executing them`, async () => {
      const owner = await openCaptureRuntime(runtimeId);
      const caller = await openCaptureRuntime(runtimeId);

      try {
        owner.instance.evaluate(`globalThis.__cj_side_effects = 0;
          globalThis.__cj_foreign = function () {
            globalThis.__cj_side_effects += 1;
            return 11;
          }; 0`);
        const foreign = owner.captureGlobal("__cj_foreign");
        const refused = caller.invokeCaptured(foreign);

        expect(refused.ok).toBe(false);
        expect(refused.truncated).toBe(true);
        expect(refused.error?.message).toMatch(/invalid/);
        expect(owner.instance.evaluate("__cj_side_effects").value).toBe(0);

        const stillOwned = owner.invokeCaptured(foreign);

        expect(stillOwned.ok).toBe(true);
        expect(stillOwned.value).toBe(11);
        expect(owner.instance.evaluate("__cj_side_effects").value).toBe(1);
      } finally {
        await owner.instance.dispose();
        await caller.instance.dispose();
      }
    });

    it(`${runtimeId}: refuses forged and disposed-instance handles without executing them`, async () => {
      const forgedEffects = { count: 0 };
      const forged = () => {
        forgedEffects.count += 1;
        return 1;
      };
      const live = await openCaptureRuntime(runtimeId);
      const source = await openCaptureRuntime(runtimeId);
      const caller = await openCaptureRuntime(runtimeId);

      try {
        // SAFETY: tests intentionally pass a host function to verify forged
        // handle refusal.
        const forgedHandle = forged as never;
        const forgedResult = live.invokeCaptured(forgedHandle);

        expect(forgedResult.ok).toBe(false);
        expect(forgedResult.truncated).toBe(true);
        expect(forgedResult.error?.message).toMatch(/invalid/);
        expect(forgedEffects.count).toBe(0);

        // SAFETY: tests intentionally pass a malformed handle object.
        const malformedHandle = {} as never;
        const objectResult = live.invokeCaptured(malformedHandle);

        expect(objectResult.ok).toBe(false);
        expect(objectResult.truncated).toBe(true);
        expect(objectResult.error?.message).toMatch(/invalid/);

        const throwingGetter = {
          get vm() {
            throw new Error("boom");
          },
        };
        // SAFETY: tests intentionally pass a hostile forged handle object.
        const getterHandle = throwingGetter as never;
        const getterResult = live.invokeCaptured(getterHandle);

        expect(getterResult.ok).toBe(false);
        expect(getterResult.truncated).toBe(true);
        expect(getterResult.error?.message).toMatch(/invalid/);

        const throwingProxy = new Proxy(
          {},
          {
            get() {
              throw new Error("boom");
            },
          }
        );
        // SAFETY: tests intentionally pass a Proxy handle with throwing traps.
        const proxyHandle = throwingProxy as never;
        const proxyResult = live.invokeCaptured(proxyHandle);

        expect(proxyResult.ok).toBe(false);
        expect(proxyResult.truncated).toBe(true);
        expect(proxyResult.error?.message).toMatch(/invalid/);

        source.instance.evaluate(
          'globalThis.__cj_source = function () { throw new Error("should-not-run"); }; 0'
        );
        const sourceHandle = source.captureGlobal("__cj_source");

        await source.instance.dispose();

        const fromDisposedSource = live.invokeCaptured(sourceHandle);

        expect(fromDisposedSource.ok).toBe(false);
        expect(fromDisposedSource.truncated).toBe(true);
        expect(fromDisposedSource.error?.message).toMatch(/invalid/);
        expect(fromDisposedSource.error?.message).not.toMatch(/should-not-run/);

        caller.instance.evaluate(
          'globalThis.__cj_caller = function () { throw new Error("should-not-run"); }; 0'
        );
        const callerHandle = caller.captureGlobal("__cj_caller");

        await caller.instance.dispose();

        const fromDisposedCaller = caller.invokeCaptured(callerHandle);

        expect(fromDisposedCaller.ok).toBe(false);
        expect(fromDisposedCaller.truncated).toBe(true);
        expect(fromDisposedCaller.error?.message).toMatch(/disposed/);
      } finally {
        await live.instance.dispose();
        await source.instance.dispose();
        await caller.instance.dispose();
      }
    });
  }
});

describe("wave 6: snapshot observation fail-closed hardening", () => {
  it("normalizes timer delay once so coercing delays cannot hide pending work", async () => {
    const program = (label: string) => `(function () {
      var calls = 0;
      var delay = {
        valueOf: function () {
          calls += 1;
          return calls === 1 ? 0 : 5000;
        }
      };
      setTimeout(function () { console.log(${JSON.stringify(label)}); }, delay);
      return 0;
    })()`;

    const report = await verifyEquivalence(program("A"), program("B"), {
      replays: 1,
    });

    expect(report.status).toBe("different");
    expect(report.original.truncated).toBe(false);
    expect(report.restored.truncated).toBe(false);
  });

  it("does not invoke guest getters while building the snapshot state", async () => {
    const accessorProgram = (hidden: number) => `(function () {
      var getter = function () {};
      Object.defineProperty(getter, "name", {
        get: function () {
          globalThis.__hidden = 0;
          return "getter";
        }
      });
      Object.defineProperty(globalThis, "__probe", {
        configurable: true,
        get: getter
      });
      globalThis.__hidden = ${hidden};
      return 0;
    })()`;

    const accessorReport = await verifyEquivalence(
      accessorProgram(1),
      accessorProgram(2),
      { replays: 1 }
    );

    expect(accessorReport.status).toBe("different");

    const envProgram = (cookie: string) => `(function () {
      var fake = function () {};
      Object.defineProperty(fake, "name", {
        get: function () {
          document.cookie = "x=H";
          return "setTimeout";
        }
      });
      globalThis.setTimeout = fake;
      document.cookie = ${JSON.stringify(cookie)};
      return 0;
    })()`;

    const envReport = await verifyEquivalence(
      envProgram("x=A"),
      envProgram("x=B"),
      { replays: 1 }
    );

    expect(envReport.status).toBe("different");

    const proxyProgram = (cookie: string) => `(function () {
      var fake = new Proxy(function () {}, {
        getOwnPropertyDescriptor: function () {
          document.cookie = "x=H";
          return undefined;
        }
      });
      Object.keys = fake;
      document.cookie = ${JSON.stringify(cookie)};
      return 0;
    })()`;

    const proxyReport = await verifyEquivalence(
      proxyProgram("x=A"),
      proxyProgram("x=B"),
      { replays: 1 }
    );

    expect(proxyReport.status).toBe("different");
  });

  it("observes storage entries named length without invoking guest accessors", async () => {
    const report = await verifyEquivalence(
      'localStorage.setItem("length", "A"); 0',
      'localStorage.setItem("length", "B"); 0',
      { replays: 1 }
    );

    expect(report.status).toBe("different");

    const seeded = await verifyEquivalence(
      'localStorage.setItem("x", "A"); 0',
      'localStorage.setItem("x", "B"); 0',
      {
        replays: 1,
        overrides: { storage: { local: { key: "v", getItem: "w" } } },
      }
    );

    expect(seeded.status).toBe("different");
  });
});

describe("wave 6: equivalence replay metadata", () => {
  it("refuses equivalence when original and restored use different runtimes", async () => {
    let reads = 0;
    const options: ReplayOptions = { replays: 1 };

    Object.defineProperty(options, "runtime", {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? "quickjs" : "vm";
      },
    });

    const report = await verifyEquivalence("1", "1", options);

    expect(report.runtimeAccepted).toBe(false);
    expect(report.configMatch).toBe(false);
    expect(report.status).toBe("inconclusive");
  });
});

describe("wave 6: serialization and error description correctness", () => {
  it("distinguishes decoded errors from plain objects with an error tag", async () => {
    const report = await verifyEquivalence(
      "new Error('x')",
      "({$type:'error',name:'Error',message:'x'})",
      { replays: 1 }
    );

    expect(report.status).toBe("different");

    const decodedError = decodeValue({
      type: "error",
      name: "Error",
      message: "x",
    });
    const plainObject = decodeValue({
      type: "object",
      entries: [
        ["$type", { type: "string", value: "error" }],
        ["name", { type: "string", value: "Error" }],
        ["message", { type: "string", value: "x" }],
      ],
    });

    expect(describeObservable(decodedError)).toBe("Error(Error:x)");
    expect(describeObservable(plainObject)).not.toBe("Error(Error:x)");
  });

  it("scrubs additional host path prefixes from decoded error stacks", () => {
    const decoded = decodeValue({
      type: "error",
      name: "Error",
      message: "boom",
      stack:
        "Error: boom\n    at /private/secret/app.js:1:1\n    at /tmp/x.js:2:2\n    at /opt/tool/x.js:3:3\n    at C:\\secret\\x.js:4:4\n    at https://example.com/:5:5",
    });

    expect(decoded).toEqual({
      $type: "error",
      name: "Error",
      message: "boom",
      stack: "Error: boom\n    at https://example.com/:5:5",
    });
  });

  it("fails closed for sparse typed-array and array protocol payloads", () => {
    const items = Array.from<unknown>({ length: 2 });
    items[1] = 1;

    expect(
      normalizeResultPayload({
        node: { type: "typed", ctor: "Uint8Array", items },
        truncated: false,
      })
    ).toEqual({ value: undefined, truncated: true });

    expect(
      normalizeResultPayload({
        node: { type: "array", items },
        truncated: false,
      })
    ).toEqual({ value: undefined, truncated: true });
  });

  it("fails closed when required serialized fields are missing", () => {
    const malformedNodes = [
      { type: "boolean" },
      { type: "number" },
      { type: "string" },
      { type: "array" },
      { type: "object" },
      { type: "error" },
      { type: "function" },
      { type: "date" },
      { type: "regexp" },
      { type: "typed" },
    ];

    for (const node of malformedNodes) {
      expect(
        normalizeResultPayload({ node, truncated: false }),
        node.type
      ).toEqual({ value: undefined, truncated: true });
    }
  });

  it("describes thrown symbols consistently across runtimes", async () => {
    const quickjs = await createSandbox({
      runtime: "quickjs",
      limits: { timeoutMs: 500 },
    });
    const vm = await createSandbox({
      runtime: "vm",
      limits: { timeoutMs: 500 },
    });
    const cases = [
      ['throw Symbol("x")', "Symbol(x)"],
      ["throw Symbol()", "Symbol()"],
      ["throw Symbol.iterator", "Symbol(Symbol.iterator)"],
    ] as const;

    try {
      for (const [source, message] of cases) {
        const left = quickjs.evaluate(source);
        const right = vm.evaluate(source);

        expect(left.ok, source).toBe(false);
        expect(right.ok, source).toBe(false);
        expect(left.error, source).toEqual({
          name: "Throw:symbol",
          message,
          code: null,
        });
        expect(right.error, source).toEqual(left.error);
      }

      const rejected = quickjs.evaluate('Promise.reject(Symbol("r")); 0');

      expect(rejected.ok).toBe(true);
      expect(rejected.asyncError).toEqual({
        name: "Throw:symbol",
        message: "Symbol(r)",
        code: null,
      });
    } finally {
      await quickjs.dispose();
      await vm.dispose();
    }
  });

  it("describes thrown Proxy functions consistently across runtimes without traps", async () => {
    const quickjs = await createSandbox({
      runtime: "quickjs",
      limits: { timeoutMs: 500 },
    });
    const vm = await createSandbox({
      runtime: "vm",
      limits: { timeoutMs: 500 },
    });
    const source = `(function () {
      globalThis.__proxyTouched = 0;
      var proxy = new Proxy(function () {}, {
        get: function () { globalThis.__proxyTouched += 1; return undefined; },
        getOwnPropertyDescriptor: function () {
          globalThis.__proxyTouched += 1;
          return undefined;
        }
      });
      throw proxy;
    })()`;

    try {
      let touched = 0;
      const proxy = new Proxy(() => {}, {
        get() {
          touched += 1;
        },
        getOwnPropertyDescriptor() {
          touched += 1;
        },
      });

      expect(describeThrown(proxy)).toEqual({
        name: "Throw:object",
        message: "",
        code: null,
      });
      expect(touched).toBe(0);

      const left = quickjs.evaluate(source);
      const right = vm.evaluate(source);

      expect(left.ok).toBe(false);
      expect(right.ok).toBe(false);
      expect(right.error).toEqual(left.error);
      expect(right.error).toEqual({
        name: "Throw:object",
        message: "",
        code: null,
      });
      expect(vm.evaluate("__proxyTouched").value).toBe(0);
    } finally {
      await quickjs.dispose();
      await vm.dispose();
    }
  });
});

describe("wave 6: engine hash/stable stringification", () => {
  it("mirrors JSON toJSON and boxed primitive semantics", () => {
    const inner = {
      toJSON(key: string) {
        return { key, sawThis: this === inner };
      },
    };
    const value = jsonValue({
      z: new Date(0),
      a: new Object(3),
      b: new Object("x"),
      c: new Object(false),
      d: inner,
      e: [{ toJSON: () => {} }, undefined],
      f: { toJSON: () => {} },
    });

    expect(stableStringify(value)).toBe(
      '{"a":3,"b":"x","c":false,"d":{"key":"d","sawThis":true},"e":[null,null],"z":"1970-01-01T00:00:00.000Z"}'
    );
    expect(stableStringify(jsonValue(new Date(0)))).toBe(
      '"1970-01-01T00:00:00.000Z"'
    );
    expect(hashJson(jsonValue(new Date(0)))).not.toBe(hashJson({}));
  });

  it("rejects circular values with a controlled TypeError", () => {
    interface CycleNode {
      self?: CycleNode;
    }

    const objectCycle: CycleNode = {};
    objectCycle.self = objectCycle;

    expect(() => stableStringify(jsonValue(objectCycle))).toThrow(TypeError);
    expect(() => stableStringify(jsonValue(objectCycle))).toThrow(/circular/i);

    const arrayCycle: unknown[] = [];
    arrayCycle.push(arrayCycle);

    expect(() => stableStringify(jsonValue(arrayCycle))).toThrow(TypeError);
    expect(() => stableStringify(jsonValue(arrayCycle))).toThrow(/circular/i);

    const shared = { a: 1 };

    expect(stableStringify(jsonValue([shared, shared]))).toBe(
      '[{"a":1},{"a":1}]'
    );
  });

  it("keeps own __proto__ payloads bound into hashes", () => {
    const parsed = JSON.parse('{"__proto__":{"polluted":true},"a":1}');
    const plain = JSON.parse('{"a":1}');

    expect(stableStringify(jsonValue(parsed))).toBe(
      '{"__proto__":{"polluted":true},"a":1}'
    );
    expect(hashJson(jsonValue(parsed))).not.toBe(hashJson(jsonValue(plain)));
    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
  });
});
