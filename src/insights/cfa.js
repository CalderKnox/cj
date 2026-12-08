/**
 * 控制流分析（CFA）内核：把 CFG 从“节点 + 边”升格为可判定的结构事实。
 *
 * 回答的问题：
 * - 每个节点的支配边界是什么（哪条路径必经哪个点）；
 * - 哪些边是回边，自然循环的 header / latch / body 是什么；
 * - 哪块控制流形成强连通分量（循环 / 递归结构）；
 * - 从程序入口沿**已解析调用**能到达哪些函数，哪些函数不可达；
 * - 函数调用图里的递归环是什么。
 *
 * 边界：只读、确定、有界；不执行输入、不修改 AST。不可达函数只表示
 * “沿静态解析到的调用边不可达”，动态派发 / 字符串调用仍可能触达它们，
 * 因此结论带 `cfa-unreachable-static-only` 限制，不能作为删除证明。
 *
 * MECE 定位：本模块是洞察基础设施，不是第 11 个分析层。它补充结构层
 * 的裸图事实（支配 / 循环 / SCC / 调用可达），不重复 CFG 或调用图解析。
 */

const DEFAULT_BUDGETS = Object.freeze({
  maxNodes: 100_000,
  maxIterations: 100_000,
  maxLoopNodes: 100_000,
});

/**
 * 分析一个程序 CFG 的控制流结构。
 *
 * @param {{ program: object, functions: object[], byId?: Map<number, object> }} programCFG
 *   `buildProgramCFG()` 的结果。
 * @param {{
 *   callgraph?: object | null,
 *   maxNodes?: number,
 *   maxIterations?: number,
 *   maxLoopNodes?: number,
 * }} [options]
 * @returns {object}
 */
export function analyzeControlFlow(programCFG, options = {}) {
  if (!programCFG?.program || !Array.isArray(programCFG.functions)) {
    throw new TypeError(
      "analyzeControlFlow() expects a buildProgramCFG() result"
    );
  }

  const budgets = normalizeBudgets(options);
  const limitations = new Set();
  const functions = orderedFunctions(programCFG);
  const results = [];
  let complete = true;

  for (const cfg of functions) {
    if (cfg.nodes.length > budgets.maxNodes) {
      limitations.add("cfa-node-budget");
      complete = false;
      results.push(budgetExceededFunction(cfg, budgets));
      continue;
    }

    const result = analyzeFunction(cfg, budgets);

    if (!result.complete) {
      complete = false;
    }

    for (const limitation of result.limitations) {
      limitations.add(limitation);
    }

    results.push(result);
  }

  const calls = analyzeCallReachability(options.callgraph ?? null, limitations);

  if (!calls.complete) {
    complete = false;
  }

  return {
    schemaVersion: 1,
    engine: "cj-cfa",
    budgets,
    functions: results,
    calls,
    stats: buildStats(results, calls),
    complete,
    truncated: [...limitations].some((entry) => entry.endsWith("-budget")),
    limitations: [...limitations].sort(compareText),
  };
}

/**
 * @param {{ program: object, functions: object[] }} programCFG
 * @returns {object[]}
 */
function orderedFunctions(programCFG) {
  const result = [];
  const seen = new Set();

  for (const cfg of [programCFG.program, ...programCFG.functions]) {
    if (!cfg || seen.has(cfg.id)) {
      continue;
    }

    seen.add(cfg.id);
    result.push(cfg);
  }

  return result;
}

/**
 * @param {object} value
 * @returns {typeof DEFAULT_BUDGETS}
 */
function normalizeBudgets(value) {
  const budgets = { ...DEFAULT_BUDGETS };

  for (const key of Object.keys(DEFAULT_BUDGETS)) {
    if (value[key] === undefined) {
      continue;
    }

    if (!Number.isInteger(value[key]) || value[key] <= 0) {
      throw new Error(`cfa.${key} must be a positive integer`);
    }

    budgets[key] = value[key];
  }

  return budgets;
}

