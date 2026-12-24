import { parse } from "@babel/parser";
import type { ParserPlugin } from "@babel/parser";
import type { NodePath } from "@babel/traverse";
import traverseModule from "@babel/traverse";
import * as t from "@babel/types";

import { runAbstractInterpretation } from "./abstract-interpretation.js";
import type {
  AbstractFunctionSummary,
  AnalysisBudgetOverrides,
  AnalysisError,
  AnalysisFinding,
  AnalysisInput,
  AnalysisInternals,
  AnalysisLimitation,
  AssembleReportContext,
  CallGraph,
  CpgReportContext,
  DataflowFunctionSummary,
  DynamicLayerContext,
  DynamicLayerResult,
  EmptyCpgReport,
  EmptyDynamicReport,
  FunctionAnalysesContext,
  FunctionAnalysesResult,
  NormalizedAnalysisSelection,
  ProgramCFG,
  ProgramCFGResult,
  RequestedCompleteResults,
  ResolvedAnalysisBudgets,
  ResolvedProgram,
  RunAnalysisOptions,
  SymbolicFunctionSummary,
  SymbolicResult,
  TaintCallGraph,
  TaintFunctionSummary,
  TaintResult,
  ConcolicResult,
} from "./analysis-types.js";
import { buildCallGraph } from "./callgraph.js";
import { buildProgramCFG } from "./cfg.js";
import { buildCPG, CPG_VERSION } from "./cpg.js";
import { crossValidateBranches } from "./cross-validate.js";
import { buildDataFlow } from "./dataflow.js";
import {
  crossValidateDynamic,
  normalizeDynamicObservations,
  sourceHash,
} from "./dynamic.js";
import { classifyStatement, EFFECT_CATEGORIES } from "./effect-model.js";
import { buildProgramIR } from "./ir.js";
import { mergeProvenance, provenanceOf, runProvenance } from "./provenance.js";
import {
  createAnalysisSummary,
  sortFindings,
  toSerializable,
  uniqueSorted,
} from "./report.js";
import { runConcolicAnalyses } from "./symbolic-concolic-orchestration.js";
import { executeSymbolically } from "./symbolic.js";
import { analyzeTaint, createTaintSpec, summarizeTaint } from "./taint.js";
import { ANALYSIS_LAYERS } from "./taxonomy.js";

const traverse = traverseModule;

const BUDGET_KEYS = [
  "maxPaths",
  "maxSteps",
  "maxLoopIterations",
  "maxCalls",
  "maxDynamicEvents",
  "maxIterations",
] as const;

const CONTRADICTION_CODES: ReadonlySet<string> = new Set([
  "layer-disagreement",
  "dynamic-contradiction",
  "concolic-disagreement",
  "symbolic-inconsistent",
  "cpg-structure",
  "constraint-contradiction",
]);

const parserPluginConfigs: (
  values: readonly string[] | undefined
) => ParserPlugin[] = (values) => {
  // SAFETY: Babel is the validation boundary for plugin names; the public CLI
  // contract intentionally accepts plain strings before parser validation.
  return [...(values ?? [])] as ParserPlugin[];
};

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function stringPropertyOf(value: unknown, key: string) {
  if (
    (typeof value !== "object" || value === null) &&
    typeof value !== "function"
  ) {
    return null;
  }

  const candidate = Reflect.get(value, key);
  return typeof candidate === "string" ? candidate : null;
}

/** 可由 `analyzeProgram({ analyses })` 选择的分析层。 */
export const ANALYSIS_IDS = Object.freeze(
  ANALYSIS_LAYERS.filter(
    (layer) =>
      layer.id !== "structure" &&
      layer.id !== "effects" &&
      layer.id !== "references" &&
      layer.id !== "orchestration"
  ).map((layer) => layer.id)
);

