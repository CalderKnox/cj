import type { InputOptions, PluginItem } from "@babel/core";
/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-chained-type-assertions, anti-slop/no-unsafe-type-assertion -- Babel ASTs and serialized audit evidence intentionally cross the public boundary */
import { parse } from "@babel/parser";
import type { ParserPlugin } from "@babel/parser";
import traverseModule from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import type { File } from "@babel/types";
import { analyzeProgram, ANALYSIS_IDS } from "@cj/analysis";
import type { RunAnalysisOptions } from "@cj/analysis/analysis-types.js";
import { sourceHash } from "@cj/analysis/dynamic.js";
import {
  classifyExpression,
  classifyStatement,
} from "@cj/analysis/effect-model.js";
import { createRestoreEvidence } from "@cj/analysis/restore-evidence.js";
import type { RestoreEvidenceOptions } from "@cj/analysis/restore-evidence.js";
import { fixpointStopReason, ROUND_BUDGETS } from "@cj/core/shared/budgets.js";
import { iterateToFixpoint } from "@cj/core/shared/fixpoint.js";
import { transformSync } from "@cj/core/utils/babel.js";
import {
  beginGlobalAnalysisRound,
  dynamicScopeReason,
} from "@cj/core/utils/globals.js";
import { assertTestHookAllowed } from "@cj/core/utils/test-hooks.js";
import { sha256, hashJson } from "@cj/engine/hash.js";
import type { JsonSerializable } from "@cj/engine/hash.js";

import { buildPlugins } from "./deobfuscate.js";
import { buildContract, checkContract } from "./model/contract.js";
import { toAudit } from "./model/decision.js";
import { createStats, snapshotStats } from "./model/stats.js";
import type { TransformStats } from "./model/stats.js";
import { asyncAwaitPass } from "./transformer/async/await.js";
import { browserifyUnpackPass } from "./transformer/bundler/browserify.js";
import { webpackPass } from "./transformer/bundler/webpack.js";
import { classReconstructionPass } from "./transformer/class/class.js";
import { indirectJumpPass } from "./transformer/control-flow/indirect-jump-pass.js";
import { runDeadBindings } from "./transformer/declaration/dead-bindings.js";
import { scalarPropagation } from "./transformer/expression/scalar-propagation.js";
import { indirectCallPass } from "./transformer/inline/indirect-call-pass.js";
import { runDeadBranches } from "./transformer/statement/dead-branches.js";
import { runPureStatements } from "./transformer/statement/pure-statements.js";
import { es6SyntaxPass, shorthandPrePass } from "./transformer/syntax/es6.js";
import { typeScriptHelpersPass } from "./transformer/typescript/helpers.js";

const traverse = traverseModule;

const TRANSFORM_IDS = [
  "pureStatements",
  "deadBranches",
  "deadBindings",
  "scalarPropagation",
  "indirectCall",
  "indirectJump",
  "webpack",
  "browserify",
  "es6Syntax",
  "asyncAwait",
  "classReconstruction",
  "typescriptHelpers",
] as const;

type TransformId = (typeof TRANSFORM_IDS)[number];

type TransformFlags = Record<TransformId, boolean>;

interface RebuildOptions {
  readonly sourceType?: "script" | "module" | "unambiguous";
  readonly parserPlugins?: readonly string[];
  readonly filename?: string;
  readonly compact?: boolean;
  readonly comments?: boolean;
  readonly maxPasses?: number;
  readonly maxRounds?: number;
  readonly strict?: boolean;
  readonly adjudication?: "off" | "summary" | "full";
  readonly transforms?: Partial<Record<TransformId, boolean>>;
  readonly analysis?: boolean | RunAnalysisOptions;
  readonly insight?: boolean | RestoreEvidenceOptions;
  readonly trace?: RestoreEvidenceOptions["trace"] | null;
  readonly __forceContractFailure?: string;
  readonly decodeStrings?: boolean;
  readonly reduce?: boolean;
  readonly reduction?: unknown;
  readonly sandbox?: boolean;
  readonly sandboxOptions?: unknown;
  readonly dynamicEval?: boolean;
  readonly dynamicConstants?: boolean;
  readonly runtimeTrace?: boolean;
  readonly fuzz?: boolean;
}

interface RebuildSettings {
  readonly sourceType: "script" | "module" | "unambiguous";
  readonly parserPlugins: readonly string[];
  readonly filename: string | undefined;
  readonly compact: boolean;
  readonly comments: boolean;
  readonly maxPasses: number;
  readonly maxRounds: number;
  readonly strict: boolean;
  readonly adjudication: "off" | "summary" | "full";
  readonly transforms: TransformFlags;
  readonly analysis: RunAnalysisOptions | null;
  readonly insight: RestoreEvidenceOptions | null;
  readonly trace: RestoreEvidenceOptions["trace"] | null;
  readonly forceContractFailure: string | null;
  readonly sourceHash?: string;
}

