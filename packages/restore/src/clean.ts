import { sourceHash } from "@cj/analysis/dynamic.js";
import { investigate } from "@cj/analysis/insight.js";
import { assertTestHookAllowed } from "@cj/core/utils/test-hooks.js";
import { verifyEquivalence } from "@cj/engine/equivalence.js";
import type { EquivalenceResult } from "@cj/engine/equivalence.js";
import { sha256 } from "@cj/engine/hash.js";
import type { QuickJSSandboxLimits } from "@cj/engine/quickjs-sandbox.js";

import { deobfuscateAsyncWithEvidence } from "./deobfuscate.js";
import type { SandboxSourceCandidate } from "./deobfuscate.js";
import { fuzzDecision, fuzzRejection } from "./model/adjudication.js";
import { recordDecision, toAudit } from "./model/decision.js";
import type { DecisionAudit, DecisionLog } from "./model/decision.js";
import { lintCleanOutput, summarizeLint } from "./output-lint.js";
import { restoreProgram } from "./restore.js";
import type { RestoreOptions } from "./restore.js";
import { runFuzzing } from "./runtime-fuzz.js";
import type { FuzzCampaignInput } from "./runtime-fuzz.js";
import { collectRuntimeTrace } from "./runtime-instrument.js";
import type { VerificationLimits } from "./verified-reduction.js";

/** 底线：封闭运行时验证至少要重放两次才能声明稳定性。 */
const MIN_REPLAYS = 2;

const FORCED_EQUIVALENCE_VALUES = new Set(["different", "unstable"]);

const RESTORE_TOP_GUARANTEES = new Set([
  "behavioral-equivalence",
  "closed-runtime-determinism",
  "no-change-identity",
  "replay-stability",
]);

const CLOSED_RUNTIME_LIMITATIONS = Object.freeze([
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
]);

type RestoreResult = Awaited<ReturnType<typeof restoreProgram>>;
type RestoreEquivalence = RestoreResult["audit"]["equivalence"];
type DeobfuscateEvidence = Awaited<
  ReturnType<typeof deobfuscateAsyncWithEvidence>
>;
type LintSummary = ReturnType<typeof summarizeLint>;
type LintResult = ReturnType<typeof lintCleanOutput>;

/** `cleanBundle()` 的公开选项。 */
export interface CleanOptions extends RestoreOptions {
  sandboxOptions?: Partial<QuickJSSandboxLimits>;
  onSandboxSources?: (candidates: readonly SandboxSourceCandidate[]) => void;
}

interface CleanOverride {
  option: string;
  requested: boolean | number;
  applied: boolean | number;
}

interface PrepareEvidence {
  schemaVersion: 1;
  tool: string;
  mode: string;
  inputHash: string;
  outputHash: string;
  changed: boolean;
  rounds: number;
  converged: boolean;
  stopReason: string;
  dynamicEval: DeobfuscateEvidence["expressionStats"];
  sandbox: DeobfuscateEvidence["sandbox"];
  status: string;
  equivalence?: RestoreEquivalence;
}

interface CleanEvidence {
  profile: string;
  replays: number;
  verification: "required";
  strict: true;
  overrides: CleanOverride[];
  preprocessing?: "sandbox";
  prepareEquivalence?: "required";
  lint?: LintSummary;
}

interface CleanRejection {
  code: string;
  check: string;
  message: string;
  stage?: string;
  equivalenceStatus?: string;
  cause?: unknown;
}

interface RevertExtra extends CleanDynamicEvidence {
  restoreEquivalence?: RestoreEquivalence | null;
}

interface RevertAudit {
  status: "reverted";
  state: "degraded";
  complete: false;
  verified: false;
  rejection: CleanRejection;
  inputHash: string;
  outputHash: string;
  guarantees: string[];
  mode: "clean";
  clean: CleanEvidence;
  prepare?: PrepareEvidence;
  adjudication?: DecisionAudit;
  restoreEquivalence?: RestoreEquivalence | null;
  runtimeTrace?: CleanDynamicEvidence["runtimeTrace"];
  fuzz?: CleanDynamicEvidence["fuzz"];
}

interface RebindBinding {
  inputHash: string;
  outputHash: string;
  configHash?: string;
  environmentHash?: string;
}

