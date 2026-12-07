import { sha256 } from "../hash.js";
import {
  buildEnvironmentSource,
  bootstrapGlobals,
} from "../shim/environment.js";
import { normalizeLimits } from "./limits.js";
import { createQuickJSVM } from "./quickjs-wasi.js";
import { buildFailure, sanitizeMessage } from "./result.js";
import { decodeValue } from "./serialize.js";

const CLEANUP_SOURCE = bootstrapGlobals()
  .map((name) => `delete globalThis.${name};`)
  .join("\n");
const BOOTSTRAP_TIMEOUT_MS = 5_000;

/**
 * QuickJS（quickjs-wasi / WebAssembly）运行时。
 *
 * guest 运行在独立的 WASM 堆中，宿主对象、文件、网络、定时器都不可达；
 * 每个 sandbox 创建独立 VM，并受内存、栈、时间上限约束。这是默认运行时，
 * 也是唯一提供「强宿主隔离」声明的运行时。
 */
export const quickjsRuntime = Object.freeze({
  id: "quickjs",
  isolation: "strong",
  capabilities: Object.freeze({
    hostIsolation: "strong",
    memoryLimit: true,
    deterministicTimers: true,
    strongIsolation: true,
  }),

  /**
   * @param {{
   *   config: object,
   *   limits?: object,
   *   shims?: string[],
   *   environmentSource?: string,
   * }} options
   * @returns {Promise<object>}
   */
  async create(options) {
    const limits = normalizeLimits(options.limits);

    const state = {
      deadline: Number.POSITIVE_INFINITY,
      disposed: false,
      interrupted: false,
      settleTruncated: false,
      asyncError: null,
    };

    const vm = await createQuickJSVM({
      memoryLimit: limits.memoryLimitBytes,
      maxStackSize: limits.maxStackSizeBytes,
      interruptHandler: () => {
        const expired = Date.now() >= state.deadline;

        if (expired) {
          state.interrupted = true;
        }

        return expired;
      },
      onUnhandledRejection: (_promise, reason, isHandled) => {
        if (isHandled || state.asyncError) {
          return;
        }

        state.asyncError = describeHandle(reason);
      },
    });

    const source =
      options.environmentSource ??
      buildEnvironmentSource(options.config, limits, options);

    let handles;

    try {
      handles = bootstrapQuickJS({ vm, state, limits, source });
    } catch (error) {
      vm.dispose();
      throw error;
    }

    const session = {
      vm,
      handles,
      limits,
      state,
      capturedHandles: [],
      // 用户代码的默认脚本 URL 与页面一致，避免 bundle.js 之类宿主命名
      // 出现在 Error.stack 中。
      defaultFilename: browserScriptUrl(options.config),
    };

    return {
      runtime: "quickjs",
      isolation: "strong",
      capabilities: {
        hostIsolation: "strong",
        memoryLimit: true,
        codeGeneration: "allowed",
        deterministicTimers: true,
      },
      environmentHash: sha256(source),
      evaluate(code, evalOptions = {}) {
        return evaluateQuickJS(session, code, evalOptions);
      },
      /**
       * 取走一个 guest 全局函数并立即删除该全局。
       *
       * 用于“引导期安装、用户代码执行前必须消失”的宿主钩子（状态快照）：
       * 宿主持有函数句柄，guest 的 globalThis 上不再可见。
       *
       * @param {string} name
       * @returns {object}
       */
      captureGlobal(name) {
        const handle = getFunction(vm, name);
        session.capturedHandles.push(handle);

        const cleanup = vm.evalCode(
          `delete globalThis.${name};`,
          "cj-engine-capture.js"
        );
        cleanup.dispose();

        return handle;
      },
      /**
       * 通过句柄调用一个被捕获的 guest 函数，结果走与 evaluate 相同的序列化
       * 与资源限制路径。
       *
       * @param {object} handle
       * @returns {object}
       */
      invokeCaptured(handle) {
        if (state.disposed) {
          return buildFailure("SandboxError", "sandbox disposed", {
            truncated: true,
          });
        }

        // 直接 callFunction，不注入临时全局：快照会枚举 globalThis，
        // 临时键会让同一程序的指纹在不同重放间漂移。
        return runQuickJSOutcome(session, Date.now(), null, () =>
          vm.callFunction(handle, vm.undefined)
        );
      },
      advance(ms) {
        return advanceQuickJS(session, ms);
      },
      drain(horizonMs, maxCallbacks) {
        return drainTimersQuickJS(session, horizonMs, maxCallbacks);
      },
      now() {
        return nowQuickJS(session);
      },
      takeAsyncError() {
        const error = state.asyncError;
        state.asyncError = null;

        return error;
      },
      async dispose() {
        return disposeQuickJS(session);
      },
    };
  },
});

