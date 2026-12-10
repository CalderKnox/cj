/**
 * 混合分析交叉验证（编排层辅助，不是独立分析层）。
 *
 * 抽象解释与符号执行都回答“某个分支是否可行”，但证据来源不同：
 * 前者在抽象值域上求不动点，后者枚举有界路径并求解约束。本模块只比较
 * 两者对同一 `test` 节点的结论，不新增值 / 路径语义：
 *
 * - 两者证明同一方向不可行 → `corroborated`；
 * - 只有一方有结论 → 单侧精化证据；
 * - 两者证明相反方向不可行 → `disagreement`，说明某个模型不健全。
 *
 * 交叉验证是只读的，不改变任何一层的结果；disagreement 只让上层
 * `complete=false`，绝不据此删除或重写代码。
 */

type BranchDirection = "true" | "false";
type BranchVerdict = BranchDirection | "infeasible" | "both";

interface CrossValidateFunction {
  readonly id: number;
  readonly kind: string;
  readonly name?: string | null;
}

interface AbstractResult {
  readonly branchFeasibility?: ReadonlyMap<number, BranchVerdict>;
  readonly complete?: boolean;
}

interface SymbolicPrunedBranch {
  readonly nodeId: number;
  readonly taken: BranchDirection;
  readonly pathId?: string | number | null;
  readonly visit?: number | null;
}

interface SymbolicResult {
  readonly prunedBranches?: readonly SymbolicPrunedBranch[];
  readonly complete?: boolean;
}

/** Per-function agreement projection. */
export interface CrossValidateEntry {
  readonly cfgId: number;
  readonly kind: string;
  readonly name: string | null;
  readonly compared: number;
  readonly complete: boolean;
}

/** A disagreement is evidence of an unsound or incomplete model, never a deletion proof. */
export interface CrossValidateDisagreement {
  readonly code: "symbolic-inconsistent" | "layer-disagreement";
  readonly layer: "hybrid";
  readonly severity: "warning";
  readonly cfgId: number;
  readonly functionName: string | null;
  readonly nodeId: number;
  readonly abstract: BranchVerdict | null | undefined;
  readonly symbolic: BranchVerdict | readonly BranchDirection[] | undefined;
  readonly message: string;
}

/** Stable hybrid cross-validation result. */
export interface CrossValidateResult {
  readonly functions: readonly CrossValidateEntry[];
  readonly compared: number;
  readonly corroborated: number;
  readonly abstractOnly: number;
  readonly symbolicOnly: number;
  readonly disagreements: readonly CrossValidateDisagreement[];
  readonly complete: boolean;
  readonly limitations: readonly string[];
}

function infeasibleForVerdict(verdict: BranchVerdict | undefined) {
  if (verdict === "true") {
    return new Set<BranchDirection>(["false"]);
  }

  if (verdict === "false") {
    return new Set<BranchDirection>(["true"]);
  }

  if (verdict === "infeasible") {
    return new Set<BranchDirection>(["true", "false"]);
  }

  return null;
}