interface InternalBindingPlan {
  readonly names?: readonly string[];
  readonly internal?: readonly string[];
  readonly added?: readonly string[];
  readonly removed?: readonly string[];
}

interface ContractSnapshot {
  readonly directives: JsonSerializable;
  readonly moduleLinkage: JsonSerializable;
  readonly programBindings: readonly string[];
  readonly internalBindingFacts?: {
    readonly permissions?: JsonSerializable;
  };
}

interface ContractCheck {
  readonly ok: boolean;
  readonly checks: Record<string, "pass" | "fail">;
  readonly failure: {
    readonly check: string;
    readonly code: string;
    readonly reason?: string;
    readonly message: string;
  } | null;
}

/** 重建被拒绝时的原因（code / check / message）。 */
export interface Rejection {
  readonly code: string;
  readonly check: string;
  readonly message: string;
  readonly detail?: { readonly stopReason: string };
}

// SAFETY: model/contract.js remains on the checked JavaScript boundary; this facade records the
// frozen JSON-shaped contract consumed by rebuild until that module is migrated.
const buildContractTyped = buildContract as (
  ast: File,
  options?: {
    readonly internalBindings?: readonly string[] | InternalBindingPlan;
  }
) => ContractSnapshot;

/**
 * bundler unpacking 新增的顶层内部绑定前缀。
 *
 * `webpack.js` / `browserify.js` 只产生 `let` / `const`，且通过 P3-A 的
 * `internalBindings` 计划自证；这里按稳定前缀从最终输出中收集新增名字，
 * 避免把其他 pass 的非预期顶层绑定加入豁免。
 */
const INTERNAL_BINDING_PREFIXES = Object.freeze([
  "__webpack_unpacked_exports_",
  "__browserify_",
]);

/** 出现任一名字即认为是 bundler 产物，跳过语法预变换。 */
const BUNDLER_MARKERS = new Set([
  "__webpack_require__",
  "__webpack_modules__",
  "__webpack_module_cache__",
  "__webpack_require__c",
]);

const ADJUDICATION_MODES = new Set(["off", "summary", "full"]);

const GUARANTEES = [
  "effect-trace-preservation",
  "evaluation-order-preservation",
  "evaluation-count-preservation",
  "binding-identity-preservation",
  "module-linkage-preservation",
  "deterministic-output",
  "idempotent-output",
];

/**
 * 无副作用的 bundle 彻底重建。
 *
 * 与 `deobfuscate()` 的差别：
 * - 整组 pass 迭代到**固定点**，并在振荡 / 未收敛时 fail-closed；
 * - 额外执行结构化重建：删除纯语句、折叠常量死分支、删除不可达局部绑定；
 * - 每条删除都带守卫与证明记录，并用静态契约 + 幂等性复核输出；
 * - 从不执行输入代码，也不接受有意改变语义的选项（`decodeStrings` /
 *   `sandbox`）——后两者请使用 `deobfuscate()`。
 *
 * 返回值在 `strict`（默认 true）下只有两种：
 * - `status: "verified"`：输出满足全部静态契约；
 * - `status: "reverted"`：任一契约失败，`code` 原样返回输入。
 *
 * @param {string} code
 * @param {{
 *   sourceType?: "script" | "module" | "unambiguous",
 *   parserPlugins?: string[],
 *   filename?: string,
 *   compact?: boolean,
 *   comments?: boolean,
 *   maxPasses?: number,
 *   maxRounds?: number,
 *   strict?: boolean,
 *   adjudication?: "off" | "summary" | "full",
 *   transforms?: Partial<Record<"pureStatements" | "deadBranches" | "deadBindings" | "scalarPropagation" | "indirectCall" | "indirectJump" | "webpack" | "browserify" | "es6Syntax" | "asyncAwait" | "classReconstruction" | "typescriptHelpers", boolean>>,
 *   analysis?: boolean | { analyses?: string[], budgets?: object, taint?: object },
 *   __forceContractFailure?: string,
 * }} [options]
 *
 * `__forceContractFailure` 是**测试专用钩子**（clean-spec §5 S5）：它把指定契约
 * 检查强制为失败，只允许在测试进程中传入；生产调用会在解析/重建之前直接抛错。
 *
 * @returns {{
 *   code: string,
 *   changed: boolean,
 *   audit: object,
 * }}
 */