/**
 * @param {object} cfg
 * @param {typeof DEFAULT_BUDGETS} budgets
 * @returns {object}
 */
function analyzeFunction(cfg, budgets) {
  const limitations = new Set();
  const reachable = [...(cfg.reachable ?? new Set())].sort(ascending);
  const successors = edgeAdjacency(cfg.successors, reachable, "to");
  const predecessors = edgeAdjacency(cfg.predecessors, reachable, "from");
  const dominance = computeDominators(
    reachable,
    successors,
    predecessors,
    cfg.entry,
    budgets.maxIterations,
    limitations
  );
  const immediateDominators = new Map();

  for (const nodeId of reachable) {
    const idom = dominance.idom.get(nodeId) ?? null;

    // 入口的 idom 指向自身（算法内部需要），对外一律投影为 null。
    immediateDominators.set(nodeId, idom === nodeId ? null : idom);
  }

  const dominanceIndex = buildDominanceIndex(dominance.idom);
  const loops = detectLoops(
    reachable,
    predecessors,
    dominanceIndex,
    budgets.maxLoopNodes,
    limitations
  );
  const components = stronglyConnectedComponents(reachable, successors);
  const cyclic = components.filter(
    (component) =>
      component.length > 1 ||
      successors.get(component[0])?.includes(component[0]) === true
  );
  const irreducible = cyclic.filter(
    (component) => !hasDominatingHeader(component, dominance, dominanceIndex)
  );
  const canReachExit = computeCanReachExit(cfg.exit, predecessors);

  return {
    cfgId: cfg.id,
    kind: cfg.kind,
    name: cfg.name ?? null,
    entry: cfg.entry,
    exit: cfg.exit,
    nodes: cfg.nodes.length,
    edges: cfg.edges.length,
    reachable: reachable.length,
    unreachable: [...(cfg.unreachable ?? [])].sort(ascending),
    canReachExit: canReachExit.length,
    immediateDominators: toSortedRecord(immediateDominators),
    dominatorDepth: dominatorDepths(immediateDominators),
    loops,
    maxLoopDepth: loops.reduce((max, loop) => Math.max(max, loop.depth), 0),
    cyclicComponents: cyclic,
    irreducibleComponents: irreducible,
    reducible: irreducible.length === 0,
    exitReachable: canReachExit,
    converged: dominance.converged,
    // 循环体被预算截断时，loops/支配关系只覆盖部分自然循环，不能声称完整。
    complete: dominance.converged && !limitations.has("cfa-loop-budget"),
    limitations: [...limitations].sort(compareText),
  };
}

/**
 * @param {object} cfg
 * @param {typeof DEFAULT_BUDGETS} budgets
 * @returns {object}
 */
function budgetExceededFunction(cfg, budgets) {
  return {
    cfgId: cfg.id,
    kind: cfg.kind,
    name: cfg.name ?? null,
    entry: cfg.entry,
    exit: cfg.exit,
    nodes: cfg.nodes.length,
    edges: cfg.edges.length,
    reachable: cfg.reachable?.size ?? 0,
    unreachable: [...(cfg.unreachable ?? [])].sort(ascending),
    canReachExit: 0,
    immediateDominators: {},
    dominatorDepth: {},
    loops: [],
    maxLoopDepth: 0,
    cyclicComponents: [],
    irreducibleComponents: [],
    reducible: true,
    exitReachable: [],
    converged: false,
    complete: false,
    limitations: ["cfa-node-budget", `cfa-max-nodes-${budgets.maxNodes}`],
  };
}

/**
 * 把 CFG 边表投影成节点邻接表；`side` 选择边的起点或终点。
 *
 * @param {Map<number, object[]> | undefined} map
 * @param {number[]} nodes
 * @param {"from" | "to"} side
 * @returns {Map<number, number[]>}
 */
