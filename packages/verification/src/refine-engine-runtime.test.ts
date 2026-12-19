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
