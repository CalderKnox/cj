import { JSValueHandle } from "quickjs-wasi";
import type { QuickJS } from "quickjs-wasi";

import { sha256 } from "../hash.js";
import {
  buildEnvironmentSource,
  browserScriptUrl,
  CLEANUP_SOURCE,
} from "../shim/environment.js";
import type {
  EngineEvalOptions,
  EngineHandle,
  RuntimeDescriptor,
} from "./contracts.js";
import { safeDump } from "./dump.js";
import {
  normalizeLimits,
  createDisarmedBudget,
  createInterruptBudget,
} from "./limits.js";
import type { InterruptBudget, RuntimeLimits } from "./limits.js";
import {
  normalizeDrainPayload,
  normalizeLogs,
  normalizeResultPayload,
} from "./normalize.js";
import { createQuickJSVM } from "./quickjs-wasi.js";
import {
  boundThrownDescription,
  buildFailure,
  sanitizeMessage,
} from "./result.js";
import type { ThrownDescription } from "./result.js";

const BOOTSTRAP_TIMEOUT_MS = 5_000;

interface QuickJSRuntimeState {
  budget: InterruptBudget;
  disposed: boolean;
  interrupted: boolean;
  settleTruncated: boolean;
  asyncError: ThrownDescription | null;
}

interface QuickJSCapturedHandles {
  readonly serialize: JSValueHandle;
  readonly drainLogs: JSValueHandle;
  readonly advance: JSValueHandle;
  readonly drain: JSValueHandle;
  readonly now: JSValueHandle;
}

interface QuickJSSession {
  readonly vm: QuickJS;
  readonly handles: QuickJSCapturedHandles;
  readonly limits: RuntimeLimits;
  readonly state: QuickJSRuntimeState;
  readonly capturedHandles: JSValueHandle[];
  readonly defaultFilename: string;
}

interface QuickJSBootstrapper {
  readonly vm: QuickJS;
  readonly state: QuickJSRuntimeState;
  readonly limits: RuntimeLimits;
  readonly source: string;
}

interface QuickJSErrorLike {
  readonly handle?: JSValueHandle;
  readonly name?: unknown;
  readonly message?: unknown;
  readonly dispose?: () => void;
}

/**
 * QuickJS（quickjs-wasi / WebAssembly）运行时。
 *
 * guest 运行在独立的 WASM 堆中，宿主对象、文件、网络、定时器都不可达；
 * 每个 sandbox 创建独立 VM，并受内存、栈、时间上限约束。这是默认运行时，
 * 也是唯一提供「强宿主隔离」声明的运行时。
 */
