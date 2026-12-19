import { checkSchemaVersion } from "@cj/core/schema-versions.js";
import type { DynamicValue } from "@cj/core/shared/boundary-values.js";
import { positiveInteger } from "@cj/core/shared/budgets.js";

import type { AbstractInterpretationResult } from "./abstract-interpretation.js";
import type { FunctionCFG, CFGNode } from "./cfg.js";
import {
  abstractBranchVerdict,
  isValidAbstractBranchEntry,
} from "./cross-validate.js";
import { provenanceOf } from "./provenance.js";
import type { AnalysisProvenance, AnalysisState } from "./provenance.js";
import { toSerializable, uniqueSorted } from "./report.js";
import type { ConcolicResult } from "./symbolic-concolic.js";
import type { SymbolicResult } from "./symbolic.js";

/**
 * 动态证据层：把运行时观察到的分支 / sink 与静态证明交叉验证。
 * MECE 定位：本模块只回答“运行时实际走了哪些分支、触达了哪些 sink，这些
 * 观察与抽象解释 / 符号执行 / 污点分析的结论是否一致”。它**不执行输入**、
 * 不创建 VM：观察由调用方（引擎 / 测试 / 审计者）以纯数据注入。因此它仍然
 * 是只读、确定性、可哈希的分析层。
 *
 * 关键语义：
 * - **观察到一个方向 ≠ 另一个方向不可行**。动态证据只能证明“该方向可达”；
 *   只有静态层声称该方向不可行时，才构成矛盾（`dynamic-contradiction`）；
 * - **未观察到 ≠ 不存在**。静态 taint finding 没在本次运行中出现，只记为
 *   `unobservedStatic`，不是反证；
 * - 未匹配到 CFG 节点、位置歧义、观察被截断都会令 `complete=false`；
 * - 具体值输入（`inputs`）可以由 `symbolic-concolic.ts` 变成一条具体路径，
 *   本模块把这条路径与运行时分支逐节点比对。
 */

type BranchDirection = "true" | "false";
type DynamicObservationSource =
  | DynamicObservationInput
  | NormalizedDynamicObservations;
type DynamicRecordInput =
  | DynamicValue
  | BranchObservation
  | TaintObservation
  | DynamicInputProjection;
interface DynamicRecord {
  readonly [key: string]: DynamicValue;
}

const DEFAULT_MAX_EVENTS = 20_000;

/** 动态分支观察输入。 */
export interface DynamicObservationInput {
  readonly sourceHash?: string;
  readonly complete?: boolean;
  readonly truncated?: boolean;
  readonly schemaVersion?: number;
  readonly runtime?: string;
  readonly seed?: DynamicValue;
  readonly branches?: readonly DynamicValue[];
  readonly taint?: readonly DynamicValue[];
  readonly inputs?: DynamicValue;
}

/** 动态输入预算。 */
export interface DynamicBudgets {
  readonly maxDynamicEvents?: number;
}

/** 动态来源绑定选项。 */
export interface DynamicObservationOptions {
  readonly sourceHash?: string | null;
}

/** 归一化后的分支观察。 */
export interface BranchObservation {
  readonly nodeId: number | null;
  readonly line: number | null;
  readonly column: number | null;
  readonly taken: BranchDirection;
}

/** 归一化后的 taint sink。 */
export interface TaintSinkObservation {
  readonly name: string | null;
  readonly nodeId: number | null;
  readonly line: number | null;
  readonly column: number | null;
}

/** 归一化后的 taint source。 */
export interface TaintSourceObservation {
  readonly id: string | null;
  readonly accessPath: string | null;
}

/** 归一化后的 taint 观察。 */
export interface TaintObservation {
  readonly sink: TaintSinkObservation;
  readonly source: TaintSourceObservation;
}

/** 动态输入中的 globals / functions。 */
export interface DynamicInputProjection {
  readonly globals: Readonly<{ [key: string]: DynamicValue }>;
  readonly functions: Readonly<{ [key: string]: DynamicValue }>;
}

/** 动态观察错误。 */
export interface DynamicError {
  readonly code:
    // oxlint-disable-next-line sonarjs/max-union-size -- stable parsing + registry schema error codes
    | "dynamic-stale"
    | "invalid-branch"
    | "invalid-taint"
    | "CJ_SCHEMA_KIND_UNKNOWN"
    | "CJ_SCHEMA_VERSION_INVALID"
    | "CJ_SCHEMA_VERSION_UNSUPPORTED";
  readonly message: string;
}

/** 归一化动态观察。 */
export interface NormalizedDynamicObservations {
  readonly schemaVersion: number;
  readonly runtime: string | null;
  readonly seed: unknown;
  readonly sourceHash: string | null;
  readonly branches: BranchObservation[];
  readonly taint: TaintObservation[];
  readonly inputs: DynamicInputProjection | null;
  readonly complete: boolean;
  readonly truncated: boolean;
  readonly unbound: boolean;
  readonly state: AnalysisState;
  readonly provenance: AnalysisProvenance;
  readonly errors: DynamicError[];
  readonly limitations: string[];
}

