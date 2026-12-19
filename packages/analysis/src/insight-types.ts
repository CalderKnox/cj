import type {
  AnalysisError,
  AnalysisFinding,
  AnalysisInput,
  AnalysisInternals,
  RunAnalysisOptions,
} from "./analysis-types.js";
import type { analyzeControlFlow } from "./cfa.js";
import type { collectConstraints, solveConstraints } from "./constraints.js";
import type { cpgBackwardSlice } from "./cpg-query.js";
import type { createFuzzCampaign } from "./fuzz.js";
import type { runAnalysis } from "./index.js";
import type {
  CapabilityContext,
  CapabilitySummary,
  InsightVerb,
} from "./insight-taxonomy.js";
import type { buildUnderstanding } from "./insight-understanding.js";
import type { PatternScanResult } from "./patterns.js";
import type { createProbePlan } from "./probe-plan.js";
import type {
  AnalysisProvenance,
  AnalysisState,
  BindingState,
  RunProvenance,
} from "./provenance.js";
import type { TraceCrossValidation, TraceRecord } from "./trace.js";
import type { inferTypes } from "./type-system.js";

/** Analysis report shape exposed by the orchestration layer. */
export type InvestigationReport = ReturnType<typeof runAnalysis>["report"];

/** Insight severity follows the public finding taxonomy. */
export type InsightSeverity = "info" | "warning" | "error";

/** Insight verdict records how strongly the evidence supports the statement. */
export type InsightVerdict =
  | "refuted"
  | "inconclusive"
  | "probable"
  | "confirmed";

/** Confidence is a coarse, stable evidence grade. */
export type InsightConfidence = "low" | "medium" | "high";

/** One evidence reference attached to an insight. */
export interface InsightEvidence {
  readonly kind: string;
  readonly ref: string | number;
  readonly detail: string | null;
}

/** Stable source / CFG location for an insight. */
export interface InsightLocation {
  readonly cfgId: number | null;
  readonly nodeId: number | null;
  readonly functionName: string | null;
  readonly line: number | null;
}

/** Stable subject identity for an insight. */
export interface InsightSubject {
  readonly bindingKey: string | null;
  readonly accessPath: string | null;
}

/** 单条洞察的来源证明（合并时保留）。 */
export interface InsightProvenance {
  readonly sources: readonly string[];
  readonly binding: BindingState;
  readonly truncated: boolean;
  readonly conflicts: readonly string[];
}

/** One interpreted insight emitted by the engine. */
export interface Insight {
  readonly id?: string;
  readonly code: string;
  readonly verb: string;
  readonly severity: InsightSeverity;
  readonly confidence: InsightConfidence;
  readonly verdict: InsightVerdict;
  readonly title: string;
  readonly explanation: string;
  readonly location: InsightLocation;
  readonly subject: InsightSubject;
  readonly evidence: InsightEvidence[];
  readonly contradictory: boolean;
  readonly provenance?: InsightProvenance;
}

/** Per-verdict and per-severity counts. */
export interface InsightCounts {
  insights: number;
  confirmed: number;
  probable: number;
  inconclusive: number;
  refuted: number;
  error: number;
  warning: number;
  info: number;
}

/** Final bounded judgement for one investigation. */
export interface InsightJudgement {
  readonly assessment: "sound-within-bounds" | "degraded" | "contradictory";
  readonly state: AnalysisState;
  readonly risk: "low" | "medium" | "high";
  readonly counts: InsightCounts;
  readonly complete: boolean;
  readonly reasons: string[];
}

/** Cross-layer synthesis for one CFG test node. */
export type BranchDirection = "true" | "false";
/** Feasibility reported by abstract interpretation. */
export type BranchVerdict = BranchDirection | "both" | "infeasible";

/** Evidence for one planned branch probe. */
export interface BranchInsight {
  readonly cfgId: number;
  readonly functionName: string | null;
  readonly nodeId: number;
  readonly line: number | null;
  readonly static: {
    readonly abstract: BranchVerdict | null;
    readonly constantPruned: readonly BranchDirection[];
    readonly pathPruned: readonly BranchDirection[];
  };
  readonly dynamic: {
    readonly observed: readonly BranchDirection[];
    readonly trusted: boolean;
  };
  readonly status: "supported" | "contradictory" | "unresolved";
  readonly confidence: "low" | "medium" | "high";
  readonly probeId: string;
  readonly nextCheck: string;
  readonly evidence: readonly string[];
  readonly limitations: readonly string[];
}

/** Read-only projection built from the same analysis run. */
export type InsightUnderstanding = ReturnType<typeof buildUnderstanding>;

/** Public `insight` tuning object. */
export interface InsightTuningOptions {
  readonly cpg?: boolean;
  readonly maxConstraints?: number;
  readonly maxDeductions?: number;
  readonly maxProbes?: number;
  readonly maxSeeds?: number;
  readonly maxFuzzCases?: number;
  readonly maxOrigins?: number;
  readonly branches?: boolean;
  readonly understanding?: boolean;
  readonly includeReport?: boolean;
  readonly mlir?: boolean;
}