/**
 * 一站式的 fail-closed bundle 清理入口。
 *
 * 与直接调用 `restoreProgram()` 的差别：
 * - 调用方**无法**关闭底线：永远 `strict: true` / `verify: true`，
 *   `replays` 至少为 2；
 * - 等价验证通过后还要通过差分 oxlint 门禁（正确性规则 + 输入差分预算）；
 *   任何新引入诊断或 oxlint 不可用都回退原始输入。
 *
 * 被强制修正的选项不会静默丢弃：记录在 `audit.clean.overrides` 中。
 * 其余选项原样透传给 `restoreProgram()`，并保留其全部 fail-closed 语义。
 * lint 结果写入 `audit.clean.lint`。
 *
 * @param {string} code
 * @param {{
 *   sourceType?: "script" | "module" | "unambiguous",
 *   transforms?: object,
 *   maxPasses?: number,
 *   maxRounds?: number,
 *   runtime?: "quickjs",
 *   profile?: string,
 *   seed?: number | string,
 *   clock?: object,
 *   limits?: object,
 *   filename?: string,
 *   strict?: boolean,
 *   verify?: boolean,
 *   replays?: number,
 * }} [options]
 * @returns {Promise<{
 *   code: string,
 *   changed: boolean,
 *   audit: object,
 * }>}
 */
export async function cleanBundle(code: string, options: CleanOptions = {}) {
  if (typeof code !== "string") {
    throw new TypeError("cleanBundle() expects source code as a string");
  }

  validateCleanOptions(options);
  const clean = cleanSettings(options);

  return options.sandbox === true
    ? cleanSandboxBundle(code, options, clean)
    : cleanWithoutSandbox(code, options, clean);
}

/** 在执行任何沙箱前导之前拒绝非法运行时与未授权的测试钩子。 */
function validateCleanOptions(options: CleanOptions) {
  if (options.runtime && options.runtime !== "quickjs") {
    throw new Error(
      "cleanBundle() requires the quickjs runtime for a closed-runtime claim"
    );
  }

  if (options.__forceEquivalence !== undefined) {
    assertTestHookAllowed("__forceEquivalence");

    if (!FORCED_EQUIVALENCE_VALUES.has(options.__forceEquivalence)) {
      throw new Error('__forceEquivalence must be "different" or "unstable"');
    }
  }

  if (Reflect.get(options, "__forceContractFailure") !== undefined) {
    assertTestHookAllowed("__forceContractFailure");
  }
}

function restoreForClean(
  code: string,
  options: CleanOptions,
  clean: CleanEvidence
) {
  return restoreProgram(code, {
    ...restoreOptions(options),
    strict: true,
    verify: true,
    replays: clean.replays,
  });
}

function checkCleanOutput(
  original: string,
  candidate: string,
  clean: CleanEvidence
) {
  let lint: LintResult;

  try {
    lint = lintCleanOutput(original, candidate);
    clean.lint = summarizeLint(lint);
  } catch (error) {
    return {
      code: "output-lint-unavailable",
      check: "lint",
      message: errorMessage(error),
    };
  }

  if (lint.status === "pass") {
    return null;
  }

  return lint.status === "unavailable"
    ? {
        code: "output-lint-unavailable",
        check: "lint",
        message: lint.error?.message ?? "oxlint is unavailable",
      }
    : {
        code: "output-lint",
        check: "lint",
        message: `output has ${lint.introduced.length} introduced lint diagnostic(s)`,
      };
}

async function cleanWithoutSandbox(
  code: string,
  options: CleanOptions,
  clean: CleanEvidence
) {
  const result = await restoreForClean(code, options, clean);
  const rejection =
    result.audit.status === "verified"
      ? checkCleanOutput(code, result.code, clean)
      : null;

  if (rejection) {
    return {
      code,
      changed: false,
      audit: {
        ...result.audit,
        status: "reverted",
        state: "degraded",
        complete: false,
        verified: false,
        rejection,
        outputHash: result.audit.inputHash,
        adjudication: rebindAdjudication(result, {
          inputHash: result.audit.inputHash,
          outputHash: result.audit.inputHash,
        }),
        guarantees: [],
        mode: "clean",
        clean,
      },
    };
  }

  return {
    code: result.code,
    changed: result.changed,
    audit: {
      ...result.audit,
      mode: "clean",
      clean,
    },
  };
}

