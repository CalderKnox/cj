import type { AbstractInterpretationResult } from "./abstract-interpretation.js";
import type { ProgramCFGResult } from "./cfg.js";
import type { AnalysisState } from "./provenance.js";
import type { SymbolicConstant, SymbolicValue } from "./symbolic-shared.js";
import type { SymbolicResult } from "./symbolic.js";
import type { TypeSystemResult } from "./type-system.js";

/** 约束来源。 */
export type ConstraintSource = "symbolic" | "abstract" | "type";
/** 约束类别。 */
export type ConstraintKind =
  | "range"
  | "unknown"
  | "type"
  | "truthy"
  | "falsy"
  | "nullish"
  | "eq"
  | "neq"
  | "looseEq"
  | "looseNeq"
  | "lt"
  | "lte"
  | "gt"
  | "gte"
  | "typeof";
/** truthiness 事实。 */
export type Truthiness = "truthy" | "falsy";

/** 收集后的单条约束。 */
export interface CollectedConstraint {
  readonly id: string;
  readonly source: ConstraintSource;
  readonly definite: boolean;
  readonly cfgId: number;
  readonly pathId: string | null;
  readonly nodeId: number | null;
  readonly kind: ConstraintKind;
  readonly left: SymbolicValue;
  readonly right?: SymbolicValue | null;
  readonly min?: number;
  readonly max?: number;
  readonly text: string;
}

/** 尚未分配稳定 id 的约束。 */
export interface ConstraintWithoutId {
  readonly source: ConstraintSource;
  readonly definite: boolean;
  readonly cfgId: number;
  readonly pathId: string | null;
  readonly nodeId: number | null;
  readonly kind: ConstraintKind;
  readonly left: SymbolicValue;
  readonly right?: SymbolicValue | null;
  readonly min?: number;
  readonly max?: number;
  readonly text: string;
}

/** 宽松约束输入投影。 */
export interface ConstraintLike {
  readonly kind?: string;
  readonly left?: SymbolicValue;
  readonly right?: SymbolicValue | null;
  readonly min?: number;
  readonly max?: number;
  readonly nodeId?: number | null;
  readonly text?: string;
}

/** 约束收集统计。 */
export interface ConstraintCollectionStats {
  readonly total: number;
  readonly symbolic: number;
  readonly abstract: number;
  readonly type: number;
}

/** 约束收集结果。 */
export interface ConstraintCollectionResult {
  readonly constraints: CollectedConstraint[];
  readonly truncated: boolean;
  readonly complete: boolean;
  readonly state: AnalysisState;
  readonly limitations: string[];
  readonly stats: ConstraintCollectionStats;
}

/** 约束收集输入。 */
export interface ConstraintCollectionContext {
  readonly programCFG?: ProgramCFGResult | null;
  readonly abstractResults?: ReadonlyMap<
    number,
    AbstractInterpretationResult
  > | null;
  readonly symbolicResults?: ReadonlyMap<number, SymbolicResult> | null;
  readonly typeResults?: TypeSystemResult | null;
  readonly maxConstraints?: number;
}

/** 求解选项。 */
export interface ConstraintSolveOptions {
  readonly maxDeductions?: number;
  readonly collectionTruncated?: boolean;
}

/** 约束推论。 */
export interface ConstraintDeduction {
  readonly term: string;
  readonly bindingKey: string | null;
  // oxlint-disable-next-line sonarjs/max-union-size -- four stable deduction categories are the public taxonomy
  readonly kind: "value" | "type" | "range" | "truthiness";
  readonly value: unknown;
  readonly evidence: string[];
  readonly confidence: "medium";
}

/** 约束矛盾。 */
export interface ConstraintContradiction {
  readonly code: string;
  readonly term: string;
  readonly bindingKey: string | null;
  readonly kind: string;
  readonly values: readonly unknown[];
  readonly scope: string | null;
  readonly evidence: string[];
  readonly message: string;
}

/** 约束求解统计。 */
export interface ConstraintSolveStats {
  readonly constraints: number;
  readonly globalTerms: number;
  readonly pathScopes: number;
  readonly deductions: number;
  readonly contradictions: number;
  readonly opaque: number;
  readonly collectionComplete: boolean;
}

/** 约束求解结果。 */
export interface ConstraintSolveResult {
  readonly schemaVersion: 1;
  readonly engine: "cj-constraints";
  readonly deductions: ConstraintDeduction[];
  readonly contradictions: ConstraintContradiction[];
  readonly stats: ConstraintSolveStats;
  readonly complete: boolean;
  readonly state: AnalysisState;
  readonly truncated: boolean;
  readonly collectionTruncated: boolean;
  readonly limitations: string[];
}

/** 常量事实。 */
export interface ConstantEntry {
  readonly value: SymbolicConstant["value"];
  readonly evidence: string[];
}

/** 区间事实。 */
export interface RangeEntry {
  readonly min: number;
  readonly max: number;
  readonly constraintId: string;
}

/** 数值边界事实。 */
export interface NumericBound {
  readonly value: number;
  readonly constraintId: string;
}

/** 单个约束项的传播状态。 */
export interface ConstraintFact {
  readonly term: SymbolicValue;
  readonly bindingKey: string | null;
  readonly constants: Map<string, ConstantEntry>;
  readonly mayConstants: Map<string, ConstantEntry>;
  readonly impossible: Map<string, string>;
  readonly types: Set<string>;
  readonly typeofs: Set<string>;
  readonly typeEvidence: string[];
  readonly truthiness: Set<Truthiness>;
  readonly mayTruthiness: Set<Truthiness>;
  readonly ranges: RangeEntry[];
  unknownObservations: number;
  contradicted: boolean;
  nullish: boolean;
  lower: NumericBound | null;
  upper: NumericBound | null;
  readonly evidence: Set<string>;
}

/** 约束项 key 到事实状态的映射。 */
export type FactMap = Map<string, ConstraintFact>;
/** 有界约束收集回调。 */
export type PushConstraint = (constraint: ConstraintWithoutId) => boolean;
