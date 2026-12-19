import type { RunAnalysisOptions } from "@cj/analysis/analysis-types.js";
import { investigate } from "@cj/analysis/insight.js";
import type { RestoreEvidenceOptions } from "@cj/analysis/restore-evidence.js";
import { assertTestHookAllowed } from "@cj/core/utils/test-hooks.js";
import { DEFAULT_LIMITS, sha256, verifyEquivalence } from "@cj/engine";
import type { ClosedClockOptions } from "@cj/engine/closed.js";
import type {
  EquivalenceResult,
  ReplayOptions,
} from "@cj/engine/equivalence.js";

import { fuzzDecision, fuzzRejection } from "./model/adjudication.js";
import type { FuzzRejection } from "./model/adjudication.js";
import { recordDecision, toAudit } from "./model/decision.js";
import type { DecisionLog } from "./model/decision.js";
import { rebuildBundle } from "./rebuild.js";
import { runFuzzing } from "./runtime-fuzz.js";
import type { FuzzCampaignInput } from "./runtime-fuzz.js";
import { collectRuntimeTrace } from "./runtime-instrument.js";
import { reduceVerified } from "./verified-reduction.js";
import type {
  ReductionEvidence,
  ReduceVerifiedOptions,
  VerificationLimits,
} from "./verified-reduction.js";

const FORCED_EQUIVALENCE_VALUES = new Set(["different", "unstable"]);

/** 调用方提供的 fuzz 计划。 */
interface FuzzRequest extends FuzzCampaignInput {
  maxCases?: number;
}

/** `restoreProgram()` 的公开选项。 */
export interface RestoreOptions {
  sourceType?: "script" | "module" | "unambiguous";
  parserPlugins?: readonly string[];
  filename?: string;
  compact?: boolean;
  comments?: boolean;
  maxPasses?: number;
  maxRounds?: number;
  strict?: boolean;
  adjudication?: "off" | "summary" | "full";
  transforms?: Record<string, boolean>;
  analysis?: boolean | RunAnalysisOptions;
  insight?: boolean | RestoreEvidenceOptions;
  trace?: RestoreEvidenceOptions["trace"] | null;
  decodeStrings?: boolean;
  sandbox?: boolean;
  sandboxOptions?: unknown;
  dynamicEval?: boolean;
  dynamicConstants?: boolean;
  runtimeTrace?: boolean;
  fuzz?: boolean | FuzzRequest;
  reduction?: Partial<ReduceVerifiedOptions["reduction"]> | null;
  reduce?: boolean;
  verify?: boolean;
  replays?: number;
  runtime?: "quickjs" | "vm";
  profile?: string;
  seed?: number | string;
  clock?: ClosedClockOptions;
  limits?: VerificationLimits;
  __forceEquivalence?: "different" | "unstable";
}

type RebuildResult = ReturnType<typeof rebuildBundle> & {
  readonly decisionLog?: DecisionLog;
};

type RuntimeTraceValue = Awaited<ReturnType<typeof collectRuntimeTrace>>;
type FuzzValue = Awaited<ReturnType<typeof runFuzzing>>;

/** 运行时验证失败时的结构化错误视图。 */
export interface RuntimeFailure {
  schemaVersion: 1;
  engine: string;
  complete: false;
  error: { code: string; message: string };
  limitations: string[];
}

interface DynamicEvidence {
  runtimeTrace?: RuntimeTraceValue | RuntimeFailure;
  fuzz?: FuzzValue | RuntimeFailure;
}

interface DynamicEvidenceContext {
  code: string;
  candidateCode?: string;
  runtimeTraceRequested: boolean;
  fuzzRequested: boolean | FuzzRequest;
  seed?: number | string;
  limits?: VerificationLimits;
  profile?: string;
}

interface ErrorLike {
  message?: string;
}

/** 公开的验证结果视图（状态、重放次数与运行时信息）。 */
export interface VerificationView {
  status: string;
  replays: number;
  runtime: EquivalenceResult["runtime"] | null;
  reason?: string;
  message?: string;
  forced?: boolean;
}

