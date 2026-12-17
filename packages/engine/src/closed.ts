import { describeObservable } from "./describe.js";
import { hashJson, sha256 } from "./hash.js";
import type { JsonObject, JsonSerializable } from "./hash.js";
import type {
  DrainResult,
  EngineEvalOptions,
  EngineEvaluation,
  EngineHandle,
  EngineSandbox,
} from "./runtime/contracts.js";
import type { RuntimeId } from "./runtime/index.js";
import type { RuntimeLimits } from "./runtime/limits.js";
import type { ThrownDescription } from "./runtime/result.js";
import type { DecodedRecord, DecodedValue } from "./runtime/serialize.js";
import { createSandbox } from "./sandbox.js";
import { DEFAULT_SEED } from "./shim/identity.js";
import { buildSnapshotInstaller } from "./snapshot.js";

/** Clock override accepted by the sealed runtime. */
export interface ClosedClockOptions {
  readonly [key: string]: JsonSerializable | undefined;
  readonly mode?: string;
  readonly startEpochMs?: number;
  readonly performanceOriginMs?: number;
}

/** Named config sections that may be overridden by callers. */
export interface ClosedOverrides {
  readonly [key: string]: JsonSerializable | undefined;
  readonly random?: {
    readonly deterministic?: boolean;
  };
  readonly clock?: {
    readonly mode?: string;
  };
  readonly navigator?: JsonObject;
  readonly screen?: JsonObject;
  readonly location?: JsonObject;
  readonly document?: JsonObject;
  readonly storage?: JsonObject;
  readonly window?: JsonObject;
  readonly network?: JsonObject;
  readonly policy?: JsonObject;
}

/** Options accepted by createClosedRuntime. */
export interface ClosedRuntimeOptions {
  runtime?: RuntimeId;
  profile?: string;
  seed?: number | string;
  clock?: ClosedClockOptions;
  limits?: Partial<RuntimeLimits>;
  shims?: string[];
  overrides?: ClosedOverrides;
  locale?: string;
  evalOptions?: EngineEvalOptions;
}

type ClosedSeal = JsonObject & {
  runtime: RuntimeId;
  profile: string;
  seed: number | string;
  clock: ClosedClockOptions & { mode: string };
  limits?: Partial<RuntimeLimits>;
  shims?: string[];
  overrides?: ClosedOverrides;
  locale?: string;
};

/** One measured closed-runtime execution. */
export interface ClosedMeasurement {
  fingerprint: string;
  truncated: boolean;
  asyncOnlyTruncated?: boolean;
  result: EngineEvaluation;
  state: DecodedValue | null;
}

/** Stable closed-runtime surface consumed by equivalence checks. */
export interface ClosedRuntime {
  runtime: string;
  isolation: string;
  profile: string;
  seed: number;
  configHash: string;
  environmentHash: string;
  snapshotCaptured: boolean;
  evaluate: (code: string, evalOptions?: EngineEvalOptions) => EngineEvaluation;
  fingerprint: (code: string, evalOptions?: EngineEvalOptions) => string;
  measure: (code: string, evalOptions?: EngineEvalOptions) => ClosedMeasurement;
  advance: (ms: number) => number;
  now: () => number;
  dispose: () => Promise<void>;
}

const REQUIRED_CLOSED_SHIMS = Object.freeze(["core", "timers", "performance"]);

function verifyClosedClock(
  sandbox: EngineSandbox,
  expectedNow: number,
  expectedPerformance: number
) {
  const probes = [
    { source: "typeof Date", expected: "function" },
    { source: "typeof Date.now", expected: "function" },
    { source: "Date.now()", expected: expectedNow },
    { source: "new Date().getTime()", expected: expectedNow },
    { source: "typeof performance", expected: "object" },
    { source: "typeof performance.now", expected: "function" },
    { source: "performance.now()", expected: expectedPerformance },
  ];

  for (const probe of probes) {
    if (probe.source.length > sandbox.limits.maxSourceLength) {
      throw new Error(
        "closed runtime requires maxSourceLength large enough to verify the virtual clock"
      );
    }

    const result = sandbox.evaluate(probe.source);

    if (
      !result.ok ||
      result.timedOut ||
      result.truncated ||
      !Object.is(result.value, probe.expected)
    ) {
      throw new Error(
        "closed runtime requires deterministic virtual clock and performance"
      );
    }
  }
}

/** 封闭运行时默认值；seed 同时驱动 Math.random 与 crypto 熵流。 */
export const DEFAULT_SEAL = Object.freeze({
  runtime: "quickjs",
  profile: "chrome-120-macos",
  seed: DEFAULT_SEED,
  clock: Object.freeze({ mode: "virtual" }),
  replays: 2,
} as const);

