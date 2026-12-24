/**
 * 洞察引擎入口：把程序混合分析的结果提升为带证据、解释与裁决的洞察。
 *
 * 八个动词构成 MECE 能力链：
 * investigate/probe → explore → analyze → mine → model → verify →
 * deduce/explain → judge。
 *
 * `investigate()` 只读：它复用一次 `runAnalysis()` 的 CFG / IR / 分层结果，
 * 在其上运行控制流分析、类型与作用系统、约束求解、探针计划，并消费 CPG
 * 做切片。它不执行输入、不创建 VM、不修改 AST；动态证据仍由调用方以纯
 * 数据注入。
 *
 * 输出中的每条洞察都带：
 * - `code` / `verb` / `title` / `explanation`；
 * - `severity` / `confidence` / `verdict`；
 * - `location` / `subject` / `evidence`。
 *
 * 总体 `judgement` 给出 `sound-within-bounds` / `degraded` / `contradictory`
 * 三种评估，以及按严重度聚合的风险等级。
 */

import type { AnalysisFinding, AnalysisInternals } from "./analysis-types.js";
import { analyzeControlFlow } from "./cfa.js";
import { collectConstraints, solveConstraints } from "./constraints.js";
import { renderCPG } from "./cpg-mlir.js";
import { cpgBackwardSlice } from "./cpg-query.js";
import { createFuzzCampaign } from "./fuzz.js";
import { runAnalysis } from "./index.js";
import { synthesizeBranches } from "./insight-branches.js";
import {
  confidenceOfVerdict,
  describeValue,
  explainFinding,
  isContradictory,
  judgeInsights,
  locationOf,
  mergeInsights,
  severityOfFinding,
  titleOfFinding,
  verdictOfFinding,
  verbOfFinding,
} from "./insight-judgement.js";
import { INSIGHT_VERBS, summarizeCapabilities } from "./insight-taxonomy.js";
import type {
  CFAResult,
  ConstraintCollection,
  ConstraintSolution,
  CpgNodeIndex,
  CpgReportView,
  Insight,
  InsightBudgetKey,
  InsightEvidence,
  Investigate,
  InvestigationReport,
  InvestigationResult,
  InvestigateOptions,
  PatternResult,
  TraceReport,
  TypeSystemResult,
} from "./insight-types.js";
import { buildUnderstanding } from "./insight-understanding.js";
import { scanPatterns } from "./patterns.js";
import { createProbePlan } from "./probe-plan.js";
import type { ProbeFinding } from "./probe-plan.js";
import { mergeProvenance, provenanceOf, runProvenance } from "./provenance.js";
import { uniqueSorted } from "./report.js";
import { crossValidateTrace, normalizeTrace } from "./trace.js";
import { inferTypes } from "./type-system.js";

const REQUIRED_ANALYSES = Object.freeze([
  "dataflow",
  "abstract",
  "symbolic",
  "callgraph",
  "taint",
]);

/** 洞察报告的 schema 版本；报告契约变更时递增。 */
export const INSIGHT_SCHEMA_VERSION = 1;

/** `insight` 预算键：必须是正整数，否则入口直接拒绝。 */
const INSIGHT_BUDGET_KEYS: readonly InsightBudgetKey[] = Object.freeze([
  "maxConstraints",
  "maxDeductions",
  "maxProbes",
  "maxSeeds",
  "maxFuzzCases",
  "maxOrigins",
]);

const INSIGHT_BOOLEAN_KEYS = Object.freeze([
  "cpg",
  "includeReport",
  "branches",
  "understanding",
  "mlir",
] as const);

const MAX_CPG_DIAGNOSTIC_INSIGHTS = 20;

/**
 * 运行洞察引擎。
 *
 * @param {string | object} input - 源码、Babel `File` / `Program` AST 或 Program NodePath。
 * @param {{
 *   analyses?: string[] | Record<string, boolean>,
 *   budgets?: object,
 *   cpg?: boolean | object,
 *   dynamic?: object,
 *   trace?: object,
 *   taint?: object,
 *   sourceHash?: string | null,
 *   insight?: {
 *     cpg?: boolean,
 *     maxConstraints?: number,
 *     maxDeductions?: number,
 *     maxProbes?: number,
 *     maxSeeds?: number,
 *     includeReport?: boolean,
 *     branches?: boolean,
 *     understanding?: boolean,
 *     maxOrigins?: number,
 *     mlir?: boolean,
 *   },
 * }} [options]
 * @returns {object}
 */
