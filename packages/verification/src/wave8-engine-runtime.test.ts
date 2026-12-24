import {
  DEFAULT_LIMITS,
  createClosedRuntime,
  createQuickJSSandbox,
  createSandbox,
  normalizeLimits,
} from "@cj/engine";
import type { EngineEvaluation } from "@cj/engine/runtime/contracts.js";
import { safeDump } from "@cj/engine/runtime/dump.js";
import { normalizeLimitNumber } from "@cj/engine/runtime/limits.js";
import type { RuntimeLimits } from "@cj/engine/runtime/limits.js";
import {
  normalizeDrainPayload,
  normalizeResultPayload,
} from "@cj/engine/runtime/normalize.js";
import { loadQuickJSWasm } from "@cj/engine/runtime/quickjs-wasi.js";
import {
  boundThrownDescription,
  describeThrown,
  sanitizeMessage,
} from "@cj/engine/runtime/result.js";
import { describeValue } from "@cj/engine/runtime/serialize.js";
import { describe, expect, it, vi } from "vitest";

const testControl = vi.hoisted(() => ({
  failNextWasmRead: false,
  disposeCalls: 0,
  runtimeMode: "real",
}));

vi.mock(import("node:fs/promises"), async (importOriginal) => {
  const actual = await importOriginal();
  // SAFETY: the wrapper preserves the real readFile signature and only injects
  // one simulated rejection before delegating.
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    if (testControl.failNextWasmRead) {
      testControl.failNextWasmRead = false;
      throw new Error("simulated wasm read failure");
    }

    return actual.readFile(...args);
  }) as typeof actual.readFile;

  return { ...actual, default: actual.default, readFile };
});

function evaluation(value: EngineEvaluation["value"]) {
  return {
    ok: true,
    value,
    truncated: false,
    logs: [],
    droppedLogs: 0,
    error: null,
    timedOut: false,
    durationMs: 0,
    sourceHash: null,
  };
}

function fakeClosedInstance() {
  const capabilities = {
    hostIsolation: "strong" as const,
    memoryLimit: true,
    deterministicTimers: true,
    strongIsolation: true,
  };

  return {
    runtime: "quickjs",
    isolation: "strong",
    capabilities,
    evaluate(source: string) {
      if (source === "typeof Date" || source === "typeof Date.now") {
        return evaluation("function");
      }

      if (source === "typeof performance.now") {
        return evaluation("function");
      }

      if (source === "typeof performance") {
        return evaluation("object");
      }

      if (source === "Date.now()" || source === "new Date().getTime()") {
        return evaluation(1_700_000_000_000);
      }

      if (source === "performance.now()") {
        return evaluation(0);
      }

      if (source === "Object.keys(globalThis)") {
        return evaluation(["Date"]);
      }

      return evaluation(undefined);
    },
    advance: () => 0,
    drain: () => ({ fired: 0, truncated: false, pending: 0 }),
    now: () => 1_700_000_000_000,
    takeAsyncError: () => null,
    captureGlobal() {
      throw new Error("capture exploded");
    },
    async dispose() {
      testControl.disposeCalls += 1;
    },
  };
}

vi.mock(import("@cj/engine/runtime/index.js"), async (importOriginal) => {
  const actual = await importOriginal();

  return {
    ...actual,
    getRuntime(id: string) {
      if (testControl.runtimeMode === "real") {
        return actual.getRuntime(id);
      }

      return {
        id: "quickjs",
        isolation: "strong",
        capabilities: {
          hostIsolation: "strong",
          memoryLimit: true,
          deterministicTimers: true,
          strongIsolation: true,
        },
        async create() {
          return fakeClosedInstance();
        },
      };
    },
  };
});

function rawOptions(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- tests intentionally pass malformed options
  value: unknown
) {
  // SAFETY: tests intentionally exercise runtime option validation.
  return value as Parameters<typeof createQuickJSSandbox>[0];
}

function rawLimits(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- tests intentionally pass malformed limits
  value: unknown
) {
  // SAFETY: tests intentionally construct partial limit combinations.
  return value as Partial<RuntimeLimits>;
}

const EXPECTED_MAX_LIMITS = Object.freeze({
  timeoutMs: 86_400_000,
  memoryLimitBytes: 1_073_741_824,
  maxStackSizeBytes: 512 * 1024,
  maxStringLength: 16_777_216,
  settleMicrotasks: 1_000_000,
  maxTimerHorizonMs: 86_400_000,
});

