import type { TaggedTemplateReference } from "./call-op.js";
import type { FunctionCFG } from "./cfg.js";
import {
  addEdge,
  addNode,
  addToBucket,
  cfgKey,
  compareText,
  deriveName,
  sortedReads,
  toCpgSourceLocation,
  useKey,
} from "./cpg-graph.js";
import type { CpgNode, GraphBudgets, GraphState } from "./cpg-graph.js";
import { collectDefinitions } from "./dataflow.js";
import type { DataflowResult, DefinitionSite } from "./dataflow.js";
import type { buildProgramIR } from "./ir.js";
import { rootSymbolOf } from "./op-symbol.js";
import type { BindingTable } from "./op-symbol.js";
import type { ReferenceAccess } from "./references.js";

type ProgramIR = ReturnType<typeof buildProgramIR>;
type NodeBudget = Pick<GraphBudgets, "maxNodes">;

interface TrackedNode extends CpgNode {
  readonly cfgId: number;
  readonly bindingKey: string;
  readonly field?: boolean;
}

/**
 * 定义 / 使用 / 流边的构造：把引用层的绑定身份与数据流层的到达定义投影
 * 成 CPG 的 `Binding`、`Definition`、`Use` 节点，以及 `REF`、`FLOWS_TO`、
 * `REACHING_DEF` 边。
 *
 * 边界：
 * - `REACHING_DEF` 只来自既有 `defUse`（may 到达定义），不重算 kill/gen；
 * - 字段写入在本仓库的数据流中不进入 gen/kill，因此没有 `REACHING_DEF`
 *   出边，只保留定义节点并记 `cpg-field-write`；
 * - 闭包 / 跨函数绑定只保留 `REF` 身份，不发射跨函数 `REACHING_DEF`，
 *   并记 `cpg-closure-cross-function` 令 DUG 不完整；
 * - `FLOWS_TO` 是同一 CFG 节点内“读取 → 定义”的语句级保守边，用来补足
 *   `REACHING_DEF` 无法表达的表达式内部顺序。
 */

/**
 * 为所有出现的绑定身份建立 `Binding` 节点。
 *
 */
export function createBindingNodes(
  state: GraphState,
  cfgs: readonly FunctionCFG[],
  ir: ProgramIR,
  budgets: NodeBudget
) {
  const names = collectBindingNames(cfgs, ir);

  for (const key of [...names.keys()].sort(compareText)) {
    const description = ir.table.describe?.(key) ?? null;
    const node = addNode(state, budgets, "Binding", {
      key,
      name: names.get(key) ?? description?.name ?? deriveName(key),
      global: key.startsWith("global:"),
      kind: description?.kind ?? null,
    });

    if (node) {
      state.bindingNodeByKey.set(key, node);
    }
  }
}

/** 收集 references / IR 中出现的绑定 key 与可读名字。 */
function collectBindingNames(cfgs: readonly FunctionCFG[], ir: ProgramIR) {
  const names = new Map<string, string | null>();

  const note = (
    key: string | null | undefined,
    name: string | null | undefined
  ) => {
    if (typeof key !== "string") {
      return;
    }

    if (!names.has(key)) {
      names.set(key, typeof name === "string" ? name : null);
    }
  };

  for (const cfg of cfgs) {
    const references = ir.referencesById.get(cfg.id);

    for (const record of references?.entryDefs ?? []) {
      note(record.bindingKey, record.name);
    }

    for (const record of references?.defs ?? []) {
      note(record.bindingKey, record.name);
    }

    for (const record of references?.reads ?? []) {
      note(record.bindingKey, record.name);
    }

    for (const record of references?.writes ?? []) {
      note(record.bindingKey, record.name);
    }

    for (const record of references?.calls ?? []) {
      note(record.bindingKey, record.name);
    }

    for (const candidate of references?.taggedTemplates ?? []) {
      // SAFETY: extractReferences() stores tagged template records in this documented shape.
      const record = candidate as TaggedTemplateReference;
      // SAFETY: ProgramIR.table is the shared BindingTable produced by createBindingTable().
      const table = ir.table as BindingTable;
      const root = rootSymbolOf(record.tag, table);

      note(root.bindingKey, root.name);
    }
  }

  for (const op of ir.ops) {
    note(op.bindingKey, op.name);
  }

  return names;
}

