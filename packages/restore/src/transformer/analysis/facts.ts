import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { runAbstractInterpretation } from "@cj/analysis/abstract-interpretation.js";
import { createProgramAnalysis } from "@cj/analysis/program-analysis.js";
import { collectClosureWriteKeys } from "@cj/analysis/references.js";
import { positiveInteger } from "@cj/core/shared/budgets.js";
import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  isGlobalObjectAliasRisk,
} from "@cj/core/utils/globals.js";
import type { GlobalTaint } from "@cj/core/utils/globals.js";
import {
  isGlobalBindingWritableByDynamicCode,
  isNonWritableGlobalBinding,
} from "@cj/core/utils/scope.js";

import { collectCapturedBindings } from "../expression/captured-bindings.js";
import { FACT_REASONS, FACT_RESULTS } from "./fact-constants.js";
import { reasonText } from "./fact-reason-text.js";
import { collectUnmodeledWriteKeys } from "./unmodeled-writes.js";

export { FACT_REASONS, FACT_RESULTS } from "./fact-constants.js";

/**
 * 只读分析事实契约：把 CFG / 数据流 / 抽象解释组合成可审计的
 * `proven | unknown | contradicted` 结论。
 *
 * 设计边界：
 * - 一次快照绑定同一份源码与 AST；提交改写后必须 `advance()` 推进版本；
 * - 读取点身份由 AST 节点身份 + 绑定 key + 求值位置共同确定，同一行的
 *   多个读取点不会被合并；
 * - 事实只回答“读取点上的绑定值是否可证明为常量”，不承担重写的证明
 *   义务，也不修改 AST；
 * - 依赖缺失、未收敛、预算耗尽、位置歧义、源码指纹不符一律 `unknown`；
 *   同一有效前提下独立证据给出不同结论时 `contradicted`。
 */

const LEXICAL_KINDS = new Set(["let", "const", "class"]);

type ProgramAnalysis = ReturnType<typeof createProgramAnalysis>;
type ReferencesResult = NonNullable<
  ReturnType<ProgramAnalysis["referencesFor"]>
>;
type DataflowResult = NonNullable<ReturnType<ProgramAnalysis["dataflowFor"]>>;
type AbstractResult = NonNullable<ReturnType<ProgramAnalysis["abstractFor"]>>;
type FunctionCFG = ProgramAnalysis["program"]["program"];
type ReferenceAccess = ReferencesResult["reads"][number];
type DefinitionSite = DataflowResult["definitions"][number];
type DataflowDefinition = DefinitionSite & {
  readonly node?: t.Node | null;
};

interface DataflowLike {
  readonly definitions?: readonly DataflowDefinition[];
}

/** `createAnalysisFacts()` 的选项。 */
export interface AnalysisFactsOptions {
  readonly sourceHash?: string;
  readonly astVersion?: number;
  readonly maxIterations?: number;
  readonly maxFacts?: number;
}

type FactResult = (typeof FACT_RESULTS)[keyof typeof FACT_RESULTS];

interface FactTarget {
  node?: number | null;
  nodeId?: number | null;
  name?: string | null;
  bindingKey?: string | null;
  accessPath?: string | null;
  loc?: t.SourceLocation | null;
  line?: number;
  column?: number | null;
  matches?: number;
}

interface FactCoverage {
  cfgId: number;
  functionName: string | null;
  nodes: number;
  converged: boolean;
  complete: boolean;
}

interface FactDependency {
  id: string;
  kind: string;
  nodeId: number;
  loc: t.SourceLocation | null;
}

interface FactCandidate {
  nodeId: number;
  name: string;
  bindingKey: string;
  loc: t.SourceLocation | null;
}

interface AnalysisFact {
  schemaVersion: 1;
  engine: "cj-analysis-fact";
  version: number;
  snapshotId: string;
  question: "constant-value";
  target: FactTarget;
  result: FactResult;
  value: PrimitiveConstant;
  dependencies: FactDependency[];
  coverage?: FactCoverage | null;
  reasonCode: string | null;
  reason: string | null;
  candidates?: FactCandidate[];
}

interface EvidenceInput {
  readonly source?: string;
  readonly value?: PrimitiveConstant;
}

interface EvidenceEntry {
  version: number;
  source: string;
  value: PrimitiveConstant;
}

interface ObservationEntry {
  version: number;
  value: PrimitiveConstant;
}

interface LocationQuery {
  readonly line?: number | string;
  readonly column?: number | string | null;
}

