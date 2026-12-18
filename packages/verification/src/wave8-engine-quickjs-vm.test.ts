import process from "node:process";
import { setImmediate as yieldImmediate } from "node:timers/promises";

import {
  createSandbox,
  getRuntime,
  normalizeLimits,
  resolveConfig,
} from "@cj/engine";
import { describe, expect, it } from "vitest";

import { withSandbox } from "./engine/sandbox-fixture.js";

const LIMITS = { timeoutMs: 500 };
const DRAIN_FALLBACK = { fired: 0, truncated: true, pending: 0 };

function installHostErrorListener(errors: string[]) {
  const listener = (error: Error) => {
    errors.push(error.message);
  };

  process.on("uncaughtException", listener);

  return () => process.off("uncaughtException", listener);
}

describe("wave 8: quickjs async failure and lifecycle hardening", () => {
  it("preserves the first rejection and marks dropped async failures truncated", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(
        'Promise.reject(new Error("first")); Promise.reject(new Error("second")); 0'
      );

      expect(result.ok).toBe(true);
      expect(result.truncated).toBe(true);
      expect(result.asyncError).toEqual({
        name: "Error",
        message: "first",
        code: null,
      });

      const microtask = sandbox.evaluate(
        'queueMicrotask(function () { throw new Error("micro-boom"); }); 0'
      );

      expect(microtask.truncated).toBe(true);
      expect(microtask.asyncError).toEqual({
        name: "Error",
        message: "micro-boom",
        code: null,
      });
    });
  });

  it("rejects unsupported codeGeneration and preserves default Function behavior", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      expect(sandbox.evaluate('Function("return 1")()').value).toBe(1);
    });

    await expect(
      createSandbox({
        runtime: "quickjs",
        codeGeneration: { strings: false, wasm: false },
      })
    ).rejects.toThrow(/codeGeneration/);
    await expect(
      createSandbox({
        runtime: "quickjs",
        codeGeneration: { strings: true, wasm: true },
      })
    ).rejects.toThrow(/codeGeneration/);

    const allowed = await createSandbox({
      runtime: "quickjs",
      codeGeneration: { strings: true, wasm: false },
    });

    try {
      expect(allowed.capabilities.codeGeneration).toBe("allowed");
      expect(allowed.evaluate("eval('2 + 2')").value).toBe(4);
    } finally {
      await allowed.dispose();
    }
  });

  it("bounds huge thrown bigint descriptions locally", async () => {
    await withSandbox(
      { runtime: "quickjs", limits: { timeoutMs: 1000, maxStringLength: 32 } },
      (sandbox) => {
        const result = sandbox.evaluate("throw (1n << 400000n)");

        expect(result.ok).toBe(false);
        expect(result.truncated).toBe(true);
        expect(result.error?.name).toBe("Throw:bigint");
        expect(result.error?.message.length ?? 0).toBeLessThanOrEqual(32);

        const small = sandbox.evaluate("throw 10n");

        expect(small.error).toEqual({
          name: "Throw:bigint",
          message: "10n",
          code: null,
        });

        const hugeString = sandbox.evaluate('throw "x".repeat(4000)');

        expect(hugeString.ok).toBe(false);
        expect(hugeString.truncated).toBe(true);
        expect(hugeString.error?.message.length ?? 0).toBeLessThanOrEqual(32);
      }
    );
  });

  it("disposes cleanly when environment source build or bootstrap fails", async () => {
    const runtime = getRuntime("quickjs");
    const base = {
      config: resolveConfig({}),
      limits: normalizeLimits(LIMITS),
    };

    await expect(
      runtime.create({ ...base, shims: ["__missing_shim__"] })
    ).rejects.toThrow(/unknown shim/);
    await expect(
      runtime.create({
        ...base,
        environmentSource: 'throw new Error("bootstrap-boom");',
      })
    ).rejects.toThrow(/failed to bootstrap quickjs environment/);
  });
});