export function rebuildBundle(code: string, options: RebuildOptions = {}) {
  const settings = normalizeOptions(options);

  if (typeof code !== "string") {
    throw new TypeError("rebuildBundle() expects source code as a string");
  }

  const inputAst = parseSource(code, settings);
  const inputContract = buildContract(inputAst);
  const inputEffects = summarizeEffects(inputAst);
  const limitations = collectLimitations(inputAst);

  const analysis = settings.analysis
    ? runAnalysis(inputAst, settings.analysis)
    : null;
  const insight = settings.insight
    ? runInsightEvidence(inputAst, {
        ...settings.insight,
        trace: settings.trace,
        sourceHash: sourceHash(code),
      })
    : null;

  const stats = createStats();
  // 预变换：部分语法恢复目标会在 `buildPlugins()` 的常量折叠 / 别名合并
  // 之前被消费（例如 `"a" + "b"`、`{ x: x }`）。在进入固定点前用同一 stats
  // 运行能力 pass，既保留生产流水线证据，又不会把“单独运行 pass”当成
  // 生产接入证明。bundler 输入跳过预变换，避免破坏静态 wrapper 形态。
  const preparedCode = runPreTransforms(code, settings, stats, inputAst);
  const first = runToFixpoint(preparedCode, settings, stats);

  const outputAst = tryParse(first.code, settings);

  // bundler unpacking 会在顶层新增内部 `let` / `const` 绑定（webpack 的
  // exports 槽位、browserify 的模块表 / cache / require）。把这些**声明过的**
  // 新增名字交给 P3-A 契约；其余顶层绑定仍要求集合完全相等，声明种类与
  // 静态观测面由契约继续校验。
  const internalBindings = collectBundlerInternalBindings(
    inputContract,
    outputAst
  );

  const contract = checkContract(
    inputContract,
    outputAst,
    settings.forceContractFailure,
    internalBindings ? { internalBindings } : {}
  );

  // 收敛的定义是上一轮输出 === 本轮输出；对确定性 pass 组，把该输出再
  // 跑一轮必然得到同一字符串。因此幂等性是固定点收敛的推论，不需要再
  // 花一整轮 25-pass 重新执行。`verify.idempotent` 与性质测试仍独立覆盖
  // 该不变量。
  const idempotent = first.converged;

  const rejection = pickRejection({
    contract,
    converged: first.converged,
    stopReason: first.stopReason,
  });

  const verified = rejection === null;

  const finalCode = verified || settings.strict === false ? first.code : code;

  const status = verified
    ? "verified"
    : settings.strict === false
      ? "unverified"
      : "reverted";

  const snapshot = snapshotStats(stats);

  const result = {
    code: finalCode,
    changed: finalCode !== code,
    audit: {
      schemaVersion: 1,
      engine: "cj-rebuild",
      status,
      rejection,
      inputHash: sha256(code),
      outputHash: sha256(finalCode),
      inputContractHash: hashJson(inputContract),
      sourceType: settings.sourceType,
      resolvedSourceType: inputAst.program.sourceType,
      rounds: first.rounds,
      stopReason: first.stopReason,
      converged: first.converged,
      idempotent,
      transforms: {
        pureStatementRemoval: snapshot.pureStatementRemoval,
        deadBranchFold: snapshot.deadBranchFold,
        deadBindingRemoval: snapshot.deadBindingRemoval,
        ...(settings.transforms.scalarPropagation
          ? {
              scalarCandidates: snapshot.scalarCandidates ?? 0,
              scalarReplacement: snapshot.scalarReplacement ?? 0,
              scalarAstVersion: snapshot.scalarAstVersion ?? 0,
              scalarSnapshot: snapshot.scalarSnapshot ?? null,
              scalarFactStats: snapshot.scalarFactStats ?? null,
            }
          : {}),
      },
      refusals: snapshot.refusals,
      // 裁决日志跨固定点轮次累积：同一逻辑节点若在后续轮次仍被访问，
      // 其 Babel span 会随中间源码变化而移动，A0 的 anchorId 因此可能
      // 产生多条记录。这里有意不做额外去重——稳定去重需要一个跨轮次
      // 不变的逻辑身份，而 NodePath 会随遍历 / 改写改变，强行引入反而
      // 破坏确定性。日志是既有 status / rejection 的镜像，不是门禁。
      ...(settings.adjudication === "off"
        ? {}
        : {
            adjudication: toAudit(stats.decisions, {
              full: settings.adjudication === "full",
              binding: {
                inputHash: sha256(code),
                sourceType: settings.sourceType,
                resolvedSourceType: inputAst.program.sourceType,
                stopReason: first.stopReason,
                converged: first.converged,
              },
            }),
          }),
      proofs: buildProofs(stats),
      contract: contract.checks,
      effects: inputEffects,
      limitations,
      guarantees: status === "verified" ? [...GUARANTEES] : [],
      ...(analysis ? { analysis } : {}),
      ...(insight ? { insight } : {}),
    },
  };

  // 非枚举，避免改变既有结果对象 / JSON 形状；restore 编排可直接读取
  // `rebuild.decisionLog` 来合并同一份内存日志。
  Object.defineProperty(result, "decisionLog", {
    value: stats.decisions,
    enumerable: false,
  });

  return result;
}

