import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";
import * as t from "@babel/types";

import { buildProgramCFG } from "./cfg.js";
import { createBindingTable, extractReferences } from "./references.js";
import { classifyStatement, EFFECT_CATEGORIES } from "./effect-model.js";
import { buildDataFlow } from "./dataflow.js";
import { runAbstractInterpretation } from "./abstract-interpretation.js";
import { executeSymbolically } from "./symbolic.js";
import { analyzeTaint, createTaintSpec, summarizeTaint } from "./taint.js";
import { buildCallGraph } from "./callgraph.js";
import { crossValidateBranches } from "./cross-validate.js";
import { ANALYSIS_LAYERS } from "./taxonomy.js";
import { createAnalysisSummary, sortFindings, toSerializable, uniqueSorted } from "./report.js";

const traverse = traverseModule.default ?? traverseModule;

/** 可由 `analyzeProgram({ analyses })` 选择的分析层。 */
export const ANALYSIS_IDS = Object.freeze(
  ANALYSIS_LAYERS.filter(
    (layer) =>
      layer.id !== "structure" &&
      layer.id !== "effects" &&
      layer.id !== "references" &&
      layer.id !== "orchestration",
  ).map((layer) => layer.id),
);

/** 默认预算：有界、确定性，超限时报告 truncated / complete=false。 */
export const DEFAULT_BUDGETS = Object.freeze({
  maxPaths: 64,
  maxSteps: 5000,
  maxLoopIterations: 3,
  maxCalls: 10000,
});

/**
 * 一次运行全部分析层（或指定的子集），返回稳定、可序列化的报告。
 *
 * 输入可以是源码字符串、Babel `File` / `Program` AST，或 Program NodePath。
 * 分析只读：不会修改 AST，也不会执行输入。单个分析层抛错不会中断其它层；
 * 错误进入 `errors` 并令 `complete=false`。
 *
 * @param {string | object} input
 * @param {{
 *   analyses?: string[] | Record<string, boolean>,
 *   budgets?: Partial<typeof DEFAULT_BUDGETS> & { maxIterations?: number },
 *   sourceType?: "script" | "module" | "unambiguous",
 *   parserPlugins?: string[],
 *   filename?: string,
 *   taint?: object,
 * }} [options]
 * @returns {{
 *   schemaVersion: number,
 *   engine: string,
 *   sourceType: string | null,
 *   taxonomy: object[],
 *   functions: object[],
 *   effects: { program: object[], counts: Record<string, number> },
 *   callgraph: object | null,
 *   dataflow: object | null,
 *   abstract: object | null,
 *   symbolic: object | null,
 *   taint: object | null,
 *   hybrid: object | null,
 *   findings: object[],
 *   limitations: string[],
 *   complete: boolean,
 *   errors: object[],
 *   budgets: object,
 *   summary: object,
 * }}
 */
