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

import { analyzeControlFlow } from "./cfa.js";
import { collectConstraints, solveConstraints } from "./constraints.js";
import { compareText } from "./cpg-graph.js";
import { renderCPG } from "./cpg-mlir.js";
import { cpgBackwardSlice } from "./cpg-query.js";
import { createFuzzCampaign } from "./fuzz.js";
import { runAnalysis } from "./index.js";
import { INSIGHT_CAPABILITIES, INSIGHT_VERBS } from "./insight-taxonomy.js";
import { scanPatterns } from "./patterns.js";
import { createProbePlan } from "./probe-plan.js";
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

const SEVERITY_RANK = { info: 1, warning: 2, error: 3 };
const VERDICT_RANK = {
  refuted: 1,
  inconclusive: 2,
  probable: 3,
  confirmed: 4,
};

/**
 * 运行洞察引擎。
 *
 * @param {string | object} input 源码、Babel `File` / `Program` AST 或 Program NodePath。
 * @param {{
 *   analyses?: string[] | Record<string, boolean>,
 *   budgets?: object,
 *   cpg?: boolean | object,
 *   dynamic?: object,
 *   trace?: object,
 *   taint?: object,
 *   insight?: {
 *     cpg?: boolean,
 *     maxConstraints?: number,
 *     maxDeductions?: number,
 *     maxProbes?: number,
 *     maxSeeds?: number,
 *     includeReport?: boolean,
 *   },
 * }} [options]
 * @returns {object}
 */