/** 公开的归约结果视图。 */
export interface ReductionView {
  status: string;
  reason?: string;
  limitations?: string[];
  accepted?: number;
  error?: { name: string; message: string };
  schemaVersion?: number;
  engine?: string;
  state?: string;
  verified?: boolean;
  complete?: boolean;
  provenance?: {
    readonly sourceHash?: string | null;
    readonly binding?: string;
    readonly truncated?: boolean;
    readonly conflicts?: readonly string[];
    readonly limitations?: readonly string[];
    readonly state?: string;
  } | null;
  inputHash?: string;
  outputHash?: string;
  originalHash?: string;
  rounds?: number;
  candidatesTried?: number;
  rejected?: number;
  staticRefused?: number;
  converged?: boolean;
  stopReason?: string;
  reduction?: unknown;
  attempts?: readonly {
    kind: string;
    nodeType?: string;
    label?: string;
    start?: number | null;
    end?: number | null;
    estimate?: number;
    status?: string;
    reason?: string;
    unobservableEffect?: string;
    staticGuard?: string;
  }[];
}

interface VerifiedReductionRun {
  candidateCode: string;
  reduction: ReductionView | null;
}

interface ReductionRunContext {
  code: string;
  rebuild: RebuildResult;
  options: RestoreOptions;
  reduceRequested: boolean;
  reductionOptions: RestoreOptions["reduction"];
  rebuildVerified: boolean;
  callerSkipped: boolean;
  moduleUnverifiable: boolean;
  decisionLog: DecisionLog;
}

interface ReductionFailure {
  message?: string;
}

interface DecideStatusContext {
  strict: boolean;
  rebuildVerified: boolean;
  callerSkipped: boolean;
  behaviorVerified: boolean;
  verificationError: ErrorLike | null;
  equivalence: VerificationView;
  rebuild: RebuildResult;
  reductionFailure?: ReductionFailure | null;
  fuzzConflict?: FuzzRejection | null;
  reductionDegraded?: boolean;
  reductionState?: string | null;
}

interface GuaranteeContext {
  status: string;
  rebuild: RebuildResult;
  candidateDiffers: boolean;
  equivalence: VerificationView;
  reduction: ReductionView | null;
}

/**
 * 代码还原入口：无副作用重建 + 封闭运行时等价验证。
 *
 * 流程：
 * 1. `rebuildBundle()` 做固定点重建（静态契约 / 幂等 / 失败回退）；
 * 2. 在封闭运行时（默认 quickjs，固定 seed 与虚拟时钟）中分别重放原程序
 *    与还原程序；
 * 3. 两侧稳定且指纹相同才判定 `equivalent`；
 * 4. `strict`（默认）下任何失败都返回原始输入并标记 `reverted`。
 *
 * `__forceEquivalence` 是**测试专用钩子**（clean-spec §5 S5）：它把等价结论
 * 强制改写为 `different` / `unstable`，只允许在测试进程中传入；生产调用会
 * 直接抛错，避免它被当作可用的“跳过验证”开关。
 *
 * @param {string} code
 * @param {{
 *   sourceType?: "script" | "module" | "unambiguous",
 *   transforms?: object,
 *   maxPasses?: number,
 *   maxRounds?: number,
 *   strict?: boolean,
 *   verify?: boolean,
 *   replays?: number,
 *   runtime?: "quickjs" | "vm",
 *   profile?: string,
 *   seed?: number | string,
 *   clock?: object,
 *   limits?: object,
 *   filename?: string,
 *   reduce?: boolean,
 *   adjudication?: "off" | "summary" | "full",
 *   reduction?: {
 *     maxCandidates?: number,
 *     maxAccepted?: number,
 *     maxRounds?: number,
 *     minBodyBytes?: number,
 *     minLiteralEntries?: number,
 *   },
 *   __forceEquivalence?: "different" | "unstable",
 * }} [options]
 * @returns {Promise<{
 *   code: string,
 *   changed: boolean,
 *   audit: object,
 * }>}
 */
