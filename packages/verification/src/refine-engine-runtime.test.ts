import process from "node:process";
import { setImmediate as yieldImmediate } from "node:timers/promises";

import {
  buildEnvironmentSource,
  createClosedRuntime,
  createSandbox,
  getRuntime,
  normalizeLimits,
  resolveConfig,
} from "@cj/engine";
import type { DecodedValue } from "@cj/engine/runtime/serialize.js";
import { describe, expect, it } from "vitest";

const LIMITS = { timeoutMs: 500 };
const RUNTIMES = ["quickjs", "vm"] as const;

function recordOf(value: DecodedValue | undefined) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof Map ||
    value instanceof Set ||
    ArrayBuffer.isView(value)
  ) {
    throw new TypeError("expected decoded record");
  }

  // SAFETY: the property checks above exclude every non-record DecodedValue variant.
  return value as Record<string, DecodedValue>;
}

describe("refine: vm runtime honors caller-provided environmentSource", () => {
  it("injects the provided bootstrap source instead of rebuilding it", async () => {
    const config = resolveConfig({});
    const limits = normalizeLimits(LIMITS);
    const base = buildEnvironmentSource(config, limits);
    const instance = await getRuntime("vm").create({
      config,
      limits,
      environmentSource: `${base}\n;globalThis.__cj_custom_source = 42;`,
    });

    try {
      const result = instance.evaluate("__cj_custom_source");

      expect(result.ok).toBe(true);
      expect(result.value).toBe(42);
    } finally {
      await instance.dispose();
    }
  });

  it("fails closed when the provided bootstrap source throws", async () => {
    const config = resolveConfig({});
    const limits = normalizeLimits(LIMITS);

    await expect(
      getRuntime("vm").create({
        config,
        limits,
        environmentSource: 'throw new Error("custom-bootstrap-boom");',
      })
    ).rejects.toThrow(/custom-bootstrap-boom/);
  });
});

describe("refine: captured invocation drains logs", () => {
  for (const runtime of RUNTIMES) {
    it(`${runtime}: returns captured logs in the invocation result`, async () => {
      const sandbox = await createSandbox({ runtime, limits: LIMITS });

      try {
        sandbox.evaluate(`globalThis.__cj_log_target = function () {
          console.log("captured-log");
          return 7;
        }; 0`);
        const handle = sandbox.captureGlobal("__cj_log_target");
        const invoked = sandbox.invokeCaptured(handle);

        expect(invoked.ok).toBe(true);
        expect(invoked.value).toBe(7);
        expect(invoked.logs).toEqual([{ level: "log", text: "captured-log" }]);

        const after = sandbox.evaluate("0");

        expect(after.logs).toEqual([]);
      } finally {
        await sandbox.dispose();
      }
    });

    it(`${runtime}: drains captured logs when the target throws`, async () => {
      const sandbox = await createSandbox({ runtime, limits: LIMITS });

      try {
        sandbox.evaluate(`globalThis.__cj_throw_target = function () {
          console.log("before-throw");
          throw new Error("captured-boom");
        }; 0`);
        const handle = sandbox.captureGlobal("__cj_throw_target");
        const invoked = sandbox.invokeCaptured(handle);

        expect(invoked.ok).toBe(false);
        expect(invoked.error?.message).toMatch(/captured-boom/);
        expect(invoked.logs).toEqual([{ level: "log", text: "before-throw" }]);

        const after = sandbox.evaluate("0");

        expect(after.logs).toEqual([]);
      } finally {
        await sandbox.dispose();
      }
    });
  }
});

