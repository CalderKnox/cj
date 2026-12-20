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
  RuntimeCreateOptions,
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
  normalizeAdvanceMs,
  normalizeDrainPayload,
  normalizeDrainRequest,
  normalizeLogs,
  normalizeResultPayload,
} from "./normalize.js";
import {
  clearHandledQuickJSAsyncError,
  clearQuickJSAsyncState,
  readQuickJSPromiseIdentity,
  recordQuickJSAsyncError,
  retainQuickJSPromise,
  takeQuickJSAsyncError,
  takeQuickJSOutcomeAsyncState,
} from "./quickjs-async.js";
import type { DescribedThrown, QuickJSAsyncState } from "./quickjs-async.js";
import { createQuickJSVM } from "./quickjs-wasi.js";
import { buildFailure, sanitizeMessage } from "./result.js";

const BOOTSTRAP_TIMEOUT_MS = 5_000;

interface QuickJSRuntimeState extends QuickJSAsyncState {
  budget: InterruptBudget;
  interrupted: boolean;
  settling: boolean;
}

interface QuickJSCapturedHandles {
  readonly serialize: JSValueHandle;
  readonly ownKeys: JSValueHandle;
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
  readonly ownedHandles: WeakSet<object>;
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

function resolveQuickJSCodeGeneration(
  capability: RuntimeCreateOptions["codeGeneration"]
) {
  if (capability === undefined) {
    return "allowed" as const;
  }
  if (capability === null || typeof capability !== "object") {
    throw new TypeError("codeGeneration must be an object");
  }
  if (capability.strings === false) {
    throw new Error(
      "quickjs runtime cannot block code generation (codeGeneration.strings=false)"
    );
  }
  if (capability.strings !== true || typeof capability.wasm !== "boolean") {
    throw new TypeError("codeGeneration requires boolean strings and wasm");
  }
  if (capability.wasm === true) {
    throw new Error(
      "quickjs runtime does not support codeGeneration.wasm=true"
    );
  }
  return "allowed" as const;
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
  const codeGeneration = resolveQuickJSCodeGeneration(options.codeGeneration);
  const state: QuickJSRuntimeState = {
    budget: createDisarmedBudget(),
    disposed: false,
    interrupted: false,
    settleTruncated: false,
    asyncTruncated: false,
    settling: false,
    asyncError: null,
    pendingErrors: [],
  };
  let ownedVm: QuickJS | null = null;
  let handles: QuickJSCapturedHandles | null = null;
  try {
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
      onUnhandledRejection: (promise, reason, isHandled) => {
        if (state.disposed) {
          return;
        }
        if (isHandled) {
          clearHandledQuickJSAsyncError(
            state,
            readQuickJSPromiseIdentity(promise)
          );
          return;
        }
        let described: DescribedThrown | null = null;
        try {
          described = describeHandle(reason, limits.maxStringLength);
        } catch (describeError) {
          void describeError;
        }
        recordQuickJSAsyncError(state, limits, described, () =>
          retainQuickJSPromise(promise)
        );
      },
    });
    ownedVm = vm;
    const source =
      options.environmentSource ??
      buildEnvironmentSource(options.config, limits, options);
    handles = bootstrapQuickJS({ vm, state, limits, source });
    const session: QuickJSSession = {
      vm,
      handles,
      limits,
      state,
      capturedHandles: [],
      ownedHandles: new WeakSet<object>(),
      defaultFilename: browserScriptUrl(options.config),
    };
    return {
      runtime: "quickjs",
      isolation: "strong",
      capabilities: {
        hostIsolation: "strong",
        memoryLimit: true,
        codeGeneration,
        deterministicTimers: true,
        strongIsolation: true,
        hostileCodeSafe: false,
        processIsolated: false,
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
            removed =
              safeDump(cleanup, limits, session.handles.ownKeys) === true;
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
        // Ownership is recorded only after capture and global removal both
        // succeed.
        session.ownedHandles.add(handle);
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
        const target = ownedQuickJSHandle(session, handle);
        if (!target) {
          return buildFailure(
            "SandboxError",
            "captured guest handle is invalid",
            {
              truncated: true,
            }
          );
        }
        // 直接 callFunction，不注入临时全局：快照会枚举 globalThis，
        // 临时键会让同一程序的指纹在不同重放间漂移。
        return runQuickJSOutcome(session, Date.now(), null, () =>
          vm.callFunction(target, vm.undefined)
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
        return takeQuickJSAsyncError(state);
      },
      async dispose() {
        return disposeQuickJS(session);
      },
    };
  } catch (error) {
    state.disposed = true;
    clearQuickJSAsyncState(state);
    if (handles) {
      disposeCapturedHandles(handles);
    }
    if (ownedVm) {
      try {
        ownedVm.dispose();
      } catch (disposeError) {
        void disposeError;
      }
    }
    throw error;
  }
};

