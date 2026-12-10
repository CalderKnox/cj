/** Primitive values that guest code can throw directly. */
export type ThrownPrimitive =
  | string
  | number
  | bigint
  | boolean
  | symbol
  | null
  | undefined;

interface ErrorLike {
  readonly name?: string;
  readonly message?: string;
  readonly code?: string;
}

/** Callable guest value with optional error fields. */
type CallableError = ((...args: never[]) => void) & ErrorLike;

/** Any value observed at the runtime throw boundary. */
export type ThrownValue =
  | ThrownPrimitive
  | ErrorLike
  | CallableError
  | readonly ThrownValue[];

/** Normalized thrown value used in runtime evidence. */
export interface ThrownDescription {
  name: string;
  message: string;
  code: string | null;
}

/** Failure options for engine-side refusal before guest execution. */
export interface FailureOptions {
  timedOut?: boolean;
  truncated?: boolean;
  durationMs?: number;
  sourceHash?: string | null;
  code?: string;
}

/** Stable sandbox failure result. */
export interface SandboxFailure {
  ok: false;
  value: undefined;
  truncated: boolean;
  logs: [];
  droppedLogs: 0;
  error: {
    name: string;
    message: string;
    code: string | null;
  };
  timedOut: boolean;
  durationMs: number;
  sourceHash: string | null;
}

/** 去除运行时错误消息 / 堆栈中的宿主痕迹。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- throw values are parsed at this boundary
export function sanitizeMessage(message: unknown) {
  return String(message ?? "")
    .replaceAll(/(?:\/Users\/|\/home\/|\/root\/)[^\s)'"]*/g, "<path>")
    .replaceAll(/\bnode:[\w/.-]+/g, "<node>")
    .replaceAll(/\bquickjs\w*/gi, "<engine>")
    .replaceAll(/\s+at\s+[^\n]*/g, "");
}

type DescribeThrown = (
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- throw values are parsed at this boundary
  error: unknown
) => ThrownDescription;

/** 归一化任意抛出值，并区分原始值、错误对象与数组。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- throw values are parsed at this boundary
export const describeThrown: DescribeThrown = (error) => {
  if (error === null) {
    return { name: "Throw:null", message: "null", code: null };
  }

  if (isThrownPrimitive(error)) {
    return {
      name: `Throw:${typeof error}`,
      message: formatThrownPrimitive(error),
      code: null,
    };
  }

  if (isThrownArray(error)) {
    return {
      name: "Throw:array",
      message: describeThrownArray(error),
      code: null,
    };
  }

  if (
    isErrorLike(error) &&
    typeof error.name === "string" &&
    typeof error.message === "string"
  ) {
    return {
      name: error.name,
      message: error.message,
      code: typeof error.code === "string" ? error.code : null,
    };
  }

  return { name: "Throw:object", message: "", code: null };
};

/** 判断 vm 是否因执行超时而中断。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- throw values are parsed at this boundary
export function isVmTimeout(error: unknown) {
  return isErrorLike(error) && error.code === "ERR_SCRIPT_EXECUTION_TIMEOUT";
}

/** 统一构造失败结果。 */
export function buildFailure(
  name: string,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- throw values are parsed at this boundary
  message: unknown,
  options: FailureOptions = {}
) {
  const failure: SandboxFailure = {
    ok: false,
    value: undefined,
    // 引擎拒绝执行时没有观测到任何行为；只有显式 truncated 才 fail closed。
    truncated: Boolean(options.truncated),
    logs: [],
    droppedLogs: 0,
    error: {
      name: String(name || "SandboxError"),
      message: sanitizeMessage(message),
      code: typeof options.code === "string" ? options.code : null,
    },
    timedOut: Boolean(options.timedOut),
    durationMs: options.durationMs ?? 0,
    sourceHash: options.sourceHash ?? null,
  };

  return failure;
}

function isThrownPrimitive(value: unknown): value is ThrownPrimitive {
  return (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "boolean" ||
    typeof value === "symbol"
  );
}

/** Runtime guard for guest-thrown arrays. */
function isThrownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

/** Runtime guard for object / callable thrown values. */
function isErrorLike(value: unknown): value is ErrorLike | CallableError {
  return (
    value !== null && (typeof value === "object" || typeof value === "function")
  );
}

function describeThrownArray(value: readonly unknown[]) {
  try {
    return JSON.stringify(value);
  } catch {
    return `length=${value.length}`;
  }
}

function formatThrownPrimitive(value: ThrownPrimitive) {
  if (typeof value === "string") {
    return value;
  }

  if (typeof value === "number") {
    if (Number.isNaN(value)) {
      return "NaN";
    }

    if (Object.is(value, -0)) {
      return "-0";
    }

    return String(value);
  }

  if (typeof value === "bigint") {
    return `${value}n`;
  }

  if (typeof value === "symbol") {
    return `Symbol(${value.description ?? ""})`;
  }

  if (value === undefined) {
    return "undefined";
  }

  return String(value);
}
