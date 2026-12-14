import { solveImmediateDominators } from "@cj/core/shared/dominators.js";
import { reversePostorderOf } from "@cj/core/shared/graph-traversal.js";

/**
 * 小型有向图上的支配关系（dominator）与后支配关系。
 *
 * 控制流重建需要两类结构证据：
 * - 支配树回答“从入口到某点必须经过哪些节点”，回边（目标支配源）即循环，
 *   调用方据此拒绝无法结构化的状态图；
 * - 后支配树在反向图上做同一计算，回答“某点的所有出口路径必须经过哪个
 *   节点”，即条件分支的汇合点。
 *
 * 算法迭代求立即支配者，再沿父链展开支配集，只依赖节点 id 与边，不读取 AST，
 * 因此可独立测试。节点顺序由调用方提供，输出完全确定。
 */

const MAX_NODES = 2048;

interface DominatorGraph {
  nodes: string[];
  entry: string;
  successors: Map<string, string[]>;
}

interface BackEdge {
  from: string;
  to: string;
}

/**
 * 计算从 `entry` 可达节点上的支配树。
 *
 * `backEdges` 中的每条边 `from -> to` 都满足 `to` 支配 `from`，即该边
 * 是循环回边；无环状态图必然为空。
 */
export function buildDominatorTree({
  nodes,
  entry,
  successors,
}: DominatorGraph) {
  const order = new Map(nodes.map((id, index) => [id, index]));

  if (nodes.length > MAX_NODES || !order.has(entry)) {
    return emptyResult(nodes);
  }

  const succ = (id: string) => uniqueSuccessors(id, successors, order);
  const reversePostorder = reversePostorderOf(entry, succ);
  const reachable = new Set(reversePostorder);

  const predecessors = new Map<string, string[]>(
    reversePostorder.map((id) => [id, []])
  );
  for (const from of reversePostorder) {
    for (const to of succ(from)) {
      predecessors.get(to)?.push(from);
    }
  }

  const solved = solveImmediateDominators(
    entry,
    reversePostorder,
    (id) => predecessors.get(id) ?? [],
    Infinity
  );
  const dominators = new Map<string, Set<string>>();
  const idom = new Map<string, string | null>();
  const depth = new Map<string, number>();
  // Strict dominators precede their descendants in reverse postorder.
  for (const id of reversePostorder) {
    const parent = id === entry ? null : (solved.idom.get(id) ?? null);
    const chain = new Set(parent === null ? undefined : dominators.get(parent));
    depth.set(id, chain.size);
    dominators.set(id, chain.add(id));
    idom.set(id, parent);
  }

  return {
    reachable,
    unreachable: nodes.filter((id) => !reachable.has(id)),
    dominators,
    idom,
    children: dominatorChildren(reversePostorder, idom, order),
    depth,
    reversePostorder,
    backEdges: findBackEdges(reversePostorder, succ, dominators),
  };
}

/**
 * 计算到 `exit` 的后支配树：在原图的反向图上做支配分析。
 *
 * 返回值中的 `idom` 是该节点最近的后支配节点（汇合点）；若某个可达
 * 节点无法到达 `exit`，它不会出现在 `reachable` 中，调用方必须拒绝。
 */
export function buildPostDominatorTree({
  nodes,
  exit,
  successors,
}: Omit<DominatorGraph, "entry"> & { exit: string }) {
  const reversed = new Map<string, string[]>(nodes.map((id) => [id, []]));

  for (const id of nodes) {
    for (const child of successors.get(id) ?? []) {
      const incoming = reversed.get(child);

      if (incoming) {
        incoming.push(id);
      }
    }
  }

  return buildDominatorTree({ nodes, entry: exit, successors: reversed });
}

function uniqueSuccessors(
  id: string,
  successors: Map<string, string[]>,
  order: Map<string, number>
) {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const child of successors.get(id) ?? []) {
    if (!order.has(child) || seen.has(child)) {
      continue;
    }

    seen.add(child);
    result.push(child);
  }

  return result;
}

function dominatorChildren(
  reversePostorder: string[],
  idom: Map<string, string | null>,
  order: Map<string, number>
) {
  const children = new Map<string, string[]>(
    reversePostorder.map((id) => [id, []])
  );

  for (const id of reversePostorder) {
    const parent = idom.get(id);

    if (parent != null) {
      children.get(parent)?.push(id);
    }
  }

  for (const list of children.values()) {
    list.sort(
      (left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0)
    );
  }

  return children;
}

function findBackEdges(
  reversePostorder: string[],
  succ: (id: string) => string[],
  dominators: Map<string, Set<string>>
) {
  const backEdges: BackEdge[] = [];

  for (const from of reversePostorder) {
    for (const to of succ(from)) {
      if (dominators.get(from)?.has(to)) {
        backEdges.push({ from, to });
      }
    }
  }

  return backEdges;
}

function emptyResult(nodes: string[]) {
  return {
    reachable: new Set<string>(),
    unreachable: [...nodes],
    dominators: new Map<string, Set<string>>(),
    idom: new Map<string, string | null>(),
    children: new Map<string, string[]>(),
    depth: new Map<string, number>(),
    reversePostorder: [],
    backEdges: [],
  };
}