export function analyzeProgram(input, options = {}) {
  const resolved = resolveProgram(input, options);
  const analyses = normalizeAnalyses(options.analyses);
  const budgets = normalizeBudgets(options.budgets);
  const errors = [];

  const programCFG = buildProgramCFG(resolved.programPath);
  const nodeOwners = new Map();
  for (const cfg of programCFG.functions) {
    for (const node of cfg.nodes) nodeOwners.set(node.id, cfg);
  }
  const table = createBindingTable();
  const referencesById = new Map();
  for (const cfg of programCFG.functions) {
    referencesById.set(cfg.id, extractReferences(cfg, table));
  }

  const needsCallGraph = analyses.includes("callgraph") || analyses.includes("taint");
  const callgraph = needsCallGraph
    ? runSafely("callgraph", errors, () =>
        buildCallGraph(programCFG, { maxCalls: budgets.maxCalls }),
      )
    : null;
  const taintCallGraph = callgraph
    ? {
        ...callgraph,
        functions: callgraph.functions.map((entry) => ({
          ...entry,
          cfg: programCFG.byId.get(entry.cfgId) ?? null,
        })),
        cfgs: programCFG.functions,
      }
    : null;

  const {
    dataflowFunctions,
    abstractFunctions,
    symbolicFunctions,
    abstractResults,
    symbolicResults,
    findings,
    limitations,
  } = runFunctionAnalyses(programCFG, analyses, { referencesById, nodeOwners, budgets, errors });
  const taintFunctions = [];

  if (analyses.includes("taint")) {
    // 污点分析按程序级运行一次：call graph 已覆盖所有函数，逐个函数重复调用
    // 会把同一 sink finding 复制 N 份。程序 CFG 作为主过程即可。
    const program = programCFG.program;
    const result = runSafely("taint", errors, () =>
      analyzeTaint(program, {
        references: referencesById.get(program.id),
        callGraph: taintCallGraph,
        ...options.taint,
      }),
    );
    if (result) {
      const layerFindings = result.findings.map((entry) =>
        enrichFinding(entry, "taint", program, nodeOwners),
      );
      findings.push(...layerFindings);
      limitations.push(...result.limitations);
      taintFunctions.push({
        cfgId: program.id,
        kind: program.kind,
        name: program.name,
        complete: result.complete,
        findings: layerFindings,
        limitations: result.limitations,
      });
    }
  }

  if (callgraph) limitations.push(...callgraph.limitations);

  const hybrid =
    analyses.includes("abstract") && analyses.includes("symbolic")
      ? crossValidateBranches(programCFG.functions, abstractResults, symbolicResults)
      : null;
  if (hybrid) {
    findings.push(...hybrid.disagreements);
    limitations.push(...hybrid.limitations);
  }

  const mergedFindings = sortFindings(findings);
  const mergedLimitations = uniqueSorted(limitations);
  const analysisComplete =
    errors.length === 0 &&
    requestedComplete(analyses, {
      dataflowFunctions,
      abstractFunctions,
      symbolicFunctions,
      taintFunctions,
      callgraph,
    }) &&
    (hybrid == null || hybrid.complete);

  const report = {
    schemaVersion: 1,
    engine: "cj-analysis",
    sourceType: resolved.sourceType,
    analyses: [...analyses],
    taxonomy: ANALYSIS_LAYERS.map((layer) => ({
      id: layer.id,
      module: layer.module,
      question: layer.question,
      dependsOn: [...layer.dependsOn],
    })),
    functions: programCFG.functions.map((cfg) => ({
      cfgId: cfg.id,
      kind: cfg.kind,
      name: cfg.name,
      entry: cfg.entry,
      exit: cfg.exit,
      nodes: cfg.nodes.length,
      edges: cfg.edges.length,
      reachable: cfg.reachable.size,
      unreachable: cfg.unreachable.length,
      loc: cfg.node?.loc?.start?.line ?? null,
    })),
    effects: summarizeEffects(resolved.programPath),
    callgraph: callgraph && analyses.includes("callgraph") ? compactCallGraph(callgraph) : null,
    dataflow: analyses.includes("dataflow")
      ? {
          functions: dataflowFunctions,
          findings: mergeLayerFindings(dataflowFunctions),
          complete: allComplete(dataflowFunctions),
          limitations: uniqueSorted(dataflowFunctions.flatMap((entry) => entry.limitations)),
        }
      : null,
    abstract: analyses.includes("abstract")
      ? {
          functions: abstractFunctions,
          findings: mergeLayerFindings(abstractFunctions),
          complete: allComplete(abstractFunctions),
          limitations: uniqueSorted(abstractFunctions.flatMap((entry) => entry.limitations)),
        }
      : null,
    symbolic: analyses.includes("symbolic")
      ? {
          functions: symbolicFunctions,
          truncated: symbolicFunctions.some((entry) => entry.truncated),
          complete: allComplete(symbolicFunctions),
          limitations: uniqueSorted(symbolicFunctions.flatMap((entry) => entry.limitations)),
        }
      : null,
    taint: analyses.includes("taint")
      ? {
          findings: mergeLayerFindings(taintFunctions),
          complete: allComplete(taintFunctions),
          limitations: uniqueSorted(taintFunctions.flatMap((entry) => entry.limitations)),
          spec: safeSpec(options.taint),
        }
      : null,
    hybrid: hybrid
      ? {
          functions: hybrid.functions,
          compared: hybrid.compared,
          corroborated: hybrid.corroborated,
          abstractOnly: hybrid.abstractOnly,
          symbolicOnly: hybrid.symbolicOnly,
          disagreements: hybrid.disagreements,
          complete: hybrid.complete,
          limitations: hybrid.limitations,
        }
      : null,
    findings: mergedFindings,
    limitations: mergedLimitations,
    complete: analysisComplete,
    errors,
    budgets,
  };

  report.summary = createAnalysisSummary(report);
  return report;
}

/**
 * 每函数分析层（dataflow / abstract / symbolic）的公共遍历。
 *
 * 抽出来是为了让 `analyzeProgram()` 只保留编排流程；原始结果（抽象值域、
 * 符号路径）同时返回给交叉验证，报告摘要仍由调用方生成。
 */