function disposeCapturedHandles(handles: QuickJSCapturedHandles) {
  for (const handle of Object.values(handles)) {
    disposeHandle(handle);
  }
}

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
    let bootstrap: JSValueHandle | undefined;
    try {
      bootstrap = vm.evalCode(source, "cj-engine-bootstrap.js");
    } finally {
      disposeHandle(bootstrap);
    }
  } catch (error) {
    throw new Error(
      `failed to bootstrap quickjs environment: ${sanitizeMessage(isQuickJSError(error) ? (error.message ?? error) : error, limits.maxStringLength)}`,
      { cause: error }
    );
  } finally {
    state.budget = previous;
  }
  const captured: JSValueHandle[] = [];
  const capture = (name: string) => {
    const handle = getFunction(vm, name);
    captured.push(handle);
    return handle;
  };
  try {
    const handles: QuickJSCapturedHandles = {
      serialize: capture("__cj_serialize"),
      ownKeys: capture("__cj_own_keys"),
      drainLogs: capture("__cj_drain_logs"),
      advance: capture("__cj_advance"),
      drain: capture("__cj_drain"),
      now: capture("__cj_now"),
    };
    let cleanup: JSValueHandle | undefined;
    try {
      cleanup = vm.evalCode(CLEANUP_SOURCE, "cj-engine-cleanup.js");
    } finally {
      disposeHandle(cleanup);
    }
    return handles;
  } catch (error) {
    for (const handle of captured) {
      disposeHandle(handle);
    }
    throw new Error(
      `failed to capture quickjs environment: ${sanitizeMessage(isQuickJSError(error) ? (error.message ?? error) : error, limits.maxStringLength)}`,
      { cause: error }
    );
  }
}