/**
 * 收集 bundler unpacking 产生的新增顶层内部绑定。
 *
 * 只返回带稳定前缀、且在输入契约中不存在的名字；其余顶层绑定差异仍由
 * `checkContract` 按声明种类 / 静态观测面拒绝。没有新增时返回 `null`，
 * 走默认契约路径，保持既有 `inputContractHash` 与行为不变。
 *
 * @param {ReturnType<typeof buildContract>} inputContract
 * @param {import("@babel/types").File | null} outputAst
 * @returns {{ added: string[] } | null}
 */
function collectBundlerInternalBindings(
  inputContract: ContractSnapshot,
  outputAst: File | null
) {
  if (!outputAst) {
    return null;
  }

  const inputNames = new Set(inputContract.programBindings ?? []);
  const outputNames = buildContractTyped(outputAst).programBindings;
  const added = outputNames.filter(
    (name) =>
      !inputNames.has(name) &&
      INTERNAL_BINDING_PREFIXES.some((prefix) => name.startsWith(prefix))
  );

  return added.length > 0 ? { added } : null;
}

function normalizeOptions(options: RebuildOptions) {
  if (options.__forceContractFailure !== undefined) {
    assertTestHookAllowed("__forceContractFailure");
  }

  if (options.decodeStrings) {
    throw new Error(
      "rebuildBundle() is side-effect-free: decodeStrings intentionally rewrites string semantics; use deobfuscate() for that capability"
    );
  }

  if (options.reduce === true || options.reduction != null) {
    throw new Error(
      "rebuildBundle() never executes input: verified reduction requires the closed runtime; use restoreProgram() or cleanBundle()"
    );
  }

  if (options.sandbox || options.sandboxOptions) {
    throw new Error(
      "rebuildBundle() never executes the bundle; sandbox execution is not supported (it would violate tool purity)"
    );
  }

  if (options.dynamicEval) {
    throw new Error(
      "rebuildBundle() never executes input: dynamic evaluation requires the closed runtime; use restoreProgram() or cleanBundle()"
    );
  }

  if (options.dynamicConstants) {
    throw new Error(
      "rebuildBundle() never executes input: dynamic constant evaluation requires the closed runtime; use restoreProgram() or cleanBundle()"
    );
  }

  if (options.runtimeTrace || options.fuzz) {
    throw new Error(
      "rebuildBundle() never executes input: runtime trace / fuzzing require the closed runtime; use restoreProgram() or cleanBundle()"
    );
  }

  const transforms: TransformFlags = {
    pureStatements: true,
    deadBranches: true,
    deadBindings: true,
    scalarPropagation: false,
    indirectCall: true,
    indirectJump: true,
    webpack: true,
    browserify: true,
    es6Syntax: true,
    asyncAwait: true,
    classReconstruction: true,
    typescriptHelpers: true,
  };

  if (
    options.adjudication !== undefined &&
    !ADJUDICATION_MODES.has(options.adjudication)
  ) {
    throw new Error(
      `adjudication must be one of off, summary, full (received ${String(
        options.adjudication
      )})`
    );
  }

  if (options.transforms != null) {
    if (
      typeof options.transforms !== "object" ||
      Array.isArray(options.transforms)
    ) {
      throw new Error("transforms must be an object");
    }

    for (const [key, value] of Object.entries(options.transforms)) {
      const transformId = TRANSFORM_IDS.find((id) => id === key);

      if (!transformId) {
        throw new Error(
          `unknown transform: ${key} (expected ${TRANSFORM_IDS.join(", ")})`
        );
      }

      if (typeof value !== "boolean") {
        throw new Error(`transforms.${key} must be a boolean`);
      }

      transforms[transformId] = value;
    }
  }

  for (const key of ["maxPasses", "maxRounds"] as const) {
    if (
      options[key] != null &&
      (!Number.isInteger(options[key]) || options[key] <= 0)
    ) {
      throw new Error(`${key} must be a positive integer`);
    }
  }

  return {
    sourceType: options.sourceType ?? "unambiguous",
    parserPlugins: options.parserPlugins ?? [],
    filename: options.filename,
    compact: options.compact ?? false,
    comments: options.comments ?? true,
    maxPasses: options.maxPasses ?? 10,
    maxRounds: options.maxRounds ?? ROUND_BUDGETS.rebuild,
    strict: options.strict ?? true,
    adjudication: options.adjudication ?? "summary",
    transforms,
    analysis: normalizeAnalysisOption(options.analysis),
    insight: normalizeInsightOption(options.insight),
    trace: normalizeTraceOption(options.trace),
    forceContractFailure: options.__forceContractFailure ?? null,
  };
}