export async function restoreProgram(
  code: string,
  options: RestoreOptions = {}
) {
  if (typeof code !== "string") {
    throw new TypeError("restoreProgram() expects source code as a string");
  }

  if (options.runtime && options.runtime !== "quickjs") {
    throw new Error(
      "restoreProgram() requires the quickjs runtime for a closed-runtime claim"
    );
  }

  validateTestHooks(options);

  const strict = options.strict ?? true;
  const {
    reduce: reduceRequested = false,
    reduction: reductionOptions = null,
    runtimeTrace: runtimeTraceRequested = false,
    fuzz: fuzzRequested = false,
    ...rebuildOptions
  } = options;

  let rebuild: RebuildResult;

  try {
    rebuild = rebuildBundle(code, rebuildOptions);
  } catch (error) {
    if (isSyntaxError(error)) {
      return rejectedInput(code, { message: errorMessage(error) });
    }

    throw error;
  }

  const decisionLog = resolveDecisionLog(rebuild);

  const rebuildVerified = rebuild.audit.status === "verified";
  const callerSkipped = options.verify === false;
  const moduleUnverifiable = rebuild.audit.resolvedSourceType === "module";
  const { candidateCode, reduction } = await runVerifiedReduction({
    code,
    rebuild,
    options,
    reduceRequested,
    reductionOptions,
    rebuildVerified,
    callerSkipped,
    moduleUnverifiable,
    decisionLog,
  });

  const candidateDiffers = candidateCode !== code;

  const shouldVerify =
    !callerSkipped && !moduleUnverifiable && candidateDiffers;

  let equivalence: VerificationView = {
    status: "skipped",
    replays: 0,
    runtime: null,
  };
  let verificationError: ErrorLike | null = null;

  if (shouldVerify) {
    try {
      equivalence = await verifyEquivalence(
        code,
        candidateCode,
        equivalenceOptions(options, code, candidateCode, reduceRequested)
      );
    } catch (error) {
      const message = errorMessage(error);
      verificationError = { message };
      equivalence = {
        status: "error",
        replays: 0,
        runtime: null,
        message,
      };
    }
  } else {
    equivalence = {
      status: "skipped",
      replays: 0,
      runtime: null,
      reason:
        moduleUnverifiable && candidateDiffers
          ? "module-source-not-executable"
          : callerSkipped
            ? "verification-disabled"
            : rebuildVerified
              ? "no-candidate-changes"
              : "rebuild-not-verified",
    };
  }

  if (shouldVerify && !verificationError && options.__forceEquivalence) {
    equivalence = {
      ...equivalence,
      status: options.__forceEquivalence,
      forced: true,
    };
  }

  const behaviorVerified = callerSkipped
    ? false
    : candidateDiffers
      ? shouldVerify && equivalence.status === "equivalent"
      : true;

  // 动态证据必须先于最终裁决收集：同一候选的 fuzz 未插桩差分反例与等价
  // 验证观察面不同，可信反例要参与 strict 回退，而不是只写入审计。
  const dynamicEvidence = await collectDynamicEvidence({
    code,
    candidateCode: candidateDiffers ? candidateCode : undefined,
    runtimeTraceRequested,
    fuzzRequested,
    seed: options.seed,
    limits: options.limits,
    profile: options.profile,
  });

  // fuzz 裁决与 reject 判定共用同一份可信反例；裁决只是镜像，不参与放行。
  const fuzzVerdict = fuzzDecision(dynamicEvidence.fuzz);

  if (fuzzVerdict) {
    recordDecision(decisionLog, fuzzVerdict);
  }

  const reductionFailure =
    reduceRequested && reduction?.status === "failed"
      ? { message: reduction?.error?.message }
      : null;
  const reductionDegraded = reductionIsDegraded(reduction);
  const { status, rejection } = decideStatus({
    strict,
    rebuildVerified,
    callerSkipped,
    behaviorVerified,
    verificationError,
    equivalence,
    rebuild,
    reductionFailure,
    fuzzConflict: fuzzRejection(dynamicEvidence.fuzz),
    reductionDegraded,
    reductionState: reduction?.state ?? null,
  });

  const finalCode = status === "reverted" ? code : candidateCode;
  const inputHash = sha256(code);
  const outputHash = sha256(finalCode);
  const derived = derivedAuditState(status, reduction);

  // 最终裁决汇总绑定输入 / 输出 / 运行时配置与环境；若 rebuild 已产生
  // `audit.adjudication`，这里以合并后的完整日志重算，旧聚合只作为嵌套
  // `audit.rebuild.adjudication` 保留，顶层始终以本次结果为最终证据。
  const adjudication = toAudit(decisionLog, {
    full: options.adjudication === "full",
    binding: {
      inputHash,
      outputHash,
      configHash: equivalence.runtime?.configHash,
      environmentHash: equivalence.runtime?.environmentHash,
    },
  });

  const result = {
    code: finalCode,
    changed: finalCode !== code,
    audit: {
      schemaVersion: 1,
      tool: "cj-restore",
      status,
      ...derived,
      rejection,
      inputHash,
      outputHash,
      runtime: equivalence.runtime ?? null,
      equivalence,
      ...(reduceRequested ? { reduction } : {}),
      ...dynamicEvidence,
      adjudication,
      ...(rebuild.audit.insight ? { insight: rebuild.audit.insight } : {}),
      rebuild: rebuild.audit,
      guarantees: buildGuarantees({
        status,
        rebuild,
        candidateDiffers,
        equivalence,
        reduction,
      }),
      limitations: [
        ...new Set([
          ...(rebuild.audit.limitations ?? []),
          ...(shouldVerify
            ? [
                "timers-observed-within-bounded-horizon",
                "timers-beyond-horizon-not-observed",
                "function-values-opaque",
                "accessor-values-opaque",
                "environment-internal-non-enumerable-state-not-observed",
                "prototype-identity-not-observed",
                "environment-internals-not-observed",
                "deep-log-preview-truncation-unflagged",
                "log-text-ending-in-ellipsis-inconclusive",
                "non-error-throw-values-partially-observed",
                "guest-serialization-tags-spoofable",
                "symbol-identity-not-observed",
              ]
            : []),
          ...(reduceRequested
            ? [
                "reduction-candidates-bounded",
                "reduction-observation-surface",
                ...(reduction?.limitations ?? []),
              ]
            : []),
        ]),
      ],
    },
  };

  // 非枚举，避免改变既有结果 / JSON 形状；clean 的 revert 路径可用它
  // 按最终 outputHash 重新绑定 adjudication。
  Object.defineProperty(result, "decisionLog", {
    value: decisionLog,
    enumerable: false,
  });

  return result;
}