/**
 * 建立 `Definition` / `Use` 节点与 `REF` 边。
 *
 */
export function createDefinitionAndUseNodes(
  state: GraphState,
  cfgs: readonly FunctionCFG[],
  ir: ProgramIR,
  dataflowById: ReadonlyMap<number, DataflowResult>,
  includeFlow: boolean,
  budgets: NodeBudget
) {
  let complete = true;

  for (const cfg of cfgs) {
    const references = ir.referencesById.get(cfg.id);
    const dataflow = dataflowById.get(cfg.id) ?? null;
    const definitions = dataflow?.definitions ?? collectDefinitions(references);

    if (includeFlow && !dataflow) {
      complete = false;
      state.limitations.add("cpg-dataflow-missing");
    }

    if (dataflow?.complete === false) {
      complete = false;
      state.limitations.add("cpg-dataflow-incomplete");
    }

    for (const limitation of dataflow?.limitations ?? []) {
      if (typeof limitation === "string") {
        state.limitations.add(limitation);
      }
    }

    createDefinitions(state, cfg, definitions, budgets);
    createUses(state, cfg, references?.reads ?? [], budgets);
  }

  return complete;
}

/** 把到达定义投影为 Definition 节点与 REF 候选。 */
function createDefinitions(
  state: GraphState,
  cfg: FunctionCFG,
  definitions: readonly DefinitionSite[],
  budgets: NodeBudget
) {
  for (const definition of definitions) {
    const node = addNode(state, budgets, "Definition", {
      cfgId: cfg.id,
      nodeId: definition.nodeId,
      defId: definition.id,
      name: definition.name,
      bindingKey: definition.bindingKey,
      accessPath: definition.accessPath,
      defKind: definition.defKind,
      definitionKind: definition.kind,
      field: Boolean(definition.field),
      loc: toCpgSourceLocation(definition.loc),
    });

    if (!node) {
      continue;
    }

    state.definitionNodeByKey.set(cfgKey(cfg.id, definition.id), node);
    addToBucket(
      state.definitionsByCfgNode,
      cfgKey(cfg.id, definition.nodeId),
      node
    );

    if (definition.field) {
      state.limitations.add("cpg-field-write");
    }

    const cfgNode = state.cfgNodeByKey.get(cfgKey(cfg.id, definition.nodeId));
    const binding = state.bindingNodeByKey.get(definition.bindingKey);

    if (cfgNode) {
      addEdge(state, "CONTAINS", cfgNode, node);
    }

    if (binding) {
      state.refCandidates.push({ from: node, to: binding, role: "def" });
    }
  }
}

/** 把引用读取投影为 Use 节点与 REF 候选。 */
function createUses(
  state: GraphState,
  cfg: FunctionCFG,
  reads: readonly ReferenceAccess[],
  budgets: NodeBudget
) {
  for (const read of sortedReads(reads)) {
    const key = useKey(cfg.id, read);

    // `x++` 的合成读取与遍历读取共享同一 loc，属于同一个文本出现；只建一个
    // Use 节点，避免出现没有数据边的孤儿读取点。
    if (state.useNodeByKey.has(key)) {
      continue;
    }

    const node = addNode(state, budgets, "Use", {
      cfgId: cfg.id,
      nodeId: read.nodeId,
      name: read.name,
      bindingKey: read.bindingKey,
      accessPath: read.accessPath,
      field: Boolean(Reflect.get(read, "field")),
      loc: toCpgSourceLocation(read.loc),
    });

    if (!node) {
      continue;
    }

    state.useNodeByKey.set(key, node);
    addToBucket(state.usesByCfgNode, cfgKey(cfg.id, read.nodeId), node);

    const cfgNode = state.cfgNodeByKey.get(cfgKey(cfg.id, read.nodeId));
    const binding = state.bindingNodeByKey.get(read.bindingKey);

    if (cfgNode) {
      addEdge(state, "CONTAINS", cfgNode, node);
    }

    if (binding) {
      state.refCandidates.push({ from: node, to: binding, role: "use" });
    }
  }
}

/**
 * REF 边在 CFG / CALL 之后单独发射，保证边预算耗尽时按
 * `CPG_EDGE_KINDS` 的优先级保留控制流与调用边。
 *
 */
export function createRefEdges(state: GraphState) {
  for (const candidate of state.refCandidates) {
    addEdge(state, "REF", candidate.from, candidate.to, {
      role: candidate.role,
    });
  }
}

