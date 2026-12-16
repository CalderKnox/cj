import * as t from "@babel/types";

import type { FunctionCFG } from "./cfg.js";
import type {
  DataflowReferenceIndex,
  DefinitionKind,
  DefinitionSite,
  DefUseRecord,
} from "./dataflow-types.js";
import { staticKeyOf } from "./op-ast.js";
import type { ReferenceAccess, ReferenceDef } from "./references.js";

/**
 * `dataflow.ts` 的 pass 内辅助：定义归一、transfer、状态排序、动态构造识别与
 * 精度限制汇总。这里不新增分析语义，MECE 职责仍属于数据流层；这些导出只供
 * `dataflow.ts` 使用，不承诺稳定的公共 API。
 */

/** 自增 / 自减运算符在语义上同时读和写。 */
const UPDATE_OPERATORS: ReadonlySet<string> = new Set(["++", "--"]);

/** 引用层的 defKind 中，直接沿用为 DefinitionSite.kind 的几类。 */
const DIRECT_DEFINITION_KINDS: ReadonlySet<DefinitionKind> = new Set([
  "param",
  "var-hoist",
  "function-hoist",
  "import",
  "catch",
]);

/** 定义按 id / 节点分组的索引。 */
export interface DefinitionGroups {
  readonly byId: Map<string, DefinitionSite>;
  readonly byNode: Map<number, DefinitionSite[]>;
  readonly rank: Map<string, number>;
}

/** 数据流 finding 的最小排序投影。 */
export interface DataflowFindingLike {
  readonly code: string;
  readonly nodeId: number;
  readonly definitionId?: string | null;
}

/** 限制汇总输入。 */
export interface DataflowLimitationContext {
  readonly cfg: FunctionCFG;
  readonly references: DataflowReferenceIndex;
  readonly definitions: readonly DefinitionSite[];
  readonly dynamic: readonly string[];
}

/** 把引用层的定义记录转换为 DefinitionSite（保留 `dN` id）。 */
export function declarationSite(record: ReferenceDef) {
  const kind: DefinitionKind = isDirectDefinitionKind(record.defKind)
    ? record.defKind
    : "declaration";

  return {
    id: record.id,
    nodeId: record.nodeId,
    bindingKey: record.bindingKey,
    accessPath: record.accessPath,
    name: record.name,
    defKind: record.defKind,
    kind,
    operator: null,
    field: false,
    loc: record.loc ?? null,
  };
}

/** 把引用层的写入记录转换为带合成 id 的 DefinitionSite。 */
export function writeSite(record: ReferenceAccess, id: string) {
  const kind: DefinitionKind =
    record.operator != null && UPDATE_OPERATORS.has(record.operator)
      ? "update"
      : "assignment";

  return {
    id,
    nodeId: record.nodeId,
    bindingKey: record.bindingKey,
    accessPath: record.accessPath,
    name: record.name,
    defKind: kind,
    kind,
    operator: record.operator ?? null,
    // 字段写入不等于根绑定的重新定义；不能 kill 根绑定的到达定义。
    field: Boolean(record.field),
    loc: record.loc ?? null,
  };
}

/** 写入按 CFG 节点顺序稳定排序，保证合成 id 可复现。 */
export function orderedWrites(writes: readonly ReferenceAccess[]) {
  return writes
    .map((record, order) => ({ record, order }))
    .sort(
      (left, right) =>
        left.record.nodeId - right.record.nodeId || left.order - right.order
    )
    .map((entry) => entry.record);
}

/** 建立定义 id 与程序点的稳定分组。 */
export function groupDefinitions(definitions: readonly DefinitionSite[]) {
  const byId = new Map<string, DefinitionSite>();
  const byNode = new Map<number, DefinitionSite[]>();
  const rank = new Map<string, number>();

  definitions.forEach((definition, index) => {
    byId.set(definition.id, definition);
    rank.set(definition.id, index);
    let list = byNode.get(definition.nodeId);

    if (!list) {
      list = [];
      byNode.set(definition.nodeId, list);
    }

    list.push(definition);
  });

  const result: DefinitionGroups = { byId, byNode, rank };

  return result;
}