/**
 * 可选的运行时证据：只在 restore / clean 的封闭运行时路径上执行。
 * 失败只写入 `complete=false` 与 limitations，不改变等价结论。
 */
async function collectDynamicEvidence(context: DynamicEvidenceContext) {
  const {
    code,
    candidateCode,
    runtimeTraceRequested,
    fuzzRequested,
    seed,
    limits,
    profile,
  } = context;
  const result: DynamicEvidence = {};

  if (runtimeTraceRequested) {
    try {
      result.runtimeTrace = await collectRuntimeTrace(code, {
        seed,
        limits,
        profile,
      });
    } catch (error) {
      result.runtimeTrace = runtimeFailure(
        "cj-runtime-trace",
        "runtime-trace-failed",
        error
      );
    }
  }

  if (fuzzRequested) {
    try {
      const campaign: FuzzCampaignInput =
        typeof fuzzRequested === "object" && Array.isArray(fuzzRequested.cases)
          ? fuzzRequested
          : investigate(code, {
              cpg: false,
              insight: { includeReport: false },
            }).fuzz;
      const maxCases =
        typeof fuzzRequested === "object" ? fuzzRequested.maxCases : undefined;

      result.fuzz = await runFuzzing(code, campaign, {
        maxCases,
        candidateCode,
        seed,
        limits,
        profile,
      });
    } catch (error) {
      result.fuzz = runtimeFailure(
        "cj-runtime-fuzz",
        "runtime-fuzz-failed",
        error
      );
    }
  }

  return result;
}

function runtimeFailure(engine: string, code: string, cause: unknown) {
  return {
    schemaVersion: 1 as const,
    engine,
    complete: false as const,
    error: {
      code,
      message: errorMessage(cause),
    },
    limitations: [code],
  };
}

/**
 * 复用 rebuild 暴露的裁决日志。缺失或形状不合法都视为内部契约违约并
 * 立即抛错，避免静默丢弃 rebuild 的裁决证据。
 */
function resolveDecisionLog(rebuild: RebuildResult) {
  const log = rebuild?.decisionLog;
  const valid =
    log &&
    typeof log === "object" &&
    Array.isArray(log.entries) &&
    log.byAnchor instanceof Map &&
    log.counts &&
    typeof log.counts === "object" &&
    Number.isInteger(log.maxDecisions) &&
    log.maxDecisions >= 0;

  if (!log || !valid) {
    throw new TypeError(
      "rebuildBundle() returned an invalid decision log; adjudication evidence cannot be reconstructed"
    );
  }

  return log;
}