/** 默认预算：有界、确定性，超限时报告 truncated / complete=false。 */
export const DEFAULT_BUDGETS = Object.freeze({
  maxPaths: 64,
  maxSteps: 5000,
  maxLoopIterations: 3,
  maxCalls: 10_000,
  maxDynamicEvents: 20_000,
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
 *   dynamic?: object,
 * }} [options]
 * @returns {{ report: object, internals: object }} `report` 是稳定可序列化
 *   报告；`internals` 保留本次运行的 CFG / IR / 分层原始结果，仅供同进程
 *   的洞察引擎复用，不进入报告、不参与 JSON 比较。
 */
type RunAnalysis = (
  input: AnalysisInput,
  options?: RunAnalysisOptions
) => {
  readonly report: ReturnType<typeof assembleReport>;
  readonly internals: AnalysisInternals;
};

/** Execute the selected read-only analysis layers. */
export const runAnalysis: RunAnalysis = (input, options = {}) => {
  const resolved = resolveProgram(input, options);
  const selection = normalizeAnalyses(options.analyses);
  const dynamicProvided = options.dynamic != null;
  let analyses = selection.ids;

  if (dynamicProvided && !analyses.includes("dynamic")) {
    analyses = ANALYSIS_IDS.filter(
      (id) => id === "dynamic" || analyses.includes(id)
    );
  }

  const cpgRequested = options.cpg != null && options.cpg !== false;
  const cpgOptions =
    cpgRequested && typeof options.cpg === "object" ? options.cpg : {};

  // CPG 需要引用、数据流与调用图作为输入；显式请求 `cpg` 时补齐这些层，
  // 并在 `report.analyses` 中如实反映真正运行过的层。
  if (cpgRequested) {
    const required = new Set([...analyses, "dataflow", "callgraph"]);

    analyses = ANALYSIS_IDS.filter((id) => required.has(id));
  }

  const dynamicRequested = selection.dynamicRequested || dynamicProvided;
  const budgets = normalizeBudgets(options.budgets);
  const errors: AnalysisError[] = [];

  const programCFG = buildProgramCFG(resolved.programPath);
  const nodeOwners = new Map<number, ProgramCFG>();

  for (const cfg of programCFG.functions) {
    for (const node of cfg.nodes) {
      nodeOwners.set(node.id, cfg);
    }
  }

  const needsCallGraph =
    analyses.includes("callgraph") || analyses.includes("taint");
  const programIR = buildProgramIR(programCFG, {
    maxOps: needsCallGraph ? budgets.maxCalls : 0,
  });
  const { referencesById } = programIR;

  const callgraph = needsCallGraph
    ? runSafely("callgraph", errors, () =>
        buildCallGraph(programCFG, { ir: programIR })
      )
    : null;

  const taintCallGraph: TaintCallGraph | null = callgraph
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
    dataflowResults,
    abstractFunctions,
    symbolicFunctions,
    abstractResults,
    symbolicResults,
    findings,
    limitations,
  } = runFunctionAnalyses(programCFG, analyses, {
    referencesById,
    nodeOwners,
    budgets,
    errors,
    sourceHash: resolved.sourceHash,
  });

  const taintFunctions: TaintFunctionSummary[] = [];
  let rawTaintFindings: TaintResult["findings"] = [];

  if (analyses.includes("taint")) {
    // 污点分析按程序级运行一次：call graph 已覆盖所有函数，逐个函数重复调用
    // 会把同一 sink finding 复制 N 份。程序 CFG 作为主过程即可。
    const { program } = programCFG;

    const result = runSafely("taint", errors, () =>
      analyzeTaint(program, {
        references: referencesById.get(program.id),
        callGraph: taintCallGraph ?? undefined,
        ...options.taint,
      })
    );

    if (result) {
      rawTaintFindings = result.findings;

      const layerFindings = result.findings.map((entry) =>
        enrichFinding(entry, "taint", program, nodeOwners)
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

  if (callgraph) {
    limitations.push(...callgraph.limitations);
  }

  // CPG 是可选的只读投影：只在显式请求时构建，默认报告不新增任何键。
  // 复用本次运行已经算好的 IR / 调用图 / 数据流结果，不重复构建。
  const cpg = buildCpgReport({
    cpgRequested,
    cpgOptions,
    programCFG,
    programIR,
    callgraph,
    dataflowResults,
    errors,
    sourceHash: resolved.sourceHash,
  });
  const cpgReport = cpg.report;
  limitations.push(...cpg.limitations);

  const hybrid =
    analyses.includes("abstract") && analyses.includes("symbolic")
      ? crossValidateBranches(
          programCFG.functions,
          abstractResults,
          symbolicResults
        )
      : null;

  if (hybrid) {
    findings.push(...hybrid.disagreements);
    limitations.push(...hybrid.limitations);
  }

  // 动态证据层：只消费调用方注入的运行时观察，自身不执行输入。没有观察时
  // 不默认运行（保持既有报告与检测基线不变）；显式请求或提供观察时才出现。
  const dynamic = analyzeDynamicLayer({
    dynamicProvided,
    dynamicRequested,
    programCFG,
    abstractResults,
    symbolicResults,
    rawTaintFindings,
    dynamic: options.dynamic,
    sourceHash: resolved.sourceHash,
    budgets,
    errors,
  });
  const dynamicReport = dynamic.report;
  findings.push(...dynamic.findings);
  limitations.push(...dynamic.limitations);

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
      dynamic: dynamicReport,
    }) &&
    (hybrid == null || hybrid.complete) &&
    (!dynamicRequested || dynamicReport?.complete === true) &&
    (!cpgRequested || cpgReport?.complete === true);

  const report = assembleReport({
    resolved,
    sourceHash: resolved.sourceHash,
    analyses,
    programCFG,
    callgraph,
    dataflowFunctions,
    abstractFunctions,
    symbolicFunctions,
    taintFunctions,
    taintOptions: options.taint,
    hybrid,
    dynamicRequested,
    dynamicReport,
    cpgRequested,
    cpgReport,
    mergedFindings,
    mergedLimitations,
    analysisComplete,
    errors,
    budgets,
  });

  return {
    report,
    internals: {
      resolved,
      programCFG,
      programIR,
      callgraph,
      taintCallGraph,
      dataflowResults,
      abstractResults,
      symbolicResults,
      taintFindings: rawTaintFindings,
      cpg: cpgReport,
      analyses: [...analyses],
      budgets,
      hybrid,
      dynamic: dynamicReport,
      dynamicObservations: dynamic.observations,
    },
  };
};