interface FactDetails {
  readonly coverage?: FactCoverage | null;
  readonly write?: {
    readonly id: string;
    readonly loc: t.SourceLocation | null;
  };
}

interface FactState {
  programPath: NodePath<t.Program>;
  sourceHash: string | null;
  astVersion: number;
  maxFacts: number;
  maxIterations: number | undefined;
  version: number;
  sourceMismatch: boolean;
  analysis: ProgramAnalysis | null;
  analyzerFailed: boolean;
  taint: GlobalTaint | null;
  memberWrites: ReadonlySet<string> | null;
  readMaps: Map<number, Map<t.Node, ReferenceAccess | null>>;
  closureWrites: Map<number, ReadonlySet<string>>;
  capturedKeys: Set<string> | null;
  patternWrites: ReadonlySet<string> | null;
  classStarts: Map<number, number | null>;
  nodeIds: WeakMap<t.Node, number>;
  nextNodeId: number;
  facts: Map<string, AnalysisFact>;
  issued: WeakSet<AnalysisFact>;
  evidence: Map<number | null, EvidenceEntry[]>;
  observations: Map<number | null, ObservationEntry>;
  contradictions: Set<string>;
  queries: number;
  cacheHits: number;
  reasons: Map<string, number>;
}

/**
 * 建立一个绑定到当前 AST 快照的事实存储。
 */
export function createAnalysisFacts(
  programPath: NodePath<t.Program>,
  options: AnalysisFactsOptions = {}
) {
  if (!programPath?.isProgram?.()) {
    throw new TypeError("createAnalysisFacts() expects a Program NodePath");
  }

  const state = createFactState(programPath, options);

  return {
    version: () => state.version,
    snapshotId: () => snapshotId(state),
    checkSource: (actualHash: string | null | undefined) =>
      checkSource(state, actualHash),
    advance: () => advanceState(state),
    queryConstant: (path: NodePath | null | undefined) =>
      queryConstant(state, path),
    queryLocation: (location: LocationQuery) => queryLocation(state, location),
    recordEvidence: (
      path: NodePath | null | undefined,
      evidence: EvidenceInput
    ) => recordEvidence(state, path, evidence),
    recordObservation: (
      path: NodePath | null | undefined,
      observed: PrimitiveConstant
    ) => recordObservation(state, path, observed),
    consume: (fact: AnalysisFact | null | undefined) =>
      consumeFact(state, fact),
    stats: () => factStats(state),
  };
}

function createFactState(
  programPath: NodePath<t.Program>,
  options: AnalysisFactsOptions
) {
  const astVersion =
    typeof options.astVersion === "number" &&
    Number.isInteger(options.astVersion)
      ? options.astVersion
      : 0;
  const maxIterations = positiveInteger(options.maxIterations, 0);

  return {
    programPath,
    sourceHash: options.sourceHash ?? null,
    astVersion,
    maxFacts: positiveInteger(options.maxFacts, 10_000),
    maxIterations: maxIterations > 0 ? maxIterations : undefined,
    version: 0,
    sourceMismatch: false,
    analysis: null,
    analyzerFailed: false,
    taint: null,
    memberWrites: null,
    readMaps: new Map(),
    closureWrites: new Map(),
    capturedKeys: null,
    patternWrites: null,
    classStarts: new Map(),
    nodeIds: new WeakMap(),
    nextNodeId: 0,
    facts: new Map(),
    issued: new WeakSet(),
    evidence: new Map(),
    observations: new Map(),
    contradictions: new Set(),
    queries: 0,
    cacheHits: 0,
    reasons: new Map(),
  } satisfies FactState;
}

function snapshotId(state: FactState) {
  return `${state.sourceHash ?? "no-source"}:${state.astVersion}:${state.version}`;
}

function ensureAnalysis(state: FactState) {
  if (state.analysis || state.analyzerFailed) {
    return state.analysis;
  }

  try {
    state.programPath.scope.crawl();
    state.analysis = createProgramAnalysis(state.programPath);
    state.taint = collectGlobalTaint(state.programPath);
    state.memberWrites = collectGlobalMemberWrites(state.programPath);
  } catch {
    state.analyzerFailed = true;
    state.analysis = null;
    state.taint = null;
    state.memberWrites = null;
  }

  return state.analysis;
}

