import { runAbstractInterpretation } from "../../../insights/abstract-interpretation.js";
import { createProgramAnalysis } from "../../../insights/program-analysis.js";
import { collectGlobalTaint } from "../../../utils/globals.js";
import {
  isGlobalBindingWritableByDynamicCode,
  isNonWritableGlobalBinding,
} from "../../../utils/scope.js";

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

/** 事实结论。 */
export const FACT_RESULTS = Object.freeze({
  PROVEN: "proven",
  UNKNOWN: "unknown",
  CONTRADICTED: "contradicted",
});

/** 稳定原因码；写入审计后不再改名。 */
export const FACT_REASONS = Object.freeze({
  SOURCE_FINGERPRINT_MISMATCH: "source-fingerprint-mismatch",
  STALE_SNAPSHOT: "stale-snapshot",
  MISSING_BINDING: "missing-binding",
  MISSING_DEPENDENCY: "missing-dependency",
  UNMAPPED_READ: "unmapped-read",
  AMBIGUOUS_LOCATION: "ambiguous-location",
  MISSING_LOCATION: "missing-location",
  DYNAMIC_SCOPE: "dynamic-scope",
  CLASS_EFFECT: "class-effect",
  NOT_CONVERGED: "not-converged",
  BUDGET_EXHAUSTED: "budget-exhausted",
  UNSUPPORTED_CONTROL: "unsupported-control",
  CLOSURE_WRITE: "closure-write",
  NON_WRITABLE_GLOBAL: "non-writable-global",
  DYNAMIC_CODE_GLOBAL_WRITE: "dynamic-code-global-write",
  UNINITIALIZED: "uninitialized",
  NON_CONSTANT_JOIN: "non-constant-join",
  SIGNED_ZERO_AMBIGUITY: "signed-zero-ambiguity",
  SAME_NODE_WRITE: "same-node-write",
  NOT_PROVEN: "not-proven",
  CONTRADICTED: "contradicted",
});

const LEXICAL_KINDS = new Set(["let", "const", "class"]);

/**
 * 建立一个绑定到当前 AST 快照的事实存储。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @param {{
 *   sourceHash?: string,
 *   astVersion?: number,
 *   maxIterations?: number,
 *   maxFacts?: number,
 * }} [options]
 * @returns {object}
 */
export function createAnalysisFacts(programPath, options = {}) {
  if (!programPath?.isProgram?.()) {
    throw new TypeError("createAnalysisFacts() expects a Program NodePath");
  }

  const state = createFactState(programPath, options);

  return {
    version: () => state.version,
    snapshotId: () => snapshotId(state),
    checkSource: (actualHash) => checkSource(state, actualHash),
    advance: () => advanceState(state),
    queryConstant: (path) => queryConstant(state, path),
    queryLocation: (location) => queryLocation(state, location),
    recordEvidence: (path, evidence) => recordEvidence(state, path, evidence),
    recordObservation: (path, observed) =>
      recordObservation(state, path, observed),
    consume: (fact) => consumeFact(state, fact),
    stats: () => factStats(state),
  };
}

function createFactState(programPath, options) {
  return {
    programPath,
    options,
    sourceHash: options.sourceHash ?? null,
    astVersion: Number.isInteger(options.astVersion) ? options.astVersion : 0,
    maxFacts: positiveInteger(options.maxFacts, 10_000),
    version: 0,
    sourceMismatch: false,
    analysis: null,
    analyzerFailed: false,
    taint: null,
    readMaps: new Map(),
    nodeIds: new WeakMap(),
    nextNodeId: 0,
    facts: new Map(),
    evidence: new Map(),
    observations: new Map(),
    contradictions: new Set(),
    queries: 0,
    cacheHits: 0,
    reasons: new Map(),
  };
}

function snapshotId(state) {
  return `${state.sourceHash ?? "no-source"}:${state.astVersion}:${state.version}`;
}

function ensureAnalysis(state) {
  if (state.analysis || state.analyzerFailed) {
    return state.analysis;
  }

  try {
    state.programPath.scope.crawl();
    state.analysis = createProgramAnalysis(state.programPath);
    state.taint = collectGlobalTaint(state.programPath);
  } catch {
    state.analyzerFailed = true;
    state.analysis = null;
  }

  return state.analysis;
}

function analysisFor(state, cfg) {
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
      state.options.maxIterations == null
        ? analysis.abstractFor(cfg)
        : runAbstractInterpretation(cfg, {
            table: analysis.table,
            references,
            maxIterations: state.options.maxIterations,
          });

    if (!abstract) {
      return null;
    }

    return { analysis, references, dataflow, abstract };
  } catch {
    return null;
  }
}