describe("wave 8: runtime advance and drain input validation", () => {
  for (const runtime of ["quickjs", "vm"] as const) {
    it(`${runtime}: validates finite non-negative advance and drain inputs`, async () => {
      await withSandbox({ runtime, limits: LIMITS }, (sandbox) => {
        const before = sandbox.now();

        expect(sandbox.advance(-1)).toBe(0);
        expect(sandbox.advance(Number.NaN)).toBe(0);
        expect(sandbox.advance(Number.POSITIVE_INFINITY)).toBe(0);
        expect(sandbox.now()).toBe(before);
        expect(sandbox.drain(-1, 1)).toEqual(DRAIN_FALLBACK);
        expect(sandbox.drain(Number.NaN, 1)).toEqual(DRAIN_FALLBACK);
        expect(sandbox.drain(Number.POSITIVE_INFINITY, 1)).toEqual(
          DRAIN_FALLBACK
        );
        expect(sandbox.drain(10, -1)).toEqual(DRAIN_FALLBACK);

        sandbox.evaluate(
          "globalThis.advanceDrainCount = 0; setTimeout(function () { advanceDrainCount += 1; }, 0); 0"
        );

        const clipped = sandbox.drain(
          Number.MAX_SAFE_INTEGER,
          Number.MAX_SAFE_INTEGER
        );

        expect(clipped.fired).toBe(1);
        expect(clipped.truncated).toBe(true);
        expect(sandbox.evaluate("advanceDrainCount").value).toBe(1);
      });
    });

    it(`${runtime}: rejects invalid advance input at the runtime boundary`, async () => {
      const instance = await getRuntime(runtime).create({
        config: resolveConfig({}),
        limits: normalizeLimits(LIMITS),
      });

      try {
        expect(() => instance.advance(-1)).toThrow(TypeError);
        expect(() => instance.advance(Number.NaN)).toThrow(TypeError);
        expect(() => instance.advance(Number.POSITIVE_INFINITY)).toThrow(
          TypeError
        );
      } finally {
        await instance.dispose();
      }
    });
  }
});

describe("wave 8: cross-backend captured handle isolation", () => {
  it("refuses vm and quickjs handles passed to the other backend", async () => {
    const vmSandbox = await createSandbox({ runtime: "vm", limits: LIMITS });
    const quickjsSandbox = await createSandbox({
      runtime: "quickjs",
      limits: LIMITS,
    });

    try {
      vmSandbox.evaluate(`globalThis.__cj_side_effects = 0;
        globalThis.__cj_vm_target = function () {
          globalThis.__cj_side_effects += 1;
          return 5;
        }; 0`);
      quickjsSandbox.evaluate(`globalThis.__cj_side_effects = 0;
        globalThis.__cj_quickjs_target = function () {
          globalThis.__cj_side_effects += 1;
          return 6;
        }; 0`);
      const vmHandle = vmSandbox.captureGlobal("__cj_vm_target");
      const quickjsHandle = quickjsSandbox.captureGlobal("__cj_quickjs_target");

      const vmOnQuickjs = quickjsSandbox.invokeCaptured(vmHandle);

      expect(vmOnQuickjs.ok).toBe(false);
      expect(vmOnQuickjs.truncated).toBe(true);
      expect(vmOnQuickjs.error?.message).toMatch(/invalid/);

      const quickjsOnVm = vmSandbox.invokeCaptured(quickjsHandle);

      expect(quickjsOnVm.ok).toBe(false);
      expect(quickjsOnVm.truncated).toBe(true);
      expect(quickjsOnVm.error?.message).toMatch(/invalid/);

      expect(vmSandbox.evaluate("__cj_side_effects").value).toBe(0);
      expect(quickjsSandbox.evaluate("__cj_side_effects").value).toBe(0);
      expect(vmSandbox.evaluate("typeof __cj_vm_target").value).toBe(
        "undefined"
      );
      expect(quickjsSandbox.evaluate("typeof __cj_quickjs_target").value).toBe(
        "undefined"
      );

      expect(vmSandbox.invokeCaptured(vmHandle).value).toBe(5);
      expect(quickjsSandbox.invokeCaptured(quickjsHandle).value).toBe(6);
      expect(vmSandbox.evaluate("__cj_side_effects").value).toBe(1);
      expect(quickjsSandbox.evaluate("__cj_side_effects").value).toBe(1);
    } finally {
      await vmSandbox.dispose();
      await quickjsSandbox.dispose();
    }
  });
});

