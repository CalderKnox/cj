import type { FunctionCFG } from "./cfg.js";

/** 带控制谓词标签的控制依赖边。 */
export interface ControlDependenceEdge {
  readonly from: number;
  readonly to: number;
  readonly labels: string[];
}

interface PostDominatorResult {
  readonly immediatePostDominator: Map<number, number | null>;
  readonly domain: Set<number>;
  readonly canReachExit: Set<number>;
  readonly rpoIndex: Map<number, number>;
  readonly converged: boolean;
  readonly iterations: number;
  readonly limitations: string[];
}

interface ControlDependenceResult extends PostDominatorResult {
  readonly edges: ControlDependenceEdge[];
  readonly truncated: boolean;
  readonly complete: boolean;
}

interface PostDominatorOptions {
  readonly maxIterations?: number;
  readonly maxWork?: number;
}

interface ControlDependenceOptions extends PostDominatorOptions {
  readonly maxEdges?: number;
}

/**
 * 控制依赖图（CDG）：只回答“哪个节点的执行由哪个控制谓词决定”。
 *
 * 这是结构层答案的投影，不新增值 / 路径 / 信息流语义：它只读取 CFG 的
 * 节点、边与入口 / 出口，不做可行性判断。算法是 Cooper–Harvey–Kennedy
 * 直接后支配者 + Ferrante–Ottenstein–Warren 控制依赖前沿：
 *
 * - 计算域 `D = 从入口可达 ∩ 能到达出口`；入口不可达的死代码不参与；
 * - 在反向 CFG（根为 `exit`）上按逆后序求立即后支配者 `ipdom`；
 * - 对每条 CFG 边 `(Y, Z)`，若 `Z` 不后支配 `Y`，则从 `Z` 沿 `ipdom`
 *   上溯到 `ipdom(Y)`（不含）之间的节点控制依赖于 `Y`。
 *
 * 结果是**保守过近似**：`try/catch/finally` 的异常地点在本仓库的 CFG 中本就
 * 不精确，`switch` 判别式到 case 的边与 `try` 到 catch 的 `throw` 边仍是
 * 真实控制依赖来源。调用方不得把 CDG 当作路径可行性或等价性证明。
 *
 */

/**
 * 计算直接后支配者（CHK 算法，反向 CFG 上的支配者）。
 *
 */
export function computePostDominators(
  cfg: FunctionCFG,
  options: PostDominatorOptions = {}
) {
  if (!cfg || !Array.isArray(cfg.nodes)) {
    throw new TypeError("computePostDominators() expects a CFG");
  }

  const limitations = [];
  const canReachExit = reverseReachableFromExit(cfg);
  const domain = new Set(
    [...(cfg.reachable ?? [])].filter((id) => canReachExit.has(id))
  );
  const entryReachable = cfg.reachable ?? new Set();

  if (!entryReachable.has(cfg.exit)) {
    limitations.push("cdg-exit-unreachable");
  }

  if ([...entryReachable].some((id) => !canReachExit.has(id))) {
    limitations.push("cdg-no-exit-path");
  }

  if (domain.size === 0) {
    return {
      immediatePostDominator: new Map([[cfg.exit, null]]),
      domain,
      canReachExit,
      rpoIndex: new Map(),
      converged: true,
      iterations: 0,
      limitations,
    };
  }

  const rpo = reversePostOrder(cfg, domain);
  const rpoIndex = new Map(rpo.map((id, index) => [id, index]));
  const immediatePostDominator = new Map([[cfg.exit, cfg.exit]]);
  const maxIterations = options.maxIterations ?? domain.size + 1;
  const maxWork = options.maxWork ?? 2_000_000;
  let work = 0;
  let iterations = 0;
  let converged = false;

  while (iterations < maxIterations) {
    iterations++;
    let changed = false;

    for (const id of rpo) {
      if (id === cfg.exit) {
        continue;
      }

      const predecessors = [...(cfg.successors.get(id) ?? [])]
        .map((edge) => edge.to)
        .filter((candidate) => domain.has(candidate))
        .sort(compareIds);
      let next = null;

      for (const predecessor of predecessors) {
        if (!immediatePostDominator.has(predecessor)) {
          continue;
        }

        if (next == null) {
          next = predecessor;
          continue;
        }

        work += 1;

        if (work > maxWork) {
          limitations.push("cdg-work-budget");

          return failedPostDominators(
            domain,
            canReachExit,
            rpoIndex,
            limitations
          );
        }

        next = intersect(
          predecessor,
          next,
          immediatePostDominator,
          rpoIndex,
          cfg.exit
        );
      }

      if (next != null && immediatePostDominator.get(id) !== next) {
        immediatePostDominator.set(id, next);
        changed = true;
      }
    }

    if (!changed) {
      converged = true;
      break;
    }
  }

  if (!converged) {
    limitations.push("cdg-not-converged");

    return failedPostDominators(domain, canReachExit, rpoIndex, limitations);
  }

  return {
    immediatePostDominator: new Map(
      [...domain].map((id) => [
        id,
        id === cfg.exit ? null : (immediatePostDominator.get(id) ?? null),
      ])
    ),
    domain,
    canReachExit,
    rpoIndex,
    converged,
    iterations,
    limitations,
  };
}