function edgeAdjacency(map, nodes, side) {
  const allowed = new Set(nodes);
  const result = new Map(nodes.map((nodeId) => [nodeId, []]));

  for (const nodeId of nodes) {
    for (const edge of map?.get(nodeId) ?? []) {
      const next = edge[side];

      if (allowed.has(next)) {
        result.get(nodeId).push(next);
      }
    }
  }

  for (const list of result.values()) {
    list.sort(ascending);
  }

  return result;
}

/**
 * 迭代支配关系：Cooper–Harvey–Kennedy 的直接支配者不动点。
 *
 * 旧实现为每个节点保存完整支配集（`new Set(all)`），初始化即 O(V²) 内存，
 * 与默认 `maxNodes = 100000` 不相容。这里只保存 immediate dominator
 * （O(V) 内存），支配关系改由 idom 链查询；逆后序保证每个非入口可达节点
 * 至少有一个已处理前驱，因此第一轮即可赋值。
 *
 * @param {number[]} nodes
 * @param {Map<number, number[]>} successors
 * @param {Map<number, number[]>} predecessors
 * @param {number} entry
 * @param {number} maxIterations
 * @param {Set<string>} limitations
 * @returns {{
 *   idom: Map<number, number | null>,
 *   rpoIndex: Map<number, number>,
 *   converged: boolean,
 * }}
 */
function computeDominators(
  nodes,
  successors,
  predecessors,
  entry,
  maxIterations,
  limitations
) {
  const order = reversePostorder(nodes, successors, entry);
  const rpoIndex = new Map(order.map((nodeId, index) => [nodeId, index]));
  const idom = new Map([[entry, entry]]);
  let converged = false;

  for (let iteration = 0; iteration < maxIterations; iteration++) {
    let changed = false;

    for (const nodeId of order) {
      if (nodeId === entry) {
        continue;
      }

      let next = null;

      for (const pred of predecessors.get(nodeId) ?? []) {
        if (!idom.has(pred)) {
          continue;
        }

        next =
          next == null ? pred : intersectDominators(pred, next, rpoIndex, idom);
      }

      if (next != null && idom.get(nodeId) !== next) {
        idom.set(nodeId, next);
        changed = true;
      }
    }

    if (!changed) {
      converged = true;
      break;
    }
  }

  for (const nodeId of order) {
    if (!idom.has(nodeId)) {
      // 孤岛（无前驱）按旧语义只有自身支配；对外 idom 投影为 null。
      idom.set(nodeId, null);
    }
  }

  if (!converged) {
    limitations.add("cfa-dominator-budget");
  }

  return { idom, rpoIndex, converged };
}

/**
 * 从入口做迭代 DFS 得到逆后序（RPO）。RPO 是支配不动点的求值顺序：
 * 除入口外的每个可达节点，其 DFS 父节点一定先于它出现。
 *
 * @param {number[]} nodes
 * @param {Map<number, number[]>} successors
 * @param {number} entry
 * @returns {number[]}
 */
function reversePostorder(nodes, successors, entry) {
  const allowed = new Set(nodes);
  const postorder = [];
  const visited = new Set([entry]);
  const work = [{ node: entry, edges: successors.get(entry) ?? [], cursor: 0 }];

  while (work.length > 0) {
    const frame = work.at(-1);

    if (frame.cursor < frame.edges.length) {
      const next = frame.edges[frame.cursor];

      frame.cursor++;

      if (allowed.has(next) && !visited.has(next)) {
        visited.add(next);
        work.push({ node: next, edges: successors.get(next) ?? [], cursor: 0 });
      }

      continue;
    }

    work.pop();
    postorder.push(frame.node);
  }

  // 可达集合之外的节点（理论上不会出现）按输入顺序补上，避免静默丢弃。
  for (const nodeId of nodes) {
    if (!visited.has(nodeId)) {
      postorder.push(nodeId);
    }
  }

  return postorder.reverse();
}

/**
 * CHK 的相交操作：沿 RPO 序号较大的节点上溯，直到两个节点相遇。
 *
 * @param {number} left
 * @param {number} right
 * @param {Map<number, number>} rpoIndex
 * @param {Map<number, number | null>} idom
 * @returns {number}
 */
