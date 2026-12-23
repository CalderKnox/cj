import type { InputOptions, PluginItem } from "@babel/core";
import type { ParserPlugin } from "@babel/parser";
import { fixpointStopReason, ROUND_BUDGETS } from "@cj/core/shared/budgets.js";
import {
  iterateToFixpoint,
  iterateToFixpointAsync,
} from "@cj/core/shared/fixpoint.js";
import { transformSync } from "@cj/core/utils/babel.js";
import { beginGlobalAnalysisRound } from "@cj/core/utils/globals.js";
import type {
  QuickJSSandbox,
  QuickJSSandboxLimits,
  QuickJSSandboxStats,
  SandboxOutcome,
} from "@cj/engine/quickjs-sandbox.js";

import { restoreSwitchDispatchers } from "./transformer/control-flow/index.js";
import {
  mergeDeclarationAndAssignment,
  normalizeSingleBindings,
} from "./transformer/declaration/index.js";
import { executeDecoderCalls } from "./transformer/expression/execute-decoder.js";
import {
  decodeStringLiterals,
  desugarRegExp,
  foldConstants,
  foldDecoderCalls,
  foldHybridConstants,
  foldLocalConstants,
  foldRightHandSides,
  normalizeLiterals,
  resolveJsonLiterals,
  resolveMemberAccess,
  resolveNumericBuiltins,
  resolveObjectGlobals,
  resolveSplitProjections,
  resolveArrayProjections,
} from "./transformer/expression/index.js";
import { inlineSimpleFunctions } from "./transformer/inline/index.js";
import { resolveLiteralTables } from "./transformer/reference/index.js";
import {
  convertExpressionsToIf,
  dropUnusedCatchBinding,
  parenthesizeConditions,
  protectDirectives,
  splitSequences,
} from "./transformer/statement/index.js";

interface BasePipelineOptions {
  readonly sourceType?: "script" | "module" | "unambiguous";
  readonly parserPlugins?: readonly string[];
  readonly compact?: boolean;
  readonly comments?: boolean;
  readonly maxPasses?: number;
  readonly maxRounds?: number;
  readonly decodeStrings?: boolean;
  readonly hybridFold?: boolean;
  readonly localConstants?: boolean;
  readonly dynamicEval?: boolean;
  readonly dynamicConstants?: boolean;
  readonly filename?: string;
  readonly sourceMaps?: boolean;
}

/** Public synchronous / asynchronous deobfuscation options. */
export interface DeobfuscateOptions extends BasePipelineOptions {
  readonly sandbox?: boolean;
  readonly sandboxOptions?: Partial<QuickJSSandboxLimits>;
  readonly onSandboxSources?: (
    candidates: readonly SandboxSourceCandidate[]
  ) => void;
}

/** Expression evidence accumulated across sandbox pipeline rounds. */
export interface ExpressionStats {
  rounds: number;
  candidates: number;
  replaced: number;
  failed: number;
  refused: number;
  dynamicConstants: ExpressionCounter;
}

interface ExpressionCounter {
  candidates: number;
  replaced: number;
  failed: number;
  refused: number;
}

/** Candidate source forwarded to the sandbox preparation phase. */
export interface SandboxSourceCandidate {
  readonly kind: "direct" | "replay";
  readonly source: string;
  readonly category: string;
}

interface DecoderExecutor {
  readonly limits?: Pick<
    QuickJSSandboxLimits,
    "maxSourceLength" | "maxReplaySourceLength"
  >;
  readonly evaluate: (source: string) => SandboxOutcome;
}

interface PipelineOptions extends BasePipelineOptions {
  readonly sandbox?: DecoderExecutor | null;
  readonly expressionStats?: ExpressionStats;
  readonly onSandboxSources?: (
    candidates: readonly SandboxSourceCandidate[]
  ) => void;
}

interface SandboxPipelineResult {
  readonly code: string;
  readonly sandbox: QuickJSSandboxStats | null;
  readonly rounds: number;
  readonly converged: boolean;
  readonly stopReason: ReturnType<typeof fixpointStopReason>;
  readonly expressionStats: ExpressionStats | null;
}

