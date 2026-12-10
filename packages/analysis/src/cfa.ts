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

import type { CallGraph } from "./callgraph.js";
import type { FunctionCFG, ProgramCFGResult, CFGEdge } from "./cfg.js";

/** CFA 预算。 */
export interface CFABudgets {
  readonly maxNodes: number;
  readonly maxIterations: number;
  readonly maxLoopNodes: number;
}

/** CFA 选项。 */
export interface CFAAnalysisOptions {
  readonly callgraph?: CallGraph | null;
  readonly maxNodes?: number;
  readonly maxIterations?: number;
  readonly maxLoopNodes?: number;
}

/** 自然循环结构。 */
export interface CFALoop {
  readonly header: number;
  readonly latches: number[];
  readonly nodes: number[];
  readonly size: number;
  depth: number;
}

/** 单函数控制流分析结果。 */
export interface CFAFunctionResult {
  readonly cfgId: number;
  readonly kind: "program" | "function";
  readonly name: string | null;
  readonly entry: number;
  readonly exit: number;
  readonly nodes: number;
  readonly edges: number;
  readonly reachable: number;
  readonly unreachable: number[];
  readonly canReachExit: number;
  readonly immediateDominators: Readonly<Record<string, number | null>>;
  readonly dominatorDepth: Readonly<Record<string, number>>;
  readonly loops: CFALoop[];
  readonly maxLoopDepth: number;
  readonly cyclicComponents: number[][];
  readonly irreducibleComponents: number[][];
  readonly reducible: boolean;
  readonly exitReachable: number[];
  readonly converged: boolean;
  readonly complete: boolean;
  readonly limitations: string[];
}

/** 调用图不可达函数。 */
export interface CFAUnreachableFunction {
  readonly functionId: string;
  readonly cfgId: number;
  readonly name: string | null;
  readonly kind: "program" | "function";
}

/** 调用图递归环。 */
export interface CFARecursiveCycle {
  readonly functions: string[];
  readonly cfgIds: number[];
}

/** 调用可达性结果。 */
export interface CFACallResult {
  readonly available: boolean;
  readonly root: string | null;
  readonly reachable: string[];
  readonly depths?: Readonly<Record<string, number>>;
  readonly unreachable: CFAUnreachableFunction[];
  readonly recursive: CFARecursiveCycle[];
  readonly maxDepth: number;
  readonly complete: boolean;
  readonly limitations: string[];
}

/** CFA 聚合统计。 */
export interface CFAStats {
  readonly functions: number;
  readonly cfgNodes: number;
  readonly cfgEdges: number;
  readonly loops: number;
  readonly cyclicComponents: number;
  readonly irreducibleComponents: number;
  readonly unreachableFunctions: number;
  readonly recursiveCycles: number;
  readonly maxLoopDepth: number;
  readonly maxCallDepth: number;
}

/** CFA 完整结果。 */
export interface CFAAnalysisResult {
  readonly schemaVersion: 1;
  readonly engine: "cj-cfa";
  readonly budgets: CFABudgets;
  readonly functions: CFAFunctionResult[];
  readonly calls: CFACallResult;
  readonly stats: CFAStats;
  readonly complete: boolean;
  readonly truncated: boolean;
  readonly limitations: string[];
}

interface DominanceInfo {
  readonly idom: Map<number, number | null>;
  readonly rpoIndex: Map<number, number>;
  readonly converged: boolean;
}

interface DominanceIndex {
  readonly tin: Map<number, number>;
  readonly tout: Map<number, number>;
}

interface TraversalFrame<Id extends number | string> {
  readonly node: Id;
  edges: Id[];
  cursor: number;
}

interface DominanceTraversalFrame {
  readonly node: number;
  cursor: number;
  entered: boolean;
}

const DEFAULT_BUDGETS: CFABudgets = Object.freeze({
  maxNodes: 100_000,
  maxIterations: 100_000,
  maxLoopNodes: 100_000,
});

