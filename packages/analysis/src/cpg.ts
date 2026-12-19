import type { CallOp } from "./call-op.js";
import { buildCallGraph } from "./callgraph.js";
import type { CallGraph } from "./callgraph.js";
import { buildControlDependence } from "./cdg.js";
import type { ProgramCFGResult, FunctionCFG } from "./cfg.js";
import {
  CPG_EDGE_KINDS,
  addEdge,
  addNode,
  compareNodeIds,
  compareText,
  createGraphState,
  normalizeBudgets,
  toCpgSourceLocation,
} from "./cpg-graph.js";
import type {
  CpgEdge,
  CpgFields,
  CpgNode,
  GraphBudgets,
  GraphState,
} from "./cpg-graph.js";
import { verifyCPG } from "./cpg-verify.js";
import type { CpgDiagnostic } from "./cpg-verify.js";
import { buildDataFlow } from "./dataflow.js";
import type { DataflowResult } from "./dataflow.js";
import {
  createBindingNodes,
  createDefinitionAndUseNodes,
  createFlowEdges,
  createRefEdges,
  detectClosureCrossFunction,
} from "./dug.js";
import { buildProgramIR } from "./ir.js";
import { isFunctionNode } from "./op-ast.js";
import { rootSymbolOf } from "./op-symbol.js";
import { provenanceOf } from "./provenance.js";

/**
 * 代码属性图（CPG）：把已有的结构层、引用层、数据流层与过程间层投影成
 * **一张**带类型的节点 / 边图。它不新增分析语义，也不重复计算任何层已经
 * 给出的事实；它只做身份统一与连接，因此属于编排 / 基础设施，而不是第
 * 11 个 MECE 分析层。
 *
 * 节点：
 *
 * - `Function`：Program / 函数 CFG（`cfgId`、入口、出口）；
 * - `CfgNode`：CFG 节点（保留 `cfgKind` 与 `astType`）；
 * - `Binding`：绑定身份（`bN` / `global:name` / `this`）；
 * - `Definition`：定义点（声明、写入、更新、参数 / 提升 / 导入 / catch）；
 * - `Use`：读取点；
 * - `Call`：`js.call` / `js.tagged_template` op。
 *
 * 边：
 *
 * - `CONTAINS`：函数 → CFG 节点 → 定义 / 读取 / 调用；
 * - `CFG`：CFG 节点之间的控制流，`label` 保留 `next` / `true` / `false` …；
 * - `CDG`：控制依赖（测试 / 控制谓词 → 被控制节点）；
 * - `FLOWS_TO`：同一 CFG 节点内“读取 → 定义”，补足语句级 DUG 的缺边；
 * - `REF`：定义 / 读取 / 调用 → 绑定（Reference Graph）；
 * - `REACHING_DEF`：定义 → 读取（may Def-Use Graph，即 DUG / DFG 边）；
 * - `CALL`：调用点 → 被调函数（Call Graph）。
 *
 * 与 Joern 的对应关系：CFG 对应 `CFG`，PDG 对应 `CDG ∪ REACHING_DEF`，
 * Reference Graph 对应 `REF`，Call Graph 对应 `CALL`。本仓库的 CFG 是
 * 语句级而非 AST 级，因此没有单独的 AST 边层；`FLOWS_TO` 是语句内部
 * 表达式顺序的保守替代。详细契约见 `docs/cpg.md`。
 *
 * 约束：只读、确定、有界、fail-closed。所有 id 由构建顺序决定，边在返回前
 * 按 (kind, from, to, label) 稳定排序；超预算时显式 `truncated: true` 并令
 * `complete: false`，绝不静默丢证据。
 */

export { CPG_BUDGETS, CPG_EDGE_KINDS, CPG_NODE_TYPES } from "./cpg-graph.js";

/** CPG 结构版本；缓存 / 审计键的一部分。 */
export const CPG_VERSION = 1;

