import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

import type { runAbstractInterpretation } from "./abstract-interpretation.js";
import type { buildCallGraph } from "./callgraph.js";
import type { buildProgramCFG } from "./cfg.js";
import type { BuildCPGOptions, CPGResult } from "./cpg.js";
import type { crossValidateBranches } from "./cross-validate.js";
import type { buildDataFlow } from "./dataflow.js";
import type {
  DynamicObservationInput,
  DynamicValidationResult,
  NormalizedDynamicObservations,
} from "./dynamic.js";
import type { buildProgramIR } from "./ir.js";
import type { AnalysisProvenance, AnalysisState } from "./provenance.js";
import type { executeConcolically } from "./symbolic-concolic.js";
import type { executeSymbolically } from "./symbolic.js";
import type { TaintAnalysisOptions } from "./taint-types.js";
import type { analyzeTaint } from "./taint.js";

/** Inputs accepted by the public analysis facade. */
export type AnalysisInput = string | t.File | t.Program | NodePath<t.Program>;

/** Per-run analysis budgets after defaults and validation. */
export interface ResolvedAnalysisBudgets extends Readonly<
  Record<string, number | undefined>
> {
  maxPaths: number;
  maxSteps: number;
  maxLoopIterations: number;
  maxCalls: number;
  maxDynamicEvents: number;
  maxIterations?: number;
}

/** User-supplied positive-integer budget overrides. */
export interface AnalysisBudgetOverrides {
  maxPaths?: number;
  maxSteps?: number;
  maxLoopIterations?: number;
  maxCalls?: number;
  maxDynamicEvents?: number;
  maxIterations?: number;
}

/** Public options for one analysis run. */
export interface RunAnalysisOptions {
  readonly analyses?: readonly string[] | Readonly<Record<string, boolean>>;
  readonly budgets?: AnalysisBudgetOverrides;
  readonly sourceType?: "script" | "module" | "unambiguous";
  readonly parserPlugins?: readonly string[];
  readonly filename?: string;
  readonly taint?: TaintAnalysisOptions;
  readonly dynamic?: DynamicObservationInput;
  readonly cpg?: boolean | BuildCPGOptions;
  readonly sourceHash?: string | null;
}

/** Program context resolved from one supported input form. */
export interface ResolvedProgram {
  readonly ast: t.File | t.Program;
  readonly programPath: NodePath<t.Program>;
  readonly sourceType: t.Program["sourceType"] | null;
  readonly sourceHash: string | null;
}

/** Normalized analysis selection. */
export interface NormalizedAnalysisSelection {
  readonly ids: string[];
  readonly dynamicRequested: boolean;
}

/** Stable per-layer error record. */
export interface AnalysisError {
  readonly analysis: string;
  readonly code: string;
  readonly message: string;
}

/** Common finding fields consumed by orchestration and reporting. */
export interface AnalysisFinding {
  readonly code?: string;
  readonly layer?: string;
  readonly cfgId?: number;
  readonly functionName?: string | null;
  readonly nodeId?: number | null;
  readonly bindingKey?: string | null;
  readonly accessPath?: string | null;
  readonly confidence?: "low" | "medium" | "high";
  readonly severity?: string;
  readonly message?: string;
  readonly reason?: string;
  readonly truthiness?: string | null;
  readonly line?: number | null;
  readonly loc?: {
    readonly start?: {
      readonly line?: number | null;
    } | null;
  } | null;
  readonly source?: {
    readonly id?: string | number | null;
    readonly accessPath?: string | null;
  } | null;
  readonly sink?: {
    readonly name?: string | null;
    readonly nodeId?: number | null;
    readonly bindingKey?: string | null;
    readonly loc?: {
      readonly start?: {
        readonly line?: number | null;
      } | null;
    } | null;
  } | null;
  readonly taken?: "true" | "false";
}

/** Common limitation shape accepted by report normalization. */
export type AnalysisLimitation = string | { readonly code?: string };

/** Function-level dataflow report projection. */
export interface DataflowFunctionSummary {
  readonly cfgId: number;
  readonly kind: "program" | "function";
  readonly name: string | null;
  readonly definitions: number;
  readonly converged: boolean;
  readonly complete: boolean;
  readonly findings: AnalysisFinding[];
  readonly limitations: AnalysisLimitation[];
}

/** Function-level abstract-interpretation report projection. */
export interface AbstractFunctionSummary {
  readonly cfgId: number;
  readonly kind: "program" | "function";
  readonly name: string | null;
  readonly converged: boolean;
  readonly complete: boolean;
  readonly branchFeasibility: unknown;
  readonly findings: AnalysisFinding[];
  readonly limitations: AnalysisLimitation[];
}