/** 分析一个程序 CFG 的控制流结构。 */
export function analyzeControlFlow(
  programCFG: ProgramCFGResult,
  options: CFAAnalysisOptions = {}
) {
  if (!programCFG?.program || !Array.isArray(programCFG.functions)) {
    throw new TypeError(
      "analyzeControlFlow() expects a buildProgramCFG() result"
    );
  }

  const budgets = normalizeBudgets(options);
  const limitations = new Set<string>();
  const functions = orderedFunctions(programCFG);
  const results: CFAFunctionResult[] = [];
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

  const result: CFAAnalysisResult = {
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

  return result;
}

function orderedFunctions(programCFG: ProgramCFGResult) {
  const result: FunctionCFG[] = [];
  const seen = new Set<number>();

  for (const cfg of [programCFG.program, ...programCFG.functions]) {
    if (!cfg || seen.has(cfg.id)) {
      continue;
    }

    seen.add(cfg.id);
    result.push(cfg);
  }

  return result;
}

function normalizeBudgets(value: CFAAnalysisOptions) {
  const budgets = { ...DEFAULT_BUDGETS };

  budgets.maxNodes = positiveBudget(
    value.maxNodes,
    budgets.maxNodes,
    "maxNodes"
  );
  budgets.maxIterations = positiveBudget(
    value.maxIterations,
    budgets.maxIterations,
    "maxIterations"
  );
  budgets.maxLoopNodes = positiveBudget(
    value.maxLoopNodes,
    budgets.maxLoopNodes,
    "maxLoopNodes"
  );

  return budgets;
}

function positiveBudget(
  candidate: number | undefined,
  fallback: number,
  key: string
) {
  if (candidate === undefined) {
    return fallback;
  }

  if (!Number.isInteger(candidate) || candidate <= 0) {
    throw new Error(`cfa.${key} must be a positive integer`);
  }

  return candidate;
}

function analyzeFunction(cfg: FunctionCFG, budgets: CFABudgets) {
  const limitations = new Set<string>();
  const reachable = [...cfg.reachable].sort(ascending);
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
  const immediateDominators = new Map<number, number | null>();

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
  const cyclic = components.filter((component) => {
    const first = component[0];

    return (
      component.length > 1 ||
      (first != null && successors.get(first)?.includes(first) === true)
    );
  });
  const irreducible = cyclic.filter(
    (component) => !hasDominatingHeader(component, dominance, dominanceIndex)
  );
  const canReachExit = computeCanReachExit(cfg.exit, predecessors);
  const result: CFAFunctionResult = {
    cfgId: cfg.id,
    kind: cfg.kind,
    name: cfg.name ?? null,
    entry: cfg.entry,
    exit: cfg.exit,
    nodes: cfg.nodes.length,
    edges: cfg.edges.length,
    reachable: reachable.length,
    unreachable: [...cfg.unreachable].sort(ascending),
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

  return result;
}

function budgetExceededFunction(cfg: FunctionCFG, budgets: CFABudgets) {
  const result: CFAFunctionResult = {
    cfgId: cfg.id,
    kind: cfg.kind,
    name: cfg.name ?? null,
    entry: cfg.entry,
    exit: cfg.exit,
    nodes: cfg.nodes.length,
    edges: cfg.edges.length,
    reachable: cfg.reachable?.size ?? 0,
    unreachable: [...cfg.unreachable].sort(ascending),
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

  return result;
}

function edgeAdjacency(
  map: ReadonlyMap<number, readonly CFGEdge[]> | undefined,
  nodes: readonly number[],
  side: "from" | "to"
) {
  const allowed = new Set(nodes);
  const result = new Map<number, number[]>(nodes.map((nodeId) => [nodeId, []]));

  for (const nodeId of nodes) {
    for (const edge of map?.get(nodeId) ?? []) {
      const next = edge[side];

      if (allowed.has(next)) {
        result.get(nodeId)?.push(next);
      }
    }
  }

  for (const list of result.values()) {
    list.sort(ascending);
  }

  return result;
}

function computeDominators(
  nodes: readonly number[],
  successors: ReadonlyMap<number, readonly number[]>,
  predecessors: ReadonlyMap<number, readonly number[]>,
  entry: number,
  maxIterations: number,
  limitations: Set<string>
) {
  const order = reversePostorder(nodes, successors, entry);
  const rpoIndex = new Map(order.map((nodeId, index) => [nodeId, index]));
  const idom = new Map<number, number | null>([[entry, entry]]);
  let converged = false;

  for (let iteration = 0; iteration < maxIterations; iteration++) {
    let changed = false;

    for (const nodeId of order) {
      if (nodeId === entry) {
        continue;
      }

      let next: number | null = null;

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

  const result: DominanceInfo = { idom, rpoIndex, converged };

  return result;
}

function reversePostorder(
  nodes: readonly number[],
  successors: ReadonlyMap<number, readonly number[]>,
  entry: number
) {
  const allowed = new Set(nodes);
  const postorder: number[] = [];
  const visited = new Set([entry]);
  const work: TraversalFrame<number>[] = [
    { node: entry, edges: [...(successors.get(entry) ?? [])], cursor: 0 },
  ];

  while (work.length > 0) {
    const frame = work.at(-1);

    if (!frame) {
      break;
    }

    if (frame.cursor < frame.edges.length) {
      const next = frame.edges[frame.cursor];

      frame.cursor++;

      if (next != null && allowed.has(next) && !visited.has(next)) {
        visited.add(next);
        work.push({
          node: next,
          edges: [...(successors.get(next) ?? [])],
          cursor: 0,
        });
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

function intersectDominators(
  left: number,
  right: number,
  rpoIndex: ReadonlyMap<number, number>,
  idom: ReadonlyMap<number, number | null>
) {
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

function buildDominanceIndex(idom: ReadonlyMap<number, number | null>) {
  const children = new Map<number, number[]>();
  const roots: number[] = [];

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
  const tin = new Map<number, number>();
  const tout = new Map<number, number>();
  let counter = 0;

  for (const root of roots) {
    const work: DominanceTraversalFrame[] = [
      { node: root, cursor: 0, entered: false },
    ];

    while (work.length > 0) {
      const frame = work.at(-1);

      if (!frame) {
        break;
      }

      if (!frame.entered) {
        tin.set(frame.node, counter++);
        frame.entered = true;
      }

      const kids = children.get(frame.node) ?? [];

      if (frame.cursor < kids.length) {
        const child = kids[frame.cursor];

        frame.cursor++;

        if (child != null) {
          work.push({ node: child, cursor: 0, entered: false });
        }

        continue;
      }

      tout.set(frame.node, counter++);
      work.pop();
    }
  }

  const result: DominanceIndex = { tin, tout };

  return result;
}

function dominates(index: DominanceIndex, ancestor: number, nodeId: number) {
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

function dominatorDepths(
  immediateDominators: ReadonlyMap<number, number | null>
) {
  const depths = new Map<number, number>();
  const result: { [key: string]: number } = {};

  for (const nodeId of [...immediateDominators.keys()].sort(ascending)) {
    if (!depths.has(nodeId)) {
      const chain: number[] = [];
      const seen = new Set<number>();
      let current: number | null = nodeId;

      while (current != null && !depths.has(current) && !seen.has(current)) {
        chain.push(current);
        seen.add(current);
        current = immediateDominators.get(current) ?? null;
      }

      let depth: number;

      if (current == null) {
        // 链尾是根（idom 为 null）：根深度 0，逐级加一。
        depth = 0;
        const tail = chain.at(-1);

        if (tail != null) {
          depths.set(tail, 0);
        }

        for (let index = chain.length - 2; index >= 0; index--) {
          depth += 1;
          const node = chain[index];

          if (node != null) {
            depths.set(node, depth);
          }
        }
      } else if (depths.has(current)) {
        depth = depths.get(current) ?? 0;

        for (let index = chain.length - 1; index >= 0; index--) {
          depth += 1;
          const node = chain[index];

          if (node != null) {
            depths.set(node, depth);
          }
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

function detectLoops(
  nodes: readonly number[],
  predecessors: ReadonlyMap<number, readonly number[]>,
  dominanceIndex: DominanceIndex,
  maxLoopNodes: number,
  limitations: Set<string>
) {
  const latchesByHeader = new Map<number, number[]>();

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

  const loops: CFALoop[] = [];

  for (const header of [...latchesByHeader.keys()].sort(ascending)) {
    const latches = [...new Set(latchesByHeader.get(header) ?? [])].sort(
      ascending
    );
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

function collectLoopBody(
  header: number,
  latches: readonly number[],
  predecessors: ReadonlyMap<number, readonly number[]>,
  maxLoopNodes: number,
  limitations: Set<string>
) {
  const body = new Set([header]);
  const work: number[] = [];

  for (const latch of latches) {
    if (!body.has(latch)) {
      body.add(latch);
      work.push(latch);
    }
  }

  for (let index = 0; index < work.length; index++) {
    const nodeId = work[index];

    if (nodeId == null) {
      continue;
    }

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

function assignLoopDepths(loops: CFALoop[]) {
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

function hasDominatingHeader(
  component: readonly number[],
  dominance: DominanceInfo,
  dominanceIndex: DominanceIndex
) {
  const [first] = component;

  if (first == null) {
    return false;
  }

  let candidate = first;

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

function stronglyConnectedComponents<Id extends number | string>(
  nodes: readonly Id[],
  successors: ReadonlyMap<Id, readonly Id[]>,
  compare: (left: Id, right: Id) => number = ascendingIds
) {
  const indices = new Map<Id, number>();
  const low = new Map<Id, number>();
  const onStack = new Set<Id>();
  const stack: Id[] = [];
  const components: Id[][] = [];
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
    const work: TraversalFrame<Id>[] = [
      { node: root, edges: [...(successors.get(root) ?? [])], cursor: 0 },
    ];

    while (work.length > 0) {
      const frame = work.at(-1);

      if (!frame) {
        break;
      }

      if (frame.cursor < frame.edges.length) {
        const next = frame.edges[frame.cursor];

        frame.cursor++;

        if (next == null) {
          continue;
        }

        if (!indices.has(next)) {
          indices.set(next, counter);
          low.set(next, counter);
          counter++;
          stack.push(next);
          onStack.add(next);
          work.push({
            node: next,
            edges: [...(successors.get(next) ?? [])],
            cursor: 0,
          });
        } else if (onStack.has(next)) {
          low.set(
            frame.node,
            Math.min(low.get(frame.node) ?? 0, indices.get(next) ?? 0)
          );
        }

        continue;
      }

      work.pop();

      if (work.length > 0) {
        const parent = work.at(-1)?.node;

        if (parent != null) {
          low.set(
            parent,
            Math.min(low.get(parent) ?? 0, low.get(frame.node) ?? 0)
          );
        }
      }

      if (low.get(frame.node) !== indices.get(frame.node)) {
        continue;
      }

      const component: Id[] = [];

      while (stack.length > 0) {
        const popped = stack.pop();

        if (popped == null) {
          break;
        }

        onStack.delete(popped);
        component.push(popped);

        if (popped === frame.node) {
          break;
        }
      }

      components.push(component.sort(compare));
    }
  }

  return components.sort((left, right) => {
    const leftFirst = left[0];
    const rightFirst = right[0];

    return leftFirst == null || rightFirst == null
      ? 0
      : compare(leftFirst, rightFirst);
  });
}

function computeCanReachExit(
  exit: number,
  predecessors: ReadonlyMap<number, readonly number[]>
) {
  const seen = new Set([exit]);
  const queue = [exit];

  for (let index = 0; index < queue.length; index++) {
    const current = queue[index];

    if (current == null) {
      continue;
    }

    for (const pred of predecessors.get(current) ?? []) {
      if (seen.has(pred)) {
        continue;
      }

      seen.add(pred);
      queue.push(pred);
    }
  }

  return [...seen].sort(ascending);
}

function analyzeCallReachability(
  callgraph: CallGraph | null,
  limitations: Set<string>
) {
  if (!callgraph || !Array.isArray(callgraph.functions)) {
    limitations.add("cfa-callgraph-missing");
    const result: CFACallResult = {
      available: false,
      root: null,
      reachable: [],
      unreachable: [],
      recursive: [],
      maxDepth: 0,
      complete: false,
      limitations: ["cfa-callgraph-missing"],
    };

    return result;
  }

  const known = new Map(callgraph.functions.map((entry) => [entry.id, entry]));
  const adjacency = new Map<string, string[]>(
    [...known.keys()].map((id) => [id, []])
  );

  for (const edge of callgraph.edges) {
    if (!edge.callee || !known.has(edge.caller) || !known.has(edge.callee)) {
      continue;
    }

    const list = adjacency.get(edge.caller);

    if (list && !list.includes(edge.callee)) {
      list.push(edge.callee);
      list.sort(compareText);
    }
  }

  const root =
    callgraph.functions.find((entry) => entry.kind === "program")?.id ??
    callgraph.functions[0]?.id ??
    null;
  const depths = new Map<string, number>();
  const queue = root ? [root] : [];

  if (root) {
    depths.set(root, 0);
  }

  for (let index = 0; index < queue.length; index++) {
    const current = queue[index];

    if (current == null) {
      continue;
    }

    for (const next of adjacency.get(current) ?? []) {
      if (depths.has(next)) {
        continue;
      }

      depths.set(next, (depths.get(current) ?? 0) + 1);
      queue.push(next);
    }
  }

  const unreachable: CFAUnreachableFunction[] = [...known.values()]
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
    adjacency,
    compareText
  );
  const recursive: CFARecursiveCycle[] = components
    .filter((component) => {
      const first = component[0];

      return (
        component.length > 1 ||
        (first != null && adjacency.get(first)?.includes(first) === true)
      );
    })
    .map((component) => ({
      functions: component,
      cfgIds: component
        .map((id) => known.get(id)?.cfgId ?? null)
        .filter((cfgId): cfgId is number => Number.isInteger(cfgId)),
    }));
  const limitationsSet = new Set(callgraph.limitations);

  if (callgraph.complete === false) {
    limitationsSet.add("cfa-callgraph-incomplete");
  }

  for (const limitation of limitationsSet) {
    limitations.add(limitation);
  }

  if (unreachable.length > 0) {
    limitations.add("cfa-unreachable-static-only");
  }

  const result: CFACallResult = {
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

  return result;
}

function compareFunctionEntries(
  left: CFAUnreachableFunction,
  right: CFAUnreachableFunction
) {
  return compareText(left.functionId, right.functionId);
}

function buildStats(
  functions: readonly CFAFunctionResult[],
  calls: CFACallResult
) {
  const result: CFAStats = {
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

  return result;
}

function toSortedRecord<Key extends number | string, Value>(
  map: ReadonlyMap<Key, Value>
) {
  const result: { [key: string]: Value } = {};
  const entries = [...map.entries()].sort((left, right) =>
    typeof left[0] === "number" && typeof right[0] === "number"
      ? Number(left[0]) - Number(right[0])
      : compareText(String(left[0]), String(right[0]))
  );

  for (const [key, value] of entries) {
    result[String(key)] = value;
  }

  return result;
}

function ascending(left: number, right: number) {
  return left - right;
}

function ascendingIds<Id extends number | string>(left: Id, right: Id) {
  return typeof left === "number" && typeof right === "number"
    ? left - right
    : compareText(String(left), String(right));
}

function compareText(left: string, right: string) {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}