function analysisFor(state: FactState, cfg: FunctionCFG) {
  const analysis = ensureAnalysis(state);

  if (!analysis) {
    return null;
  }

  try {
    const references = analysis.referencesFor(cfg);
    const dataflow = analysis.dataflowFor(cfg);

    if (!references || !dataflow) {
      return null;
    }

    const abstract =
      state.maxIterations == null
        ? analysis.abstractFor(cfg)
        : runAbstractInterpretation(cfg, {
            table: analysis.table,
            references,
            maxIterations: state.maxIterations,
          });

    if (!abstract) {
      return null;
    }

    return { analysis, references, dataflow, abstract };
  } catch {
    return null;
  }
}

function cfgFor(state: FactState, path: NodePath) {
  const analysis = ensureAnalysis(state);

  if (!analysis) {
    return null;
  }

  let current: NodePath | null = path;

  while (current) {
    if (current.isProgram?.()) {
      return analysis.program.program;
    }

    if (current.isFunction?.()) {
      const node = current.node;

      if (node) {
        const cfg = analysis.program.functionByNode.get(node);

        if (cfg) {
          return cfg;
        }
      }
    }

    current = current.parentPath;
  }

  return analysis.program.program;
}

function readMapFor(
  state: FactState,
  cfg: FunctionCFG,
  references: ReferencesResult
) {
  const cached = state.readMaps.get(cfg.id);

  if (cached) {
    return cached;
  }

  const reads = new Map<t.Node, ReferenceAccess | null>();
  for (const read of references.reads ?? []) {
    if (!read.node) {
      continue;
    }
    const existing = reads.get(read.node);
    if (existing === undefined) {
      reads.set(read.node, read);
    } else if (
      existing &&
      (existing.nodeId !== read.nodeId ||
        existing.bindingKey !== read.bindingKey ||
        existing.accessPath !== read.accessPath)
    ) {
      reads.set(read.node, null);
    }
  }
  state.readMaps.set(cfg.id, reads);
  return reads;
}

function nodeIdOf(state: FactState, node: t.Node | null | undefined) {
  if (!node || typeof node !== "object") {
    return null;
  }

  let id = state.nodeIds.get(node);

  if (id == null) {
    id = state.nextNodeId++;
    state.nodeIds.set(node, id);
  }

  return id;
}

function recordReason(state: FactState, reasonCode: string) {
  state.reasons.set(reasonCode, (state.reasons.get(reasonCode) ?? 0) + 1);
}

function markContradiction(state: FactState, key: string) {
  if (state.contradictions.has(key)) {
    return;
  }
  state.contradictions.add(key);
  recordReason(state, FACT_REASONS.CONTRADICTED);
}

function factKey(fact: AnalysisFact) {
  return `${fact.version}|${fact.target.node}|${fact.target.nodeId}|${fact.target.bindingKey}|${fact.question}`;
}

function remember(state: FactState, fact: AnalysisFact) {
  state.issued.add(fact);

  const key = factKey(fact);

  if (state.facts.has(key)) {
    return fact;
  }

  if (state.facts.size >= state.maxFacts) {
    recordReason(state, FACT_REASONS.BUDGET_EXHAUSTED);

    return null;
  }

  state.facts.set(key, fact);

  return fact;
}

/** 冻结事实载荷，避免调用方篡改已签发 / 缓存对象伪造证据。 */
function sealFact(fact: AnalysisFact) {
  for (const dependency of fact.dependencies) {
    Object.freeze(dependency);
  }
  Object.freeze(fact.dependencies);
  if (fact.coverage) {
    Object.freeze(fact.coverage);
  }
  if (fact.candidates) {
    for (const candidate of fact.candidates) {
      Object.freeze(candidate);
    }
    Object.freeze(fact.candidates);
  }
  Object.freeze(fact.target);
  return Object.freeze(fact);
}

function unknownFact(
  state: FactState,
  path: NodePath | null | undefined,
  read: ReferenceAccess | null | undefined,
  reasonCode: string,
  details: FactDetails = {}
) {
  recordReason(state, reasonCode);

  const fact: AnalysisFact = {
    schemaVersion: 1,
    engine: "cj-analysis-fact",
    version: state.version,
    snapshotId: snapshotId(state),
    question: "constant-value",
    target: targetOf(state, path, read),
    result: FACT_RESULTS.UNKNOWN,
    value: undefined,
    dependencies: [],
    coverage: details.coverage ?? null,
    reasonCode,
    reason: reasonText(reasonCode),
  };

  sealFact(fact);
  state.issued.add(fact);
  const remembered = remember(state, fact);
  if (remembered) {
    return remembered;
  }
  const limited: AnalysisFact = sealFact({
    ...fact,
    reasonCode: FACT_REASONS.BUDGET_EXHAUSTED,
    reason: reasonText(FACT_REASONS.BUDGET_EXHAUSTED),
  });
  state.issued.add(limited);
  return limited;
}