function intersectDominators(left, right, rpoIndex, idom) {
  let first = left;
  let second = right;

  while (first !== second) {
    while ((rpoIndex.get(first) ?? -1) > (rpoIndex.get(second) ?? -1)) {
      const next = idom.get(first);

      if (next == null || next === first) {
        return second;
      }

      first = next;
    }

    while ((rpoIndex.get(second) ?? -1) > (rpoIndex.get(first) ?? -1)) {
      const next = idom.get(second);

      if (next == null || next === second) {
        return first;
      }

      second = next;
    }
  }

  return first;
}

/**
 * 支配树的区间编号：u 支配 v 当且仅当 u 的 DFS 区间包含 v。
 * 一次 O(V) 预处理把支配查询从 O(depth) 降到 O(1)，避免回边检测在
 * 链状 CFG 上退化为 O(V²)。
 *
 * @param {Map<number, number | null>} idom
 * @returns {{ tin: Map<number, number>, tout: Map<number, number> }}
 */
function buildDominanceIndex(idom) {
  const children = new Map();
  const roots = [];

  for (const nodeId of idom.keys()) {
    children.set(nodeId, []);
  }

  for (const [nodeId, parent] of idom) {
    if (parent == null || parent === nodeId) {
      roots.push(nodeId);
    } else {
      const list = children.get(parent);

      if (list) {
        list.push(nodeId);
      } else {
        children.set(parent, [nodeId]);
      }
    }
  }

  for (const list of children.values()) {
    list.sort(ascending);
  }

  roots.sort(ascending);

  const tin = new Map();
  const tout = new Map();
  let counter = 0;

  for (const root of roots) {
    const work = [{ node: root, cursor: 0, entered: false }];

    while (work.length > 0) {
      const frame = work.at(-1);

      if (!frame.entered) {
        tin.set(frame.node, counter++);
        frame.entered = true;
      }

      const kids = children.get(frame.node) ?? [];

      if (frame.cursor < kids.length) {
        const child = kids[frame.cursor];

        frame.cursor++;
        work.push({ node: child, cursor: 0, entered: false });
        continue;
      }

      tout.set(frame.node, counter++);
      work.pop();
    }
  }

  return { tin, tout };
}

/**
 * 区间编号下的支配判定（O(1)）。
 *
 * @param {{ tin: Map<number, number>, tout: Map<number, number> }} index
 * @param {number} ancestor
 * @param {number} nodeId
 * @returns {boolean}
 */
function dominates(index, ancestor, nodeId) {
  if (ancestor === nodeId) {
    return true;
  }

  const start = index.tin.get(ancestor);
  const end = index.tout.get(ancestor);
  const inner = index.tin.get(nodeId);
  const innerEnd = index.tout.get(nodeId);

  if (
    start === undefined ||
    end === undefined ||
    inner === undefined ||
    innerEnd === undefined
  ) {
    return false;
  }

  return start <= inner && innerEnd <= end;
}

/**
 * 支配深度：idom 链长度，根为 0。用记忆化把旧实现的 O(V·depth) 降到 O(V)，
 * 否则链状 CFG 上 `maxNodes = 100000` 会退化成 O(V²) 时间。
 *
 * @param {Map<number, number | null>} immediateDominators
 * @returns {Record<string, number>}
 */
function dominatorDepths(immediateDominators) {
  const depths = new Map();
  const result = {};

  for (const nodeId of [...immediateDominators.keys()].sort(ascending)) {
    if (!depths.has(nodeId)) {
      const chain = [];
      const seen = new Set();
      let current = nodeId;

      while (current != null && !depths.has(current) && !seen.has(current)) {
        chain.push(current);
        seen.add(current);
        current = immediateDominators.get(current) ?? null;
      }

      let depth;

      if (current == null) {
        // 链尾是根（idom 为 null）：根深度 0，逐级加一。
        depth = 0;
        depths.set(chain.at(-1), 0);

        for (let index = chain.length - 2; index >= 0; index--) {
          depth += 1;
          depths.set(chain[index], depth);
        }
      } else if (depths.has(current)) {
        depth = depths.get(current);

        for (let index = chain.length - 1; index >= 0; index--) {
          depth += 1;
          depths.set(chain[index], depth);
        }
      } else {
        // 环（idom 构造保证不会出现）：按 0 处理，保持有界、确定。
        for (const node of chain) {
          depths.set(node, 0);
        }
      }
    }

    result[String(nodeId)] = depths.get(nodeId) ?? 0;
  }

  return result;
}

