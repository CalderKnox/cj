import {
  DEFAULT_LIMITS,
  DEFAULT_SEED,
  createClosedRuntime,
  createQuickJSSandbox,
  createSandbox,
  mulberry32,
} from "@cj/engine";
import { safeDump } from "@cj/engine/runtime/dump.js";
import {
  MAX_DRAIN_COUNT,
  normalizeDrainPayload,
} from "@cj/engine/runtime/normalize.js";
import { describe, expect, it, vi } from "vitest";

interface RuntimeTestControl {
  runtimeMode: string;
  releaseDispose: (() => void) | null;
  vmMode: string;
  candidateEvaluated: boolean;
}

const testControl = vi.hoisted(() => {
  const control: RuntimeTestControl = {
    runtimeMode: "real",
    releaseDispose: null,
    vmMode: "real",
    candidateEvaluated: false,
  };

  return control;
});

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- tests intentionally pass malformed options
const rawOptions = (value: unknown) =>
  // SAFETY: these tests intentionally exercise runtime option validation.
  value as Parameters<typeof createQuickJSSandbox>[0];

vi.mock(import("@cj/engine/runtime/index.js"), async (importOriginal) => {
  const actual = await importOriginal();

  return {
    ...actual,
    getRuntime(id: string) {
      if (testControl.runtimeMode === "real") {
        return actual.getRuntime(id);
      }

      const capabilities = {
        hostIsolation: "strong" as const,
        memoryLimit: true,
        deterministicTimers: true,
        strongIsolation: true,
      };

      return {
        id: "quickjs",
        isolation: "strong",
        capabilities,
        async create() {
          return {
            runtime: "quickjs",
            isolation: "strong",
            capabilities,
            evaluate: () => ({
              ok: true,
              value: 1,
              truncated: false,
              logs: [],
              droppedLogs: 0,
              error: null,
              timedOut: false,
              durationMs: 0,
              sourceHash: null,
            }),
            advance: () => 0,
            drain: () => ({ fired: 0, truncated: false, pending: 0 }),
            now: () => 0,
            takeAsyncError: () => null,
            async dispose() {
              if (testControl.runtimeMode === "fail-dispose") {
                throw new Error("dispose failure");
              }

              if (testControl.runtimeMode === "slow-dispose") {
                // oxlint-disable-next-line promise/avoid-new, sonarjs/no-nested-functions -- test deferred gate for disposal ordering
                await new Promise<void>((resolve) => {
                  testControl.releaseDispose = resolve;
                });
              }
            },
          };
        },
      };
    },
  };
});

vi.mock(
  import("@cj/engine/runtime/quickjs-wasi.js"),
  async (importOriginal) => {
    const actual = await importOriginal();

    function fakeHandle(fields: {
      isUndefined?: boolean;
      isNumber?: boolean;
      isString?: boolean;
      toNumber?: () => number;
      toString?: () => string;
    }) {
      const state = { disposed: false };

      return {
        get disposed() {
          return state.disposed;
        },
        isUndefined: fields.isUndefined === true,
        isNull: false,
        isBool: false,
        isNumber: fields.isNumber === true,
        isString: fields.isString === true,
        isBigInt: false,
        dispose() {
          state.disposed = true;
        },
        toNumber: fields.toNumber ?? (() => 0),
        toString: fields.toString ?? (() => ""),
      };
    }

    function fakeVm() {
      let setupCalls = 0;

      return {
        evalCode(source: string) {
          if (source.includes("candidate-marker")) {
            testControl.candidateEvaluated = true;
            return fakeHandle({ isUndefined: true });
          }

          if (source.includes("missing-codec")) {
            return testControl.vmMode === "probe-invalid"
              ? fakeHandle({
                  isString: true,
                  toString: () => "missing-codec",
                })
              : fakeHandle({ isString: true, toString: () => "ok" });
          }

          setupCalls += 1;

          if (testControl.vmMode === "setup-invalid" && setupCalls === 1) {
            return fakeHandle({ isNumber: true, toNumber: () => 0 });
          }

          if (testControl.vmMode === "setup-error" && setupCalls === 1) {
            throw new Error("setup exploded");
          }

          return fakeHandle({ isUndefined: true });
        },
        dispose() {},
      };
    }

    return {
      ...actual,
      async createQuickJSVM(
        options: Parameters<typeof actual.createQuickJSVM>[0] = {}
      ) {
        if (testControl.vmMode === "real") {
          return actual.createQuickJSVM(options);
        }

        // SAFETY: tests inspect only evalCode()/dispose() on this fake VM.
        return fakeVm() as never;
      },
    };
  }
);

