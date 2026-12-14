import { createSandbox } from "@cj/engine";
import type { DecodedValue } from "@cj/engine/runtime/serialize.js";
import { describe, expect, it } from "vitest";

import { withSandbox } from "./sandbox-fixture.js";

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