/** Public options for the investigate facade. */
export interface InvestigateOptions extends RunAnalysisOptions {
  readonly trace?: TraceRecord | null;
  readonly insight?: InsightTuningOptions;
}

/** Keys accepted by the bounded insight budget. */
export type InsightBudgetKey =
  | "maxConstraints"
  | "maxDeductions"
  | "maxProbes"
  | "maxSeeds"
  | "maxOrigins"
  | "maxFuzzCases";

/** Control-flow analysis result. */
export type CFAResult = ReturnType<typeof analyzeControlFlow>;
/** Type and effect system result. */
export type TypeSystemResult = ReturnType<typeof inferTypes>;
/** Collected constraint set. */
export type ConstraintCollection = ReturnType<typeof collectConstraints>;
/** Solved constraint facts. */
export type ConstraintSolution = ReturnType<typeof solveConstraints>;
/** Probe, seed and fuzz plan. */
export type ProbePlanResult = ReturnType<typeof createProbePlan>;
/** Static pattern scan result. */
export type PatternResult = PatternScanResult;
/** Deterministic fuzz campaign. */
export type FuzzResult = ReturnType<typeof createFuzzCampaign>;
/** Runtime trace cross-validation result. */
export type TraceReport = TraceCrossValidation;
/** CPG backward slice. */
export type BackwardSlice = ReturnType<typeof cpgBackwardSlice>;
/** CPG view retained by the analysis internals. */
export type CpgReportView = NonNullable<AnalysisInternals["cpg"]>;
/** Map from CFG coordinate to stable CPG node id. */
export type CpgNodeIndex = Map<string, string>;

/** Inputs that determine the final cross-layer judgement. */
export interface JudgementContext {
  readonly report: InvestigationReport;
  readonly cfa: CFAResult;
  readonly types: TypeSystemResult;
  readonly solved: ConstraintSolution;
  readonly probePlan: ProbePlanResult;
  readonly patterns: PatternResult;
  readonly fuzz: FuzzResult;
  readonly trace: TraceReport | null;
}

/** Model summary included in the investigation result. */
export interface InsightModel {
  readonly functions: InvestigationReport["functions"];
  readonly cpg: {
    readonly stats: CpgReportView["stats"];
    readonly complete: boolean;
    readonly state: AnalysisState;
    readonly sourceHash: string | null;
    readonly provenance: AnalysisProvenance;
    readonly structureComplete: boolean;
    readonly callComplete: boolean;
    readonly dugComplete: boolean;
    readonly cdgComplete: boolean | null;
    readonly truncated: boolean;
  } | null;
  readonly mlir: string | null;
  readonly controlFlow: {
    readonly stats: CFAResult["stats"];
    readonly calls: CFAResult["calls"];
  };
  readonly types: {
    readonly stats: TypeSystemResult["stats"];
    readonly complete: boolean;
  };
  readonly constraints: ConstraintSolution["stats"] & {
    readonly state: AnalysisState;
  };
  readonly patterns: {
    readonly stats: PatternResult["stats"];
    readonly complete: boolean;
  };
  readonly fuzz: {
    readonly strategy: FuzzResult["strategy"];
    readonly cases: number;
    readonly coverage: FuzzResult["coverage"];
    readonly complete: boolean;
  };
  readonly trace: {
    readonly calls: TraceReport["calls"];
    readonly values: TraceReport["values"];
    readonly taint: TraceReport["taint"];
    readonly complete: boolean;
    readonly state: AnalysisState;
    readonly sourceHash: string | null;
    readonly bound: boolean;
    readonly truncated: boolean;
    readonly provenance: AnalysisProvenance;
  } | null;
}

/** Stable, JSON-safe investigation output. */
export interface InvestigationResult {
  readonly schemaVersion: 1;
  readonly engine: "cj-insight";
  readonly sourceHash: string | null;
  readonly verbs: readonly InsightVerb[];
  readonly capabilities: CapabilitySummary[];
  readonly model: InsightModel;
  readonly branches?: BranchInsight[];
  readonly understanding?: InsightUnderstanding;
  readonly insights: Insight[];
  readonly probePlan: ProbePlanResult;
  readonly fuzz: FuzzResult;
  readonly trace?: TraceReport;
  readonly deductions: ConstraintSolution["deductions"];
  readonly contradictions: ConstraintSolution["contradictions"];
  readonly judgement: InsightJudgement;
  readonly analysis: {
    readonly complete: boolean;
    readonly analyses: readonly string[];
    readonly findings: number;
    readonly limitations: number;
  };
  readonly report?: InvestigationReport;
  readonly complete: boolean;
  readonly state: AnalysisState;
  readonly provenance: RunProvenance;
  readonly errors: readonly AnalysisError[];
  readonly limitations: string[];
}

/** Anything that can supply a finding to the insight projector. */
export type InsightFinding = AnalysisFinding;

/** Re-exported context keeps classifier signatures concise. */
export type CapabilitySummaryContext = CapabilityContext;

/** Public callable contract. */
export type Investigate = (
  input: AnalysisInput,
  options?: InvestigateOptions
) => InvestigationResult;