describe("wave 7: quickjs sandbox option and limit hardening", () => {
  it("rejects non-finite, malformed and unknown sandbox limits", async () => {
    await expect(
      createQuickJSSandbox({ timeoutMs: Number.NaN })
    ).rejects.toThrow(/finite/);
    await expect(
      createQuickJSSandbox({ memoryLimitBytes: Number.POSITIVE_INFINITY })
    ).rejects.toThrow(/finite/);
    await expect(createQuickJSSandbox({ timeoutMs: -1 })).rejects.toThrow(
      /non-negative/
    );
    await expect(createQuickJSSandbox({ timeoutMs: 0 })).rejects.toThrow(
      /positive/
    );
    await expect(
      createQuickJSSandbox(rawOptions({ maxDirectExecutions: "1" }))
    ).rejects.toThrow(/finite/);
    await expect(
      createQuickJSSandbox(rawOptions({ doubleRunDirect: "yes" }))
    ).rejects.toThrow(/boolean/);
    await expect(
      createQuickJSSandbox(rawOptions({ unknownOption: 1 }))
    ).rejects.toThrow(/unknown sandbox option/);
    const clamped = await createQuickJSSandbox({
      timeoutMs: Number.MAX_VALUE,
    });

    expect(clamped.limits.timeoutMs).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("clamps normalized limits to safe integers and freezes limit views", async () => {
    const sandbox = await createQuickJSSandbox({
      timeoutMs: 25.9,
      maxDirectExecutions: Number.MAX_VALUE,
    });

    expect(sandbox.limits.timeoutMs).toBe(25);
    expect(sandbox.limits.maxDirectExecutions).toBe(Number.MAX_SAFE_INTEGER);
    expect(Object.isFrozen(sandbox.limits)).toBe(true);

    expect(() =>
      Object.defineProperty(sandbox.limits, "timeoutMs", { value: 100_000 })
    ).toThrow(TypeError);

    const stats = sandbox.stats();

    expect(Object.isFrozen(stats)).toBe(true);
    expect(Object.isFrozen(stats.direct)).toBe(true);
    expect(Object.isFrozen(stats.replay)).toBe(true);
    expect(Object.isFrozen(stats.doubleRun)).toBe(true);
    expect(Object.isFrozen(stats.limits)).toBe(true);
    expect(sandbox.limits.timeoutMs).toBe(25);

    expect(() =>
      Object.defineProperty(stats.limits, "timeoutMs", { value: 100_000 })
    ).toThrow(TypeError);
  });
});

describe("wave 7: quickjs sandbox single-flight preparation", () => {
  it("executes a concurrently prepared source only once", async () => {
    const sandbox = await createQuickJSSandbox({ timeoutMs: 500 });
    const source = "1 + 1";

    await Promise.all([
      sandbox.prepare([source]),
      sandbox.prepare([source]),
      sandbox.prepare([source]),
    ]);

    expect(sandbox.stats().direct).toMatchObject({
      sources: 1,
      executions: 1,
    });
    expect(sandbox.evaluate(source)).toEqual({ ok: true, value: 2 });
  });

  it("deduplicates concurrent replay requests and holds pending refusal", async () => {
    const sandbox = await createQuickJSSandbox({ timeoutMs: 500 });
    const source =
      "var t = Date.now(); while (Date.now() - t < 10) {} Date.now()";
    const first = sandbox.prepareReplays([source]);
    const second = sandbox.prepareReplays([source]);

    expect(sandbox.evaluate(source)).toMatchObject({
      ok: false,
      error: { name: "SandboxError", message: "sandbox result pending" },
    });

    await Promise.all([first, second]);

    expect(sandbox.stats().replay).toMatchObject({
      sources: 1,
      executions: 2,
      failed: 0,
      refused: 0,
    });
    expect(sandbox.stats().doubleRun).toMatchObject({
      checked: 1,
      mismatched: 1,
      agreed: 0,
    });
    expect(sandbox.evaluate(source)).toMatchObject({
      ok: false,
      error: { name: "SandboxError", message: "nondeterministic replay" },
    });
  });

  it("makes concurrent prepare wait for an in-flight replay verdict", async () => {
    const sandbox = await createQuickJSSandbox({ timeoutMs: 500 });
    const source =
      "var t = Date.now(); while (Date.now() - t < 10) {} Date.now()";
    const replay = sandbox.prepareReplays([source]);
    const direct = sandbox.prepare([source]);

    await direct;

    expect(sandbox.evaluate(source)).toMatchObject({
      ok: false,
      error: { name: "SandboxError", message: "nondeterministic replay" },
    });

    await replay;
    expect(sandbox.stats().direct.executions).toBe(0);
    expect(sandbox.stats().replay.executions).toBe(2);
  });

  it("makes direct preparation wait for a replay arriving while it is in flight", async () => {
    const sandbox = await createQuickJSSandbox({ timeoutMs: 500 });
    const source =
      "var t = Date.now(); while (Date.now() - t < 10) {} Date.now()";
    const direct = sandbox.prepare([source]);
    const replay = sandbox.prepareReplays([source]);

    await direct;

    expect(sandbox.evaluate(source)).toMatchObject({
      ok: false,
      error: { name: "SandboxError", message: "nondeterministic replay" },
    });

    await replay;
    expect(sandbox.stats().direct.executions).toBe(1);
    expect(sandbox.stats().replay.executions).toBe(2);
  });
});

describe("wave 7: sandbox disposal concurrency and guards", () => {
  it("shares one disposal promise and fails closed in every delegate", async () => {
    const sandbox = await createSandbox({ runtime: "quickjs" });
    const first = sandbox.dispose();
    const second = sandbox.dispose();

    expect(second).toBe(first);
    await expect(first).resolves.toBeUndefined();

    expect(sandbox.advance(100)).toBe(0);
    expect(sandbox.now()).toBe(0);
    expect(sandbox.drain(10, 10)).toEqual({
      fired: 0,
      truncated: true,
      pending: 0,
    });
    expect(sandbox.takeAsyncError()).toBeNull();
    expect(sandbox.evaluate("1")).toMatchObject({
      ok: false,
      truncated: true,
      error: { message: "sandbox disposed" },
    });
    expect(() => sandbox.captureGlobal("__cj_none")).toThrow(/disposed/);
  });

  it("awaits the shared disposal for concurrent callers", async () => {
    testControl.runtimeMode = "slow-dispose";

    try {
      const sandbox = await createSandbox({ runtime: "quickjs" });
      let settled = false;
      const first = sandbox.dispose();
      const second = sandbox.dispose();

      expect(second).toBe(first);
      void first.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(testControl.releaseDispose).toBeTypeOf("function");
      testControl.releaseDispose?.();
      await Promise.all([first, second]);
      expect(settled).toBe(true);
    } finally {
      testControl.runtimeMode = "real";
      testControl.releaseDispose = null;
    }
  });

  it("propagates disposal rejection to every caller and keeps it sticky", async () => {
    testControl.runtimeMode = "fail-dispose";

    try {
      const sandbox = await createSandbox({ runtime: "quickjs" });
      const first = sandbox.dispose();
      const second = sandbox.dispose();

      expect(second).toBe(first);
      await expect(first).rejects.toThrow("dispose failure");
      await expect(second).rejects.toThrow("dispose failure");
      await expect(sandbox.dispose()).rejects.toThrow("dispose failure");
      expect(sandbox.advance(1)).toBe(0);
      expect(sandbox.now()).toBe(0);
    } finally {
      testControl.runtimeMode = "real";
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
  getOwnPropertyDescriptor: (key: string) => { value: FakeDumpHandle } | null;
  toNumber?: () => number;
  toString?: () => string;
}

// SAFETY: fake handles expose only the descriptor-safe surface read by safeDump.
const asDumpHandle = (value: FakeDumpHandle) => value as never;

function makeNumberHandle(value: number) {
  return {
    disposed: false,
    isUndefined: false,
    isNull: false,
    isBool: false,
    isNumber: true,
    isString: false,
    isBigInt: false,
    isProxy: false,
    isFunction: false,
    isSymbol: false,
    isObject: false,
    isArray: false,
    identity: 0,
    className: "Number",
    dispose() {},
    getOwnPropertyNames: () => [],
    getOwnPropertyDescriptor: () => null,
    toNumber: () => value,
  };
}

function makeDepthTree(levels: number) {
  let child: FakeDumpHandle | null = null;

  for (let depth = levels; depth >= 0; depth--) {
    const childForHandle = child;
    const handle: FakeDumpHandle = {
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
      getOwnPropertyNames: () => (childForHandle ? ["next"] : []),
      getOwnPropertyDescriptor: (key) =>
        key === "next" && childForHandle ? { value: childForHandle } : null,
    };

    child = handle;
  }

  if (!child) {
    throw new Error("expected a dump handle");
  }

  return child;
}

describe("wave 7: quickjs dump bounds", () => {
  it("bounds depth even with overflow-sized limits", () => {
    const deep = makeDepthTree(600);
    const limits = {
      ...DEFAULT_LIMITS,
      maxResultDepth: Number.MAX_VALUE,
      maxResultEntries: Number.MAX_VALUE,
      maxLogEntries: Number.MAX_VALUE,
      memoryLimitBytes: Number.MAX_VALUE,
    };

    expect(safeDump(asDumpHandle(deep), limits)).toBeNull();
  });

  it("rejects huge array lengths instead of looping unboundedly", () => {
    const lengthHandle = makeNumberHandle(Number.MAX_VALUE);
    const handle: FakeDumpHandle = {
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
      isArray: true,
      identity: 7,
      className: "Array",
      dispose() {},
      getOwnPropertyNames: () => ["length"],
      getOwnPropertyDescriptor: (key) =>
        key === "length" ? { value: lengthHandle } : null,
    };
    const limits = {
      ...DEFAULT_LIMITS,
      maxResultDepth: Number.MAX_VALUE,
      maxResultEntries: Number.MAX_VALUE,
      maxLogEntries: Number.MAX_VALUE,
      memoryLimitBytes: Number.MAX_VALUE,
    };

    expect(safeDump(asDumpHandle(handle), limits)).toBeNull();
  });

  it("tracks cycles even when object identity is zero", () => {
    const handle: FakeDumpHandle = {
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
      identity: 0,
      className: "Object",
      dispose() {},
      getOwnPropertyNames: () => ["self"],
      getOwnPropertyDescriptor: (key) =>
        key === "self" ? { value: handle } : null,
    };
    const limits = {
      ...DEFAULT_LIMITS,
      maxResultDepth: Number.MAX_VALUE,
    };

    expect(safeDump(asDumpHandle(handle), limits)).toBeNull();
  });

  it("serializes array holes consistently without prototype reads", () => {
    const item = makeNumberHandle(1);
    const lengthHandle = makeNumberHandle(2);
    const handle: FakeDumpHandle = {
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
      isArray: true,
      identity: 9,
      className: "Array",
      dispose() {},
      getOwnPropertyNames: () => ["length", "0"],
      getOwnPropertyDescriptor: (key) => {
        if (key === "length") {
          return { value: lengthHandle };
        }

        if (key === "0") {
          return { value: item };
        }

        return null;
      },
    };

    const result = safeDump(asDumpHandle(handle), DEFAULT_LIMITS);

    if (!Array.isArray(result)) {
      throw new Error("expected dumped array");
    }

    expect(result).toHaveLength(2);
    expect(result[0]).toBe(1);
    expect(result[1]).toBeUndefined();
  });

  it("bounds dumped strings and tolerates malformed numeric limits", () => {
    const longString: FakeDumpHandle = {
      disposed: false,
      isUndefined: false,
      isNull: false,
      isBool: false,
      isNumber: false,
      isString: true,
      isBigInt: false,
      isProxy: false,
      isFunction: false,
      isSymbol: false,
      isObject: false,
      isArray: false,
      identity: 0,
      className: "String",
      dispose() {},
      getOwnPropertyNames: () => [],
      getOwnPropertyDescriptor: () => null,
      toString: () => "x".repeat(20),
    };

    expect(
      safeDump(asDumpHandle(longString), {
        ...DEFAULT_LIMITS,
        maxStringLength: 4,
      })
    ).toBeNull();

    const simple = makeDepthTree(2);
    const malformed = {
      ...DEFAULT_LIMITS,
      maxResultDepth: Number.NaN,
      maxResultEntries: Number.POSITIVE_INFINITY,
      maxLogEntries: -1,
      memoryLimitBytes: Number.NaN,
      maxStringLength: Number.POSITIVE_INFINITY,
    };

    expect(safeDump(asDumpHandle(simple), malformed)).not.toBeNull();
  });
});

describe("wave 7: drain payload bounds", () => {
  const fallback = { fired: 0, truncated: true, pending: 0 };

  it("rejects non-integer and unsafe counters", () => {
    expect(
      normalizeDrainPayload({ fired: 1.5, truncated: false, pending: 0 })
    ).toEqual(fallback);
    expect(
      normalizeDrainPayload({ fired: 1, truncated: false, pending: 2.5 })
    ).toEqual(fallback);
    expect(
      normalizeDrainPayload({
        fired: Number.MAX_SAFE_INTEGER + 1,
        truncated: false,
        pending: 0,
      })
    ).toEqual(fallback);
    expect(
      normalizeDrainPayload({
        fired: 1e100,
        truncated: false,
        pending: 0,
      })
    ).toEqual(fallback);
  });

  it("caps fired against requested maxCallbacks and pending against protocol max", () => {
    expect(
      normalizeDrainPayload({ fired: 5, truncated: false, pending: 0 }, 2)
    ).toEqual({ fired: 2, truncated: true, pending: 0 });
    expect(
      normalizeDrainPayload({
        fired: 0,
        truncated: false,
        pending: Number.MAX_SAFE_INTEGER,
      })
    ).toEqual({ fired: 0, truncated: true, pending: MAX_DRAIN_COUNT });
    expect(
      normalizeDrainPayload(
        { fired: 1, truncated: false, pending: 0 },
        Number.NaN
      )
    ).toEqual(fallback);
  });
});

describe("wave 7: closed runtime mandatory shims and probe", () => {
  it("rejects configurations missing core, timers or performance shims", async () => {
    await expect(createClosedRuntime({ shims: ["timers"] })).rejects.toThrow(
      /shims/
    );
    await expect(
      createClosedRuntime({ shims: ["core", "timers"] })
    ).rejects.toThrow(/performance/);
    await expect(
      createClosedRuntime({ shims: ["core", "performance"] })
    ).rejects.toThrow(/timers/);
  });

  it("accepts the minimal deterministic shim set and keeps seeded randomness", async () => {
    const runtime = await createClosedRuntime({
      shims: ["core", "timers", "performance"],
    });

    try {
      const before = runtime.now();
      const value = runtime.evaluate(
        "[Date.now(), performance.now(), Math.random()]"
      ).value;

      expect(value).toEqual([before, 0, mulberry32(DEFAULT_SEED)()]);
    } finally {
      await runtime.dispose();
    }
  });
});

describe("wave 7: quickjs setup verification", () => {
  it("fails closed before candidate evaluation when setup returns an unexpected value", async () => {
    testControl.vmMode = "setup-invalid";
    testControl.candidateEvaluated = false;

    try {
      const sandbox = await createQuickJSSandbox({ timeoutMs: 500 });

      await sandbox.prepare(["candidate-marker"]);

      expect(sandbox.evaluate("candidate-marker")).toMatchObject({
        ok: false,
        error: { name: "SandboxError", message: "sandbox setup failed" },
      });
      expect(testControl.candidateEvaluated).toBe(false);
    } finally {
      testControl.vmMode = "real";
    }
  });

  it("fails closed before candidate evaluation when setup verification fails", async () => {
    testControl.vmMode = "probe-invalid";
    testControl.candidateEvaluated = false;

    try {
      const sandbox = await createQuickJSSandbox({ timeoutMs: 500 });

      await sandbox.prepare(["candidate-marker"]);

      expect(sandbox.evaluate("candidate-marker")).toMatchObject({
        ok: false,
        error: {
          name: "SandboxError",
          message: "sandbox setup verification failed",
        },
      });
      expect(testControl.candidateEvaluated).toBe(false);
    } finally {
      testControl.vmMode = "real";
    }
  });

  it("fails closed before candidate evaluation when a setup script throws", async () => {
    testControl.vmMode = "setup-error";
    testControl.candidateEvaluated = false;

    try {
      const sandbox = await createQuickJSSandbox({ timeoutMs: 500 });

      await sandbox.prepare(["candidate-marker"]);

      expect(sandbox.evaluate("candidate-marker")).toMatchObject({
        ok: false,
        error: { name: "SandboxError", message: "setup exploded" },
      });
      expect(testControl.candidateEvaluated).toBe(false);
    } finally {
      testControl.vmMode = "real";
    }
  });
});
