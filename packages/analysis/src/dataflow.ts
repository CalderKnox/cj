import { positiveInteger } from "@cj/core/shared/budgets.js";

import type { FunctionCFG } from "./cfg.js";
import {
  buildDefUse,
  collectLimitations,
  compareFindings,
  countKeys,
  declarationSite,
  definitionBudget,
  detectDynamicConstructs,
  groupDefinitions,
  groupLivenessDefKeys,
  groupUseKeys,
  joinSets,
  keyBudget,
  orderedWrites,
  setsEqual,
  sortDefinitionStates,
  sortKeyStates,
  transferLiveness,
  transferReaching,
  writeSite,
} from "./dataflow-support.js";
import type {
  DataflowReferenceIndex,
  DefinitionSite,
  DefUseRecord,
} from "./dataflow-types.js";
import { solveMonotone } from "./lattice.js";
import type { BindingTable } from "./op-symbol.js";
import {
  extractReferences,
  accessPathOf,
  collectClosureAccessKeys,
} from "./references.js";

/**
 * 数据流层：只回答“哪些定义到达某点 / 哪些变量在该点活跃”。
 *
 * MECE 边界：
 * - **不判断值**：定义到达与否和具体值无关，值域交给抽象解释；
 * - **不探索路径**：只做 CFG 上的单调不动点，路径可行性交给符号执行；
 * - **不传播污点**：source→sink 交给信息流层；
 * - **只读**：借用 `references.js` 的绑定身份与读写记录，绝不修改 AST。
 *
 * 所有结论都是**保守过近似**：`complete: false` 或 finding 都不是删除证明，
 * 调用方必须与 pass 自身的守卫共同使用。
 *
 */

/** 到达定义分析结果。 */
export interface ReachingDefinitionsResult {
  readonly inStates: Map<number, Set<string>>;
  readonly outStates: Map<number, Set<string>>;
  readonly definitions: DefinitionSite[];
  readonly defUse: Map<string, DefUseRecord[]>;
  readonly converged: boolean;
  readonly iterations: number;
}

/** 活跃变量分析结果。 */
export interface LivenessResult {
  readonly inStates: Map<number, Set<string>>;
  readonly outStates: Map<number, Set<string>>;
  readonly converged: boolean;
  readonly iterations: number;
}

/** 数据流分析的可复用输入。 */
export interface DataflowOptions {
  readonly references?: DataflowReferenceIndex | null;
  readonly definitions?: readonly DefinitionSite[];
  readonly maxIterations?: number;
}

/** 建议性数据流 finding，不得单独作为删除证明。 */
export interface DataflowFinding {
  readonly code: "unreachable-node" | "possibly-dead-definition";
  readonly nodeId: number;
  readonly severity: "info";
  readonly message: string;
  readonly definitionId?: string;
  readonly bindingKey?: string;
  readonly accessPath?: string;
}

/**
 * 把引用索引中的声明定义（`entryDefs` + `defs`）与写入（`writes`）
 * 归一成唯一的数据流定义点。
 *
 * - 声明定义保留引用层的 `dN` id；
 * - 写入按 CFG 节点顺序分配 `w0`、`w1`… 合成 id；
 * - `accessPath` 在字段写入时可能跨节点重复，数据流本身按 `bindingKey`
 *   工作，保留 `accessPath` 仅供消费者使用。
 *
 * @param {object} index - `extractReferences()` 返回的引用索引
 * @returns {DefinitionSite[]}
 */
export function collectDefinitions(
  index: DataflowReferenceIndex | null | undefined
) {
  if (!index) {
    throw new TypeError("collectDefinitions() expects a references index");
  }

  const definitions: DefinitionSite[] = [];
  const seen = new Set<string>();

  const push = (definition: DefinitionSite) => {
    if (seen.has(definition.id)) {
      return;
    }

    seen.add(definition.id);
    definitions.push(definition);
  };

  for (const record of index.entryDefs ?? []) {
    push(declarationSite(record));
  }

  for (const record of index.defs ?? []) {
    push(declarationSite(record));
  }

  const writes = orderedWrites([...(index.writes ?? [])]);

  for (let indexInOrder = 0; indexInOrder < writes.length; indexInOrder++) {
    const write = writes[indexInOrder];

    if (write) {
      push(writeSite(write, `w${indexInOrder}`));
    }
  }

  return definitions;
}