function runFunctionAnalyses(programCFG, analyses, context) {
  const { referencesById, nodeOwners, budgets, errors } = context;
  const dataflowFunctions = [];
  const abstractFunctions = [];
  const symbolicFunctions = [];
  const findings = [];
  const limitations = [];
  const abstractResults = new Map();
  const symbolicResults = new Map();

  for (const cfg of programCFG.functions) {
    const references = referencesById.get(cfg.id);

    if (analyses.includes("dataflow")) {
      const result = runSafely("dataflow", errors, () =>
        buildDataFlow(cfg, {
          references,
          maxIterations: budgets.maxIterations,
        }),
      );
      if (result) {
        const layerFindings = result.findings.map((entry) =>
          enrichFinding(entry, "dataflow", cfg, nodeOwners),
        );
        findings.push(...layerFindings);
        limitations.push(...result.limitations);
        dataflowFunctions.push({
          cfgId: cfg.id,
          kind: cfg.kind,
          name: cfg.name,
          definitions: result.definitions.length,
          converged: result.converged,
          complete: result.complete,
          findings: layerFindings,
          limitations: result.limitations,
        });
      }
    }

    if (analyses.includes("abstract")) {
      const result = runSafely("abstract", errors, () =>
        runAbstractInterpretation(cfg, {
          references,
          maxIterations: budgets.maxIterations,
        }),
      );
      if (result) {
        abstractResults.set(cfg.id, result);
        const layerFindings = result.findings.map((entry) =>
          enrichFinding(entry, "abstract", cfg, nodeOwners),
        );
        findings.push(...layerFindings);
        limitations.push(...result.limitations);
        abstractFunctions.push({
          cfgId: cfg.id,
          kind: cfg.kind,
          name: cfg.name,
          converged: result.converged,
          complete: result.complete,
          branchFeasibility: toSerializable(result.branchFeasibility ?? new Map()),
          findings: layerFindings,
          limitations: result.limitations,
        });
      }
    }

    if (analyses.includes("symbolic")) {
      const result = runSafely("symbolic", errors, () =>
        executeSymbolically(cfg, {
          references,
          budgets,
        }),
      );
      if (result) {
        symbolicResults.set(cfg.id, result);
        const layerFindings = symbolicFindings(result, cfg, nodeOwners);
        findings.push(...layerFindings);
        limitations.push(...result.limitations);
        symbolicFunctions.push({
          cfgId: cfg.id,
          kind: cfg.kind,
          name: cfg.name,
          paths: result.paths.length,
          infeasiblePaths: result.infeasiblePaths,
          prunedBranches: result.prunedBranches.length,
          truncated: result.truncated,
          complete: result.complete,
          findings: layerFindings,
          limitations: result.limitations,
        });
      }
    }
  }

  return {
    dataflowFunctions,
    abstractFunctions,
    symbolicFunctions,
    abstractResults,
    symbolicResults,
    findings,
    limitations,
  };
}

function resolveProgram(input, options) {
  if (typeof input === "string") {
    const ast = parse(input, {
      sourceType: options.sourceType ?? "unambiguous",
      plugins: options.parserPlugins ?? [],
      allowReturnOutsideFunction: true,
    });
    const programPath = findProgramPath(ast);
    return { ast, programPath, sourceType: ast.program?.sourceType ?? null };
  }

  if (input?.isProgram?.()) {
    return { ast: input.node, programPath: input, sourceType: input.node.sourceType };
  }

  if (input?.type === "File") {
    return {
      ast: input,
      programPath: findProgramPath(input),
      sourceType: input.program?.sourceType ?? null,
    };
  }

  if (input?.type === "Program") {
    const file = t.file(input);
    return { ast: file, programPath: findProgramPath(file), sourceType: input.sourceType };
  }

  throw new TypeError("analyzeProgram() expects source code or a Babel File / Program AST");
}

function findProgramPath(ast) {
  let found = null;
  traverse(ast, {
    Program(path) {
      found = path;
      path.stop();
    },
  });
  if (!found) throw new TypeError("analyzeProgram() could not find a Program node");
  return found;
}

function normalizeAnalyses(value) {
  const defaults = ANALYSIS_IDS;
  if (value == null) return [...defaults];

  if (Array.isArray(value)) {
    const requested = new Set(value);
    for (const id of requested) {
      if (!defaults.includes(id)) {
        throw new Error(`unknown analysis: ${id} (expected ${defaults.join(", ")})`);
      }
    }
    return defaults.filter((id) => requested.has(id));
  }

  if (typeof value === "object") {
    const requested = new Set();
    for (const [id, enabled] of Object.entries(value)) {
      if (!defaults.includes(id)) {
        throw new Error(`unknown analysis: ${id} (expected ${defaults.join(", ")})`);
      }
      if (enabled) requested.add(id);
    }
    return defaults.filter((id) => requested.has(id));
  }

  throw new Error("analyses must be an array or an object of booleans");
}