/**
 * 稳定报告入口：运行全部分析层（或指定子集）并只返回报告。
 *
 * @param {string | object} input - 源码、Babel `File` / `Program` AST 或 Program NodePath。
 * @param {object} [options] - 与 `runAnalysis()` 相同。
 * @returns {object}
 */
export function analyzeProgram(
  input: AnalysisInput,
  options: RunAnalysisOptions = {}
) {
  return runAnalysis(input, options).report;
}

/** 把本次运行的原始结果组装成稳定报告。 */
function assembleReport(context: AssembleReportContext) {
  const {
    resolved,
    sourceHash,
    analyses,
    programCFG,
    callgraph,
    dataflowFunctions,
    abstractFunctions,
    symbolicFunctions,
    taintFunctions,
    taintOptions,
    hybrid,
    dynamicRequested,
    dynamicReport,
    cpgRequested,
    cpgReport,
    mergedFindings,
    mergedLimitations,
    analysisComplete,
    errors,
    budgets,
  } = context;
  const symbolicProvenance = mergeProvenance(
    symbolicFunctions.map((entry) => entry.provenance),
    { sourceHash }
  );
  const dynamicProvenance = dynamicRequested
    ? (dynamicReport?.provenance ?? null)
    : null;
  const cpgProvenance = cpgRequested ? (cpgReport?.provenance ?? null) : null;
  const dynamicUnbound = dynamicProvenance?.binding === "unbound";
  const layerConflicts = [
    ...mergedFindings
      .filter(
        (finding) =>
          CONTRADICTION_CODES.has(finding.code ?? "") &&
          !(dynamicUnbound && String(finding.code ?? "").startsWith("dynamic-"))
      )
      .map((finding) => String(finding.code)),
    ...(hybrid?.disagreements.map((entry) => entry.code) ?? []),
    ...(cpgReport?.diagnostics.map((entry) => entry.code) ?? []),
  ];
  const provenance = runProvenance(
    {
      symbolic: analyses.includes("symbolic") ? symbolicProvenance : null,
      cpg: cpgProvenance,
      dynamic: dynamicProvenance,
    },
    {
      sourceHash,
      complete: analysisComplete,
      truncated:
        symbolicFunctions.some((entry) => entry.truncated) ||
        cpgReport?.truncated === true ||
        dynamicReport?.provenance.truncated === true,
      conflicts: layerConflicts,
      limitations: uniqueSorted(mergedLimitations),
    }
  );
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
    callgraph:
      callgraph && analyses.includes("callgraph")
        ? compactCallGraph(callgraph)
        : null,
    dataflow: analyses.includes("dataflow")
      ? {
          functions: dataflowFunctions,
          findings: mergeLayerFindings(dataflowFunctions),
          complete: allComplete(dataflowFunctions),
          limitations: uniqueSorted(
            dataflowFunctions.flatMap((entry) => entry.limitations)
          ),
        }
      : null,
    abstract: analyses.includes("abstract")
      ? {
          functions: abstractFunctions,
          findings: mergeLayerFindings(abstractFunctions),
          complete: allComplete(abstractFunctions),
          limitations: uniqueSorted(
            abstractFunctions.flatMap((entry) => entry.limitations)
          ),
        }
      : null,
    symbolic: analyses.includes("symbolic")
      ? {
          functions: symbolicFunctions,
          truncated: symbolicFunctions.some((entry) => entry.truncated),
          complete: allComplete(symbolicFunctions),
          limitations: uniqueSorted(
            symbolicFunctions.flatMap((entry) => entry.limitations)
          ),
        }
      : null,
    taint: analyses.includes("taint")
      ? {
          findings: mergeLayerFindings(taintFunctions),
          complete: allComplete(taintFunctions),
          limitations: uniqueSorted(
            taintFunctions.flatMap((entry) => entry.limitations)
          ),
          spec: safeSpec(taintOptions),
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
    dynamic: dynamicRequested ? dynamicReport : null,
    ...(cpgRequested ? { cpg: cpgReport } : {}),
    findings: mergedFindings,
    limitations: mergedLimitations,
    complete: analysisComplete,
    state: provenance.state,
    provenance,
    errors,
    budgets,
  };

  return { ...report, summary: createAnalysisSummary(report) };
}