describe("refine: serialized keys keep string and symbol namespaces distinct", () => {
  it("does not let a symbol property overwrite a reserved-looking string key", async () => {
    const sandbox = await createSandbox({
      runtime: "quickjs",
      limits: LIMITS,
    });

    try {
      const result = sandbox.evaluate(`(function () {
        var value = {};
        value["@symbol:Symbol(x)"] = 1;
        value["\\\\@symbol:x"] = 2;
        value[Symbol("x")] = 3;
        return value;
      })()`);

      expect(result.ok).toBe(true);

      const record = recordOf(result.value);

      expect(record["\\@symbol:Symbol(x)"]).toBe(1);
      expect(record["\\\\@symbol:x"]).toBe(2);
      expect(record["@symbol:Symbol(x)"]).toBe(3);
      expect(Object.keys(record)).toHaveLength(3);
    } finally {
      await sandbox.dispose();
    }
  });

  it("preserves the existing encoding for ordinary string and symbol keys", async () => {
    const sandbox = await createSandbox({
      runtime: "quickjs",
      limits: LIMITS,
    });

    try {
      const result = sandbox.evaluate(`(function () {
        var value = { plain: 1 };
        value[Symbol("x")] = 2;
        return value;
      })()`);

      expect(result.ok).toBe(true);
      expect(result.value).toEqual({
        plain: 1,
        "@symbol:Symbol(x)": 2,
      });
    } finally {
      await sandbox.dispose();
    }
  });
});