/**
 * 自然循环：回边 `latch -> header`，其中 header 支配 latch。
 *
 * @param {number[]} nodes
 * @param {Map<number, number[]>} predecessors
 * @param {{ tin: Map<number, number>, tout: Map<number, number> }} dominanceIndex
 * @param {number} maxLoopNodes
 * @param {Set<string>} limitations
 * @returns {object[]}
 */
function detectLoops(
  nodes,
  predecessors,
  dominanceIndex,
  maxLoopNodes,
  limitations
) {
  const latchesByHeader = new Map();

  for (const nodeId of nodes) {
    for (const pred of predecessors.get(nodeId) ?? []) {
      // 回边 `pred -> nodeId`：目标 nodeId 必须支配源 pred。
      if (!dominates(dominanceIndex, nodeId, pred)) {
        continue;
      }

      const latches = latchesByHeader.get(nodeId) ?? [];
      latches.push(pred);
      latchesByHeader.set(nodeId, latches);
    }
  }

  const loops = [];

  for (const header of [...latchesByHeader.keys()].sort(ascending)) {
    const latches = [...new Set(latchesByHeader.get(header))].sort(ascending);
    const body = collectLoopBody(
      header,
      latches,
      predecessors,
      maxLoopNodes,
      limitations
    );

    loops.push({
      header,
      latches,
      nodes: [...body].sort(ascending),
      size: body.size,
      depth: 0,
    });
  }

  assignLoopDepths(loops);

  return loops;
}

/**
 * @param {number} header
 * @param {number[]} latches
 * @param {Map<number, number[]>} predecessors
 * @param {number} maxLoopNodes
 * @param {Set<string>} limitations
 * @returns {Set<number>}
 */
function collectLoopBody(
  header,
  latches,
  predecessors,
  maxLoopNodes,
  limitations
) {
  const body = new Set([header]);
  const work = [];

  for (const latch of latches) {
    if (!body.has(latch)) {
      body.add(latch);
      work.push(latch);
    }
  }

  for (let index = 0; index < work.length; index++) {
    const nodeId = work[index];

    for (const pred of predecessors.get(nodeId) ?? []) {
      if (pred === header || body.has(pred)) {
        continue;
      }

      if (body.size >= maxLoopNodes) {
        limitations.add("cfa-loop-budget");
        return body;
      }

      body.add(pred);
      work.push(pred);
    }
  }

  return body;
}

/**
 * 外层循环的 body 必然包含内层 header；按 body 大小降序即可稳定推出深度。
 *
 * @param {object[]} loops
 */
function assignLoopDepths(loops) {
  const ordered = [...loops].sort(
    (left, right) => right.size - left.size || left.header - right.header
  );

  for (const loop of ordered) {
    let depth = 1;

    for (const other of ordered) {
      if (other === loop || other.size <= loop.size) {
        continue;
      }

      if (other.nodes.includes(loop.header)) {
        depth = Math.max(depth, other.depth + 1);
      }
    }

    loop.depth = depth;
  }
}

/**
 * 若 SCC 中存在一个节点支配 SCC 内所有其它节点，则该 SCC 有唯一入口。
 *
 * 支配者一定更早出现在 RPO；因此唯一可能的 header 是 SCC 中 RPO 最小的
 * 节点，只需对它做一次支配检查（O(k·depth)），不再对每个候选做 O(k²)。
 *
 * @param {number[]} component
 * @param {{ idom: Map<number, number | null>, rpoIndex: Map<number, number> }} dominance
 * @param {{ tin: Map<number, number>, tout: Map<number, number> }} dominanceIndex
 * @returns {boolean}
 */