async function runVerifiedReduction({
  code,
  rebuild,
  options,
  reduceRequested,
  reductionOptions,
  rebuildVerified,
  callerSkipped,
  moduleUnverifiable,
  decisionLog,
}: ReductionRunContext) {
  if (!reduceRequested) {
    const run: VerifiedReductionRun = {
      candidateCode: rebuild.code,
      reduction: null,
    };

    return run;
  }

  if (!rebuildVerified) {
    const run: VerifiedReductionRun = {
      candidateCode: rebuild.code,
      reduction: { status: "skipped", reason: "rebuild-not-verified" },
    };

    return run;
  }

  if (moduleUnverifiable) {
    const run: VerifiedReductionRun = {
      candidateCode: rebuild.code,
      reduction: {
        status: "skipped",
        reason: "module-source-not-executable",
      },
    };

    return run;
  }

  if (callerSkipped) {
    const run: VerifiedReductionRun = {
      candidateCode: rebuild.code,
      reduction: { status: "skipped", reason: "verification-disabled" },
    };

    return run;
  }

  try {
    const reduced = await reduceVerified(rebuild.code, {
      ...options,
      original: code,
      reduction: reductionOptions ?? undefined,
      // SAFETY: rebuild.audit.insight is the JSON insight evidence produced by createRestoreEvidence; reduceVerified only reads its candidate summary.
      evidence: (rebuild.audit.insight ?? null) as ReductionEvidence | null,
      decisions: decisionLog,
    });
    // 失败关闭：降级 / 截断 / 带 limitation 的归约不能作为已验证输出，
    // 保留 rebuild 输出并把它明确标记为未验证（由 decideStatus 处理）。
    const degraded = reductionIsDegraded(reduced.audit);
    const run: VerifiedReductionRun = {
      candidateCode: !degraded && reduced.changed ? reduced.code : rebuild.code,
      reduction: reduced.audit,
    };

    return run;
  } catch (error) {
    const run: VerifiedReductionRun = {
      candidateCode: rebuild.code,
      reduction: {
        status: "failed",
        error: {
          name: errorName(error),
          message: errorMessage(error),
        },
      },
    };

    return run;
  }
}

function decideStatus({
  strict,
  rebuildVerified,
  callerSkipped,
  behaviorVerified,
  verificationError,
  equivalence,
  rebuild,
  reductionFailure = null,
  fuzzConflict = null,
  reductionDegraded = false,
  reductionState = null,
}: DecideStatusContext) {
  if (!rebuildVerified) {
    return {
      status: strict ? "reverted" : "unverified",
      rejection: rebuild.audit.rejection,
    };
  }

  if (callerSkipped) {
    return {
      status: "unverified",
      rejection: {
        code: "verification-skipped",
        check: "equivalence",
        message: "closed-runtime verification was disabled",
      },
    };
  }

  if (reductionFailure) {
    return {
      status: strict ? "reverted" : "unverified",
      rejection: {
        code: "reduction-failed",
        check: "reduction",
        message: reductionFailure.message ?? "verified reduction failed",
      },
    };
  }

  if (behaviorVerified) {
    // 等价验证通过但同一候选的 fuzz 差分发现可信反例时，以更强的动态
    // 证据否决候选；非 strict 模式只降级为 unverified。
    if (fuzzConflict) {
      return {
        status: strict ? "reverted" : "unverified",
        rejection: fuzzConflict,
      };
    }

    if (reductionDegraded) {
      return {
        status: strict ? "reverted" : "unverified",
        rejection: {
          code: "reduction-incomplete",
          check: "reduction",
          message: `verified reduction is incomplete (${reductionState ?? "degraded"})`,
        },
      };
    }

    return { status: "verified", rejection: null };
  }

  return {
    status: strict ? "reverted" : "unverified",
    rejection: verificationError
      ? {
          code: "runtime-error",
          check: "equivalence",
          message: errorMessage(verificationError),
        }
      : {
          code: "behavior-mismatch",
          check: "equivalence",
          message: `closed-runtime equivalence is ${equivalence.status}`,
        },
  };
}

/**
 * 归约审计是否处于失败关闭状态：state 非 complete、存在 limitation 或截断。
 * 旧版 / 模拟对象缺少 state 时只按明确字段判断，避免误伤未请求归约路径。
 */
function reductionIsDegraded(reduction: ReductionView | null) {
  if (!reduction || reduction.status === "failed") {
    return false;
  }

  if (
    reduction.state === "degraded" ||
    reduction.state === "contradictory" ||
    reduction.status === "unverified" ||
    reduction.status === "reverted"
  ) {
    return true;
  }

  if (reduction.complete === false) {
    return true;
  }

  if ((reduction.limitations ?? []).length > 0) {
    return true;
  }

  if (
    reduction.status === "verified" &&
    (reduction.complete !== true || reduction.verified !== true)
  ) {
    return true;
  }

  const provenance = reduction.provenance;

  if (
    provenance &&
    typeof provenance === "object" &&
    !Array.isArray(provenance)
  ) {
    if (Reflect.get(provenance, "truncated") === true) {
      return true;
    }

    const state = Reflect.get(provenance, "state");

    if (state === "degraded" || state === "contradictory") {
      return true;
    }
  }

  return false;
}