function bootstrapQuickJS({ vm, state, limits, source }) {
  try {
    state.deadline =
      Date.now() + Math.max(limits.timeoutMs, BOOTSTRAP_TIMEOUT_MS);
    const bootstrap = vm.evalCode(source, "cj-engine-bootstrap.js");
    bootstrap.dispose();
  } catch (error) {
    throw new Error(
      `failed to bootstrap quickjs environment: ${sanitizeMessage(error?.message ?? error)}`,
      { cause: error }
    );
  } finally {
    state.deadline = Number.POSITIVE_INFINITY;
  }

  try {
    const handles = {
      serialize: getFunction(vm, "__cj_serialize"),
      drainLogs: getFunction(vm, "__cj_drain_logs"),
      advance: getFunction(vm, "__cj_advance"),
      drain: getFunction(vm, "__cj_drain"),
      now: getFunction(vm, "__cj_now"),
    };

    const cleanup = vm.evalCode(CLEANUP_SOURCE, "cj-engine-cleanup.js");
    cleanup.dispose();

    return handles;
  } catch (error) {
    throw new Error(
      `failed to capture quickjs environment: ${sanitizeMessage(error?.message ?? error)}`,
      { cause: error }
    );
  }
}

/**
 * 在同步求值后执行微任务队列。
 *
 * 浏览器 / V8 会在脚本结束后清空 Promise 微任务；QuickJS 的 `evalCode`
 * 不会。这里只排空微任务（不推进虚拟时钟），并用 `settleMicrotasks`
 * 上限防止自调度微任务拖死宿主；触顶时把结果标记为 truncated，等价性
 * 验证会因此判为 inconclusive 而不是静默通过。
 */
function settleQuickJS(session) {
  const { vm, limits, state } = session;

  if (state.disposed) {
    return;
  }

  for (let index = 0; index < limits.settleMicrotasks; index++) {
    let executed = 0;

    try {
      executed = vm.executePendingJobs();
    } catch (error) {
      if (!state.asyncError) {
        state.asyncError = errorInfo(error);
      }

      return;
    }

    if (!executed) {
      return;
    }

    if (index === limits.settleMicrotasks - 1) {
      state.settleTruncated = true;
    }
  }
}

function evaluateQuickJS(session, code, evalOptions) {
  const { vm, limits, state } = session;

  if (state.disposed) {
    return buildFailure("SandboxError", "sandbox disposed", {
      truncated: true,
    });
  }

  if (typeof code !== "string") {
    return buildFailure("TypeError", "source must be a string");
  }

  const started = Date.now();
  const sourceHash = sha256(code);

  if (code.length > limits.maxSourceLength) {
    return buildFailure("SandboxError", "source too large", {
      truncated: true,
      durationMs: Date.now() - started,
      sourceHash,
    });
  }

  return runQuickJSOutcome(session, started, sourceHash, () =>
    vm.evalCode(code, evalOptions.filename ?? session.defaultFilename)
  );
}