/**
 * 前向 transfer：kill 同一 bindingKey 的旧定义，再 gen 本节点全部定义。
 */
export function transferReaching(
  nodeId: number,
  state: Set<string>,
  groups: Pick<DefinitionGroups, "byNode" | "byId">
) {
  const generated = (groups.byNode.get(nodeId) ?? []).filter(
    (definition) => !definition.field
  );

  if (generated.length === 0) {
    return state;
  }

  const genKeys = new Set(generated.map((definition) => definition.bindingKey));
  const next = new Set<string>();

  for (const id of state) {
    const definition = groups.byId.get(id);

    if (definition && genKeys.has(definition.bindingKey)) {
      continue;
    }

    next.add(id);
  }

  for (const definition of generated) {
    next.add(definition.id);
  }

  return next;
}

/** 后向 transfer：`use ∪ (out − def)`；入口定义不参与 kill。 */
export function transferLiveness(
  cfg: FunctionCFG,
  nodeId: number,
  state: ReadonlySet<string>,
  useByNode: ReadonlyMap<number, ReadonlySet<string>>,
  defByNode: ReadonlyMap<number, ReadonlySet<string>>
) {
  const uses = useByNode.get(nodeId);
  const defs = nodeId === cfg.entry ? null : defByNode.get(nodeId);
  const next = new Set<string>();

  for (const key of state) {
    if (defs && defs.has(key)) {
      continue;
    }

    next.add(key);
  }

  if (uses) {
    for (const key of uses) {
      next.add(key);
    }
  }

  return next;
}

/** 构造 defUse：每个定义 id 对应“仍被该定义到达”的读取记录。 */
export function buildDefUse(
  references: DataflowReferenceIndex,
  definitions: readonly DefinitionSite[],
  groups: Pick<DefinitionGroups, "byId">,
  inStates: ReadonlyMap<number, ReadonlySet<string>>
) {
  const defUse = new Map<string, DefUseRecord[]>();

  for (const definition of definitions) {
    defUse.set(definition.id, []);
  }

  const reads = [...(references.reads ?? [])].sort(compareReads);

  for (const read of reads) {
    const state = inStates.get(read.nodeId);

    if (!state || state.size === 0) {
      continue;
    }

    const record = readRecord(read);

    for (const id of state) {
      const definition = groups.byId.get(id);

      if (!definition || definition.bindingKey !== read.bindingKey) {
        continue;
      }

      defUse.get(id)?.push(record);
    }
  }

  for (const list of defUse.values()) {
    list.sort(compareDefUseRecords);
  }

  return defUse;
}

function readRecord(read: ReferenceAccess) {
  const result: DefUseRecord = {
    nodeId: read.nodeId,
    kind: "read",
    name: read.name,
    bindingKey: read.bindingKey,
    accessPath: read.accessPath,
    loc: read.loc ?? null,
  };

  return result;
}

/** 节点 → 读取到的 bindingKey 集合。 */
export function groupUseKeys(reads: readonly ReferenceAccess[]) {
  const byNode = new Map<number, Set<string>>();

  for (const read of reads) {
    addKey(byNode, read.nodeId, read.bindingKey);
  }

  return byNode;
}

/** 节点 → 活跃性 kill 的 bindingKey 集合。字段写入不 kill 根绑定。 */
export function groupLivenessDefKeys(
  references: DataflowReferenceIndex,
  definitions: readonly DefinitionSite[]
) {
  const byNode = new Map<number, Set<string>>();

  for (const definition of definitions) {
    if (definition.kind === "assignment" || definition.kind === "update") {
      continue;
    }

    addKey(byNode, definition.nodeId, definition.bindingKey);
  }

  for (const write of references.writes ?? []) {
    if (write.field) {
      continue;
    }

    addKey(byNode, write.nodeId, write.bindingKey);
  }

  return byNode;
}

function addKey(
  byNode: Map<number, Set<string>>,
  nodeId: number,
  key: string | null | undefined
) {
  if (typeof key !== "string") {
    return;
  }

  let set = byNode.get(nodeId);

  if (!set) {
    set = new Set();
    byNode.set(nodeId, set);
  }

  set.add(key);
}