/**
 * 构造控制依赖边。同一条 `(from, to)` 由多条 CFG 边诱导时合并 `labels`。
 *
 */
export function buildControlDependence(
  cfg: FunctionCFG,
  options: ControlDependenceOptions = {}
) {
  if (!cfg || !Array.isArray(cfg.edges)) {
    throw new TypeError("buildControlDependence() expects a CFG");
  }

  const post = computePostDominators(cfg, options);

  // 未收敛时不返回部分 / 可能错误的 CDG。
  if (!post.converged) {
    return {
      edges: [],
      immediatePostDominator: post.immediatePostDominator,
      domain: post.domain,
      canReachExit: post.canReachExit,
      converged: false,
      rpoIndex: post.rpoIndex,
      iterations: post.iterations,
      truncated: false,
      limitations: post.limitations,
      complete: false,
    } satisfies ControlDependenceResult;
  }

  const maxEdges =
    options.maxEdges !== undefined && Number.isInteger(options.maxEdges)
      ? Math.max(0, options.maxEdges)
      : 100_000;
  const edgeLabels = new Map();
  let truncated = false;

  for (const edge of cfg.edges) {
    if (!post.domain.has(edge.from) || !post.domain.has(edge.to)) {
      continue;
    }

    if (postDominates(post, edge.to, edge.from)) {
      continue;
    }

    const stop = post.immediatePostDominator.get(edge.from) ?? null;
    const visited = new Set();
    let current: number | null = edge.to;

    while (current != null && current !== stop && !visited.has(current)) {
      visited.add(current);

      if (current !== edge.from) {
        const key = `${edge.from}:${current}`;
        let labels = edgeLabels.get(key);

        if (!labels) {
          if (edgeLabels.size >= maxEdges) {
            truncated = true;
            break;
          }

          labels = new Set();
          edgeLabels.set(key, labels);
        }

        labels.add(edge.kind);
      }

      current = post.immediatePostDominator.get(current) ?? null;
    }

    if (truncated) {
      break;
    }
  }

  const edges = [...edgeLabels.entries()]
    .map(([key, labels]) => {
      const [from, to] = key.split(":").map(Number);

      return { from, to, labels: [...labels].sort(compareText) };
    })
    .sort(
      (left, right) =>
        compareIds(left.from, right.from) || compareIds(left.to, right.to)
    );
  const limitations = [...post.limitations];

  if (truncated) {
    limitations.push("cdg-edge-budget");
  }

  const complete =
    post.converged &&
    !truncated &&
    !limitations.includes("cdg-no-exit-path") &&
    !limitations.includes("cdg-exit-unreachable");

  return {
    edges,
    immediatePostDominator: post.immediatePostDominator,
    domain: post.domain,
    canReachExit: post.canReachExit,
    converged: post.converged,
    rpoIndex: post.rpoIndex,
    iterations: post.iterations,
    truncated,
    limitations,
    complete,
  } satisfies ControlDependenceResult;
}