interface DecoderPluginOptions {
  readonly onSources?: (candidates: readonly SandboxSourceCandidate[]) => void;
  readonly dynamicEval?: boolean;
  readonly dynamicConstants?: boolean;
  readonly expressionStats?: ExpressionStats;
}

interface BabelPlugin {
  readonly name?: string;
  readonly visitor?: unknown;
}

// SAFETY: executeDecoderCalls currently lives on the checked JavaScript boundary; this local facade
// records the Babel plugin contract consumed here until that module is migrated in the same package.
const executeDecoderCallsTyped = executeDecoderCalls as (
  sandbox: DecoderExecutor,
  options: DecoderPluginOptions
) => BabelPlugin;

/**
 * 构造默认的去混淆 pass 列表。
 *
 * 顺序说明：
 * 1. 字面量规范化 / 常量折叠：先降低表达式复杂度，为后续查表准备常量键；
 * 2. 右值折叠：`x = <自包含右值>` → `x = 字面量`；
 * 3. 已知全局解码调用（atob / URI / fromCharCode）；
 * 4. 字面量对象 / 数组 / 字符串的成员访问解析、JSON stringify/parse 投影、纯数值内建调用折叠、Object.keys/values/entries 端点投影、字符串 split 端点投影与内联数组 flat/concat 端点投影；
 * 5. RegExp 字面量化；
 * 6. 受限函数内联 / 特化；
 * 7. 表达式语句转 if（逻辑短路 / 三元 → 分支语句）；
 * 8. （可选）启发式字符串解码；
 * 9. 字符串数组 / 对象常量池还原（Program.exit）；
 * 10. switch dispatcher / 数组成员状态机还原（Program.exit）；
 * 11. （可选）QuickJS 沙箱动态求值（Program.exit，排在 dispatcher 之后，
 *     这样展开状态机后才变成字面量的实参也能参与解码）：解码函数调用、
 *     原生源码读取、封闭纯表达式与动态常量表达式（自由标识符由混合分析
 *     证明为常量后打包进沙箱）；表达式类可用 `dynamicEval: false` 关闭，
 *     其中常量环境类别可用 `dynamicConstants: false` 单独关闭；
 * 12. 局部常量传播（Program.exit）；
 * 13. 混合分析常量折叠 / 解码（Program.exit，可在 `hybridFold: false` 关闭）；
 * 14. 声明与赋值合并（Program.exit）；
 * 15. 声明 / 赋值 / 初始化 / 逗号表达式单一化（Program.exit）；
 * 16. 条件位置赋值恢复显式括号（Program.exit，纯输出形态）；
 * 17. directive 保护（Program.exit，必须最后执行）。
 */