/**
 * 执行一次 guest 调用（evalCode 或捕获函数），并完成微任务结算、序列化、
 * 日志排空与资源上限记账。
 *
 * @param {object} session
 * @param {number} started
 * @param {string | null} sourceHash
 * @param {() => object} produce
 * @returns {object}
 */
function runQuickJSOutcome(session, started, sourceHash, produce) {
  const { vm, limits, state } = session;

  state.deadline = started + limits.timeoutMs;
  state.interrupted = false;
  state.settleTruncated = false;
  state.asyncError = null;

  let outcome;

  try {
    outcome = produce();
  } catch (error) {
    const info = errorInfo(error);

    if (!state.interrupted) {
      settleQuickJS(session);
    }

    state.deadline = Number.POSITIVE_INFINITY;
    const logResult = drainQuickJS(session);

    return {
      ...buildFailure(info.name, info.message, {
        code: info.code,
        timedOut: state.interrupted,
        durationMs: Date.now() - started,
        sourceHash,
      }),
      truncated: state.settleTruncated,
      asyncError: state.asyncError,
      logs: logResult.entries,
      droppedLogs: logResult.dropped,
    };
  }

  if (!state.interrupted) {
    settleQuickJS(session);
  }

  let payload = null;
  let serializationError = null;

  try {
    const serialized = vm.callFunction(
      session.handles.serialize,
      vm.undefined,
      outcome
    );

    try {
      payload = safeDump(vm, serialized);
    } finally {
      serialized.dispose();
    }
  } catch (error) {
    serializationError = errorInfo(error);
  } finally {
    outcome.dispose();
    state.deadline = Number.POSITIVE_INFINITY;
  }

  const logResult = drainQuickJS(session);

  if (serializationError) {
    return {
      ...buildFailure(serializationError.name, serializationError.message, {
        code: serializationError.code,
        timedOut: state.interrupted || isInterrupt(serializationError.message),
        durationMs: Date.now() - started,
        sourceHash,
      }),
      truncated: state.settleTruncated,
      asyncError: state.asyncError,
      logs: logResult.entries,
      droppedLogs: logResult.dropped,
    };
  }

  return {
    ok: true,
    value: payload ? decodeValue(payload.node) : undefined,
    truncated: Boolean(payload && payload.truncated) || state.settleTruncated,
    asyncError: state.asyncError,
    logs: logResult.entries,
    droppedLogs: logResult.dropped,
    error: null,
    timedOut: state.interrupted,
    durationMs: Date.now() - started,
    sourceHash,
  };
}

function drainQuickJS(session) {
  const { vm, limits, state } = session;

  if (state.disposed) {
    return { entries: [], dropped: 0 };
  }

  const previous = state.deadline;
  state.deadline = Date.now() + Math.min(limits.timeoutMs, 1000);

  try {
    const result = vm.callFunction(session.handles.drainLogs, vm.undefined);

    try {
      return normalizeLogs(safeDump(vm, result));
    } finally {
      result.dispose();
    }
  } catch (error) {
    void error;

    return { entries: [], dropped: 0 };
  } finally {
    state.deadline = previous;
  }
}

function advanceQuickJS(session, ms) {
  const { vm, limits, state } = session;

  if (state.disposed) {
    return 0;
  }

  const previous = state.deadline;
  state.deadline = Date.now() + limits.timeoutMs;
  let argument = null;

  try {
    argument = vm.newNumber(Number(ms) || 0);

    const result = vm.callFunction(
      session.handles.advance,
      vm.undefined,
      argument
    );

    try {
      return Number(safeDump(vm, result)) || 0;
    } finally {
      result.dispose();
    }
  } catch (error) {
    if (!state.asyncError) {
      state.asyncError = errorInfo(error);
    }

    return 0;
  } finally {
    if (argument) {
      argument.dispose();
    }

    state.deadline = previous;
  }
}

/**
 * 有界排空定时器队列。
 *
 * 只推进到窗口内的到期时刻，回调预算由调用方给出；返回值的字段均为
 * 原始值，宿主只接收 `vm.dump` 后的普通对象。
 */