function cfgFor(state, path) {
  const analysis = ensureAnalysis(state);

  if (!analysis) {
    return null;
  }

  let current = path;

  while (current) {
    if (current.isProgram?.()) {
      return analysis.program.program;
    }

    if (current.isFunction?.()) {
      const cfg = analysis.program.functionByNode.get(current.node);

      if (cfg) {
        return cfg;
      }
    }

    current = current.parentPath;
  }

  return analysis.program.program;
}

function readMapFor(state, cfg, references) {
  const cached = state.readMaps.get(cfg.id);

  if (cached) {
    return cached;
  }

  const reads = new Map();

  for (const read of references.reads ?? []) {
    if (read.node && !reads.has(read.node)) {
      reads.set(read.node, read);
    }
  }

  state.readMaps.set(cfg.id, reads);

  return reads;
}

function nodeIdOf(state, node) {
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

function recordReason(state, reasonCode) {
  state.reasons.set(reasonCode, (state.reasons.get(reasonCode) ?? 0) + 1);
}

function factKey(fact) {
  return `${fact.version}|${fact.target.node}|${fact.target.bindingKey}|${fact.question}`;
}

function remember(state, fact) {
  if (state.facts.size >= state.maxFacts) {
    recordReason(state, FACT_REASONS.BUDGET_EXHAUSTED);

    return fact;
  }

  state.facts.set(factKey(fact), fact);

  return fact;
}

function unknownFact(state, path, read, reasonCode, details = {}) {
  recordReason(state, reasonCode);

  return remember(state, {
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
  });
}

function provenFact(state, path, read, value, dependencies, coverage) {
  const fact = {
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

  return remember(state, applyContradictions(state, fact));
}

function applyContradictions(state, fact) {
  const key = targetKey(state, fact.target);

  if (!state.contradictions.has(key)) {
    return fact;
  }

  return {
    ...fact,
    result: FACT_RESULTS.CONTRADICTED,
    reasonCode: FACT_REASONS.CONTRADICTED,
    reason: reasonText(FACT_REASONS.CONTRADICTED),
  };
}

function queryConstant(state, path) {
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

  const binding = path.scope?.getBinding?.(node.name) ?? null;

  if (!binding) {
    return unknownFact(state, path, null, FACT_REASONS.MISSING_BINDING);
  }

  if (isNonWritableGlobalBinding(binding)) {
    return unknownFact(state, path, null, FACT_REASONS.NON_WRITABLE_GLOBAL);
  }

  ensureAnalysis(state);

  if (isGlobalBindingWritableByDynamicCode(binding, state.taint)) {
    return unknownFact(
      state,
      path,
      null,
      FACT_REASONS.DYNAMIC_CODE_GLOBAL_WRITE
    );
  }

  const cfg = cfgFor(state, path);

  if (!cfg) {
    return unknownFact(state, path, null, FACT_REASONS.MISSING_DEPENDENCY);
  }

  const layers = analysisFor(state, cfg);

  if (!layers) {
    return unknownFact(state, path, null, FACT_REASONS.MISSING_DEPENDENCY);
  }

  const { references, dataflow, abstract } = layers;
  const read = readMapFor(state, cfg, references).get(node);

  if (!read) {
    return unknownFact(state, path, null, FACT_REASONS.UNMAPPED_READ);
  }

  // 引用索引在提取时已经解析了 Babel Binding；`scope.crawl()` 之后
  // Binding 对象会换新身份，再次 `table.keyOf()` 会得到不同的 key。
  // 读取记录里的 key 才是与该 CFG / 状态同一快照的权威身份。
  const bindingKey = read.bindingKey;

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

  const cacheKey = `${state.version}|${nodeIdOf(state, node)}|${bindingKey}|constant-value`;
  const cached = state.facts.get(cacheKey);

  if (cached) {
    state.cacheHits += 1;

    return applyContradictions(state, cached);
  }

  const coverage = {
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

  if (afterClassEffect(cfg, node)) {
    return unknownFact(state, path, read, FACT_REASONS.CLASS_EFFECT, {
      coverage,
    });
  }

  const point = abstract.states?.get?.(read.nodeId);

  if (!point) {
    return unknownFact(state, path, read, FACT_REASONS.MISSING_DEPENDENCY, {
      coverage,
    });
  }

  const value = point.before?.get(bindingKey);

  if (!value) {
    const uninitialized =
      LEXICAL_KINDS.has(binding.kind) &&
      (isInsideOwnInitializer(binding, node) ||
        (binding.path?.node?.start ?? 0) > (node.start ?? 0));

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

  const reaching = dataflow.reachingDefinitions?.inStates?.get(read.nodeId);

  if (!reaching) {
    return unknownFact(state, path, read, FACT_REASONS.MISSING_DEPENDENCY, {
      coverage,
    });
  }

  const dependencies = [...reaching]
    .map((id) => dataflow.definitions.find((entry) => entry.id === id))
    .filter((entry) => entry && entry.bindingKey === bindingKey)
    .map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      nodeId: entry.nodeId,
      loc: entry.loc ?? null,
    }))
    .sort(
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
 *
 * @param {object} dataflow
 * @param {{ node?: object, nodeId?: number }} read
 * @param {string} bindingKey
 * @returns {object | null}
 */
function sameNodeWriteBeforeRead(dataflow, read, bindingKey) {
  const readStart = read?.node?.start ?? null;

  if (readStart == null) {
    return null;
  }

  for (const definition of dataflow.definitions ?? []) {
    if (definition.bindingKey !== bindingKey) {
      continue;
    }

    if (definition.nodeId !== read.nodeId) {
      continue;
    }

    if (definition.kind !== "assignment" && definition.kind !== "update") {
      continue;
    }

    const writeStart = definition.loc?.start?.index ?? definition.node?.start;

    if (writeStart == null || writeStart <= readStart) {
      return definition;
    }
  }

  return null;
}

function queryLocation(state, location) {
  const analysis = ensureAnalysis(state);

  if (!analysis) {
    return unknownFact(state, null, null, FACT_REASONS.MISSING_DEPENDENCY);
  }

  const line = Number(location?.line);
  const column = location?.column == null ? null : Number(location.column);
  const matches = [];
  const cfgs = [analysis.program.program, ...analysis.program.functions];

  for (const cfg of cfgs) {
    const layers = analysisFor(state, cfg);

    if (!layers) {
      continue;
    }

    for (const read of layers.references.reads ?? []) {
      if (read.loc?.start?.line !== line) {
        continue;
      }

      if (column != null && read.loc?.start?.column !== column) {
        continue;
      }

      if (!matches.some((entry) => entry.node === read.node)) {
        matches.push(read);
      }
    }
  }

  if (matches.length === 0) {
    return unknownFact(state, null, null, FACT_REASONS.MISSING_LOCATION);
  }

  if (matches.length > 1) {
    recordReason(state, FACT_REASONS.AMBIGUOUS_LOCATION);

    return {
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
            (left.loc?.start?.column ?? 0) - (right.loc?.start?.column ?? 0)
        ),
    };
  }

  return matches[0].path
    ? queryConstant(state, matches[0].path)
    : unknownFact(state, null, matches[0], FACT_REASONS.UNMAPPED_READ);
}

/**
 * 记录一条独立证据。同一目标、同一快照下出现不同常量时标记矛盾。
 */
function recordEvidence(state, path, evidence) {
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

  const provenValues = new Map(
    entry.map((item) => [String(item.source), item.value])
  );

  if (provenValues.size > 1) {
    const first = provenValues.values().next().value;
    const conflicting = [...provenValues.values()].some(
      (value) => !Object.is(value, first)
    );

    if (conflicting) {
      state.contradictions.add(targetKeyForNode(state, path.node));
    }
  }

  return queryConstant(state, path);
}

/** 记录运行时观察；与静态事实冲突时该读取点变为 contradicted。 */
function recordObservation(state, path, observed) {
  if (!path?.node) {
    return null;
  }

  state.observations.set(nodeIdOf(state, path.node), {
    version: state.version,
    value: observed,
  });

  const fact = queryConstant(state, path);

  if (fact.result === FACT_RESULTS.PROVEN && !Object.is(fact.value, observed)) {
    state.contradictions.add(targetKey(state, fact.target));
  }

  return queryConstant(state, path);
}

/**
 * 检查事实在**当前快照**上是否仍可被守卫采用。
 */
function consumeFact(state, fact) {
  if (!fact) {
    return null;
  }

  if (fact.snapshotId !== snapshotId(state) || fact.version !== state.version) {
    return {
      ...fact,
      result: FACT_RESULTS.UNKNOWN,
      reasonCode: FACT_REASONS.STALE_SNAPSHOT,
      reason: reasonText(FACT_REASONS.STALE_SNAPSHOT),
    };
  }

  return applyContradictions(state, fact);
}

function advanceState(state) {
  state.version += 1;
  state.analysis = null;
  state.analyzerFailed = false;
  state.readMaps.clear();

  return snapshotId(state);
}

function checkSource(state, actualHash) {
  if (
    state.sourceHash != null &&
    actualHash != null &&
    actualHash !== state.sourceHash
  ) {
    state.sourceMismatch = true;

    return false;
  }

  return true;
}

function factStats(state) {
  let provenCount = 0;
  let unknownCount = 0;
  let contradictedCount = 0;

  for (const fact of state.facts.values()) {
    if (fact.result === FACT_RESULTS.PROVEN) {
      provenCount += 1;
    } else if (fact.result === FACT_RESULTS.CONTRADICTED) {
      contradictedCount += 1;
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

function targetOf(state, path, read) {
  const node = path?.node ?? read?.node ?? null;

  return {
    node: nodeIdOf(state, node),
    nodeId: read?.nodeId ?? null,
    name: node?.name ?? read?.name ?? null,
    bindingKey: read?.bindingKey ?? null,
    accessPath: read?.accessPath ?? null,
    loc: node?.loc ?? read?.loc ?? null,
  };
}

function targetKeyForNode(state, node) {
  return `${state.version}|${nodeIdOf(state, node)}`;
}

function targetKey(state, target) {
  return `${state.version}|${target.node}`;
}

function hasImpreciseControl(abstract) {
  return (abstract?.limitations ?? []).some(
    (limitation) =>
      limitation.code === "try-statement" ||
      limitation.code === "with-statement"
  );
}

/** 读取点是否位于自身声明的初始化器内（`let x = x + 1` 的 TDZ 读取）。 */
function isInsideOwnInitializer(binding, node) {
  const declarator = binding?.path;

  if (!declarator?.isVariableDeclarator?.()) {
    return false;
  }

  const init = declarator.node?.init;

  if (!init || node.start == null || init.start == null) {
    return false;
  }

  return (
    node.start >= init.start &&
    node.end != null &&
    init.end != null &&
    node.end <= init.end
  );
}

/**
 * 读取点之后出现 class 时，static block / computed key / decorator 可能改写
 * 外层绑定，而 CFG 不建模这些写入。
 */
function afterClassEffect(cfg, node) {
  const root = cfg.path;

  if (!root?.node || node.start == null) {
    return false;
  }

  let start = Number.POSITIVE_INFINITY;

  root.traverse({
    Function(path) {
      path.skip();
    },
    Class(path) {
      start = Math.min(start, path.node.start ?? 0);
      path.skip();
    },
  });

  return start !== Number.POSITIVE_INFINITY && node.start >= start;
}

function reasonText(reasonCode) {
  switch (reasonCode) {
    case FACT_REASONS.SOURCE_FINGERPRINT_MISMATCH: {
      return "源码指纹与快照不匹配";
    }

    case FACT_REASONS.STALE_SNAPSHOT: {
      return "事实来自已失效的旧快照";
    }

    case FACT_REASONS.MISSING_BINDING: {
      return "读取点没有可解析的绑定";
    }

    case FACT_REASONS.MISSING_DEPENDENCY: {
      return "所需的数据流 / 抽象解释层不可用";
    }

    case FACT_REASONS.UNMAPPED_READ: {
      return "读取点不在引用索引中";
    }

    case FACT_REASONS.AMBIGUOUS_LOCATION: {
      return "位置对应多个读取点";
    }

    case FACT_REASONS.MISSING_LOCATION: {
      return "位置没有对应读取点";
    }

    case FACT_REASONS.DYNAMIC_SCOPE: {
      return "直接 eval / with 使结论不可靠";
    }

    case FACT_REASONS.CLASS_EFFECT: {
      return "读取点之前存在 class 求值效果";
    }

    case FACT_REASONS.NOT_CONVERGED: {
      return "抽象解释未收敛";
    }

    case FACT_REASONS.BUDGET_EXHAUSTED: {
      return "分析预算耗尽";
    }

    case FACT_REASONS.UNSUPPORTED_CONTROL: {
      return "try / with 等控制结构未精确建模";
    }

    case FACT_REASONS.CLOSURE_WRITE: {
      return "闭包写入使绑定值不可证明";
    }

    case FACT_REASONS.UNINITIALIZED: {
      return "读取可能处于 TDZ / 未初始化";
    }

    case FACT_REASONS.NON_CONSTANT_JOIN: {
      return "汇合后的值不是单一常量";
    }

    case FACT_REASONS.SIGNED_ZERO_AMBIGUITY: {
      return "汇合丢失了正零 / 负零符号";
    }

    case FACT_REASONS.CONTRADICTED: {
      return "同一前提下独立证据相互矛盾";
    }

    default: {
      return "当前快照无法证明该读取点是常量";
    }
  }
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}