export function buildPlugins(options: PipelineOptions = {}) {
  const plugins: BabelPlugin[] = [
    normalizeLiterals(),
    foldConstants(),
    foldRightHandSides(),
    foldDecoderCalls(),
    resolveMemberAccess(),
    resolveJsonLiterals(),
    resolveNumericBuiltins(),
    resolveObjectGlobals(),
    resolveSplitProjections(),
    resolveArrayProjections(),
    desugarRegExp(),
    inlineSimpleFunctions(),
    convertExpressionsToIf(),
  ];

  if (options.decodeStrings) {
    plugins.push(decodeStringLiterals());
  }

  plugins.push(resolveLiteralTables());

  plugins.push(
    restoreSwitchDispatchers(),
    // dispatcher 展开会把部分解码调用的实参变成字面量；沙箱解码排在它
    // 之后才能命中这些调用。预扫描复用同一插件顺序，缓存键保持一致。
    ...(options.sandbox
      ? [
          executeDecoderCallsTyped(options.sandbox, {
            onSources: options.onSandboxSources,
            dynamicEval: options.dynamicEval,
            dynamicConstants: options.dynamicConstants,
            expressionStats: options.expressionStats,
          }),
        ]
      : []),
    // 必须排在 switch dispatcher 还原之后，避免先把 `switch (state)`
    // 折成字面量而破坏可识别形态。
    ...(options.localConstants === false ? [] : [foldLocalConstants()]),
    // 在局部传播之后运行：只处理局部传播因保守而放弃、但程序分析仍能
    // 证明的读取点与已知解码调用。只在显式启用的快速路径上运行；rebuild
    // 固定点不承担额外的 CFG / 符号执行成本。
    ...(options.hybridFold === true ? [foldHybridConstants()] : []),
    // normalize 先把多 declarator / 链式赋值拆成单一绑定，merge 再把紧邻
    // 赋值折回 declarator 初始化器。这个顺序让两者在同一轮内收敛：若先
    // merge 再 normalize，merge 产出的多 declarator 会被 normalize 立刻
    // 拆开，下一轮又要重新合并。
    normalizeSingleBindings(),
    mergeDeclarationAndAssignment({ maxPasses: options.maxPasses }),
    dropUnusedCatchBinding(),
    // 在生成前把 `return/if/throw/var` 里的两元素逗号表达式提升为语句：
    // 值被丢弃、求值顺序不变；单语句体 / 脚本完成值 / directive 位置保持原样。
    splitSequences(),
    // 在生成前恢复 `if ((e = f()))` 的显式分组；不改变语义，仅避免产物
    // 因丢失额外括号而触发 no-cond-assign。
    parenthesizeConditions(),
    protectDirectives()
  );

  return plugins;
}

/**
 * 构造单轮 Babel transform 的完整选项。
 *
 * `sandbox` 是同步 `evaluate()` 的执行器：真实 QuickJS 沙箱在异步阶段
 * 预计算，Babel pass 只读取结果。
 */
function transformOptions(
  options: BasePipelineOptions & {
    readonly expressionStats?: ExpressionStats;
    readonly onSandboxSources?: (
      candidates: readonly SandboxSourceCandidate[]
    ) => void;
  },
  sandbox: DecoderExecutor | null
) {
  beginGlobalAnalysisRound();

  const {
    sourceType = "unambiguous",
    parserPlugins = [],
    compact = false,
    comments = true,
    maxPasses = 10,
    decodeStrings = false,
    hybridFold = true,
    localConstants = true,
    dynamicEval = true,
    dynamicConstants = true,
    expressionStats,
    onSandboxSources,
    filename,
    sourceMaps = false,
  } = options;

  const transformInput: InputOptions = {
    filename,
    configFile: false,
    babelrc: false,
    sourceType,
    sourceMaps,
    parserOpts: {
      // SAFETY: parser plugin names are validated by Babel at the parser boundary.
      plugins: [...parserPlugins] as ParserPlugin[],
      allowReturnOutsideFunction: true,
    },
    generatorOpts: {
      comments,
      compact,
      retainLines: false,
    },
    // SAFETY: Babel accepts PluginObject values here at runtime; its InputOptions type only models
    // config targets rather than already-resolved visitor objects.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- Babel's InputOptions type excludes resolved plugin objects.
    plugins: buildPlugins({
      maxPasses,
      decodeStrings,
      hybridFold,
      localConstants,
      dynamicEval,
      dynamicConstants,
      expressionStats,
      sandbox,
      onSandboxSources,
    }) as unknown as PluginItem[],
  };

  return transformInput;
}

function transformOnce(
  code: string,
  options: BasePipelineOptions & {
    readonly expressionStats?: ExpressionStats;
    readonly onSandboxSources?: (
      candidates: readonly SandboxSourceCandidate[]
    ) => void;
  },
  sandbox: DecoderExecutor | null
) {
  const result = transformSync(code, transformOptions(options, sandbox));

  if (!result || typeof result.code !== "string") {
    throw new Error("Babel did not produce any output for this input");
  }

  return result.code;
}

