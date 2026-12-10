import { verifyEquivalence } from "@cj/engine/equivalence.js";
import type { EquivalenceResult } from "@cj/engine/equivalence.js";
import { sha256 } from "@cj/engine/hash.js";
import type { QuickJSSandboxLimits } from "@cj/engine/quickjs-sandbox.js";

import { deobfuscateAsyncWithEvidence } from "./deobfuscate.js";
import type { SandboxSourceCandidate } from "./deobfuscate.js";
import { toAudit } from "./model/decision.js";
import type { DecisionAudit, DecisionLog } from "./model/decision.js";
import { lintCleanOutput, summarizeLint } from "./output-lint.js";
import { restoreProgram } from "./restore.js";
import type { RestoreOptions } from "./restore.js";
import type { VerificationLimits } from "./verified-reduction.js";

/** 底线：封闭运行时验证至少要重放两次才能声明稳定性。 */
const MIN_REPLAYS = 2;

type RestoreResult = Awaited<ReturnType<typeof restoreProgram>>;
type RestoreEquivalence = RestoreResult["audit"]["equivalence"];
type DeobfuscateEvidence = Awaited<
  ReturnType<typeof deobfuscateAsyncWithEvidence>
>;
type LintSummary = ReturnType<typeof summarizeLint>;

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

interface RevertExtra {
  restoreEquivalence?: RestoreEquivalence | null;
}

interface RevertAudit {
  status: "reverted";
  rejection: CleanRejection;
  inputHash: string;
  outputHash: string;
  guarantees: string[];
  mode: "clean";
  clean: CleanEvidence;
  prepare?: PrepareEvidence;
  adjudication?: DecisionAudit;
  restoreEquivalence?: RestoreEquivalence | null;
}

interface RebindBinding {
  inputHash: string;
  outputHash: string;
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

  // 显式 opt-in：先用受限 QuickJS 沙箱执行解码器与前导重放，再对结果做
  // 与原始输入的封闭运行时等价验证 + 重建 + lint。默认 clean 不执行任何
  // 解码器片段。
  if (options.sandbox === true) {
    return cleanSandboxBundle(code, options);
  }

  return cleanWithoutSandbox(code, options);
}

async function cleanWithoutSandbox(code: string, options: CleanOptions) {
  const { overrides, replays } = cleanSettings(options);

  // 非沙箱 clean 从不执行输入：decodeStrings / dynamicEval / sandboxOptions
  // 等语义变换选项必须被剥离（并已在 overrides 中记录），而不是传给
  // rebuildBundle 触发异常。
  const result = await restoreProgram(code, {
    ...restoreOptions(options),
    strict: true,
    verify: true,
    replays,
  });

  const clean: CleanEvidence = {
    profile: "strict",
    replays,
    verification: "required",
    strict: true,
    overrides,
  };

  if (result.audit.status !== "verified") {
    return {
      code: result.code,
      changed: result.changed,
      audit: { ...result.audit, mode: "clean", clean },
    };
  }

  const lint = lintCleanOutput(code, result.code);
  clean.lint = summarizeLint(lint);

  if (lint.status !== "pass") {
    const rejection =
      lint.status === "unavailable"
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

    return {
      code,
      changed: false,
      audit: {
        ...result.audit,
        status: "reverted",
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

  return { overrides, replays };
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
async function cleanSandboxBundle(code: string, options: CleanOptions) {
  const { overrides, replays } = cleanSettings(options);
  const clean: CleanEvidence = {
    profile: "strict",
    replays,
    verification: "required",
    strict: true,
    preprocessing: "sandbox",
    prepareEquivalence: "required",
    overrides,
  };

  let prepareResult: DeobfuscateEvidence;

  try {
    prepareResult = await deobfuscateAsyncWithEvidence(code, {
      sourceType: options.sourceType,
      parserPlugins: options.parserPlugins,
      filename: options.filename,
      maxRounds: options.maxRounds,
      dynamicConstants: options.dynamicConstants,
      sandbox: true,
      sandboxOptions: {
        ...options.sandboxOptions,
        // verified clean 强制普通解码器也双跑。
        doubleRunDirect: true,
      },
    });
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
      return revertClean(code, clean, {
        code: "runtime-error",
        check: "prepare-equivalence",
        stage: "prepare",
        message: errorMessage(error),
      });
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

  const result = await restoreProgram(preCode, {
    ...restoreOptions(options),
    strict: true,
    verify: true,
    replays,
    limits: verifyLimits,
  });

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
        {},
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
        {},
        result
      );
    }
  }

  const lint = lintCleanOutput(code, finalCode);
  clean.lint = summarizeLint(lint);

  if (lint.status !== "pass") {
    return revertClean(
      code,
      clean,
      lint.status === "unavailable"
        ? {
            code: "output-lint-unavailable",
            check: "lint",
            message: lint.error?.message ?? "oxlint is unavailable",
          }
        : {
            code: "output-lint",
            check: "lint",
            message: `output has ${lint.introduced.length} introduced lint diagnostic(s)`,
          },
      prepare,
      {},
      result
    );
  }

  return {
    code: finalCode,
    changed: finalCode !== code,
    audit: {
      ...result.audit,
      equivalence: finalEquivalence,
      restoreEquivalence: result.audit.equivalence,
      prepare,
      mode: "clean",
      clean,
    },
  };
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
      configHash: result.audit.runtime?.configHash,
      environmentHash: result.audit.runtime?.environmentHash,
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