function provenFact(
  state: FactState,
  path: NodePath | null | undefined,
  read: ReferenceAccess | null | undefined,
  value: PrimitiveConstant,
  dependencies: FactDependency[],
  coverage: FactCoverage
) {
  const fact: AnalysisFact = {
    schemaVersion: 1,
    engine: "cj-analysis-fact",
    version: state.version,
    snapshotId: snapshotId(state),
    question: "constant-value",
    target: targetOf(state, path, read),
    result: FACT_RESULTS.PROVEN,
    value,
    dependencies,
    coverage,
    reasonCode: null,
    reason: null,
  };
  sealFact(fact);

  if (!remember(state, fact)) {
    const budget: AnalysisFact = sealFact({
      ...fact,
      result: FACT_RESULTS.UNKNOWN,
      value: undefined,
      dependencies: [],
      reasonCode: FACT_REASONS.BUDGET_EXHAUSTED,
      reason: reasonText(FACT_REASONS.BUDGET_EXHAUSTED),
    });

    state.issued.add(budget);

    return budget;
  }

  return applyContradictions(state, fact);
}

function applyContradictions(state: FactState, fact: AnalysisFact) {
  const key = targetKey(state, fact.target);

  if (!state.contradictions.has(key)) {
    return fact;
  }

  const contradicted: AnalysisFact = sealFact({
    ...fact,
    result: FACT_RESULTS.CONTRADICTED,
    value: undefined,
    dependencies: [],
    reasonCode: FACT_REASONS.CONTRADICTED,
    reason: reasonText(FACT_REASONS.CONTRADICTED),
  });

  state.issued.add(contradicted);

  return contradicted;
}