describe("wave 8: quickjs-wasi module cache retry", () => {
  it("clears a rejected wasm load so a later call can retry", async () => {
    testControl.failNextWasmRead = true;

    await expect(loadQuickJSWasm()).rejects.toThrow(/simulated wasm/);

    const module = await loadQuickJSWasm();

    expect(module).toBeInstanceOf(WebAssembly.Module);
    await expect(loadQuickJSWasm()).resolves.toBe(module);
  });
});

describe("wave 8: bounded bigint conversion", () => {
  it("formats ordinary bigints and bounds oversized limbs without converting them", () => {
    expect(describeThrown(10n)).toEqual({
      name: "Throw:bigint",
      message: "10n",
      code: null,
    });

    const huge = 1n << 200_000n;

    expect(describeThrown(huge)).toEqual({
      name: "Throw:bigint",
      message: "<bigint>",
      code: null,
    });
    expect(sanitizeMessage(huge, 16)).toBe("<bigint>");
    expect(sanitizeMessage(huge, 4)).toHaveLength(4);

    const described = describeValue({ at: huge });

    expect(described).toBe('{"at":"<bigint>"}');
  });

  it("fails closed on oversized serialized bigint strings and preserves small values", () => {
    const small = normalizeResultPayload({
      node: { type: "bigint", value: "123" },
      truncated: false,
    });

    expect(small).toEqual({ value: 123n, truncated: false });

    const huge = normalizeResultPayload(
      {
        node: { type: "bigint", value: "9".repeat(20_000) },
        truncated: false,
      },
      {
        maxResultDepth: 8,
        maxResultEntries: 10,
        maxStringLength: 20_000,
      }
    );

    expect(huge.truncated).toBe(true);
    expect(huge.value).toEqual({ $type: "bigint", value: "<bigint>" });
  });
});

describe("wave 8: bounded error sanitization", () => {
  it("truncates before regex and line scanning while preserving truncation flags", () => {
    expect(sanitizeMessage(`${"a".repeat(9)}file:///secret/x`, 10)).toBe(
      "aaaaaaaaaf"
    );

    const bounded = boundThrownDescription(
      {
        name: "x".repeat(100),
        message: "1234567890\n    at hidden",
        code: "c".repeat(100),
      },
      10
    );

    expect(bounded.truncated).toBe(true);
    expect(bounded.description.name).toHaveLength(10);
    expect(bounded.description.message).toHaveLength(10);
    expect(bounded.description.code).toHaveLength(10);
  });
});

describe("wave 8: global decoder budgets", () => {
  type SharedSerializedNode =
    | { type: "number"; value: number }
    | { type: "string"; value: string }
    | { type: "array"; items: [SharedSerializedNode, SharedSerializedNode] };

  function sharedBinaryTree(levels: number) {
    let child: SharedSerializedNode = { type: "number", value: 1 };

    for (let index = 0; index < levels; index++) {
      child = { type: "array", items: [child, child] };
    }

    return child;
  }

  function sharedStringTree(levels: number, text: string) {
    let child: SharedSerializedNode = { type: "string", value: text };

    for (let index = 0; index < levels; index++) {
      child = { type: "array", items: [child, child] };
    }

    return child;
  }

  it("rejects exponential node expansion through shared subtrees", () => {
    const result = normalizeResultPayload(
      { node: sharedBinaryTree(10), truncated: false },
      { maxResultDepth: 20, maxResultEntries: 2, maxStringLength: 10 }
    );

    expect(result).toEqual({ value: undefined, truncated: true });
  });

  it("enforces a global string budget in addition to per-string limits", () => {
    const rejected = normalizeResultPayload(
      { node: sharedStringTree(3, "abcdefgh"), truncated: false },
      { maxResultDepth: 4, maxResultEntries: 2, maxStringLength: 8 }
    );

    expect(rejected).toEqual({ value: undefined, truncated: true });

    const accepted = normalizeResultPayload(
      { node: sharedStringTree(1, "abcdefgh"), truncated: false },
      { maxResultDepth: 4, maxResultEntries: 2, maxStringLength: 8 }
    );

    expect(accepted.truncated).toBe(false);
    expect(accepted.value).toEqual(["abcdefgh", "abcdefgh"]);
  });

  it("rejects zero decoder limits and caps extreme limits", () => {
    expect(
      normalizeResultPayload(
        { node: { type: "number", value: 1 }, truncated: false },
        { maxResultDepth: 0, maxResultEntries: 10, maxStringLength: 10 }
      )
    ).toEqual({ value: undefined, truncated: true });

    expect(
      normalizeResultPayload(
        { node: { type: "number", value: 1 }, truncated: false },
        {
          maxResultDepth: Number.MAX_VALUE,
          maxResultEntries: Number.MAX_VALUE,
          maxStringLength: Number.MAX_VALUE,
        }
      )
    ).toEqual({ value: 1, truncated: false });
  });

  it("bounds describeValue budgets instead of serializing unbounded trees", () => {
    expect(describeValue(Array.from({ length: 1001 }, () => 1))).toBe(
      "<truncated>"
    );
  });
});

