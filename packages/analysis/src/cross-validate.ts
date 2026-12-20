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
interface BranchComparison {
  readonly compared: boolean;
  readonly symbolicOnly?: boolean;
  readonly abstractOnly?: boolean;
  readonly corroborated?: boolean;
  readonly finding?: CrossValidateDisagreement;
  readonly limitation?: string;
}

type CompareBranchNode = (
  cfg: CrossValidateFunction,
  nodeId: number,
  verdict: BranchVerdict | undefined,
  groups: readonly ReadonlySet<BranchDirection>[]
) => BranchComparison;

/** 比较单个分支节点在抽象解释与符号执行下的可行性结论。 */
const compareBranchNode: CompareBranchNode = (cfg, nodeId, verdict, groups) => {
  const directions = new Set<BranchDirection>(
    groups.flatMap((group) => [...group])
  );
  const samePathContradiction = groups.some((group) => group.size === 2);
  const abstractInfeasible = infeasibleForVerdict(verdict);

  if (abstractInfeasible == null && directions.size === 0) {
    return { compared: false };
  }

  if (samePathContradiction) {
    return {
      compared: true,
      finding: {
        code: "symbolic-inconsistent",
        layer: "hybrid",
        severity: "warning",
        cfgId: cfg.id,
        functionName: cfg.name ?? null,
        nodeId,
        abstract: verdict ?? null,
        symbolic: [...directions].sort(),
        message: "符号执行同时证明 true / false 分支不可行，模型自相矛盾",
      },
      limitation: "symbolic-inconsistent",
    };
  }

  if (abstractInfeasible == null) {
    return { compared: true, symbolicOnly: true };
  }

  if (directions.size === 0) {
    return { compared: true, abstractOnly: true };
  }

  const oppositeDirections = [...directions].filter(
    (direction) => !abstractInfeasible.has(direction)
  );

  if (oppositeDirections.length > 0) {
    const sortedDirections = [...directions].sort();

    return {
      compared: true,
      finding: {
        code: "layer-disagreement",
        layer: "hybrid",
        severity: "warning",
        cfgId: cfg.id,
        functionName: cfg.name ?? null,
        nodeId,
        abstract: verdict,
        symbolic:
          sortedDirections.length === 1 && sortedDirections[0]
            ? sortedDirections[0]
            : sortedDirections,
        message: `抽象解释认为只有 ${verdict} 分支可行，符号执行却证明该分支不可行`,
      },
      limitation: "layer-disagreement",
    };
  }

  return { compared: true, corroborated: true };
};

/** Compare branch feasibility across abstract and symbolic execution. */
export function crossValidateBranches(
  functions: readonly CrossValidateFunction[],
  abstractResults: ReadonlyMap<number, AbstractResult>,
  symbolicResults: ReadonlyMap<number, SymbolicResult>
) {
  const entries: CrossValidateEntry[] = [];
  const disagreements: CrossValidateDisagreement[] = [];
  const limitations: string[] = [];
  const counts: CrossValidateCounts = {
    compared: 0,
    corroborated: 0,
    abstractOnly: 0,
    symbolicOnly: 0,
  };
  let malformed = false;
  const cfgs = Array.isArray(functions) ? functions : [];
  const abstractMap = abstractResults instanceof Map ? abstractResults : null;
  const symbolicMap = symbolicResults instanceof Map ? symbolicResults : null;

  if (!Array.isArray(functions) || !abstractMap || !symbolicMap) {
    malformed = true;
  }

  for (const cfg of cfgs) {
    if (!isValidCrossValidateFunction(cfg)) {
      malformed = true;
      continue;
    }

    if (
      !abstractMap ||
      !symbolicMap ||
      !abstractMap.has(cfg.id) ||
      !symbolicMap.has(cfg.id)
    ) {
      continue;
    }

    const abstract = parseAbstractResult(abstractMap.get(cfg.id));
    const symbolic = parseSymbolicResult(symbolicMap.get(cfg.id));

    if (abstract.malformed || symbolic.malformed) {
      malformed = true;
    }

    const entry = compareCrossValidateFunction(
      cfg,
      abstract,
      symbolic,
      counts,
      disagreements,
      limitations
    );

    if (entry) {
      entries.push(entry);
    }
  }

  if (malformed) {
    limitations.push("cross-validation-malformed");
  }

  if (entries.some((entry) => entry.complete === false)) {
    limitations.push("cross-validation-incomplete");
  }

  return {
    functions: entries,
    compared: counts.compared,
    corroborated: counts.corroborated,
    abstractOnly: counts.abstractOnly,
    symbolicOnly: counts.symbolicOnly,
    disagreements,
    complete:
      disagreements.length === 0 &&
      !malformed &&
      !limitations.includes("cross-validation-incomplete"),
    limitations: [...new Set(limitations)].sort(),
  };
}

interface CrossValidateCounts {
  compared: number;
  corroborated: number;
  abstractOnly: number;
  symbolicOnly: number;
}

function isValidCrossValidateFunction(cfg: CrossValidateFunction) {
  return Boolean(
    cfg &&
    typeof cfg === "object" &&
    !Array.isArray(cfg) &&
    Number.isInteger(cfg.id) &&
    cfg.id >= 0 &&
    typeof cfg.kind === "string" &&
    cfg.kind.length > 0 &&
    (cfg.name === undefined ||
      cfg.name === null ||
      typeof cfg.name === "string")
  );
}