function hasDominatingHeader(component, dominance, dominanceIndex) {
  if (component.length === 0) {
    return false;
  }

  let candidate = component[0];

  for (const nodeId of component) {
    const index = dominance.rpoIndex.get(nodeId) ?? Number.POSITIVE_INFINITY;
    const best = dominance.rpoIndex.get(candidate) ?? Number.POSITIVE_INFINITY;

    if (index < best) {
      candidate = nodeId;
    }
  }

  return component.every(
    (other) =>
      other === candidate || dominates(dominanceIndex, candidate, other)
  );
}

/**
 * 迭代 Tarjan：避免大 CFG 上的递归栈溢出。
 *
 * @param {number[]} nodes
 * @param {Map<number, number[]>} successors
 * @returns {number[][]}
 */
function stronglyConnectedComponents(nodes, successors) {
  const indices = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const components = [];
  let counter = 0;

  for (const root of nodes) {
    if (indices.has(root)) {
      continue;
    }

    indices.set(root, counter);
    low.set(root, counter);
    counter++;
    stack.push(root);
    onStack.add(root);

    const work = [{ node: root, edges: successors.get(root) ?? [], cursor: 0 }];

    while (work.length > 0) {
      const frame = work.at(-1);

      if (frame.cursor < frame.edges.length) {
        const next = frame.edges[frame.cursor];
        frame.cursor++;

        if (!indices.has(next)) {
          indices.set(next, counter);
          low.set(next, counter);
          counter++;
          stack.push(next);
          onStack.add(next);
          work.push({
            node: next,
            edges: successors.get(next) ?? [],
            cursor: 0,
          });
        } else if (onStack.has(next)) {
          low.set(frame.node, Math.min(low.get(frame.node), indices.get(next)));
        }

        continue;
      }

      work.pop();

      if (work.length > 0) {
        const parent = work.at(-1).node;
        low.set(parent, Math.min(low.get(parent), low.get(frame.node)));
      }

      if (low.get(frame.node) !== indices.get(frame.node)) {
        continue;
      }

      const component = [];

      while (stack.length > 0) {
        const popped = stack.pop();
        onStack.delete(popped);
        component.push(popped);

        if (popped === frame.node) {
          break;
        }
      }

      components.push(component.sort(ascending));
    }
  }

  return components.sort((left, right) => left[0] - right[0]);
}

/**
 * @param {number} exit
 * @param {Map<number, number[]>} predecessors
 * @returns {number[]}
 */
function computeCanReachExit(exit, predecessors) {
  const seen = new Set([exit]);
  const queue = [exit];

  for (let index = 0; index < queue.length; index++) {
    for (const pred of predecessors.get(queue[index]) ?? []) {
      if (seen.has(pred)) {
        continue;
      }

      seen.add(pred);
      queue.push(pred);
    }
  }

  return [...seen].sort(ascending);
}

/**
 * 沿已解析调用边的函数可达性。
 *
 * @param {object | null} callgraph
 * @param {Set<string>} limitations
 * @returns {object}
 */