function queryConstant(state: FactState, path: NodePath | null | undefined) {
  state.queries += 1;

  if (!path?.node || typeof path.node !== "object") {
    return unknownFact(state, path, null, FACT_REASONS.MISSING_BINDING);
  }

  if (state.sourceMismatch) {
    return unknownFact(
      state,
      path,
      null,
      FACT_REASONS.SOURCE_FINGERPRINT_MISMATCH
    );
  }

  const node = path.node;

  if (node.type !== "Identifier") {
    return unknownFact(state, path, null, FACT_REASONS.UNMAPPED_READ);
  }

  ensureAnalysis(state);

  const binding = path.scope.getBinding(node.name) ?? null;

  if (!binding) {
    return unknownFact(state, path, null, FACT_REASONS.MISSING_BINDING);
  }

  if (isNonWritableGlobalBinding(binding)) {
    return unknownFact(state, path, null, FACT_REASONS.NON_WRITABLE_GLOBAL);
  }

  if (isGlobalBindingWritableByDynamicCode(binding, state.taint)) {
    return unknownFact(
      state,
      path,
      null,
      FACT_REASONS.DYNAMIC_CODE_GLOBAL_WRITE
    );
  }

  if (isGlobalObjectAliasRisk(path, state.memberWrites)) {
    return unknownFact(state, path, null, FACT_REASONS.GLOBAL_ALIAS_WRITE);
  }

  const cfg = cfgFor(state, path);

  if (!cfg) {
    return unknownFact(state, path, null, FACT_REASONS.MISSING_DEPENDENCY);
  }

  const layers = analysisFor(state, cfg);

  if (!layers) {
    return unknownFact(state, path, null, FACT_REASONS.MISSING_DEPENDENCY);
  }

  const { analysis, references, dataflow, abstract } = layers;
  const read = readMapFor(state, cfg, references).get(node) ?? null;

  if (!read) {
    return unknownFact(state, path, null, FACT_REASONS.UNMAPPED_READ);
  }

  // 引用索引在提取时已经解析了 Babel Binding；`scope.crawl()` 之后
  // Binding 对象会换新身份，再次 `table.keyOf()` 会得到不同的 key。
  // 读取记录里的 key 才是与该 CFG / 状态同一快照的权威身份。
  const bindingKey = read.bindingKey;

  if (analysis.table.keyOf(binding, node.name) !== bindingKey) {
    return unknownFact(state, path, read, FACT_REASONS.UNMAPPED_READ);
  }

  // 解构模式的计算键 / 默认值以及模式自身绑定（rest / 解构目标）可能写入
  // 绑定，而 CFG 数据流不会把这些位置建模为独立定义；维护与声明解构
  // 命中时，节点级状态不再代表读取时刻的值。
  if (patternWritesFor(state, analysis).has(bindingKey)) {
    return unknownFact(state, path, read, FACT_REASONS.UNSUPPORTED_CONTROL);
  }

  // 节点入口的 reaching definitions / before 状态看不到同一 CFG 节点内
  // 先执行的写入。读取点若落在这样的写入之后，节点级事实不再代表读取
  // 时刻的状态，必须保守拒绝，而不是把初始化值当成常量。
  const sameNodeWrite = sameNodeWriteBeforeRead(dataflow, read, bindingKey);

  if (sameNodeWrite) {
    return unknownFact(state, path, read, FACT_REASONS.SAME_NODE_WRITE, {
      write: {
        id: sameNodeWrite.id,
        loc: sameNodeWrite.loc ?? null,
      },
    });
  }

  const cacheKey = `${state.version}|${nodeIdOf(state, node)}|${read.nodeId}|${bindingKey}|constant-value`;
  const cached = state.facts.get(cacheKey);

  if (cached) {
    state.cacheHits += 1;

    return applyContradictions(state, cached);
  }

  const coverage: FactCoverage = {
    cfgId: cfg.id,
    functionName: cfg.name ?? null,
    nodes: cfg.nodes.length,
    converged: abstract.converged === true,
    complete: abstract.complete === true,
  };

  if (state.taint?.hasDirectEval || state.taint?.hasWith) {
    return unknownFact(state, path, read, FACT_REASONS.DYNAMIC_SCOPE, {
      coverage,
    });
  }

  if (hasImpreciseControl(abstract)) {
    return unknownFact(state, path, read, FACT_REASONS.UNSUPPORTED_CONTROL, {
      coverage,
    });
  }

  if (abstract.converged === false) {
    const exhausted = (abstract.limitations ?? []).some(
      (limitation) => limitation.code === "budget-exhausted"
    );

    return unknownFact(
      state,
      path,
      read,
      exhausted ? FACT_REASONS.BUDGET_EXHAUSTED : FACT_REASONS.NOT_CONVERGED,
      { coverage }
    );
  }

  if (dataflow.reachingDefinitions.converged !== true) {
    return unknownFact(state, path, read, FACT_REASONS.NOT_CONVERGED, {
      coverage,
    });
  }

  if (closureWritesFor(state, cfg, analysis).has(bindingKey)) {
    return unknownFact(state, path, read, FACT_REASONS.CLOSURE_WRITE, {
      coverage,
    });
  }

  if (afterClassEffect(state, cfg, node)) {
    return unknownFact(state, path, read, FACT_REASONS.CLASS_EFFECT, {
      coverage,
    });
  }

  const point = abstract.states.get(read.nodeId);

  if (!point) {
    return unknownFact(state, path, read, FACT_REASONS.MISSING_DEPENDENCY, {
      coverage,
    });
  }

  const value = point.before.get(bindingKey);

  if (!value) {
    const declarationStart = binding.path?.node?.start;
    const readStart = node.start;
    const declaredAfter =
      declarationStart != null &&
      readStart != null &&
      declarationStart > readStart;
    const positionUnknown = declarationStart == null || readStart == null;
    const uninitialized =
      LEXICAL_KINDS.has(binding.kind) &&
      (isInsideOwnInitializer(binding, node) ||
        declaredAfter ||
        positionUnknown);

    return unknownFact(
      state,
      path,
      read,
      uninitialized ? FACT_REASONS.UNINITIALIZED : FACT_REASONS.NOT_PROVEN,
      { coverage }
    );
  }

  if (value.kind !== "constant") {
    const signedZero =
      value.kind === "interval" && value.min === 0 && value.max === 0;

    return unknownFact(
      state,
      path,
      read,
      signedZero
        ? FACT_REASONS.SIGNED_ZERO_AMBIGUITY
        : FACT_REASONS.NON_CONSTANT_JOIN,
      { coverage }
    );
  }

  const reaching = dataflow.reachingDefinitions.inStates.get(read.nodeId);

  if (!reaching) {
    return unknownFact(state, path, read, FACT_REASONS.MISSING_DEPENDENCY, {
      coverage,
    });
  }

  const definitionsById = new Map(
    dataflow.definitions.map((entry) => [entry.id, entry])
  );
  const dependencies: FactDependency[] = [];
  let missingDependency = false;

  for (const id of reaching) {
    const entry = definitionsById.get(id);

    if (!entry) {
      missingDependency = true;
      break;
    }

    if (entry.bindingKey !== bindingKey || entry.field) {
      continue;
    }

    dependencies.push({
      id: entry.id,
      kind: entry.kind,
      nodeId: entry.nodeId,
      loc: entry.loc ?? null,
    });
  }

  if (missingDependency || dependencies.length === 0) {
    return unknownFact(state, path, read, FACT_REASONS.MISSING_DEPENDENCY, {
      coverage,
    });
  }

  dependencies.sort(
    (left, right) =>
      left.nodeId - right.nodeId || compareText(left.id, right.id)
  );

  return provenFact(state, path, read, value.value, dependencies, coverage);
}

