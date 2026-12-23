import {
  createSandbox,
  getRuntime,
  normalizeLimits,
  resolveConfig,
} from "@cj/engine";
import type { DecodedValue } from "@cj/engine/runtime/serialize.js";
import { describe, expect, it } from "vitest";

import { recordOf, withSandbox } from "./sandbox-fixture.js";

const RUNTIMES = ["quickjs", "vm"] as const;

const asArray: (value: DecodedValue) => DecodedValue[] = (value) => {
  if (!Array.isArray(value)) {
    throw new TypeError("expected a decoded array");
  }

  return value;
};

describe("adversarial execution bounds", () => {
  for (const runtime of RUNTIMES) {
    it(`${runtime}: interrupts an infinite loop`, async () => {
      await withSandbox(
        {
          runtime,
          limits: { timeoutMs: 80 },
        },
        (sandbox) => {
          const result = sandbox.evaluate("while (true) {}");

          expect(result.ok).toBe(false);
          expect(result.timedOut).toBe(true);
        }
      );
    });

    it(`${runtime}: closes constructor-chain host escapes`, async () => {
      await withSandbox({ runtime }, (sandbox) => {
        const result = sandbox.evaluate(`
          (function () {
            var attempts = [];
            function attempt(label, fn) {
              try {
                var value = fn();
                attempts.push([label, typeof value === "string" ? value : typeof value]);
              } catch (error) {
                attempts.push([label, "blocked:" + error.name]);
              }
            }
            function readProcess() { return "return typeof process"; }
            attempt("this", function () { return this.constructor.constructor(readProcess())(); }.bind(this));
            attempt("object", function () { return ({}).constructor.constructor(readProcess())(); });
            attempt("function", function () { return (function () {}).constructor.constructor(readProcess())(); });
            attempt("array", function () { return [].constructor.constructor(readProcess())(); });
            attempt("string", function () { return "".constructor.constructor(readProcess())(); });
            attempt("regexp", function () { return /x/.constructor.constructor(readProcess())(); });
            return attempts;
          })()
        `);

        expect(result.ok).toBe(true);

        for (const attempt of asArray(result.value)) {
          if (!Array.isArray(attempt)) {
            throw new TypeError("expected an attempt tuple");
          }

          const [label, value] = attempt;

          expect(value, String(label)).not.toBe("object");
          expect(value, String(label)).not.toBe("function");
          expect(
            ["undefined", "blocked:EvalError", "blocked:TypeError"],
            String(label)
          ).toContain(value);
        }
      });
    });
  }

  it("quickjs: enforces the memory limit", async () => {
    await withSandbox(
      {
        runtime: "quickjs",
        limits: { timeoutMs: 1000, memoryLimitBytes: 4 * 1024 * 1024 },
      },
      (sandbox) => {
        const result = sandbox.evaluate('"x".repeat(20000000)');

        expect(result.ok).toBe(false);

        if (!result.error) {
          throw new Error("expected a memory-limit error");
        }

        expect(result.error.message).toMatch(/memory|interrupt/i);
      }
    );
  });

  it("quickjs: enforces the result string limit", async () => {
    await withSandbox(
      {
        runtime: "quickjs",
        limits: { timeoutMs: 1000, maxStringLength: 10 },
      },
      (sandbox) => {
        const result = sandbox.evaluate('"x".repeat(100)');

        expect(result.ok).toBe(true);
        expect(result.truncated).toBe(true);
        expect(result.value).toHaveLength(10);
      }
    );
  });

  it("does not re-read bootstrap state through guest globals", async () => {
    await withSandbox({ runtime: "quickjs" }, (sandbox) => {
      sandbox.evaluate(
        "globalThis.__cj_serialize = function () { return { hacked: true }; }; globalThis.__cj_drain_logs = function () { return { entries: [{ level: 'x', text: 'hacked' }], dropped: 0 }; };"
      );
      const result = sandbox.evaluate("({ clean: true })");

      expect(result.value).toEqual({ clean: true });
      expect(result.logs).toEqual([]);
    });
  });

  it("has the same environment source under both runtimes", async () => {
    const quickjs = await createSandbox({ runtime: "quickjs" });
    const vm = await createSandbox({ runtime: "vm" });

    try {
      expect(vm.environmentHash).toBe(quickjs.environmentHash);
      expect(vm.environmentSource()).toBe(quickjs.environmentSource());
    } finally {
      await quickjs.dispose();
      await vm.dispose();
    }
  });
});