/**
 * `candidate` 是否后支配 `node`（含自身与 exit）。
 *
 */
export function postDominates(
  post: Pick<PostDominatorResult, "immediatePostDominator">,
  candidate: number,
  node: number
) {
  let current: number | null = node;
  const seen = new Set();

  while (current != null && !seen.has(current)) {
    if (current === candidate) {
      return true;
    }

    seen.add(current);
    current = post.immediatePostDominator.get(current) ?? null;

    if (current === candidate) {
      return true;
    }
  }

  return false;
}

/**
 * 反向 BFS：哪些节点存在到达 `exit` 的路径。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @returns {Set<number>}
 */
function reverseReachableFromExit(cfg: FunctionCFG) {
  const seen = new Set<number>([cfg.exit]);
  const queue = [cfg.exit];

  for (let index = 0; index < queue.length; index++) {
    const current = queue[index];

    if (current === undefined) {
      continue;
    }

    for (const edge of cfg.predecessors.get(current) ?? []) {
      if (!seen.has(edge.from)) {
        seen.add(edge.from);
        queue.push(edge.from);
      }
    }
  }

  return seen;
}

/**
 * 反向 CFG（根为 exit）的迭代逆后序；只访问 `domain` 内节点。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {Set<number>} domain
 * @returns {number[]}
 */
function reversePostOrder(cfg: FunctionCFG, domain: Set<number>) {
  const visited = new Set<number>();
  const postorder: number[] = [];
  const stack: [number, boolean][] = [[cfg.exit, false]];

  while (stack.length > 0) {
    const entry = stack.pop();

    if (!entry) {
      break;
    }

    const [current, expanded] = entry;

    if (expanded) {
      postorder.push(current);
      continue;
    }

    if (visited.has(current) || !domain.has(current)) {
      continue;
    }

    visited.add(current);
    stack.push([current, true]);

    // 反向图的出边 = 原 CFG 的入边；按 id 升序压栈，保证确定。
    const outgoing = [...(cfg.predecessors.get(current) ?? [])]
      .map((edge) => edge.from)
      .filter((candidate) => domain.has(candidate))
      .sort(compareIds);

    for (const next of outgoing) {
      if (!visited.has(next)) {
        stack.push([next, false]);
      }
    }
  }

  return postorder.reverse();
}

/**
 * @param {number} left
 * @param {number} right
 * @param {Map<number, number | null>} immediate
 * @param {Map<number, number>} rpoIndex
 * @param {number} exit
 * @returns {number}
 */
function intersect(
  left: number,
  right: number,
  immediate: Map<number, number | null>,
  rpoIndex: Map<number, number>,
  exit: number
) {
  let first = left;
  let second = right;

  while (first !== second) {
    while (
      first !== exit &&
      (rpoIndex.get(first) ?? 0) > (rpoIndex.get(second) ?? 0)
    ) {
      first = immediate.get(first) ?? exit;
    }

    while (
      second !== exit &&
      (rpoIndex.get(second) ?? 0) > (rpoIndex.get(first) ?? 0)
    ) {
      second = immediate.get(second) ?? exit;
    }

    if (first === exit && second === exit) {
      return exit;
    }
  }

  return first;
}

/**
 * 失败关闭：不返回部分 / 可能错误的 CDG。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {Set<number>} domain
 * @param {Set<number>} canReachExit
 * @param {Map<number, number>} rpoIndex
 * @param {string[]} limitations
 * @returns {object}
 */
function failedPostDominators(
  domain: Set<number>,
  canReachExit: Set<number>,
  rpoIndex: Map<number, number>,
  limitations: string[]
) {
  return {
    immediatePostDominator: new Map([...domain].map((id) => [id, null])),
    domain,
    canReachExit,
    rpoIndex,
    converged: false,
    iterations: 0,
    limitations,
  };
}

/**
 * @param {number} left
 * @param {number} right
 * @returns {number}
 */
function compareIds(left: number, right: number) {
  return left - right;
}

/**
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
function compareText(left: string, right: string) {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}