/** 构建可选的 CPG 报告；失败时返回失败关闭的空图 stub。 */
function buildCpgReport(context: CpgReportContext) {
  const {
    cpgRequested,
    cpgOptions,
    programCFG,
    programIR,
    callgraph,
    dataflowResults,
    errors,
    sourceHash,
  } = context;

  if (!cpgRequested) {
    return { report: null, limitations: [] };
  }

  const report = runSafely("cpg", errors, () =>
    buildCPG(programCFG, {
      ...cpgOptions,
      ir: programIR,
      callgraph: callgraph ?? undefined,
      dataflowById: dataflowResults,
      sourceHash,
    })
  );

  if (report) {
    return { report, limitations: report.limitations };
  }

  return { report: emptyCpgReport(sourceHash), limitations: ["cpg-failed"] };
}

/** 动态证据层：只消费注入的观察，不执行输入。 */
function analyzeDynamicLayer(context: DynamicLayerContext) {
  const {
    dynamicProvided,
    dynamicRequested,
    programCFG,
    abstractResults,
    symbolicResults,
    rawTaintFindings,
    dynamic,
    sourceHash,
    budgets,
    errors,
  } = context;
  const findings = [];
  const limitations = [];
  let report = null;
  let observations = null;

  if (dynamicProvided) {
    const normalized = normalizeDynamicObservations(
      dynamic,
      { maxDynamicEvents: budgets.maxDynamicEvents },
      { sourceHash }
    );
    // 未通过源码指纹 / 完整性校验的观察不能驱动 concolic 预测。
    const concolicResults =
      normalized.complete === true
        ? runConcolicAnalyses(
            programCFG,
            normalized,
            budgets,
            errors,
            runSafely
          )
        : new Map<number, ConcolicResult>();

    // 归一化后的证据同时交给洞察引擎的类型层复用：指纹校验、去重、
    // 截断与 errors 已经在这里完成，下游不必重新解释原始输入。
    observations = normalized;

    report = runSafely("dynamic", errors, () =>
      crossValidateDynamic({
        functions: programCFG.functions,
        abstractResults,
        symbolicResults,
        taintFindings: rawTaintFindings,
        concolicResults,
        observations: normalized,
        sourceHash,
        budgets,
      })
    );

    if (report) {
      findings.push(...report.findings);
      limitations.push(...report.limitations);
    } else {
      report = emptyDynamicReport("dynamic-failed", sourceHash);
      limitations.push("dynamic-failed");
    }
  } else if (dynamicRequested) {
    report = emptyDynamicReport("dynamic-no-observations", sourceHash);
    limitations.push("dynamic-no-observations");
  }

  return {
    report,
    findings,
    limitations,
    observations,
  } satisfies DynamicLayerResult;
}