/**
 * 校验并归一化 `analysis` 选项。
 *
 * 布尔值 / 对象之外一律拒绝；分析层 id 在进入编排层之前就校验，
 * 避免拼写错误被静默忽略。
 *
 * @param {unknown} value
 * @returns {object | null}
 */
function normalizeAnalysisOption(value: unknown) {
  if (value == null || value === false) {
    return null;
  }

  if (value === true) {
    return {};
  }

  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("analysis must be a boolean or an options object");
  }

  // SAFETY: the object guard above establishes an arbitrary analysis option dictionary.
  const candidate = value as RunAnalysisOptions;
  const { analyses } = candidate;

  if (analyses != null) {
    const ids = Array.isArray(analyses)
      ? analyses
      : Object.entries(analyses)
          .filter(([, enabled]) => enabled)
          .map(([id]) => id);

    for (const id of ids) {
      if (!ANALYSIS_IDS.includes(id)) {
        throw new Error(
          `unknown analysis: ${id} (expected ${ANALYSIS_IDS.join(", ")})`
        );
      }
    }
  }

  return { ...candidate };
}

/**
 * @param {unknown} value
 * @returns {object | null}
 */
function normalizeTraceOption(value: unknown) {
  if (value == null) {
    return null;
  }

  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("trace must be an object");
  }

  // SAFETY: trace normalization only accepts object-shaped runtime trace evidence.
  return { ...(value as NonNullable<RestoreEvidenceOptions["trace"]>) };
}

/**
 * 校验并归一化 `insight` 选项。
 *
 * @param {unknown} value
 * @returns {object | null}
 */
function normalizeInsightOption(value: unknown) {
  if (value == null || value === false) {
    return null;
  }

  if (value === true) {
    return {};
  }

  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("insight must be a boolean or an options object");
  }

  // SAFETY: the object guard above establishes an arbitrary insight option dictionary.
  return { ...(value as RestoreEvidenceOptions) };
}

function errorDetails(error: unknown) {
  const code =
    error && typeof error === "object"
      ? String(Reflect.get(error, "code") ?? "analysis-error")
      : "analysis-error";
  const message =
    error && typeof error === "object"
      ? String(Reflect.get(error, "message") ?? error)
      : String(error);

  return { code, message };
}

/**
 * 在输入 AST 上运行分析引擎，只把压缩摘要写入审计。
 *
 * 分析是**辅助证据**：即使分析内部失败，也不改变重建结论；失败信息进入
 * `audit.analysis.error`，并令摘要 `complete=false`。
 *
 * @param {import("@babel/types").File} ast
 * @param {object} options
 * @returns {object}
 */
function runAnalysis(ast: File, options: RunAnalysisOptions) {
  try {
    return analyzeProgram(ast, options).summary;
  } catch (error) {
    const failure = errorDetails(error);
    return {
      schemaVersion: 1,
      engine: "cj-analysis",
      complete: false,
      error: {
        code: failure.code,
        message: failure.message,
      },
      limitations: ["analysis-failed"],
    };
  }
}

/**
 * 在输入 AST 上生成洞察证据。与 `analysis` 一样，证据是辅助信息：失败只会
 * 让 `audit.insight.complete=false`，不会改变重建结论。
 *
 * @param {import("@babel/types").File} ast
 * @param {object} options
 * @returns {object}
 */
function runInsightEvidence(ast: File, options: RestoreEvidenceOptions) {
  try {
    return createRestoreEvidence(ast, options);
  } catch (error) {
    const failure = errorDetails(error);
    return {
      schemaVersion: 1,
      version: 1,
      engine: "cj-restore-evidence",
      complete: false,
      error: {
        code: failure.code,
        message: failure.message,
      },
      limitations: ["insight-failed"],
    };
  }
}

function parseSource(code: string, settings: RebuildSettings) {
  return parse(code, {
    sourceType: settings.sourceType,
    allowReturnOutsideFunction: true,
    // SAFETY: parser plugin names are validated by Babel at the parser boundary.
    plugins: [...settings.parserPlugins] as ParserPlugin[],
  });
}

function tryParse(code: string, settings: RebuildSettings) {
  try {
    return parseSource(code, settings);
  } catch {
    return null;
  }
}

