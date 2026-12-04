/**
 * 效果格的唯一所有者：数组顺序即严重度，`none` 是唯一可删除类别。
 *
 * 本模块只回答“有哪些可观测效果”，不回答“是否可删除”；删除门禁仍是
 * `effect-model.js` 的 `isPureExpression()`。
 */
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
]);

export const SEVERITY = Object.freeze(
  new Map(EFFECT_CATEGORIES.map((category, index) => [category, index]))
);

/** @param {string} category @returns {number} 未知类别返回 -1 */
export function rankOf(category) {
  return SEVERITY.get(category) ?? -1;
}

/** @param {Iterable<string>} categories @returns {string} 空集合返回 none */
export function highest(categories) {
  let best = "none";

  for (const category of categories) {
    if (rankOf(category) > rankOf(best)) {
      best = category;
    }
  }

  return best;
}