/**
 * 每函数分析层（dataflow / abstract / symbolic）的公共遍历。
 *
 * 抽出来是为了让 `analyzeProgram()` 只保留编排流程；原始结果（抽象值域、
 * 符号路径）同时返回给交叉验证，报告摘要仍由调用方生成。
 */
function runFunctionAnalyses(
  programCFG: ProgramCFGResult,
  analyses: readonly string[],
  context: FunctionAnalysesContext
) {
  const { referencesById, nodeOwners, budgets, errors, sourceHash } = context;
  const dataflowFunctions: DataflowFunctionSummary[] = [];
  const abstractFunctions: AbstractFunctionSummary[] = [];
  const symbolicFunctions: SymbolicFunctionSummary[] = [];
  const findings: AnalysisFinding[] = [];
  const limitations: AnalysisLimitation[] = [];
  const abstractResults = new Map<
    number,
    ReturnType<typeof runAbstractInterpretation>
  >();
  const symbolicResults = new Map<
    number,
    ReturnType<typeof executeSymbolically>
  >();
  const dataflowResults = new Map<number, ReturnType<typeof buildDataFlow>>();

  for (const cfg of programCFG.functions) {
    const references = referencesById.get(cfg.id);

    if (analyses.includes("dataflow")) {
      const result = runSafely("dataflow", errors, () =>
        buildDataFlow(cfg, {
          references,
          maxIterations: budgets.maxIterations,
        })
      );

      if (result) {
        dataflowResults.set(cfg.id, result);

        const layerFindings = result.findings.map((entry) =>
          enrichFinding(entry, "dataflow", cfg, nodeOwners)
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
          table: references?.table,
          maxIterations: budgets.maxIterations,
        })
      );

      if (result) {
        abstractResults.set(cfg.id, result);

        const layerFindings = result.findings.map((entry) =>
          enrichFinding(entry, "abstract", cfg, nodeOwners)
        );

        findings.push(...layerFindings);
        limitations.push(...result.limitations);
        abstractFunctions.push({
          cfgId: cfg.id,
          kind: cfg.kind,
          name: cfg.name,
          converged: result.converged,
          complete: result.complete,
          branchFeasibility: toSerializable(
            result.branchFeasibility ?? new Map()
          ),
          findings: layerFindings,
          limitations: result.limitations,
        });
      }
    }

    if (analyses.includes("symbolic")) {
      const result = runSafely("symbolic", errors, () =>
        executeSymbolically(cfg, {
          budgets,
          sourceHash,
        })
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
          state: result.state,
          provenance: result.provenance,
          findings: layerFindings,
          limitations: result.limitations,
        });
      }
    }
  }

  return {
    dataflowFunctions,
    dataflowResults,
    abstractFunctions,
    symbolicFunctions,
    abstractResults,
    symbolicResults,
    findings,
    limitations,
  } satisfies FunctionAnalysesResult;
}