export const investigate: Investigate = (input, options = {}) => {
  const settings = validateInvestigateOptions(options);
  const tuning = settings.insight ?? {};
  const cpgEnabled = settings.cpg !== false && tuning.cpg !== false;
  const analyses = resolveInsightAnalyses(settings.analyses);
  const detailed = runAnalysis(input, {
    ...settings,
    analyses,
    cpg: cpgEnabled ? (settings.cpg ?? true) : false,
  });
  const { report, internals } = detailed;
  const { programCFG, programIR, callgraph, cpg } = internals;

  const cfa = analyzeControlFlow(programCFG, { callgraph });
  const types = inferTypes({
    programCFG,
    ir: programIR,
    abstractResults: internals.abstractResults,
    dataflowResults: internals.dataflowResults,
    callgraph,
    // 复用运行时已经完成指纹校验、归一化与截断判断的动态证据；
    // 类型层不再直接解释调用方原始输入。
    dynamic: internals.dynamicObservations,
  });
  const collected = collectConstraints({
    programCFG,
    abstractResults: internals.abstractResults,
    symbolicResults: internals.symbolicResults,
    typeResults: types,
    maxConstraints: tuning.maxConstraints,
  });
  const solved = solveConstraints(collected.constraints, {
    maxDeductions: tuning.maxDeductions,
    // 收集不完整（触顶或输入层不完整）意味着求解器只看到部分证据；
    // 必须透传，否则 complete 会误报。
    collectionTruncated: !collected.complete,
  });
  const probeFindings = findingsForProbes(report.findings);
  const probePlan = createProbePlan({
    programCFG,
    ir: programIR,
    abstractResults: internals.abstractResults,
    symbolicResults: internals.symbolicResults,
    callgraph,
    findings: probeFindings,
    maxProbes: tuning.maxProbes,
    maxSeeds: tuning.maxSeeds,
  });
  const patterns = scanPatterns(internals.resolved.programPath, {
    programCFG,
  });
  const traceReport =
    settings.trace == null
      ? null
      : crossValidateTrace({
          trace: normalizeTrace(settings.trace, {
            sourceHash: internals.resolved.sourceHash,
          }),
          callgraph,
          types,
          taintFindings: internals.taintFindings,
        });
  const fuzz = createFuzzCampaign({
    programCFG,
    ir: programIR,
    abstractResults: internals.abstractResults,
    symbolicResults: internals.symbolicResults,
    callgraph,
    findings: probeFindings,
    probePlan,
    maxCases: tuning.maxFuzzCases,
  });

  const insights = mergeInsights([
    ...insightsFromFindings(report, cpg),
    ...insightsFromControlFlow(cfa),
    ...insightsFromTypes(types),
    ...insightsFromConstraints(collected, solved),
    ...insightsFromDynamicCode(programIR),
    ...insightsFromCpg(report),
    ...insightsFromPatterns(patterns),
    ...(traceReport ? insightsFromTrace(traceReport) : []),
  ]);
  const capabilities = summarizeCapabilities({
    report,
    cfa,
    types,
    solved,
    probePlan,
    patterns,
    fuzz,
    trace: traceReport,
    cpg,
  });
  const judgement = judgeInsights(insights, {
    report,
    cfa,
    types,
    solved,
    probePlan,
    patterns,
    fuzz,
    trace: traceReport,
  });
  const branches =
    tuning.branches || tuning.understanding
      ? synthesizeBranches(internals, probePlan)
      : undefined;
  const understanding =
    tuning.understanding && branches
      ? buildUnderstanding(
          internals,
          insights,
          branches,
          probePlan,
          tuning.maxOrigins ?? 500
        )
      : undefined;
  const diagnosticsTruncated =
    cpg != null &&
    Array.isArray(cpg.diagnostics) &&
    cpg.diagnostics.length > MAX_CPG_DIAGNOSTIC_INSIGHTS;
  const limitations = uniqueSorted([
    ...(diagnosticsTruncated ? ["cpg-diagnostics-truncated"] : []),
    ...(understanding?.limitations ?? []),
    ...report.limitations,
    ...cfa.limitations,
    ...types.limitations,
    ...collected.limitations,
    ...solved.limitations,
    ...probePlan.limitations,
    ...patterns.limitations,
    ...fuzz.limitations,
    ...(traceReport?.limitations ?? []),
  ]);
  const sourceHash = internals.resolved.sourceHash ?? null;
  const symbolicLayers = [...internals.symbolicResults.values()];
  const symbolicProvenance =
    report.analyses.includes("symbolic") && symbolicLayers.length > 0
      ? mergeProvenance(
          symbolicLayers.map((entry) => entry.provenance),
          { sourceHash }
        )
      : null;
  const constraintsProvenance = provenanceOf({
    sourceHash,
    binding: "not-applicable",
    complete: collected.state === "complete" && solved.state === "complete",
    truncated: collected.truncated || solved.truncated,
    conflicts: solved.contradictions.map((entry) => entry.code),
    limitations: [...collected.limitations, ...solved.limitations],
  });
  const dynamicReport = internals.dynamic ?? null;
  const baseComplete =
    judgement.complete && report.complete && understanding?.complete !== false;
  const provenance = runProvenance(
    {
      dynamic: dynamicReport?.provenance ?? null,
      trace: traceReport?.provenance ?? null,
      cpg: cpg?.provenance ?? null,
      symbolic: symbolicProvenance,
      constraints: constraintsProvenance,
    },
    {
      sourceHash,
      complete: baseComplete,
      truncated:
        collected.truncated ||
        solved.truncated ||
        cpg?.truncated === true ||
        traceReport?.truncated === true ||
        dynamicReport?.provenance.truncated === true,
      conflicts: [
        ...judgement.reasons.filter(
          (reason) => reason === "cross-layer-contradiction"
        ),
        ...(report.provenance?.conflicts ?? []),
      ],
      limitations,
    }
  );
  const state = provenance.state;

  return {
    schemaVersion: INSIGHT_SCHEMA_VERSION,
    engine: "cj-insight",
    sourceHash,
    verbs: INSIGHT_VERBS,
    capabilities,
    model: {
      functions: report.functions,
      cpg: cpg
        ? {
            stats: cpg.stats,
            complete: cpg.complete,
            state: cpg.state,
            sourceHash: cpg.sourceHash,
            provenance: cpg.provenance,
            structureComplete: cpg.structureComplete,
            callComplete: cpg.callComplete,
            dugComplete: cpg.dugComplete,
            cdgComplete: cpg.cdgComplete,
            truncated: cpg.truncated,
          }
        : null,
      mlir: tuning.mlir === true && cpg ? renderCPG(cpg) : null,
      controlFlow: { stats: cfa.stats, calls: cfa.calls },
      types: { stats: types.stats, complete: types.complete },
      constraints: { ...solved.stats, state: solved.state },
      patterns: {
        stats: patterns.stats,
        complete: patterns.complete,
      },
      fuzz: {
        strategy: fuzz.strategy,
        cases: fuzz.cases.length,
        coverage: fuzz.coverage,
        complete: fuzz.complete,
      },
      trace: traceReport
        ? {
            calls: traceReport.calls,
            values: traceReport.values,
            taint: traceReport.taint,
            complete: traceReport.complete,
            state: traceReport.state,
            sourceHash: traceReport.sourceHash,
            bound: traceReport.bound,
            truncated: traceReport.truncated,
            provenance: traceReport.provenance,
          }
        : null,
    },
    insights,
    ...(branches ? { branches } : {}),
    ...(understanding ? { understanding } : {}),
    probePlan,
    fuzz,
    ...(traceReport ? { trace: traceReport } : {}),
    deductions: solved.deductions,
    contradictions: solved.contradictions,
    judgement,
    analysis: {
      complete: report.complete,
      analyses: report.analyses,
      findings: report.findings.length,
      limitations: report.limitations.length,
    },
    ...(tuning.includeReport === true ? { report } : {}),
    complete: state === "complete" && baseComplete,
    state,
    provenance,
    errors: report.errors,
    limitations,
  } satisfies InvestigationResult;
};

