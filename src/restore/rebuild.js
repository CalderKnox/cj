import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";
import * as t from "@babel/types";

import { sha256, hashJson } from "../engine/hash.js";
import { sourceHash } from "../insights/dynamic.js";
import {
  classifyExpression,
  classifyStatement,
} from "../insights/effect-model.js";
import { analyzeProgram, ANALYSIS_IDS } from "../insights/index.js";
import { createRestoreEvidence } from "../insights/restore-evidence.js";
import { fixpointStopReason, ROUND_BUDGETS } from "../shared/budgets.js";
import { iterateToFixpoint } from "../shared/fixpoint.js";
import { transformSync } from "../utils/babel.js";
import { buildPlugins } from "../utils/deobfuscate.js";
import {
  beginGlobalAnalysisRound,
  dynamicScopeReason,
} from "../utils/globals.js";
import { assertTestHookAllowed } from "../utils/test-hooks.js";
import { buildContract, checkContract } from "./model/contract.js";
import { createStats, snapshotStats } from "./model/stats.js";
import { runDeadBindings } from "./transformer/declaration/dead-bindings.js";
import { scalarPropagation } from "./transformer/expression/scalar-propagation.js";
import { runDeadBranches } from "./transformer/statement/dead-branches.js";
import { runPureStatements } from "./transformer/statement/pure-statements.js";

const traverse = traverseModule.default ?? traverseModule;

const TRANSFORM_IDS = [
  "pureStatements",
  "deadBranches",
  "deadBindings",
  "scalarPropagation",
];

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
 *   transforms?: Partial<Record<"pureStatements" | "deadBranches" | "deadBindings" | "scalarPropagation", boolean>>,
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
export function rebuildBundle(code, options = {}) {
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
  const first = runToFixpoint(code, settings, stats);

  const outputAst = tryParse(first.code, settings);

  const contract = checkContract(
    inputContract,
    outputAst,
    settings.forceContractFailure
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

  return {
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
      proofs: buildProofs(snapshot),
      contract: contract.checks,
      effects: inputEffects,
      limitations,
      guarantees: status === "verified" ? [...GUARANTEES] : [],
      ...(analysis ? { analysis } : {}),
      ...(insight ? { insight } : {}),
    },
  };
}

function normalizeOptions(options) {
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

  const transforms = {
    pureStatements: true,
    deadBranches: true,
    deadBindings: true,
  };

  if (options.transforms != null) {
    if (
      typeof options.transforms !== "object" ||
      Array.isArray(options.transforms)
    ) {
      throw new Error("transforms must be an object");
    }

    for (const [key, value] of Object.entries(options.transforms)) {
      if (!TRANSFORM_IDS.includes(key)) {
        throw new Error(
          `unknown transform: ${key} (expected ${TRANSFORM_IDS.join(", ")})`
        );
      }

      if (typeof value !== "boolean") {
        throw new Error(`transforms.${key} must be a boolean`);
      }

      transforms[key] = value;
    }
  }

  for (const key of ["maxPasses", "maxRounds"]) {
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
function normalizeAnalysisOption(value) {
  if (value == null || value === false) {
    return null;
  }

  if (value === true) {
    return {};
  }

  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("analysis must be a boolean or an options object");
  }

  const { analyses } = value;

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

  return { ...value };
}

/**
 * @param {unknown} value
 * @returns {object | null}
 */
function normalizeTraceOption(value) {
  if (value == null) {
    return null;
  }

  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("trace must be an object");
  }

  return { ...value };
}

/**
 * 校验并归一化 `insight` 选项。
 *
 * @param {unknown} value
 * @returns {object | null}
 */
function normalizeInsightOption(value) {
  if (value == null || value === false) {
    return null;
  }

  if (value === true) {
    return {};
  }

  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("insight must be a boolean or an options object");
  }

  return { ...value };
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
function runAnalysis(ast, options) {
  try {
    return analyzeProgram(ast, options).summary;
  } catch (error) {
    return {
      schemaVersion: 1,
      engine: "cj-analysis",
      complete: false,
      error: {
        code: error?.code ?? "analysis-error",
        message: error?.message ?? String(error),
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
function runInsightEvidence(ast, options) {
  try {
    return createRestoreEvidence(ast, options);
  } catch (error) {
    return {
      schemaVersion: 1,
      version: 1,
      engine: "cj-restore-evidence",
      complete: false,
      error: {
        code: error?.code ?? "insight-error",
        message: error?.message ?? String(error),
      },
      limitations: ["insight-failed"],
    };
  }
}

function parseSource(code, settings) {
  return parse(code, {
    sourceType: settings.sourceType,
    allowReturnOutsideFunction: true,
    plugins: settings.parserPlugins,
  });
}

function tryParse(code, settings) {
  try {
    return parseSource(code, settings);
  } catch {
    return null;
  }
}

function transformOptions(settings, stats) {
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
          exit(programPath) {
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

  return {
    filename: settings.filename,
    configFile: false,
    babelrc: false,
    sourceType: settings.sourceType,
    parserOpts: {
      plugins: settings.parserPlugins,
      allowReturnOutsideFunction: true,
    },
    generatorOpts: {
      comments: settings.comments,
      compact: settings.compact,
      retainLines: false,
    },
    plugins,
  };
}

function runToFixpoint(code, settings, stats) {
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

function pickRejection({ contract, converged, stopReason }) {
  if (!contract.ok) {
    return {
      code: "contract-violation",
      check: contract.failure.check,
      message: contract.failure.message,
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

function buildProofs(stats) {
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

function summarizeEffects(ast) {
  const program = ast.program.body.map((node, index) => ({
    index,
    type: node.type,
    category: classifyStatement(node),
  }));

  const counts = {};

  for (const unit of program) {
    counts[unit.category] = (counts[unit.category] ?? 0) + 1;
  }

  return { program, counts, atoms: countAtoms(ast) };
}

/** 静态效果清单：遍历所有表达式，统计“可能发生的效果”种类。 */
function countAtoms(ast) {
  const counts = {};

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

function bump(counts, category) {
  counts[category] = (counts[category] ?? 0) + 1;
}

function collectLimitations(ast) {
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