/**
 * 前向 may 到达定义分析。
 *
 * 每个节点的 transfer 为“先 kill 同一 `bindingKey` 的全部定义，再 gen 本节点
 * 的声明与写入”；入口定义（参数 / 提升 / 导入）在 `cfg.entry` 被 gen。
 * `defUse` 记录每个定义在哪些读取点仍然到达。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {{
 *   references?: object | null,
 *   definitions?: DefinitionSite[],
 *   maxIterations?: number,
 * }} [options] - 可复用已提取的引用索引与定义表
 * @returns {ReachingDefinitionsResult}
 */
export function analyzeReachingDefinitions(
  cfg: FunctionCFG,
  options: DataflowOptions = {}
) {
  if (!cfg) {
    throw new TypeError("analyzeReachingDefinitions() expects a CFG");
  }

  // SAFETY: extractReferences() returns the reference index contract consumed here.
  const references =
    options.references ?? (extractReferences(cfg) as DataflowReferenceIndex);
  const definitions = [
    ...(options.definitions ?? collectDefinitions(references)),
  ];
  const groups = groupDefinitions(definitions);

  const empty = new Set<string>();

  const solved = solveMonotone({
    nodeIds: cfg.nodes.map((node) => node.id),
    successors: cfg.successors,
    predecessors: cfg.predecessors,
    direction: "forward",
    entryState: empty,
    transfer: (nodeId, state) => transferReaching(nodeId, state, groups),
    join: joinSets,
    equal: setsEqual,
    maxIterations: positiveInteger(
      options.maxIterations,
      definitionBudget(cfg, definitions.length)
    ),
  });

  sortDefinitionStates(solved.inStates, groups.rank);
  sortDefinitionStates(solved.outStates, groups.rank);
  const defUse = buildDefUse(references, definitions, groups, solved.inStates);

  return {
    inStates: solved.inStates,
    outStates: solved.outStates,
    definitions,
    defUse,
    converged: solved.converged,
    iterations: solved.iterations,
  };
}

/**
 * 后向 may 活跃变量分析（按 `bindingKey`）。
 *
 * `liveIn = use ∪ (liveOut − def)`，`liveOut` 为所有后继 `liveIn` 的并集。
 * 入口定义（参数 / 提升 / 导入）视为来自过程外，不参与入口节点的 kill；
 * 字段写入只影响属性、不影响根绑定的活跃性，因此不计入 kill。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {{
 *   references?: object | null,
 *   definitions?: DefinitionSite[],
 *   maxIterations?: number,
 * }} [options] - 可复用已提取的引用索引与定义表
 * @returns {LivenessResult}
 */
export function analyzeLiveness(
  cfg: FunctionCFG,
  options: DataflowOptions = {}
) {
  if (!cfg) {
    throw new TypeError("analyzeLiveness() expects a CFG");
  }

  // SAFETY: extractReferences() returns the reference index contract consumed here.
  const references =
    options.references ?? (extractReferences(cfg) as DataflowReferenceIndex);
  const definitions = [
    ...(options.definitions ?? collectDefinitions(references)),
  ];
  const useByNode = groupUseKeys([...(references.reads ?? [])]);
  const defByNode = groupLivenessDefKeys(references, definitions);
  const keyCount = countKeys(useByNode, defByNode);

  const solved = solveMonotone({
    nodeIds: cfg.nodes.map((node) => node.id),
    successors: cfg.successors,
    predecessors: cfg.predecessors,
    direction: "backward",
    entryState: new Set<string>(),
    transfer: (nodeId, state) =>
      transferLiveness(cfg, nodeId, state, useByNode, defByNode),
    join: joinSets,
    equal: setsEqual,
    maxIterations: positiveInteger(
      options.maxIterations,
      keyBudget(cfg, keyCount)
    ),
  });

  sortKeyStates(solved.inStates);
  sortKeyStates(solved.outStates);

  return {
    inStates: solved.inStates,
    outStates: solved.outStates,
    converged: solved.converged,
    iterations: solved.iterations,
  };
}