const createQuickJSRuntime: RuntimeDescriptor["create"] = async (options) => {
  const limits = normalizeLimits(options.limits);

  const state: QuickJSRuntimeState = {
    budget: createDisarmedBudget(),
    disposed: false,
    interrupted: false,
    settleTruncated: false,
    asyncError: null,
  };

  const vm = await createQuickJSVM({
    memoryLimit: limits.memoryLimitBytes,
    maxStackSize: limits.maxStackSizeBytes,
    interruptHandler: () => {
      const { budget } = state;

      if (budget.maxTicks === Number.POSITIVE_INFINITY) {
        return false;
      }

      budget.ticks += 1;

      const expired = budget.ticks > budget.maxTicks;

      if (expired) {
        state.interrupted = true;
      }

      return expired;
    },
    onUnhandledRejection: (_promise, reason, isHandled) => {
      if (isHandled || state.asyncError) {
        return;
      }

      const described = describeHandle(reason);

      if (described) {
        const bounded = boundThrownDescription(
          described,
          limits.maxStringLength
        );

        if (bounded.truncated) {
          state.settleTruncated = true;
        }

        state.asyncError = bounded.description;
      }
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

  const session: QuickJSSession = {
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
      strongIsolation: true,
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
      if (state.disposed) {
        throw new Error("sandbox disposed");
      }

      if (typeof name !== "string" || name.length === 0) {
        throw new TypeError("global name must be a non-empty string");
      }

      const previous = state.budget;
      state.budget = createInterruptBudget(limits.timeoutMs);
      let handle: JSValueHandle | null = null;

      try {
        handle = getFunction(vm, name);

        const cleanup = vm.evalCode(
          `"use strict"; delete this[${JSON.stringify(name)}];`,
          "cj-engine-capture.js"
        );

        let removed = false;

        try {
          removed = safeDump(cleanup, limits) === true;
        } finally {
          cleanup.dispose();
        }

        if (!removed) {
          throw new Error(`failed to remove bootstrap function ${name}`);
        }
      } catch (error) {
        if (handle) {
          disposeHandle(handle);
        }

        throw error;
      } finally {
        state.budget = previous;
      }

      if (!handle) {
        throw new Error(`missing bootstrap function ${name}`);
      }

      session.capturedHandles.push(handle);

      // SAFETY: JSValueHandle is the QuickJS-specific engine handle; the
      // facade returns it unchanged to this same runtime.
      return handle as EngineHandle;
    },
    /**
     * 通过句柄调用一个被捕获的 guest 函数，结果走与 evaluate 相同的序列化
     * 与资源限制路径。
     *
     * @param {object} handle
     * @returns {object}
     */
    invokeCaptured(handle: EngineHandle) {
      if (state.disposed) {
        return buildFailure("SandboxError", "sandbox disposed", {
          truncated: true,
        });
      }

      // 直接 callFunction，不注入临时全局：快照会枚举 globalThis，
      // 临时键会让同一程序的指纹在不同重放间漂移。
      return runQuickJSOutcome(session, Date.now(), null, () =>
        vm.callFunction(quickjsHandleOf(vm, handle), vm.undefined)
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
};

export const quickjsRuntime: RuntimeDescriptor = Object.freeze({
  id: "quickjs",
  isolation: "strong",
  capabilities: Object.freeze({
    hostIsolation: "strong",
    memoryLimit: true,
    deterministicTimers: true,
    strongIsolation: true,
  }),

  create: createQuickJSRuntime,
});

function bootstrapQuickJS({ vm, state, limits, source }: QuickJSBootstrapper) {
  const previous = state.budget;
  state.budget = createInterruptBudget(
    Math.max(limits.timeoutMs, BOOTSTRAP_TIMEOUT_MS)
  );

  try {
    const bootstrap = vm.evalCode(source, "cj-engine-bootstrap.js");
    bootstrap.dispose();
  } catch (error) {
    throw new Error(
      `failed to bootstrap quickjs environment: ${sanitizeMessage(isQuickJSError(error) ? (error.message ?? error) : error)}`,
      { cause: error }
    );
  } finally {
    state.budget = previous;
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
      `failed to capture quickjs environment: ${sanitizeMessage(isQuickJSError(error) ? (error.message ?? error) : error)}`,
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
function settleQuickJS(session: QuickJSSession) {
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
        const info = errorInfo(error);
        const bounded = boundThrownDescription(info, limits.maxStringLength);

        if (bounded.truncated) {
          state.settleTruncated = true;
        }

        state.asyncError = bounded.description;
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

function evaluateQuickJS(
  session: QuickJSSession,
  code: string,
  evalOptions: EngineEvalOptions
) {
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
      maxStringLength: limits.maxStringLength,
    });
  }

  return runQuickJSOutcome(session, started, sourceHash, () =>
    vm.evalCode(code, evalOptions.filename ?? session.defaultFilename)
  );
}

/**
 * 执行一次 guest 调用（evalCode 或捕获函数），并完成微任务结算、序列化、
 * 日志排空与资源上限记账。
 */
function runQuickJSOutcome(
  session: QuickJSSession,
  started: number,
  sourceHash: string | null,
  produce: () => JSValueHandle
) {
  const { vm, limits, state } = session;

  state.budget = createInterruptBudget(limits.timeoutMs);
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

    state.budget = createDisarmedBudget();
    const logResult = drainQuickJS(session);
    const failure = buildFailure(info.name, info.message, {
      code: info.code ?? undefined,
      timedOut: state.interrupted,
      durationMs: Date.now() - started,
      sourceHash,
      maxStringLength: limits.maxStringLength,
    });

    return {
      ...failure,
      truncated: failure.truncated || state.settleTruncated,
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
      payload = safeDump(serialized, limits);
    } finally {
      serialized.dispose();
    }
  } catch (error) {
    serializationError = errorInfo(error);
  } finally {
    outcome.dispose();
    state.budget = createDisarmedBudget();
  }

  const logResult = drainQuickJS(session);

  if (serializationError) {
    const failure = buildFailure(
      serializationError.name,
      serializationError.message,
      {
        code: serializationError.code ?? undefined,
        timedOut: state.interrupted,
        durationMs: Date.now() - started,
        sourceHash,
        maxStringLength: limits.maxStringLength,
      }
    );

    return {
      ...failure,
      truncated: failure.truncated || state.settleTruncated,
      asyncError: state.asyncError,
      logs: logResult.entries,
      droppedLogs: logResult.dropped,
    };
  }

  const { value: decoded, truncated } = normalizeResultPayload(payload, limits);

  return {
    ok: true,
    value: decoded,
    truncated: truncated || state.settleTruncated,
    asyncError: state.asyncError,
    logs: logResult.entries,
    droppedLogs: logResult.dropped,
    error: null,
    timedOut: state.interrupted,
    durationMs: Date.now() - started,
    sourceHash,
  };
}

function drainQuickJS(session: QuickJSSession) {
  const { vm, limits, state } = session;

  if (state.disposed) {
    return { entries: [], dropped: 0 };
  }

  const previous = state.budget;
  state.budget = createInterruptBudget(Math.min(limits.timeoutMs, 1000));

  try {
    const result = vm.callFunction(session.handles.drainLogs, vm.undefined);

    try {
      return normalizeLogs(safeDump(result, limits), limits);
    } finally {
      result.dispose();
    }
  } catch (error) {
    void error;

    return { entries: [], dropped: 1 };
  } finally {
    state.budget = previous;
  }
}

function advanceQuickJS(session: QuickJSSession, ms: number) {
  const { vm, limits, state } = session;

  if (state.disposed) {
    return 0;
  }

  const previous = state.budget;
  state.budget = createInterruptBudget(limits.timeoutMs);
  let argument = null;

  try {
    argument = vm.newNumber(Number(ms) || 0);

    const result = vm.callFunction(
      session.handles.advance,
      vm.undefined,
      argument
    );

    try {
      return Number(safeDump(result, limits)) || 0;
    } finally {
      result.dispose();
    }
  } catch (error) {
    if (!state.asyncError) {
      const info = errorInfo(error);
      const bounded = boundThrownDescription(info, limits.maxStringLength);

      if (bounded.truncated) {
        state.settleTruncated = true;
      }

      state.asyncError = bounded.description;
    }

    return 0;
  } finally {
    if (argument) {
      argument.dispose();
    }

    state.budget = previous;
  }
}

/**
 * 有界排空定时器队列。
 *
 * 只推进到窗口内的到期时刻，回调预算由调用方给出；返回值的字段均为
 * 原始值，宿主只接收 `vm.dump` 后的普通对象。
 */
function drainTimersQuickJS(
  session: QuickJSSession,
  horizonMs: number,
  maxCallbacks: number
) {
  const { vm, limits, state } = session;

  if (state.disposed) {
    return { fired: 0, truncated: true, pending: 0 };
  }

  const previous = state.budget;
  state.budget = createInterruptBudget(limits.timeoutMs);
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
      return normalizeDrainPayload(safeDump(result, limits));
    } finally {
      result.dispose();
    }
  } catch (error) {
    if (!state.asyncError) {
      const info = errorInfo(error);
      const bounded = boundThrownDescription(info, limits.maxStringLength);

      if (bounded.truncated) {
        state.settleTruncated = true;
      }

      state.asyncError = bounded.description;
    }

    return { fired: 0, truncated: true, pending: 0 };
  } finally {
    if (horizonArgument) {
      horizonArgument.dispose();
    }

    if (budgetArgument) {
      budgetArgument.dispose();
    }

    state.budget = previous;
  }
}

function nowQuickJS(session: QuickJSSession) {
  const { vm, limits, state } = session;

  if (state.disposed) {
    return 0;
  }

  const previous = state.budget;
  state.budget = createInterruptBudget(Math.min(limits.timeoutMs, 1000));

  try {
    const result = vm.callFunction(session.handles.now, vm.undefined);

    try {
      return Number(safeDump(result, limits)) || 0;
    } finally {
      result.dispose();
    }
  } catch (error) {
    void error;

    return 0;
  } finally {
    state.budget = previous;
  }
}

async function disposeQuickJS(session: QuickJSSession) {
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

function quickjsHandleOf(vm: QuickJS, handle: EngineHandle) {
  if (typeof handle !== "object" || handle === null) {
    throw new TypeError("captured guest handle is not callable");
  }

  // SAFETY: EngineHandle is opaque; runtime-created handles are JSValueHandles
  // owned by this same VM, validated by the identity and disposal checks below.
  const candidate = handle as JSValueHandle;

  if (candidate.vm !== vm || candidate.disposed) {
    throw new TypeError("captured guest handle is invalid");
  }

  return candidate;
}

function getFunction(vm: QuickJS, name: string) {
  const descriptor = vm.global.getOwnPropertyDescriptor(name);

  if (!descriptor) {
    throw new Error(`missing bootstrap function ${name}`);
  }

  const handle = descriptor.value;
  disposeHandle(descriptor.get);
  disposeHandle(descriptor.set);

  if (!handle || !handle.isFunction) {
    disposeHandle(handle);

    throw new Error(`missing bootstrap function ${name}`);
  }

  return handle;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSException is parsed at this boundary
function errorInfo(error: unknown) {
  const errorLike = isQuickJSError(error) ? error : null;
  let described = null;

  try {
    described = describeHandle(errorLike?.handle);
  } catch (handleError) {
    void handleError;
  }

  const info = described ?? {
    name: typeof errorLike?.name === "string" ? errorLike.name : "Error",
    message: sanitizeMessage(
      typeof errorLike?.message === "string" ? errorLike.message : String(error)
    ),
    code: readErrorCode(errorLike?.handle),
  };

  // JSException 持有 guest 异常值的 handle；读取后即可释放。
  try {
    errorLike?.dispose?.();
  } catch (disposeError) {
    void disposeError;
  }

  return info;
}

const MAX_PROTOTYPE_WALK = 32;

type DataPropertyRead =
  | { readonly found: false }
  | { readonly found: true; readonly kind: "string"; readonly text: string }
  | { readonly found: true; readonly kind: "number"; readonly value: number }
  | { readonly found: true; readonly kind: "other" };

/**
 * Read a data property from a guest handle without invoking getters or Proxy
 * traps. Accessor properties (own or inherited) are treated as missing;
 * descriptor handles are always released.
 */
const readDataProperty: (
  handle: JSValueHandle,
  key: string,
  includePrototype: boolean
) => DataPropertyRead = (handle, key, includePrototype) => {
  if (handle.disposed) {
    return { found: false };
  }

  let current: JSValueHandle | null = handle;
  let ownedCurrent = false;

  try {
    for (
      let depth = 0;
      current !== null && depth < MAX_PROTOTYPE_WALK;
      depth++
    ) {
      const active = current;

      if (active.disposed || isProxyHandle(active)) {
        return { found: false };
      }

      const descriptor = readOwnDescriptor(active, key);

      if (descriptor) {
        return readDescriptorValue(descriptor);
      }

      if (!includePrototype) {
        return { found: false };
      }

      const prototype = readPrototypeHandle(active);

      if (!prototype) {
        return { found: false };
      }

      if (ownedCurrent) {
        disposeHandle(active);
      }

      current = null;
      ownedCurrent = false;

      if (prototype.disposed || isNullHandle(prototype)) {
        disposeHandle(prototype);

        return { found: false };
      }

      current = prototype;
      ownedCurrent = true;
    }

    return { found: false };
  } finally {
    if (ownedCurrent && current !== null) {
      disposeHandle(current);
    }
  }
};

type OwnDescriptor = NonNullable<
  ReturnType<JSValueHandle["getOwnPropertyDescriptor"]>
>;

function readOwnDescriptor(handle: JSValueHandle, key: string) {
  try {
    return handle.getOwnPropertyDescriptor(key);
  } catch (error) {
    void error;

    return null;
  }
}

function readPrototypeHandle(handle: JSValueHandle) {
  try {
    return handle.getPrototypeOf();
  } catch (error) {
    void error;

    return null;
  }
}

const readDescriptorValue: (descriptor: OwnDescriptor) => DataPropertyRead = (
  descriptor
) => {
  try {
    if (!descriptor.value) {
      return { found: false };
    }

    return readGuestPrimitive(descriptor.value);
  } finally {
    disposeHandle(descriptor.value);
    disposeHandle(descriptor.get);
    disposeHandle(descriptor.set);
  }
};

const readGuestPrimitive: (value: JSValueHandle) => DataPropertyRead = (
  value
) => {
  if (value.isString) {
    try {
      return { found: true, kind: "string", text: value.toString() };
    } catch (error) {
      void error;

      return { found: false };
    }
  }

  if (value.isNumber) {
    try {
      return { found: true, kind: "number", value: value.toNumber() };
    } catch (error) {
      void error;

      return { found: false };
    }
  }

  return { found: true, kind: "other" };
};

function disposeHandle(handle: JSValueHandle | undefined) {
  if (!handle || handle.disposed) {
    return;
  }

  try {
    handle.dispose();
  } catch (error) {
    void error;
  }
}

function isNullHandle(handle: JSValueHandle) {
  try {
    return handle.isNull;
  } catch (error) {
    void error;

    return true;
  }
}

function readPropertyString(
  handle: JSValueHandle,
  key: string,
  includePrototype: boolean
) {
  const property = readDataProperty(handle, key, includePrototype);

  return property.found && property.kind === "string" ? property.text : null;
}

function readPropertyCode(handle: JSValueHandle) {
  const property = readDataProperty(handle, "code", true);

  if (!property.found) {
    return null;
  }

  if (property.kind === "string") {
    return property.text;
  }

  if (property.kind === "number") {
    return String(property.value);
  }

  return null;
}

/**
 * 描述任意 guest 值（异常 / Promise rejection reason）。
 * Error 使用 name/message/code；原始值与其他对象保留类型与可安全读取的字段。
 */
function describeHandle(handle: JSValueHandle | null | undefined) {
  if (!handle || handle.disposed) {
    return null;
  }

  if (isProxyHandle(handle)) {
    return { name: "Throw:object", message: "", code: null };
  }

  if (handle.isError) {
    return {
      name: readPropertyString(handle, "name", true) || "Error",
      message: readPropertyString(handle, "message", true) || "",
      code: readErrorCode(handle),
    };
  }

  return thrownFromHandle(handle);
}

function isProxyHandle(handle: JSValueHandle) {
  try {
    return handle.isProxy;
  } catch (error) {
    void error;

    return true;
  }
}

/** 读取 guest 异常对象上的字符串 / 数字 code；失败时返回 null。 */
function readErrorCode(handle: JSValueHandle | null | undefined) {
  if (!handle || handle.disposed || isProxyHandle(handle) || !handle.isError) {
    return null;
  }

  return readPropertyCode(handle);
}

/**
 * 区分 `throw 42` / `throw "x"` 与 `throw new Error("42")`。
 *
 * `JSException.name/message` 对原始值会退化成 `Error` + `String(value)`；
 * 通过异常 handle 的引擎级 brand 保留真实类型，避免行为指纹误判等价。
 */
function thrownFromHandle(handle: JSValueHandle | null | undefined) {
  if (!handle || handle.disposed) {
    return null;
  }

  if (isProxyHandle(handle)) {
    return { name: "Throw:object", message: "", code: null };
  }

  if (handle.isError) {
    return null;
  }

  switch (handle.typeof) {
    case "object": {
      if (handle.isNull) {
        return { name: "Throw:null", message: "null", code: null };
      }
      if (handle.isArray) {
        return {
          name: "Throw:array",
          message: `length=${handle.length}`,
          code: null,
        };
      }
      return {
        name: "Throw:object",
        message: describeThrownObject(handle),
        code: null,
      };
    }

    case "undefined": {
      return { name: "Throw:undefined", message: "undefined", code: null };
    }

    case "string": {
      return { name: "Throw:string", message: handle.toString(), code: null };
    }

    case "number": {
      return {
        name: "Throw:number",
        message: describeThrownNumber(handle.toNumber()),
        code: null,
      };
    }

    case "boolean": {
      return {
        name: "Throw:boolean",
        message: String(handle.toBoolean()),
        code: null,
      };
    }

    case "bigint": {
      return {
        name: "Throw:bigint",
        message: `${handle.toBigInt()}n`,
        code: null,
      };
    }

    case "symbol": {
      return {
        name: "Throw:symbol",
        message: `Symbol(${readSymbolDescription(handle)})`,
        code: null,
      };
    }

    default: {
      return { name: `Throw:${handle.typeof}`, message: "", code: null };
    }
  }
}

function readSymbolDescription(handle: JSValueHandle) {
  const exports = handle.vm._getExports();
  const outPtr = exports.wasm_malloc(4);

  if (outPtr === 0) {
    return "";
  }

  try {
    const kind = exports.qjs_get_symbol_description(handle.ptr, outPtr);

    if (kind !== 1 && kind !== 2) {
      return "";
    }

    const descPtr = new DataView(exports.memory.buffer).getUint32(outPtr, true);

    if (descPtr === 0) {
      return "";
    }

    const descHandle = new JSValueHandle(handle.vm, descPtr);

    try {
      return descHandle.isString ? descHandle.toString() : "";
    } finally {
      disposeHandle(descHandle);
    }
  } finally {
    exports.wasm_free(outPtr);
  }
}

function describeThrownNumber(value: number) {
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
function describeThrownObject(handle: JSValueHandle) {
  const parts = [];
  const name = readPropertyString(handle, "name", false);
  const message = readPropertyString(handle, "message", false);

  if (name != null) {
    parts.push(`name=${name}`);
  }

  if (message != null) {
    parts.push(`message=${message}`);
  }

  return parts.join(";");
}

function isQuickJSError(value: unknown): value is QuickJSErrorLike {
  return typeof value === "object" && value !== null;
}