/** Compare branch feasibility across abstract and symbolic execution. */
export function crossValidateBranches(
  functions: readonly CrossValidateFunction[],
  abstractResults: ReadonlyMap<number, AbstractResult>,
  symbolicResults: ReadonlyMap<number, SymbolicResult>
) {
  const entries: CrossValidateEntry[] = [];
  const disagreements: CrossValidateDisagreement[] = [];
  const limitations: string[] = [];
  let compared = 0;
  let corroborated = 0;
  let abstractOnly = 0;
  let symbolicOnly = 0;

  for (const cfg of functions) {
    const abstract = abstractResults.get(cfg.id);
    const symbolic = symbolicResults.get(cfg.id);

    if (!abstract || !symbolic) {
      continue;
    }

    const feasibility =
      abstract.branchFeasibility ?? new Map<number, BranchVerdict>();
    const pruned = prunedByNode(symbolic.prunedBranches ?? []);

    const nodeIds = [
      ...new Set([...feasibility.keys(), ...pruned.keys()]),
    ].sort((left, right) => left - right);

    let functionCompared = 0;

    for (const nodeId of nodeIds) {
      const verdict = feasibility.get(nodeId);
      const groups = [...(pruned.get(nodeId)?.values() ?? [])];
      const directions = new Set<BranchDirection>(
        groups.flatMap((group) => [...group])
      );
      const samePathContradiction = groups.some((group) => group.size === 2);
      const abstractInfeasible = infeasibleForVerdict(verdict);

      if (abstractInfeasible == null && directions.size === 0) {
        continue;
      }

      compared += 1;
      functionCompared += 1;

      // 同一路径同时证明两个方向不可行才是模型矛盾。不同路径各剪掉一个
      // 方向是正常的路径敏感结果，不能归并成 `{true, false}` 后误报。
      if (samePathContradiction) {
        disagreements.push({
          code: "symbolic-inconsistent",
          layer: "hybrid",
          severity: "warning",
          cfgId: cfg.id,
          functionName: cfg.name ?? null,
          nodeId,
          abstract: verdict ?? null,
          symbolic: [...directions].sort(),
          message: "符号执行同时证明 true / false 分支不可行，模型自相矛盾",
        });
        limitations.push("symbolic-inconsistent");
        continue;
      }

      if (abstractInfeasible == null) {
        symbolicOnly += 1;
        continue;
      }

      if (directions.size === 0) {
        abstractOnly += 1;
        continue;
      }

      const shared = [...abstractInfeasible].filter((direction) =>
        directions.has(direction)
      );

      if (shared.length === 0) {
        disagreements.push({
          code: "layer-disagreement",
          layer: "hybrid",
          severity: "warning",
          cfgId: cfg.id,
          functionName: cfg.name ?? null,
          nodeId,
          abstract: verdict,
          symbolic: verdict,
          message: `抽象解释认为只有 ${verdict} 分支可行，符号执行却证明该分支不可行`,
        });
        limitations.push("layer-disagreement");
        continue;
      }

      corroborated += 1;
    }

    if (functionCompared > 0) {
      entries.push({
        cfgId: cfg.id,
        kind: cfg.kind,
        name: cfg.name ?? null,
        compared: functionCompared,
        complete: abstract.complete !== false && symbolic.complete !== false,
      });
    }
  }

  if (entries.some((entry) => entry.complete === false)) {
    limitations.push("cross-validation-incomplete");
  }

  return {
    functions: entries,
    compared,
    corroborated,
    abstractOnly,
    symbolicOnly,
    disagreements,
    complete:
      disagreements.length === 0 &&
      !limitations.includes("cross-validation-incomplete"),
    limitations: [...new Set(limitations)].sort(),
  };
}

/**
 * 归并剪枝记录为 `nodeId → 每条路径的方向集合`。只有同一路径同时剪掉
 * true 与 false 才是模型矛盾；不同路径各剪一个方向是正常的路径敏感结果。
 */
function prunedByNode(prunedBranches: readonly SymbolicPrunedBranch[]) {
  const byNode = new Map<number, Map<string, Set<BranchDirection>>>();

  for (const entry of prunedBranches) {
    if (!Number.isInteger(entry.nodeId)) {
      continue;
    }
    if (entry.taken !== "true" && entry.taken !== "false") {
      continue;
    }
    let groups = byNode.get(entry.nodeId);
    if (!groups) {
      groups = new Map<string, Set<BranchDirection>>();
      byNode.set(entry.nodeId, groups);
    }
    // 旧证据缺少路径或访问次数时，按已有的上下文归并。
    const key = JSON.stringify([entry.pathId ?? null, entry.visit ?? null]);
    const directions = groups.get(key) ?? new Set<BranchDirection>();
    directions.add(entry.taken);
    groups.set(key, directions);
  }

  return byNode;
}