describe("wave 8: vm async guard correlation hardening", () => {
  it("drains multiple guest rejections per sink and keeps the first", async () => {
    const first = await createSandbox({ runtime: "vm", limits: LIMITS });
    const second = await createSandbox({ runtime: "vm", limits: LIMITS });

    try {
      first.evaluate(
        'Promise.reject(new Error("first-one")); Promise.reject(new Error("first-two")); 0'
      );
      second.evaluate('Promise.reject(new Error("second-one")); 0');
      await yieldImmediate();

      const secondObserved = second.evaluate("0");

      expect(secondObserved.asyncError).toEqual({
        name: "Error",
        message: "second-one",
        code: null,
      });

      const firstObserved = first.evaluate("0");

      expect(firstObserved.asyncError).toEqual({
        name: "Error",
        message: "first-one",
        code: null,
      });
      expect(firstObserved.truncated).toBe(true);
    } finally {
      await first.dispose();
      await second.dispose();
    }
  });

  it("flushes pending rejection events for synchronous takeAsyncError", async () => {
    await withSandbox({ runtime: "vm", limits: LIMITS }, (sandbox) => {
      sandbox.evaluate(
        'Promise.reject(new Error("sync-first")); Promise.reject(new Error("sync-second")); 0'
      );

      expect(sandbox.takeAsyncError()).toEqual({
        name: "Error",
        message: "sync-first",
        code: null,
      });
      expect(sandbox.takeAsyncError()).toBeNull();
    });
  });

  it("keeps the guard attached across live sandboxes after a host rejection", async () => {
    const hostErrors: string[] = [];
    const removeListener = installHostErrorListener(hostErrors);
    const first = await createSandbox({ runtime: "vm", limits: LIMITS });
    const second = await createSandbox({ runtime: "vm", limits: LIMITS });

    try {
      void Promise.reject(new Error("host-during-multi"));
      await yieldImmediate();
      await yieldImmediate();

      expect(hostErrors).toContain("host-during-multi");

      first.evaluate('Promise.reject(new Error("guest-after-host")); 0');
      await yieldImmediate();

      expect(first.evaluate("0").asyncError).toEqual({
        name: "Error",
        message: "guest-after-host",
        code: null,
      });
      expect(second.evaluate("0").asyncError ?? null).toBeNull();
    } finally {
      await first.dispose();
      await second.dispose();
      removeListener();
    }
  });

  it("does not attribute host rejections whose stack embeds a guest filename", async () => {
    const hostErrors: string[] = [];
    const removeListener = installHostErrorListener(hostErrors);

    try {
      await withSandbox({ runtime: "vm", limits: LIMITS }, async (sandbox) => {
        sandbox.evaluate("0", { filename: "https://example.com/" });
        const hostError = new Error("host-stack-spoof");

        hostError.stack =
          "Error: host-stack-spoof https://example.com/\n    at https://example.com/:1:1";
        void Promise.reject(hostError);
        await yieldImmediate();
        await yieldImmediate();

        expect(sandbox.evaluate("0").asyncError ?? null).toBeNull();
      });
    } finally {
      removeListener();
    }

    expect(hostErrors).toContain("host-stack-spoof");
  });

  it("caps captured async errors and marks overflow truncated", async () => {
    await withSandbox({ runtime: "vm", limits: LIMITS }, async (sandbox) => {
      sandbox.evaluate(
        'for (var i = 0; i < 120; i += 1) Promise.reject(new Error("e" + i)); 0'
      );
      await yieldImmediate();

      const observed = sandbox.evaluate("0");

      expect(observed.asyncError).toEqual({
        name: "Error",
        message: "e0",
        code: null,
      });
      expect(observed.truncated).toBe(true);
    });
  });
});