const EDGE_RANK: ReadonlyMap<string, number> = new Map(
  CPG_EDGE_KINDS.map((kind, index) => [kind, index])
);

type ProgramIR = ReturnType<typeof buildProgramIR>;
type NodeBudget = Pick<GraphBudgets, "maxNodes">;
type CdgBudget = Pick<GraphBudgets, "maxCdgEdges" | "maxCdgNodes">;

/** 带稳定文本 id 的最终 CPG 边。 */
export interface CPGEdge extends CpgEdge {
  readonly id: string;
}

/** CPG 节点 / 边统计。 */
export interface CPGStats {
  readonly functions: number;
  readonly cfgNodes: number;
  readonly bindings: number;
  readonly definitions: number;
  readonly uses: number;
  readonly calls: number;
  readonly nodes: number;
  readonly edges: number;
  readonly byType: Readonly<Record<string, number>>;
  readonly byKind: Readonly<Record<string, number>>;
}

/** 校验前的 CPG 结构投影。 */
export interface CPGGraph {
  readonly schemaVersion: 1;
  readonly version: number;
  readonly engine: "cj-cpg";
  readonly nodes: CpgNode[];
  readonly edges: CPGEdge[];
  readonly stats: CPGStats;
  readonly structureComplete: boolean;
  readonly callComplete: boolean;
  readonly dugComplete: boolean;
  readonly cdgComplete: boolean | null;
}

/** 带结构校验与预算元数据的 CPG 输出。 */
export interface CPGResult extends CPGGraph {
  readonly diagnostics: CpgDiagnostic[];
  readonly complete: boolean;
  readonly state: "complete" | "degraded" | "contradictory";
  readonly sourceHash: string | null;
  readonly provenance: {
    readonly sourceHash: string | null;
    readonly binding: "bound" | "unbound" | "not-applicable";
    readonly truncated: boolean;
    readonly conflicts: readonly string[];
    readonly limitations: readonly string[];
    readonly state: "complete" | "degraded" | "contradictory";
  };
  readonly truncated: boolean;
  readonly limitations: string[];
}

/** CPG 构建可复用的上游结果与预算。 */
export interface BuildCPGOptions {
  readonly ir?: ProgramIR;
  readonly callgraph?: CallGraph;
  readonly dataflowById?: ReadonlyMap<number, DataflowResult>;
  readonly maxCalls?: number;
  readonly maxNodes?: number;
  readonly maxEdges?: number;
  readonly maxCdgEdges?: number;
  readonly maxCdgNodes?: number;
  readonly maxCaptureEdges?: number;
  readonly cdg?: boolean;
  readonly flow?: boolean;
  readonly sourceHash?: string | null;
}

/**
 * 构建代码属性图。
 */
