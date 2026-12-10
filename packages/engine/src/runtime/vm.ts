/* oxlint-disable sonarjs/code-eval -- vm adapter intentionally executes sandboxed guest source under explicit timeout/context controls */
import process from "node:process";
import vm from "node:vm";
import type { Context } from "node:vm";

import { sha256 } from "../hash.js";
import type { JsonObject } from "../hash.js";
import {
  buildEnvironmentSource,
  bootstrapGlobals,
} from "../shim/environment.js";
import type { EngineHandle, RuntimeDescriptor } from "./contracts.js";
import { normalizeLimits } from "./limits.js";
import { normalizeDrainPayload, normalizeLogs } from "./normalize.js";
import {
  buildFailure,
  describeThrown,
  isVmTimeout,
  sanitizeMessage,
} from "./result.js";
import type { ThrownDescription } from "./result.js";
import { decodeValue } from "./serialize.js";

const CLEANUP_SOURCE = bootstrapGlobals()
  .map((name) => `delete globalThis.${name};`)
  .join("\n");

let callSequence = 0;

/**
 * guest 异步错误的进程级护栏。
 *
 * Node `vm` 的 guest 微任务 / 被拒绝 Promise 的错误只会通过
 * `uncaughtException` / `unhandledRejection` 在**当前 tick 结束后**暴露，
 * 同步的 runInContext 拿不到它们；不安装监听器时一行
 * `Promise.reject(new Error())` 就能让宿主进程退出。
 *
 * 护栏只在至少一个 vm sandbox 存活时安装（dispose 后再多保留一个 tick，
 * 让已排队的错误事件先被消费），并只捕获栈里出现 guest 脚本 URL 的
 * 未捕获异常；宿主自身的异常会先拆掉护栏再原样抛出，不改变宿主崩溃语义。
 */
interface AsyncGuardState {
  count: number;
  installed: boolean;
  removal: NodeJS.Immediate | null;
  rejections: ThrownDescription[];
  exceptions: ThrownDescription[];
  filenames: Set<string>;
}

const asyncGuard: AsyncGuardState = {
  count: 0,
  installed: false,
  removal: null,
  rejections: [],
  exceptions: [],
  filenames: new Set(),
};

const MAX_ASYNC_ERRORS = 100;

function acquireAsyncGuard(filename: string) {
  asyncGuard.count += 1;
  asyncGuard.filenames.add(filename);

  if (asyncGuard.removal) {
    clearImmediate(asyncGuard.removal);
    asyncGuard.removal = null;
  }

  if (asyncGuard.installed) {
    return;
  }

  asyncGuard.installed = true;
  process.on("unhandledRejection", handleUnhandledRejection);
  process.on("uncaughtException", handleUncaughtException);
}

function releaseAsyncGuard(filename: string) {
  asyncGuard.count = Math.max(0, asyncGuard.count - 1);
  asyncGuard.filenames.delete(filename);

  if (asyncGuard.count > 0 || asyncGuard.removal) {
    return;
  }

  // guest 的异步错误事件在 tick 末尾才派发；dispose 后保留一个 tick。
  asyncGuard.removal = setImmediate(() => {
    asyncGuard.removal = null;

    if (asyncGuard.count > 0 || !asyncGuard.installed) {
      return;
    }

    asyncGuard.installed = false;
    process.off("unhandledRejection", handleUnhandledRejection);
    process.off("uncaughtException", handleUncaughtException);
  });
  asyncGuard.removal.unref?.();
}

