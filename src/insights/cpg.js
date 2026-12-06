import { buildCallGraph } from "./callgraph.js";
import { buildControlDependence } from "./cdg.js";
import {
  CPG_EDGE_KINDS,
  addEdge,
  addNode,
  compareNodeIds,
  compareText,
  createGraphState,
  normalizeBudgets,
} from "./cpg-graph.js";
import { verifyCPG } from "./cpg-verify.js";
import { buildDataFlow } from "./dataflow.js";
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
 *
 * @typedef {{ id: string, type: string }} CPGNode
 * @typedef {{ id: string, kind: string, from: string, to: string }} CPGEdge
 */

export { CPG_BUDGETS, CPG_EDGE_KINDS, CPG_NODE_TYPES } from "./cpg-graph.js";

/** CPG 结构版本；缓存 / 审计键的一部分。 */
export const CPG_VERSION = 1;

const EDGE_RANK = new Map(CPG_EDGE_KINDS.map((kind, index) => [kind, index]));

/**
 * 构建代码属性图。
 *
 * @param {{ program: object, functions: object[], functionByNode: WeakMap<object, object> }} programCFG
 *   `buildProgramCFG()` 的结果。
 * @param {{
 *   ir?: object,
 *   callgraph?: object,
 *   dataflowById?: Map<number, object>,
 *   maxCalls?: number,
 *   maxNodes?: number,
 *   maxEdges?: number,
 *   maxCdgEdges?: number,
 *   maxCdgNodes?: number,
 *   maxCaptureEdges?: number,
 *   cdg?: boolean,
 *   flow?: boolean,
 * }} [options] 已构建的上游结果可复用；`cdg` / `flow` 默认开启。
 * @returns {{
 *   schemaVersion: number,
 *   version: number,
 *   engine: string,
 *   nodes: CPGNode[],
 *   edges: CPGEdge[],
 *   stats: object,
 *   complete: boolean,
 *   truncated: boolean,
 *   limitations: string[],
 * }}
 */
export function buildCPG(programCFG, options = {}) {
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

  const dataflowComplete = createDefinitionAndUseNodes(
    state,
    cfgs,
    ir,
    dataflowById,
    includeFlow,
    budgets
  );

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

  if (callgraph.complete === false) {
    state.limitations.add("cpg-callgraph-incomplete");
  }

  for (const limitation of callgraph.limitations ?? []) {
    if (typeof limitation === "string") {
      state.limitations.add(limitation);
    }
  }

  if (includeCdg && hasExceptionKinds(cfgs)) {
    state.limitations.add("cpg-cdg-exception-approximate");
  }

  const flowComplete = !includeFlow || dataflowComplete;
  const structureComplete =
    !state.limitations.has("cpg-node-budget") &&
    !state.limitations.has("cpg-edge-budget");
  const callComplete =
    !ir.opsTruncated &&
    callgraph.complete !== false &&
    structureComplete &&
    !state.limitations.has("cpg-call-target-unmapped");
  const dugComplete =
    flowComplete &&
    closure.complete &&
    structureComplete &&
    !state.limitations.has("cpg-use-unmapped");
  const graph = {
    schemaVersion: 1,
    version: CPG_VERSION,
    engine: "cj-cpg",
    nodes: state.nodes,
    edges,
    stats: buildStats(state),
    structureComplete,
    callComplete,
    dugComplete,
    cdgComplete: includeCdg ? cdgComplete : null,
  };
  const verification = verifyCPG(graph);

  for (const diagnostic of verification.diagnostics) {
    state.limitations.add(diagnostic.code);
  }

  return {
    ...graph,
    diagnostics: verification.diagnostics,
    complete:
      structureComplete &&
      callComplete &&
      dugComplete &&
      (includeCdg ? cdgComplete : true) &&
      verification.complete,
    truncated: state.truncated,
    limitations: [...state.limitations].sort(compareText),
  };
}

/**
 * @param {object[]} cfgs
 * @returns {boolean}
 */
function hasExceptionKinds(cfgs) {
  return cfgs.some((cfg) =>
    cfg.nodes.some(
      (node) =>
        node.kind === "try" || node.kind === "catch" || node.kind === "finally"
    )
  );
}

/**
 * @param {object} state
 * @returns {object}
 */