/** 强制 clean 的底线选项，并记录被修正的请求。 */
function cleanSettings(options: CleanOptions) {
  const overrides: CleanOverride[] = [];

  if (options.strict === false) {
    overrides.push({ option: "strict", requested: false, applied: true });
  }

  if (options.verify === false) {
    overrides.push({ option: "verify", requested: false, applied: true });
  }

  if (options.decodeStrings) {
    overrides.push({
      option: "decodeStrings",
      requested: true,
      applied: false,
    });
  }

  if (options.dynamicEval) {
    overrides.push({
      option: "dynamicEval",
      requested: true,
      applied: false,
    });
  }

  if (options.dynamicConstants) {
    overrides.push({
      option: "dynamicConstants",
      requested: true,
      // 非沙箱路径不透传该选项（rebuild 从不执行输入）；沙箱预处理会
      // 显式转发，因此按其实际生效值记录。
      applied: options.sandbox === true,
    });
  }

  let replays = MIN_REPLAYS;

  if (options.replays !== undefined) {
    const requested = options.replays;

    if (Number.isInteger(requested) && requested >= MIN_REPLAYS) {
      replays = requested;
    }

    if (requested !== replays) {
      overrides.push({ option: "replays", requested, applied: replays });
    }
  }

  return {
    profile: "strict",
    replays,
    verification: "required",
    strict: true,
    overrides,
  } satisfies CleanEvidence;
}

/** 去掉只属于沙箱预处理的选项，避免传给 rebuild / restore。 */
function restoreOptions(options: CleanOptions) {
  const {
    sandbox: _sandbox,
    sandboxOptions: _sandboxOptions,
    decodeStrings: _decodeStrings,
    dynamicEval: _dynamicEval,
    dynamicConstants: _dynamicConstants,
    onSandboxSources: _onSandboxSources,
    ...rest
  } = options;

  return rest;
}

/**
 * 带沙箱前导的 fail-closed clean。
 *
 * 五步：
 * 1. 受限 QuickJS 沙箱执行解码器 / 确定性前导重放；
 * 2. Stage A：原始输入 vs 预处理输出的封闭运行时等价；
 * 3. Stage B：对预处理输出执行 strict rebuild + restore；
 * 4. Stage C：原始输入 vs 最终输出的等价（未变化时复用 Stage A）；
 * 5. 差分 oxlint 门禁（原始输入为基线）。
 *
 * 任一步失败都回退原始输入，绝不输出未验证的中间产物。
 */
async function runSandboxPrepass(code: string, options: CleanOptions) {
  return deobfuscateAsyncWithEvidence(code, {
    sourceType: options.sourceType,
    parserPlugins: options.parserPlugins,
    filename: options.filename,
    maxRounds: options.maxRounds,
    // clean 审计记录 dynamicEval applied:false，预处理必须显式禁用，
    // 否则默认 true 会让调用方的 false 被忽略、并产生未记录的求值替换。
    dynamicEval: false,
    dynamicConstants: options.dynamicConstants,
    onSandboxSources: options.onSandboxSources,
    sandbox: true,
    sandboxOptions: {
      ...options.sandboxOptions,
      // verified clean 强制普通解码器也双跑。
      doubleRunDirect: true,
    },
  });
}