function transformOptions(settings: RebuildSettings, stats: TransformStats) {
  beginGlobalAnalysisRound();

  const plugins = [...buildPlugins({ maxPasses: settings.maxPasses })];

  // protectDirectives 必须最后执行。rebuild 的结构删除 pass 会移除语句、
  // 可能把相邻字符串提升到 directive prologue 位置，因此它们必须排在
  // 保护 pass 之前；这里把保护 pass 摘出再放回，并机器校验 buildPlugins
  // 仍然以它结尾。
  const protect = plugins.pop();

  if (protect?.name !== "protect-parenthesized-prologue-strings") {
    throw new Error(
      "buildPlugins() must end with protectDirectives() so rebuild can append structural passes"
    );
  }

  const structural = settings.transforms;

  // Phase 3：bundler unpacking → 间接调用/跳转 → async/await → ES6+ →
  // class → TS helpers → scalarPropagation → 结构删除。
  //
  // 顺序约束（docs/reconstruction-closed-scope.md §6、P3-J / P3-K）：
  // - bundler 先展开静态模块图，后续 pass 才有直线代码可处理；
  // - 间接调用/跳转沿用 Phase 2 的位置（scalar / 结构删除之前）；
  // - async 必须在 ES6+ 之前：ES6 会把 IIFE 函数表达式改成箭头，而 async
  //   只扫描函数声明 / 函数表达式，否则 IIFE 候选会被跳过；
  // - class 在 async / ES6 之后；TS helper 正式位置最后：只有调用点先被
  //   async / class / ES6 还原后，带调用点的 helper 才会变成零引用并被删除；
  //   仍被引用的 helper 由 TS pass fail-closed 拒绝，而不是内联猜测；
  // - 全部是 Program.exit visitor，未修改 `buildPlugins()`，快速路径不受影响；
  // - 未命中候选时不写输出，固定点仍按代码字符串相等收敛。
  if (structural.webpack) {
    plugins.push(webpackPass({ stats, sourceHash: settings.sourceHash }));
  }

  if (structural.browserify) {
    plugins.push(browserifyUnpackPass(stats));
  }

  if (structural.indirectCall) {
    plugins.push(indirectCallPass({ stats, sourceHash: settings.sourceHash }));
  }

  if (structural.indirectJump) {
    plugins.push(indirectJumpPass({ stats, sourceHash: settings.sourceHash }));
  }

  // TS helper pre-pass：ES6+ pass 会把 helper 内部的 `var` / 函数表达式
  // 现代化，改变 helper 的结构指纹，导致后续 TS helper 无法再精确匹配。
  // 先做一次“零引用 helper 清理”，把未被调用的 helper 在 ES6 改写前移除；
  // 仍被引用的 helper 会被拒绝（不删除），随后仍由末尾的正式 pass 处理。
  // 这样既保留“TS helper 位于 async/class/ES6 之后”的正式顺序，又避免
  // 无调用 helper 被无关语法恢复污染。
  if (structural.typescriptHelpers) {
    const prePass = typeScriptHelpersPass({
      stats,
      sourceHash: settings.sourceHash,
    });

    plugins.push({ ...prePass, name: "remove-typescript-helpers-prepass" });
  }

  if (structural.asyncAwait) {
    plugins.push(asyncAwaitPass({ stats }));
  }

  if (structural.es6Syntax) {
    plugins.push(es6SyntaxPass({ stats }));
  }

  if (structural.classReconstruction) {
    plugins.push(classReconstructionPass({ stats }));
  }

  if (structural.typescriptHelpers) {
    plugins.push(
      typeScriptHelpersPass({ stats, sourceHash: settings.sourceHash })
    );
  }

  // 试验性标量传播：在 dispatcher 还原与局部直线传播之后、结构删除之前
  // 运行，因此能利用 CFG 汇合证明 `switch` 等局部传播放弃的位置，同时
  // 不改变解混淆快速路径的成本。
  if (structural.scalarPropagation) {
    plugins.push(
      scalarPropagation({
        stats,
        sourceHash: settings.sourceHash,
      })
    );
  }

  if (
    structural.pureStatements ||
    structural.deadBranches ||
    structural.deadBindings
  ) {
    // 三类结构删除共用一个 Program.exit：动态作用域只扫描一次，三个
    // visitor 顺序执行，保持 pure → branches → bindings 的既有顺序。
    plugins.push({
      name: "rebuild-structural-deletions",
      visitor: {
        Program: {
          exit(programPath: NodePath<t.Program>) {
            const dynamic = dynamicScopeReason(programPath);

            if (structural.pureStatements) {
              runPureStatements(programPath, stats, dynamic);
            }

            if (structural.deadBranches) {
              runDeadBranches(programPath, stats, dynamic);
            }

            if (structural.deadBindings) {
              runDeadBindings(programPath, stats, dynamic);
            }
          },
        },
      },
    });
  }

  plugins.push(protect);

  const transformInput: InputOptions = {
    filename: settings.filename,
    configFile: false,
    babelrc: false,
    sourceType: settings.sourceType,
    parserOpts: {
      // SAFETY: parser plugin names are validated by Babel at the parser boundary.
      plugins: [...settings.parserPlugins] as ParserPlugin[],
      allowReturnOutsideFunction: true,
    },
    generatorOpts: {
      comments: settings.comments,
      compact: settings.compact,
      retainLines: false,
    },
    // SAFETY: Babel accepts resolved visitor objects at runtime; InputOptions only models config targets.
    plugins: plugins as unknown as PluginItem[],
  };

  return transformInput;
}