function isProgramPath(input: AnalysisInput): input is NodePath<t.Program> {
  return (
    typeof input === "object" &&
    input !== null &&
    "isProgram" in input &&
    typeof input.isProgram === "function" &&
    input.isProgram()
  );
}

function optionSourceHash(options: RunAnalysisOptions) {
  return typeof options.sourceHash === "string" && options.sourceHash.length > 0
    ? options.sourceHash
    : null;
}

function resolveProgram(input: AnalysisInput, options: RunAnalysisOptions) {
  if (typeof input === "string") {
    const ast = parse(input, {
      sourceType: options.sourceType ?? "unambiguous",
      plugins: parserPluginConfigs(options.parserPlugins),
      allowReturnOutsideFunction: true,
    });

    const programPath = findProgramPath(ast);

    return {
      ast,
      programPath,
      sourceType: ast.program?.sourceType ?? null,
      sourceHash: sourceHash(input),
    } satisfies ResolvedProgram;
  }

  if (isProgramPath(input)) {
    return {
      ast: input.node,
      programPath: input,
      sourceType: input.node.sourceType,
      sourceHash: optionSourceHash(options),
    } satisfies ResolvedProgram;
  }

  if (t.isFile(input)) {
    return {
      ast: input,
      programPath: findProgramPath(input),
      sourceType: input.program.sourceType,
      sourceHash: optionSourceHash(options),
    } satisfies ResolvedProgram;
  }

  if (t.isProgram(input)) {
    const file = t.file(input);

    return {
      ast: file,
      programPath: findProgramPath(file),
      sourceType: input.sourceType,
      sourceHash: optionSourceHash(options),
    } satisfies ResolvedProgram;
  }

  throw new TypeError(
    "analyzeProgram() expects source code or a Babel File / Program AST"
  );
}

function findProgramPath(ast: t.File | t.Program) {
  let found = null;
  traverse(ast, {
    Program(path) {
      found = path;
      path.stop();
    },
  });

  if (!found) {
    throw new TypeError("analyzeProgram() could not find a Program node");
  }

  return found;
}

function normalizeAnalyses(value: RunAnalysisOptions["analyses"]) {
  const defaults = ANALYSIS_IDS;

  // 动态层依赖外部注入的运行时观察；没有观察时默认不运行，避免把“没执行”
  // 误报成一层空结果。
  if (value == null) {
    return {
      ids: defaults.filter((id) => id !== "dynamic"),
      dynamicRequested: false,
    } satisfies NormalizedAnalysisSelection;
  }

  if (typeof value !== "object") {
    throw new Error("analyses must be an array or an object of booleans");
  }

  const entries = Array.isArray(value)
    ? [...new Set<string>(value)].map((id) => [id, true] as const)
    : Object.entries(value);
  const requested = new Set<string>();
  for (const [id, enabled] of entries) {
    if (!defaults.includes(id)) {
      throw new Error(
        `unknown analysis: ${id} (expected ${defaults.join(", ")})`
      );
    }

    if (typeof enabled !== "boolean") {
      throw new Error(`analyses.${id} must be a boolean`);
    }

    if (enabled) requested.add(id);
  }

  return {
    ids: defaults.filter((id) => requested.has(id)),
    dynamicRequested: requested.has("dynamic"),
  } satisfies NormalizedAnalysisSelection;
}

function normalizeBudgets(value: AnalysisBudgetOverrides = {}) {
  const budgets: ResolvedAnalysisBudgets = { ...DEFAULT_BUDGETS };

  for (const key of BUDGET_KEYS) {
    if (value[key] === undefined) {
      continue;
    }

    const number = value[key];

    if (!Number.isInteger(number) || number <= 0) {
      throw new Error(`budgets.${key} must be a positive integer`);
    }

    budgets[key] = number;
  }

  return budgets;
}