/**
 * 入口校验：`investigate()` 是公开 API，选项形状与预算必须在进入分析前
 * 拒绝，而不是让非法值静默回退成默认预算（那会让调用方误以为限制生效）。
 *
 * @param {unknown} options
 * @returns {object}
 */
type ValidateInvestigateOptions = (
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- public options arrive as unknown
  options: unknown
) => InvestigateOptions;

const validateInvestigateOptions: ValidateInvestigateOptions = (options) => {
  if (options == null) {
    return {};
  }

  if (typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("investigate() expects an options object");
  }

  const insight = Reflect.get(options, "insight");

  if (
    insight != null &&
    (typeof insight !== "object" || Array.isArray(insight))
  ) {
    throw new TypeError("investigate() option `insight` must be an object");
  }

  for (const key of INSIGHT_BUDGET_KEYS) {
    const value = insight == null ? undefined : Reflect.get(insight, key);

    if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
      throw new TypeError(
        `investigate() option insight.${key} must be a positive integer`
      );
    }
  }

  if (insight != null) {
    for (const key of INSIGHT_BOOLEAN_KEYS) {
      const value = Reflect.get(insight, key);

      if (value !== undefined && typeof value !== "boolean") {
        throw new TypeError(
          `investigate() option insight.${key} must be a boolean`
        );
      }
    }
  }

  // SAFETY: the checks above establish the public option object; nested layer
  // payloads remain intentionally typed at their respective parser boundaries.
  return options as InvestigateOptions;
};