/**
 * 组合到达定义、活跃变量、发现与限制，形成可直接写入审计的稳定聚合。
 *
 * findings 仅是**建议性证据**（`severity: "info"`）：
 * `unreachable-node` 来自 CFG 可达性，`possibly-dead-definition` 表示该写入
 * 在当前建模内没有到达任何读取，**不是**可删除证明。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {{
 *   references?: object | null,
 *   definitions?: DefinitionSite[],
 *   maxIterations?: number,
 * }} [options]
 * @returns {{
 *   cfg: object,
 *   references: object,
 *   definitions: DefinitionSite[],
 *   reachingDefinitions: ReachingDefinitionsResult,
 *   liveVariables: LivenessResult,
 *   defUse: Map<string, DefUseRecord[]>,
 *   findings: object[],
 *   limitations: string[],
 *   complete: boolean,
 *   converged: boolean,
 * }}
 */
export function buildDataFlow(cfg: FunctionCFG, options: DataflowOptions = {}) {
  if (!cfg) {
    throw new TypeError("buildDataFlow() expects a CFG");
  }

  // SAFETY: extractReferences() returns the reference index contract consumed here.
  const references =
    options.references ?? (extractReferences(cfg) as DataflowReferenceIndex);
  const definitions = [
    ...(options.definitions ?? collectDefinitions(references)),
  ];

  const shared = {
    references,
    definitions,
    maxIterations: options.maxIterations,
  };

  const reachingDefinitions = analyzeReachingDefinitions(cfg, shared);
  const liveVariables = analyzeLiveness(cfg, shared);

  const findings: DataflowFinding[] = [];

  for (const nodeId of [...(cfg.unreachable ?? [])].sort(
    (left, right) => left - right
  )) {
    findings.push({
      code: "unreachable-node",
      nodeId,
      severity: "info",
      message: "该节点在 CFG 中不可达，相关语句不会执行",
    });
  }

  for (const definition of definitions) {
    if (definition.field) {
      continue;
    }

    if (definition.kind !== "assignment" && definition.kind !== "update") {
      continue;
    }

    const uses = reachingDefinitions.defUse.get(definition.id) ?? [];

    if (uses.length > 0) {
      continue;
    }

    findings.push({
      code: "possibly-dead-definition",
      nodeId: definition.nodeId,
      severity: "info",
      definitionId: definition.id,
      bindingKey: definition.bindingKey,
      accessPath: definition.accessPath,
      message: "该写入在当前建模内没有到达任何读取，仅作提示，不构成删除证明",
    });
  }

  findings.sort(compareFindings);

  const dynamic = detectDynamicConstructs(cfg);

  const limitations = collectLimitations({
    cfg,
    references,
    definitions,
    dynamic,
  });

  const closures = collectClosureAccessKeys(cfg, (path, name) => {
    // SAFETY: reference indexes always carry the BindingTable built by extractReferences().
    const table = references.table as BindingTable;

    return accessPathOf(path, table) ?? `global:${name}`;
  });

  const closureAccess = closures.reads.size > 0 || closures.writes.size > 0;

  if (closureAccess) {
    limitations.push("闭包读取 / 写入对数据流与活跃性不可见");
  }

  const dynamicMembers = [
    ...(references.reads ?? []),
    ...(references.writes ?? []),
  ].some((record) => record.accessPath?.includes("[*]"));

  const converged = reachingDefinitions.converged && liveVariables.converged;

  // complete 必须覆盖“数据流自身无法精确建模”的结构，而不仅是 eval/with。
  const complete =
    converged &&
    dynamic.length === 0 &&
    !closureAccess &&
    !dynamicMembers &&
    limitations.length === 0;

  return {
    cfg,
    references,
    definitions,
    reachingDefinitions,
    liveVariables,
    defUse: reachingDefinitions.defUse,
    findings,
    limitations,
    complete,
    converged,
  };
}

/** 单张 CFG 的组合数据流结果。 */
export type DataflowResult = ReturnType<typeof buildDataFlow>;

export type {
  DataflowReferenceIndex,
  DefinitionKind,
  DefinitionSite,
  DefUseRecord,
} from "./dataflow-types.js";