/**
 * 返回同一 CFG 节点内、源码位置不晚于读取的绑定写入。
 *
 * 参数入口状态和 reaching definitions 都按节点计算；节点内先写后读时，
 * 它们看到的是写入前的状态。位置不可得时同样按保守语义拒绝。
 */
function sameNodeWriteBeforeRead(
  dataflow: DataflowLike,
  read: ReferenceAccess | null | undefined,
  bindingKey: string
) {
  if (!read) {
    return null;
  }
  const readStart = read.node?.start ?? null;
  for (const definition of dataflow.definitions ?? []) {
    if (
      definition.bindingKey !== bindingKey ||
      definition.nodeId !== read.nodeId ||
      (definition.kind !== "assignment" && definition.kind !== "update")
    ) {
      continue;
    }
    const writeStart = definition.loc?.start?.index ?? definition.node?.start;
    if (readStart == null || writeStart == null || writeStart <= readStart) {
      return definition;
    }
  }
  return null;
}

function patternWritesFor(state: FactState, analysis: ProgramAnalysis) {
  let keys = state.patternWrites;

  if (!keys) {
    const collected = collectUnmodeledWriteKeys(
      state.programPath,
      analysis.table
    );

    keys = new Set([
      ...collected.patternWrites,
      ...collected.patternDeclarations,
      ...collected.optionalSkippedWrites,
    ]);
    state.patternWrites = keys;
  }

  return keys;
}

function closureWritesFor(
  state: FactState,
  cfg: FunctionCFG,
  analysis: ProgramAnalysis
) {
  const cached = state.closureWrites.get(cfg.id);
  if (cached) {
    return cached;
  }
  let captured = state.capturedKeys;
  if (!captured) {
    captured = new Set<string>();
    for (const binding of collectCapturedBindings(state.programPath)) {
      captured.add(analysis.table.keyOf(binding, binding.identifier.name));
    }
    state.capturedKeys = captured;
  }
  const keys = new Set<string>();
  for (const key of collectClosureWriteKeys(cfg, (path, name) =>
    analysis.table.keyOf(path.scope.getBinding(name) ?? null, name)
  )) {
    if (captured.has(key)) {
      keys.add(key);
    }
  }
  state.closureWrites.set(cfg.id, keys);
  return keys;
}

function queryLocation(state: FactState, location: LocationQuery) {
  if (state.sourceMismatch) {
    return unknownFact(
      state,
      null,
      null,
      FACT_REASONS.SOURCE_FINGERPRINT_MISMATCH
    );
  }
  const analysis = ensureAnalysis(state);
  if (!analysis) {
    return unknownFact(state, null, null, FACT_REASONS.MISSING_DEPENDENCY);
  }
  const line = Number(location?.line);
  const rawColumn = location?.column;
  const column = rawColumn == null ? null : Number(rawColumn);
  const validLine = Number.isInteger(line) && line > 0;
  const validColumn =
    column == null || (Number.isInteger(column) && column >= 0);
  if (!validLine || !validColumn) {
    return unknownFact(state, null, null, FACT_REASONS.MISSING_LOCATION);
  }
  const matches: ReferenceAccess[] = [];
  const cfgs: FunctionCFG[] = [
    analysis.program.program,
    ...analysis.program.functions,
  ];
  for (const cfg of cfgs) {
    const layers = analysisFor(state, cfg);
    if (!layers) {
      return unknownFact(state, null, null, FACT_REASONS.MISSING_DEPENDENCY);
    }
    for (const read of layers.references.reads ?? []) {
      if (read.loc?.start?.line !== line) {
        continue;
      }
      if (column != null && read.loc?.start?.column !== column) {
        continue;
      }
      const duplicate = matches.some(
        (entry) =>
          entry.node === read.node &&
          entry.nodeId === read.nodeId &&
          entry.bindingKey === read.bindingKey
      );
      if (!duplicate) {
        matches.push(read);
      }
    }
  }
  if (matches.length === 0) {
    return unknownFact(state, null, null, FACT_REASONS.MISSING_LOCATION);
  }
  if (matches.length > 1) {
    recordReason(state, FACT_REASONS.AMBIGUOUS_LOCATION);
    const ambiguous: AnalysisFact = sealFact({
      schemaVersion: 1,
      engine: "cj-analysis-fact",
      version: state.version,
      snapshotId: snapshotId(state),
      question: "constant-value",
      target: { line, column, matches: matches.length },
      result: FACT_RESULTS.UNKNOWN,
      value: undefined,
      dependencies: [],
      coverage: null,
      reasonCode: FACT_REASONS.AMBIGUOUS_LOCATION,
      reason: reasonText(FACT_REASONS.AMBIGUOUS_LOCATION),
      candidates: matches
        .map((read) => ({
          nodeId: read.nodeId,
          name: read.name,
          bindingKey: read.bindingKey,
          loc: read.loc,
        }))
        .sort(
          (left, right) =>
            (left.loc?.start?.line ?? 0) - (right.loc?.start?.line ?? 0) ||
            (left.loc?.start?.column ?? 0) - (right.loc?.start?.column ?? 0) ||
            left.nodeId - right.nodeId ||
            compareText(left.bindingKey, right.bindingKey) ||
            compareText(left.name, right.name)
        ),
    });

    state.issued.add(ambiguous);

    return ambiguous;
  }

  const [match] = matches;

  return match?.path
    ? queryConstant(state, match.path)
    : unknownFact(state, null, match ?? null, FACT_REASONS.UNMAPPED_READ);
}