function normalizeBudgets(value = {}) {
  const budgets = { ...DEFAULT_BUDGETS, maxIterations: undefined };
  for (const key of Object.keys(DEFAULT_BUDGETS)) {
    if (value[key] === undefined) continue;
    const number = value[key];
    if (!Number.isInteger(number) || number <= 0) {
      throw new Error(`budgets.${key} must be a positive integer`);
    }
    budgets[key] = number;
  }
  if (value.maxIterations !== undefined) {
    if (!Number.isInteger(value.maxIterations) || value.maxIterations <= 0) {
      throw new Error("budgets.maxIterations must be a positive integer");
    }
    budgets.maxIterations = value.maxIterations;
  }
  return budgets;
}

function runSafely(analysis, errors, fn) {
  try {
    return fn();
  } catch (error) {
    errors.push({
      analysis,
      code: error?.code ?? "analysis-error",
      message: error?.message ?? String(error),
    });
    return null;
  }
}

function enrichFinding(finding, layer, cfg, nodeOwners) {
  const owner = nodeOwners?.get(finding.sink?.nodeId ?? finding.nodeId) ?? cfg;
  return {
    ...toSerializable(finding),
    layer,
    cfgId: owner.id,
    functionName: owner.name ?? null,
    nodeId: Number.isInteger(finding.nodeId) ? finding.nodeId : null,
  };
}

function symbolicFindings(result, cfg, nodeOwners) {
  return result.prunedBranches.map((entry) =>
    enrichFinding(
      {
        code: "pruned-branch",
        nodeId: entry.nodeId,
        severity: "info",
        reason: entry.reason,
        taken: entry.taken,
        message: "符号执行证明该分支不可行或由常量条件唯一确定（仅作证据）",
      },
      "symbolic",
      cfg,
      nodeOwners,
    ),
  );
}

function compactCallGraph(callgraph) {
  return {
    stats: { ...callgraph.stats },
    complete: callgraph.complete,
    limitations: [...callgraph.limitations],
    functions: callgraph.functions.map((entry) => ({
      id: entry.id,
      cfgId: entry.cfgId,
      name: entry.name,
      kind: entry.kind,
    })),
    calls: callgraph.calls.map((entry) => ({
      id: entry.id,
      caller: entry.caller,
      nodeId: entry.nodeId,
      name: entry.name,
      accessPath: entry.accessPath,
      resolved: [...entry.resolved],
      resolution: entry.resolution,
      reason: entry.reason ?? null,
    })),
    edges: callgraph.edges.map((entry) => ({ ...entry })),
    unresolvedCalls: callgraph.unresolvedCalls.map((entry) => ({
      id: entry.id,
      caller: entry.caller,
      nodeId: entry.nodeId,
      name: entry.name,
      resolution: entry.resolution,
      reason: entry.reason ?? null,
    })),
    summaries: toSerializable(callgraph.summaries),
  };
}

function mergeLayerFindings(entries) {
  return entries.flatMap((entry) => entry.findings);
}

function allComplete(entries) {
  return entries.every((entry) => entry.complete !== false);
}

function requestedComplete(analyses, results) {
  if (analyses.includes("dataflow") && !allComplete(results.dataflowFunctions)) return false;
  if (analyses.includes("abstract") && !allComplete(results.abstractFunctions)) return false;
  if (analyses.includes("symbolic") && !allComplete(results.symbolicFunctions)) return false;
  if (analyses.includes("taint") && !allComplete(results.taintFunctions)) return false;
  if ((analyses.includes("callgraph") || analyses.includes("taint")) && results.callgraph) {
    if (results.callgraph.complete === false) return false;
  }
  return true;
}

function safeSpec(options) {
  try {
    return toSerializable(createTaintSpec(options ?? {}));
  } catch {
    return null;
  }
}

function summarizeEffects(programPath) {
  const counts = Object.fromEntries(EFFECT_CATEGORIES.map((category) => [category, 0]));
  const program = [];

  for (const [index, statement] of programPath.node.body.entries()) {
    const category = classifyStatement(statement);
    counts[category] = (counts[category] ?? 0) + 1;
    program.push({ index, type: statement.type, category });
  }

  return { program, counts };
}

export { buildProgramCFG, buildCallGraph, buildDataFlow, createTaintSpec, summarizeTaint };

export { ANALYSIS_LAYERS, validateAnalysisLayers } from "./taxonomy.js";
export { createAnalysisSummary, sortFindings, toSerializable } from "./report.js";