/** 汇总多个节点状态中的唯一 bindingKey 数。 */
export function countKeys(
  ...maps: readonly ReadonlyMap<number, ReadonlySet<string>>[]
) {
  const keys = new Set<string>();

  for (const map of maps) {
    for (const set of map.values()) {
      for (const key of set) {
        keys.add(key);
      }
    }
  }

  return keys.size;
}

/** 定义数量决定的可收敛迭代上限。 */
export function definitionBudget(cfg: FunctionCFG, definitionCount: number) {
  return (cfg.nodes.length + 1) * (definitionCount + 1) * 2 + 100;
}

/** bindingKey 数量决定的可收敛迭代上限。 */
export function keyBudget(cfg: FunctionCFG, keyCount: number) {
  return (cfg.nodes.length + 1) * (keyCount + 1) * 2 + 100;
}

/** 只增集合 join；不修改任何输入集合。 */
export function joinSets(left: Set<string>, right: ReadonlySet<string>) {
  if (right.size === 0) {
    return left;
  }

  if (left.size === 0) {
    return new Set(right);
  }

  let merged: Set<string> | null = null;

  for (const value of right) {
    if (left.has(value)) {
      continue;
    }

    if (!merged) {
      merged = new Set(left);
    }

    merged.add(value);
  }

  return merged ?? left;
}

/** 集合相等。 */
export function setsEqual(
  left: ReadonlySet<string> | null | undefined,
  right: ReadonlySet<string> | null | undefined
) {
  if (left === right) {
    return true;
  }

  if (!left || !right || left.size !== right.size) {
    return false;
  }

  for (const value of left) {
    if (!right.has(value)) {
      return false;
    }
  }

  return true;
}

/** 把状态里的定义 id 按定义表顺序重排，保证输出确定性。 */
export function sortDefinitionStates(
  states: Map<number, Set<string>>,
  rank: ReadonlyMap<string, number>
) {
  const compare = rankComparator(rank);

  for (const [nodeId, state] of states) {
    states.set(nodeId, new Set([...state].sort(compare)));
  }
}

function rankComparator(rank: ReadonlyMap<string, number>) {
  return (left: string, right: string) => {
    const leftRank = rank.get(left) ?? Number.MAX_SAFE_INTEGER;
    const rightRank = rank.get(right) ?? Number.MAX_SAFE_INTEGER;

    if (leftRank !== rightRank) {
      return leftRank - rightRank;
    }

    return compareText(left, right);
  };
}

/** 活跃性状态按 bindingKey 字典序重排。 */
export function sortKeyStates(states: Map<number, Set<string>>) {
  for (const [nodeId, state] of states) {
    states.set(nodeId, new Set([...state].sort(compareText)));
  }
}

function compareReads(left: ReferenceAccess, right: ReferenceAccess) {
  return (
    left.nodeId - right.nodeId ||
    compareText(left.accessPath, right.accessPath) ||
    compareText(left.name, right.name)
  );
}

function compareDefUseRecords(left: DefUseRecord, right: DefUseRecord) {
  return (
    left.nodeId - right.nodeId ||
    compareText(left.accessPath, right.accessPath) ||
    compareText(left.name, right.name)
  );
}

/** 发现排序：先按节点 id，再按 code，最后按定义 id。 */
export function compareFindings(
  left: DataflowFindingLike,
  right: DataflowFindingLike
) {
  return (
    left.nodeId - right.nodeId ||
    compareText(left.code, right.code) ||
    compareText(left.definitionId ?? "", right.definitionId ?? "")
  );
}