function detachAsyncGuard() {
  if (asyncGuard.removal) {
    clearImmediate(asyncGuard.removal);
    asyncGuard.removal = null;
  }

  if (!asyncGuard.installed) {
    return;
  }

  asyncGuard.installed = false;
  process.off("unhandledRejection", handleUnhandledRejection);
  process.off("uncaughtException", handleUncaughtException);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Node exposes rejection reasons as unknown
function handleUnhandledRejection(reason: unknown) {
  if (asyncGuard.count === 0) {
    // 护栏正在延迟卸载：恢复宿主的默认未处理 rejection 语义。
    detachAsyncGuard();
    process.nextTick(() => {
      throw reason instanceof Error
        ? reason
        : new Error(`Unhandled rejection: ${String(reason)}`);
    });

    return;
  }

  pushAsyncError(asyncGuard.rejections, describeThrown(reason));
}

function handleUncaughtException(error: Error) {
  if (asyncGuard.count === 0 || !isGuestError(error)) {
    // 不是 guest 抛出的异常（或护栏正在卸载）：拆掉护栏并保留宿主默认的
    // 崩溃语义。
    detachAsyncGuard();
    process.nextTick(() => {
      throw error;
    });

    return;
  }

  pushAsyncError(asyncGuard.exceptions, describeThrown(error));
}

function isGuestError(error: Error) {
  const stack = error && typeof error.stack === "string" ? error.stack : "";

  for (const filename of asyncGuard.filenames) {
    if (filename && stack.includes(filename)) {
      return true;
    }
  }

  return false;
}

function pushAsyncError(
  queue: ThrownDescription[],
  described: ThrownDescription
) {
  if (queue.length >= MAX_ASYNC_ERRORS) {
    return;
  }

  queue.push(described);
}

/** 取走并清空已捕获的 guest 异步错误（宿主从不 rethrow）。 */
function takeAsyncErrors() {
  const errors = [...asyncGuard.rejections, ...asyncGuard.exceptions];
  asyncGuard.rejections.length = 0;
  asyncGuard.exceptions.length = 0;

  return errors;
}

/**
 * Node `vm` 运行时。
 *
 * 能力边界（必须诚实对待）：
 * - `vm` **不是**安全边界。即便不注入任何宿主对象，guest 仍可能通过
 *   `constructor.constructor` 一类路径触达宿主；默认配置用
 *   `codeGeneration.strings = false` 阻断最常见的字符串代码生成逃逸，
 *   但这只是纵深防御，不是隔离证明。
 * - 没有内存上限，只有执行超时。
 *
 * 适合可信度较高、需要 V8 语义与速度的样本；不可信样本请使用
 * `quickjs` 运行时。
 */
const createVmRuntime: RuntimeDescriptor["create"] = async (options) => {
  const limits = normalizeLimits(options.limits);
  const defaultFilename = browserScriptUrl(options.config);

  const context = vm.createContext(
    {},
    {
      name: options.name ?? "cj-engine-vm",
      codeGeneration: options.codeGeneration ?? {
        strings: false,
        wasm: false,
      },
      microtaskMode: "afterEvaluate",
    }
  );

  const source = buildEnvironmentSource(options.config, limits, options);

  const bootstrap = new vm.Script(source, {
    filename: "cj-engine-bootstrap.js",
  });

  bootstrap.runInContext(context, {
    timeout: limits.timeoutMs,
    displayErrors: false,
  });

  const captured = capture(context);

  const cleanup = new vm.Script(CLEANUP_SOURCE, {
    filename: "cj-engine-cleanup.js",
  });

  cleanup.runInContext(context, {
    timeout: limits.timeoutMs,
    displayErrors: false,
  });

  acquireAsyncGuard(defaultFilename);

  let disposed = false;

  function drain() {
    try {
      return normalizeLogs(
        callGuarded(context, captured.drainLogs, [], limits.timeoutMs)
      );
    } catch (error) {
      void error;

      return { entries: [], dropped: 0 };
    }
  }

  return {
    runtime: "vm",
    isolation: "weak",
    capabilities: {
      hostIsolation: "weak",
      memoryLimit: false,
      codeGeneration:
        (options.codeGeneration ?? { strings: false }).strings === false
          ? "blocked"
          : "allowed",
      deterministicTimers: true,
      strongIsolation: false,
    },
    environmentHash: sha256(source),

    evaluate(code, evalOptions = {}) {
      if (disposed) {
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

      const filename = evalOptions.filename ?? defaultFilename;
      let completion;

      try {
        const script = new vm.Script(code, { filename });

        completion = script.runInContext(context, {
          timeout: limits.timeoutMs,
          displayErrors: false,
        });
      } catch (error) {
        const info = describeThrown(error);
        const asyncError = takeAsyncErrors().at(-1) ?? null;

        return {
          ...buildFailure(info.name, sanitizeMessage(info.message), {
            code: info.code ?? undefined,
            timedOut: isVmTimeout(error),
            durationMs: Date.now() - started,
            sourceHash,
          }),
          truncated: Boolean(asyncError),
          asyncError,
          logs: drain().entries,
        };
      }

      let payload;

      try {
        payload = callGuarded(
          context,
          captured.serialize,
          [completion],
          limits.timeoutMs
        );
      } catch (error) {
        const info = describeThrown(error);
        const asyncError = takeAsyncErrors().at(-1) ?? null;

        return {
          ...buildFailure(info.name, sanitizeMessage(info.message), {
            code: info.code ?? undefined,
            timedOut: isVmTimeout(error),
            durationMs: Date.now() - started,
            sourceHash,
          }),
          truncated: Boolean(asyncError),
          asyncError,
          logs: drain().entries,
        };
      }

      const logResult = drain();
      // guest 的异步错误在本 tick 结束时才派发；下一次 evaluate 会把它
      // 计入结果并标记 truncated，使闭环境观测显式“不完整”。
      const asyncError = takeAsyncErrors().at(-1) ?? null;

      return {
        ok: true,
        value: payload ? decodeValue(payloadNodeOf(payload)) : undefined,
        truncated: payloadTruncatedOf(payload) || Boolean(asyncError),
        asyncError,
        logs: logResult.entries,
        droppedLogs: logResult.dropped,
        error: null,
        timedOut: false,
        durationMs: Date.now() - started,
        sourceHash,
      };
    },

    advance(ms) {
      if (disposed) {
        return 0;
      }

      try {
        return (
          Number(
            callGuarded(context, captured.advance, [ms], limits.timeoutMs)
          ) || 0
        );
      } catch (error) {
        void error;

        return 0;
      }
    },

    drain(horizonMs, maxCallbacks) {
      if (disposed) {
        return { fired: 0, truncated: true, pending: 0 };
      }

      try {
        return normalizeDrainPayload(
          callGuarded(
            context,
            captured.drain,
            [horizonMs, maxCallbacks],
            limits.timeoutMs
          )
        );
      } catch (error) {
        void error;

        return { fired: 0, truncated: true, pending: 0 };
      }
    },

    now() {
      if (disposed) {
        return 0;
      }

      try {
        return (
          Number(callGuarded(context, captured.now, [], limits.timeoutMs)) || 0
        );
      } catch (error) {
        void error;

        return 0;
      }
    },

    /**
     * 取走一个 guest 全局函数并立即删除该全局（快照引导钩子）。
     *
     * @param {string} name
     * @returns {Function}
     */
    captureGlobal(name) {
      // SAFETY: the VM capture helper returns the callable handle branded by
      // the runtime contract; the facade only passes it back to this runtime.
      return captureGlobalVm(context, name) as EngineHandle;
    },

    /**
     * 通过句柄调用被捕获的 guest 函数，并复用与 evaluate 相同的序列化路径。
     *
     * @param {Function} fn
     * @returns {object}
     */
    invokeCaptured(fn) {
      return invokeCapturedVm(
        { context, captured, limits, isDisposed: () => disposed },
        fn
      );
    },

    takeAsyncError() {
      return takeAsyncErrors().at(-1) ?? null;
    },

    async dispose() {
      disposed = true;
      releaseAsyncGuard(defaultFilename);
    },
  };
};

export const vmRuntime: RuntimeDescriptor = Object.freeze({
  id: "vm",
  isolation: "weak",
  capabilities: Object.freeze({
    hostIsolation: "weak",
    memoryLimit: false,
    deterministicTimers: true,
    strongIsolation: false,
  }),

  create: createVmRuntime,
});

// oxlint-disable-next-line anti-slop/no-unknown-returns -- guest invocation returns opaque runtime data
type GuestFunction = (...args: readonly unknown[]) => unknown;

interface VmCaptured {
  readonly serialize: GuestFunction;
  readonly drainLogs: GuestFunction;
  readonly advance: GuestFunction;
  readonly drain: GuestFunction;
  readonly now: GuestFunction;
}

interface VmCallSession {
  readonly context: Context;
  readonly captured: VmCaptured;
  readonly limits: { readonly timeoutMs: number };
  readonly isDisposed: () => boolean;
}

/**
 * 取走 vm context 中的一个 guest 全局函数并删除该全局。
 *
 * @param {object} context
 * @param {string} name
 * @returns {Function}
 */
function captureGlobalVm(context: Context, name: string) {
  const fn = vm.runInContext(`globalThis.${name}`, context, {
    displayErrors: false,
  });

  if (typeof fn !== "function") {
    throw new Error(`missing bootstrap function ${name}`);
  }

  vm.runInContext(`delete globalThis.${name};`, context, {
    displayErrors: false,
  });

  // SAFETY: the typeof check above establishes a callable guest function.
  return fn as GuestFunction;
}

/**
 * 调用被捕获的 guest 函数，并用 capture 阶段的序列化器编码返回值。
 *
 * @param {{ context: object, captured: object, limits: object, isDisposed: () => boolean }} session
 * @param {Function} fn
 * @returns {object}
 */
function invokeCapturedVm(session: VmCallSession, handle: EngineHandle) {
  if (session.isDisposed()) {
    return buildFailure("SandboxError", "sandbox disposed", {
      truncated: true,
    });
  }

  const started = Date.now();
  const fn = guestFunctionOf(handle);

  try {
    const value = callGuarded(
      session.context,
      fn,
      [],
      session.limits.timeoutMs
    );
    const payload = callGuarded(
      session.context,
      session.captured.serialize,
      [value],
      session.limits.timeoutMs
    );
    const asyncError = takeAsyncErrors().at(-1) ?? null;

    return {
      ok: true,
      value: payload ? decodeValue(payloadNodeOf(payload)) : undefined,
      truncated: payloadTruncatedOf(payload) || Boolean(asyncError),
      asyncError,
      logs: [],
      droppedLogs: 0,
      error: null,
      timedOut: false,
      durationMs: Date.now() - started,
      sourceHash: null,
    };
  } catch (error) {
    const info = describeThrown(error);

    return {
      ...buildFailure(info.name, sanitizeMessage(info.message), {
        code: info.code ?? undefined,
        timedOut: isVmTimeout(error),
        durationMs: Date.now() - started,
      }),
      asyncError: null,
      logs: [],
    };
  }
}

function capture(context: Context) {
  const read: (name: string) => GuestFunction = (name) => {
    const value: unknown = vm.runInContext(`globalThis.${name}`, context, {
      displayErrors: false,
    });

    if (typeof value !== "function") {
      throw new Error(`failed to capture bootstrap function ${name}`);
    }

    // SAFETY: the typeof guard above establishes a callable guest function.
    return value as GuestFunction;
  };

  return {
    serialize: read("__cj_serialize"),
    drainLogs: read("__cj_drain_logs"),
    advance: read("__cj_advance"),
    drain: read("__cj_drain"),
    now: read("__cj_now"),
  };
}

/**
 * 在 guest context 内调用一个已捕获的 guest 函数，并让 vm 的 timeout 覆盖
 * 整个调用（包括可能的 Proxy / getter 陷阱）。
 *
 * 参数通过临时全局传递，调用结束立即删除；用户代码此时已经执行完毕，
 * 因而看不到这些临时属性。
 */
type CallGuarded = (
  context: Context,
  fn: GuestFunction,
  args: readonly unknown[],
  timeoutMs: number
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- guest bridge results are parsed by callers
) => unknown;

const callGuarded: CallGuarded = (context, fn, args, timeoutMs) => {
  const suffix = `${process.pid.toString(36)}_${(callSequence++).toString(36)}`;
  const fnKey = `__cj_fn_${suffix}`;
  const argKeys = args.map((_, index) => `__cj_arg_${suffix}_${index}`);

  Reflect.defineProperty(context, fnKey, {
    value: fn,
    configurable: true,
    writable: true,
    enumerable: false,
  });
  for (const [index, arg] of args.entries()) {
    const key = argKeys[index];

    if (!key) {
      continue;
    }

    Reflect.defineProperty(context, key, {
      value: arg,
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }

  const expression = `globalThis.${fnKey}(${argKeys.map((key) => `globalThis.${key}`).join(", ")})`;

  try {
    return vm.runInContext(expression, context, {
      timeout: timeoutMs,
      displayErrors: false,
    });
  } finally {
    Reflect.deleteProperty(context, fnKey);

    for (const key of argKeys) {
      Reflect.deleteProperty(context, key);
    }
  }
};

function guestFunctionOf(handle: EngineHandle) {
  if (typeof handle !== "function") {
    throw new TypeError("captured guest handle is not callable");
  }

  // SAFETY: the typeof guard above establishes the branded handle is callable.
  return handle as GuestFunction;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- guest serialization bridge
function payloadNodeOf(payload: unknown) {
  return payload && typeof payload === "object"
    ? Reflect.get(payload, "node")
    : undefined;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters, landmines/no-explicit-return-types -- guest serialization bridge
function payloadTruncatedOf(payload: unknown) {
  return Boolean(
    payload && typeof payload === "object" && Reflect.get(payload, "truncated")
  );
}

/** 用户代码的脚本 URL：与配置页面一致，而不是宿主文件名。 */
function browserScriptUrl(config: JsonObject) {
  const location = config.location;

  if (location && typeof location === "object" && !Array.isArray(location)) {
    const href = Reflect.get(location, "href");
    return typeof href === "string" ? href : "https://example.com/";
  }

  return "https://example.com/";
}
/* oxlint-enable sonarjs/code-eval */