/**
 * 同一 CFG 节点内的“读取 → 定义”与跨节点的 may def-use。
 *
 */
export function createFlowEdges(
  state: GraphState,
  cfgs: readonly FunctionCFG[],
  includeFlow: boolean
) {
  if (!includeFlow) {
    return;
  }

  for (const cfg of cfgs) {
    createIntraNodeFlow(state, cfg);
    createReachingDefEdges(state, cfg);
  }
}

/** 发射同一 CFG 节点内 use → definition 的保守 FLOWS_TO 边。 */
function createIntraNodeFlow(state: GraphState, cfg: FunctionCFG) {
  for (const cfgNode of cfg.nodes) {
    const key = cfgKey(cfg.id, cfgNode.id);
    const definitions = state.definitionsByCfgNode.get(key) ?? [];
    const uses = state.usesByCfgNode.get(key) ?? [];

    for (const use of uses) {
      for (const definition of definitions) {
        if (!sameFlowTarget(use, definition)) {
          continue;
        }

        addEdge(state, "FLOWS_TO", use, definition, {
          bindingKey: definition.bindingKey,
        });
      }
    }
  }
}

/** 同一语句内的读取→定义只连接同一个绑定身份与访问路径。 */
function sameFlowTarget(use: CpgNode, definition: CpgNode) {
  const useBinding = Reflect.get(use, "bindingKey");
  const defBinding = Reflect.get(definition, "bindingKey");

  if (typeof useBinding !== "string" || typeof defBinding !== "string") {
    return false;
  }

  if (useBinding !== defBinding) {
    return false;
  }

  const useAccess = Reflect.get(use, "accessPath");
  const defAccess = Reflect.get(definition, "accessPath");

  if (typeof useAccess !== "string" || typeof defAccess !== "string") {
    return false;
  }

  return useAccess === defAccess;
}

/** 发射 dataflow may def-use 对应的 REACHING_DEF 边。 */
function createReachingDefEdges(state: GraphState, cfg: FunctionCFG) {
  const dataflow = state.dataflowByCfgId.get(cfg.id) ?? null;

  if (!dataflow) {
    return;
  }

  const defUse = dataflow.defUse;

  for (const definition of dataflow.definitions) {
    const defNode = state.definitionNodeByKey.get(
      cfgKey(cfg.id, definition.id)
    );

    if (!defNode) {
      continue;
    }

    for (const record of defUse.get(definition.id) ?? []) {
      const useNode = state.useNodeByKey.get(useKey(cfg.id, record));

      if (useNode) {
        addEdge(state, "REACHING_DEF", defNode, useNode, {
          bindingKey: definition.bindingKey,
          may: true,
        });
      } else {
        state.limitations.add("cpg-use-unmapped");
      }
    }
  }
}

/**
 * 闭包 / 跨函数绑定检测：v1 不发射跨函数 `REACHING_DEF`。同一局部绑定在
 * 多个 CFG 中出现即说明存在闭包捕获（绑定表按 Babel Binding 身份共享），
 * 记 `cpg-closure-cross-function` 并令 DUG 不完整。
 *
 */
export function detectClosureCrossFunction(state: GraphState) {
  const owners = new Map<string, Set<number>>();

  for (const node of state.nodes) {
    if (!isTrackedBinding(node)) {
      continue;
    }

    let cfgIds = owners.get(node.bindingKey);

    if (!cfgIds) {
      cfgIds = new Set();
      owners.set(node.bindingKey, cfgIds);
    }

    cfgIds.add(node.cfgId);
  }

  const crossFunction = [...owners.values()].some((cfgIds) => cfgIds.size > 1);

  if (crossFunction) {
    state.limitations.add("cpg-closure-cross-function");
  }

  return { complete: !crossFunction };
}

/** 判断节点是否可作为跨函数闭包绑定的稳定参照。 */
function isTrackedBinding(node: CpgNode): node is TrackedNode {
  if (node.type !== "Definition" && node.type !== "Use") {
    return false;
  }

  if (Reflect.get(node, "field")) {
    return false;
  }

  const key = Reflect.get(node, "bindingKey");

  return (
    typeof key === "string" &&
    typeof Reflect.get(node, "cfgId") === "number" &&
    !key.startsWith("global:") &&
    key !== "this"
  );
}