/**
 * 重复执行整组 pass，直到输出稳定或达到 maxRounds。
 *
 * 每轮都重新 parse / generate，保证后一轮看到前一轮产生的完整 AST。
 * 终止条件由共享固定点驱动统一为“上一轮状态 === 本轮状态”；振荡会在
 * 重复状态再次出现时提前停止并返回上一轮结果。
 */
export function runPipeline(code: string, options: DeobfuscateOptions) {
  return runPipelineResult(code, options).code;
}

function runPipelineResult(code: string, options: DeobfuscateOptions) {
  const result = iterateToFixpoint(
    code,
    (current: string) => transformOnce(current, options, null),
    { maxRounds: options.maxRounds ?? ROUND_BUDGETS.default }
  );

  return {
    code: result.value,
    rounds: result.rounds,
    converged: result.converged,
    stopReason: fixpointStopReason(result),
  };
}

/**
 * 沙箱版流水线。
 *
 * `quickjs-wasi` 的 VM 创建是异步的，而 Babel pass 是同步的。因此每轮先
 * 用只读的预扫描收集候选源码，异步 `sandbox.prepare()` 后在同步 pass 中
 * 读取结果。pass 内新出现的候选（例如常量折叠之后才满足条件）会在下一轮
 * 被预扫描捕获，所以沙箱路径保留比默认更多的轮次。
 *
 * 固定点状态只比较生成后的代码字符串；沙箱统计 / 表达式计数是证据，
 * 不参与相等判定，否则每轮都会被误判为变化。
 */
async function runSandboxPipeline(code: string, options: DeobfuscateOptions) {
  const { createQuickJSSandbox } =
    await import("@cj/engine/quickjs-sandbox.js");
  const sandbox = await createQuickJSSandbox(options.sandboxOptions ?? {});
  // 显式传入的 maxRounds 必须被尊重；只有缺省时才使用沙箱路径默认的 8 轮。
  const maxRounds = options.maxRounds ?? ROUND_BUDGETS.sandbox;
  const expressionStats = createExpressionStats();
  const result = await iterateToFixpointAsync(
    code,
    async (current: string) => {
      const sources = collectSandboxSources(current, options, sandbox);

      if (sources.direct.length > 0) {
        await sandbox.prepare(sources.direct);
      }

      if (sources.replay.length > 0) {
        await sandbox.prepareReplays(sources.replay);
      }

      return transformOnce(current, { ...options, expressionStats }, sandbox);
    },
    { maxRounds }
  );

  const pipelineResult: SandboxPipelineResult = {
    code: result.value,
    sandbox: sandbox.stats?.() ?? null,
    rounds: result.rounds,
    converged: result.converged,
    stopReason: fixpointStopReason(result),
    expressionStats: { ...expressionStats },
  };

  return pipelineResult;
}

function createExpressionStats() {
  const stats: ExpressionStats = {
    rounds: 0,
    candidates: 0,
    replaced: 0,
    failed: 0,
    refused: 0,
    // 常量环境路径的独立证据桶：封闭表达式仍计入上面的顶层计数。
    dynamicConstants: {
      candidates: 0,
      replaced: 0,
      failed: 0,
      refused: 0,
    },
  };

  return stats;
}

/**
 * 只读预扫描：用与真实 transform **相同**的 pass 顺序和 `Program.exit`
 * 位置收集候选源码。
 *
 * 关键点：候选源码必须与实际 pass 生成的字符串逐字节一致，否则缓存
 * key 对不上。因此这里不是“只解析原始源码”，而是跑一遍完整流水线，
 * 把沙箱执行器换成不回填结果的 collector；`executeDecoderCalls` 在
 * 原位置收集候选并交给回调。预扫描的输出被丢弃。
 */
function collectSandboxSources(
  code: string,
  options: DeobfuscateOptions,
  sandbox: QuickJSSandbox
) {
  const sources: Record<"direct" | "replay", string[]> = {
    direct: [],
    replay: [],
  };
  const collector: DecoderExecutor = {
    limits: sandbox.limits,
    evaluate() {
      const failure: SandboxOutcome = {
        ok: false,
        error: { name: "SandboxError", message: "sandbox result not prepared" },
      };

      return failure;
    },
  };

  transformOnce(
    code,
    {
      ...options,
      onSandboxSources(candidates: readonly SandboxSourceCandidate[]) {
        for (const candidate of candidates) {
          sources[candidate.kind].push(candidate.source);
        }
      },
    },
    collector
  );

  return sources;
}