/**
 * 记录一条独立证据。同一目标、同一快照下出现不同常量时标记矛盾。
 */
function recordEvidence(
  state: FactState,
  path: NodePath | null | undefined,
  evidence: EvidenceInput
) {
  if (!path?.node) {
    return null;
  }

  const key = nodeIdOf(state, path.node);
  const entry = state.evidence.get(key) ?? [];

  entry.push({
    version: state.version,
    source: String(evidence?.source ?? "unknown"),
    value: evidence?.value,
  });
  state.evidence.set(key, entry);

  const values = entry
    .filter((item) => item.version === state.version)
    .map((item) => item.value);
  const conflicting =
    values.length > 1 && values.some((value) => !Object.is(value, values[0]));

  if (conflicting) {
    markContradiction(state, targetKeyForNode(state, path.node));
  }

  const fact = queryConstant(state, path);

  if (
    fact.result === FACT_RESULTS.PROVEN &&
    values.some((value) => !Object.is(value, fact.value))
  ) {
    markContradiction(state, targetKey(state, fact.target));
  }

  return applyContradictions(state, fact);
}

/** 记录运行时观察；与静态事实冲突时该读取点变为 contradicted。 */
function recordObservation(
  state: FactState,
  path: NodePath | null | undefined,
  observed: PrimitiveConstant
) {
  if (!path?.node) {
    return null;
  }
  const id = nodeIdOf(state, path.node);
  const previous = state.observations.get(id);
  let conflict =
    previous != null &&
    previous.version === state.version &&
    !Object.is(previous.value, observed);
  state.observations.set(id, { version: state.version, value: observed });
  const fact = queryConstant(state, path);
  if (fact.result === FACT_RESULTS.PROVEN && !Object.is(fact.value, observed)) {
    conflict = true;
  }
  if (!conflict) {
    return fact;
  }
  markContradiction(state, targetKey(state, fact.target));
  return applyContradictions(state, fact);
}

/**
 * 检查事实在**当前快照**上是否仍可被守卫采用。
 */
function consumeFact(state: FactState, fact: AnalysisFact | null | undefined) {
  if (!fact) {
    return null;
  }
  if (
    fact.schemaVersion !== 1 ||
    fact.engine !== "cj-analysis-fact" ||
    !state.issued.has(fact)
  ) {
    return refusedFact(state, fact, FACT_REASONS.STALE_SNAPSHOT);
  }
  if (fact.snapshotId !== snapshotId(state) || fact.version !== state.version) {
    return refusedFact(state, fact, FACT_REASONS.STALE_SNAPSHOT);
  }
  if (state.sourceMismatch) {
    return refusedFact(state, fact, FACT_REASONS.SOURCE_FINGERPRINT_MISMATCH);
  }
  return applyContradictions(state, fact);
}