async function cleanSandboxBundle(
  code: string,
  options: CleanOptions,
  clean: CleanEvidence
) {
  const { replays } = clean;
  clean.preprocessing = "sandbox";
  clean.prepareEquivalence = "required";

  let prepareResult: DeobfuscateEvidence;

  try {
    prepareResult = await runSandboxPrepass(code, options);
  } catch (error) {
    return revertClean(code, clean, {
      code: "prepass-error",
      check: "prepare",
      stage: "prepare",
      message: errorMessage(error),
    });
  }

  const preCode = prepareResult.code;
  const verifyLimits =
    options.reduce === true || code.length > 100_000 || preCode.length > 100_000
      ? adaptiveLimits(code, preCode, options)
      : options.limits;

  let prepare: PrepareEvidence = {
    schemaVersion: 1,
    tool: "cj-prepare",
    mode: "sandbox",
    inputHash: sha256(code),
    outputHash: sha256(preCode),
    changed: preCode !== code,
    rounds: prepareResult.rounds,
    converged: prepareResult.converged,
    stopReason: prepareResult.stopReason,
    dynamicEval: prepareResult.expressionStats,
    sandbox: prepareResult.sandbox,
    status: "skipped",
  };

  if (preCode !== code) {
    if (options.sourceType === "module") {
      return revertClean(
        code,
        clean,
        {
          code: "prepass-module-unverifiable",
          check: "prepare",
          stage: "prepare",
          message: "module source cannot be executed for equivalence",
        },
        { ...prepare, status: "failed" }
      );
    }

    let stageA: EquivalenceResult;

    try {
      stageA = await verifyEquivalence(code, preCode, {
        ...restoreOptions(options),
        replays,
        limits: verifyLimits,
      });
    } catch (error) {
      return revertClean(
        code,
        clean,
        {
          code: "runtime-error",
          check: "prepare-equivalence",
          stage: "prepare",
          message: errorMessage(error),
        },
        { ...prepare, status: "failed" }
      );
    }

    if (stageA.status !== "equivalent") {
      return revertClean(
        code,
        clean,
        {
          code: "behavior-mismatch",
          check: "prepare-equivalence",
          stage: "prepare",
          message: `pre-pass equivalence is ${stageA.status}`,
          equivalenceStatus: stageA.status,
        },
        { ...prepare, status: "failed", equivalence: stageA }
      );
    }

    prepare = { ...prepare, status: "verified", equivalence: stageA };
  }

  const result = await restoreForClean(
    preCode,
    { ...options, limits: verifyLimits },
    clean
  );

  // module 源码无法在封闭运行时执行；即使两侧“同样报错”，也不能当作等价。
  if (
    preCode !== code &&
    result.audit.rebuild?.resolvedSourceType === "module"
  ) {
    return revertClean(
      code,
      clean,
      {
        code: "prepass-module-unverifiable",
        check: "prepare",
        stage: "prepare",
        message: "module source cannot be executed for equivalence",
      },
      { ...prepare, status: "failed" },
      { restoreEquivalence: result.audit.equivalence },
      result
    );
  }

  if (result.audit.status !== "verified") {
    return revertClean(
      code,
      clean,
      {
        code: "post-prepare-rebuild-failed",
        check: "rebuild",
        stage: "rebuild",
        message: `restore did not verify: ${result.audit.rejection?.code ?? "unknown"}`,
        cause: result.audit.rejection ?? null,
      },
      prepare,
      { restoreEquivalence: result.audit.equivalence },
      result
    );
  }

  const finalCode = result.code;
  let finalEquivalence = prepare.equivalence ?? result.audit.equivalence;

  if (preCode !== code && finalCode !== preCode) {
    try {
      finalEquivalence = await verifyEquivalence(code, finalCode, {
        ...restoreOptions(options),
        replays,
        limits: verifyLimits,
      });
    } catch (error) {
      return revertClean(
        code,
        clean,
        {
          code: "runtime-error",
          check: "equivalence",
          stage: "equivalence",
          message: errorMessage(error),
        },
        prepare,
        { restoreEquivalence: result.audit.equivalence },
        result
      );
    }

    if (finalEquivalence.status !== "equivalent") {
      return revertClean(
        code,
        clean,
        {
          code: "behavior-mismatch",
          check: "equivalence",
          stage: "equivalence",
          message: `original vs final equivalence is ${finalEquivalence.status}`,
          equivalenceStatus: finalEquivalence.status,
        },
        prepare,
        { restoreEquivalence: result.audit.equivalence },
        result
      );
    }
  }

  const rejection = checkCleanOutput(code, finalCode, clean);

  if (rejection) {
    return revertClean(
      code,
      clean,
      rejection,
      prepare,
      { restoreEquivalence: result.audit.equivalence },
      result
    );
  }

  const changed = finalCode !== code;
  const inputHash = sha256(code);
  const outputHash = sha256(finalCode);
  const runtime = finalEquivalence.runtime ?? result.audit.runtime ?? null;
  const dynamicEvidence =
    preCode === code
      ? {}
      : await collectCleanDynamicEvidence(
          code,
          finalCode === code ? undefined : finalCode,
          options,
          verifyLimits
        );
  const fuzzConflict =
    preCode === code ? null : freshFuzzConflict(dynamicEvidence);
  const fuzzVerdict = fuzzDecision(dynamicEvidence.fuzz);

  if (fuzzVerdict) {
    const log = decisionLogOf(result);

    if (log) {
      recordDecision(log, fuzzVerdict);
    }
  }

  if (fuzzConflict) {
    return revertClean(
      code,
      clean,
      fuzzConflict,
      prepare,
      { restoreEquivalence: result.audit.equivalence, ...dynamicEvidence },
      result
    );
  }

  const adjudication = rebindAdjudication(result, {
    inputHash,
    outputHash,
    configHash: runtime?.configHash,
    environmentHash: runtime?.environmentHash,
  });

  return {
    code: finalCode,
    changed,
    audit: {
      ...result.audit,
      ...dynamicEvidence,
      inputHash,
      outputHash,
      runtime,
      equivalence: finalEquivalence,
      restoreEquivalence: result.audit.equivalence,
      prepare,
      evidenceBinding: {
        originalHash: inputHash,
        prepareHash: sha256(preCode),
        outputHash,
        originalSourceHash: sourceHash(code),
        prepareSourceHash: sourceHash(preCode),
        finalSourceHash: sourceHash(finalCode),
        dynamicSource:
          options.runtimeTrace === true || Boolean(options.fuzz)
            ? "original"
            : null,
      },
      ...(adjudication ? { adjudication } : {}),
      guarantees: cleanGuarantees(
        result.audit.guarantees ?? [],
        changed,
        finalEquivalence.replays
      ),
      limitations: cleanLimitations(
        "limitations" in result.audit ? result.audit.limitations : [],
        changed || finalEquivalence.status === "equivalent"
      ),
      mode: "clean",
      clean,
    },
  };
}