/**
 * 同步去混淆。
 *
 * 安全原因，沙箱执行只能通过 `deobfuscateAsync()` 使用（QuickJS 的 WASM
 * 初始化是异步的）。同步调用时传入 sandbox 会直接报错。
 *
 * @param {string} code
 * @param {object} [options]
 * @param {"script"|"module"|"unambiguous"} [options.sourceType="unambiguous"]
 * @param {string[]} [options.parserPlugins=[]] - 例如 ["jsx"] / ["typescript"]
 * @param {boolean} [options.compact=false]
 * @param {boolean} [options.comments=true]
 * @param {number} [options.maxPasses=10] - 声明合并 pass 的迭代上限
 * @param {number} [options.maxRounds=4] - 整组 pass 的迭代上限
 * @param {boolean} [options.decodeStrings=false] - 启用启发式 Base64/URL/HTML 解码
 * @param {boolean} [options.hybridFold=true] - 启用程序分析证明的常量折叠 / 解码
 * @param {string} [options.filename]
 * @returns {string}
 */
export function deobfuscate(code: string, options: DeobfuscateOptions = {}) {
  if (options.sandbox) {
    throw new Error(
      "Sandbox execution requires deobfuscateAsync(); the sync API cannot await QuickJS initialization"
    );
  }

  return runPipeline(code, options);
}

/**
 * 异步去混淆（支持 QuickJS 沙箱执行）。
 *
 * @param {string} code
 * @param {object} [options] - 与 `deobfuscate` 相同，额外支持：
 * @param {boolean} [options.sandbox=false] - 启用 QuickJS 沙箱执行解码调用
 * @param {boolean} [options.dynamicEval=true] - 沙箱路径中额外求值封闭纯表达式
 *   （字符串解码链、确定性内建调用）；`false` 只保留解码函数 / 原生源码读取
 * @param {boolean} [options.dynamicConstants=true] - 动态常量求值：封闭表达式里
 *   的自由标识符若被混合分析证明为可字面量化常量，则打包进沙箱一起求值；
 *   `false` 只保留不含自由标识符的封闭表达式。仅在 `sandbox` 路径生效
 * @param {object} [options.sandboxOptions] - 沙箱资源限制
 *   （timeoutMs / memoryLimitBytes / maxStackSizeBytes / maxStringLength）
 * @returns {Promise<string>}
 */
export async function deobfuscateAsync(
  code: string,
  options: DeobfuscateOptions = {}
) {
  if (!options.sandbox) {
    return runPipeline(code, options);
  }

  const result = await runSandboxPipeline(code, options);

  return result.code;
}

/**
 * 带执行证据的异步去混淆（供 clean 的审计使用）。
 *
 * 返回 `{ code, sandbox, rounds, converged, stopReason, expressionStats }`；
 * `sandbox` 是 `quickjs-sandbox.stats()` 的快照（源码数 / 执行次数 / 字节数 /
 * 双跑一致性 / 预算）；`expressionStats` 是沙箱表达式证据：顶层计数对应
 * 封闭表达式，`dynamicConstants` 子桶对应常量环境求值（候选 / 替换 / 失败 /
 * 拒绝）。未启用沙箱时两者均为 null。
 *
 * @param {string} code
 * @param {object} [options]
 */
export async function deobfuscateAsyncWithEvidence(
  code: string,
  options: DeobfuscateOptions = {}
) {
  if (!options.sandbox) {
    const result = runPipelineResult(code, options);

    return {
      code: result.code,
      sandbox: null,
      rounds: result.rounds,
      converged: result.converged,
      stopReason: result.stopReason,
      expressionStats: null,
    };
  }

  return runSandboxPipeline(code, options);
}
