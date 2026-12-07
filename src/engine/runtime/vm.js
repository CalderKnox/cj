import vm from "node:vm";

import { sha256 } from "../hash.js";
import {
  buildEnvironmentSource,
  bootstrapGlobals,
} from "../shim/environment.js";
import { normalizeLimits } from "./limits.js";
import {
  buildFailure,
  describeThrown,
  isVmTimeout,
  sanitizeMessage,
} from "./result.js";
import { decodeValue } from "./serialize.js";

const CLEANUP_SOURCE = bootstrapGlobals()
  .map((name) => `delete globalThis.${name};`)
  .join("\n");

let callSequence = 0;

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
export const vmRuntime = Object.freeze({
  id: "vm",
  isolation: "weak",
  capabilities: Object.freeze({
    hostIsolation: "weak",
    memoryLimit: false,
    deterministicTimers: true,
    strongIsolation: false,
  }),

  /**
   * @param {{
   *   config: object,
   *   limits?: object,
   *   shims?: string[],
   *   name?: string,
   *   codeGeneration?: { strings: boolean, wasm: boolean },
   * }} options
   * @returns {Promise<object>}
   */
  async create(options) {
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
      },
      environmentHash: sha256(source),

      evaluate(code, evalOptions = {}) {
        if (disposed) {
          return buildFailure("SandboxError", "sandbox disposed");
        }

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

        const filename = evalOptions.filename ?? defaultFilename;
        let completion;

        try {
          const script = new vm.Script(code, {
            filename,
            displayErrors: false,
          });

          completion = script.runInContext(context, {
            timeout: limits.timeoutMs,
            displayErrors: false,
          });
        } catch (error) {
          const info = describeThrown(error);

          return {
            ...buildFailure(info.name, sanitizeMessage(info.message), {
              code: info.code,
              timedOut: isVmTimeout(error),
              durationMs: Date.now() - started,
              sourceHash,
            }),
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

          return {
            ...buildFailure(info.name, sanitizeMessage(info.message), {
              code: info.code,
              timedOut: isVmTimeout(error),
              durationMs: Date.now() - started,
              sourceHash,
            }),
            logs: drain().entries,
          };
        }

        const logResult = drain();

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
            Number(callGuarded(context, captured.now, [], limits.timeoutMs)) ||
            0
          );
        } catch (error) {
          void error;

          return 0;
        }
      },

      async dispose() {
        disposed = true;
      },
    };
  },
});

function capture(context) {
  const read = (name) => {
    const fn = vm.runInContext(`globalThis.${name}`, context, {
      displayErrors: false,
    });

    if (typeof fn !== "function") {
      throw new Error(`failed to capture bootstrap function ${name}`);
    }

    return fn;
  };

  return {
    serialize: read("__cj_serialize"),
    drainLogs: read("__cj_drain_logs"),
    advance: read("__cj_advance"),
    drain: read("__cj_drain"),
    now: read("__cj_now"),
  };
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

/**
 * 在 guest context 内调用一个已捕获的 guest 函数，并让 vm 的 timeout 覆盖
 * 整个调用（包括可能的 Proxy / getter 陷阱）。
 *
 * 参数通过临时全局传递，调用结束立即删除；用户代码此时已经执行完毕，
 * 因而看不到这些临时属性。
 */
function callGuarded(context, fn, args, timeoutMs) {
  const suffix = `${process.pid.toString(36)}_${(callSequence++).toString(36)}`;
  const fnKey = `__cj_fn_${suffix}`;
  const argKeys = args.map((_, index) => `__cj_arg_${suffix}_${index}`);

  Reflect.defineProperty(context, fnKey, {
    value: fn,
    configurable: true,
    writable: true,
    enumerable: false,
  });
  args.forEach((arg, index) => {
    Reflect.defineProperty(context, argKeys[index], {
      value: arg,
      configurable: true,
      writable: true,
      enumerable: false,
    });
  });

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

/** 用户代码的脚本 URL：与配置页面一致，而不是宿主文件名。 */
function browserScriptUrl(config) {
  return config && config.location && typeof config.location.href === "string"
    ? config.location.href
    : "https://example.com/";
}