function compareText(left: string, right: string) {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

/** 扫描本 CFG 覆盖的 AST，识别数据流无法建模的动态构造（不进入嵌套函数）。 */
export function detectDynamicConstructs(cfg: FunctionCFG) {
  const found = new Set<string>();

  for (const node of cfg.nodes) {
    if (node.node) {
      scanDynamic(node.node, found);
    }
  }

  return [...found].sort(compareText);
}

function scanDynamic(root: t.Node, found: Set<string>) {
  const stack = [root];

  while (stack.length > 0) {
    const node = stack.pop();

    if (!node) {
      continue;
    }

    if (t.isWithStatement(node)) {
      found.add("with");
    }

    if (
      t.isCallExpression(node) ||
      t.isOptionalCallExpression(node) ||
      t.isNewExpression(node)
    ) {
      const target = dynamicCalleeTarget(node.callee);

      if (target) {
        found.add(target);
      }
    }

    for (const key of t.VISITOR_KEYS[node.type] ?? []) {
      const value: unknown = Reflect.get(node, key);

      if (Array.isArray(value)) {
        for (const child of value) {
          if (t.isNode(child)) {
            stack.push(child);
          }
        }
      } else if (t.isNode(value)) {
        stack.push(value);
      }
    }
  }
}

function dynamicCalleeTarget(callee: t.Node | null | undefined) {
  if (!callee) {
    return null;
  }

  if (t.isIdentifier(callee)) {
    if (callee.name === "eval") {
      return "eval";
    }

    return callee.name === "Function" ? "function-constructor" : null;
  }

  if (t.isSequenceExpression(callee)) {
    return dynamicCalleeTarget(callee.expressions.at(-1));
  }

  if (t.isParenthesizedExpression(callee)) {
    return dynamicCalleeTarget(callee.expression);
  }

  if (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) {
    const property = staticKeyOf(callee.property, callee.computed, "reference");

    if (property === "eval") {
      return "eval";
    }

    if (property === "Function") {
      return "function-constructor";
    }

    if (
      property === "call" ||
      property === "apply" ||
      property === "prototype"
    ) {
      return dynamicCalleeTarget(callee.object);
    }

    if (property === "constructor") {
      const receiver = dynamicCalleeTarget(callee.object);

      if (receiver) {
        return "function-constructor";
      }

      return isFunctionLikeValue(callee.object) ? "function-constructor" : null;
    }
  }

  return null;
}

function isFunctionLikeValue(node: t.Node | null | undefined) {
  return (
    t.isFunctionExpression(node) ||
    t.isArrowFunctionExpression(node) ||
    t.isClassExpression(node)
  );
}

function isDirectDefinitionKind(kind: string): kind is DefinitionKind {
  for (const direct of DIRECT_DEFINITION_KINDS) {
    if (direct === kind) {
      return true;
    }
  }

  return false;
}

/** 汇总数据流的精度限制。未知永远不等于安全，限制会阻止 `complete: true`。 */
export function collectLimitations({
  cfg,
  references,
  definitions,
  dynamic,
}: DataflowLimitationContext) {
  const limitations: string[] = [];

  if (dynamic.includes("eval")) {
    limitations.push("直接或间接 eval 可创建或改写静态分析看不到的绑定");
  }

  if (dynamic.includes("with")) {
    limitations.push("with 使词法作用域解析无法静态确定");
  }

  if (dynamic.includes("function-constructor")) {
    limitations.push("Function 构造器可在运行时生成访问自由变量的代码");
  }

  const hasExceptionEdges = cfg.nodes.some(
    (node) =>
      node.kind === "try" || node.kind === "catch" || node.kind === "finally"
  );

  if (hasExceptionEdges) {
    limitations.push(
      "try/catch/finally 的异常发生点不精确，catch 入口保守视为可达"
    );
  }

  const reads = references.reads ?? [];
  const writes = references.writes ?? [];

  if (reads.some((read) => read.field) || writes.some((write) => write.field)) {
    limitations.push("字段读写按根绑定建模，字段级别名与精度未展开");
  }

  if (
    [...reads, ...writes].some((record) => record.accessPath?.includes("[*]"))
  ) {
    limitations.push("动态成员访问以 [*] 建模，无法区分具体属性");
  }

  if ((references.externalWrites?.length ?? 0) > 0) {
    limitations.push("未绑定（全局）写入可能被未知外部代码改写");
  }

  if (definitions.some((definition) => definition.kind === "var-hoist")) {
    limitations.push("var 提升按入口单一定义建模，同一绑定的多次声明不区分");
  }

  if (definitions.some((definition) => definition.kind === "function-hoist")) {
    limitations.push("函数声明提升按入口单一定义建模，重复声明不区分");
  }

  return limitations;
}
