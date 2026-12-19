import type { AnalysisFinding } from "./analysis-types.js";
import { compareText } from "./cpg-graph.js";
import type {
  BackwardSlice,
  Insight,
  InsightConfidence,
  InsightCounts,
  InsightEvidence,
  InsightJudgement,
  InsightSeverity,
  InsightVerdict,
  InvestigationReport,
  JudgementContext,
  InsightProvenance,
} from "./insight-types.js";

const SEVERITY_RANK: Readonly<Record<InsightSeverity, number>> = {
  info: 1,
  warning: 2,
  error: 3,
};
const VERDICT_RANK: Readonly<Record<InsightVerdict, number>> = {
  refuted: 1,
  inconclusive: 2,
  probable: 3,
  confirmed: 4,
};
const CONFIDENCE_RANK: Readonly<Record<InsightConfidence, number>> = {
  low: 1,
  medium: 2,
  high: 3,
};
const KNOWN_VERDICTS: ReadonlySet<string> = new Set(Object.keys(VERDICT_RANK));
const KNOWN_SEVERITIES: ReadonlySet<string> = new Set(
  Object.keys(SEVERITY_RANK)
);

function rankOf(
  ranks: Readonly<Record<string, number>>,
  key: string | null | undefined
) {
  return key != null && Object.hasOwn(ranks, key) ? (ranks[key] ?? 0) : 0;
}

/**
 * @param {object[]} insights
 * @returns {object[]}
 */
export function mergeInsights(insights: readonly Insight[]) {
  const merged = new Map<string, Insight>();

  for (const insight of insights) {
    if (!insight || typeof insight !== "object") {
      continue;
    }

    const key = JSON.stringify([
      insight.code,
      insight.location?.cfgId ?? null,
      insight.location?.nodeId ?? null,
      insight.subject?.bindingKey ?? null,
    ]);
    const existing = merged.get(key);

    merged.set(key, existing ? mergePair(existing, insight) : insight);
  }

  return [...merged.values()]
    .sort(compareInsights)
    .map((insight, index) => ({ id: `insight/${index + 1}`, ...insight }));
}

function mergePair(left: Insight, right: Insight) {
  const leftSeverity = rankOf(SEVERITY_RANK, left.severity);
  const rightSeverity = rankOf(SEVERITY_RANK, right.severity);
  const winner =
    rightSeverity === leftSeverity
      ? compareMergeIdentity(left, right) <= 0
        ? left
        : right
      : rightSeverity > leftSeverity
        ? right
        : left;
  const leftVerdictRank = rankOf(VERDICT_RANK, left.verdict);
  const rightVerdictRank = rankOf(VERDICT_RANK, right.verdict);
  const confidence =
    rankOf(CONFIDENCE_RANK, left.confidence) <=
    rankOf(CONFIDENCE_RANK, right.confidence)
      ? left.confidence
      : right.confidence;

  const leftEvidence = Array.isArray(left.evidence) ? left.evidence : [];
  const rightEvidence = Array.isArray(right.evidence) ? right.evidence : [];
  const provenance = mergeProvenance(left.provenance, right.provenance);

  return {
    ...winner,
    severity: leftSeverity >= rightSeverity ? left.severity : right.severity,
    verdict: leftVerdictRank <= rightVerdictRank ? left.verdict : right.verdict,
    confidence,
    contradictory: left.contradictory === true || right.contradictory === true,
    evidence: dedupeEvidence([...leftEvidence, ...rightEvidence]),
    ...(provenance ? { provenance } : {}),
  };
}

function mergeProvenance(
  left: InsightProvenance | undefined,
  right: InsightProvenance | undefined
) {
  if (!left && !right) {
    return null;
  }

  const entries = [left, right].filter(
    (entry): entry is InsightProvenance => entry != null
  );
  const binding = entries.some((entry) => entry.binding === "unbound")
    ? "unbound"
    : entries.some((entry) => entry.binding === "bound")
      ? "bound"
      : "not-applicable";
  const merged: InsightProvenance = {
    sources: [...new Set(entries.flatMap((entry) => entry.sources))].sort(
      compareText
    ),
    binding,
    truncated: entries.some((entry) => entry.truncated),
    conflicts: [...new Set(entries.flatMap((entry) => entry.conflicts))].sort(
      compareText
    ),
  };

  return merged;
}

function compareMergeIdentity(left: Insight, right: Insight) {
  return (
    compareText(left.title ?? "", right.title ?? "") ||
    compareText(left.explanation ?? "", right.explanation ?? "") ||
    compareText(left.verdict ?? "", right.verdict ?? "") ||
    compareText(left.confidence ?? "", right.confidence ?? "")
  );
}

function dedupeEvidence(evidence: readonly InsightEvidence[]) {
  const seen = new Set<string>();
  const result: InsightEvidence[] = [];

  for (const entry of evidence) {
    if (!entry || typeof entry !== "object") {
      continue;
    }

    const key = JSON.stringify([
      entry.kind,
      String(entry.ref),
      entry.detail ?? null,
    ]);

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    result.push(entry);
  }

  return result.sort(
    (left, right) =>
      compareText(left.kind, right.kind) ||
      compareText(String(left.ref), String(right.ref)) ||
      compareText(left.detail ?? "", right.detail ?? "")
  );
}

/**
 * @param {object[]} insights
 * @param {object} context
 * @returns {object}
 */