function compareCrossValidateFunction(
  cfg: CrossValidateFunction,
  abstract: ReturnType<typeof parseAbstractResult>,
  symbolic: ReturnType<typeof parseSymbolicResult>,
  counts: CrossValidateCounts,
  disagreements: CrossValidateDisagreement[],
  limitations: string[]
) {
  const feasibility = abstract.feasibility;
  const pruned = symbolic.pruned;
  const nodeIds = [...new Set([...feasibility.keys(), ...pruned.keys()])].sort(
    (left, right) => left - right
  );

  let functionCompared = 0;

  for (const nodeId of nodeIds) {
    const comparison = compareBranchNode(cfg, nodeId, feasibility.get(nodeId), [
      ...(pruned.get(nodeId)?.values() ?? []),
    ]);

    if (comparison.compared) {
      counts.compared += 1;
      functionCompared += 1;
    }

    if (comparison.finding) disagreements.push(comparison.finding);
    if (comparison.limitation) limitations.push(comparison.limitation);

    if (comparison.symbolicOnly) counts.symbolicOnly += 1;
    else if (comparison.abstractOnly) counts.abstractOnly += 1;
    else if (comparison.corroborated) counts.corroborated += 1;
  }

  return functionCompared > 0
    ? {
        cfgId: cfg.id,
        kind: cfg.kind,
        name: cfg.name ?? null,
        compared: functionCompared,
        complete: abstract.complete && symbolic.complete,
      }
    : null;
}

/** 判断值是否为已知分支可行性裁决。 */
export function isBranchVerdict(value: unknown): value is BranchVerdict {
  return (
    value === "true" ||
    value === "false" ||
    value === "infeasible" ||
    value === "both"
  );
}

/** 校验抽象结果的 branchFeasibility 映射形状与取值，供动态层共用。 */
export function isValidAbstractBranchEntry(
  entry: AbstractResult | null | undefined
) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return false;
  }

  const feasibility: unknown = Reflect.get(entry, "branchFeasibility");

  if (!(feasibility instanceof Map)) {
    return false;
  }

  // SAFETY: instanceof Map() narrows the runtime value; entries are checked below.
  for (const [nodeId, verdict] of feasibility as Map<unknown, unknown>) {
    if (!Number.isInteger(nodeId) || !isBranchVerdict(verdict)) {
      return false;
    }
  }

  return true;
}

/** 读取抽象结果里合法的分支可行性结论；畸形或缺失一律返回 undefined。 */
export function abstractBranchVerdict(
  entry: AbstractResult | null | undefined,
  nodeId: number
) {
  const feasibility =
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Reflect.get(entry, "branchFeasibility")
      : null;
  const verdict: unknown =
    feasibility instanceof Map ? feasibility.get(nodeId) : null;

  return isBranchVerdict(verdict) ? verdict : undefined;
}

function parseAbstractResult(value: AbstractResult | undefined) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {
      feasibility: new Map<number, BranchVerdict>(),
      complete: false,
      malformed: true,
    };
  }

  let malformed = typeof value.complete !== "boolean";
  const feasibility = new Map<number, BranchVerdict>();

  if (value.branchFeasibility === undefined) {
    return {
      feasibility,
      complete: value.complete === true && !malformed,
      malformed,
    };
  }

  if (value.branchFeasibility instanceof Map) {
    for (const [nodeId, verdict] of value.branchFeasibility) {
      if (!Number.isInteger(nodeId) || !isBranchVerdict(verdict)) {
        malformed = true;
        continue;
      }

      feasibility.set(nodeId, verdict);
    }
  } else {
    malformed = true;
  }

  return {
    feasibility,
    complete: value.complete === true && !malformed,
    malformed,
  };
}

function parseSymbolicResult(value: SymbolicResult | undefined) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {
      pruned: new Map<number, Map<string, Set<BranchDirection>>>(),
      complete: false,
      malformed: true,
    };
  }

  let malformed = typeof value.complete !== "boolean";
  const raw = value.prunedBranches;

  if (raw !== undefined && !Array.isArray(raw)) {
    malformed = true;
  }

  const parsed = prunedByNode(Array.isArray(raw) ? raw : []);

  if (parsed.malformed) {
    malformed = true;
  }

  return {
    pruned: parsed.byNode,
    complete: value.complete === true && !malformed,
    malformed,
  };
}

/**
 * 归并剪枝记录为 `nodeId → 每条路径的方向集合`。只有同一路径同时剪掉
 * true 与 false 才是模型矛盾；不同路径各剪一个方向是正常的路径敏感结果。
 */
function prunedByNode(prunedBranches: readonly SymbolicPrunedBranch[]) {
  const byNode = new Map<number, Map<string, Set<BranchDirection>>>();
  let malformed = false;

  for (const entry of prunedBranches) {
    if (!entry || typeof entry !== "object") {
      malformed = true;
      continue;
    }

    if (!Number.isInteger(entry.nodeId)) {
      malformed = true;
      continue;
    }
    if (entry.taken !== "true" && entry.taken !== "false") {
      malformed = true;
      continue;
    }

    const pathId = entry.pathId;
    const visit = entry.visit;
    const validPathId =
      pathId === undefined ||
      pathId === null ||
      typeof pathId === "string" ||
      (typeof pathId === "number" && Number.isFinite(pathId));

    if (
      !validPathId ||
      (visit !== undefined &&
        visit !== null &&
        !(typeof visit === "number" && Number.isInteger(visit)))
    ) {
      malformed = true;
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

  return { byNode, malformed };
}