/** 动态 finding 的最小公共形状。 */
export interface DynamicFinding {
  readonly code: string;
  readonly layer: "dynamic";
  readonly severity: "warning" | "info";
  readonly message: string;
  readonly cfgId?: number;
  readonly functionName?: string | null;
  readonly nodeId?: number;
  readonly observed?: BranchDirection | readonly BranchDirection[];
  readonly abstract?: string | null;
  readonly symbolicInfeasible?: readonly string[];
  readonly source?: TaintSourceObservation;
  readonly sink?: TaintSinkObservation;
  readonly observationIndex?: number;
  readonly concolic?: BranchDirection;
}

/** 动态矛盾。 */
export interface DynamicContradiction extends DynamicFinding {
  readonly code: "dynamic-contradiction";
  readonly severity: "warning";
  readonly cfgId: number;
  readonly nodeId: number;
  readonly observed: BranchDirection;
  readonly symbolicInfeasible: readonly string[];
}

interface TaintFindingView {
  readonly sink?: {
    readonly name?: string | null;
    readonly nodeId?: number | null;
    readonly line?: number | null;
    readonly column?: number | null;
    readonly loc?: {
      readonly start?: {
        readonly line?: number;
        readonly column?: number;
      } | null;
    } | null;
  } | null;
}

interface ObservedBranch {
  readonly cfg: FunctionCFG;
  readonly node: CFGNode;
  readonly directions: Set<BranchDirection>;
}

interface CoverageEntry {
  readonly cfgId: number;
  readonly kind: "program" | "function";
  readonly name: string | null;
  readonly tests: number;
  readonly observed: number;
  readonly ratio: number;
}

interface CoverageTotals {
  readonly tests: number;
  readonly observed: number;
  readonly ratio: number;
}

interface CoverageSummary {
  readonly functions: CoverageEntry[];
  readonly totals: CoverageTotals;
}

interface ConcolicFunctionReport {
  readonly cfgId: number;
  readonly name: string | null;
  readonly matched: number;
  readonly disagreements: number;
}

interface ConcolicValidation {
  readonly functions: ConcolicFunctionReport[];
  readonly matched: number;
  readonly disagreements: number;
  readonly incomplete: number;
  readonly findings: DynamicFinding[];
  readonly limitations: string[];
}

/** 动态交叉验证输入。 */
export interface DynamicValidationOptions {
  readonly functions?: readonly FunctionCFG[];
  readonly abstractResults?: ReadonlyMap<number, AbstractInterpretationResult>;
  readonly symbolicResults?: ReadonlyMap<number, SymbolicResult>;
  readonly taintFindings?: readonly TaintFindingView[];
  readonly concolicResults?:
    | ReadonlyMap<number, ConcolicResult>
    | readonly (ConcolicResult & { readonly cfgId: number })[]
    | Readonly<{ [key: string]: ConcolicResult }>;
  readonly observations?:
    | DynamicObservationInput
    | NormalizedDynamicObservations
    | null;
  readonly budgets?: DynamicBudgets;
  readonly sourceHash?: string | null;
}

/** 动态交叉验证结果。 */
export interface DynamicValidationResult {
  readonly schemaVersion: 1;
  readonly observations: {
    readonly runtime: string | null;
    readonly seed: unknown;
    readonly sourceHash: string | null;
    readonly unbound: boolean;
    readonly branches: number;
    readonly taint: number;
    readonly complete: boolean;
    readonly truncated: boolean;
    readonly errors: DynamicError[];
  };
  readonly functions: CoverageEntry[];
  readonly coverage: CoverageTotals;
  readonly compared: number;
  readonly confirmed: number;
  readonly refined: number;
  readonly contradicted: number;
  readonly unmatched: number;
  readonly ambiguous: number;
  readonly contradictions: DynamicContradiction[];
  readonly taint: {
    readonly corroborated: number;
    readonly dynamicOnly: number;
    readonly unobservedStatic: number;
    readonly findings: DynamicFinding[];
  };
  readonly concolic: ConcolicValidation;
  readonly findings: DynamicFinding[];
  readonly limitations: string[];
  readonly complete: boolean;
  readonly state: AnalysisState;
  readonly provenance: AnalysisProvenance;
}