export function investigate(input, options = {}) {
  const tuning =
    options.insight && typeof options.insight === "object"
      ? options.insight
      : {};
  const cpgEnabled = options.cpg !== false && tuning.cpg !== false;
  const analyses = resolveInsightAnalyses(options.analyses);
  const detailed = runAnalysis(input, {
    ...options,
    analyses,
    cpg: cpgEnabled ? (options.cpg ?? true) : false,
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
    dynamic: options.dynamic,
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
  });
  const probePlan = createProbePlan({
    programCFG,
    ir: programIR,
    abstractResults: internals.abstractResults,
    symbolicResults: internals.symbolicResults,
    callgraph,
    findings: report.findings,
    maxProbes: tuning.maxProbes,
    maxSeeds: tuning.maxSeeds,
  });
  const patterns = scanPatterns(internals.resolved.programPath, {
    programCFG,
  });
  const traceReport =
    options.trace == null
      ? null
      : crossValidateTrace({
          trace: normalizeTrace(options.trace, {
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
    findings: report.findings,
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
    collected,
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
  const limitations = uniqueSorted([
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

  return {
    schemaVersion: 1,
    engine: "cj-insight",
    sourceHash: internals.resolved.sourceHash ?? null,
    verbs: INSIGHT_VERBS,
    capabilities,
    model: {
      functions: report.functions,
      cpg: cpg
        ? {
            stats: cpg.stats,
            complete: cpg.complete,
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
      constraints: solved.stats,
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
          }
        : null,
    },
    insights,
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
    complete: judgement.complete && report.complete,
    errors: report.errors,
    limitations,
  };
}

/**
 * `insight` 需要完整静态证据；显式传入的层集合会被补齐，而不是让上游
 * 缺失悄悄变成“没有发现”。
 *
 * @param {string[] | Record<string, boolean> | undefined} value
 * @returns {string[] | Record<string, boolean> | undefined}
 */
function resolveInsightAnalyses(value) {
  if (value == null) {
    return value;
  }

  if (Array.isArray(value)) {
    return [...new Set([...value, ...REQUIRED_ANALYSES])];
  }

  if (typeof value === "object") {
    const result = { ...value };

    for (const id of REQUIRED_ANALYSES) {
      result[id] = true;
    }

    return result;
  }

  return value;
}

/* ------------------------------------------------------------------ */
/* 洞察构造                                                            */
/* ------------------------------------------------------------------ */

/**
 * @param {object} report
 * @param {object | null} cpg
 * @returns {object[]}
 */
function insightsFromFindings(report, cpg) {
  const index = cpgNodeIndex(cpg);

  return (report.findings ?? []).map((finding) => {
    const code = String(finding.code ?? "analysis-finding");
    const cfgId = Number.isInteger(finding.cfgId) ? finding.cfgId : null;
    const nodeId = Number.isInteger(finding.nodeId)
      ? finding.nodeId
      : Number.isInteger(finding.sink?.nodeId)
        ? finding.sink.nodeId
        : null;
    const evidence = [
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

    return {
      code,
      verb: verbOfFinding(code),
      severity: severityOfFinding(code),
      confidence: finding.confidence ?? confidenceOfVerdict(code, report),
      verdict: verdictOfFinding(code, report),
      title: titleOfFinding(code),
      explanation: explainFinding(finding, code, report, slice),
      location: locationOf(finding, cfgId, nodeId),
      subject: {
        bindingKey: finding.bindingKey ?? finding.sink?.bindingKey ?? null,
        accessPath: finding.source?.accessPath ?? finding.sink?.name ?? null,
      },
      evidence,
      contradictory: isContradictory(code),
    };
  });
}

/**
 * @param {object} cfa
 * @returns {object[]}
 */
function insightsFromControlFlow(cfa) {
  const insights = [];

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

/**
 * @param {object} types
 * @returns {object[]}
 */
function insightsFromTypes(types) {
  return (types.diagnostics ?? []).map((diagnostic) => ({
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
}

/**
 * @param {object} patterns
 * @returns {object[]}
 */
function insightsFromPatterns(patterns) {
  return (patterns.findings ?? []).map((finding) => ({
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
}

/**
 * @param {object} trace
 * @returns {object[]}
 */
function insightsFromTrace(trace) {
  return (trace.findings ?? []).map((finding) => ({
    code: finding.code,
    verb: "verify",
    severity: finding.severity,
    confidence: "medium",
    verdict:
      finding.code === "trace/value-contradiction"
        ? "inconclusive"
        : "probable",
    title: traceTitle(finding.code),
    explanation: finding.message,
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
    contradictory: finding.code === "trace/value-contradiction",
  }));
}

/**
 * @param {string} code
 * @returns {string}
 */
function patternTitle(code) {
  const titles = {
    "pattern/dynamic-code": "Dynamic code construct",
    "pattern/prototype-mutation": "Prototype mutation",
    "pattern/reflective-mutation": "Reflective object mutation",
    "pattern/dangerous-call": "Dangerous host call",
    "pattern/regex-dos": "Potential ReDoS pattern",
    "pattern/debugger": "Debugger statement",
    "pattern/empty-catch": "Empty catch block",
  };

  return titles[code] ?? "Static pattern";
}

/**
 * @param {string} code
 * @returns {string}
 */
function traceTitle(code) {
  const titles = {
    "trace/call-unmatched": "Runtime call has no static site",
    "trace/call-ambiguous": "Runtime call matches multiple static sites",
    "trace/value-contradiction": "Runtime type contradicts static type",
    "trace/taint-unexplained": "Runtime taint is unexplained",
  };

  return titles[code] ?? "Trace finding";
}

/**
 * @param {object} collected
 * @param {object} solved
 * @returns {object[]}
 */
function insightsFromConstraints(collected, solved) {
  const insights = [];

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
    });
  }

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
    });
  }

  if (collected.truncated && insights.length === 0) {
    insights.push({
      code: "constraint-budget",
      verb: "verify",
      severity: "info",
      confidence: "low",
      verdict: "inconclusive",
      title: "Constraint budget exhausted",
      explanation:
        "The constraint system was truncated; deductions and contradictions are partial.",
      location: {
        cfgId: null,
        nodeId: null,
        functionName: null,
        line: null,
      },
      subject: { bindingKey: null, accessPath: null },
      evidence: [{ kind: "constraint", ref: "budget", detail: null }],
      contradictory: false,
    });
  }

  return insights;
}

/**
 * @param {object | null} ir
 * @returns {object[]}
 */
function insightsFromDynamicCode(ir) {
  const insights = [];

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

/**
 * @param {object} report
 * @returns {object[]}
 */
function insightsFromCpg(report) {
  const cpg = report.cpg ?? null;

  if (!cpg) {
    return [];
  }

  const insights = (cpg.diagnostics ?? []).slice(0, 20).map((diagnostic) => ({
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
      { kind: "cpg", ref: diagnostic.code, detail: diagnostic.message ?? null },
    ],
    contradictory: true,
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
    });
  }

  return insights;
}

/* ------------------------------------------------------------------ */
/* 切片、去重与裁决                                                    */
/* ------------------------------------------------------------------ */

/**
 * @param {object | null} cpg
 * @returns {Map<string, string>}
 */
function cpgNodeIndex(cpg) {
  const index = new Map();

  for (const node of cpg?.nodes ?? []) {
    if (node.type === "CfgNode") {
      index.set(`${node.cfgId}:${node.nodeId}`, node.id);
    }
  }

  return index;
}

/**
 * @param {object | null} cpg
 * @param {Map<string, string>} index
 * @param {number | null} cfgId
 * @param {number | null} nodeId
 * @returns {object | null}
 */
function sliceOf(cpg, index, cfgId, nodeId) {
  if (!cpg || cfgId == null || nodeId == null) {
    return null;
  }

  const cpgId = index.get(`${cfgId}:${nodeId}`);

  return cpgId ? cpgBackwardSlice(cpg, cpgId, { maxNodes: 200 }) : null;
}

/**
 * @param {object[]} insights
 * @returns {object[]}
 */
function mergeInsights(insights) {
  const merged = new Map();

  for (const insight of insights) {
    const key = [
      insight.code,
      insight.location.cfgId ?? "",
      insight.location.nodeId ?? "",
      insight.subject?.bindingKey ?? "",
    ].join("|");
    const existing = merged.get(key);

    merged.set(key, existing ? mergePair(existing, insight) : insight);
  }

  return [...merged.values()]
    .sort(compareInsights)
    .map((insight, index) => ({ id: `insight/${index + 1}`, ...insight }));
}

/**
 * @param {object} left
 * @param {object} right
 * @returns {object}
 */
function mergePair(left, right) {
  const winner =
    (SEVERITY_RANK[right.severity] ?? 0) > (SEVERITY_RANK[left.severity] ?? 0)
      ? right
      : left;

  return {
    ...winner,
    severity:
      (SEVERITY_RANK[left.severity] ?? 0) >=
      (SEVERITY_RANK[right.severity] ?? 0)
        ? left.severity
        : right.severity,
    verdict:
      (VERDICT_RANK[left.verdict] ?? 0) <= (VERDICT_RANK[right.verdict] ?? 0)
        ? left.verdict
        : right.verdict,
    contradictory: left.contradictory || right.contradictory,
    evidence: dedupeEvidence([...left.evidence, ...right.evidence]),
  };
}

/**
 * @param {object[]} evidence
 * @returns {object[]}
 */
function dedupeEvidence(evidence) {
  const seen = new Set();
  const result = [];

  for (const entry of evidence) {
    const key = `${entry.kind}|${String(entry.ref)}|${String(entry.detail ?? "")}`;

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    result.push(entry);
  }

  return result.sort(
    (left, right) =>
      compareText(left.kind, right.kind) ||
      compareText(String(left.ref), String(right.ref))
  );
}

/**
 * @param {object[]} insights
 * @param {object} context
 * @returns {object}
 */
function judgeInsights(insights, context) {
  const counts = {
    insights: insights.length,
    confirmed: 0,
    probable: 0,
    inconclusive: 0,
    refuted: 0,
    error: 0,
    warning: 0,
    info: 0,
  };

  for (const insight of insights) {
    counts[insight.verdict] = (counts[insight.verdict] ?? 0) + 1;
    counts[insight.severity] = (counts[insight.severity] ?? 0) + 1;
  }

  const contradictory = insights.some((insight) => insight.contradictory);
  const reasons = [];
  const { report, cfa, types, solved, probePlan, patterns, fuzz, trace } =
    context;

  if (!report.complete) {
    reasons.push("analysis-report-incomplete");
  }

  if (!cfa.complete) {
    reasons.push("control-flow-analysis-incomplete");
  }

  if (!types.complete) {
    reasons.push("type-system-incomplete");
  }

  if (!solved.complete) {
    reasons.push("constraint-solving-incomplete");
  }

  if (!probePlan.complete) {
    reasons.push("probe-plan-incomplete");
  }

  if (!patterns.complete) {
    reasons.push("pattern-scan-incomplete");
  }

  if (!fuzz.complete) {
    reasons.push("fuzz-campaign-incomplete");
  }

  if (trace && !trace.complete) {
    reasons.push("runtime-trace-incomplete");
  }

  if (contradictory) {
    reasons.push("cross-layer-contradiction");
  }

  const degraded = reasons.some(
    (reason) => reason !== "cross-layer-contradiction"
  );
  const assessment = contradictory
    ? "contradictory"
    : degraded
      ? "degraded"
      : "sound-within-bounds";

  return {
    assessment,
    risk: counts.error > 0 ? "high" : counts.warning > 0 ? "medium" : "low",
    counts,
    complete: !contradictory && !degraded,
    reasons: reasons.sort(compareText),
  };
}

/**
 * @param {object} context
 * @returns {object[]}
 */
function summarizeCapabilities(context) {
  const states = new Map([
    ["model/program-ir", { available: true, complete: true }],
    [
      "model/cpg",
      context.cpg
        ? { available: true, complete: context.cpg.complete === true }
        : { available: false, complete: null },
    ],
    [
      "explore/control-flow",
      { available: true, complete: context.cfa.complete },
    ],
    [
      "explore/call-graph",
      context.report.callgraph
        ? {
            available: true,
            complete: context.report.callgraph.complete === true,
          }
        : { available: false, complete: null },
    ],
    [
      "explore/slicing",
      context.cpg
        ? { available: true, complete: context.cpg.complete === true }
        : { available: false, complete: null },
    ],
    ["analyze/data-flow", stateOf(context.report.dataflow)],
    ["analyze/abstract-interpretation", stateOf(context.report.abstract)],
    ["analyze/symbolic-execution", stateOf(context.report.symbolic)],
    [
      "analyze/constraint-solving",
      { available: true, complete: context.solved.complete },
    ],
    [
      "analyze/type-effect",
      { available: true, complete: context.types.complete },
    ],
    ["analyze/taint", stateOf(context.report.taint)],
    ["mine/patterns", { available: true, complete: context.patterns.complete }],
    [
      "verify/cross-layer",
      context.report.hybrid
        ? {
            available: true,
            complete: context.report.hybrid.complete === true,
          }
        : { available: true, complete: true },
    ],
    [
      "investigate/dynamic-trace",
      context.trace
        ? { available: true, complete: context.trace.complete === true }
        : stateOf(context.report.dynamic),
    ],
    [
      "investigate/dynamic-taint",
      context.trace
        ? { available: true, complete: context.trace.taint.complete === true }
        : stateOf(context.report.dynamic),
    ],
    [
      "investigate/instrumentation-plan",
      { available: true, complete: context.probePlan.complete },
    ],
    [
      "investigate/fuzz-plan",
      { available: true, complete: context.fuzz.complete === true },
    ],
    [
      "investigate/concolic",
      { available: true, complete: context.fuzz.complete === true },
    ],
    [
      "verify/runtime-evidence",
      context.trace
        ? { available: true, complete: context.trace.complete === true }
        : stateOf(context.report.dynamic),
    ],
    [
      "deduce/constraints",
      { available: true, complete: context.solved.complete },
    ],
    ["deduce/evidence", { available: true, complete: true }],
    ["judge/verdict", { available: true, complete: true }],
  ]);

  return INSIGHT_CAPABILITIES.map((capability) => {
    const state = states.get(capability.id) ?? {
      available: true,
      complete: null,
    };

    return {
      id: capability.id,
      verb: capability.verb,
      question: capability.question,
      status: capability.status,
      available: state.available,
      complete: state.complete,
    };
  });
}

/**
 * @param {object | null | undefined} layer
 * @returns {{ available: boolean, complete: boolean | null }}
 */
function stateOf(layer) {
  if (!layer) {
    return { available: false, complete: null };
  }

  return { available: true, complete: layer.complete === true };
}

/* ------------------------------------------------------------------ */
/* 解释与分类                                                          */
/* ------------------------------------------------------------------ */

/**
 * @param {object} finding
 * @param {string} code
 * @param {object} report
 * @param {object | null} slice
 * @returns {string}
 */
function explainFinding(finding, code, report, slice) {
  switch (code) {
    case "tainted-flow": {
      const complete = report.taint?.complete === true ? "complete" : "partial";

      return `Tainted value from ${finding.source?.accessPath ?? "a source"} reaches sink ${finding.sink?.name ?? "a sink"}; the static taint result is ${complete}.${slice ? ` The may backward slice contains ${slice.nodes.length} node(s).` : ""}`;
    }

    case "constant-branch": {
      return `Literal test is always ${finding.truthiness}; the other branch is unreachable.`;
    }

    case "infeasible-branch": {
      return `Abstract state proves the test is always ${finding.truthiness}; the other branch is unreachable within the model.`;
    }

    case "pruned-branch": {
      return `Symbolic execution pruned the ${finding.taken ?? "unknown"} direction (${finding.reason ?? "no reason"}); this is evidence, not an edit permission.`;
    }

    case "possibly-dead-definition": {
      return `Definition ${finding.bindingKey ?? finding.accessPath ?? ""} has no modeled use; this is a hint, not a deletion proof.`;
    }

    case "unreachable-node": {
      return "The CFG node is unreachable in the modeled control flow.";
    }

    case "layer-disagreement": {
      return "Abstract interpretation and symbolic execution prove opposite branch directions; the model is unsound and must be refined.";
    }

    case "dynamic-contradiction": {
      return "Runtime observation contradicts the static proof; the static model must be refined.";
    }

    case "dynamic-taint-unexplained": {
      return "A runtime taint event has no matching static finding; this is uncovered static behavior, not a refutation.";
    }

    case "concolic-disagreement": {
      return "The concolic path disagrees with observed branches; concrete or symbolic semantics differ.";
    }

    default: {
      return String(finding.message ?? code);
    }
  }
}

/**
 * @param {string} code
 * @returns {string}
 */
function verbOfFinding(code) {
  if (code === "layer-disagreement" || code.startsWith("dynamic-")) {
    return "verify";
  }

  if (code === "tainted-flow") {
    return "analyze";
  }

  return "mine";
}

/**
 * @param {string} code
 * @returns {"info" | "warning" | "error"}
 */
function severityOfFinding(code) {
  if (
    code === "layer-disagreement" ||
    code === "dynamic-contradiction" ||
    code === "concolic-disagreement"
  ) {
    return "error";
  }

  if (code === "tainted-flow" || code === "dynamic-taint-unexplained") {
    return "warning";
  }

  return "info";
}

/**
 * @param {string} code
 * @param {object} report
 * @returns {string}
 */
function verdictOfFinding(code, report) {
  if (code === "tainted-flow") {
    return report.taint?.complete === true ? "confirmed" : "probable";
  }

  if (code === "constant-branch" || code === "dynamic-contradiction") {
    return "confirmed";
  }

  if (code === "layer-disagreement" || code === "concolic-disagreement") {
    return "inconclusive";
  }

  if (code === "dynamic-taint-unexplained") {
    return "inconclusive";
  }

  return "probable";
}

/**
 * @param {string} code
 * @param {object} report
 * @returns {string}
 */
function confidenceOfVerdict(code, report) {
  if (code === "tainted-flow" && report.taint?.complete === true) {
    return "high";
  }

  if (code === "constant-branch" || code === "dynamic-contradiction") {
    return "high";
  }

  return "medium";
}

/**
 * @param {string} code
 * @returns {string}
 */
function titleOfFinding(code) {
  const titles = {
    "tainted-flow": "Tainted flow reaches a sink",
    "constant-branch": "Constant branch",
    "infeasible-branch": "Infeasible branch",
    "pruned-branch": "Symbolically pruned branch",
    "possibly-dead-definition": "Possibly dead definition",
    "unreachable-node": "Unreachable CFG node",
    "layer-disagreement": "Static layers disagree",
    "dynamic-contradiction": "Runtime contradicts static proof",
    "dynamic-taint-unexplained": "Runtime taint is unexplained",
    "concolic-disagreement": "Concolic path disagrees with runtime",
  };

  return titles[code] ?? "Analysis finding";
}

/**
 * @param {string} code
 * @returns {boolean}
 */
function isContradictory(code) {
  return (
    code === "layer-disagreement" ||
    code === "dynamic-contradiction" ||
    code === "concolic-disagreement" ||
    code === "cpg-structure"
  );
}

/**
 * @param {object} finding
 * @param {number | null} cfgId
 * @param {number | null} nodeId
 * @returns {object}
 */
function locationOf(finding, cfgId, nodeId) {
  return {
    cfgId,
    nodeId,
    functionName: finding.functionName ?? null,
    line: finding.line ?? finding.loc?.start?.line ?? null,
  };
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function describeValue(value) {
  if (typeof value === "object" && value !== null) {
    return JSON.stringify(value);
  }

  return String(value);
}

/**
 * @param {object} left
 * @param {object} right
 * @returns {number}
 */
function compareInsights(left, right) {
  return (
    (SEVERITY_RANK[right.severity] ?? 0) -
      (SEVERITY_RANK[left.severity] ?? 0) ||
    (VERDICT_RANK[right.verdict] ?? 0) - (VERDICT_RANK[left.verdict] ?? 0) ||
    (left.location.cfgId ?? -1) - (right.location.cfgId ?? -1) ||
    (left.location.nodeId ?? -1) - (right.location.nodeId ?? -1) ||
    compareText(left.code, right.code)
  );
}