/**
 * 在固定点之前运行属性简写预变换。
 *
 * 只处理会被 `buildPlugins()` 前置常量传播消费的 `{ x: x }`。使用 P3-F 的
 * `shorthandPrePass`（仅简写类别），不会提前触发 var→let、IIFE→箭头等恢复；
 * 因此混合 async + shorthand 输入仍能把 async IIFE 留给主流水线识别。
 * 模板串候选由 `es6SyntaxPass` 的 Program.enter 保护。bundler wrapper 输入
 * 一律跳过。
 *
 * @param {string} code
 * @param {object} settings
 * @param {ReturnType<typeof createStats>} stats
 * @param {import("@babel/types").File} [inputAst]
 * @returns {string}
 */
function runPreTransforms(
  code: string,
  settings: RebuildSettings,
  stats: TransformStats,
  inputAst: File | null
) {
  if (!settings.transforms.es6Syntax) {
    return code;
  }

  if (
    inputAst &&
    (hasBundlerEnvelope(inputAst) || !needsShorthandEarlyPass(inputAst))
  ) {
    return code;
  }

  const plugins: { name?: string; visitor?: unknown }[] = [];

  // TS helper 必须先于 ES6 预变换：ES6 会改写 helper 内部的 var / 属性简写，
  // 改变 emitter 结构指纹。零引用 helper 在这里先删除；仍被引用的 helper
  // 会被拒绝，随后由主流水线的正式 pass 处理。
  if (settings.transforms.typescriptHelpers) {
    const prePass = typeScriptHelpersPass({
      stats,
      sourceHash: settings.sourceHash,
    });

    plugins.push({ ...prePass, name: "remove-typescript-helpers-prepass" });
  }

  plugins.push(shorthandPrePass({ stats }));

  const output = transformSync(code, {
    filename: settings.filename,
    configFile: false,
    babelrc: false,
    sourceType: settings.sourceType,
    parserOpts: {
      // SAFETY: parser plugin names are validated by Babel at the parser boundary.
      plugins: [...settings.parserPlugins] as ParserPlugin[],
      allowReturnOutsideFunction: true,
    },
    generatorOpts: {
      comments: settings.comments,
      compact: settings.compact,
      retainLines: false,
    },
    // SAFETY: Babel accepts resolved visitor objects at runtime; InputOptions only models config targets.
    plugins: plugins as unknown as PluginItem[],
  });

  return typeof output?.code === "string" ? output.code : code;
}

/**
 * 输入是否含会被 `buildPlugins()` 提前折叠消费的属性简写候选。
 *
 * 模板串候选由 P3-F 在 `es6SyntaxPass` 的 Program.enter 内保护，不再需要
 * 这里的预变换；本函数只处理 `{ x: x }`。
 *
 * @param {import("@babel/types").File} ast
 * @returns {boolean}
 */
function needsShorthandEarlyPass(ast: File) {
  let found = false;

  t.traverseFast(ast, (node) => {
    if (found) {
      return;
    }

    if (
      t.isObjectProperty(node) &&
      !node.computed &&
      !node.shorthand &&
      t.isIdentifier(node.key) &&
      t.isIdentifier(node.value) &&
      node.key.name === node.value.name
    ) {
      found = true;
    }
  });

  return found;
}

/**
 * 输入是否是 bundler wrapper。webpack 用稳定 marker 识别；browserify 用
 * 「顶层 IIFE + 两个参数 + 对象字面量模块表 + 字面量 entry」形态识别。
 *
 * @param {import("@babel/types").File} ast
 * @returns {boolean}
 */
function hasBundlerEnvelope(ast: File) {
  let found = false;

  t.traverseFast(ast, (node) => {
    if (!found && t.isIdentifier(node) && BUNDLER_MARKERS.has(node.name)) {
      found = true;
    }
  });

  if (found) {
    return true;
  }

  return ast.program.body.some(isBrowserifyEnvelope);
}

function isBrowserifyEnvelope(node: t.Node) {
  if (!t.isExpressionStatement(node)) {
    return false;
  }

  const call = node.expression;

  if (
    !t.isCallExpression(call) ||
    !t.isFunctionExpression(call.callee) ||
    call.callee.params.length !== 2 ||
    call.arguments.length !== 2 ||
    !t.isObjectExpression(call.arguments[0])
  ) {
    return false;
  }

  return (
    t.isStringLiteral(call.arguments[1]) ||
    t.isNumericLiteral(call.arguments[1])
  );
}