function refusedFact(state: FactState, fact: AnalysisFact, reasonCode: string) {
  recordReason(state, reasonCode);
  const refused: AnalysisFact = sealFact({
    ...fact,
    result: FACT_RESULTS.UNKNOWN,
    value: undefined,
    dependencies: [],
    coverage: null,
    reasonCode,
    reason: reasonText(reasonCode),
  });
  state.issued.add(refused);
  return refused;
}

function advanceState(state: FactState) {
  state.version += 1;
  state.analysis = null;
  state.analyzerFailed = false;
  state.taint = null;
  state.memberWrites = null;
  state.readMaps.clear();
  state.closureWrites.clear();
  state.capturedKeys = null;
  state.patternWrites = null;
  state.classStarts.clear();
  state.facts.clear();
  state.evidence.clear();
  state.observations.clear();
  state.contradictions.clear();

  return snapshotId(state);
}

function checkSource(state: FactState, actualHash: string | null | undefined) {
  if (state.sourceMismatch) {
    return false;
  }

  if (state.sourceHash != null && actualHash !== state.sourceHash) {
    state.sourceMismatch = true;

    return false;
  }

  return true;
}

function factStats(state: FactState) {
  let provenCount = 0;
  let unknownCount = 0;
  let contradictedCount = 0;

  for (const fact of state.facts.values()) {
    if (state.contradictions.has(targetKey(state, fact.target))) {
      contradictedCount += 1;
    } else if (fact.result === FACT_RESULTS.PROVEN) {
      provenCount += 1;
    } else {
      unknownCount += 1;
    }
  }

  return {
    version: state.version,
    snapshotId: snapshotId(state),
    queries: state.queries,
    cacheHits: state.cacheHits,
    facts: state.facts.size,
    proven: provenCount,
    unknown: unknownCount,
    contradicted: contradictedCount,
    reasons: Object.fromEntries(
      [...state.reasons.entries()].sort(([left], [right]) =>
        compareText(left, right)
      )
    ),
  };
}

function targetOf(
  state: FactState,
  path: NodePath | null | undefined,
  read: ReferenceAccess | null | undefined
) {
  const node = path?.node ?? read?.node ?? null;

  return {
    node: nodeIdOf(state, node),
    nodeId: read?.nodeId ?? null,
    name: t.isIdentifier(node) ? node.name : (read?.name ?? null),
    bindingKey: read?.bindingKey ?? null,
    accessPath: read?.accessPath ?? null,
    loc: node?.loc ?? read?.loc ?? null,
  };
}

function targetKeyForNode(state: FactState, node: t.Node) {
  return `${state.version}|${nodeIdOf(state, node)}`;
}

function targetKey(state: FactState, target: FactTarget) {
  return `${state.version}|${target.node}`;
}

function hasImpreciseControl(abstract: AbstractResult | null) {
  return (abstract?.limitations ?? []).some(
    (limitation) =>
      limitation.code === "try-statement" ||
      limitation.code === "implicit-throw" ||
      limitation.code === "with-statement"
  );
}

/**
 * 读取点之后出现 class 时，static block / computed key / decorator 可能改写
 * 外层绑定，而 CFG 不建模这些写入。
 */
function afterClassEffect(state: FactState, cfg: FunctionCFG, node: t.Node) {
  let start = state.classStarts.get(cfg.id);

  if (start === undefined) {
    start = firstClassStart(cfg);
    state.classStarts.set(cfg.id, start);
  }

  if (start == null) {
    return false;
  }

  return typeof node.start !== "number" || node.start >= start;
}

function firstClassStart(cfg: FunctionCFG) {
  const root = cfg.path;

  if (!root?.node) {
    return null;
  }

  let start = Number.POSITIVE_INFINITY;

  root.traverse({
    Function(path) {
      path.skip();
    },
    Class(path) {
      const classStart = path.node.start;
      start = Math.min(start, typeof classStart === "number" ? classStart : 0);
      path.skip();
    },
  });

  return start === Number.POSITIVE_INFINITY ? null : start;
}

/** 读取点是否位于自身声明的初始化器内（`let x = x + 1` 的 TDZ 读取）。 */
function isInsideOwnInitializer(binding: Binding, node: t.Node) {
  const declarator = binding?.path;

  if (!declarator?.isVariableDeclarator?.()) {
    return false;
  }

  const id = declarator.node?.id;
  const init = declarator.node?.init;

  return containsNode(id, node) || containsNode(init, node);
}

function containsNode(root: t.Node | null | undefined, node: t.Node) {
  if (
    !root ||
    root.start == null ||
    root.end == null ||
    node.start == null ||
    node.end == null
  ) {
    return false;
  }

  return node.start >= root.start && node.end <= root.end;
}

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}