function derivedAuditState(status: string, reduction: ReductionView | null) {
  const contradictory = reduction?.state === "contradictory";
  const complete =
    status === "verified" && !contradictory && !reductionIsDegraded(reduction);

  return {
    state: contradictory
      ? ("contradictory" as const)
      : complete
        ? ("complete" as const)
        : ("degraded" as const),
    complete,
    verified: complete,
  };
}

function buildGuarantees({
  status,
  rebuild,
  candidateDiffers,
  equivalence,
  reduction,
}: GuaranteeContext) {
  if (status !== "verified") {
    return [];
  }

  const guarantees: string[] = [...rebuild.audit.guarantees];

  if (candidateDiffers) {
    guarantees.push("closed-runtime-determinism", "behavioral-equivalence");

    if (equivalence.replays >= 2) {
      guarantees.push("replay-stability");
    }
  } else {
    guarantees.push("no-change-identity");
  }

  if (
    (reduction?.accepted ?? 0) > 0 &&
    reduction?.state === "complete" &&
    reduction?.complete === true &&
    reduction?.verified === true &&
    !reductionIsDegraded(reduction)
  ) {
    guarantees.push("verified-reduction");
  }

  return guarantees;
}

function equivalenceOptions(
  options: RestoreOptions,
  original: string,
  candidate: string,
  adaptive: boolean
) {
  const base = {
    replays: options.replays,
    runtime: options.runtime,
    profile: options.profile,
    seed: options.seed,
    clock: options.clock,
  };

  // 源码上限必须覆盖实际比较的源文本：否则封闭运行时会在“source too
  // large”处拒绝执行，而一个从未执行的观测不能被当作等价证据。这里与
  // cleanSandboxBundle / verified-reduction 的放大策略保持一致。
  const maxSource = Math.max(original.length, candidate.length) + 8_192;
  const limits: VerificationLimits = {
    ...options.limits,
    maxSourceLength: Math.max(
      options.limits?.maxSourceLength ?? DEFAULT_LIMITS.maxSourceLength,
      maxSource
    ),
  };

  let result: ReplayOptions;

  if (adaptive) {
    const adaptiveLimits: VerificationLimits = {
      ...limits,
      timeoutMs: options.limits?.timeoutMs ?? 5_000,
      maxStringLength: options.limits?.maxStringLength ?? 2_000_000,
      maxReplaySourceLength: Math.max(
        options.limits?.maxReplaySourceLength ?? 0,
        maxSource,
        262_144
      ),
      maxReplayExecutions: options.limits?.maxReplayExecutions ?? 256,
      maxReplayTotalBytes: options.limits?.maxReplayTotalBytes ?? 64_000_000,
    };

    result = {
      ...base,
      limits: adaptiveLimits,
    };
  } else {
    result = { ...base, limits };
  }

  return result;
}

function validateTestHooks(options: RestoreOptions) {
  if (options.__forceEquivalence === undefined) {
    return;
  }

  assertTestHookAllowed("__forceEquivalence");

  if (!FORCED_EQUIVALENCE_VALUES.has(options.__forceEquivalence)) {
    throw new Error('__forceEquivalence must be "different" or "unstable"');
  }
}

function rejectedInput(code: string, cause: ErrorLike) {
  const hash = sha256(code);

  return {
    code,
    changed: false,
    audit: {
      schemaVersion: 1,
      tool: "cj-restore",
      status: "reverted",
      state: "degraded",
      complete: false,
      verified: false,
      rejection: {
        code: "input-error",
        check: "parse",
        message: cause.message ?? "SyntaxError",
      },
      inputHash: hash,
      outputHash: hash,
      runtime: null,
      equivalence: { status: "skipped", replays: 0, runtime: null },
      rebuild: null,
      guarantees: [],
    },
  };
}

function isSyntaxError(cause: unknown) {
  if (cause instanceof SyntaxError) {
    return true;
  }

  return causelike(cause) && Reflect.get(cause, "name") === "SyntaxError";
}

function causelike(cause: unknown): cause is object {
  return cause !== null && typeof cause === "object";
}

function errorMessage(cause: unknown) {
  if (causelike(cause) && Reflect.get(cause, "message") != null) {
    return String(Reflect.get(cause, "message"));
  }

  return String(cause);
}

function errorName(cause: unknown) {
  if (causelike(cause) && Reflect.get(cause, "name") != null) {
    return String(Reflect.get(cause, "name"));
  }

  return "Error";
}