/** 创建一个封闭运行时。 */
export async function createClosedRuntime(options: ClosedRuntimeOptions = {}) {
  const seal = normalizeSeal(options);
  // SAFETY: createSandbox() owns this structural contract and engine tests
  // validate every method consumed below.
  const sandbox = (await createSandbox(seal)) as EngineSandbox;
  let snapshotHandle: EngineHandle | null = null;

  try {
    if (sandbox.config.random?.deterministic !== true) {
      throw new Error("closed runtime requires deterministic Math.random");
    }

    if (sandbox.config.clock?.mode !== "virtual") {
      throw new Error("closed runtime requires clock.mode = 'virtual'");
    }

    if (sandbox.limits.settleMicrotasks <= 0) {
      throw new Error("closed runtime requires settleMicrotasks > 0");
    }

    const missingShims = REQUIRED_CLOSED_SHIMS.filter(
      (name) => !sandbox.shims.includes(name)
    );

    if (missingShims.length > 0) {
      throw new Error(
        `closed runtime requires shims: ${missingShims.join(", ")}`
      );
    }

    const clockConfig = sandbox.config.clock;
    const expectedNow =
      typeof clockConfig?.startEpochMs === "number"
        ? clockConfig.startEpochMs
        : sandbox.now();
    const expectedPerformance =
      typeof clockConfig?.startEpochMs === "number" &&
      typeof clockConfig?.performanceOriginMs === "number"
        ? clockConfig.startEpochMs - clockConfig.performanceOriginMs
        : 0;

    verifyClosedClock(sandbox, expectedNow, expectedPerformance);

    const baselineProbe = sandbox.evaluate("Object.keys(globalThis)");

    if (!baselineProbe.ok || baselineProbe.timedOut) {
      throw new Error(
        "closed runtime requires a readable global baseline probe"
      );
    }

    const canSnapshot = !baselineProbe.truncated;

    if (canSnapshot) {
      const installer = sandbox.evaluate(buildSnapshotInstaller());

      if (installer.ok && !installer.truncated && !installer.timedOut) {
        snapshotHandle = sandbox.captureGlobal("__cj_snapshot");
      }
    }
  } catch (error) {
    try {
      await sandbox.dispose();
    } catch (disposeError) {
      void disposeError;
    }

    throw error;
  }

  /** 执行一次并返回指纹与观测截断状态。 */
  function measure(code: string, evalOptions: EngineEvalOptions = {}) {
    const result = sandbox.evaluate(code, evalOptions);
    const drainDeadline = sandbox.now() + sandbox.limits.maxTimerHorizonMs;
    const settleResults: EngineEvaluation[] = [];
    let drainedFired = 0;
    let drainRounds = 0;
    let drainTruncated = false;
    let drainAsyncError: ThrownDescription | null = null;

    while (true) {
      if (drainRounds >= sandbox.limits.maxTimerDrainRounds) {
        drainTruncated = true;
        break;
      }

      drainRounds++;
      const remainingHorizon = Math.max(0, drainDeadline - sandbox.now());
      const remainingBudget = Math.max(
        0,
        sandbox.limits.maxTimerCallbacks - drainedFired
      );
      const report: DrainResult = sandbox.drain(
        remainingHorizon,
        remainingBudget
      );
      drainedFired += report.fired;

      if (report.truncated) {
        drainTruncated = true;
      }

      drainAsyncError ??= sandbox.takeAsyncError();
      const settled = sandbox.evaluate("0");
      settleResults.push(settled);
      drainAsyncError ??= settled.asyncError ?? sandbox.takeAsyncError();

      if (report.fired === 0) {
        break;
      }
    }

    const settleResult = settleResults.at(-1) ?? null;
    const stateResult = snapshotHandle
      ? sandbox.invokeCaptured(snapshotHandle)
      : null;
    const stateAsyncError =
      sandbox.takeAsyncError() ?? stateResult?.asyncError ?? null;
    const asyncErrorSignals: (ThrownDescription | null | undefined)[] = [
      result.asyncError,
      ...settleResults.map((part) => part.asyncError),
      stateResult?.asyncError,
      drainAsyncError,
      stateAsyncError,
    ];
    const uniqueAsyncErrors = new Map<string, ThrownDescription>();

    for (const signal of asyncErrorSignals) {
      if (signal) {
        uniqueAsyncErrors.set(
          `${signal.name}\0${signal.message}\0${signal.code ?? ""}`,
          signal
        );
      }
    }

    const multipleAsyncErrors = uniqueAsyncErrors.size > 1;
    const stateUnavailable = !stateResult || !stateResult.ok;
    const state = stateResult?.ok ? asDecodedRecord(stateResult.value) : null;
    const stateTruncated = Boolean(stateResult?.truncated);
    const timer = state?.timer;
    const timerRecord = asDecodedRecord(timer);
    const timerUnsettled =
      Number(timerRecord?.pendingDelayed) > 0 ||
      Number(timerRecord?.pendingIntervals) > 0 ||
      Number(timerRecord?.pendingFrames) > 0 ||
      Number(timerRecord?.pendingIdleCallbacks) > 0;
    const parts = [result, ...settleResults, stateResult].filter(
      isEngineEvaluation
    );
    const asyncError =
      drainAsyncError ??
      result.asyncError ??
      settleResult?.asyncError ??
      stateAsyncError ??
      null;
    const logs = parts.flatMap((part) => part.logs ?? []);
    const droppedLogs = parts.reduce(
      (sum, part) => sum + (part.droppedLogs ?? 0),
      0
    );
    const logTruncated =
      droppedLogs > 0 || logs.some((entry) => String(entry.text).endsWith("…"));

    const hardTruncated =
      (Boolean(result.truncated) && result.asyncOnlyTruncated !== true) ||
      Boolean(result.timedOut) ||
      settleResults.some(
        (part) =>
          ((part.truncated || part.timedOut) &&
            part.asyncOnlyTruncated !== true) ||
          part.timedOut
      ) ||
      multipleAsyncErrors ||
      stateUnavailable ||
      Boolean(stateResult?.timedOut) ||
      stateTruncated ||
      drainTruncated ||
      timerUnsettled ||
      logTruncated;
    const asyncOnlyTruncated =
      !hardTruncated &&
      (uniqueAsyncErrors.size > 0 ||
        result.asyncOnlyTruncated === true ||
        settleResults.some((part) => part.asyncOnlyTruncated === true));

    return {
      fingerprint: fingerprintResult(
        { ...result, logs, droppedLogs, asyncError },
        state
      ),
      truncated:
        hardTruncated || asyncOnlyTruncated || isInterruptedError(asyncError),
      asyncOnlyTruncated: asyncOnlyTruncated && !isInterruptedError(asyncError),
      result: { ...result, logs, droppedLogs, asyncError },
      state,
    } satisfies ClosedMeasurement;
  }

  const runtime: ClosedRuntime = {
    runtime: sandbox.runtime,
    isolation: sandbox.isolation,
    profile: seal.profile,
    seed: sandbox.config.seed ?? DEFAULT_SEED,
    configHash: sandbox.configHash,
    environmentHash: sandbox.environmentHash,
    snapshotCaptured: Boolean(snapshotHandle),

    evaluate(code, evalOptions = {}) {
      return sandbox.evaluate(code, evalOptions);
    },

    fingerprint(code, evalOptions = {}) {
      return measure(code, evalOptions).fingerprint;
    },

    measure,

    advance(ms) {
      return sandbox.advance(ms);
    },

    now() {
      return sandbox.now();
    },

    async dispose() {
      return sandbox.dispose();
    },
  };

  return runtime;
}