function drainTimersQuickJS(session, horizonMs, maxCallbacks) {
  const { vm, limits, state } = session;

  if (state.disposed) {
    return { fired: 0, truncated: true, pending: 0 };
  }

  const previous = state.deadline;
  state.deadline = Date.now() + limits.timeoutMs;
  let horizonArgument = null;
  let budgetArgument = null;

  try {
    horizonArgument = vm.newNumber(Number(horizonMs) || 0);
    budgetArgument = vm.newNumber(Number(maxCallbacks) || 0);

    const result = vm.callFunction(
      session.handles.drain,
      vm.undefined,
      horizonArgument,
      budgetArgument
    );

    try {
      return normalizeDrainPayload(safeDump(vm, result));
    } finally {
      result.dispose();
    }
  } catch (error) {
    if (!state.asyncError) {
      state.asyncError = errorInfo(error);
    }

    return { fired: 0, truncated: true, pending: 0 };
  } finally {
    if (horizonArgument) {
      horizonArgument.dispose();
    }

    if (budgetArgument) {
      budgetArgument.dispose();
    }

    state.deadline = previous;
  }
}

function normalizeDrainPayload(payload) {
  if (!payload || typeof payload !== "object") {
    return { fired: 0, truncated: true, pending: 0 };
  }

  return {
    fired: Math.max(0, Math.floor(Number(payload.fired) || 0)),
    truncated: Boolean(payload.truncated),
    pending: Math.max(0, Math.floor(Number(payload.pending) || 0)),
  };
}

function nowQuickJS(session) {
  const { vm, limits, state } = session;

  if (state.disposed) {
    return 0;
  }

  const previous = state.deadline;
  state.deadline = Date.now() + Math.min(limits.timeoutMs, 1000);

  try {
    const result = vm.callFunction(session.handles.now, vm.undefined);

    try {
      return Number(safeDump(vm, result)) || 0;
    } finally {
      result.dispose();
    }
  } catch (error) {
    void error;

    return 0;
  } finally {
    state.deadline = previous;
  }
}

async function disposeQuickJS(session) {
  const { vm, handles, capturedHandles, state } = session;

  if (state.disposed) {
    return;
  }

  state.disposed = true;

  for (const handle of [...Object.values(handles), ...capturedHandles]) {
    try {
      handle.dispose();
    } catch (error) {
      void error;
    }
  }

  try {
    vm.dispose();
  } catch (error) {
    void error;
  }
}

function getFunction(vm, name) {
  const handle = vm.global.getProp(name);

  if (!handle.isFunction) {
    handle.dispose();
    throw new Error(`missing bootstrap function ${name}`);
  }

  return handle;
}

function errorInfo(error) {
  let described = null;

  try {
    described = describeHandle(error?.handle);
  } catch (handleError) {
    void handleError;
  }

  const info = described ?? {
    name: typeof error?.name === "string" ? error.name : "Error",
    message: sanitizeMessage(
      typeof error?.message === "string" ? error.message : String(error)
    ),
    code: readErrorCode(error?.handle),
  };

  // JSException 持有 guest 异常值的 handle；读取后即可释放。
  try {
    error?.dispose?.();
  } catch (disposeError) {
    void disposeError;
  }

  return info;
}

/**
 * 描述任意 guest 值（异常 / Promise rejection reason）。
 * Error 使用 name/message/code；原始值与其他对象保留类型与可安全读取的字段。
 */
function describeHandle(handle) {
  if (!handle || handle.disposed) {
    return null;
  }

  if (handle.isError) {
    return {
      name: readStringProp(handle, "name") || "Error",
      message: readStringProp(handle, "message") || "",
      code: readErrorCode(handle),
    };
  }

  return thrownFromHandle(handle);
}

function readStringProp(handle, key) {
  let value = null;

  try {
    value = handle.getProp(key);

    return value.isString ? value.toString() : null;
  } catch (error) {
    void error;

    return null;
  } finally {
    if (value) {
      value.dispose();
    }
  }
}