function buildStats(state) {
  const byType = {};
  const byKind = {};

  for (const node of state.nodes) {
    byType[node.type] = (byType[node.type] ?? 0) + 1;
  }

  for (const edge of state.edges) {
    byKind[edge.kind] = (byKind[edge.kind] ?? 0) + 1;
  }

  return {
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
}

/**
 * @param {object} value
 * @returns {object}
 */
function sortObject(value) {
  const output = {};

  for (const key of Object.keys(value).sort(compareText)) {
    output[key] = value[key];
  }

  return output;
}

/**
 * @param {object} state
 * @param {object[]} cfgs
 * @param {object} callgraph
 * @param {{ maxNodes: number }} budgets
 */
function createFunctionNodes(state, cfgs, callgraph, budgets) {
  const bindingKeyByCfgId = new Map(
    (callgraph.functions ?? []).map((entry) => [entry.cfgId, entry.bindingKey])
  );

  for (const cfg of cfgs) {
    const node = addNode(state, budgets, "Function", {
      cfgId: cfg.id,
      name: cfg.name ?? null,
      kind: cfg.kind,
      entry: cfg.entry,
      exit: cfg.exit,
      bindingKey: bindingKeyByCfgId.get(cfg.id) ?? null,
      loc: cfg.node?.loc ?? null,
    });

    if (node) {
      state.functionNodeByCfgId.set(cfg.id, node);
    }
  }

  for (const entry of callgraph.functions ?? []) {
    const node = state.functionNodeByCfgId.get(entry.cfgId);

    if (node) {
      state.functionNodeByFunctionId.set(entry.id, node);
    }
  }
}

/**
 * @param {object} state
 * @param {object[]} cfgs
 * @param {{ maxNodes: number }} budgets
 */
function createCfgNodes(state, cfgs, budgets) {
  for (const cfg of cfgs) {
    for (const cfgNode of cfg.nodes) {
      const node = addNode(state, budgets, "CfgNode", {
        cfgId: cfg.id,
        nodeId: cfgNode.id,
        cfgKind: cfgNode.kind,
        astType: cfgNode.node?.type ?? null,
        loc: cfgNode.loc ?? null,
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
 *
 * @param {object} state
 * @param {object} programCFG
 */
function createContainmentEdges(state, programCFG) {
  for (const [cfgId, functionNode] of state.functionNodeByCfgId) {
    const parent = parentFunctionNode(state, programCFG, cfgId);

    if (parent && parent !== functionNode) {
      addEdge(state, "CONTAINS", parent, functionNode);
    }
  }
}

/**
 * @param {object} state
 * @param {object} programCFG
 * @param {number} cfgId
 * @returns {object | null}
 */
function parentFunctionNode(state, programCFG, cfgId) {
  const cfg = programCFG.byId?.get?.(cfgId);

  if (!cfg?.path) {
    return null;
  }

  let path = cfg.path.parentPath ?? null;

  while (path) {
    if (path.isProgram?.()) {
      return state.functionNodeByCfgId.get(programCFG.program.id) ?? null;
    }

    if (isFunctionNode(path.node)) {
      const parentCfg = programCFG.functionByNode?.get?.(path.node) ?? null;

      return parentCfg
        ? (state.functionNodeByCfgId.get(parentCfg.id) ?? null)
        : null;
    }

    path = path.parentPath;
  }

  return null;
}

/**
 * @param {object} state
 * @param {object} ir
 * @param {{ maxNodes: number }} budgets
 */
function createCallNodes(state, ir, budgets) {
  const ordered = [...ir.ops].sort(
    (left, right) =>
      left.cfgId - right.cfgId ||
      left.nodeId - right.nodeId ||
      left.sourceOrder - right.sourceOrder
  );

  for (const op of ordered) {
    const node = addNode(state, budgets, "Call", {
      cfgId: op.cfgId,
      nodeId: op.nodeId,
      opId: op.id,
      opName: op.opName,
      name: op.name ?? null,
      accessPath: op.accessPath ?? null,
      bindingKey: op.bindingKey ?? null,
      resolution: op.resolution,
      reason: op.reason ?? null,
      calleeKind: op.calleeKind ?? null,
      computed: Boolean(op.computed),
      optional: Boolean(op.optional),
      effects: [...(op.effects ?? [])],
      loc: op.loc ?? null,
    });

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
 *
 * @param {object} op
 * @param {object} ir
 * @param {object} state
 * @returns {object | null}
 */
function referenceBindingOf(op, ir, state) {
  if (typeof op.bindingKey === "string") {
    return state.bindingNodeByKey.get(op.bindingKey) ?? null;
  }

  if (op.opName !== "js.tagged_template") {
    return null;
  }

  const root = rootSymbolOf(op.site?.tag ?? null, ir.table);

  return root.bindingKey
    ? (state.bindingNodeByKey.get(root.bindingKey) ?? null)
    : null;
}

/**
 * @param {object} state
 * @param {object[]} cfgs
 */
function createCfgEdges(state, cfgs) {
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

/**
 * @param {object} state
 * @param {object} ir
 * @param {Map<number, object>} callNodeByOpId
 */
function createCallEdges(state, ir, callNodeByOpId) {
  for (const op of ir.ops) {
    const callNode = callNodeByOpId.get(op.id);

    if (!callNode) {
      continue;
    }

    for (const target of op.targets ?? []) {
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

/**
 * @param {object} state
 * @param {object[]} cfgs
 * @param {{ maxCdgEdges: number, maxCdgNodes: number }} budgets
 * @returns {boolean}
 */
function createControlDependenceEdges(state, cfgs, budgets) {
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

    if (!result.complete) {
      complete = false;
    }
  }

  return complete;
}

/**
 * 复用调用方已算好的数据流结果；否则按需构建。`flow: false` 时只保留
 * 定义点（`collectDefinitions`），不运行到达定义不动点。
 *
 * @param {object[]} cfgs
 * @param {object} ir
 * @param {Map<number, object> | undefined} provided
 * @param {boolean} includeFlow
 * @returns {Map<number, object>}
 */
function resolveDataflow(cfgs, ir, provided, includeFlow) {
  if (provided instanceof Map) {
    return provided;
  }

  const results = new Map();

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
 *
 * @param {object[]} edges
 * @returns {object[]}
 */
function finalizeEdges(edges) {
  return [...edges]
    .sort(
      (left, right) =>
        (EDGE_RANK.get(left.kind) ?? Number.MAX_SAFE_INTEGER) -
          (EDGE_RANK.get(right.kind) ?? Number.MAX_SAFE_INTEGER) ||
        compareNodeIds(left.from, right.from) ||
        compareNodeIds(left.to, right.to) ||
        compareText(left.label ?? "", right.label ?? "") ||
        compareText(left.role ?? "", right.role ?? "")
    )
    .map((edge, index) => ({ id: `e${index}`, ...edge }));
}