function hasPendingQuickJSJob(vm: QuickJS) {
  try {
    return vm._getExports().qjs_is_job_pending() !== 0;
  } catch (jobError) {
    void jobError;
    return null;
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
  state.settling = true;
  try {
    const rawBudget = limits.settleMicrotasks;
    if (!Number.isFinite(rawBudget) || rawBudget <= 0) {
      state.settleTruncated = true;
      return;
    }
    const budget = Math.floor(rawBudget);
    if (budget <= 0) {
      state.settleTruncated = true;
      return;
    }
    try {
      const executed = vm.executePendingJobs(budget);
      const pending = hasPendingQuickJSJob(vm);
      if (pending === true || (pending === null && executed >= budget)) {
        state.settleTruncated = true;
      }
    } catch (error) {
      const info = errorInfo(error, limits.maxStringLength);
      if (state.interrupted) {
        state.settleTruncated = true;
        return;
      }
      recordQuickJSAsyncError(state, limits, info);
      return;
    }
  } finally {
    state.settling = false;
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
  const carriedAsyncError = state.asyncError;
  const carriedAsyncTruncated = state.asyncTruncated;
  state.budget = createInterruptBudget(limits.timeoutMs);
  state.interrupted = false;
  // settleTruncated can also be set by multiple pending rejections consumed
  // through takeAsyncError(); keep it so the next observation stays
  // hard-truncated. asyncTruncated only describes a single carried error.
  state.asyncTruncated = carriedAsyncError ? carriedAsyncTruncated : false;
  state.settling = false;
  state.asyncError = carriedAsyncError;
  let outcome;
  try {
    outcome = produce();
  } catch (error) {
    const info = errorInfo(error, limits.maxStringLength);
    if (!state.interrupted) {
      settleQuickJS(session);
    }
    state.budget = createDisarmedBudget();
    const logResult = drainQuickJS(session);
    const asyncState = takeQuickJSOutcomeAsyncState(state);
    const failure = buildFailure(info.name, info.message, {
      code: info.code ?? undefined,
      timedOut: state.interrupted,
      truncated: Boolean(info.truncated),
      durationMs: Date.now() - started,
      sourceHash,
      maxStringLength: limits.maxStringLength,
    });
    return {
      ...failure,
      truncated:
        failure.truncated ||
        asyncState.settleTruncated ||
        asyncState.asyncTruncated,
      asyncOnlyTruncated:
        asyncState.asyncTruncated &&
        !failure.truncated &&
        !asyncState.settleTruncated &&
        !state.interrupted,
      asyncError: asyncState.asyncError,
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
      state.budget = createDisarmedBudget();
      payload = safeDump(serialized, limits, session.handles.ownKeys);
    } finally {
      serialized.dispose();
    }
  } catch (error) {
    serializationError = errorInfo(error, limits.maxStringLength);
  } finally {
    outcome.dispose();
    state.budget = createDisarmedBudget();
  }
  const logResult = drainQuickJS(session);
  if (serializationError) {
    const asyncState = takeQuickJSOutcomeAsyncState(state);
    const failure = buildFailure(
      serializationError.name,
      serializationError.message,
      {
        code: serializationError.code ?? undefined,
        timedOut: state.interrupted,
        truncated: Boolean(serializationError.truncated),
        durationMs: Date.now() - started,
        sourceHash,
        maxStringLength: limits.maxStringLength,
      }
    );
    return {
      ...failure,
      truncated:
        failure.truncated ||
        asyncState.settleTruncated ||
        asyncState.asyncTruncated,
      asyncOnlyTruncated:
        asyncState.asyncTruncated &&
        !failure.truncated &&
        !asyncState.settleTruncated &&
        !state.interrupted,
      asyncError: asyncState.asyncError,
      logs: logResult.entries,
      droppedLogs: logResult.dropped,
    };
  }
  const { value: decoded, truncated } = normalizeResultPayload(payload, limits);
  const asyncState = takeQuickJSOutcomeAsyncState(state);
  return {
    ok: true,
    value: decoded,
    truncated:
      truncated || asyncState.settleTruncated || asyncState.asyncTruncated,
    asyncOnlyTruncated:
      asyncState.asyncTruncated &&
      !truncated &&
      !asyncState.settleTruncated &&
      !state.interrupted,
    asyncError: asyncState.asyncError,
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
      state.budget = createDisarmedBudget();
      return normalizeLogs(
        safeDump(result, limits, session.handles.ownKeys),
        limits
      );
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
  const delta = normalizeAdvanceMs(ms);
  const previous = state.budget;
  state.interrupted = false;
  state.budget = createInterruptBudget(limits.timeoutMs);
  let argument = null;
  try {
    argument = vm.newNumber(delta);
    const result = vm.callFunction(
      session.handles.advance,
      vm.undefined,
      argument
    );
    try {
      state.budget = createDisarmedBudget();
      const dumped = safeDump(result, limits, session.handles.ownKeys);
      if (
        typeof dumped !== "number" ||
        !Number.isFinite(dumped) ||
        dumped < 0
      ) {
        state.settleTruncated = true;
        return 0;
      }
      return dumped;
    } finally {
      result.dispose();
    }
  } catch (error) {
    if (state.interrupted) {
      state.settleTruncated = true;
    }
    recordQuickJSAsyncError(
      state,
      limits,
      errorInfo(error, limits.maxStringLength)
    );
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
  const request = normalizeDrainRequest(horizonMs, maxCallbacks, limits);
  if (!request) {
    return { fired: 0, truncated: true, pending: 0 };
  }
  const previous = state.budget;
  state.interrupted = false;
  state.budget = createInterruptBudget(limits.timeoutMs);
  let horizonArgument = null;
  let budgetArgument = null;
  try {
    horizonArgument = vm.newNumber(request.horizonMs);
    budgetArgument = vm.newNumber(request.maxCallbacks);
    const result = vm.callFunction(
      session.handles.drain,
      vm.undefined,
      horizonArgument,
      budgetArgument
    );
    try {
      state.budget = createDisarmedBudget();
      const payload = normalizeDrainPayload(
        safeDump(result, limits, session.handles.ownKeys),
        {
          maxCallbacks: request.maxCallbacks,
        }
      );
      return request.clipped ? { ...payload, truncated: true } : payload;
    } finally {
      result.dispose();
    }
  } catch (error) {
    if (state.interrupted) {
      state.settleTruncated = true;
    }
    recordQuickJSAsyncError(
      state,
      limits,
      errorInfo(error, limits.maxStringLength)
    );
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
      state.budget = createDisarmedBudget();
      return Number(safeDump(result, limits, session.handles.ownKeys)) || 0;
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
  clearQuickJSAsyncState(state);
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

function ownedQuickJSHandle(session: QuickJSSession, handle: EngineHandle) {
  if (typeof handle !== "object" || handle === null) {
    return null;
  }
  // SAFETY: EngineHandle is opaque; object handles returned to callers are
  // JSValueHandles validated by VM identity, disposal, and capture ownership.
  const candidate = handle as JSValueHandle;
  // Check WeakSet membership first so hostile getters / Proxy traps on forged
  // objects are never consulted.
  if (!session.ownedHandles.has(candidate)) {
    return null;
  }
  if (candidate.vm !== session.vm || candidate.disposed) {
    return null;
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
function errorInfo(error: unknown, maxStringLength?: number) {
  const errorLike = isQuickJSError(error) ? error : null;
  let described: DescribedThrown | null = null;
  try {
    described = describeHandle(errorLike?.handle, maxStringLength);
  } catch (handleError) {
    void handleError;
  }
  const limit = maxStringLength ?? MAX_DESCRIPTION_CHARS;
  const rawMessage =
    typeof errorLike?.message === "string" ? errorLike.message : String(error);
  const info = described ?? {
    name: typeof errorLike?.name === "string" ? errorLike.name : "Error",
    message: sanitizeMessage(rawMessage.slice(0, limit), maxStringLength),
    code: readErrorCode(errorLike?.handle, maxStringLength)?.text ?? null,
    truncated: rawMessage.length > limit,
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
const MAX_DESCRIPTION_CHARS = 100_000;

type DataPropertyRead =
  | { readonly found: false }
  | {
      readonly found: true;
      readonly kind: "string";
      readonly text: string;
      readonly truncated: boolean;
    }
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
  includePrototype: boolean,
  maxStringLength?: number
) => DataPropertyRead = (handle, key, includePrototype, maxStringLength) => {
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
        return readDescriptorValue(descriptor, maxStringLength);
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

const readDescriptorValue: (
  descriptor: OwnDescriptor,
  maxStringLength?: number
) => DataPropertyRead = (descriptor, maxStringLength) => {
  try {
    if (!descriptor.value) {
      return { found: false };
    }
    return readGuestPrimitive(descriptor.value, maxStringLength);
  } finally {
    disposeHandle(descriptor.value);
    disposeHandle(descriptor.get);
    disposeHandle(descriptor.set);
  }
};

function readBoundedString(value: JSValueHandle, maxStringLength?: number) {
  if (!value.isString) {
    return null;
  }
  try {
    const limit = maxStringLength ?? MAX_DESCRIPTION_CHARS;
    const length = value.length;
    if (
      typeof length === "number" &&
      Number.isFinite(length) &&
      length > limit
    ) {
      return { text: `<string:${length}>`, truncated: true };
    }
    return { text: value.toString(), truncated: false };
  } catch (error) {
    void error;
    return null;
  }
}

const readGuestPrimitive: (
  value: JSValueHandle,
  maxStringLength?: number
) => DataPropertyRead = (value, maxStringLength) => {
  if (value.isString) {
    const read = readBoundedString(value, maxStringLength);
    return read ? { found: true, kind: "string", ...read } : { found: false };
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
  includePrototype: boolean,
  maxStringLength?: number
) {
  const property = readDataProperty(
    handle,
    key,
    includePrototype,
    maxStringLength
  );
  return property.found && property.kind === "string"
    ? { text: property.text, truncated: property.truncated }
    : null;
}

function readPropertyCode(handle: JSValueHandle, maxStringLength?: number) {
  const property = readDataProperty(handle, "code", true, maxStringLength);
  if (!property.found) {
    return null;
  }
  if (property.kind === "string") {
    return { text: property.text, truncated: property.truncated };
  }
  if (property.kind === "number") {
    return { text: String(property.value), truncated: false };
  }
  return null;
}

/**
 * 描述任意 guest 值（异常 / Promise rejection reason）。
 * Error 使用 name/message/code；原始值与其他对象保留类型与可安全读取的字段。
 */
function describeHandle(
  handle: JSValueHandle | null | undefined,
  maxStringLength?: number
) {
  if (!handle || handle.disposed) {
    return null;
  }
  if (isProxyHandle(handle)) {
    return { name: "Throw:object", message: "", code: null };
  }
  if (handle.isError) {
    const name = readPropertyString(handle, "name", true, maxStringLength);
    const message = readPropertyString(
      handle,
      "message",
      true,
      maxStringLength
    );
    const code = readErrorCode(handle, maxStringLength);
    return {
      name: name?.text || "Error",
      message: message?.text || "",
      code: code?.text ?? null,
      truncated: Boolean(
        name?.truncated || message?.truncated || code?.truncated
      ),
    };
  }
  return thrownFromHandle(handle, maxStringLength);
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
function readErrorCode(
  handle: JSValueHandle | null | undefined,
  maxStringLength?: number
) {
  if (!handle || handle.disposed || isProxyHandle(handle) || !handle.isError) {
    return null;
  }
  return readPropertyCode(handle, maxStringLength);
}

function bigintByteLength(handle: JSValueHandle) {
  try {
    const exports = handle.vm._getExports();
    const lenOutPtr = exports.wasm_malloc(4);
    if (lenOutPtr === 0) {
      return null;
    }
    try {
      const bufPtr = exports.qjs_get_big_int_bytes(handle.ptr, lenOutPtr);
      if (bufPtr === 0) {
        return null;
      }
      try {
        return new DataView(exports.memory.buffer).getUint32(lenOutPtr, true);
      } finally {
        exports.wasm_free(bufPtr);
      }
    } finally {
      exports.wasm_free(lenOutPtr);
    }
  } catch (error) {
    void error;
    return null;
  }
}

/**
 * 区分 `throw 42` / `throw "x"` 与 `throw new Error("42")`。
 *
 * `JSException.name/message` 对原始值会退化成 `Error` + `String(value)`；
 * 通过异常 handle 的引擎级 brand 保留真实类型，避免行为指纹误判等价。
 */
function thrownFromHandle(
  handle: JSValueHandle | null | undefined,
  maxStringLength?: number
) {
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
      const described = describeThrownObject(handle, maxStringLength);
      return {
        name: "Throw:object",
        message: described.text,
        code: null,
        truncated: described.truncated,
      };
    }
    case "undefined": {
      return { name: "Throw:undefined", message: "undefined", code: null };
    }
    case "string": {
      const read = readBoundedString(handle, maxStringLength);
      return {
        name: "Throw:string",
        message: read?.text ?? "",
        code: null,
        truncated: read?.truncated,
      };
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
      const limit = maxStringLength ?? MAX_DESCRIPTION_CHARS;
      const bytes = bigintByteLength(handle);
      const maxBytes = Math.max(0, Math.floor((limit - 2) / 2.41));
      if (bytes === null || bytes > maxBytes) {
        return {
          name: "Throw:bigint",
          message: `<bigint:${bytes ?? "unknown"}bytes>`,
          code: null,
          truncated: true,
        };
      }
      return {
        name: "Throw:bigint",
        message: `${handle.toBigInt()}n`,
        code: null,
      };
    }
    case "symbol": {
      const description = readSymbolDescription(handle, maxStringLength);
      return {
        name: "Throw:symbol",
        message: `Symbol(${description.text})`,
        code: null,
        truncated: description.truncated,
      };
    }
    default: {
      return { name: `Throw:${handle.typeof}`, message: "", code: null };
    }
  }
}

function readSymbolDescription(
  handle: JSValueHandle,
  maxStringLength?: number
) {
  const exports = handle.vm._getExports();
  const outPtr = exports.wasm_malloc(4);
  if (outPtr === 0) {
    return { text: "", truncated: false };
  }
  try {
    const kind = exports.qjs_get_symbol_description(handle.ptr, outPtr);
    if (kind !== 1 && kind !== 2) {
      return { text: "", truncated: false };
    }
    const descPtr = new DataView(exports.memory.buffer).getUint32(outPtr, true);
    if (descPtr === 0) {
      return { text: "", truncated: false };
    }
    const descHandle = new JSValueHandle(handle.vm, descPtr);
    try {
      return (
        readBoundedString(descHandle, maxStringLength) ?? {
          text: "",
          truncated: false,
        }
      );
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
function describeThrownObject(handle: JSValueHandle, maxStringLength?: number) {
  const parts = [];
  const name = readPropertyString(handle, "name", false, maxStringLength);
  const message = readPropertyString(handle, "message", false, maxStringLength);
  if (name != null) {
    parts.push(`name=${name.text}`);
  }
  if (message != null) {
    parts.push(`message=${message.text}`);
  }
  return {
    text: parts.join(";"),
    truncated: Boolean(name?.truncated || message?.truncated),
  };
}

function isQuickJSError(value: unknown): value is QuickJSErrorLike {
  return typeof value === "object" && value !== null;
}
