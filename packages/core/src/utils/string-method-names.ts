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

const PURE_STRING_METHOD_NAME_LOOKUP: ReadonlySet<string> = new Set(
  PURE_STRING_METHOD_NAMES
);

/** 判断方法名是否在纯字符串方法白名单内；供内部热路径使用，不暴露可变集合。 */
export function isPureStringMethodName(name: string) {
  return PURE_STRING_METHOD_NAME_LOOKUP.has(name);
}

/** 返回白名单的快照副本；调用方修改副本不会影响内部判定。 */
export function pureStringMethodNameSet() {
  return new Set(PURE_STRING_METHOD_NAMES);
}

/**
 * 兼容导出：旧调用方把它当作只读 Set 使用。
 *
 * 这里暴露的是冻结的只读视图而不是共享的可变 Set，避免调用方通过
 * `add` / `delete` / `clear` 或 `Set.prototype.*.call` 污染内部判定。
 */
export const PURE_STRING_METHOD_NAME_SET: ReadonlySet<string> = Object.freeze({
  get size() {
    return PURE_STRING_METHOD_NAMES.length;
  },
  has(value: string) {
    return PURE_STRING_METHOD_NAME_LOOKUP.has(value);
  },
  add() {
    return PURE_STRING_METHOD_NAME_SET;
  },
  delete() {
    return false;
  },
  clear() {},
  forEach(
    callbackfn: (
      value: string,
      value2: string,
      set: ReadonlySet<string>
    ) => void,
    thisArg?: ReadonlySet<string>
  ) {
    for (const value of PURE_STRING_METHOD_NAMES) {
      callbackfn.call(thisArg, value, value, PURE_STRING_METHOD_NAME_SET);
    }
  },
  entries() {
    return new Set(PURE_STRING_METHOD_NAMES).entries();
  },
  keys() {
    return new Set(PURE_STRING_METHOD_NAMES).keys();
  },
  values() {
    return new Set(PURE_STRING_METHOD_NAMES).values();
  },
  [Symbol.iterator]() {
    return new Set(PURE_STRING_METHOD_NAMES).values();
  },
});
