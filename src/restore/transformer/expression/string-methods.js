import { PURE_STRING_METHOD_NAMES } from "../../../utils/string-method-names.js";

/** 纯字符串方法白名单，名称的单一来源在 `src/utils/string-method-names.js`。 */

const MAX_RESULT_LENGTH = 1 << 20;

const STRING_METHODS = new Map();

for (const name of PURE_STRING_METHOD_NAMES) {
  const method = String.prototype[name];

  if (typeof method === "function") {
    STRING_METHODS.set(name, method);
  }
}

/** 名称是否属于可安全调用的纯字符串方法白名单。 */
export function isPureStringMethod(name) {
  return STRING_METHODS.has(name);
}

/**
 * 在原始字符串上调用白名单方法。
 *
 * 参数不由本函数做类型检查：调用方只会传入求值得到的原始值，原生方法
 * 自身的 ToString / ToNumber 转换是确定且无副作用的。异常与超大结果都
 * 视为“不可折叠”。
 *
 * @returns {{ ok: true, value: string | number | boolean } | { ok: false }}
 */
export function callPureStringMethod(name, receiver, args) {
  const method = STRING_METHODS.get(name);

  if (!method || typeof receiver !== "string") {
    return { ok: false };
  }

  try {
    const value = method.apply(receiver, args);

    if (typeof value === "string" && value.length > MAX_RESULT_LENGTH) {
      return { ok: false };
    }

    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}
