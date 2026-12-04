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

function infeasibleForVerdict(verdict) {
  if (verdict === "true") {
    return new Set(["false"]);
  }

  if (verdict === "false") {
    return new Set(["true"]);
  }

  if (verdict === "infeasible") {
    return new Set(["true", "false"]);
  }

  return null;
}

/**
 * @param {Array<object>} functions `buildProgramCFG().functions`
 * @param {Map<number, object>} abstractResults cfgId → `runAbstractInterpretation()` 结果
 * @param {Map<number, object>} symbolicResults cfgId → `executeSymbolically()` 结果
 * @returns {{
 *   functions: Array<{ cfgId: number, kind: string, name: string | null, compared: number, complete: boolean }>,
 *   compared: number,
 *   corroborated: number,
 *   abstractOnly: number,
 *   symbolicOnly: number,
 *   disagreements: object[],
 *   complete: boolean,
 *   limitations: string[],
 * }}
 */
export function crossValidateBranches(
  functions,
  abstractResults,
  symbolicResults
) {
  const entries = [];
  const disagreements = [];
  const limitations = [];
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

    const feasibility = abstract.branchFeasibility ?? new Map();
    const pruned = prunedByNode(symbolic.prunedBranches ?? []);

    const nodeIds = [
      ...new Set([...feasibility.keys(), ...pruned.keys()]),
    ].sort((left, right) => left - right);

    let functionCompared = 0;

    for (const nodeId of nodeIds) {
      const verdict = feasibility.get(nodeId);
      const directions = pruned.get(nodeId) ?? new Set();
      const abstractInfeasible = infeasibleForVerdict(verdict);

      if (abstractInfeasible == null && directions.size === 0) {
        continue;
      }

      compared += 1;
      functionCompared += 1;

      // 同一层同时证明两个方向不可行：内部矛盾，不能算 corroboration。
      if (directions.size === 2) {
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
 * 把符号执行的剪枝记录归并为 `nodeId → 被证明不可行的方向集合`。
 *
 * `taken` 在符号执行报告里表示“被剪枝 / 判定不可行的分支方向”，
 * 而不是实际执行的方向。
 */
function prunedByNode(prunedBranches) {
  const map = new Map();

  for (const entry of prunedBranches) {
    if (!Number.isInteger(entry?.nodeId)) {
      continue;
    }

    if (entry.taken !== "true" && entry.taken !== "false") {
      continue;
    }

    if (!map.has(entry.nodeId)) {
      map.set(entry.nodeId, new Set());
    }

    map.get(entry.nodeId).add(entry.taken);
  }

  return map;
}
