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

/** 返回效果严重度；未知类别返回 -1。 */
export function rankOf(category: string) {
  return SEVERITY.get(category) ?? -1;
}

/** 返回输入集合中的最高效果；空集合返回 none。 */
export function highest(categories: Iterable<EffectCategory>) {
  let best: EffectCategory = "none";

  for (const category of categories) {
    if (rankOf(category) > rankOf(best)) {
      best = category;
    }
  }

  return best;
}