function runToFixpoint(
  code: string,
  settings: RebuildSettings,
  stats: TransformStats
) {
  const sourceFingerprint = sourceHash(code);
  const result = iterateToFixpoint(
    code,
    (current) => {
      const output = transformSync(
        current,
        transformOptions({ ...settings, sourceHash: sourceFingerprint }, stats)
      );

      if (!output || typeof output.code !== "string") {
        throw new Error("Babel did not produce any output for this input");
      }

      return output.code;
    },
    { maxRounds: settings.maxRounds }
  );

  return {
    code: result.value,
    converged: result.converged,
    rounds: result.rounds,
    stopReason: fixpointStopReason(result),
    ...(result.cycle ? { cycle: true } : {}),
  };
}

function pickRejection({
  contract,
  converged,
  stopReason,
}: {
  readonly contract: ContractCheck;
  readonly converged: boolean;
  readonly stopReason: string;
}) {
  if (!contract.ok) {
    const failure = contract.failure;

    return failure
      ? {
          code: "contract-violation",
          check: failure.check,
          message: failure.message,
        }
      : {
          code: "contract-violation",
          check: "contract",
          message: "contract check failed without a recorded reason",
        };
  }

  if (!converged) {
    return {
      code: "not-converged",
      check: "convergence",
      message: "整组 pass 在 maxRounds 内未达到固定点",
      detail: { stopReason },
    };
  }

  return null;
}

function buildProofs(stats: TransformStats) {
  return [
    {
      id: "pure-statement-removal",
      guard: "no-observable-effect",
      effect: "none",
      laws: ["L1a-effect-order", "L1b-effect-count"],
      status: "pass",
      count: stats.pureStatementRemoval,
    },
    {
      id: "dead-branch-fold",
      guard: "constant-test-no-hoisting",
      effect: "control",
      laws: ["L2a-branch-true", "L2b-branch-false"],
      status: "pass",
      count: stats.deadBranchFold,
    },
    {
      id: "dead-binding-removal",
      guard: "unreferenced-binding-pure-init",
      effect: "bind",
      laws: ["L3-read-closure"],
      status: "pass",
      count: stats.deadBindingRemoval,
    },
  ];
}

function summarizeEffects(ast: File) {
  const program = ast.program.body.map((node, index) => ({
    index,
    type: node.type,
    category: classifyStatement(node),
  }));

  const counts: Record<string, number> = {};

  for (const unit of program) {
    counts[unit.category] = (counts[unit.category] ?? 0) + 1;
  }

  return { program, counts, atoms: countAtoms(ast) };
}

/** 静态效果清单：遍历所有表达式，统计“可能发生的效果”种类。 */
function countAtoms(ast: File) {
  const counts: Record<string, number> = {};

  traverse(ast, {
    enter(path) {
      if (path.isExpression()) {
        bump(counts, classifyExpression(path.node));

        return;
      }

      if (
        path.isVariableDeclaration() ||
        path.isFunctionDeclaration() ||
        path.isClassDeclaration()
      ) {
        bump(counts, "bind");

        return;
      }

      if (
        path.isImportDeclaration() ||
        path.isExportNamedDeclaration() ||
        path.isExportDefaultDeclaration() ||
        path.isExportAllDeclaration()
      ) {
        bump(counts, "module");

        return;
      }

      if (
        path.isIfStatement() ||
        path.isWhileStatement() ||
        path.isDoWhileStatement() ||
        path.isForStatement() ||
        path.isForInStatement() ||
        path.isForOfStatement() ||
        path.isSwitchStatement() ||
        path.isTryStatement() ||
        path.isThrowStatement() ||
        path.isReturnStatement() ||
        path.isBreakStatement() ||
        path.isContinueStatement()
      ) {
        bump(counts, "control");

        return;
      }

      if (path.isWithStatement() || path.isDebuggerStatement()) {
        bump(counts, "meta");
      }
    },
  });

  return counts;
}

function bump(counts: Record<string, number>, category: string) {
  counts[category] = (counts[category] ?? 0) + 1;
}

function collectLimitations(ast: File) {
  // 任何重建都会改变源码文本；这是不可消除的限制，必须显式记录。
  const limitations = new Set(["source-text-not-preserved"]);

  traverse(ast, {
    CallExpression(path) {
      const { callee } = path.node;

      if (t.isIdentifier(callee, { name: "eval" })) {
        limitations.add("dynamic-scope");
      }

      if (
        t.isMemberExpression(callee) &&
        !callee.computed &&
        t.isIdentifier(callee.property, { name: "toString" })
      ) {
        limitations.add("source-text-introspection");
      }

      if (
        t.isMemberExpression(callee) &&
        !callee.computed &&
        t.isIdentifier(callee.property, { name: "captureStackTrace" })
      ) {
        limitations.add("stack-trace-introspection");
      }
    },
    WithStatement() {
      limitations.add("dynamic-scope");
    },
    MemberExpression(path) {
      if (
        !path.node.computed &&
        t.isIdentifier(path.node.property, { name: "stack" })
      ) {
        limitations.add("stack-trace-introspection");
      }
    },
  });

  return [...limitations].sort();
}
