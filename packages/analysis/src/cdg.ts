import { solveImmediateDominators } from "@cj/core/shared/dominators.js";
import {
  reachableFrom,
  reversePostorderOf,
} from "@cj/core/shared/graph-traversal.js";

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
  if (
    !cfg ||
    !Array.isArray(cfg.nodes) ||
    typeof cfg.exit !== "number" ||
    !(cfg.predecessors instanceof Map) ||
    !(cfg.successors instanceof Map) ||
    (cfg.reachable !== undefined && !(cfg.reachable instanceof Set))
  ) {
    throw new TypeError("computePostDominators() expects a CFG");
  }

  const limitations = [];
  const canReachExit = reachableFrom(cfg.exit, (id) =>
    (cfg.predecessors.get(id) ?? []).map((edge) => edge.from)
  );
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

  const rpo = domain.has(cfg.exit)
    ? reversePostorderOf(cfg.exit, (id) =>
        (cfg.predecessors.get(id) ?? [])
          .map((edge) => edge.from)
          .filter((next) => domain.has(next))
          .sort((left, right) => right - left)
      )
    : [];
  const { idom, rpoIndex, converged, iterations, workExceeded } =
    solveImmediateDominators(
      cfg.exit,
      rpo,
      (id) =>
        (cfg.successors.get(id) ?? [])
          .map((edge) => edge.to)
          .filter((candidate) => domain.has(candidate))
          .sort(compareIds),
      options.maxIterations ?? domain.size + 1,
      options.maxWork ?? 2_000_000
    );

  if (!converged) {
    limitations.push(workExceeded ? "cdg-work-budget" : "cdg-not-converged");

    return failedPostDominators(domain, canReachExit, rpoIndex, limitations);
  }

  return {
    immediatePostDominator: new Map(
      [...domain].map((id) => [
        id,
        id === cfg.exit ? null : (idom.get(id) ?? null),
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
  if (
    !cfg ||
    !Array.isArray(cfg.nodes) ||
    !Array.isArray(cfg.edges) ||
    typeof cfg.exit !== "number" ||
    !(cfg.predecessors instanceof Map) ||
    !(cfg.successors instanceof Map) ||
    (cfg.reachable !== undefined && !(cfg.reachable instanceof Set))
  ) {
    throw new TypeError("buildControlDependence() expects a CFG");
  }

  const post = computePostDominators(cfg, options);

  // 未收敛时不返回部分 / 可能错误的 CDG。
  if (!post.converged) {
    const budgetExhausted = post.limitations.some(
      (limitation) =>
        limitation === "cdg-work-budget" || limitation === "cdg-not-converged"
    );

    return {
      edges: [],
      immediatePostDominator: post.immediatePostDominator,
      domain: post.domain,
      canReachExit: post.canReachExit,
      converged: false,
      rpoIndex: post.rpoIndex,
      iterations: post.iterations,
      truncated: budgetExhausted,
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

/** 失败关闭：不返回部分 / 可能错误的 CDG。 */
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

function compareIds(left: number, right: number) {
  return left - right;
}

function compareText(left: string, right: string) {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}
