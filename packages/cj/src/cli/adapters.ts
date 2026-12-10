import type { CliModel } from "./model.js";

/**
 * CLI 归一化模型 -> 各库入口的扁平选项。
 *
 * 库入口的选项契约保持不变；CLI 的内部结构演进只影响这一层。
 */

/**
 * verified 模式（clean / restore）默认的虚拟定时器排空窗口：10 分钟。
 *
 * 库 API 保持引擎默认（`DEFAULT_LIMITS.maxTimerHorizonMs = 1000`）；CLI 作为
 * 交互式入口把窗口放大，避免真实 SDK 的 5 分钟心跳类定时器让等价性永远
 * 停在 `inconclusive`。虚拟时钟跳转不消耗墙钟，回调数仍受
 * `maxTimerCallbacks` / `maxTimerDrainRounds` 约束；预算耗尽仍按截断
 * fail-closed。显式 `--timer-horizon` 覆盖此默认值。
 */
const DEFAULT_TIMER_HORIZON_MS = 600_000;

function parsingOptions(options: CliModel) {
  return {
    sourceType: options.parser.sourceType,
    parserPlugins: options.parser.plugins,
  };
}

function engineOptions(options: CliModel) {
  return {
    maxPasses: options.engine.maxPasses,
    maxRounds: options.engine.maxRounds,
  };
}

function insightOptions(options: CliModel) {
  return {
    insight: options.analysis.insight,
    trace: options.analysis.trace,
  };
}

function sandboxOptions(options: CliModel) {
  if (options.sandbox.timeoutMs === undefined) {
    return {};
  }

  return { sandboxOptions: { timeoutMs: options.sandbox.timeoutMs } };
}

function reductionOptions(options: CliModel) {
  const { maxCandidates, maxRounds } = options.reduction;
  // 只放已经设置的预算：显式 `undefined` 会覆盖库侧的 48 / 8 默认值，
  // 让 `{ ...DEFAULT_REDUCTION, ...reduction }` 得到 undefined 并跳过候选循环。
  const reduction = {
    ...(maxCandidates === undefined ? {} : { maxCandidates }),
    ...(maxRounds === undefined ? {} : { maxRounds }),
  };

  return Object.keys(reduction).length === 0 ? {} : { reduction };
}

function verifiedLimits(options: CliModel) {
  return {
    maxTimerHorizonMs:
      options.engine.timerHorizonMs ?? DEFAULT_TIMER_HORIZON_MS,
  };
}

/**
 * `--decisions` 只改变审计证据的粒度：默认 `summary`，显式请求时输出
 * 每条裁决记录（`full`）。未传该选项时不注入 `adjudication`，保持各库
 * 入口自己的默认值。
 */
function adjudicationOptions(options: CliModel) {
  return options.evidence.decisions ? { adjudication: "full" as const } : {};
}

/**
 * 快速去混淆入口的扁平选项。
 *
 * @param {object} options 归一化 CLI 模型
 * @returns {object} `deobfuscateAsync()` 的选项
 */
export function toDeobfuscateOptions(options: CliModel) {
  return {
    ...parsingOptions(options),
    ...engineOptions(options),
    filename: options.input ?? undefined,
    compact: options.format.compact,
    decodeStrings: options.transform.decodeStrings,
    sandbox: options.sandbox.enabled,
    ...sandboxOptions(options),
  };
}

/**
 * 重建入口的扁平选项。
 *
 * @param {object} options 归一化 CLI 模型
 * @returns {object} `rebuildBundle()` 的选项
 */
export function toRebuildOptions(options: CliModel) {
  return {
    ...parsingOptions(options),
    ...engineOptions(options),
    ...insightOptions(options),
    filename: options.input ?? undefined,
    compact: options.format.compact,
    strict: options.verification.strict ?? true,
    ...adjudicationOptions(options),
  };
}

/**
 * 封闭运行时还原入口的扁平选项。
 *
 * @param {object} options 归一化 CLI 模型
 * @returns {object} `restoreProgram()` 的选项
 */
export function toRestoreOptions(options: CliModel) {
  return {
    ...toRebuildOptions(options),
    replays: options.verification.replays,
    limits: verifiedLimits(options),
    reduce: options.reduction.enabled,
    ...reductionOptions(options),
    runtimeTrace: options.evidence.runtimeTrace,
    fuzz: options.evidence.fuzz,
  };
}

/**
 * 一站式 clean 入口的扁平选项。
 *
 * @param {object} options 归一化 CLI 模型
 * @returns {object} `cleanBundle()` 的选项
 */
export function toCleanOptions(options: CliModel) {
  return {
    ...parsingOptions(options),
    ...engineOptions(options),
    ...insightOptions(options),
    filename: options.input ?? undefined,
    compact: options.format.compact,
    sandbox: options.sandbox.enabled,
    ...sandboxOptions(options),
    strict: options.verification.strict,
    replays: options.verification.replays,
    limits: verifiedLimits(options),
    reduce: options.reduction.enabled,
    ...reductionOptions(options),
    runtimeTrace: options.evidence.runtimeTrace,
    fuzz: options.evidence.fuzz,
    ...adjudicationOptions(options),
  };
}

/**
 * 只读分析入口的扁平选项。
 *
 * @param {object} options 归一化 CLI 模型
 * @returns {object} `analyzeProgram()` 的选项
 */
export function toAnalyzeProgramOptions(options: CliModel) {
  return {
    ...parsingOptions(options),
    analyses: options.analysis.layers,
    dynamic: options.analysis.dynamic,
    cpg: options.analysis.cpg,
  };
}

/**
 * 洞察引擎入口的扁平选项。
 *
 * @param {object} options 归一化 CLI 模型
 * @returns {object} `investigate()` 的选项
 */
export function toInvestigateOptions(options: CliModel) {
  return {
    ...parsingOptions(options),
    analyses: options.analysis.layers,
    dynamic: options.analysis.dynamic,
    trace: options.analysis.trace,
    insight: { includeReport: options.analysis.cpg },
  };
}