export function buildCPG(
  programCFG: ProgramCFGResult,
  options: BuildCPGOptions = {}
) {
  if (!programCFG?.program || !Array.isArray(programCFG.functions)) {
    throw new TypeError("buildCPG() expects a buildProgramCFG() result");
  }

  const budgets = normalizeBudgets(options);
  const includeCdg = options.cdg !== false;
  const includeFlow = options.flow !== false;
  const ir =
    options.ir ??
    buildProgramIR(programCFG, {
      maxOps: Number.isInteger(options.maxCalls) ? options.maxCalls : undefined,
    });
  const callgraph = options.callgraph ?? buildCallGraph(programCFG, { ir });
  const cfgs = ir.cfgs;
  const dataflowById = resolveDataflow(
    cfgs,
    ir,
    options.dataflowById,
    includeFlow
  );
  const state = createGraphState({
    dataflowByCfgId: dataflowById,
    maxEdges: budgets.maxEdges,
  });

  createFunctionNodes(state, cfgs, callgraph, budgets);
  createCfgNodes(state, cfgs, budgets);
  createContainmentEdges(state, programCFG);
  createBindingNodes(state, cfgs, ir, budgets);
  let dataflowComplete = createDefinitionAndUseNodes(
    state,
    cfgs,
    ir,
    dataflowById,
    includeFlow,
    budgets
  );

  if (
    includeFlow &&
    [...dataflowById.values()].some(
      (entry) => !entry || typeof entry !== "object" || entry.complete !== true
    )
  ) {
    dataflowComplete = false;
    state.limitations.add("cpg-dataflow-incomplete");
  }

  createCallNodes(state, ir, budgets);
  createCfgEdges(state, cfgs);
  createCallEdges(state, ir, state.callNodeByOpId);

  // 按 CPG_EDGE_KINDS 的优先级发射可选边：REF 在 CFG / CALL 之后，
  // CDG 在 FLOWS_TO / REACHING_DEF 之前，保证紧预算先保留控制流证据。
  createRefEdges(state);

  const cdgComplete = includeCdg
    ? createControlDependenceEdges(state, cfgs, budgets)
    : true;

  createFlowEdges(state, cfgs, includeFlow);
  const closure = detectClosureCrossFunction(state);
  const edges = finalizeEdges(state.edges);

  if (ir.opsTruncated) {
    state.truncated = true;
    state.limitations.add("cpg-ops-truncated");
  }

  const callgraphLimitations = Array.isArray(callgraph.limitations)
    ? callgraph.limitations.filter(
        (limitation): limitation is string => typeof limitation === "string"
      )
    : [];
  const callgraphComplete =
    callgraph.complete === true &&
    Array.isArray(callgraph.limitations) &&
    callgraphLimitations.length === callgraph.limitations.length &&
    callgraphLimitations.length === 0;

  if (!callgraphComplete) {
    state.limitations.add("cpg-callgraph-incomplete");
  }

  for (const limitation of callgraphLimitations) {
    state.limitations.add(limitation);
  }

  if (includeCdg && hasExceptionKinds(cfgs)) {
    state.limitations.add("cpg-cdg-exception-approximate");
  }

  const cdgLossy = [...state.limitations].some(
    (code) => code.startsWith("cdg-") || code.startsWith("cpg-cdg-")
  );
  const cdgFinalComplete = includeCdg ? cdgComplete && !cdgLossy : null;
  const flowComplete = !includeFlow || dataflowComplete;
  const structureComplete =
    !state.limitations.has("cpg-node-budget") &&
    !state.limitations.has("cpg-edge-budget");
  const callComplete =
    !ir.opsTruncated &&
    callgraphComplete &&
    structureComplete &&
    !state.limitations.has("cpg-call-target-unmapped");
  const dugComplete =
    flowComplete &&
    closure.complete === true &&
    structureComplete &&
    !state.limitations.has("cpg-use-unmapped") &&
    !state.limitations.has("cpg-field-write") &&
    !state.limitations.has("cpg-dataflow-missing") &&
    !state.limitations.has("cpg-dataflow-incomplete");
  const graph: CPGGraph = {
    schemaVersion: 1,
    version: CPG_VERSION,
    engine: "cj-cpg",
    nodes: state.nodes,
    edges,
    stats: buildStats(state),
    structureComplete,
    callComplete,
    dugComplete,
    cdgComplete: cdgFinalComplete,
  };
  const verification = verifyCPG(graph);

  for (const diagnostic of verification.diagnostics) {
    state.limitations.add(diagnostic.code);
  }

  const limitationsList = [...state.limitations].sort(compareText);
  const sourceHash =
    typeof options.sourceHash === "string" && options.sourceHash.length > 0
      ? options.sourceHash
      : null;
  const complete =
    structureComplete &&
    callComplete &&
    dugComplete &&
    cdgFinalComplete !== false &&
    verification.complete &&
    state.limitations.size === 0;
  const provenance = provenanceOf({
    sourceHash,
    binding: sourceHash == null ? "not-applicable" : "bound",
    complete,
    truncated: state.truncated,
    conflicts: verification.diagnostics.map((entry) => entry.code),
    limitations: limitationsList,
  });
  const result: CPGResult = {
    ...graph,
    diagnostics: verification.diagnostics,
    complete,
    state: provenance.state,
    sourceHash,
    provenance,
    truncated: state.truncated,
    limitations: limitationsList,
  };

  return result;
}