describe("guest -> host serialization allowlist", () => {
  it("does not instantiate a host global from a guest-controlled typed-array name", async () => {
    await withSandbox({ runtime: "quickjs" }, (sandbox) => {
      const result = sandbox.evaluate(`
        (function () {
          class X extends Uint8Array {}
          Object.defineProperty(X, "name", { value: "BroadcastChannel" });
          return new X([1]);
        })()
      `);

      expect(result.ok).toBe(true);
      expect(result.value).toEqual({
        $type: "typed",
        ctor: "BroadcastChannel",
        items: [1],
      });
      expect(result.value).not.toBeInstanceOf(Uint8Array);
    });
  });
});

describe("runtime boundary hardening", () => {
  it("normalizes thrown guest values consistently across runtimes", async () => {
    const quickjs = await createSandbox({ runtime: "quickjs" });
    const vm = await createSandbox({ runtime: "vm" });
    const sources = [
      "(function () { throw [1, 2]; })()",
      '(function () { throw { name: "Plain", message: "boom" }; })()',
      "(function () { throw function named() {}; })()",
      '(function () { throw new Error("boom"); })()',
      '(function () { var e = new Error("coded"); e.code = 42; throw e; })()',
    ];

    try {
      for (const source of sources) {
        const left = quickjs.evaluate(source);
        const right = vm.evaluate(source);

        expect(left.ok, source).toBe(false);
        expect(right.ok, source).toBe(false);
        expect(right.error, source).toEqual(left.error);
      }
    } finally {
      await quickjs.dispose();
      await vm.dispose();
    }
  });

  it("vm: describes hostile thrown objects without invoking getters or Proxy traps", async () => {
    await withSandbox({ runtime: "vm" }, (sandbox) => {
      sandbox.evaluate("globalThis.touched = false;");
      const getterResult = sandbox.evaluate(`
        (function () {
          var value = {};
          Object.defineProperty(value, "name", {
            get: function () { globalThis.touched = true; return "X"; }
          });
          throw value;
        })()
      `);

      expect(getterResult.ok).toBe(false);
      expect(getterResult.error?.name).toBe("Throw:object");
      expect(sandbox.evaluate("touched").value).toBe(false);

      const proxyResult = sandbox.evaluate(`
        throw new Proxy({}, {
          get: function () { throw new Error("get trap"); },
          getOwnPropertyDescriptor: function () { throw new Error("descriptor trap"); }
        })
      `);

      expect(proxyResult.ok).toBe(false);
      expect(proxyResult.error?.name).toBe("Throw:object");
    });
  });

  it("quickjs: describes rejected errors and thrown codes without invoking guest getters or Proxy traps", async () => {
    await withSandbox({ runtime: "quickjs" }, (sandbox) => {
      const rejection = sandbox.evaluate(`
        (function () {
          globalThis.getterTouched = 0;
          var error = new Error("boom");
          Object.defineProperty(error, "name", {
            get: function () { globalThis.getterTouched += 1; return "GetterName"; }
          });
          Promise.reject(error);
          return 0;
        })()
      `);

      expect(rejection.ok).toBe(true);
      expect(rejection.asyncError).toEqual({
        name: "Error",
        message: "boom",
        code: null,
      });
      expect(sandbox.evaluate("getterTouched").value).toBe(0);

      const proxyRejection = sandbox.evaluate(`
        (function () {
          globalThis.proxyTouched = 0;
          var proxy = new Proxy({}, {
            get: function (target, key) {
              if (key === "name" || key === "message") globalThis.proxyTouched += 1;
              return undefined;
            },
            getOwnPropertyDescriptor: function () {
              globalThis.proxyTouched += 1;
              return undefined;
            }
          });
          Promise.reject(proxy);
          return 0;
        })()
      `);

      expect(proxyRejection.asyncError).toEqual({
        name: "Throw:object",
        message: "",
        code: null,
      });
      expect(sandbox.evaluate("proxyTouched").value).toBe(0);

      const codeGetter = sandbox.evaluate(`
        (function () {
          globalThis.codeTouched = 0;
          var error = new Error("boom");
          Object.defineProperty(error, "code", {
            get: function () { globalThis.codeTouched += 1; return "SPOOF"; }
          });
          throw error;
        })()
      `);

      expect(codeGetter).toMatchObject({
        ok: false,
        error: { name: "Error", message: "boom", code: null },
      });
      expect(sandbox.evaluate("codeTouched").value).toBe(0);

      const coded = sandbox.evaluate(`
        (function () {
          var error = new Error("boom");
          error.code = "A";
          Promise.reject(error);
          return 0;
        })()
      `);

      expect(coded.asyncError).toEqual({
        name: "Error",
        message: "boom",
        code: "A",
      });
    });
  });

  it("vm: decodes guest results without invoking guest Array prototype methods", async () => {
    await withSandbox({ runtime: "vm" }, (sandbox) => {
      const result = sandbox.evaluate(`
        (function () {
          var set = new Set();
          set.add(1);
          set.add(2);
          var typed = new Uint8Array(2);
          typed[0] = 3;
          typed[1] = 4;
          Array.prototype.map = function () { throw new Error("guest map ran"); };
          Array.prototype[Symbol.iterator] = function () { throw new Error("guest iterator ran"); };
          return { set: set, typed: typed, object: { a: 1 } };
        })()
      `);

      expect(result.ok).toBe(true);

      const value = recordOf(result.value);
      const decodedSet = value.set;

      if (!(decodedSet instanceof Set)) {
        throw new TypeError("expected a decoded Set");
      }

      expect([...decodedSet]).toEqual([1, 2]);

      const decodedTyped = value.typed;

      if (!(decodedTyped instanceof Uint8Array)) {
        throw new TypeError("expected a decoded Uint8Array");
      }

      expect(Array.from(decodedTyped)).toEqual([3, 4]);
      expect(recordOf(value.object).a).toBe(1);
    });
  });

  it("vm: ignores polluted Object.prototype getters while decoding guest errors", async () => {
    await withSandbox({ runtime: "vm" }, (sandbox) => {
      const result = sandbox.evaluate(`
        (function () {
          Object.defineProperty(Object.prototype, "stack", {
            configurable: true,
            get: function () { globalThis.prototypeTouched = true; return "leak"; }
          });
          var error = new Error("x");
          try { error.stack = undefined; } catch (ignored) {}
          return error;
        })()
      `);

      expect(result.ok).toBe(true);
      expect(result.value).toEqual({
        $type: "error",
        name: "Error",
        message: "x",
      });
      expect(sandbox.evaluate("typeof prototypeTouched").value).toBe(
        "undefined"
      );
    });
  });

  for (const runtime of RUNTIMES) {
    it(`${runtime}: bounds error messages and log text by maxStringLength`, async () => {
      await withSandbox(
        {
          runtime,
          limits: { timeoutMs: 1000, maxStringLength: 16 },
        },
        (sandbox) => {
          const thrown = sandbox.evaluate('throw new Error("x".repeat(100))');

          expect(thrown.ok).toBe(false);
          expect(thrown.truncated).toBe(true);
          expect(thrown.error?.message.length).toBeLessThanOrEqual(16);

          const logged = sandbox.evaluate('console.log("y".repeat(100)); 0');

          expect(logged.ok).toBe(true);
          expect(logged.logs).toHaveLength(1);
          expect(logged.logs[0]?.text.length).toBeLessThanOrEqual(16);
          expect(logged.logs[0]?.text.endsWith("…")).toBe(true);
        }
      );
    });
  }

  it("quickjs: does not treat a guest message containing interrupt as a timeout", async () => {
    await withSandbox({ runtime: "quickjs" }, (sandbox) => {
      const result = sandbox.evaluate("throw new Error('interrupted')");

      expect(result.ok).toBe(false);
      expect(result.timedOut).toBe(false);
      expect(result.error?.message).toBe("interrupted");
    });
  });

  for (const runtimeId of RUNTIMES) {
    it(`${runtimeId}: dispose is idempotent and captureGlobal refuses after disposal`, async () => {
      const runtime = getRuntime(runtimeId);
      const instance = await runtime.create({
        config: resolveConfig({}),
        limits: normalizeLimits({ timeoutMs: 500 }),
      });

      await instance.dispose();

      await expect(instance.dispose()).resolves.toBeUndefined();

      const captureGlobal = instance.captureGlobal;

      if (!captureGlobal) {
        throw new Error("runtime instance must expose captureGlobal");
      }

      expect(() => captureGlobal("__cj_none")).toThrow(/disposed/);
      expect(instance.evaluate("1").ok).toBe(false);
    });
  }
});
