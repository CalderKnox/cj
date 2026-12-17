/** 效果格的唯一所有者：数组顺序即严重度，`none` 是唯一可删除类别。 */
export const EFFECT_CATEGORIES = Object.freeze([
  "none",
  "read",
  "bind",
  "module",
  "call",
  "env",
  "write",
  "async",
  "control",
  "meta",
] as const);

/** Ordered observable-effect domain; index is severity. */
export type EffectCategory = (typeof EFFECT_CATEGORIES)[number];

export const SEVERITY = Object.freeze(
  new Map<string, number>(
    EFFECT_CATEGORIES.map((category, index) => [category, index])
  )
);

/** 返回效果严重度；未知类别返回 -1（仅供兼容查询，不参与排序）。 */
export function rankOf(category: string) {
  return SEVERITY.get(category) ?? -1;
}

function isEffectCategory(value: unknown): value is EffectCategory {
  return typeof value === "string" && SEVERITY.has(value);
}

/** 返回输入集合中的最高效果；空集合返回 none，未知或畸形类别拒绝。 */
export function highest(categories: Iterable<EffectCategory>) {
  if (categories == null || typeof categories === "string") {
    throw new TypeError("highest() expects an iterable of effect categories");
  }

  let best: EffectCategory = "none";
  let bestRank = 0;

  for (const category of categories) {
    if (!isEffectCategory(category)) {
      throw new RangeError(`unknown effect category: ${String(category)}`);
    }

    const rank = SEVERITY.get(category);

    if (rank === undefined) {
      throw new RangeError(`unknown effect category: ${category}`);
    }

    if (rank > bestRank) {
      best = category;
      bestRank = rank;
    }
  }

  return best;
}
