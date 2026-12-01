import { getQuickJS } from "quickjs-emscripten";

import { sha256 } from "../hash.js";
import { buildEnvironmentSource, bootstrapGlobals } from "../shim/environment.js";
import { normalizeLimits } from "./limits.js";
import { buildFailure, sanitizeMessage } from "./result.js";
import { decodeValue } from "./serialize.js";

const CLEANUP_SOURCE = bootstrapGlobals()
  .map((name) => `delete globalThis.${name};`)
  .join("\n");

let quickJSPromise = null;

function loadQuickJS() {
  quickJSPromise ??= getQuickJS();
  return quickJSPromise;
}

/**
 * QuickJS（WebAssembly）运行时。
 *
 * guest 运行在独立的 WASM 堆中，宿主对象、文件、网络、定时器都不可达；
 * 每个 sandbox 创建独立 Runtime / Context，并受内存、栈、时间上限约束。
 * 这是默认运行时，也是唯一提供「强宿主隔离」声明的运行时。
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
    const QuickJS = await loadQuickJS();
    const limits = normalizeLimits(options.limits);
    const runtime = QuickJS.newRuntime();
    runtime.setMemoryLimit(limits.memoryLimitBytes);
    runtime.setMaxStackSize(limits.maxStackSizeBytes);

    const state = { deadline: Number.POSITIVE_INFINITY, disposed: false };
    runtime.setInterruptHandler(() => Date.now() >= state.deadline);

    const context = runtime.newContext();
    const source =
      options.environmentSource ?? buildEnvironmentSource(options.config, limits, options);
    const handles = bootstrapQuickJS({ context, runtime, state, limits, source });
    const session = { runtime, context, handles, limits, state };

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
      advance(ms) {
        return advanceQuickJS(session, ms);
      },
      now() {
        return nowQuickJS(session);
      },
      async dispose() {
        return disposeQuickJS(session);
      },
    };
  },
});

function bootstrapQuickJS({ context, runtime, state, limits, source }) {
  try {
    state.deadline = Date.now() + limits.timeoutMs;
    const bootstrap = context.evalCode(source, "cj-engine-bootstrap.js");
    if (bootstrap.error) {
      const error = readError(context, bootstrap.error);
      bootstrap.error.dispose();
      throw new Error(`${error.name}: ${error.message}`);
    }
    bootstrap.value.dispose();
  } catch (error) {
    context.dispose();
    runtime.dispose();
    throw new Error(
      `failed to bootstrap quickjs environment: ${sanitizeMessage(error?.message ?? error)}`,
    );
  } finally {
    state.deadline = Number.POSITIVE_INFINITY;
  }

  let handles;
  try {
    handles = {
      serialize: getFunction(context, "__cj_serialize"),
      drainLogs: getFunction(context, "__cj_drain_logs"),
      advance: getFunction(context, "__cj_advance"),
      now: getFunction(context, "__cj_now"),
    };
    const cleanup = context.evalCode(CLEANUP_SOURCE, "cj-engine-cleanup.js");
    if (cleanup.error) cleanup.error.dispose();
    else cleanup.value.dispose();
    return handles;
  } catch (error) {
    context.dispose();
    runtime.dispose();
    throw new Error(
      `failed to capture quickjs environment: ${sanitizeMessage(error?.message ?? error)}`,
    );
  }
}

function evaluateQuickJS(session, code, evalOptions) {
  const { context, limits, state } = session;
  if (state.disposed) return buildFailure("SandboxError", "sandbox disposed");
  if (typeof code !== "string") {
    return buildFailure("TypeError", "source must be a string");
  }

  const started = Date.now();
  const sourceHash = sha256(code);
  if (code.length > limits.maxSourceLength) {
    return buildFailure("SandboxError", "source too large", {
      durationMs: Date.now() - started,
      sourceHash,
    });
  }

  state.deadline = started + limits.timeoutMs;

  let outcome;
  try {
    outcome = context.evalCode(code, evalOptions.filename ?? "bundle.js");
  } catch (error) {
    state.deadline = Number.POSITIVE_INFINITY;
    const logResult = drainQuickJS(session);
    return {
      ...buildFailure("Error", sanitizeMessage(error?.message ?? error), {
        durationMs: Date.now() - started,
        sourceHash,
      }),
      logs: logResult.entries,
      droppedLogs: logResult.dropped,
    };
  }

  if (outcome.error) {
    const error = readError(context, outcome.error);
    outcome.error.dispose();
    const timedOut = isInterrupt(error.message);
    state.deadline = Number.POSITIVE_INFINITY;
    const logResult = drainQuickJS(session);
    return {
      ...buildFailure(error.name, error.message, {
        timedOut,
        durationMs: Date.now() - started,
        sourceHash,
      }),
      logs: logResult.entries,
      droppedLogs: logResult.dropped,
    };
  }

  let payload = null;
  let serializationError = null;

  try {
    const serialized = context.callFunction(
      session.handles.serialize,
      context.undefined,
      outcome.value,
    );
    if (serialized.error) {
      serializationError = readError(context, serialized.error);
      serialized.error.dispose();
    } else {
      payload = safeDump(context, serialized.value);
      serialized.value.dispose();
    }
  } catch (error) {
    serializationError = {
      name: "Error",
      message: sanitizeMessage(error?.message ?? error),
    };
  } finally {
    outcome.value.dispose();
    state.deadline = Number.POSITIVE_INFINITY;
  }

  const logResult = drainQuickJS(session);

  if (serializationError) {
    return {
      ...buildFailure(serializationError.name, serializationError.message, {
        timedOut: isInterrupt(serializationError.message),
        durationMs: Date.now() - started,
        sourceHash,
      }),
      logs: logResult.entries,
      droppedLogs: logResult.dropped,
    };
  }

  return {
    ok: true,
    value: payload ? decodeValue(payload.node) : undefined,
    truncated: Boolean(payload && payload.truncated),
    logs: logResult.entries,
    droppedLogs: logResult.dropped,
    error: null,
    timedOut: false,
    durationMs: Date.now() - started,
    sourceHash,
  };
}

function drainQuickJS(session) {
  const { context, limits, state } = session;
  if (state.disposed) return { entries: [], dropped: 0 };
  const previous = state.deadline;
  state.deadline = Date.now() + Math.min(limits.timeoutMs, 1000);
  try {
    const result = context.callFunction(session.handles.drainLogs, context.undefined);
    if (result.error) {
      result.error.dispose();
      return { entries: [], dropped: 0 };
    }
    const payload = safeDump(context, result.value);
    result.value.dispose();
    return normalizeLogs(payload);
  } catch (error) {
    void error;
    return { entries: [], dropped: 0 };
  } finally {
    state.deadline = previous;
  }
}

function advanceQuickJS(session, ms) {
  const { context, limits, state } = session;
  if (state.disposed) return 0;
  const previous = state.deadline;
  state.deadline = Date.now() + limits.timeoutMs;
  let argument = null;
  try {
    argument = context.newNumber(Number(ms) || 0);
    const result = context.callFunction(session.handles.advance, context.undefined, argument);
    if (result.error) {
      result.error.dispose();
      return 0;
    }
    const value = safeDump(context, result.value);
    result.value.dispose();
    return Number(value) || 0;
  } catch (error) {
    void error;
    return 0;
  } finally {
    if (argument) argument.dispose();
    state.deadline = previous;
  }
}

function nowQuickJS(session) {
  const { context, limits, state } = session;
  if (state.disposed) return 0;
  const previous = state.deadline;
  state.deadline = Date.now() + Math.min(limits.timeoutMs, 1000);
  try {
    const result = context.callFunction(session.handles.now, context.undefined);
    if (result.error) {
      result.error.dispose();
      return 0;
    }
    const value = safeDump(context, result.value);
    result.value.dispose();
    return Number(value) || 0;
  } catch (error) {
    void error;
    return 0;
  } finally {
    state.deadline = previous;
  }
}

async function disposeQuickJS(session) {
  const { context, runtime, handles, state } = session;
  if (state.disposed) return;
  state.disposed = true;
  for (const handle of Object.values(handles)) {
    try {
      handle.dispose();
    } catch (error) {
      void error;
    }
  }
  try {
    context.dispose();
  } catch (error) {
    void error;
  }
  try {
    runtime.dispose();
  } catch (error) {
    void error;
  }
}

function getFunction(context, name) {
  const handle = context.getProp(context.global, name);
  if (context.typeof(handle) !== "function") {
    handle.dispose();
    throw new Error(`missing bootstrap function ${name}`);
  }
  return handle;
}

function readError(context, handle) {
  const name = readString(context, handle, "name") || "Error";
  const message = readString(context, handle, "message") || "execution failed";
  return { name, message: sanitizeMessage(message) };
}

function readString(context, handle, property) {
  const value = context.getProp(handle, property);
  try {
    return context.typeof(value) === "string" ? context.getString(value) : "";
  } finally {
    value.dispose();
  }
}

function safeDump(context, handle) {
  try {
    return context.dump(handle);
  } catch (error) {
    void error;
    return null;
  }
}

function normalizeLogs(payload) {
  if (!payload || !Array.isArray(payload.entries)) return { entries: [], dropped: 0 };
  const entries = [];
  for (const entry of payload.entries) {
    entries.push({ level: String(entry.level), text: String(entry.text) });
  }
  return { entries, dropped: Number(payload.dropped) || 0 };
}

function isInterrupt(message) {
  return /interrupted|interrupt/i.test(String(message));
}