function analyzeCallReachability(callgraph, limitations) {
  if (!callgraph || !Array.isArray(callgraph.functions)) {
    limitations.add("cfa-callgraph-missing");
    return {
      available: false,
      root: null,
      reachable: [],
      unreachable: [],
      recursive: [],
      maxDepth: 0,
      complete: false,
      limitations: ["cfa-callgraph-missing"],
    };
  }

  const known = new Map(callgraph.functions.map((entry) => [entry.id, entry]));
  const adjacency = new Map([...known.keys()].map((id) => [id, []]));

  for (const edge of callgraph.edges ?? []) {
    if (!edge.callee || !known.has(edge.caller) || !known.has(edge.callee)) {
      continue;
    }

    const list = adjacency.get(edge.caller);

    if (!list.includes(edge.callee)) {
      list.push(edge.callee);
      list.sort(compareText);
    }
  }

  const root =
    callgraph.functions.find((entry) => entry.kind === "program")?.id ??
    callgraph.functions[0]?.id ??
    null;
  const depths = new Map();
  const queue = root ? [root] : [];

  if (root) {
    depths.set(root, 0);
  }

  for (let index = 0; index < queue.length; index++) {
    const current = queue[index];

    for (const next of adjacency.get(current) ?? []) {
      if (depths.has(next)) {
        continue;
      }

      depths.set(next, (depths.get(current) ?? 0) + 1);
      queue.push(next);
    }
  }

  const unreachable = [...known.values()]
    .filter((entry) => entry.id !== root && !depths.has(entry.id))
    .map((entry) => ({
      functionId: entry.id,
      cfgId: entry.cfgId,
      name: entry.name ?? null,
      kind: entry.kind,
    }))
    .sort(compareFunctionEntries);
  const components = stronglyConnectedComponents(
    [...known.keys()].sort(compareText),
    adjacency
  );
  const recursive = components
    .filter(
      (component) =>
        component.length > 1 ||
        (adjacency.get(component[0]) ?? []).includes(component[0])
    )
    .map((component) => ({
      functions: component,
      cfgIds: component
        .map((id) => known.get(id)?.cfgId ?? null)
        .filter((cfgId) => Number.isInteger(cfgId)),
    }));
  const limitationsSet = new Set(
    Array.isArray(callgraph.limitations) ? callgraph.limitations : []
  );

  if (callgraph.complete === false) {
    limitationsSet.add("cfa-callgraph-incomplete");
  }

  for (const limitation of limitationsSet) {
    limitations.add(limitation);
  }

  if (unreachable.length > 0) {
    limitations.add("cfa-unreachable-static-only");
  }

  return {
    available: true,
    root,
    reachable: [...depths.keys()].sort(compareText),
    depths: toSortedRecord(depths),
    unreachable,
    recursive,
    maxDepth: Math.max(0, ...depths.values()),
    complete: callgraph.complete !== false,
    limitations: [...limitationsSet].sort(compareText),
  };
}

/**
 * @param {object} left
 * @param {object} right
 * @returns {number}
 */
function compareFunctionEntries(left, right) {
  return compareText(left.functionId, right.functionId);
}

/**
 * @param {object[]} functions
 * @param {object} calls
 * @returns {object}
 */
function buildStats(functions, calls) {
  return {
    functions: functions.length,
    cfgNodes: functions.reduce((sum, entry) => sum + entry.nodes, 0),
    cfgEdges: functions.reduce((sum, entry) => sum + entry.edges, 0),
    loops: functions.reduce((sum, entry) => sum + entry.loops.length, 0),
    cyclicComponents: functions.reduce(
      (sum, entry) => sum + entry.cyclicComponents.length,
      0
    ),
    irreducibleComponents: functions.reduce(
      (sum, entry) => sum + entry.irreducibleComponents.length,
      0
    ),
    unreachableFunctions: calls.unreachable.length,
    recursiveCycles: calls.recursive.length,
    maxLoopDepth: functions.reduce(
      (max, entry) => Math.max(max, entry.maxLoopDepth),
      0
    ),
    maxCallDepth: calls.maxDepth,
  };
}

/**
 * @param {Map<any, any>} map
 * @returns {Record<string, any>}
 */
function toSortedRecord(map) {
  const result = {};
  const keys = [...map.keys()].sort((left, right) =>
    typeof left === "number" && typeof right === "number"
      ? left - right
      : compareText(String(left), String(right))
  );

  for (const key of keys) {
    result[String(key)] = map.get(key);
  }

  return result;
}

/**
 * @param {number} left
 * @param {number} right
 * @returns {number}
 */
function ascending(left, right) {
  return left - right;
}

/**
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
function compareText(left, right) {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}