function cleanGuarantees(
  base: readonly string[],
  changed: boolean,
  replays: number
) {
  const carried = base.filter((entry) => !RESTORE_TOP_GUARANTEES.has(entry));

  if (!changed) {
    return [...new Set([...carried, "no-change-identity"])];
  }

  return [
    ...new Set([
      ...carried,
      "closed-runtime-determinism",
      "behavioral-equivalence",
      ...(replays >= 2 ? ["replay-stability"] : []),
    ]),
  ];
}

function cleanLimitations(base: readonly string[], verified: boolean) {
  return [
    ...new Set([...base, ...(verified ? CLOSED_RUNTIME_LIMITATIONS : [])]),
  ];
}

/** 按输入尺寸放大封闭运行时限；环境 prelude 也受 maxSourceLength 约束。 */
function adaptiveLimits(
  original: string,
  candidate: string | null | undefined,
  options: CleanOptions
) {
  const maxSource = Math.max(original.length, candidate?.length ?? 0) + 8_192;
  const limits: VerificationLimits = {
    ...options.limits,
    maxStringLength: options.limits?.maxStringLength ?? 2_000_000,
    maxSourceLength: Math.max(
      options.limits?.maxSourceLength ?? 0,
      maxSource,
      100_000
    ),
    maxReplaySourceLength: Math.max(
      options.limits?.maxReplaySourceLength ?? 0,
      maxSource,
      262_144
    ),
    maxReplayExecutions: options.limits?.maxReplayExecutions ?? 256,
    maxReplayTotalBytes: options.limits?.maxReplayTotalBytes ?? 64_000_000,
  };

  return limits;
}

/**
 * clean 的 revert / lint 失败路径会丢弃候选输出，因此顶层 adjudication 的
 * `outputHash` 必须按最终（原始输入）输出重算。裁决日志来自 restore 结果的
 * 非枚举 `decisionLog`；若日志缺失则保留原 adjudication，事件计数仍可审计，
 * 但 binding 与最终输出不一致（降级情况，不应出现在正常路径）。
 */
function rebindAdjudication(result: RestoreResult, binding: RebindBinding) {
  const adjudication: DecisionAudit | undefined = Reflect.get(
    result.audit,
    "adjudication"
  );
  const log = decisionLogOf(result);

  if (!adjudication || !log) {
    return adjudication;
  }

  return toAudit(log, {
    full: Object.hasOwn(adjudication, "decisions"),
    binding: {
      inputHash: binding.inputHash,
      outputHash: binding.outputHash,
      configHash: binding.configHash ?? result.audit.runtime?.configHash,
      environmentHash:
        binding.environmentHash ?? result.audit.runtime?.environmentHash,
    },
  });
}

const decisionLogOf: (result: RestoreResult) => DecisionLog | null = (
  result
) => {
  const log = Reflect.get(result, "decisionLog");

  return isDecisionLog(log) ? log : null;
};