/**
 * `insight` 需要完整静态证据；显式传入的层集合会被补齐，而不是让上游
 * 缺失悄悄变成“没有发现”。
 *
 * @param {string[] | Record<string, boolean> | undefined} value
 * @returns {string[] | Record<string, boolean> | undefined}
 */
type ResolveInsightAnalyses = (
  value: InvestigateOptions["analyses"]
) => InvestigateOptions["analyses"];

const resolveInsightAnalyses: ResolveInsightAnalyses = (value) => {
  if (value == null) {
    return value;
  }

  if (Array.isArray(value)) {
    return [...new Set([...value, ...REQUIRED_ANALYSES])];
  }

  if (isBooleanAnalysisRecord(value)) {
    const result = { ...value };

    for (const id of REQUIRED_ANALYSES) {
      result[id] = true;
    }

    return result;
  }

  return value;
};

type BooleanAnalysisRecord = Readonly<Record<string, boolean>>;

function isBooleanAnalysisRecord(
  value: InvestigateOptions["analyses"]
): value is BooleanAnalysisRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Normalize an optional integer identifier without accepting floats or strings. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- numeric guard accepts unknown metadata
function integerOrNull(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

/** Keep only findings with a stable code and preserve their analysis fields. */
function findingsForProbes(findings: readonly AnalysisFinding[]) {
  return findings.flatMap<ProbeFinding>((finding) =>
    typeof finding.code === "string"
      ? [
          {
            code: finding.code,
            cfgId: finding.cfgId,
            nodeId: finding.nodeId,
            functionName: finding.functionName,
            loc: finding.loc ?? null,
            sink: finding.sink,
          },
        ]
      : []
  );
}

/* ------------------------------------------------------------------ */
/* 洞察构造                                                            */
/* ------------------------------------------------------------------ */

function insightsFromFindings(
  report: InvestigationReport,
  cpg: CpgReportView | null
) {
  const index = cpgNodeIndex(cpg);

  const insights: Insight[] = (report.findings ?? []).map((finding) => {
    const code = String(finding.code ?? "analysis-finding");
    const cfgId = integerOrNull(finding.cfgId);
    const sinkNodeId = finding.sink?.nodeId;
    const nodeId = integerOrNull(finding.nodeId) ?? integerOrNull(sinkNodeId);
    const dynamicFinding = code.startsWith("dynamic-");
    const unboundDynamic = dynamicFinding && dynamicEvidenceUnbound(report);
    const evidence: InsightEvidence[] = [
      {
        kind: "finding",
        ref: code,
        detail: finding.message ?? null,
      },
    ];

    if (finding.layer) {
      evidence.push({ kind: "layer", ref: finding.layer, detail: null });
    }

    if (finding.source) {
      evidence.push({
        kind: "source",
        ref: finding.source.accessPath ?? String(finding.source.id ?? "?"),
        detail: null,
      });
    }

    if (finding.sink) {
      evidence.push({
        kind: "sink",
        ref: finding.sink.name ?? String(finding.sink.nodeId ?? "?"),
        detail: null,
      });
    }

    const slice =
      code === "tainted-flow" ? sliceOf(cpg, index, cfgId, nodeId) : null;

    if (slice) {
      evidence.push({
        kind: "slice",
        ref: slice.nodes.length,
        detail: `${slice.complete ? "complete" : "may"} backward slice`,
      });
    }

    const explanation = explainFinding(finding, code, report, slice);
    const dynamicProvenance = dynamicFinding
      ? dynamicFindingProvenance(report)
      : undefined;

    return {
      code,
      verb: verbOfFinding(code),
      severity: severityOfFinding(code),
      confidence: unboundDynamic
        ? ("low" as const)
        : (finding.confidence ?? confidenceOfVerdict(code, report)),
      verdict: unboundDynamic
        ? ("inconclusive" as const)
        : verdictOfFinding(code, report),
      title: titleOfFinding(code),
      explanation: unboundDynamic
        ? `Unbound runtime evidence cannot support a semantic conclusion: ${explanation}`
        : explanation,
      location: locationOf(finding, cfgId, nodeId),
      subject: {
        bindingKey: finding.bindingKey ?? finding.sink?.bindingKey ?? null,
        accessPath: finding.source?.accessPath ?? finding.sink?.name ?? null,
      },
      evidence,
      contradictory: unboundDynamic ? false : isContradictory(code),
      ...(dynamicProvenance ? { provenance: dynamicProvenance } : {}),
    };
  });

  return insights;
}

function dynamicEvidenceUnbound(report: InvestigationReport) {
  return dynamicFindingProvenance(report)?.binding === "unbound";
}

function dynamicFindingProvenance(report: InvestigationReport) {
  const dynamic = report.dynamic ?? null;

  if (!dynamic) {
    return null;
  }

  const binding =
    dynamic.provenance?.binding === "unbound" ||
    dynamic.observations?.unbound === true
      ? ("unbound" as const)
      : dynamic.provenance?.binding === "bound"
        ? ("bound" as const)
        : ("not-applicable" as const);

  return {
    sources: ["dynamic"],
    binding,
    truncated: dynamic.provenance?.truncated === true,
    conflicts: [...(dynamic.provenance?.conflicts ?? [])],
  };
}

function insightsFromControlFlow(cfa: CFAResult) {
  const insights: Insight[] = [];

  for (const entry of cfa.calls.unreachable) {
    insights.push({
      code: "unreachable-function",
      verb: "mine",
      severity: "info",
      confidence: "medium",
      verdict: "probable",
      title: "Function is unreachable through resolved calls",
      explanation: `No statically resolved call edge reaches ${entry.name ?? entry.functionId}; dynamic dispatch may still call it, so this is not a deletion proof.`,
      location: {
        cfgId: entry.cfgId,
        nodeId: null,
        functionName: entry.name ?? null,
        line: null,
      },
      subject: { bindingKey: entry.functionId, accessPath: null },
      evidence: [{ kind: "cfa", ref: entry.functionId, detail: "unreachable" }],
      contradictory: false,
    });
  }

  for (const cycle of cfa.calls.recursive) {
    insights.push({
      code: "recursive-call-cycle",
      verb: "mine",
      severity: "info",
      confidence: "high",
      verdict: "confirmed",
      title: "Recursive call cycle",
      explanation: `Functions ${cycle.functions.join(", ")} form a call-graph cycle; summaries must be fixed-point and path budgets must bound exploration.`,
      location: {
        cfgId: cycle.cfgIds[0] ?? null,
        nodeId: null,
        functionName: null,
        line: null,
      },
      subject: { bindingKey: cycle.functions.join(","), accessPath: null },
      evidence: [
        {
          kind: "cfa",
          ref: "recursive-call-cycle",
          detail: cycle.functions.join(" -> "),
        },
      ],
      contradictory: false,
    });
  }

  for (const entry of cfa.functions) {
    if (entry.irreducibleComponents.length === 0) {
      continue;
    }

    insights.push({
      code: "irreducible-control-flow",
      verb: "verify",
      severity: "warning",
      confidence: "medium",
      verdict: "probable",
      title: "Irreducible control flow",
      explanation: `CFG ${entry.cfgId} has a cyclic component without a single dominating header; loop and CDG conclusions are conservative.`,
      location: {
        cfgId: entry.cfgId,
        nodeId: entry.irreducibleComponents[0]?.[0] ?? null,
        functionName: entry.name ?? null,
        line: null,
      },
      subject: { bindingKey: null, accessPath: null },
      evidence: [
        {
          kind: "cfa",
          ref: "irreducible-component",
          detail: JSON.stringify(entry.irreducibleComponents[0] ?? []),
        },
      ],
      contradictory: false,
    });
  }

  return insights;
}

function insightsFromTypes(types: TypeSystemResult) {
  const insights: Insight[] = (types.diagnostics ?? []).map((diagnostic) => ({
    code: diagnostic.code,
    verb: "deduce",
    severity: "warning",
    confidence: "medium",
    verdict: "probable",
    title: "Call target is statically non-callable",
    explanation: diagnostic.message,
    location: {
      cfgId: diagnostic.cfgId,
      nodeId: diagnostic.nodeId,
      functionName: null,
      line: null,
    },
    subject: {
      bindingKey: diagnostic.bindingKey,
      accessPath: diagnostic.name ?? null,
    },
    evidence: [
      {
        kind: "type",
        ref: diagnostic.type,
        detail: diagnostic.bindingKey,
      },
    ],
    contradictory: false,
  }));

  return insights;
}

function insightsFromPatterns(patterns: PatternResult) {
  const insights: Insight[] = (patterns.findings ?? []).map((finding) => ({
    code: finding.code,
    verb: "mine",
    severity: finding.severity,
    confidence: "high",
    verdict: "confirmed",
    title: patternTitle(finding.code),
    explanation: finding.message,
    location: {
      cfgId: finding.cfgId ?? null,
      nodeId: finding.nodeId ?? null,
      functionName: null,
      line: finding.line ?? null,
    },
    subject: { bindingKey: null, accessPath: null },
    evidence: [
      {
        kind: "pattern",
        ref: finding.code,
        detail: finding.message,
      },
    ],
    contradictory: false,
  }));

  return insights;
}

function insightsFromTrace(trace: TraceReport) {
  const bound = trace.bound === true;
  const insights: Insight[] = (trace.findings ?? []).map((finding) => ({
    code: finding.code,
    verb: "verify",
    severity: finding.severity,
    confidence: bound ? ("medium" as const) : ("low" as const),
    verdict:
      !bound || finding.code === "trace/value-contradiction"
        ? ("inconclusive" as const)
        : ("probable" as const),
    title: traceTitle(finding.code),
    explanation: bound
      ? finding.message
      : `Unbound runtime trace cannot support a semantic conclusion: ${finding.message}`,
    location: {
      cfgId: null,
      nodeId: finding.nodeId ?? null,
      functionName: null,
      line: finding.line ?? null,
    },
    subject: {
      bindingKey: finding.bindingKey ?? null,
      accessPath: finding.name ?? null,
    },
    evidence: [{ kind: "trace", ref: finding.code, detail: finding.message }],
    contradictory: bound && finding.code === "trace/value-contradiction",
    provenance: {
      sources: ["trace"],
      binding: bound ? ("bound" as const) : ("unbound" as const),
      truncated: trace.truncated === true,
      conflicts:
        bound && finding.code === "trace/value-contradiction"
          ? [finding.code]
          : [],
    },
  }));

  return insights;
}

function patternTitle(code: string) {
  const titles = {
    "pattern/dynamic-code": "Dynamic code construct",
    "pattern/prototype-mutation": "Prototype mutation",
    "pattern/reflective-mutation": "Reflective object mutation",
    "pattern/dangerous-call": "Dangerous host call",
    "pattern/regex-dos": "Potential ReDoS pattern",
    "pattern/debugger": "Debugger statement",
    "pattern/empty-catch": "Empty catch block",
  };

  const title = Reflect.get(titles, code);
  return typeof title === "string" ? title : "Static pattern";
}

function traceTitle(code: string) {
  const titles = {
    "trace/call-unmatched": "Runtime call has no static site",
    "trace/call-ambiguous": "Runtime call matches multiple static sites",
    "trace/value-contradiction": "Runtime type contradicts static type",
    "trace/taint-unexplained": "Runtime taint is unexplained",
  };

  const title = Reflect.get(titles, code);
  return typeof title === "string" ? title : "Trace finding";
}

function insightsFromConstraints(
  collected: ConstraintCollection,
  solved: ConstraintSolution
) {
  const insights: Insight[] = [];

  for (const contradiction of solved.contradictions) {
    insights.push({
      code: "constraint-contradiction",
      verb: "verify",
      severity: "error",
      confidence: "high",
      verdict: "inconclusive",
      title: "Constraint contradiction",
      explanation: `${contradiction.message}${contradiction.scope ? ` (path ${contradiction.scope})` : ""}; static layers disagree within the modeled bounds.`,
      location: {
        cfgId: null,
        nodeId: null,
        functionName: null,
        line: null,
      },
      subject: {
        bindingKey: contradiction.bindingKey,
        accessPath: contradiction.term,
      },
      evidence: contradiction.evidence.map((id) => ({
        kind: "constraint",
        ref: id,
        detail: contradiction.code,
      })),
      contradictory: true,
      provenance: {
        sources: ["constraints"],
        binding: "not-applicable" as const,
        truncated: solved.truncated,
        conflicts: [contradiction.code],
      },
    });
  }

  // 收集阶段不完整（触顶或上游输入不完整）时，“所有已收集观察一致”可能建立
  // 在缺失观察之上：这不是置信度问题，而是推论可能为假。失败关闭：求解器已
  // 停止生成全局 deductions，这里同样不输出 proven-*，只保留 constraint-budget
  // 说明证据不完整。仅推论输出上限触顶时仍输出已可靠建立的子集，截断通过
  // constraints-deduction-budget limitation 与降级的 complete/judgement 披露。
  if (
    collected.complete &&
    collected.state === "complete" &&
    !solved.collectionTruncated &&
    solved.stats.opaque === 0 &&
    solved.contradictions.length === 0 &&
    solved.state !== "contradictory"
  ) {
    for (const deduction of solved.deductions) {
      insights.push({
        code: `proven-${deduction.kind}`,
        verb: "deduce",
        severity: "info",
        confidence: deduction.confidence,
        verdict: "probable",
        title: `Proven ${deduction.kind}: ${deduction.term}`,
        explanation: `All collected may-facts agree: ${deduction.term} = ${describeValue(deduction.value)}.`,
        location: {
          cfgId: null,
          nodeId: null,
          functionName: null,
          line: null,
        },
        subject: {
          bindingKey: deduction.bindingKey,
          accessPath: deduction.term,
        },
        evidence: deduction.evidence.map((id) => ({
          kind: "constraint",
          ref: id,
          detail: deduction.kind,
        })),
        contradictory: false,
        provenance: {
          sources: ["constraints"],
          binding: "not-applicable" as const,
          truncated: solved.truncated,
          conflicts: [],
        },
      });
    }
  } else {
    insights.push({
      code: "constraint-budget",
      verb: "verify",
      severity: "info",
      confidence: "low",
      verdict: "inconclusive",
      title: "Constraint budget exhausted",
      explanation:
        "The constraint system was incomplete or truncated; deductions and contradictions are partial.",
      location: {
        cfgId: null,
        nodeId: null,
        functionName: null,
        line: null,
      },
      subject: { bindingKey: null, accessPath: null },
      evidence: [{ kind: "constraint", ref: "budget", detail: null }],
      contradictory: false,
      provenance: {
        sources: ["constraints"],
        binding: "not-applicable" as const,
        truncated: solved.truncated,
        conflicts: solved.contradictions.map((entry) => entry.code),
      },
    });
  }

  return insights;
}

function insightsFromDynamicCode(ir: AnalysisInternals["programIR"] | null) {
  const insights: Insight[] = [];

  for (const op of ir?.ops ?? []) {
    const name = op.name ?? "";
    const directEval =
      name === "eval" &&
      (op.bindingKey == null || op.bindingKey.startsWith("global:"));
    const functionConstructor =
      name === "Function" || op.accessPath === "Function.prototype.constructor";

    if (!directEval && !functionConstructor) {
      continue;
    }

    insights.push({
      code: directEval ? "dynamic-eval" : "dynamic-function",
      verb: "mine",
      severity: "warning",
      confidence: "high",
      verdict: "confirmed",
      title: directEval ? "Direct eval" : "Dynamic Function construction",
      explanation: directEval
        ? "Direct eval can create or rewrite bindings invisible to static analysis."
        : "Function construction creates code invisible to static analysis.",
      location: {
        cfgId: op.cfgId,
        nodeId: op.nodeId,
        functionName: null,
        line: op.loc?.start?.line ?? null,
      },
      subject: { bindingKey: op.bindingKey ?? null, accessPath: op.accessPath },
      evidence: [{ kind: "op", ref: op.opName, detail: op.reason ?? null }],
      contradictory: false,
    });
  }

  return insights;
}

function insightsFromCpg(report: InvestigationReport) {
  const cpg = report.cpg ?? null;

  if (!cpg) {
    return [];
  }

  const provenance = cpg.provenance
    ? {
        sources: ["cpg"],
        binding: cpg.provenance.binding,
        truncated: cpg.provenance.truncated,
        conflicts: cpg.provenance.conflicts,
      }
    : (() => {
        const derived = provenanceOf({
          sourceHash: cpg.sourceHash ?? null,
          binding: cpg.sourceHash == null ? "not-applicable" : "bound",
          complete: cpg.complete,
          truncated: cpg.truncated,
          conflicts: (cpg.diagnostics ?? []).map((entry) => entry.code),
          limitations: cpg.limitations,
        });
        return {
          sources: ["cpg"],
          binding: derived.binding,
          truncated: derived.truncated,
          conflicts: derived.conflicts,
        };
      })();

  const insights: Insight[] = (cpg.diagnostics ?? [])
    .slice(0, MAX_CPG_DIAGNOSTIC_INSIGHTS)
    .map((diagnostic) => ({
      code: "cpg-structure",
      verb: "verify",
      severity: "error",
      confidence: "high",
      verdict: "inconclusive",
      title: "CPG structure diagnostic",
      explanation: diagnostic.code,
      location: {
        cfgId: null,
        nodeId: null,
        functionName: null,
        line: null,
      },
      subject: { bindingKey: null, accessPath: null },
      evidence: [
        {
          kind: "cpg",
          ref: diagnostic.code,
          detail: diagnostic.message ?? null,
        },
      ],
      contradictory: true,
      provenance,
    }));

  if (cpg.complete === false && insights.length === 0) {
    insights.push({
      code: "cpg-incomplete",
      verb: "verify",
      severity: "warning",
      confidence: "low",
      verdict: "inconclusive",
      title: "CPG is incomplete",
      explanation:
        "One or more CPG subgraphs were truncated or could not be verified; slices and dependence queries are partial.",
      location: { cfgId: null, nodeId: null, functionName: null, line: null },
      subject: { bindingKey: null, accessPath: null },
      evidence: [{ kind: "cpg", ref: "incomplete", detail: null }],
      contradictory: false,
      provenance,
    });
  }

  return insights;
}

/* ------------------------------------------------------------------ */
/* 切片、去重与裁决                                                    */
/* ------------------------------------------------------------------ */

function cpgNodeIndex(cpg: CpgReportView | null) {
  const index: CpgNodeIndex = new Map();

  for (const node of cpg?.nodes ?? []) {
    if (node.type === "CfgNode") {
      index.set(`${node.cfgId}:${node.nodeId}`, node.id);
    }
  }

  return index;
}

function sliceOf(
  cpg: CpgReportView | null,
  index: CpgNodeIndex,
  cfgId: number | null,
  nodeId: number | null
) {
  if (!cpg || cfgId == null || nodeId == null) {
    return null;
  }

  const cpgId = index.get(`${cfgId}:${nodeId}`);

  return cpgId ? cpgBackwardSlice(cpg, cpgId, { maxNodes: 200 }) : null;
}