function hasExceptionKinds(cfgs: readonly FunctionCFG[]) {
  return cfgs.some((cfg) =>
    cfg.nodes.some(
      (node) =>
        node.kind === "try" || node.kind === "catch" || node.kind === "finally"
    )
  );
}

/** 统计计数（原型安全）。 */
function incrementCount(record: Record<string, number>, key: string) {
  const current = Object.hasOwn(record, key) ? (record[key] ?? 0) : 0;

  Object.defineProperty(record, key, {
    value: current + 1,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function buildStats(state: GraphState) {
  const byType: Record<string, number> = {};
  const byKind: Record<string, number> = {};

  for (const node of state.nodes) {
    incrementCount(byType, node.type);
  }

  for (const edge of state.edges) {
    incrementCount(byKind, edge.kind);
  }

  const result: CPGStats = {
    functions: state.functionNodeByCfgId.size,
    cfgNodes: state.cfgNodeByKey.size,
    bindings: state.bindingNodeByKey.size,
    definitions: state.definitionNodeByKey.size,
    uses: state.useNodeByKey.size,
    calls: state.callNodeByOpId.size,
    nodes: state.nodes.length,
    edges: state.edges.length,
    byType: sortObject(byType),
    byKind: sortObject(byKind),
  };

  return result;
}

function sortObject(value: Readonly<Record<string, number>>) {
  const output: Record<string, number> = {};

  for (const objectKey of Object.keys(value).sort(compareText)) {
    Object.defineProperty(output, objectKey, {
      value: value[objectKey] ?? 0,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  return output;
}

function createFunctionNodes(
  state: GraphState,
  cfgs: readonly FunctionCFG[],
  callgraph: CallGraph,
  budgets: NodeBudget
) {
  const bindingKeyByCfgId = new Map(
    callgraph.functions.map((entry) => [entry.cfgId, entry.bindingKey])
  );

  for (const cfg of cfgs) {
    const node = addNode(state, budgets, "Function", {
      cfgId: cfg.id,
      name: cfg.name ?? null,
      kind: cfg.kind,
      entry: cfg.entry,
      exit: cfg.exit,
      bindingKey: bindingKeyByCfgId.get(cfg.id) ?? null,
      loc: toCpgSourceLocation(cfg.node.loc),
    });

    if (node) {
      state.functionNodeByCfgId.set(cfg.id, node);
    }
  }

  for (const entry of callgraph.functions) {
    const node = state.functionNodeByCfgId.get(entry.cfgId);

    if (node) {
      state.functionNodeByFunctionId.set(entry.id, node);
    }
  }
}

function createCfgNodes(
  state: GraphState,
  cfgs: readonly FunctionCFG[],
  budgets: NodeBudget
) {
  for (const cfg of cfgs) {
    for (const cfgNode of cfg.nodes) {
      const node = addNode(state, budgets, "CfgNode", {
        cfgId: cfg.id,
        nodeId: cfgNode.id,
        cfgKind: cfgNode.kind,
        astType: cfgNode.node?.type ?? null,
        loc: toCpgSourceLocation(cfgNode.loc),
      });

      if (node) {
        state.cfgNodeByKey.set(`${cfg.id}:${cfgNode.id}`, node);
        const functionNode = state.functionNodeByCfgId.get(cfg.id);

        if (functionNode) {
          addEdge(state, "CONTAINS", functionNode, node);
        }
      }
    }
  }
}

/**
 * 函数 → 子函数（声明 / 表达式）的包含边。
 */
function createContainmentEdges(
  state: GraphState,
  programCFG: ProgramCFGResult
) {
  for (const [cfgId, functionNode] of state.functionNodeByCfgId) {
    const parent = parentFunctionNode(state, programCFG, cfgId);

    if (parent && parent !== functionNode) {
      addEdge(state, "CONTAINS", parent, functionNode);
    }
  }
}

function parentFunctionNode(
  state: GraphState,
  programCFG: ProgramCFGResult,
  cfgId: number
) {
  const cfg = programCFG.byId.get(cfgId);

  if (!cfg?.path) {
    return null;
  }

  let path = cfg.path.parentPath ?? null;

  while (path) {
    if (path.isProgram()) {
      return state.functionNodeByCfgId.get(programCFG.program.id) ?? null;
    }

    if (isFunctionNode(path.node)) {
      const parentCfg = programCFG.functionByNode.get(path.node) ?? null;

      return parentCfg
        ? (state.functionNodeByCfgId.get(parentCfg.id) ?? null)
        : null;
    }

    path = path.parentPath;
  }

  return null;
}

function createCallNodes(
  state: GraphState,
  ir: ProgramIR,
  budgets: NodeBudget
) {
  const ordered = [...ir.ops].sort(
    (left, right) =>
      left.cfgId - right.cfgId ||
      left.nodeId - right.nodeId ||
      left.sourceOrder - right.sourceOrder ||
      left.id - right.id
  );

  for (const op of ordered) {
    const computed = Boolean(op.computed);
    const optional = Boolean(op.optional);
    const fields: CpgFields = {
      cfgId: op.cfgId,
      nodeId: op.nodeId,
      opId: op.id,
      opName: op.opName,
      name: op.name ?? null,
      accessPath: op.accessPath ?? null,
      bindingKey: op.bindingKey ?? null,
      resolution: op.resolution,
      reason: op.reason ?? null,
      calleeKind: op.calleeKind,
      computed,
      optional,
      effects: [...op.effects],
      loc: toCpgSourceLocation(op.loc),
    };
    const node = addNode(state, budgets, "Call", fields);

    if (!node) {
      continue;
    }

    state.callNodeByOpId.set(op.id, node);
    const cfgNode = state.cfgNodeByKey.get(`${op.cfgId}:${op.nodeId}`);
    const binding = referenceBindingOf(op, ir, state);

    if (cfgNode) {
      addEdge(state, "CONTAINS", cfgNode, node);
    }

    if (binding) {
      state.refCandidates.push({ from: node, to: binding, role: "call" });
    }
  }
}

/**
 * 调用的绑定身份：`js.call` 直接用 op.bindingKey；tagged template 的
 * tag 不是普通读取记录，因此从其 NodePath 取根绑定。
 */
function referenceBindingOf(op: CallOp, ir: ProgramIR, state: GraphState) {
  if (typeof op.bindingKey === "string") {
    return state.bindingNodeByKey.get(op.bindingKey) ?? null;
  }

  if (op.opName !== "js.tagged_template" || !("tag" in op.site)) {
    return null;
  }

  const root = rootSymbolOf(op.site.tag, ir.table);

  return root.bindingKey
    ? (state.bindingNodeByKey.get(root.bindingKey) ?? null)
    : null;
}

function createCfgEdges(state: GraphState, cfgs: readonly FunctionCFG[]) {
  for (const cfg of cfgs) {
    for (const edge of cfg.edges) {
      const from = state.cfgNodeByKey.get(`${cfg.id}:${edge.from}`);
      const to = state.cfgNodeByKey.get(`${cfg.id}:${edge.to}`);

      if (from && to) {
        addEdge(state, "CFG", from, to, { label: edge.kind });
      }
    }
  }
}

function createCallEdges(
  state: GraphState,
  ir: ProgramIR,
  callNodeByOpId: ReadonlyMap<number, CpgNode>
) {
  const ordered = [...ir.ops].sort(
    (left, right) =>
      left.cfgId - right.cfgId ||
      left.nodeId - right.nodeId ||
      left.sourceOrder - right.sourceOrder ||
      left.id - right.id
  );

  for (const op of ordered) {
    const callNode = callNodeByOpId.get(op.id);

    if (!callNode) {
      continue;
    }

    const targets = [...new Set(op.targets)].sort(compareText);

    for (const target of targets) {
      const targetNode = state.functionNodeByFunctionId.get(target) ?? null;

      if (targetNode) {
        addEdge(state, "CALL", callNode, targetNode, {
          resolution: op.resolution,
        });
      } else {
        state.limitations.add("cpg-call-target-unmapped");
      }
    }
  }
}

function createControlDependenceEdges(
  state: GraphState,
  cfgs: readonly FunctionCFG[],
  budgets: CdgBudget
) {
  let complete = true;

  for (const cfg of cfgs) {
    if (cfg.nodes.length > budgets.maxCdgNodes) {
      state.truncated = true;
      state.limitations.add("cdg-node-budget");
      complete = false;
      continue;
    }

    const result = buildControlDependence(cfg, {
      maxEdges: budgets.maxCdgEdges,
    });

    if (result.truncated) {
      state.truncated = true;
    }

    for (const edge of result.edges) {
      const from = state.cfgNodeByKey.get(`${cfg.id}:${edge.from}`);
      const to = state.cfgNodeByKey.get(`${cfg.id}:${edge.to}`);

      if (!from || !to) {
        state.limitations.add("cpg-cdg-endpoint-missing");
        complete = false;
        continue;
      }

      if (!addEdge(state, "CDG", from, to, { labels: edge.labels })) {
        state.limitations.add("cpg-cdg-edge-budget");
        complete = false;
      }
    }

    for (const limitation of result.limitations) {
      state.limitations.add(limitation);
    }

    if (!result.complete || result.limitations.length > 0) {
      complete = false;
    }
  }

  return complete;
}

/**
 * 复用调用方已算好的数据流结果；否则按需构建。`flow: false` 时只保留
 * 定义点，不运行到达定义不动点。
 */
function resolveDataflow(
  cfgs: readonly FunctionCFG[],
  ir: ProgramIR,
  provided: ReadonlyMap<number, DataflowResult> | undefined,
  includeFlow: boolean
) {
  if (provided) {
    return provided;
  }

  const results = new Map<number, DataflowResult>();

  if (!includeFlow) {
    return results;
  }

  for (const cfg of cfgs) {
    results.set(
      cfg.id,
      buildDataFlow(cfg, { references: ir.referencesById.get(cfg.id) })
    );
  }

  return results;
}

/**
 * 稳定排序并分配边 id：按 CPG_EDGE_KINDS 的优先级，再按节点数值 id。
 */
function finalizeEdges(edges: readonly CpgEdge[]) {
  return [...edges]
    .sort(
      (left, right) =>
        (EDGE_RANK.get(left.kind) ?? Number.MAX_SAFE_INTEGER) -
          (EDGE_RANK.get(right.kind) ?? Number.MAX_SAFE_INTEGER) ||
        compareNodeIds(left.from, right.from) ||
        compareNodeIds(left.to, right.to) ||
        compareText(String(left.label ?? ""), String(right.label ?? "")) ||
        compareText(String(left.role ?? ""), String(right.role ?? "")) ||
        compareText(
          String(left.bindingKey ?? ""),
          String(right.bindingKey ?? "")
        ) ||
        compareText(
          String(left.resolution ?? ""),
          String(right.resolution ?? "")
        ) ||
        compareText(
          JSON.stringify(left.labels ?? []),
          JSON.stringify(right.labels ?? [])
        ) ||
        compareText(String(left.may ?? ""), String(right.may ?? ""))
    )
    .map((edge, index) => ({ id: `e${index}`, ...edge }));
}