function isDecisionLog(
  value: DecisionLog | null | undefined
): value is DecisionLog {
  return Boolean(
    value &&
    typeof value === "object" &&
    Array.isArray(value.entries) &&
    value.byAnchor instanceof Map &&
    value.counts &&
    typeof value.counts === "object" &&
    Number.isInteger(value.maxDecisions) &&
    value.maxDecisions >= 0
  );
}

/** 回退到原始输入，并保留已获得的审计证据。 */
function revertClean(
  original: string,
  clean: CleanEvidence,
  rejection: CleanRejection,
  prepare: PrepareEvidence | null = null,
  extra: RevertExtra = {},
  restoreResult: RestoreResult | null = null
) {
  const inputHash = sha256(original);
  const audit: RevertAudit = {
    ...extra,
    ...(prepare ? { prepare } : {}),
    status: "reverted",
    state: "degraded",
    complete: false,
    verified: false,
    rejection,
    inputHash,
    outputHash: inputHash,
    guarantees: [],
    mode: "clean",
    clean,
  };

  if (restoreResult) {
    const adjudication = rebindAdjudication(restoreResult, {
      inputHash,
      outputHash: inputHash,
    });

    if (adjudication) {
      audit.adjudication = adjudication;
    }
  }

  return {
    code: original,
    changed: false,
    audit,
  };
}

/**
 * 显式异步 clean：强制启用沙箱前导重放。
 *
 * @param {string} code
 * @param {object} [options]
 */
export async function cleanBundleAsync(
  code: string,
  options: CleanOptions = {}
) {
  return cleanBundle(code, { ...options, sandbox: true });
}

interface CleanRuntimeFailure {
  schemaVersion: 1;
  engine: string;
  complete: false;
  error: { code: string; message: string };
  limitations: string[];
}

interface CleanDynamicEvidence {
  runtimeTrace?:
    | Awaited<ReturnType<typeof collectRuntimeTrace>>
    | CleanRuntimeFailure;
  fuzz?: Awaited<ReturnType<typeof runFuzzing>> | CleanRuntimeFailure;
}

/**
 * 在原始 clean 输入上重跑请求的 trace / fuzz，避免把预处理中间源码的
 * sourceHash 误当成最终审计输入；fuzz 差分候选绑定最终输出。
 */
async function collectCleanDynamicEvidence(
  code: string,
  candidateCode: string | undefined,
  options: CleanOptions,
  limits: VerificationLimits | undefined
) {
  const evidence: CleanDynamicEvidence = {};

  if (options.runtimeTrace === true) {
    try {
      evidence.runtimeTrace = await collectRuntimeTrace(code, {
        seed: options.seed,
        limits,
        profile: options.profile,
      });
    } catch (error) {
      evidence.runtimeTrace = cleanRuntimeFailure(
        "cj-runtime-trace",
        "runtime-trace-failed",
        error
      );
    }
  }

  if (options.fuzz) {
    try {
      const requested = options.fuzz;
      const campaign: FuzzCampaignInput =
        typeof requested === "object" &&
        requested !== null &&
        Array.isArray(requested.cases)
          ? { cases: requested.cases }
          : investigate(code, {
              cpg: false,
              insight: { includeReport: false },
            }).fuzz;
      const maxCases =
        typeof requested === "object" && requested !== null
          ? requested.maxCases
          : undefined;

      evidence.fuzz = await runFuzzing(code, campaign, {
        maxCases,
        candidateCode,
        seed: options.seed,
        limits,
        profile: options.profile,
      });
    } catch (error) {
      evidence.fuzz = cleanRuntimeFailure(
        "cj-runtime-fuzz",
        "runtime-fuzz-failed",
        error
      );
    }
  }

  return evidence;
}

function freshFuzzConflict(evidence: CleanDynamicEvidence) {
  return fuzzRejection(evidence.fuzz);
}

function cleanRuntimeFailure(engine: string, code: string, cause: unknown) {
  return {
    schemaVersion: 1 as const,
    engine,
    complete: false as const,
    error: { code, message: errorMessage(cause) },
    limitations: [code],
  } satisfies CleanRuntimeFailure;
}

function errorMessage(cause: unknown) {
  if (
    cause &&
    typeof cause === "object" &&
    Reflect.get(cause, "message") != null
  ) {
    return String(Reflect.get(cause, "message"));
  }

  return String(cause);
}