/** Function-level symbolic-execution report projection. */
export interface SymbolicFunctionSummary {
  readonly cfgId: number;
  readonly kind: "program" | "function";
  readonly name: string | null;
  readonly paths: number;
  readonly infeasiblePaths: number;
  readonly prunedBranches: number;
  readonly truncated: boolean;
  readonly complete: boolean;
  readonly state: AnalysisState;
  readonly provenance: AnalysisProvenance;
  readonly findings: AnalysisFinding[];
  readonly limitations: AnalysisLimitation[];
}

/** Program-level taint report projection. */
export interface TaintFunctionSummary {
  readonly cfgId: number;
  readonly kind: "program" | "function";
  readonly name: string | null;
  readonly complete: boolean;
  readonly findings: AnalysisFinding[];
  readonly limitations: AnalysisLimitation[];
}

/** Program CFG build result. */
export type ProgramCFGResult = ReturnType<typeof buildProgramCFG>;
/** One function or Program CFG. */
export type ProgramCFG = ProgramCFGResult["program"];
/** Shared program IR projection. */
export type ProgramIR = ReturnType<typeof buildProgramIR>;
/** Stable call graph result. */
export type CallGraph = ReturnType<typeof buildCallGraph>;
/** Reaching-definition and liveness result. */
export type DataflowResult = ReturnType<typeof buildDataFlow>;
/** Abstract interpretation result. */
export type AbstractResult = ReturnType<typeof runAbstractInterpretation>;
/** Bounded symbolic execution result. */
export type SymbolicResult = ReturnType<typeof executeSymbolically>;
/** Program-level taint result. */
export type TaintResult = ReturnType<typeof analyzeTaint>;
/** Hybrid cross-validation result. */
export type HybridResult = ReturnType<typeof crossValidateBranches>;
/** Dynamic validation result. */
export type DynamicValidationReport = DynamicValidationResult;
/** Concrete-symbolic path result. */
export type ConcolicResult = ReturnType<typeof executeConcolically>;
/** Normalized dynamic observations. */
export type DynamicObservations = NormalizedDynamicObservations;

/** Taint call graph enriched with the CFG objects expected by that layer. */
export interface TaintCallGraph extends CallGraph {
  readonly functions: (CallGraph["functions"][number] & {
    readonly cfg: ProgramCFG | null;
  })[];
  readonly cfgs: ProgramCFG[];
}

/** Shared context for per-function layer execution. */
export interface FunctionAnalysesContext {
  readonly referencesById: ProgramIR["referencesById"];
  readonly nodeOwners: ReadonlyMap<number, ProgramCFG>;
  readonly budgets: ResolvedAnalysisBudgets;
  readonly errors: AnalysisError[];
  readonly sourceHash: string | null;
}

/** Aggregated outputs of per-function layers. */
export interface FunctionAnalysesResult {
  readonly dataflowFunctions: DataflowFunctionSummary[];
  readonly dataflowResults: Map<number, DataflowResult>;
  readonly abstractFunctions: AbstractFunctionSummary[];
  readonly symbolicFunctions: SymbolicFunctionSummary[];
  readonly abstractResults: Map<number, AbstractResult>;
  readonly symbolicResults: Map<number, SymbolicResult>;
  readonly findings: AnalysisFinding[];
  readonly limitations: AnalysisLimitation[];
}

/** Empty dynamic report used for fail-closed paths. */
export interface EmptyDynamicReport {
  readonly schemaVersion: 1;
  readonly observations: null;
  readonly functions: never[];
  readonly coverage: {
    readonly tests: 0;
    readonly observed: 0;
    readonly ratio: 0;
  };
  readonly compared: 0;
  readonly confirmed: 0;
  readonly refined: 0;
  readonly contradicted: 0;
  readonly unmatched: 0;
  readonly ambiguous: 0;
  readonly contradictions: never[];
  readonly taint: {
    readonly corroborated: 0;
    readonly dynamicOnly: 0;
    readonly unobservedStatic: 0;
    readonly findings: never[];
  };
  readonly concolic: {
    readonly functions: never[];
    readonly matched: 0;
    readonly disagreements: 0;
    readonly incomplete: 0;
    readonly findings: never[];
    readonly limitations: never[];
  };
  readonly findings: never[];
  readonly limitations: string[];
  readonly complete: false;
  readonly state: AnalysisState;
  readonly provenance: AnalysisProvenance;
}

/** Dynamic report, including fail-closed stubs. */
export type DynamicReport = DynamicValidationReport | EmptyDynamicReport;

/** Dynamic layer output consumed by the final report and internals. */
export interface DynamicLayerResult {
  readonly report: DynamicReport | null;
  readonly findings: AnalysisFinding[];
  readonly limitations: string[];
  readonly observations: DynamicObservations | null;
}

