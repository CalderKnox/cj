import process from "node:process";
import { setImmediate as yieldImmediate } from "node:timers/promises";

import {
  createSandbox,
  getRuntime,
  normalizeLimits,
  resolveConfig,
} from "@cj/engine";
import { replayProgram } from "@cj/engine/equivalence.js";
import type { QuickJSAsyncState } from "@cj/engine/runtime/quickjs-async.js";
import {
  MAX_PENDING_ASYNC_ERRORS,
  clearHandledQuickJSAsyncError,
  clearQuickJSAsyncState,
  recordQuickJSAsyncError,
  takeQuickJSOutcomeAsyncState,
} from "@cj/engine/runtime/quickjs-async.js";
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
    await expect(
      runtime.create({
        ...base,
        environmentSource:
          'Promise.reject(new Error("bootstrap-reject")); throw new Error("bootstrap-boom");',
      })
    ).rejects.toThrow(/failed to bootstrap quickjs environment/);
  });
});

describe("wave 8: quickjs promise rejection attribution (F03)", () => {
  it("clears a handled rejection by promise identity after its message mutates", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`(function () {
        var error = new Error("a");
        var promise = Promise.reject(error);
        error.message = "b";
        promise.catch(function () {});
        return 0;
      })()`);

      expect(result.ok).toBe(true);
      expect(result.value).toBe(0);
      expect(result.asyncError ?? null).toBeNull();
      expect(result.truncated).toBe(false);
      expect(result.asyncOnlyTruncated).toBe(false);

      const after = sandbox.evaluate("0");

      expect(after.asyncError ?? null).toBeNull();
      expect(after.truncated).toBe(false);
    });
  });

  it("does not let a same-message promise clear another promise's rejection", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`(function () {
        globalThis.firstPromise = Promise.reject(new Error("same"));
        var second = Promise.reject(new Error("same"));
        second.catch(function () {});
        return 0;
      })()`);

      expect(result.ok).toBe(true);
      expect(result.asyncError).toEqual({
        name: "Error",
        message: "same",
        code: null,
      });
      expect(result.truncated).toBe(true);
      expect(result.asyncOnlyTruncated).toBe(false);

      const caught = sandbox.evaluate(`(function () {
        globalThis.firstPromise.catch(function () {});
        return 0;
      })()`);

      expect(caught.ok).toBe(true);
      expect(caught.asyncError ?? null).toBeNull();
      expect(caught.truncated).toBe(false);
    });
  });

  it("keeps the remaining unhandled rejection visible when the first is caught", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const sameMessage = sandbox.evaluate(`(function () {
        var first = Promise.reject(new Error("a"));
        var second = Promise.reject(new Error("a"));
        first.catch(function () {});
        return 0;
      })()`);

      expect(sameMessage.ok).toBe(true);
      expect(sameMessage.asyncError).toEqual({
        name: "Error",
        message: "a",
        code: null,
      });
      expect(sameMessage.truncated).toBe(true);
      expect(sameMessage.asyncOnlyTruncated).toBe(false);

      const differentMessage = sandbox.evaluate(`(function () {
        var first = Promise.reject(new Error("a"));
        var second = Promise.reject(new Error("b"));
        first.catch(function () {});
        return 0;
      })()`);

      expect(differentMessage.ok).toBe(true);
      expect(differentMessage.asyncError).toEqual({
        name: "Error",
        message: "b",
        code: null,
      });
      expect(differentMessage.truncated).toBe(true);
      expect(differentMessage.asyncOnlyTruncated).toBe(false);
    });
  });

  it("keeps the first unhandled rejection visible when a later promise is caught", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const sameMessage = sandbox.evaluate(`(function () {
        var first = Promise.reject(new Error("a"));
        var second = Promise.reject(new Error("a"));
        second.catch(function () {});
        return 0;
      })()`);

      expect(sameMessage.ok).toBe(true);
      expect(sameMessage.asyncError).toEqual({
        name: "Error",
        message: "a",
        code: null,
      });
      expect(sameMessage.truncated).toBe(true);
      expect(sameMessage.asyncOnlyTruncated).toBe(false);

      const differentMessage = sandbox.evaluate(`(function () {
        var first = Promise.reject(new Error("a"));
        var second = Promise.reject(new Error("b"));
        second.catch(function () {});
        return 0;
      })()`);

      expect(differentMessage.ok).toBe(true);
      expect(differentMessage.asyncError).toEqual({
        name: "Error",
        message: "a",
        code: null,
      });
      expect(differentMessage.truncated).toBe(true);
      expect(differentMessage.asyncOnlyTruncated).toBe(false);
    });
  });

  it("keeps the truncation marker when multiple rejections are caught", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      for (const order of ["first-second", "second-first"] as const) {
        const result = sandbox.evaluate(`(function () {
          var first = Promise.reject(new Error("one"));
          var second = Promise.reject(new Error("two"));
          ${order === "first-second" ? "first.catch(function () {}); second.catch(function () {});" : "second.catch(function () {}); first.catch(function () {});"}
          return 0;
        })()`);

        expect(result.ok, order).toBe(true);
        expect(result.asyncError ?? null, order).toBeNull();
        expect(result.truncated, order).toBe(true);
        expect(result.asyncOnlyTruncated, order).toBe(false);
      }
    });
  });

  it("matches WP10 async attribution expectations for rendered sources", async () => {
    const cases = [
      {
        source:
          'let e = Error("a"); let p = Promise.reject(e); e.message = "b"; p.catch(() => {}); 0;',
        message: null,
      },
      {
        source:
          'let e = Error("a"); let p = Promise.reject(e); p.catch(() => {}); e.message = "b"; 0;',
        message: null,
      },
      {
        source:
          'let p1 = Promise.reject(Error("a")); let p2 = Promise.reject(Error("a")); p1.catch(() => {}); 0;',
        message: "a",
      },
      {
        source:
          'let p1 = Promise.reject(Error("a")); let p2 = Promise.reject(Error("a")); p2.catch(() => {}); 0;',
        message: "a",
      },
      {
        source:
          'let p1 = Promise.reject(Error("a")); let p2 = Promise.reject(Error("a")); p1.catch(() => {}); p2.catch(() => {}); 0;',
        message: null,
      },
      {
        source:
          'let p1 = Promise.reject(Error("a")); let p2 = Promise.reject(Error("b")); p1.catch(() => {}); 0;',
        message: "b",
      },
      {
        source:
          'let p1 = Promise.reject(Error("a")); let p2 = Promise.reject(Error("b")); p2.catch(() => {}); 0;',
        message: "a",
      },
      {
        source:
          'Promise.reject(Error("a")); Promise.reject(Error("b")); Promise.reject(Error("b")); 0;',
        message: "a",
      },
      { source: 'Promise.reject(Error("a")); 0;', message: "a" },
    ] as const;

    for (const { source, message } of cases) {
      await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
        const result = sandbox.evaluate(source);

        expect(result.ok, source).toBe(true);

        if (message === null) {
          expect(result.asyncError ?? null, source).toBeNull();

          return;
        }

        expect(result.asyncError, source).toEqual({
          name: "Error",
          message,
          code: null,
        });
        expect(result.truncated, source).toBe(true);
      });
    }
  });

  it("bounds pending unhandled rejections while promoting the next visible error", async () => {
    await withSandbox(
      { runtime: "quickjs", limits: { timeoutMs: 2000 } },
      (sandbox) => {
        const result = sandbox.evaluate(`(function () {
          var first = Promise.reject(new Error("burst-0"));
          for (var index = 1; index < ${MAX_PENDING_ASYNC_ERRORS + 50}; index += 1) {
            Promise.reject(new Error("burst-" + index));
          }
          first.catch(function () {});
          return 0;
        })()`);

        expect(result.ok).toBe(true);
        expect(result.asyncError).toEqual({
          name: "Error",
          message: "burst-1",
          code: null,
        });
        expect(result.truncated).toBe(true);
        expect(result.asyncOnlyTruncated).toBe(false);
      }
    );
  });

  it("preserves hard truncation for truncated rejection descriptors", async () => {
    await withSandbox(
      { runtime: "quickjs", limits: { timeoutMs: 500, maxStringLength: 8 } },
      (sandbox) => {
        const result = sandbox.evaluate(`(function () {
          var error = new Error("0123456789");
          var promise = Promise.reject(error);
          error.message = "changed";
          promise.catch(function () {});
          return 0;
        })()`);

        expect(result.ok).toBe(true);
        expect(result.asyncError ?? null).toBeNull();
        expect(result.truncated).toBe(true);
        expect(result.asyncOnlyTruncated).toBe(false);
      }
    );
  });

  it("holds dup references so recycled identities cannot clear a pending rejection", async () => {
    await withSandbox(
      {
        runtime: "quickjs",
        limits: { timeoutMs: 2000, memoryLimitBytes: 16 * 1024 * 1024 },
      },
      (sandbox) => {
        const result = sandbox.evaluate(`(function () {
          (function () {
            var error = new Error("anchor");
            error.payload = "x".repeat(2048);
            Promise.reject(error);
          })();
          for (var index = 0; index < 1500; index += 1) {
            var other = Promise.reject(new Error("anchor"));
            other.payload = "y".repeat(2048);
            other.catch(function () {});
          }
          return 0;
        })()`);

        expect(result.ok).toBe(true);
        expect(result.asyncError).toEqual({
          name: "Error",
          message: "anchor",
          code: null,
        });
        expect(result.truncated).toBe(true);
        expect(result.asyncOnlyTruncated).toBe(false);
      }
    );
  });

  it("releases pending promise references across long caught-rejection loops", async () => {
    await withSandbox(
      {
        runtime: "quickjs",
        limits: { timeoutMs: 2000, memoryLimitBytes: 8 * 1024 * 1024 },
      },
      (sandbox) => {
        const source = `(function () {
          for (var index = 0; index < 100; index += 1) {
            var error = new Error("loop");
            error.payload = "x".repeat(1024);
            var promise = Promise.reject(error);
            promise.catch(function () {});
          }
          return 0;
        })()`;

        for (let round = 0; round < 100; round += 1) {
          const result = sandbox.evaluate(source);

          expect(result.ok).toBe(true);
          expect(result.value).toBe(0);
          expect(result.asyncError ?? null).toBeNull();
          expect(result.truncated).toBe(false);
        }
      }
    );
  });

  it("replays mutable caught rejections deterministically across evaluations", async () => {
    const source = `(function () {
      var error = new Error("a");
      var promise = Promise.reject(error);
      error.message = "b";
      promise.catch(function () {});
      return 0;
    })()`;
    const first = await createSandbox({ runtime: "quickjs", limits: LIMITS });
    const second = await createSandbox({ runtime: "quickjs", limits: LIMITS });

    try {
      const expected = {
        ok: true,
        value: 0,
        asyncError: null,
        truncated: false,
      };

      expect(first.evaluate(source)).toMatchObject(expected);
      expect(second.evaluate(source)).toMatchObject(expected);
      expect(first.evaluate(source)).toMatchObject(expected);
      expect(second.evaluate(source)).toMatchObject(expected);
    } finally {
      await first.dispose();
      await second.dispose();
    }

    const replay = await replayProgram(source, { replays: 2 });

    expect(replay.stable).toBe(true);
    expect(replay.truncated).toBe(false);
    expect(replay.asyncOnlyTruncated).toBe(false);
  });

  it("releases rejection state after exceptional evaluation exit", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const pending = sandbox.evaluate(`(function () {
        Promise.reject(new Error("pending"));
        throw new Error("sync-boom");
      })()`);

      expect(pending.ok).toBe(false);
      expect(pending.error).toMatchObject({
        name: "Error",
        message: "sync-boom",
      });
      expect(pending.asyncError).toEqual({
        name: "Error",
        message: "pending",
        code: null,
      });
      expect(pending.truncated).toBe(true);
      expect(pending.asyncOnlyTruncated).toBe(true);

      const afterPending = sandbox.evaluate("0");

      expect(afterPending.ok).toBe(true);
      expect(afterPending.asyncError ?? null).toBeNull();
      expect(afterPending.truncated).toBe(false);

      const caught = sandbox.evaluate(`(function () {
        var promise = Promise.reject(new Error("handled"));
        promise.catch(function () {});
        throw new Error("sync-after-catch");
      })()`);

      expect(caught.ok).toBe(false);
      expect(caught.error).toMatchObject({
        name: "Error",
        message: "sync-after-catch",
      });
      expect(caught.asyncError ?? null).toBeNull();
      expect(caught.truncated).toBe(false);
    });
  });

  it("releases rejection state after timeout resource exhaustion", async () => {
    await withSandbox(
      { runtime: "quickjs", limits: { timeoutMs: 80 } },
      (sandbox) => {
        const timedOut = sandbox.evaluate(
          'Promise.reject(new Error("pending-timeout")); while (true) {}'
        );

        expect(timedOut.ok).toBe(false);
        expect(timedOut.timedOut).toBe(true);
        expect(timedOut.truncated).toBe(true);
        expect(timedOut.asyncError).toEqual({
          name: "Error",
          message: "pending-timeout",
          code: null,
        });

        const after = sandbox.evaluate("0");

        expect(after.ok).toBe(true);
        expect(after.asyncError ?? null).toBeNull();
        expect(after.truncated).toBe(false);
      }
    );
  });

  it("releases rejection state after memory exhaustion", async () => {
    await withSandbox(
      {
        runtime: "quickjs",
        limits: { timeoutMs: 1000, memoryLimitBytes: 4 * 1024 * 1024 },
      },
      (sandbox) => {
        const exhausted = sandbox.evaluate(
          'Promise.reject(new Error("pending-oom")); "x".repeat(20000000)'
        );

        expect(exhausted.ok).toBe(false);
        expect(exhausted.truncated).toBe(true);
        expect(exhausted.asyncError).toEqual({
          name: "Error",
          message: "pending-oom",
          code: null,
        });

        const after = sandbox.evaluate("0");

        expect(after.ok).toBe(true);
        expect(after.asyncError ?? null).toBeNull();
        expect(after.truncated).toBe(false);
      }
    );
  });
});