type RunSafely = <T>(
  analysis: string,
  errors: AnalysisError[],
  fn: () => T
) => T | null;

const runSafely: RunSafely = (analysis, errors, fn) => {
  try {
    return fn();
  } catch (error) {
    errors.push({
      analysis,
      code: stringPropertyOf(error, "code") ?? "analysis-error",
      message: stringPropertyOf(error, "message") ?? String(error),
    });

    return null;
  }
};

function enrichFinding(
  finding: AnalysisFinding,
  layer: string,
  cfg: ProgramCFG,
  nodeOwners: ReadonlyMap<number, ProgramCFG>
) {
  const candidateNodeId = finding.sink?.nodeId ?? finding.nodeId;
  const owner =
    typeof candidateNodeId === "number"
      ? (nodeOwners.get(candidateNodeId) ?? cfg)
      : cfg;

  const serialized = toSerializable(finding);
  const serializedRecord =
    typeof serialized === "object" &&
    serialized !== null &&
    !Array.isArray(serialized)
      ? serialized
      : {};

  return {
    ...serializedRecord,
    layer,
    cfgId: owner.id,
    functionName: owner.name ?? null,
    nodeId: Number.isInteger(finding.nodeId) ? finding.nodeId : null,
  };
}

function symbolicFindings(
  result: SymbolicResult,
  cfg: ProgramCFG,
  nodeOwners: ReadonlyMap<number, ProgramCFG>
) {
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
      nodeOwners
    )
  );
}

function compactCallGraph(callgraph: CallGraph) {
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
      reasonCode: entry.reasonCode ?? null,
    })),
    edges: callgraph.edges.map((entry) => ({ ...entry })),
    unresolvedCalls: callgraph.unresolvedCalls.map((entry) => ({
      id: entry.id,
      caller: entry.caller,
      nodeId: entry.nodeId,
      name: entry.name,
      resolution: entry.resolution,
      reason: entry.reason ?? null,
      reasonCode: entry.reasonCode ?? null,
    })),
    summaries: toSerializable(callgraph.summaries),
  };
}

function mergeLayerFindings(
  entries: readonly { readonly findings: readonly AnalysisFinding[] }[]
) {
  return entries.flatMap((entry) => entry.findings);
}

function allComplete(entries: readonly { readonly complete: boolean }[]) {
  return (
    entries.length > 0 && entries.every((entry) => entry.complete !== false)
  );
}

function requestedComplete(
  analyses: readonly string[],
  results: RequestedCompleteResults
) {
  if (
    analyses.includes("dataflow") &&
    !allComplete(results.dataflowFunctions)
  ) {
    return false;
  }

  if (
    analyses.includes("abstract") &&
    !allComplete(results.abstractFunctions)
  ) {
    return false;
  }

  if (
    analyses.includes("symbolic") &&
    !allComplete(results.symbolicFunctions)
  ) {
    return false;
  }

  if (analyses.includes("taint") && !allComplete(results.taintFunctions)) {
    return false;
  }

  if (analyses.includes("dynamic") && results.dynamic?.complete !== true) {
    return false;
  }

  if (
    (analyses.includes("callgraph") || analyses.includes("taint")) &&
    results.callgraph
  ) {
    if (results.callgraph.complete === false) {
      return false;
    }
  }

  return true;
}

function emptyCpgReport(sourceHash: string | null = null) {
  const limitations = ["cpg-failed"];
  const provenance = provenanceOf({
    sourceHash,
    binding: sourceHash == null ? "not-applicable" : "bound",
    complete: false,
    truncated: false,
    conflicts: ["cpg-failed"],
    limitations,
  });

  return {
    schemaVersion: 1,
    version: CPG_VERSION,
    engine: "cj-cpg",
    nodes: [],
    edges: [],
    stats: {
      functions: 0,
      cfgNodes: 0,
      bindings: 0,
      definitions: 0,
      uses: 0,
      calls: 0,
      nodes: 0,
      edges: 0,
      byType: {},
      byKind: {},
    },
    structureComplete: false,
    callComplete: false,
    dugComplete: false,
    cdgComplete: false,
    diagnostics: [],
    complete: false,
    state: provenance.state,
    sourceHash,
    provenance,
    truncated: false,
    limitations,
  } satisfies EmptyCpgReport;
}