/** Inputs for one dynamic-layer projection. */
export interface DynamicLayerContext {
  readonly dynamicProvided: boolean;
  readonly dynamicRequested: boolean;
  readonly programCFG: ProgramCFGResult;
  readonly abstractResults: ReadonlyMap<number, AbstractResult>;
  readonly symbolicResults: ReadonlyMap<number, SymbolicResult>;
  readonly rawTaintFindings: readonly TaintResult["findings"][number][];
  readonly dynamic: DynamicObservationInput | undefined;
  readonly sourceHash: string | null;
  readonly budgets: ResolvedAnalysisBudgets;
  readonly errors: AnalysisError[];
}

/** Empty CPG report used when explicit CPG construction fails. */
export interface EmptyCpgReport {
  readonly schemaVersion: 1;
  readonly version: 1;
  readonly engine: "cj-cpg";
  readonly nodes: never[];
  readonly edges: never[];
  readonly stats: {
    readonly functions: 0;
    readonly cfgNodes: 0;
    readonly bindings: 0;
    readonly definitions: 0;
    readonly uses: 0;
    readonly calls: 0;
    readonly nodes: 0;
    readonly edges: 0;
    readonly byType: Readonly<Record<string, number>>;
    readonly byKind: Readonly<Record<string, number>>;
  };
  readonly structureComplete: false;
  readonly callComplete: false;
  readonly dugComplete: false;
  readonly cdgComplete: false;
  readonly diagnostics: never[];
  readonly complete: false;
  readonly state: AnalysisState;
  readonly sourceHash: string | null;
  readonly provenance: AnalysisProvenance;
  readonly truncated: false;
  readonly limitations: string[];
}

/** CPG report, including the explicit failure stub. */
export type CpgReport = CPGResult | EmptyCpgReport;

/** Inputs for optional CPG report construction. */
export interface CpgReportContext {
  readonly cpgRequested: boolean;
  readonly cpgOptions: BuildCPGOptions;
  readonly programCFG: ProgramCFGResult;
  readonly programIR: ProgramIR;
  readonly callgraph: CallGraph | null;
  readonly dataflowResults: ReadonlyMap<number, DataflowResult>;
  readonly errors: AnalysisError[];
  readonly sourceHash: string | null;
}

/** Inputs for stable final report assembly. */
export interface AssembleReportContext {
  readonly resolved: ResolvedProgram;
  readonly sourceHash: string | null;
  readonly analyses: readonly string[];
  readonly programCFG: ProgramCFGResult;
  readonly callgraph: CallGraph | null;
  readonly dataflowFunctions: readonly DataflowFunctionSummary[];
  readonly abstractFunctions: readonly AbstractFunctionSummary[];
  readonly symbolicFunctions: readonly SymbolicFunctionSummary[];
  readonly taintFunctions: readonly TaintFunctionSummary[];
  readonly taintOptions: TaintAnalysisOptions | undefined;
  readonly hybrid: HybridResult | null;
  readonly dynamicRequested: boolean;
  readonly dynamicReport: DynamicReport | null;
  readonly cpgRequested: boolean;
  readonly cpgReport: CpgReport | null;
  readonly mergedFindings: readonly AnalysisFinding[];
  readonly mergedLimitations: readonly AnalysisLimitation[];
  readonly analysisComplete: boolean;
  readonly errors: readonly AnalysisError[];
  readonly budgets: ResolvedAnalysisBudgets;
}

/** Raw same-process results retained for the insight engine. */
export interface AnalysisInternals {
  readonly resolved: ResolvedProgram;
  readonly programCFG: ProgramCFGResult;
  readonly programIR: ProgramIR;
  readonly callgraph: CallGraph | null;
  readonly taintCallGraph: TaintCallGraph | null;
  readonly dataflowResults: ReadonlyMap<number, DataflowResult>;
  readonly abstractResults: ReadonlyMap<number, AbstractResult>;
  readonly symbolicResults: ReadonlyMap<number, SymbolicResult>;
  readonly taintFindings: TaintResult["findings"];
  readonly cpg: CpgReport | null;
  readonly analyses: string[];
  readonly budgets: ResolvedAnalysisBudgets;
  readonly hybrid: HybridResult | null;
  readonly dynamic: DynamicReport | null;
  readonly dynamicObservations: DynamicObservations | null;
}

/** Inputs for completeness evaluation across the selected layers. */
export interface RequestedCompleteResults {
  readonly dataflowFunctions: readonly { readonly complete: boolean }[];
  readonly abstractFunctions: readonly { readonly complete: boolean }[];
  readonly symbolicFunctions: readonly { readonly complete: boolean }[];
  readonly taintFunctions: readonly { readonly complete: boolean }[];
  readonly callgraph: CallGraph | null;
  readonly dynamic: DynamicReport | null;
}