export function judgeInsights(
  insights: readonly Insight[],
  context: JudgementContext
) {
  const counts: InsightCounts = {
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
    if (!insight || typeof insight !== "object") {
      continue;
    }

    if (KNOWN_VERDICTS.has(insight.verdict)) {
      counts[insight.verdict] = (counts[insight.verdict] ?? 0) + 1;
    }

    if (KNOWN_SEVERITIES.has(insight.severity)) {
      counts[insight.severity] = (counts[insight.severity] ?? 0) + 1;
    }
  }

  const contradictory = insights.some(
    (insight) => insight?.contradictory === true
  );
  const reasons = [];
  const report = context?.report;
  const cfa = context?.cfa;
  const types = context?.types;
  const solved = context?.solved;
  const probePlan = context?.probePlan;
  const patterns = context?.patterns;
  const fuzz = context?.fuzz;
  const trace = context?.trace;

  if (report?.complete !== true) {
    reasons.push("analysis-report-incomplete");
  }

  if (cfa?.complete !== true) {
    reasons.push("control-flow-analysis-incomplete");
  }

  if (types?.complete !== true) {
    reasons.push("type-system-incomplete");
  }

  if (solved?.complete !== true) {
    reasons.push("constraint-solving-incomplete");
  }

  if (probePlan?.complete !== true) {
    reasons.push("probe-plan-incomplete");
  }

  if (patterns?.complete !== true) {
    reasons.push("pattern-scan-incomplete");
  }

  if (fuzz?.complete !== true) {
    reasons.push("fuzz-campaign-incomplete");
  }

  if (trace != null && trace.complete !== true) {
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

  const risk =
    counts.error > 0
      ? "high"
      : counts.warning > 0 || contradictory || degraded || reasons.length > 0
        ? "medium"
        : "low";

  return {
    assessment,
    state: contradictory ? "contradictory" : degraded ? "degraded" : "complete",
    risk,
    counts,
    complete: !contradictory && !degraded,
    reasons: reasons.sort(compareText),
  } satisfies InsightJudgement;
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
export function explainFinding(
  finding: AnalysisFinding,
  code: string,
  report: InvestigationReport,
  slice: BackwardSlice | null
) {
  switch (code) {
    case "tainted-flow": {
      const complete =
        report?.taint?.complete === true ? "complete" : "partial";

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
export function verbOfFinding(code: string) {
  if (code === "layer-disagreement" || code.startsWith("dynamic-")) {
    return "verify";
  }

  if (code === "tainted-flow") {
    return "analyze";
  }

  return "mine";
}

/** Classify a finding code into a stable insight severity. */
type SeverityClassifier = (code: string) => InsightSeverity;

/** Classify a finding code into a stable insight severity. */
export const severityOfFinding: SeverityClassifier = (code) => {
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
};

/** Classify a finding code into a stable insight verdict. */
type VerdictClassifier = (
  code: string,
  report: InvestigationReport
) => InsightVerdict;

/** Classify a finding code into a stable insight verdict. */
export const verdictOfFinding: VerdictClassifier = (code, report) => {
  if (code === "tainted-flow") {
    return report?.taint?.complete === true ? "confirmed" : "probable";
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
};

/** Classify a finding code into a stable insight confidence. */
type ConfidenceClassifier = (
  code: string,
  report: InvestigationReport
) => InsightConfidence;

/** Classify a finding code into a stable insight confidence. */
export const confidenceOfVerdict: ConfidenceClassifier = (code, report) => {
  if (code === "tainted-flow" && report?.taint?.complete === true) {
    return "high";
  }

  if (code === "constant-branch" || code === "dynamic-contradiction") {
    return "high";
  }

  return "medium";
};

/**
 * @param {string} code
 * @returns {string}
 */
export function titleOfFinding(code: string) {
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

  const title = Reflect.get(titles, code);
  return typeof title === "string" ? title : "Analysis finding";
}

/**
 * @param {string} code
 * @returns {boolean}
 */
export function isContradictory(code: string) {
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
export function locationOf(
  finding: AnalysisFinding,
  cfgId: number | null,
  nodeId: number | null
) {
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
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- deduction values are intentionally open
export function describeValue(value: unknown) {
  if (typeof value === "object" && value !== null) {
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return "[unserializable]";
    }
  }

  return String(value);
}

function compareInsights(left: Insight, right: Insight) {
  return (
    rankOf(SEVERITY_RANK, right.severity) -
      rankOf(SEVERITY_RANK, left.severity) ||
    rankOf(VERDICT_RANK, right.verdict) - rankOf(VERDICT_RANK, left.verdict) ||
    (left.location?.cfgId ?? -1) - (right.location?.cfgId ?? -1) ||
    (left.location?.nodeId ?? -1) - (right.location?.nodeId ?? -1) ||
    compareText(left.code ?? "", right.code ?? "") ||
    compareText(
      left.subject?.bindingKey ?? "",
      right.subject?.bindingKey ?? ""
    ) ||
    compareText(
      left.subject?.accessPath ?? "",
      right.subject?.accessPath ?? ""
    ) ||
    compareText(
      left.location?.functionName ?? "",
      right.location?.functionName ?? ""
    ) ||
    (left.location?.line ?? -1) - (right.location?.line ?? -1) ||
    compareText(left.title ?? "", right.title ?? "") ||
    compareText(left.explanation ?? "", right.explanation ?? "")
  );
}
