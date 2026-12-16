import { PURE_STRING_METHOD_NAMES } from "@cj/core/utils/string-method-names.js";

const MAX_RESULT_LENGTH = 1 << 20;

type StringMethodArgument =
  | string
  | number
  | boolean
  | bigint
  | null
  | undefined;
/** 可交给纯字符串方法的接收者值。 */
type StringMethodReceiver =
  | string
  | number
  | boolean
  | bigint
  | null
  | undefined;
type StringMethodResult = string | number | boolean | undefined;
type StringMethod = (
  this: string,
  ...args: StringMethodArgument[]
) => StringMethodResult;
type PureStringCallResult =
  | { ok: true; value: StringMethodResult }
  | { ok: false };

const STRING_METHODS = new Map<string, StringMethod>();

for (const name of PURE_STRING_METHOD_NAMES) {
  const method: unknown = Reflect.get(String.prototype, name);

  if (typeof method === "function") {
    // SAFETY: the allowlist names native String prototype methods; their
    // receivers and arguments are normalized by the evaluator before this call.
    STRING_METHODS.set(name, method as StringMethod);
  }
}

/** 名称是否属于可安全调用的纯字符串方法白名单。 */
export function isPureStringMethod(name: string) {
  return STRING_METHODS.has(name);
}

/** 原生方法调用前拦截会分配超大结果的实参，避免常量折叠触发 OOM。 */
const exceedsResultLimit: (
  name: string,
  receiver: string,
  args: StringMethodArgument[]
) => boolean = (name, receiver, args) => {
  if (name === "repeat") {
    const countValue = args[0];

    if (typeof countValue === "bigint") {
      return true;
    }

    const count = Number(countValue);

    if (!Number.isFinite(count)) {
      return count === Number.POSITIVE_INFINITY && receiver.length > 0;
    }

    return (
      receiver.length > 0 &&
      count > 0 &&
      count > Math.floor(MAX_RESULT_LENGTH / receiver.length)
    );
  }

  if (name === "padStart" || name === "padEnd") {
    const targetValue = args[0];

    if (typeof targetValue === "bigint") {
      return true;
    }

    const target = Number(targetValue);

    return Math.max(receiver.length, target) > MAX_RESULT_LENGTH;
  }

  return false;
};

/** 在原始字符串上调用白名单方法。 */
export const callPureStringMethod: (
  name: string,
  receiver: StringMethodReceiver,
  args: StringMethodArgument[]
) => PureStringCallResult = (name, receiver, args) => {
  const method = STRING_METHODS.get(name);

  if (!method || typeof receiver !== "string") {
    return { ok: false };
  }

  if (exceedsResultLimit(name, receiver, args)) {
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
};