function emptyDynamicReport(
  limitation: string,
  sourceHash: string | null = null
) {
  const limitations = [limitation];
  const provenance = provenanceOf({
    sourceHash,
    binding: "unbound",
    complete: false,
    truncated: false,
    limitations,
  });

  return {
    schemaVersion: 1,
    observations: null,
    functions: [],
    coverage: { tests: 0, observed: 0, ratio: 0 },
    compared: 0,
    confirmed: 0,
    refined: 0,
    contradicted: 0,
    unmatched: 0,
    ambiguous: 0,
    contradictions: [],
    taint: {
      corroborated: 0,
      dynamicOnly: 0,
      unobservedStatic: 0,
      findings: [],
    },
    concolic: {
      functions: [],
      matched: 0,
      disagreements: 0,
      incomplete: 0,
      findings: [],
      limitations: [],
    },
    findings: [],
    limitations,
    complete: false,
    state: provenance.state,
    provenance,
  } satisfies EmptyDynamicReport;
}

function safeSpec(options: RunAnalysisOptions["taint"]) {
  try {
    return toSerializable(createTaintSpec(options ?? {}));
  } catch {
    return null;
  }
}

function summarizeEffects(programPath: NodePath<t.Program>) {
  const counts = Object.fromEntries(
    EFFECT_CATEGORIES.map((category) => [category, 0])
  );

  const program = [];

  for (const [index, statement] of programPath.node.body.entries()) {
    const category = classifyStatement(statement);
    counts[category] = (counts[category] ?? 0) + 1;
    program.push({ index, type: statement.type, category });
  }

  return { program, counts };
}

export {
  buildProgramCFG,
  buildCallGraph,
  buildDataFlow,
  createTaintSpec,
  summarizeTaint,
};

export {
  CPG_BUDGETS,
  CPG_EDGE_KINDS,
  CPG_NODE_TYPES,
  CPG_VERSION,
  buildCPG,
} from "./cpg.js";

export { buildControlDependence, computePostDominators } from "./cdg.js";

export { CPG_VERIFIER_CODES, verifyCPG } from "./cpg-verify.js";

export {
  createCPGIndex,
  cpgBackwardSlice,
  cpgCalleesOf,
  cpgCallersOf,
  cpgDataFlowEdges,
  cpgDefinitionsOf,
  cpgDefUseChain,
  cpgForwardSlice,
  cpgNeighbors,
  cpgProgramDependenceEdges,
  cpgReachable,
} from "./cpg-query.js";

export { ANALYSIS_LAYERS, validateAnalysisLayers } from "./taxonomy.js";

export {
  createAnalysisSummary,
  sortFindings,
  toSerializable,
} from "./report.js";

export {
  crossValidateDynamic,
  normalizeDynamicObservations,
  sourceHash,
} from "./dynamic.js";

export {
  INSIGHT_CAPABILITIES,
  INSIGHT_VERBS,
  validateInsightTaxonomy,
} from "./insight-taxonomy.js";

export { analyzeControlFlow } from "./cfa.js";

export { collectConstraints, solveConstraints } from "./constraints.js";

export { inferTypes, TYPE_TAGS } from "./type-system.js";

export { createProbePlan } from "./probe-plan.js";

export { PATTERN_CODES, scanPatterns } from "./patterns.js";

export { crossValidateTrace, normalizeTrace } from "./trace.js";

export { FUZZ_STRATEGY, createFuzzCampaign } from "./fuzz.js";

export { CPG_MLIR_VERSION, renderCPG } from "./cpg-mlir.js";

export { createProgramAnalysis } from "./program-analysis.js";

export { executeConcolically } from "./symbolic-concolic.js";