/** 源码指纹：FNV-1a 64 位，纯函数、跨平台稳定。 */
export function sourceHash(source: string | null | undefined) {
  let hash = 0xcb_f2_9c_e4_84_22_23_25n;
  const prime = 0x1_00_00_00_01_b3n;
  const mask = 0xff_ff_ff_ff_ff_ff_ff_ffn;
  const text = String(source ?? "");
  for (let index = 0; index < text.length; index++) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

/** 归一化、去重并稳定排序动态观察。 */
export function normalizeDynamicObservations(
  value: DynamicObservationSource | null | undefined,
  budgets: DynamicBudgets = {},
  options: DynamicObservationOptions = {}
) {
  const input: DynamicObservationSource = value ?? {};
  const limit = positiveInteger(budgets.maxDynamicEvents, DEFAULT_MAX_EVENTS);
  const expectedHash =
    typeof options.sourceHash === "string" && options.sourceHash.length > 0
      ? options.sourceHash
      : null;
  const providedHash =
    typeof input.sourceHash === "string" && input.sourceHash.length > 0
      ? input.sourceHash
      : null;
  const errors: DynamicError[] = [];
  const limitations: string[] = [];
  const rawSchemaVersion: unknown =
    input !== null &&
    typeof input === "object" &&
    Object.hasOwn(input, "schemaVersion")
      ? Reflect.get(input, "schemaVersion")
      : undefined;
  const schemaCheck = checkSchemaVersion("analysis.dynamic", rawSchemaVersion);
  if (!schemaCheck.ok) {
    errors.push({ code: schemaCheck.code, message: schemaCheck.message });
    limitations.push("dynamic-schema-version");
  }
  let truncated = input.truncated === true;
  const unbound =
    !providedHash || !expectedHash || providedHash !== expectedHash;
  if (providedHash && expectedHash && providedHash !== expectedHash) {
    errors.push({
      code: "dynamic-stale",
      message: "observation sourceHash does not match the analyzed source",
    });
  }
  if (unbound) {
    limitations.push("dynamic-unbound");
  }
  // 先归一化 → 去重 → 排序 → 截断，保证截断结果与输入顺序无关。
  const rawBranches = observeArray(input.branches, errors, "invalid-branch");
  const normalizedBranches: BranchObservation[] = [];
  for (const raw of rawBranches) {
    const normalized = normalizeBranch(raw, errors);
    if (normalized) {
      normalizedBranches.push(normalized);
    }
  }
  const branchEntries = dedupe(normalizedBranches, branchKey);
  const branches = branchEntries.slice(0, limit);
  if (branchEntries.length > limit) {
    truncated = true;
  }
  const rawTaint = observeArray(input.taint, errors, "invalid-taint");
  const normalizedTaint: TaintObservation[] = [];
  for (const raw of rawTaint) {
    const normalized = normalizeTaint(raw, errors);
    if (normalized) {
      normalizedTaint.push(normalized);
    }
  }
  const taintEntries = dedupe(normalizedTaint, taintKey);
  const taint = taintEntries.slice(0, limit);
  if (taintEntries.length > limit) {
    truncated = true;
  }
  if (truncated) {
    limitations.push("max-dynamic-events");
  }
  // complete 必须由观察者显式声明为 true；缺省 / 伪值一律视为不完整。
  const complete =
    input.complete === true && !truncated && !unbound && errors.length === 0;
  const limitationsList = uniqueSorted(limitations);
  const provenance = provenanceOf({
    sourceHash: providedHash,
    binding: unbound ? "unbound" : "bound",
    complete,
    truncated,
    limitations: limitationsList,
  });
  const result: NormalizedDynamicObservations = {
    schemaVersion:
      schemaCheck.ok && typeof schemaCheck.value === "number"
        ? schemaCheck.value
        : 1,
    runtime: typeof input.runtime === "string" ? input.runtime : null,
    seed: toSerializable(input.seed),
    sourceHash: providedHash,
    branches,
    taint,
    inputs: normalizeInputs(input.inputs),
    complete,
    truncated,
    unbound,
    state: provenance.state,
    provenance,
    errors,
    limitations: limitationsList,
  };
  return result;
}

type ObservationEntry = DynamicValue | BranchObservation | TaintObservation;

const observeArray: (
  value: readonly ObservationEntry[] | null | undefined,
  errors: DynamicError[],
  code: DynamicError["code"]
) => readonly ObservationEntry[] = (value, errors, code) => {
  if (value == null) return [];
  if (Array.isArray(value)) return value;
  errors.push({ code, message: "observation list must be an array" });
  return [];
};

function branchKey(branch: BranchObservation) {
  return JSON.stringify([
    branch.nodeId,
    branch.line,
    branch.column,
    branch.taken,
  ]);
}

function taintKey(entry: TaintObservation) {
  const { sink } = entry;
  return JSON.stringify([
    sink.nodeId,
    sink.line,
    sink.column,
    sink.name,
    entry.source.id,
    entry.source.accessPath,
  ]);
}

function dedupe<Entry>(
  entries: readonly Entry[],
  keyOf: (entry: Entry) => string
) {
  const byKey = new Map<string, Entry>();
  for (const entry of entries) {
    byKey.set(keyOf(entry), entry);
  }
  return [...byKey.values()].sort((left, right) => {
    const leftKey = keyOf(left);
    const rightKey = keyOf(right);
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
}
/** 动态 × 静态交叉验证。 */
type ObservedVerdict = "true" | "false" | "both" | "infeasible";
interface ObservedComparison {
  readonly outcome: "confirmed" | "refined" | "contradicted";
  readonly contradiction?: DynamicContradiction;
}
type CompareObservedEntry = (
  entry: ObservedBranch,
  abstractVerdict: ObservedVerdict | undefined,
  symbolicInfeasible: ReadonlySet<string>
) => ObservedComparison;
/** 比较单个观察分支与静态抽象 / 符号结论。 */
const compareObservedEntry: CompareObservedEntry = (
  entry,
  abstractVerdict,
  symbolicInfeasible
) => {
  let outcome: "confirmed" | "refined" | "contradicted" = "refined";
  for (const direction of [...entry.directions].sort()) {
    const opposite = direction === "true" ? "false" : "true";
    const abstractContradiction =
      abstractVerdict != null &&
      abstractVerdict !== "both" &&
      abstractVerdict !== direction;
    const symbolicContradiction = symbolicInfeasible.has(direction);
    if (abstractContradiction || symbolicContradiction) {
      return {
        outcome: "contradicted",
        contradiction: {
          code: "dynamic-contradiction",
          layer: "dynamic",
          severity: "warning",
          cfgId: entry.cfg.id,
          functionName: entry.cfg.name ?? null,
          nodeId: entry.node.id,
          observed: direction,
          abstract: abstractVerdict ?? null,
          symbolicInfeasible: [...symbolicInfeasible].sort(),
          message: `运行时走了 ${direction} 分支，但静态模型声称该方向不可行`,
        },
      };
    }
    if (
      abstractVerdict === direction ||
      (symbolicInfeasible.has(opposite) && !symbolicInfeasible.has(direction))
    ) {
      outcome = "confirmed";
    }
  }
  return { outcome };
};
/** 动态 × 静态交叉验证。 */
export function crossValidateDynamic(options: DynamicValidationOptions = {}) {
  const raw: DynamicValidationOptions =
    options && typeof options === "object" && !Array.isArray(options)
      ? options
      : {};
  let malformed =
    (raw.functions != null && !Array.isArray(raw.functions)) ||
    (raw.abstractResults != null && !(raw.abstractResults instanceof Map)) ||
    (raw.symbolicResults != null && !(raw.symbolicResults instanceof Map)) ||
    (raw.taintFindings != null && !Array.isArray(raw.taintFindings));
  const functions = Array.isArray(raw.functions) ? raw.functions : [];
  const abstractResults =
    raw.abstractResults instanceof Map ? raw.abstractResults : new Map();
  const symbolicResults =
    raw.symbolicResults instanceof Map ? raw.symbolicResults : new Map();
  const staticTaintFindings = Array.isArray(raw.taintFindings)
    ? raw.taintFindings
    : [];
  const observations = resolveObservations(
    raw.observations,
    raw.budgets,
    raw.sourceHash
  );

  const findings: DynamicFinding[] = [];
  const limitations = [...observations.limitations];
  if (
    [...abstractResults.values()].some(
      (entry) => !isValidAbstractBranchEntry(entry)
    ) ||
    [...symbolicResults.values()].some((entry) => !isValidSymbolicEntry(entry))
  ) {
    malformed = true;
  }
  if (malformed) {
    limitations.push("dynamic-malformed");
  }
  const { unmatched, ambiguous, observed } = matchBranches(
    functions,
    observations.branches
  );
  if (unmatched > 0) {
    limitations.push("dynamic-unmatched-branch");
  }
  if (ambiguous > 0) {
    limitations.push("dynamic-branch-ambiguous");
  }
  let compared = 0;
  let confirmed = 0;
  let refined = 0;
  let contradicted = 0;
  const contradictions: DynamicContradiction[] = [];
  // 未绑定观察不能支持任何语义结论（尤其是矛盾裁决）：跳过与静态证明的
  // 比较，让 findings / counts / summary 保持一致，同时保留 provenance
  // 的 unbound + degraded 披露。
  if (!observations.unbound) {
    for (const key of [...observed.keys()].sort(compareNodeKeys)) {
      const entry = observed.get(key);
      if (!entry) {
        continue;
      }
      const abstractVerdict = abstractBranchVerdict(
        abstractResults.get(entry.cfg.id),
        entry.node.id
      );
      const symbolicInfeasible = infeasibleDirections(
        symbolicResults.get(entry.cfg.id),
        entry.node.id
      );
      const comparison = compareObservedEntry(
        entry,
        abstractVerdict,
        symbolicInfeasible
      );
      compared += 1;
      if (comparison.contradiction) {
        contradicted += 1;
        contradictions.push(comparison.contradiction);
      } else if (comparison.outcome === "confirmed") {
        confirmed += 1;
      } else if (comparison.outcome === "refined") {
        refined += 1;
      }
    }
  }
  findings.push(...contradictions);
  if (contradicted > 0) {
    limitations.push("dynamic-contradiction");
  }
  const coverage = summarizeCoverage(functions, observed);
  // 未绑定观察同样不能支持任何污点 / concolic 语义结论：不匹配静态
  // finding、不产生 dynamic-only 结论，也不与 concolic 路径逐节点比对。
  const taint = observations.unbound
    ? {
        corroborated: 0,
        dynamicOnly: 0,
        unobservedStatic: staticTaintFindings.length,
        findings: [],
      }
    : crossValidateTaint(staticTaintFindings, observations.taint);
  findings.push(...taint.findings);
  if (taint.dynamicOnly > 0) {
    limitations.push("dynamic-taint-unexplained");
  }
  if (
    observations.branches.length === 0 &&
    observations.taint.length === 0 &&
    (coverage.totals.tests > 0 || staticTaintFindings.length > 0)
  ) {
    limitations.push("dynamic-no-events");
  }
  const concolic = crossValidateConcolic(
    raw.concolicResults,
    observations.unbound ? new Map() : observed,
    functions
  );
  findings.push(...concolic.findings);
  limitations.push(...concolic.limitations);
  const complete =
    !malformed &&
    observations.complete &&
    !observations.unbound &&
    !observations.truncated &&
    observations.limitations.length === 0 &&
    unmatched === 0 &&
    ambiguous === 0 &&
    contradicted === 0 &&
    taint.dynamicOnly === 0 &&
    concolic.disagreements === 0 &&
    concolic.incomplete === 0 &&
    observations.errors.length === 0 &&
    !limitations.includes("dynamic-no-events") &&
    !limitations.includes("concolic-unobserved");
  const limitationsList = uniqueSorted(limitations);
  const provenance = provenanceOf({
    sourceHash: observations.sourceHash,
    binding: observations.unbound ? "unbound" : "bound",
    complete,
    truncated: observations.truncated,
    conflicts: observations.unbound
      ? []
      : contradictions.map((entry) => entry.code),
    limitations: limitationsList,
  });
  const result: DynamicValidationResult = {
    schemaVersion: 1,
    observations: {
      runtime: observations.runtime,
      seed: observations.seed,
      sourceHash: observations.sourceHash,
      unbound: observations.unbound,
      branches: observations.branches.length,
      taint: observations.taint.length,
      complete: observations.complete,
      truncated: observations.truncated,
      errors: observations.errors.map((error) => ({ ...error })),
    },
    functions: coverage.functions,
    coverage: coverage.totals,
    compared,
    confirmed,
    refined,
    contradicted,
    unmatched,
    ambiguous,
    contradictions,
    taint: {
      corroborated: taint.corroborated,
      dynamicOnly: taint.dynamicOnly,
      unobservedStatic: taint.unobservedStatic,
      findings: taint.findings.map((finding) => ({ ...finding })),
    },
    concolic,
    findings,
    limitations: limitationsList,
    complete,
    state: provenance.state,
    provenance,
  };
  return result;
}

function normalizeBranch(
  raw: DynamicRecordInput | null | undefined,
  errors: DynamicError[]
) {
  if (!isDynamicRecord(raw)) {
    errors.push({
      code: "invalid-branch",
      message: "branch observation is not an object",
    });
    return null;
  }
  const taken = normalizeTaken(raw.taken);
  if (!taken) {
    errors.push({
      code: "invalid-branch",
      message: "branch observation has no boolean taken",
    });
    return null;
  }
  const nodeId = Number.isInteger(raw.nodeId) ? Number(raw.nodeId) : null;
  const line = Number.isInteger(raw.line) ? Number(raw.line) : null;
  const column = Number.isInteger(raw.column) ? Number(raw.column) : null;
  if (nodeId == null && line == null) {
    errors.push({
      code: "invalid-branch",
      message: "branch observation needs nodeId or line/column",
    });
    return null;
  }
  return { nodeId, line, column, taken };
}

function normalizeTaken(value: DynamicValue | undefined) {
  if (value === true || value === "true") return "true" as const;
  if (value === false || value === "false") return "false" as const;
  return null;
}

function normalizeTaint(
  raw: DynamicRecordInput | null | undefined,
  errors: DynamicError[]
) {
  if (!isDynamicRecord(raw)) {
    errors.push({
      code: "invalid-taint",
      message: "taint observation has no sink object",
    });
    return null;
  }
  const sink = raw.sink;
  if (!isDynamicRecord(sink)) {
    errors.push({
      code: "invalid-taint",
      message: "taint observation has no sink object",
    });
    return null;
  }
  const nodeId = Number.isInteger(sink.nodeId) ? Number(sink.nodeId) : null;
  const line = Number.isInteger(sink.line) ? Number(sink.line) : null;
  const column = Number.isInteger(sink.column) ? Number(sink.column) : null;
  const name = typeof sink.name === "string" ? sink.name : null;
  if (nodeId == null && line == null && name == null) {
    errors.push({
      code: "invalid-taint",
      message: "taint sink needs nodeId, line or name",
    });
    return null;
  }
  const source = isDynamicRecord(raw.source) ? raw.source : {};
  return {
    sink: { name, nodeId, line, column },
    source: {
      id: typeof source.id === "string" ? source.id : null,
      accessPath:
        typeof source.accessPath === "string" ? source.accessPath : null,
    },
  };
}

function normalizeInputs(
  value: DynamicValue | DynamicInputProjection | undefined
) {
  if (!isDynamicRecord(value)) {
    return null;
  }
  const globals = isDynamicRecord(value.globals) ? { ...value.globals } : {};
  const functions = isDynamicRecord(value.functions)
    ? { ...value.functions }
    : {};
  return { globals, functions };
}

function isDynamicRecord(
  value: DynamicRecordInput | null | undefined
): value is DynamicRecord {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/** Share exact CFG matching and ambiguity rejection with insight projections. */
export function matchBranches(
  functions: readonly FunctionCFG[],
  branches: readonly BranchObservation[]
) {
  const indexes = buildIndexes(functions);
  let unmatched = 0;
  let ambiguous = 0;
  const observed = new Map<string, ObservedBranch>();
  for (const branch of branches) {
    const located = locateBranch(indexes, branch);
    if (!located) {
      unmatched += 1;
      continue;
    }
    if ("ambiguous" in located) {
      ambiguous += 1;
      continue;
    }
    const key = nodeKey(located.cfg, located.node);
    if (!observed.has(key)) {
      observed.set(key, {
        cfg: located.cfg,
        node: located.node,
        directions: new Set(),
      });
    }
    observed.get(key)?.directions.add(branch.taken);
  }
  return { unmatched, ambiguous, observed };
}

function buildIndexes(functions: readonly FunctionCFG[]) {
  const byNodeId = new Map<number, { cfg: FunctionCFG; node: CFGNode }>();
  const byLocation = new Map<string, { cfg: FunctionCFG; node: CFGNode }[]>();
  const byLine = new Map<number, { cfg: FunctionCFG; node: CFGNode }[]>();
  for (const cfg of functions) {
    for (const node of cfg.nodes) {
      if (node.kind !== "test") {
        continue;
      }
      byNodeId.set(node.id, { cfg, node });
      const loc = node.node?.loc?.start;
      if (!loc) {
        continue;
      }
      const exact = `${loc.line}:${loc.column}`;
      const locationEntries = byLocation.get(exact) ?? [];
      const lineEntries = byLine.get(loc.line) ?? [];
      locationEntries.push({ cfg, node });
      lineEntries.push({ cfg, node });
      byLocation.set(exact, locationEntries);
      byLine.set(loc.line, lineEntries);
    }
  }
  return { byNodeId, byLocation, byLine };
}

type BranchIndexes = ReturnType<typeof buildIndexes>;
interface LocatedBranch {
  readonly cfg: FunctionCFG;
  readonly node: CFGNode;
}

interface AmbiguousBranch {
  readonly ambiguous: true;
}

type LocateBranch = (
  indexes: BranchIndexes,
  branch: BranchObservation
) => LocatedBranch | AmbiguousBranch | null;

const locateBranch: LocateBranch = (indexes, branch) => {
  if (branch.nodeId != null) {
    const entry = indexes.byNodeId.get(branch.nodeId);
    if (!entry) {
      return null;
    }
    const loc = entry.node.node?.loc?.start;
    // nodeId 与位置同时给出时必须一致；否则视为来自另一构建的观察。
    if (branch.line != null && (!loc || loc.line !== branch.line)) {
      return null;
    }
    if (branch.column != null && (!loc || loc.column !== branch.column)) {
      return null;
    }
    return entry;
  }
  if (branch.line == null) {
    return null;
  }
  if (branch.column != null) {
    const matches =
      indexes.byLocation.get(`${branch.line}:${branch.column}`) ?? [];
    if (matches.length === 1) {
      return matches[0] ?? null;
    }
    return matches.length > 1 ? { ambiguous: true } : null;
  }
  const matches = indexes.byLine.get(branch.line) ?? [];
  if (matches.length === 1) {
    return matches[0] ?? null;
  }
  return matches.length > 1 ? { ambiguous: true } : null;
};
function nodeKey(cfg: FunctionCFG, node: CFGNode) {
  return `${String(cfg.id).padStart(8, "0")}:${String(node.id).padStart(8, "0")}`;
}

function compareNodeKeys(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isValidSymbolicEntry(entry: SymbolicResult | null | undefined) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return false;
  }

  if (entry.prunedBranches === undefined) {
    return true;
  }

  if (!Array.isArray(entry.prunedBranches)) {
    return false;
  }

  return entry.prunedBranches.every(
    (pruned) =>
      Boolean(pruned) &&
      typeof pruned === "object" &&
      Number.isInteger(pruned.nodeId) &&
      (pruned.taken === "true" || pruned.taken === "false")
  );
}

function infeasibleDirections(
  symbolic: SymbolicResult | undefined,
  nodeId: number
) {
  const directions = new Set<BranchDirection>();
  const pruned = Array.isArray(symbolic?.prunedBranches)
    ? symbolic.prunedBranches
    : [];
  for (const entry of pruned) {
    if (!entry || typeof entry !== "object") {
      continue;
    }

    // 只有常量测试剪枝是“全局不可行”的证明；infeasible-constraint 是
    // 在当前路径约束下不可满足，兄弟路径上同一方向可能完全可行。
    if (
      entry.nodeId === nodeId &&
      entry.reason === "constant-test" &&
      (entry.taken === "true" || entry.taken === "false")
    ) {
      directions.add(entry.taken);
    }
  }
  return directions;
}

function summarizeCoverage(
  functions: readonly FunctionCFG[],
  observed: ReadonlyMap<string, ObservedBranch>
) {
  const entries: CoverageEntry[] = [];
  let totalTests = 0;
  let totalObserved = 0;
  const observedByCfg = new Map<number, number>();
  for (const entry of observed.values()) {
    const current = observedByCfg.get(entry.cfg.id) ?? 0;
    observedByCfg.set(entry.cfg.id, current + 1);
  }
  for (const cfg of functions) {
    const tests = cfg.nodes.filter((node) => node.kind === "test").length;
    const seen = observedByCfg.get(cfg.id) ?? 0;
    totalTests += tests;
    totalObserved += seen;
    entries.push({
      cfgId: cfg.id,
      kind: cfg.kind,
      name: cfg.name ?? null,
      tests,
      observed: seen,
      ratio: tests === 0 ? 0 : Math.round((seen / tests) * 10_000) / 10_000,
    });
  }
  const result: CoverageSummary = {
    functions: entries,
    totals: {
      tests: totalTests,
      observed: totalObserved,
      ratio:
        totalTests === 0
          ? 0
          : Math.round((totalObserved / totalTests) * 10_000) / 10_000,
    },
  };
  return result;
}

function crossValidateTaint(
  staticFindings: readonly TaintFindingView[],
  observations: readonly TaintObservation[]
) {
  const findings: DynamicFinding[] = [];
  const matchedStatic = new Set<number>();
  let corroborated = 0;
  let dynamicOnly = 0;
  for (const [index, observation] of observations.entries()) {
    const match = staticFindings.findIndex((finding) =>
      sinkMatches(finding.sink, observation.sink)
    );
    if (match !== -1) {
      matchedStatic.add(match);
      corroborated += 1;
      continue;
    }
    dynamicOnly += 1;
    findings.push({
      code: "dynamic-taint-unexplained",
      layer: "dynamic",
      severity: "info",
      source: { ...observation.source },
      sink: { ...observation.sink },
      message: "运行时观察到污点到达 sink，但静态信息流分析没有对应 finding",
      observationIndex: index,
    });
  }
  return {
    corroborated,
    dynamicOnly,
    unobservedStatic: staticFindings.length - matchedStatic.size,
    findings,
  };
}

function sinkMatches(
  staticSink: TaintFindingView["sink"],
  observedSink: TaintSinkObservation
) {
  if (!staticSink || !observedSink) {
    return false;
  }
  if (
    Number.isInteger(staticSink.nodeId) &&
    Number.isInteger(observedSink.nodeId) &&
    staticSink.nodeId === observedSink.nodeId
  ) {
    return true;
  }
  const staticLine = staticSink.loc?.start?.line ?? staticSink.line ?? null;
  const staticColumn =
    staticSink.loc?.start?.column ?? staticSink.column ?? null;
  if (Number.isInteger(staticLine) && Number.isInteger(observedSink.line)) {
    if (staticLine !== observedSink.line) {
      return false;
    }
    if (
      Number.isInteger(staticColumn) &&
      Number.isInteger(observedSink.column) &&
      staticColumn !== observedSink.column
    ) {
      return false;
    }
    return true;
  }
  return (
    typeof staticSink.name === "string" &&
    staticSink.name === observedSink.name &&
    !Number.isInteger(observedSink.line)
  );
}

function crossValidateConcolic(
  value: DynamicValidationOptions["concolicResults"],
  observed: ReadonlyMap<string, ObservedBranch>,
  functions: readonly FunctionCFG[]
) {
  const entries = toConcolicEntries(value);
  const byId = new Map(functions.map((cfg) => [cfg.id, cfg]));
  const limitations: string[] = [];
  const findings: DynamicFinding[] = [];
  const functionsReport: ConcolicFunctionReport[] = [];
  let matched = 0;
  let disagreements = 0;
  let incomplete = 0;
  for (const [cfgId, result] of entries) {
    const cfg = byId.get(cfgId) ?? null;
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      incomplete += 1;
      limitations.push("concolic-not-concrete");
      functionsReport.push({
        cfgId,
        name: cfg?.name ?? null,
        matched: 0,
        disagreements: 0,
      });
      continue;
    }
    if (
      typeof result.available !== "boolean" ||
      (result.truncated !== undefined && typeof result.truncated !== "boolean")
    ) {
      incomplete += 1;
      limitations.push("concolic-not-concrete");
      functionsReport.push({
        cfgId,
        name: cfg?.name ?? null,
        matched: 0,
        disagreements: 0,
      });
      continue;
    }
    if (!result.available) {
      continue;
    }
    if (
      !Array.isArray(result.branches) ||
      result.truncated === true ||
      hasMalformedConcolicBranch(result.branches)
    ) {
      incomplete += 1;
      limitations.push(
        result.truncated === true
          ? "concolic-truncated"
          : "concolic-not-concrete"
      );
      functionsReport.push({
        cfgId,
        name: cfg?.name ?? null,
        matched: 0,
        disagreements: 0,
      });
      continue;
    }
    // 符号执行自身未完成（如调用边界 / 预算限制）时，单条路径的决策不能
    // 当作可靠的具体证据；必须计入 incomplete 而不是参与比对。
    if (result.complete !== true) {
      incomplete += 1;
      limitations.push("concolic-incomplete");
      functionsReport.push({
        cfgId,
        name: cfg?.name ?? null,
        matched: 0,
        disagreements: 0,
      });
      continue;
    }
    const localObserved = new Map<number, ReadonlySet<BranchDirection>>();
    for (const entry of observed.values()) {
      if (entry.cfg.id !== cfgId) {
        continue;
      }
      localObserved.set(entry.node.id, entry.directions);
    }
    let functionMatched = 0;
    let functionDisagreements = 0;
    for (const branch of result.branches) {
      const directions = localObserved.get(branch.nodeId);
      if (!directions) {
        continue;
      }
      functionMatched += 1;
      if (!directions.has(branch.taken)) {
        functionDisagreements += 1;
        findings.push({
          code: "concolic-disagreement",
          layer: "dynamic",
          severity: "warning",
          cfgId,
          functionName: cfg?.name ?? null,
          nodeId: branch.nodeId,
          concolic: branch.taken,
          observed: [...directions].sort(),
          message: `以观察输入为种子的具体符号执行走了 ${branch.taken} 分支，与运行时观察不一致`,
        });
      }
    }
    matched += functionMatched;
    disagreements += functionDisagreements;
    functionsReport.push({
      cfgId,
      name: cfg?.name ?? null,
      matched: functionMatched,
      disagreements: functionDisagreements,
    });
  }
  if (entries.length > 0 && matched === 0) {
    limitations.push("concolic-unobserved");
  }
  if (disagreements > 0) {
    limitations.push("concolic-disagreement");
  }
  const result: ConcolicValidation = {
    functions: functionsReport,
    matched,
    disagreements,
    incomplete,
    findings,
    limitations: uniqueSorted(limitations),
  };
  return result;
}

type ToConcolicEntries = (
  value: DynamicValidationOptions["concolicResults"]
) => [number, ConcolicResult][];

const toConcolicEntries: ToConcolicEntries = (value) => {
  const result: [number, ConcolicResult][] = [];
  if (value instanceof Map) {
    for (const [cfgId, entry] of value.entries()) {
      result.push([cfgId, entry]);
    }
    return result.sort((left, right) => left[0] - right[0]);
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (entry && Number.isInteger(entry.cfgId)) {
        result.push([entry.cfgId, entry]);
      }
    }
    return result.sort((left, right) => left[0] - right[0]);
  }
  if (isConcolicRecord(value)) {
    for (const key of Object.keys(value)) {
      const numeric = Number(key);
      const entry = value[key];
      if (
        entry &&
        Number.isInteger(numeric) &&
        numeric >= 0 &&
        String(numeric) === key
      ) {
        result.push([numeric, entry]);
      }
    }
    return result.sort((left, right) => left[0] - right[0]);
  }
  return result;
};

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guards arbitrary concolic branch records
function hasMalformedConcolicBranch(branches: readonly unknown[]) {
  for (const branch of branches) {
    if (!branch || typeof branch !== "object" || Array.isArray(branch)) {
      return true;
    }
    const nodeId: unknown = Reflect.get(branch, "nodeId");
    const taken: unknown = Reflect.get(branch, "taken");
    if (!Number.isInteger(nodeId) || (taken !== "true" && taken !== "false")) {
      return true;
    }
  }
  return false;
}

function resolveObservations(
  value: DynamicObservationSource | null | undefined,
  budgets: DynamicBudgets | undefined,
  expectedHash: string | null | undefined
) {
  if (isNormalizedObservations(value)) {
    // SAFETY: shape guard establishes every NormalizedDynamicObservations field.
    const normalized = value as NormalizedDynamicObservations;
    // 已声明 unbound 的归一化证据不能重新归一化成 bound（相同 hash 会掩盖
    // 拒绝标记）；原样保留，让调用方继续按 unbound 失败关闭。
    if (normalized.unbound === true) {
      return normalized;
    }
    if (
      normalized.unbound === false &&
      (expectedHash == null || normalized.sourceHash === expectedHash)
    ) {
      return normalized;
    }
  }
  return normalizeDynamicObservations(value, budgets, {
    sourceHash: expectedHash,
  });
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- shape guard validates untrusted dynamic evidence
function isNormalizedObservations(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const sourceHash: unknown = Reflect.get(value, "sourceHash");
  return (
    Number.isInteger(Reflect.get(value, "schemaVersion")) &&
    Array.isArray(Reflect.get(value, "branches")) &&
    Array.isArray(Reflect.get(value, "taint")) &&
    Array.isArray(Reflect.get(value, "errors")) &&
    Array.isArray(Reflect.get(value, "limitations")) &&
    typeof Reflect.get(value, "complete") === "boolean" &&
    typeof Reflect.get(value, "truncated") === "boolean" &&
    typeof Reflect.get(value, "unbound") === "boolean" &&
    (sourceHash === null || typeof sourceHash === "string") &&
    (() => {
      const inputs: unknown = Reflect.get(value, "inputs");
      return (
        inputs === null ||
        (typeof inputs === "object" &&
          inputs !== null &&
          !Array.isArray(inputs))
      );
    })() &&
    (Reflect.get(value, "unbound") !== false ||
      (typeof sourceHash === "string" && sourceHash.length > 0))
  );
}

function isConcolicRecord(
  value: DynamicValidationOptions["concolicResults"]
): value is Readonly<{ [key: string]: ConcolicResult }> {
  return Boolean(value && !(value instanceof Map) && !Array.isArray(value));
}