/** 把一次执行结果与执行后状态转成可比较的稳定指纹。 */
export function fingerprintResult(
  result: EngineEvaluation,
  state: DecodedValue | null = null
) {
  return hashJson({
    ok: Boolean(result.ok),
    value: describeObservable(result.value),
    error: result.error
      ? {
          name: result.error.name ?? "Error",
          message: result.error.message ?? "",
          code: result.error.code ?? null,
        }
      : null,
    asyncError: result.asyncError
      ? {
          name: result.asyncError.name ?? "Error",
          message: result.asyncError.message ?? "",
          code: result.asyncError.code ?? null,
        }
      : null,
    logs: Array.isArray(result.logs) ? result.logs : [],
    droppedLogs: result.droppedLogs ?? 0,
    timedOut: Boolean(result.timedOut),
    truncated: Boolean(result.truncated) || Boolean(result.timedOut),
    state: state == null ? null : describeObservable(state),
  });
}

/** 计算源码哈希，供审计绑定。 */
export function sourceHash(code: string) {
  return sha256(code);
}

function isInterruptedError(error: ThrownDescription | null | undefined) {
  if (!error) {
    return false;
  }

  return (
    /interrupt/i.test(String(error.name ?? "")) ||
    /interrupt/i.test(String(error.message ?? ""))
  );
}

function normalizeSeal(options: ClosedRuntimeOptions) {
  const randomOverride = options.overrides?.random;

  if (
    randomOverride &&
    Object.hasOwn(randomOverride, "deterministic") &&
    randomOverride.deterministic !== true
  ) {
    throw new Error("closed runtime requires deterministic Math.random");
  }

  if (
    options.overrides?.clock?.mode !== undefined &&
    options.overrides.clock.mode !== "virtual"
  ) {
    throw new Error("closed runtime requires clock.mode = 'virtual'");
  }

  const clock = { mode: "virtual", ...options.clock };

  if (clock.mode !== "virtual") {
    throw new Error("closed runtime requires clock.mode = 'virtual'");
  }

  return {
    runtime: options.runtime ?? DEFAULT_SEAL.runtime,
    profile: options.profile ?? DEFAULT_SEAL.profile,
    seed: options.seed ?? DEFAULT_SEAL.seed,
    clock,
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    ...(options.shims === undefined ? {} : { shims: options.shims }),
    ...(options.overrides === undefined
      ? {}
      : { overrides: options.overrides }),
    ...(options.locale === undefined ? {} : { locale: options.locale }),
  } satisfies ClosedSeal;
}

function asDecodedRecord(value: DecodedValue | undefined) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  if (
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof Map ||
    value instanceof Set ||
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer
  ) {
    return null;
  }

  // SAFETY: all remaining object variants in DecodedValue are plain records.
  return value as DecodedRecord;
}

function isEngineEvaluation(
  value: EngineEvaluation | null
): value is EngineEvaluation {
  return value !== null;
}