describe("refine: closed runtime truncation classification", () => {
  it("does not treat a legitimately ellipsis-terminated log as truncated", async () => {
    const runtime = await createClosedRuntime();

    try {
      const measured = runtime.measure('console.log("done…"); 1');

      expect(measured.result.logs).toEqual([{ level: "log", text: "done…" }]);
      expect(measured.truncated).toBe(false);
      expect(measured.asyncOnlyTruncated).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });

  it("still marks logs clipped at maxStringLength as truncated", async () => {
    const runtime = await createClosedRuntime({
      limits: { maxStringLength: 16 },
    });

    try {
      const measured = runtime.measure('console.log("y".repeat(100)); 1');

      expect(measured.result.logs[0]?.text).toBe(`${"y".repeat(15)}…`);
      expect(measured.truncated).toBe(true);
    } finally {
      await runtime.dispose();
    }
  });

  it("treats a guest rejection mentioning interrupt as async-only truncation", async () => {
    const runtime = await createClosedRuntime();

    try {
      const measured = runtime.measure(
        'Promise.reject(new Error("interrupted")); 0'
      );

      expect(measured.result.asyncError).toEqual({
        name: "Error",
        message: "interrupted",
        code: null,
      });
      expect(measured.truncated).toBe(true);
      expect(measured.asyncOnlyTruncated).toBe(true);
    } finally {
      await runtime.dispose();
    }
  });

  it("keeps a real timer timeout as hard truncation", async () => {
    const runtime = await createClosedRuntime({ limits: { timeoutMs: 80 } });

    try {
      const measured = runtime.measure(
        "setTimeout(function () { while (true) {} }, 0); 0"
      );

      expect(measured.truncated).toBe(true);
      expect(measured.asyncOnlyTruncated).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });
});

describe("refine: async error truncation is preserved when errors are consumed", () => {
  it("vm: marks a later observation truncated after takeAsyncError discards extras", async () => {
    const sandbox = await createSandbox({ runtime: "vm", limits: LIMITS });

    try {
      sandbox.evaluate(
        'Promise.reject(new Error("first")); Promise.reject(new Error("second")); 0'
      );

      expect(sandbox.takeAsyncError()).toEqual({
        name: "Error",
        message: "first",
        code: null,
      });

      const observed = sandbox.evaluate("0");

      expect(observed.truncated).toBe(true);
      expect(observed.asyncOnlyTruncated).toBe(false);
    } finally {
      await sandbox.dispose();
    }
  });

  for (const runtime of RUNTIMES) {
    it(`${runtime}: closed measure marks timer-created multiple rejections as hard truncation`, async () => {
      const closed = await createClosedRuntime({ runtime, limits: LIMITS });

      try {
        const measured = closed.measure(
          'setTimeout(function () { Promise.reject(new Error("a")); Promise.reject(new Error("b")); }, 0); 0'
        );

        expect(measured.truncated).toBe(true);
        expect(measured.asyncOnlyTruncated).toBe(false);
      } finally {
        await closed.dispose();
      }
    });
  }
});

describe("refine: vm async rejection attribution does not trust promise prototypes", () => {
  it("vm: records a null-prototype guest primitive rejection without leaking to the host", async () => {
    const hostErrors: string[] = [];
    const listener = (error: Error) => {
      hostErrors.push(error.message);
    };
    process.on("uncaughtException", listener);

    try {
      const sandbox = await createSandbox({ runtime: "vm", limits: LIMITS });

      try {
        const first = sandbox.evaluate(
          'var p = Promise.reject("nullproto"); Object.setPrototypeOf(p, null); 0'
        );

        expect(first.ok).toBe(true);

        await yieldImmediate();
        await yieldImmediate();

        const observed = sandbox.evaluate("0");

        expect(observed.asyncError).toEqual({
          name: "Throw:string",
          message: "nullproto",
          code: null,
        });
      } finally {
        await sandbox.dispose();
      }
    } finally {
      process.off("uncaughtException", listener);
    }

    expect(hostErrors).toEqual([]);
  });

  it("vm: still rethrows host rejections, including a null-prototype host promise", async () => {
    const hostErrors: string[] = [];
    const listener = (error: Error) => {
      hostErrors.push(error.message);
    };
    process.on("uncaughtException", listener);

    try {
      const sandbox = await createSandbox({ runtime: "vm", limits: LIMITS });

      try {
        void Promise.reject(new Error("host-refusal"));
        // oxlint-disable-next-line eslint/prefer-promise-reject-errors -- refusal test intentionally uses a primitive host rejection
        const strippedHost = Promise.reject("host-nullproto");
        Object.setPrototypeOf(strippedHost, null);
        await yieldImmediate();
        await yieldImmediate();

        const observed = sandbox.evaluate("0");

        expect(observed.asyncError ?? null).toBeNull();
      } finally {
        await sandbox.dispose();
      }
    } finally {
      process.off("uncaughtException", listener);
    }

    expect(hostErrors).toContain("host-refusal");
    expect(hostErrors).toContain("Unhandled rejection: host-nullproto");
  });
});

describe("refine: quickjs microtask settlement respects settleMicrotasks", () => {
  it("quickjs: completes a finite microtask chain without truncation", async () => {
    const sandbox = await createSandbox({
      runtime: "quickjs",
      limits: { timeoutMs: 500, settleMicrotasks: 20 },
    });

    try {
      const result = sandbox.evaluate(`(function () {
        globalThis.__cj_chain_count = 0;
        function step(remaining) {
          if (remaining <= 0) return;
          return Promise.resolve().then(function () {
            globalThis.__cj_chain_count += 1;
            return step(remaining - 1);
          });
        }
        return step(4);
      })()`);

      expect(result.ok).toBe(true);
      expect(result.timedOut).toBe(false);
      expect(result.truncated).toBe(false);
      expect(result.asyncOnlyTruncated).toBe(false);
      expect(result.asyncError ?? null).toBeNull();
      expect(sandbox.evaluate("__cj_chain_count").value).toBe(4);
    } finally {
      await sandbox.dispose();
    }
  });

  it("quickjs: treats a microtask timeout as hard truncation, not a bounded async error", async () => {
    const sandbox = await createSandbox({
      runtime: "quickjs",
      limits: { timeoutMs: 80 },
    });

    try {
      const result = sandbox.evaluate(
        "Promise.resolve().then(function(){ while(true){} }); 0"
      );

      expect(result.ok).toBe(true);
      expect(result.timedOut).toBe(true);
      expect(result.truncated).toBe(true);
      expect(result.asyncOnlyTruncated).toBe(false);
      expect(result.asyncError ?? null).toBeNull();
    } finally {
      await sandbox.dispose();
    }
  });

  it("quickjs: stops a self-scheduling microtask chain at the job budget", async () => {
    const sandbox = await createSandbox({
      runtime: "quickjs",
      limits: { timeoutMs: 500, settleMicrotasks: 5 },
    });

    try {
      const result = sandbox.evaluate(`(function () {
        globalThis.__cj_loop_count = 0;
        function loop() {
          globalThis.__cj_loop_count += 1;
          Promise.resolve().then(loop);
        }
        Promise.resolve().then(loop);
        return 0;
      })()`);

      expect(result.ok).toBe(true);
      expect(result.timedOut).toBe(false);
      expect(result.truncated).toBe(true);
      expect(result.asyncOnlyTruncated).toBe(false);
      expect(result.asyncError ?? null).toBeNull();

      const observed = sandbox.evaluate("__cj_loop_count");

      expect(observed.ok).toBe(true);
      expect(observed.truncated).toBe(true);
      expect(observed.timedOut).toBe(false);
      expect(observed.value).toBeTypeOf("number");
    } finally {
      await sandbox.dispose();
    }
  });
});

describe("fifth audit: stack, timer timeout and function arity boundaries", () => {
  for (const runtime of RUNTIMES) {
    it(`${runtime}: serializes Error stacks without invoking guest accessors`, async () => {
      const sandbox = await createSandbox({ runtime, limits: LIMITS });

      try {
        const normal = sandbox.evaluate('new Error("normal-boom")');

        expect(normal.ok).toBe(true);
        expect(recordOf(normal.value).stack).toContain("normal-boom");

        const hostile = sandbox.evaluate(`(function () {
          globalThis.__cj_stack_touched = 0;
          var error = new Error("boom");
          Object.defineProperty(error, "name", {
            configurable: true,
            get: function () {
              globalThis.__cj_stack_touched += 1;
              return "Spoof";
            }
          });
          Object.defineProperty(error, "stack", {
            configurable: true,
            get: function () {
              globalThis.__cj_stack_touched += 1;
              return "Spoofed stack";
            }
          });
          return error;
        })()`);

        expect(hostile.ok).toBe(true);
        expect(hostile.truncated).toBe(false);
        expect(hostile.value).toEqual({
          $type: "error",
          name: "Error",
          message: "boom",
        });
        expect(sandbox.evaluate("globalThis.__cj_stack_touched").value).toBe(0);
      } finally {
        await sandbox.dispose();
      }
    });

    it(`${runtime}: classifies timer callback timeouts as hard truncation`, async () => {
      const healthy = await createSandbox({ runtime, limits: LIMITS });

      try {
        healthy.evaluate(
          "setTimeout(function () { globalThis.__cj_done = 1; }, 5); 0"
        );

        expect(healthy.advance(5)).toBe(1);

        const observed = healthy.evaluate("globalThis.__cj_done");

        expect(observed.value).toBe(1);
        expect(observed.truncated).toBe(false);
        expect(observed.asyncOnlyTruncated).toBe(false);
      } finally {
        await healthy.dispose();
      }

      const starved = await createSandbox({
        runtime,
        limits: { timeoutMs: 80 },
      });

      try {
        starved.evaluate("setTimeout(function () { while (true) {} }, 0); 0");

        expect(starved.advance(10)).toBe(0);

        const observed = starved.evaluate("0");

        expect(observed.truncated).toBe(true);
        expect(observed.asyncOnlyTruncated).toBe(false);
      } finally {
        await starved.dispose();
      }

      const drained = await createSandbox({
        runtime,
        limits: { timeoutMs: 80 },
      });

      try {
        drained.evaluate("setTimeout(function () { while (true) {} }, 0); 0");

        expect(drained.drain(10, 10).truncated).toBe(true);

        const observed = drained.evaluate("0");

        expect(observed.truncated).toBe(true);
        expect(observed.asyncOnlyTruncated).toBe(false);
      } finally {
        await drained.dispose();
      }
    });

    it(`${runtime}: preserves negative function and accessor arity lengths`, async () => {
      const sandbox = await createSandbox({ runtime, limits: LIMITS });

      try {
        const result = sandbox.evaluate(`(function () {
          var fn = function target() {};
          Object.defineProperty(fn, "length", { value: -3 });
          var holder = {};
          Object.defineProperty(holder, "x", {
            get: fn,
            enumerable: false,
            configurable: false
          });
          return { fn: fn, holder: holder };
        })()`);

        expect(result.ok).toBe(true);
        expect(result.truncated).toBe(false);
        expect(result.value).toEqual({
          fn: { $type: "function", name: "target", length: -3 },
          holder: {
            x: {
              $type: "accessor",
              get: true,
              set: false,
              enumerable: false,
              configurable: false,
              getterName: "target",
              getterLength: -3,
            },
          },
        });
      } finally {
        await sandbox.dispose();
      }
    });
  }
});

describe("refine: post-user-code shim intrinsics resist prototype and global mutation", () => {
  const SERIALIZE_EXPRESSION = `(function () {
    return {
      a: 1,
      nested: { text: "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789" },
      list: [7, 8],
      when: new Date(1234567890000),
      bytes: new Uint8Array([10, 20])
    };
  })()`;
  const SERIALIZE_MUTATIONS = `(function () {
    Array.prototype.push = function () { return 0; };
    Array.prototype.pop = function () { return 0; };
    Array.prototype.join = function () { return "JOINED"; };
    String.prototype.slice = function () { return "HACKED"; };
    String.prototype.split = function () { return []; };
    String.prototype.indexOf = function () { return -1; };
    Function.prototype.call = function () { return true; };
    Number = function () { return 0; };
  })()`;

  for (const runtime of RUNTIMES) {
    it(`${runtime}: serialization ignores guest-mutated prototype methods and Number`, async () => {
      const sandbox = await createSandbox({
        runtime,
        limits: { timeoutMs: 1000, maxStringLength: 64 },
      });

      try {
        const baseline = sandbox.evaluate(SERIALIZE_EXPRESSION);
        const hostile = sandbox.evaluate(
          `${SERIALIZE_MUTATIONS};\n${SERIALIZE_EXPRESSION}`
        );

        expect(baseline.ok).toBe(true);
        expect(baseline.truncated).toBe(true);
        expect(hostile.ok).toBe(true);
        expect(hostile.truncated).toBe(true);
        expect(hostile.value).toEqual(baseline.value);
        expect(recordOf(hostile.value).list).toEqual([7, 8]);
        expect(recordOf(recordOf(hostile.value).nested).text).toBe(
          "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".slice(
            0,
            64
          )
        );
        expect(recordOf(hostile.value).when).toEqual(new Date(1234567890000));
        expect(recordOf(hostile.value).bytes).toEqual(new Uint8Array([10, 20]));
      } finally {
        await sandbox.dispose();
      }
    });

    it(`${runtime}: own-key enumeration survives Array.prototype indexed accessors`, async () => {
      const sandbox = await createSandbox({
        runtime,
        limits: { timeoutMs: 1000 },
      });

      try {
        const hostile = sandbox.evaluate(`(function () {
          globalThis.__cj_key_getter_touched = 0;
          Object.defineProperty(Array.prototype, "0", {
            configurable: true,
            get: function () {
              globalThis.__cj_key_getter_touched += 1;
              return 99;
            }
          });
          Object.defineProperty(Array.prototype, "1", {
            configurable: true,
            get: function () {
              globalThis.__cj_key_getter_touched += 1;
              return 99;
            }
          });
          console.log("keys", 2);
          return { arr: [7, 8], obj: { a: 1 } };
        })()`);

        expect(hostile.ok).toBe(true);
        expect(hostile.truncated).toBe(false);
        expect(hostile.value).toEqual({ arr: [7, 8], obj: { a: 1 } });
        expect(hostile.logs).toEqual([{ level: "log", text: "keys 2" }]);
        expect(
          sandbox.evaluate("globalThis.__cj_key_getter_touched").value
        ).toBe(0);
      } finally {
        await sandbox.dispose();
      }
    });

    it(`${runtime}: native cloaking ignores mutated WeakSet and RegExp methods`, async () => {
      const sandbox = await createSandbox({
        runtime,
        limits: { timeoutMs: 1000 },
      });

      try {
        const hostile = sandbox.evaluate(`(function () {
          WeakSet.prototype.has = function () { return false; };
          RegExp.prototype.test = function () { return false; };
          return {
            shim: Function.prototype.toString.call(window.alert),
            builtin: Function.prototype.toString.call(Object.keys)
          };
        })()`);

        expect(hostile.ok).toBe(true);

        const value = recordOf(hostile.value);

        expect(value.shim).toBe("function alert() { [native code] }");
        expect(String(value.builtin)).toContain("[native code]");
      } finally {
        await sandbox.dispose();
      }
    });

    it(`${runtime}: log capture ignores guest-mutated array and string methods`, async () => {
      const sandbox = await createSandbox({
        runtime,
        limits: { timeoutMs: 1000 },
      });

      try {
        const baseline = sandbox.evaluate(`console.log("hello", 42); 1`);
        const hostile = sandbox.evaluate(
          `${SERIALIZE_MUTATIONS}; console.log("hello", 42); 1`
        );

        expect(baseline.logs).toEqual([{ level: "log", text: "hello 42" }]);
        expect(hostile.logs).toEqual(baseline.logs);
        expect(hostile.droppedLogs).toBe(0);
      } finally {
        await sandbox.dispose();
      }
    });

    it(`${runtime}: error stack scrubbing ignores a mutated RegExp.prototype.test`, async () => {
      const sandbox = await createSandbox({
        runtime,
        limits: { timeoutMs: 1000 },
      });

      try {
        const result = sandbox.evaluate(`(function () {
          RegExp.prototype.exec = function () { return null; };
          RegExp.prototype.test = function () { return false; };
          var error = new Error("boom");
          Object.defineProperty(error, "stack", {
            value: "Error: boom\\n    at /Users/payne/secret.js:1:1\\n    at https://example.com/app.js:1:1",
            configurable: true
          });
          return error;
        })()`);

        expect(result.ok).toBe(true);

        const stack = recordOf(result.value).stack;

        expect(stack).toBeTypeOf("string");
        expect(String(stack)).not.toContain("/Users/");
        expect(String(stack)).toContain("https://example.com/app.js");

        const normalized = sandbox.evaluate(`(function () {
          RegExp.prototype.exec = function () { return null; };
          RegExp.prototype.test = function () { return false; };
          return new Error("normalized");
        })()`);

        expect(normalized.ok).toBe(true);

        const normalizedStack = String(recordOf(normalized.value).stack);

        expect(normalizedStack).toContain("Error: normalized");
        expect(normalizedStack).toContain("https://example.com/");
      } finally {
        await sandbox.dispose();
      }
    });

    it(`${runtime}: timer scheduling and firing ignore mutated array/Function methods`, async () => {
      const sandbox = await createSandbox({
        runtime,
        limits: { timeoutMs: 1000 },
      });

      try {
        const hostile = sandbox.evaluate(`(function () {
          Array.prototype.push = function () { return 0; };
          Array.prototype.splice = function () { return []; };
          Array.prototype.indexOf = function () { return -1; };
          Function.prototype.apply = function () { throw new Error("apply"); };
          Function.prototype.call = function () { throw new Error("call"); };
          setTimeout(function (a, b) { globalThis.__cj_timer_sum = a + b; }, 10, 2, 3);
          return 0;
        })()`);

        expect(hostile.ok).toBe(true);
        expect(sandbox.advance(9)).toBe(0);
        expect(sandbox.evaluate("globalThis.__cj_timer_sum ?? 0").value).toBe(
          0
        );
        expect(sandbox.advance(1)).toBe(1);
        expect(sandbox.evaluate("globalThis.__cj_timer_sum").value).toBe(5);
        expect(sandbox.evaluate("0").logs).toEqual([]);
      } finally {
        await sandbox.dispose();
      }
    });

    it(`${runtime}: Date shim ignores guest-overridden Date prototype methods`, async () => {
      const sandbox = await createSandbox({
        runtime,
        limits: { timeoutMs: 1000 },
      });
      const dateProbe = `(function () {
        var date = new Date(2020, 5, 15, 12, 30, 0, 0);
        var before = {
          year: date.getFullYear(),
          month: date.getMonth(),
          day: date.getDate(),
          hours: date.getHours()
        };
        var returned = date.setFullYear(2021, 0, 2);
        return {
          before: before,
          returned: returned,
          after: {
            year: date.getFullYear(),
            month: date.getMonth(),
            day: date.getDate()
          }
        };
      })()`;

      try {
        const baseline = sandbox.evaluate(dateProbe);
        const hostile = sandbox.evaluate(`(function () {
          Date.prototype.getTime = function () { return 0; };
          Date.prototype.setTime = function () { return 0; };
          Date.prototype.getUTCFullYear = function () { return 9999; };
          Date.prototype.setUTCFullYear = function () { return 0; };
          Date.prototype.setUTCHours = function () { return 0; };
          Function.prototype.call = function () { return 0; };
        })();\n${dateProbe}`);

        expect(baseline.ok).toBe(true);
        expect(baseline.value).toMatchObject({
          before: { year: 2020, month: 5, day: 15, hours: 12 },
          after: { year: 2021, month: 0, day: 2 },
        });
        expect(hostile.ok).toBe(true);
        expect(hostile.value).toEqual(baseline.value);
      } finally {
        await sandbox.dispose();
      }
    });
  }
});
