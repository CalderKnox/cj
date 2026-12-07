/**
 * 去除运行时错误消息 / 堆栈中的宿主痕迹。
 *
 * 宿主的绝对路径、Node 内部模块名、quickjs 实现细节都不应进入分析结果
 * 或证据文件。
 *
 * @param {unknown} message
 * @returns {string}
 */
export function sanitizeMessage(message) {
  return String(message ?? "")
    .replaceAll(/(?:\/Users\/|\/home\/|\/root\/)[^\s)'"]*/g, "<path>")
    .replaceAll(/\bnode:[\w/.-]+/g, "<node>")
    .replaceAll(/\bquickjs\w*/gi, "<engine>")
    .replaceAll(/\s+at\s+[^\n]*/g, "");
}

/**
 * 归一化任意抛出值。
 *
 * Error 使用 `name + message`；原始值（`throw 42` / `throw "x"`）保留
 * 类型，避免与 `throw new Error("42")` 被误判为同一行为。
 *
 * @param {unknown} error
 * @returns {{ name: string, message: string }}
 */
export function describeThrown(error) {
  if (error === null) {
    return { name: "Throw:null", message: "null", code: null };
  }

  if (typeof error !== "object" && typeof error !== "function") {
    return {
      name: `Throw:${typeof error}`,
      message: formatThrownPrimitive(error),
      code: null,
    };
  }

  if (Array.isArray(error)) {
    return {
      name: "Throw:array",
      message: describeThrownArray(error),
      code: null,
    };
  }

  if (typeof error.name === "string" && typeof error.message === "string") {
    return {
      name: error.name,
      message: error.message,
      code: typeof error.code === "string" ? error.code : null,
    };
  }

  return { name: "Throw:object", message: "", code: null };
}

function describeThrownArray(value) {
  try {
    return JSON.stringify(value);
  } catch (error) {
    void error;

    return `length=${value.length}`;
  }
}

function formatThrownPrimitive(value) {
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

/**
 * 判断 vm 是否因执行超时而中断。
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isVmTimeout(error) {
  return (
    Boolean(error) &&
    /** @type {any} */ (error).code === "ERR_SCRIPT_EXECUTION_TIMEOUT"
  );
}

/**
 * 统一构造失败结果。
 *
 * @param {string} name
 * @param {string} message
 * @param {{ timedOut?: boolean, truncated?: boolean, durationMs?: number, sourceHash?: string }} [options]
 * @returns {object}
 */
export function buildFailure(name, message, options = {}) {
  return {
    ok: false,
    value: undefined,
    // 引擎拒绝执行（而不是 guest 抛出）时没有观测到任何行为：
    // 只有显式标记 truncated 才能让等价性判定 fail closed。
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
}