describe("wave 8: limit normalization bounds", () => {
  const positiveKeys = [
    "timeoutMs",
    "maxStackSizeBytes",
    "maxSourceLength",
    "maxResultDepth",
    "maxResultEntries",
    "maxStringLength",
    "settleMicrotasks",
    "maxTimerHorizonMs",
    "maxTimerCallbacks",
    "maxTimerDrainRounds",
  ] as const;

  it("requires positive limits, caps practical maxima and preserves zero log/memory budgets", () => {
    for (const key of positiveKeys) {
      expect(
        () => normalizeLimits(rawLimits({ [key]: 0 })),
        `${key}=0`
      ).toThrow(/positive/);
    }

    expect(normalizeLimits({ maxLogEntries: 0 }).maxLogEntries).toBe(0);
    expect(normalizeLimits({ memoryLimitBytes: 0 }).memoryLimitBytes).toBe(0);
    expect(() => normalizeLimits({ maxSourceLength: -1 })).toThrow(
      /non-negative/
    );
    expect(() => normalizeLimits({ maxResultDepth: Number.NaN })).toThrow(
      /finite/
    );

    const capped = normalizeLimits({
      timeoutMs: Number.MAX_VALUE,
      memoryLimitBytes: Number.MAX_VALUE,
      maxStringLength: Number.MAX_VALUE,
      settleMicrotasks: Number.MAX_VALUE,
      maxTimerHorizonMs: Number.MAX_VALUE,
    });

    expect(capped.timeoutMs).toBe(EXPECTED_MAX_LIMITS.timeoutMs);
    expect(capped.memoryLimitBytes).toBe(EXPECTED_MAX_LIMITS.memoryLimitBytes);
    expect(capped.maxStringLength).toBe(EXPECTED_MAX_LIMITS.maxStringLength);
    expect(capped.settleMicrotasks).toBe(EXPECTED_MAX_LIMITS.settleMicrotasks);
    expect(capped.maxTimerHorizonMs).toBe(
      EXPECTED_MAX_LIMITS.maxTimerHorizonMs
    );
    expect(capped.timeoutMs).toBeLessThan(Number.MAX_SAFE_INTEGER);
    expect(normalizeLimitNumber(Number.MAX_VALUE, "custom")).toBe(
      1_073_741_824
    );
  });

  it("validates quickjs sandbox options as positive bounded limits", async () => {
    const numericKeys = [
      "timeoutMs",
      "memoryLimitBytes",
      "maxStackSizeBytes",
      "maxStringLength",
      "maxSourceLength",
      "maxReplaySourceLength",
      "maxReplayExecutions",
      "maxReplayTotalBytes",
      "maxDirectExecutions",
      "maxDirectTotalBytes",
    ] as const;

    for (const key of numericKeys) {
      await expect(
        createQuickJSSandbox(rawOptions({ [key]: 0 })),
        `${key}=0`
      ).rejects.toThrow(/positive/);
    }

    await expect(
      createQuickJSSandbox(rawOptions({ maxDirectTotalBytes: -1 }))
    ).rejects.toThrow(/non-negative/);
    await expect(
      createQuickJSSandbox(rawOptions({ maxReplayTotalBytes: Number.NaN }))
    ).rejects.toThrow(/finite/);

    const capped = await createQuickJSSandbox({
      timeoutMs: Number.MAX_VALUE,
      memoryLimitBytes: Number.MAX_VALUE,
      maxStackSizeBytes: Number.MAX_VALUE,
      maxStringLength: Number.MAX_VALUE,
      maxSourceLength: Number.MAX_VALUE,
      maxReplaySourceLength: Number.MAX_VALUE,
      maxReplayExecutions: Number.MAX_VALUE,
      maxReplayTotalBytes: Number.MAX_VALUE,
      maxDirectExecutions: Number.MAX_VALUE,
      maxDirectTotalBytes: Number.MAX_VALUE,
    });

    expect(capped.limits.timeoutMs).toBe(EXPECTED_MAX_LIMITS.timeoutMs);
    expect(capped.limits.memoryLimitBytes).toBe(
      EXPECTED_MAX_LIMITS.memoryLimitBytes
    );
    expect(capped.limits.maxStackSizeBytes).toBe(
      EXPECTED_MAX_LIMITS.maxStackSizeBytes
    );
    expect(capped.limits.maxDirectExecutions).toBeLessThan(
      Number.MAX_SAFE_INTEGER
    );
    expect(capped.limits.maxReplayExecutions).toBeLessThan(
      Number.MAX_SAFE_INTEGER
    );
    expect(capped.limits.maxReplayTotalBytes).toBeLessThan(
      Number.MAX_SAFE_INTEGER
    );
  });
});

