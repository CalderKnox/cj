/**
 * 纯字符串方法名白名单（单一来源）。
 *
 * 放在 `src/utils/` 是因为两个方向都要用：
 * - `restore/transformer/expression/string-methods.js` 用它在宿主上查原生方法；
 * - `utils/globals.js` 用它做保守的污染判定：任何位置以这些名字做成员写入，
 *   都可能经原型别名 / 原型链影响字符串方法，无法静态排除时宁可禁用折叠。
 *
 * 只收录接收者为原始字符串、参数为原始值时不读取外部状态、不执行用户代码、
 * 返回值仍可表示为字面量的方法。刻意排除 `split` / `match` / `replace` /
 * `normalize` / `localeCompare` 等返回数组、依赖正则 / 回调 / locale 的方法。
 */
export const PURE_STRING_METHOD_NAMES = Object.freeze([
  "slice",
  "substring",
  "substr",
  "charAt",
  "charCodeAt",
  "codePointAt",
  "at",
  "indexOf",
  "lastIndexOf",
  "includes",
  "startsWith",
  "endsWith",
  "toUpperCase",
  "toLowerCase",
  "trim",
  "trimStart",
  "trimEnd",
  "trimLeft",
  "trimRight",
  "repeat",
  "padStart",
  "padEnd",
  "concat",
  "toString",
  "valueOf",
]);

/** 供成员写入污染判定使用的 O(1) 集合。 */
export const PURE_STRING_METHOD_NAME_SET = new Set(PURE_STRING_METHOD_NAMES);
