/**
 * 分析结果的统一完整性状态与来源证明（provenance）。
 *
 * 失败关闭规则：
 * - 任何 limitation、截断、未绑定来源或未证明状态都不能声明 `complete`；
 * - 矛盾证据进入 `contradictory`，既不产生全局 proven 结论，也不报告低风险；
 * - 只记录来源哈希、绑定状态、截断与冲突，不做任何新的分析推断。
 */

/** 单次分析 / 子图 / 证据投影的完整性状态。 */
export type AnalysisState = "complete" | "degraded" | "contradictory";

/** 外部证据（trace / dynamic / seed）与当前源码的绑定状态。 */
export type BindingState = "bound" | "unbound" | "not-applicable";

/** 可在报告 / 审计中公开的来源证明。 */
export interface AnalysisProvenance {
  readonly sourceHash: string | null;
  readonly binding: BindingState;
  readonly truncated: boolean;
  readonly conflicts: readonly string[];
  readonly limitations: readonly string[];
  readonly state: AnalysisState;
}

/** 运行级别按层保留的来源证明。 */
export interface LayerProvenanceMap {
  readonly dynamic?: AnalysisProvenance | null;
  readonly trace?: AnalysisProvenance | null;
  readonly cpg?: AnalysisProvenance | null;
  readonly symbolic?: AnalysisProvenance | null;
  readonly constraints?: AnalysisProvenance | null;
}

/** 运行级 provenance：汇总各层并保留每层原始记录。 */
export interface RunProvenance extends AnalysisProvenance {
  readonly layers: LayerProvenanceMap;
}

/** 构造 provenance 所需的输入事实。 */
export interface ProvenanceInput {
  readonly sourceHash?: string | null;
  readonly binding?: BindingState;
  readonly bound?: boolean | null;
  readonly truncated?: boolean;
  readonly complete?: boolean | null;
  readonly conflicts?: readonly string[];
  readonly limitations?: readonly string[];
  readonly contradictory?: boolean;
}

/** 去重排序的稳定字符串数组。 */
export function sortedUnique(values: readonly string[] | undefined) {
  return [...new Set(values ?? [])].sort();
}

/** 空字符串不是源码指纹：按缺失哈希处理，保持 fail-closed。 */
function nonEmptyHash(value: string | null | undefined) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** 由证据完整性事实推导统一的 complete / degraded / contradictory 状态。 */
export const analysisState: (input: ProvenanceInput) => AnalysisState = (
  input
) => {
  if (
    input.contradictory === true ||
    (input.conflicts !== undefined && input.conflicts.length > 0)
  ) {
    return "contradictory";
  }

  const binding = resolveBinding(input);
  const boundWithoutHash =
    binding === "bound" && nonEmptyHash(input.sourceHash) === null;

  if (
    input.complete === true &&
    input.truncated !== true &&
    binding !== "unbound" &&
    !boundWithoutHash &&
    (input.limitations === undefined || input.limitations.length === 0)
  ) {
    return "complete";
  }

  return "degraded";
};

/** 生成公开的 provenance 记录；state 始终由证据重新推导，不接受调用方覆盖。 */
export const provenanceOf: (input: ProvenanceInput) => AnalysisProvenance = (
  input
) => {
  const sourceHash = nonEmptyHash(input.sourceHash);
  let binding = resolveBinding(input);

  if (binding === "bound" && sourceHash === null) {
    binding = "unbound";
  }

  const conflicts = sortedUnique(input.conflicts);
  const limitations = sortedUnique(input.limitations);

  return {
    sourceHash,
    binding,
    truncated: input.truncated === true,
    conflicts,
    limitations,
    state: analysisState({
      ...input,
      sourceHash,
      binding,
      conflicts,
      limitations,
    }),
  };
};

const resolveBinding: (input: ProvenanceInput) => BindingState = (input) => {
  if (input.binding !== undefined) {
    return input.binding;
  }

  if (input.bound === true) {
    return "bound";
  }

  if (input.bound === false) {
    return "unbound";
  }

  return "not-applicable";
};

/** 合并多条来源证明：未绑定优先、截断与冲突取并集、状态按失败关闭更新。 */
export function mergeProvenance(
  entries: readonly (AnalysisProvenance | null | undefined)[],
  options: { readonly sourceHash?: string | null } = {}
) {
  const layers = entries.filter(
    (entry): entry is AnalysisProvenance => entry != null
  );
  let binding: BindingState = layers.some(
    (entry) => entry.binding === "unbound"
  )
    ? "unbound"
    : layers.some((entry) => entry.binding === "bound")
      ? "bound"
      : "not-applicable";
  const boundHashes = sortedUnique(
    layers.flatMap((entry) => {
      if (entry.binding !== "bound") {
        return [];
      }

      const hash = nonEmptyHash(entry.sourceHash);

      return hash === null ? [] : [hash];
    })
  );
  const invalidBoundLayer = layers.some(
    (entry) =>
      entry.binding === "bound" && nonEmptyHash(entry.sourceHash) === null
  );
  const explicitHash = nonEmptyHash(options.sourceHash);
  const singleBoundHash =
    boundHashes.length === 1 ? (boundHashes[0] ?? null) : null;
  const hashMismatch =
    invalidBoundLayer ||
    boundHashes.length > 1 ||
    (explicitHash !== null &&
      singleBoundHash !== null &&
      explicitHash !== singleBoundHash);
  const sourceHash = explicitHash ?? (hashMismatch ? null : singleBoundHash);

  if (hashMismatch) {
    binding = "unbound";
  }

  const conflicts = sortedUnique(layers.flatMap((entry) => entry.conflicts));
  const limitations = sortedUnique([
    ...layers.flatMap((entry) => entry.limitations),
    ...(hashMismatch ? ["source-hash-mismatch"] : []),
  ]);

  return provenanceOf({
    sourceHash,
    binding,
    truncated: layers.some((entry) => entry.truncated),
    complete:
      !hashMismatch &&
      layers.length > 0 &&
      layers.every(
        (entry) => entry.state === "complete" && entry.binding !== "unbound"
      ),
    conflicts,
    limitations,
    contradictory: layers.some((entry) => entry.state === "contradictory"),
  });
}

/** 汇总各层 provenance 并保留每层原始记录。 */
export const runProvenance: (
  layers: LayerProvenanceMap,
  input?: ProvenanceInput
) => RunProvenance = (layers, input = {}) => {
  const entries = [
    layers.dynamic,
    layers.trace,
    layers.cpg,
    layers.symbolic,
    layers.constraints,
  ].filter((entry): entry is AnalysisProvenance => entry != null);
  const merged = mergeProvenance(entries, { sourceHash: input.sourceHash });
  const conflicts = sortedUnique([
    ...merged.conflicts,
    ...(input.conflicts ?? []),
  ]);
  const limitations = sortedUnique([
    ...merged.limitations,
    ...(input.limitations ?? []),
  ]);
  const explicitBinding =
    input.binding === undefined
      ? input.bound === true
        ? "bound"
        : input.bound === false
          ? "unbound"
          : undefined
      : input.binding;
  const binding =
    merged.binding === "unbound"
      ? "unbound"
      : (explicitBinding ?? merged.binding);
  const base = provenanceOf({
    sourceHash: nonEmptyHash(input.sourceHash) ?? merged.sourceHash,
    binding,
    complete: input.complete === true && merged.state === "complete",
    truncated: merged.truncated || input.truncated === true,
    conflicts,
    limitations,
    contradictory:
      input.contradictory === true || merged.state === "contradictory",
  });

  return { ...base, layers };
};
