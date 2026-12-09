import { DEFAULT_LIMITS, sha256, verifyEquivalence } from "../engine/index.js";
import { investigate } from "../insights/insight.js";
import { assertTestHookAllowed } from "../utils/test-hooks.js";
import { fuzzDecision, fuzzRejection } from "./model/adjudication.js";
import { recordDecision, toAudit } from "./model/decision.js";
import { rebuildBundle } from "./rebuild.js";
import { runFuzzing } from "./runtime-fuzz.js";
import { collectRuntimeTrace } from "./runtime-instrument.js";
import { reduceVerified } from "./verified-reduction.js";

const FORCED_EQUIVALENCE_VALUES = new Set(["different", "unstable"]);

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
export async function restoreProgram(code, options = {}) {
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

  let rebuild;

  try {
    rebuild = rebuildBundle(code, rebuildOptions);
  } catch (error) {
    if (error instanceof SyntaxError || error?.name === "SyntaxError") {
      return rejectedInput(code, error);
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

  let equivalence;
  let verificationError = null;

  if (shouldVerify) {
    try {
      equivalence = await verifyEquivalence(
        code,
        candidateCode,
        equivalenceOptions(options, code, candidateCode, reduceRequested)
      );
    } catch (error) {
      verificationError = error;
      equivalence = {
        status: "error",
        replays: 0,
        runtime: null,
        message: error?.message ?? String(error),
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

  const { status, rejection } = decideStatus({
    strict,
    rebuildVerified,
    callerSkipped,
    behaviorVerified,
    verificationError,
    equivalence,
    rebuild,
    fuzzConflict: fuzzRejection(dynamicEvidence.fuzz),
  });

  const finalCode = status === "reverted" ? code : candidateCode;
  const inputHash = sha256(code);
  const outputHash = sha256(finalCode);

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
 *
 * @param {object} context
 * @returns {Promise<object>}
 */
async function collectDynamicEvidence(context) {
  const {
    code,
    candidateCode,
    runtimeTraceRequested,
    fuzzRequested,
    seed,
    limits,
    profile,
  } = context;
  const result = {};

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
      const campaign =
        typeof fuzzRequested === "object" && Array.isArray(fuzzRequested.cases)
          ? fuzzRequested
          : investigate(code, {
              cpg: false,
              insight: { includeReport: false },
            }).fuzz;

      result.fuzz = await runFuzzing(code, campaign, {
        maxCases: fuzzRequested?.maxCases,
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

/**
 * @param {string} engine
 * @param {string} code
 * @param {unknown} error
 * @returns {object}
 */
function runtimeFailure(engine, code, error) {
  return {
    schemaVersion: 1,
    engine,
    complete: false,
    error: {
      code,
      message: error?.message ?? String(error),
    },
    limitations: [code],
  };
}

/**
 * 复用 rebuild 暴露的裁决日志。缺失或形状不合法都视为内部契约违约并
 * 立即抛错，避免静默丢弃 rebuild 的裁决证据。
 *
 * @param {object} rebuild
 * @returns {ReturnType<import("./model/decision.js").createDecisionLog>}
 */
function resolveDecisionLog(rebuild) {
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

  if (!valid) {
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
}) {
  if (!reduceRequested) {
    return { candidateCode: rebuild.code, reduction: null };
  }

  if (!rebuildVerified) {
    return {
      candidateCode: rebuild.code,
      reduction: { status: "skipped", reason: "rebuild-not-verified" },
    };
  }

  if (moduleUnverifiable) {
    return {
      candidateCode: rebuild.code,
      reduction: {
        status: "skipped",
        reason: "module-source-not-executable",
      },
    };
  }

  if (callerSkipped) {
    return {
      candidateCode: rebuild.code,
      reduction: { status: "skipped", reason: "verification-disabled" },
    };
  }

  try {
    const reduced = await reduceVerified(rebuild.code, {
      ...options,
      original: code,
      reduction: reductionOptions,
      evidence: rebuild.audit.insight ?? null,
      decisions: decisionLog,
    });

    return {
      candidateCode: reduced.changed ? reduced.code : rebuild.code,
      reduction: reduced.audit,
    };
  } catch (error) {
    return {
      candidateCode: rebuild.code,
      reduction: {
        status: "failed",
        error: {
          name: error?.name ?? "Error",
          message: error?.message ?? String(error),
        },
      },
    };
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
  fuzzConflict = null,
}) {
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

  if (behaviorVerified) {
    // 等价验证通过但同一候选的 fuzz 差分发现可信反例时，以更强的动态
    // 证据否决候选；非 strict 模式只降级为 unverified。
    if (fuzzConflict) {
      return {
        status: strict ? "reverted" : "unverified",
        rejection: fuzzConflict,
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
          message: verificationError?.message ?? String(verificationError),
        }
      : {
          code: "behavior-mismatch",
          check: "equivalence",
          message: `closed-runtime equivalence is ${equivalence.status}`,
        },
  };
}

function buildGuarantees({
  status,
  rebuild,
  candidateDiffers,
  equivalence,
  reduction,
}) {
  if (status !== "verified") {
    return [];
  }

  const guarantees = [...rebuild.audit.guarantees];

  if (candidateDiffers) {
    guarantees.push("closed-runtime-determinism", "behavioral-equivalence");

    if (equivalence.replays >= 2) {
      guarantees.push("replay-stability");
    }
  } else {
    guarantees.push("no-change-identity");
  }

  if (reduction?.accepted > 0) {
    guarantees.push("verified-reduction");
  }

  return guarantees;
}

function equivalenceOptions(options, original, candidate, adaptive) {
  const base = {
    replays: options.replays,
    runtime: options.runtime,
    profile: options.profile,
    seed: options.seed,
    clock: options.clock,
    limits: options.limits,
  };

  // 源码上限必须覆盖实际比较的源文本：否则封闭运行时会在“source too
  // large”处拒绝执行，而一个从未执行的观测不能被当作等价证据。这里与
  // cleanSandboxBundle / verified-reduction 的放大策略保持一致。
  const maxSource = Math.max(original.length, candidate.length) + 8_192;
  const limits = {
    ...options.limits,
    maxSourceLength: Math.max(
      options.limits?.maxSourceLength ?? DEFAULT_LIMITS.maxSourceLength,
      maxSource
    ),
  };

  if (!adaptive) {
    return { ...base, limits };
  }

  return {
    ...base,
    limits: {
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
    },
  };
}

function validateTestHooks(options) {
  if (options.__forceEquivalence === undefined) {
    return;
  }

  assertTestHookAllowed("__forceEquivalence");

  if (!FORCED_EQUIVALENCE_VALUES.has(options.__forceEquivalence)) {
    throw new Error('__forceEquivalence must be "different" or "unstable"');
  }
}

function rejectedInput(code, error) {
  const hash = sha256(code);

  return {
    code,
    changed: false,
    audit: {
      schemaVersion: 1,
      tool: "cj-restore",
      status: "reverted",
      rejection: {
        code: "input-error",
        check: "parse",
        message: error?.message ?? String(error),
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
