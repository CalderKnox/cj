/**
 * 小型有向图上的支配关系（dominator）与后支配关系。
 *
 * 控制流重建需要两类结构证据：
 * - 支配树回答“从入口到某点必须经过哪些节点”，回边（目标支配源）即循环，
 *   调用方据此拒绝无法结构化的状态图；
 * - 后支配树在反向图上做同一计算，回答“某点的所有出口路径必须经过哪个
 *   节点”，即条件分支的汇合点。
 *
 * 算法采用迭代数据流（支配集求交），只依赖节点 id 与边，不读取 AST，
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

interface StackFrame {
  id: string;
  children: string[];
  next: number;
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

  const predecessors = collectPredecessors(
    reversePostorder,
    succ,
    reachable,
    order
  );

  const dominators = initializeDominators(reversePostorder, entry);

  solveDominators({ reversePostorder, entry, predecessors, dominators });

  const idom = immediateDominators(reversePostorder, entry, dominators, order);

  return {
    reachable,
    unreachable: nodes.filter((id) => !reachable.has(id)),
    dominators,
    idom,
    children: dominatorChildren(reversePostorder, idom, order),
    depth: dominatorDepth(reversePostorder, idom),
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

function reversePostorderOf(entry: string, succ: (id: string) => string[]) {
  const visited = new Set([entry]);
  const postorder: string[] = [];
  const stack: StackFrame[] = [{ id: entry, children: succ(entry), next: 0 }];

  while (stack.length > 0) {
    const frame = stack.at(-1);

    if (!frame) {
      break;
    }

    if (frame.next < frame.children.length) {
      const child = frame.children[frame.next];

      frame.next += 1;

      if (child === undefined || visited.has(child)) {
        continue;
      }

      visited.add(child);
      stack.push({ id: child, children: succ(child), next: 0 });
      continue;
    }

    postorder.push(frame.id);
    stack.pop();
  }

  return postorder.reverse();
}

function collectPredecessors(
  reversePostorder: string[],
  succ: (id: string) => string[],
  reachable: Set<string>,
  order: Map<string, number>
) {
  const predecessors = new Map<string, string[]>(
    reversePostorder.map((id) => [id, []])
  );

  for (const id of reversePostorder) {
    for (const child of succ(id)) {
      if (reachable.has(child)) {
        predecessors.get(child)?.push(id);
      }
    }
  }

  for (const list of predecessors.values()) {
    list.sort((left, right) => rankOf(order, left) - rankOf(order, right));
  }

  return predecessors;
}

function rankOf(order: Map<string, number>, id: string) {
  return order.get(id) ?? 0;
}

function initializeDominators(reversePostorder: string[], entry: string) {
  const dominators = new Map<string, Set<string>>();

  for (const id of reversePostorder) {
    dominators.set(id, new Set(id === entry ? [id] : reversePostorder));
  }

  return dominators;
}

function solveDominators({
  reversePostorder,
  entry,
  predecessors,
  dominators,
}: {
  reversePostorder: string[];
  entry: string;
  predecessors: Map<string, string[]>;
  dominators: Map<string, Set<string>>;
}) {
  let changed = true;

  while (changed) {
    changed = false;

    for (const id of reversePostorder) {
      if (id === entry) {
        continue;
      }

      const incoming = predecessors.get(id);

      if (!incoming || incoming.length === 0) {
        continue;
      }

      const first = incoming[0];

      if (first === undefined) {
        continue;
      }

      let next = new Set(dominators.get(first));

      for (let index = 1; index < incoming.length; index++) {
        const incomingDominators = dominators.get(incoming[index] ?? "");

        if (incomingDominators) {
          next = intersectSets(next, incomingDominators);
        }
      }

      next.add(id);

      const current = dominators.get(id);

      if (!current || !sameSet(next, current)) {
        dominators.set(id, next);
        changed = true;
      }
    }
  }
}

function immediateDominators(
  reversePostorder: string[],
  entry: string,
  dominators: Map<string, Set<string>>,
  order: Map<string, number>
) {
  const idom = new Map<string, string | null>();

  for (const id of reversePostorder) {
    if (id === entry) {
      idom.set(id, null);
      continue;
    }

    let best: string | null = null;

    for (const candidate of dominators.get(id) ?? []) {
      if (candidate === id) {
        continue;
      }

      if (best == null) {
        best = candidate;
        continue;
      }

      const candidateSize = dominators.get(candidate)?.size ?? 0;
      const bestSize = dominators.get(best)?.size ?? 0;

      if (
        candidateSize > bestSize ||
        (candidateSize === bestSize &&
          rankOf(order, candidate) < rankOf(order, best))
      ) {
        best = candidate;
      }
    }

    idom.set(id, best);
  }

  return idom;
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
    list.sort((left, right) => rankOf(order, left) - rankOf(order, right));
  }

  return children;
}

function dominatorDepth(
  reversePostorder: string[],
  idom: Map<string, string | null>
) {
  const depth = new Map<string, number>();
  const visiting = new Set<string>();

  const visit: (id: string) => number = (id) => {
    const known = depth.get(id);

    if (known !== undefined) {
      return known;
    }

    if (visiting.has(id)) {
      return 0;
    }

    visiting.add(id);
    const parent = idom.get(id);
    const value = parent == null ? 0 : visit(parent) + 1;

    visiting.delete(id);
    depth.set(id, value);

    return value;
  };

  for (const id of reversePostorder) {
    visit(id);
  }

  return depth;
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

function intersectSets(left: Set<string>, right: Set<string>) {
  const result = new Set<string>();

  for (const value of left) {
    if (right.has(value)) {
      result.add(value);
    }
  }

  return result;
}

function sameSet(left: Set<string>, right: Set<string>) {
  if (left.size !== right.size) {
    return false;
  }

  for (const value of left) {
    if (!right.has(value)) {
      return false;
    }
  }

  return true;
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