describe("wave 8: drain payload bounds validation", () => {
  const fallback = { fired: 0, truncated: true, pending: 0 };

  it("honors object bounds and caps mismatched payload counters", () => {
    expect(
      normalizeDrainPayload(
        { fired: 5, truncated: false, pending: 0 },
        { maxCallbacks: 2 }
      )
    ).toEqual({ fired: 2, truncated: true, pending: 0 });
    expect(
      normalizeDrainPayload(
        { fired: 3, truncated: false, pending: 0 },
        { maxCallbacks: 0 }
      )
    ).toEqual({ fired: 0, truncated: true, pending: 0 });
    expect(
      normalizeDrainPayload(
        { fired: 1, truncated: false, pending: 10 },
        { maxCallbacks: 5 }
      )
    ).toEqual({ fired: 1, truncated: false, pending: 10 });
  });

  it("fails closed for non-finite, negative, fractional or hostile bounds", () => {
    for (const bounds of [
      -1,
      Number.POSITIVE_INFINITY,
      Number.NaN,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      [2],
    ]) {
      expect(
        normalizeDrainPayload(
          { fired: 1, truncated: false, pending: 0 },
          // SAFETY: tests intentionally pass malformed bounds shapes.
          bounds as never
        )
      ).toEqual(fallback);
    }

    const hostile = Object.defineProperty({}, "maxCallbacks", {
      get() {
        throw new Error("trap");
      },
    });

    expect(
      normalizeDrainPayload({ fired: 1, truncated: false, pending: 0 }, hostile)
    ).toEqual(fallback);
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
}

let dumpIdentity = 0;

function makeObjectHandle(children: readonly FakeDumpHandle[]) {
  dumpIdentity += 1;
  const names = children.map((_, index) =>
    index === 0 ? "a" : String.fromCharCode(97 + index)
  );

  return {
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
    identity: dumpIdentity,
    className: "Object",
    dispose() {},
    getOwnPropertyNames: () => [...names],
    getOwnPropertyDescriptor: (key: string) => {
      const index = names.indexOf(key);

      return index >= 0 && children[index] ? { value: children[index] } : null;
    },
  };
}

function makeBinaryDumpTree(levels: number) {
  let current: FakeDumpHandle[] = [makeObjectHandle([])];

  for (let level = 0; level < levels; level++) {
    current = [makeObjectHandle(current), makeObjectHandle(current)];
  }

  const root = current[0];

  if (!root) {
    throw new Error("expected a dump tree root");
  }

  return root;
}

describe("wave 8: dump node budgets derive from caller limits", () => {
  it("rejects a tree beyond the caller-derived node budget without a fixed floor", () => {
    const tree = makeBinaryDumpTree(8);
    const limits = {
      ...DEFAULT_LIMITS,
      maxResultDepth: 8,
      maxResultEntries: 16,
      maxLogEntries: 16,
      memoryLimitBytes: 10_000,
      maxStringLength: 100,
    };

    // SAFETY: the fake handle exposes only the descriptor-safe surface read by safeDump.
    expect(safeDump(tree as never, limits)).toBeNull();
  });

  it("still dumps ordinary values under default limits", () => {
    const handle = makeObjectHandle([]);

    // SAFETY: the fake handle exposes only the descriptor-safe surface read by safeDump.
    expect(safeDump(handle as never, DEFAULT_LIMITS)).toEqual({});
  });
});

describe("wave 8: quickjs sandbox bounded cache and replay bookkeeping", () => {
  it("evicts direct outcomes deterministically when the derived cache bound is reached", async () => {
    const sandbox = await createQuickJSSandbox({
      timeoutMs: 500,
      maxSourceLength: 100,
      maxReplaySourceLength: 100,
      maxDirectExecutions: 2,
      maxReplayExecutions: 1,
      maxDirectTotalBytes: 1000,
      maxReplayTotalBytes: 1000,
    });
    const sources = ["1 + 1", "2 + 2", "3 + 3", "4 + 4", "5 + 5"];

    await sandbox.prepare(sources);

    expect(sandbox.stats().direct.executions).toBe(2);
    expect(sandbox.evaluate(sources[0] ?? "")).toMatchObject({
      ok: false,
      error: { message: "sandbox result not prepared" },
    });
    expect(sandbox.evaluate(sources[4] ?? "")).toMatchObject({
      ok: false,
      error: { message: "direct decoder budget exceeded" },
    });
  });

  it("bounds replay refusals and replay-owned entries", async () => {
    const sandbox = await createQuickJSSandbox({
      timeoutMs: 500,
      maxSourceLength: 100,
      maxReplaySourceLength: 100,
      maxDirectExecutions: 1,
      maxReplayExecutions: 1,
    });
    const sources = ["1 + 1", "2 + 2", "3 + 3", "4 + 4", "5 + 5"];

    await sandbox.prepareReplays(sources);

    expect(sandbox.stats().replay).toMatchObject({
      sources: 5,
      executions: 0,
      refused: 5,
    });
    expect(sandbox.evaluate(sources[0] ?? "")).toMatchObject({
      ok: false,
      error: { message: "sandbox result not prepared" },
    });
    expect(sandbox.evaluate(sources[4] ?? "")).toMatchObject({
      ok: false,
      error: { message: "replay execution budget exceeded" },
    });
  });
});

describe("wave 8: closed runtime fail-closed setup and observation", () => {
  it("verifies the virtual clock with small probe sources and marks missing snapshot truncated", async () => {
    const runtime = await createClosedRuntime({
      limits: { maxSourceLength: 50 },
    });

    try {
      const before = runtime.now();
      const value = runtime.evaluate("[Date.now(), performance.now()]").value;

      expect(value).toEqual([before, 0]);
      expect(runtime.snapshotCaptured).toBe(false);
      expect(runtime.measure("1").truncated).toBe(true);
    } finally {
      await runtime.dispose();
    }
  });

  it("rejects runtimes whose source limit cannot fit the minimal clock probe", async () => {
    await expect(
      createClosedRuntime({ limits: { maxSourceLength: 21 } })
    ).rejects.toThrow(/maxSourceLength/);
  });

  it("does not capture a snapshot when the baseline probe is truncated", async () => {
    const runtime = await createClosedRuntime({
      limits: { maxResultEntries: 1, maxSourceLength: 1_000_000 },
    });

    try {
      expect(runtime.snapshotCaptured).toBe(false);
      expect(runtime.measure("1").truncated).toBe(true);
    } finally {
      await runtime.dispose();
    }
  });

  it("disposes the sandbox when setup throws", async () => {
    testControl.runtimeMode = "fake-capture";
    testControl.disposeCalls = 0;

    try {
      await expect(createClosedRuntime()).rejects.toThrow(/capture exploded/);
      expect(testControl.disposeCalls).toBeGreaterThanOrEqual(1);
    } finally {
      testControl.runtimeMode = "real";
    }
  });

  it("marks asynchronous errors from timer settlement as truncated", async () => {
    const runtime = await createClosedRuntime();

    try {
      const measured = runtime.measure(
        'setTimeout(function () { Promise.reject(new Error("late")); }, 0); 0'
      );

      expect(measured.truncated).toBe(true);
    } finally {
      await runtime.dispose();
    }
  });
});

describe("wave 8: sandbox drain and advance guards", () => {
  it("fails closed for invalid drain and advance arguments", async () => {
    const sandbox = await createSandbox({
      runtime: "quickjs",
      limits: { timeoutMs: 500 },
    });

    try {
      expect(sandbox.drain(Number.NaN, 10)).toEqual({
        fired: 0,
        truncated: true,
        pending: 0,
      });
      expect(sandbox.drain(-1, 10)).toEqual({
        fired: 0,
        truncated: true,
        pending: 0,
      });
      expect(sandbox.drain(10, 1.5)).toEqual({
        fired: 0,
        truncated: true,
        pending: 0,
      });
      expect(sandbox.advance(Number.NaN)).toBe(0);
      expect(sandbox.advance(-1)).toBe(0);
    } finally {
      await sandbox.dispose();
    }
  });
});