/** 读取 guest 异常对象上的字符串 / 数字 code；失败时返回 null。 */
function readErrorCode(handle) {
  if (!handle || handle.disposed || !handle.isError) {
    return null;
  }

  let code = null;

  try {
    code = handle.getProp("code");

    if (code.isString || code.isNumber) {
      return code.toString();
    }

    return null;
  } catch (error) {
    void error;

    return null;
  } finally {
    if (code) {
      code.dispose();
    }
  }
}

/**
 * 区分 `throw 42` / `throw "x"` 与 `throw new Error("42")`。
 *
 * `JSException.name/message` 对原始值会退化成 `Error` + `String(value)`；
 * 通过异常 handle 的引擎级 brand 保留真实类型，避免行为指纹误判等价。
 */
function thrownFromHandle(handle) {
  if (!handle || handle.disposed) {
    return null;
  }

  if (handle.isError) {
    return null;
  }

  switch (handle.typeof) {
    case "object": {
      if (handle.isNull) {
        return { name: "Throw:null", message: "null" };
      }
      if (handle.isArray) {
        return { name: "Throw:array", message: `length=${handle.length}` };
      }
      return {
        name: "Throw:object",
        message: describeThrownObject(handle),
      };
    }

    case "undefined": {
      return { name: "Throw:undefined", message: "undefined" };
    }

    case "string": {
      return { name: "Throw:string", message: handle.toString() };
    }

    case "number": {
      return {
        name: "Throw:number",
        message: describeThrownNumber(handle.toNumber()),
      };
    }

    case "boolean": {
      return { name: "Throw:boolean", message: String(handle.toBoolean()) };
    }

    case "bigint": {
      return { name: "Throw:bigint", message: `${handle.toBigInt()}n` };
    }

    case "symbol": {
      return { name: "Throw:symbol", message: handle.toString() };
    }

    default: {
      return { name: `Throw:${handle.typeof}`, message: "" };
    }
  }
}

function describeThrownNumber(value) {
  if (Number.isNaN(value)) {
    return "NaN";
  }

  if (Object.is(value, -0)) {
    return "-0";
  }

  return String(value);
}

/**
 * 读取非 Error 抛出对象的 `name` / `message` 数据属性（不触发 getter）。
 * 只作为类型之外的补充，未知属性不在观测范围内。
 */
function describeThrownObject(handle) {
  const parts = [];
  const name = readDataString(handle, "name");
  const message = readDataString(handle, "message");

  if (name != null) {
    parts.push(`name=${name}`);
  }

  if (message != null) {
    parts.push(`message=${message}`);
  }

  return parts.join(";");
}

function readDataString(handle, key) {
  let descriptor = null;
  let value = null;

  try {
    descriptor = handle.getOwnPropertyDescriptor(key);

    if (!descriptor || !descriptor.value) {
      return null;
    }

    value = descriptor.value;

    return value.isString ? value.toString() : null;
  } catch (error) {
    void error;

    return null;
  } finally {
    if (value) {
      value.dispose();
    }
  }
}

function safeDump(vm, handle) {
  try {
    return vm.dump(handle);
  } catch (error) {
    void error;

    return null;
  }
}

function normalizeLogs(payload) {
  if (!payload || !Array.isArray(payload.entries)) {
    return { entries: [], dropped: 0 };
  }

  const entries = [];

  for (const entry of payload.entries) {
    entries.push({ level: String(entry.level), text: String(entry.text) });
  }

  return { entries, dropped: Number(payload.dropped) || 0 };
}

function isInterrupt(message) {
  return /interrupted|interrupt/i.test(String(message));
}

/** 用户代码的脚本 URL：与配置页面一致，而不是宿主文件名。 */
function browserScriptUrl(config) {
  return config && config.location && typeof config.location.href === "string"
    ? config.location.href
    : "https://example.com/";
}
