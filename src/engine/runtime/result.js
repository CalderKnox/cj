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
    .replace(/(?:\/Users\/|\/home\/|\/root\/)[^\s)'"]*/g, "<path>")
    .replace(/\bnode:[\w/.-]+/g, "<node>")
    .replace(/\bquickjs\w*/gi, "<engine>")
    .replace(/\s+at\s+[^\n]*/g, "");
}

/**
 * 判断 vm 是否因执行超时而中断。
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isVmTimeout(error) {
  return Boolean(error) && /** @type {any} */ (error).code === "ERR_SCRIPT_EXECUTION_TIMEOUT";
}

/**
 * 统一构造失败结果。
 *
 * @param {string} name
 * @param {string} message
 * @param {{ timedOut?: boolean, durationMs?: number, sourceHash?: string }} [options]
 * @returns {object}
 */
export function buildFailure(name, message, options = {}) {
  return {
    ok: false,
    value: undefined,
    truncated: false,
    logs: [],
    droppedLogs: 0,
    error: {
      name: String(name || "SandboxError"),
      message: sanitizeMessage(message),
    },
    timedOut: Boolean(options.timedOut),
    durationMs: options.durationMs ?? 0,
    sourceHash: options.sourceHash ?? null,
  };
}