describe("wave 8: quickjs async promise lease lifecycle", () => {
  const limits = normalizeLimits(LIMITS);
  const description = { name: "Error", message: "same", code: null };

  function createState() {
    const pendingErrors: QuickJSAsyncState["pendingErrors"] = [];

    return {
      disposed: false,
      settleTruncated: false,
      asyncTruncated: false,
      asyncError: null,
      pendingErrors,
    } satisfies QuickJSAsyncState;
  }

  function trackedLease(identity: number, releases: number[]) {
    return {
      identity,
      release: () => {
        releases.push(identity);
      },
    };
  }

  it("fails closed when promise identity is unavailable", () => {
    const state = createState();

    recordQuickJSAsyncError(state, limits, description, () => null);
    clearHandledQuickJSAsyncError(state, 42);

    expect(state.asyncError).toEqual(description);
    expect(state.asyncTruncated).toBe(true);
    expect(state.settleTruncated).toBe(false);
    expect(state.pendingErrors).toHaveLength(1);
    expect(state.pendingErrors[0]?.promise).toBeNull();

    clearHandledQuickJSAsyncError(state, null);

    expect(state.asyncError).toEqual(description);
  });

  it("releases the dup lease on successful handling", () => {
    const state = createState();
    const releases: number[] = [];

    recordQuickJSAsyncError(state, limits, description, () =>
      trackedLease(7, releases)
    );
    clearHandledQuickJSAsyncError(state, 8);

    expect(releases).toEqual([]);
    expect(state.asyncError).toEqual(description);

    clearHandledQuickJSAsyncError(state, 7);

    expect(releases).toEqual([7]);
    expect(state.asyncError).toBeNull();
    expect(state.asyncTruncated).toBe(false);
    expect(state.pendingErrors).toEqual([]);
  });

  it("releases all dup leases on result consumption and state reset", () => {
    const consumed = createState();
    const reset = createState();
    const consumedReleases: number[] = [];
    const resetReleases: number[] = [];

    recordQuickJSAsyncError(consumed, limits, description, () =>
      trackedLease(11, consumedReleases)
    );
    recordQuickJSAsyncError(
      consumed,
      limits,
      { name: "Error", message: "second", code: null },
      () => trackedLease(12, consumedReleases)
    );
    takeQuickJSOutcomeAsyncState(consumed);

    expect(consumedReleases).toEqual([11, 12]);
    expect(consumed.asyncError).toBeNull();
    expect(consumed.pendingErrors).toEqual([]);

    recordQuickJSAsyncError(reset, limits, description, () =>
      trackedLease(13, resetReleases)
    );
    recordQuickJSAsyncError(
      reset,
      limits,
      { name: "Error", message: "second", code: null },
      () => trackedLease(14, resetReleases)
    );
    clearQuickJSAsyncState(reset);

    expect(resetReleases).toEqual([13, 14]);
    expect(reset.asyncError).toBeNull();
    expect(reset.pendingErrors).toEqual([]);
  });

  it("tracks multiple pending rejections and promotes the next error", () => {
    const state = createState();
    const releases: number[] = [];

    recordQuickJSAsyncError(state, limits, description, () =>
      trackedLease(21, releases)
    );
    recordQuickJSAsyncError(
      state,
      limits,
      { name: "Error", message: "other", code: null },
      () => trackedLease(22, releases)
    );

    expect(state.pendingErrors).toHaveLength(2);
    expect(state.settleTruncated).toBe(true);
    expect(state.asyncTruncated).toBe(false);
    expect(state.asyncError).toEqual(description);

    clearHandledQuickJSAsyncError(state, 21);

    expect(releases).toEqual([21]);
    expect(state.pendingErrors).toHaveLength(1);
    expect(state.asyncError).toEqual({
      name: "Error",
      message: "other",
      code: null,
    });

    clearHandledQuickJSAsyncError(state, 22);

    expect(releases).toEqual([21, 22]);
    expect(state.asyncError).toBeNull();
    expect(state.settleTruncated).toBe(true);
    expect(state.pendingErrors).toEqual([]);
  });

  it("handles pending rejections in any order without clearing mismatches", () => {
    const state = createState();
    const releases: number[] = [];

    recordQuickJSAsyncError(state, limits, description, () =>
      trackedLease(31, releases)
    );
    recordQuickJSAsyncError(
      state,
      limits,
      { name: "Error", message: "other", code: null },
      () => trackedLease(32, releases)
    );
    clearHandledQuickJSAsyncError(state, 33);

    expect(releases).toEqual([]);
    expect(state.asyncError).toEqual(description);

    clearHandledQuickJSAsyncError(state, 32);

    expect(releases).toEqual([32]);
    expect(state.asyncError).toEqual(description);
    expect(state.pendingErrors).toHaveLength(1);

    clearHandledQuickJSAsyncError(state, 31);

    expect(releases).toEqual([32, 31]);
    expect(state.asyncError).toBeNull();
    expect(state.settleTruncated).toBe(true);
  });

  it("bounds the pending queue and releases all retained leases", () => {
    const state = createState();
    const releases: number[] = [];
    let retained = 0;

    for (let index = 0; index < MAX_PENDING_ASYNC_ERRORS + 5; index += 1) {
      recordQuickJSAsyncError(
        state,
        limits,
        { name: "Error", message: `error-${index}`, code: null },
        () => {
          retained += 1;
          return trackedLease(1000 + index, releases);
        }
      );
    }

    expect(retained).toBe(MAX_PENDING_ASYNC_ERRORS);
    expect(state.pendingErrors).toHaveLength(MAX_PENDING_ASYNC_ERRORS);
    expect(state.asyncError).toEqual({
      name: "Error",
      message: "error-0",
      code: null,
    });
    expect(state.settleTruncated).toBe(true);
    expect(state.asyncTruncated).toBe(false);
    expect(releases).toEqual([]);

    clearQuickJSAsyncState(state);

    expect(releases).toHaveLength(MAX_PENDING_ASYNC_ERRORS);
    expect(state.pendingErrors).toEqual([]);
    expect(state.asyncError).toBeNull();
  });

  it("ignores duplicate pending identities and unusable leases", () => {
    const state = createState();
    const releases: number[] = [];

    recordQuickJSAsyncError(state, limits, description, () =>
      trackedLease(41, releases)
    );
    recordQuickJSAsyncError(state, limits, description, () =>
      trackedLease(41, releases)
    );

    expect(releases).toEqual([41]);
    expect(state.pendingErrors).toHaveLength(1);
    expect(state.settleTruncated).toBe(false);
    expect(state.asyncTruncated).toBe(true);

    clearQuickJSAsyncState(state);

    expect(releases).toEqual([41, 41]);
    expect(state.pendingErrors).toEqual([]);

    const unusable = createState();
    const unusableReleases: number[] = [];

    recordQuickJSAsyncError(unusable, limits, description, () =>
      trackedLease(0, unusableReleases)
    );

    expect(unusableReleases).toEqual([0]);
    expect(unusable.pendingErrors[0]?.promise).toBeNull();

    clearHandledQuickJSAsyncError(unusable, 0);

    expect(unusable.asyncError).toEqual(description);

    const truncated = createState();

    recordQuickJSAsyncError(truncated, limits, {
      ...description,
      truncated: true,
    });
    clearHandledQuickJSAsyncError(truncated, null);

    expect(truncated.settleTruncated).toBe(true);
    expect(truncated.asyncTruncated).toBe(false);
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
