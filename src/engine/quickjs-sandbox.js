import { INTERRUPT_TICKS_PER_MS } from "./runtime/limits.js";
import { createQuickJSVM, loadQuickJSWasm } from "./runtime/quickjs-wasi.js";

const DEFAULT_LIMITS = {
  timeoutMs: 1000,
  memoryLimitBytes: 8 * 1024 * 1024,
  maxStackSizeBytes: 512 * 1024,
  maxStringLength: 10_000,
  maxSourceLength: 50_000,
  // 前导重放需要容纳较大的字符串表（sojson 约 100 KB）。
  maxReplaySourceLength: 262_144,
  maxReplayExecutions: 48,
  maxReplayTotalBytes: 8 * 1024 * 1024,
  // 直接解码器同样必须有预算：否则不可信输入可以用无限个独立解码函数
  // 驱动宿主创建无限个 VM 并无界占用 CPU。
  maxDirectExecutions: 64,
  maxDirectTotalBytes: 4 * 1024 * 1024,
  // verified clean 会强制为 true：普通解码器也在两个全新 VM 中各执行一次。
  doubleRunDirect: false,
};

const SANDBOX_FILENAME = "https://example.com/";

/**
 * atob / btoa 的 guest 内实现。
 *
 * 之前这两个函数桥接到宿主 `globalThis.atob`：宿主抛出的 Error 会带宿主
 * 绝对路径与模块栈，guest 可以经 `--sandbox` 输出读到它们。纯 JS 实现
 * 同时在 guest 内完成，既不移交宿主异常，也不依赖宿主行为。
 */
const SANDBOX_BASE64_SOURCE = String.raw`
(function () {
  "use strict";
  var BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

  function btoa(input) {
    var text = String(input);
    var output = "";
    for (var i = 0; i < text.length; i += 3) {
      var c1 = text.charCodeAt(i);
      var c2 = i + 1 < text.length ? text.charCodeAt(i + 1) : NaN;
      var c3 = i + 2 < text.length ? text.charCodeAt(i + 2) : NaN;
      if (c1 > 255 || c2 > 255 || c3 > 255) {
        throw new Error("InvalidCharacterError: The string to be encoded contains characters outside of the Latin1 range.");
      }
      output += BASE64.charAt(c1 >> 2);
      output += BASE64.charAt(((c1 & 3) << 4) | (isNaN(c2) ? 0 : c2 >> 4));
      output += isNaN(c2) ? "=" : BASE64.charAt(((c2 & 15) << 2) | (isNaN(c3) ? 0 : c3 >> 6));
      output += isNaN(c3) ? "=" : BASE64.charAt(c3 & 63);
    }
    return output;
  }

  function atob(input) {
    var text = String(input).replace(/[\t\n\f\r ]/g, "");
    if (text.length % 4 === 1) {
      throw new Error("InvalidCharacterError: The string to be decoded is not correctly encoded.");
    }
    while (text.length % 4 !== 0) text += "=";
    var output = "";
    for (var i = 0; i < text.length; i += 4) {
      var a = BASE64.indexOf(text.charAt(i));
      var b = BASE64.indexOf(text.charAt(i + 1));
      var c = text.charAt(i + 2) === "=" ? -1 : BASE64.indexOf(text.charAt(i + 2));
      var d = text.charAt(i + 3) === "=" ? -1 : BASE64.indexOf(text.charAt(i + 3));
      if (a < 0 || b < 0 || (text.charAt(i + 2) !== "=" && c < 0) || (text.charAt(i + 3) !== "=" && d < 0)) {
        throw new Error("InvalidCharacterError: The string to be decoded is not correctly encoded.");
      }
      output += String.fromCharCode((a << 2) | (b >> 4));
      if (c >= 0) output += String.fromCharCode(((b & 15) << 4) | (c >> 2));
      if (d >= 0) output += String.fromCharCode(((c & 3) << 6) | d);
    }
    return output;
  }

  Object.defineProperty(globalThis, "btoa", {
    value: btoa, writable: true, enumerable: true, configurable: true
  });
  Object.defineProperty(globalThis, "atob", {
    value: atob, writable: true, enumerable: true, configurable: true
  });
})();
`;

/**
 * 解码沙箱的最小去特征引导。
 *
 * 不注入完整浏览器环境（解码器只需要内建对象与 atob/btoa），但清理
 * QuickJS 专有全局、native 源码格式与错误栈，避免解码器通过 `typeof`
 * 或 `Function.prototype.toString` 识别解释器。
 */
const SANDBOX_STEALTH_SOURCE = String.raw`
(function () {
  "use strict";
  var originalToString = Function.prototype.toString;
  var QUICKJS_NATIVE = /^function(?: [^()]*)?\(\) \{\n    \[native code\]\n\}$/;
  var V8_NATIVE = /^function(?: [^()]*)?\(\) \{ \[native code\] \}$/;

  function nativeName(fn) {
    var name = "";
    try {
      name = typeof fn.name === "string" ? fn.name : "";
    } catch (error) {
      return "";
    }
    return /^bound /.test(name) ? "" : name;
  }

  function normalizedToString() {
    var fn = this;
    if (typeof fn !== "function") return originalToString.call(fn);
    var source = "";
    try {
      source = originalToString.call(fn);
    } catch (error) {
      source = "";
    }
    if (
      QUICKJS_NATIVE.test(source) ||
      V8_NATIVE.test(source)
    ) {
      return "function " + nativeName(fn) + "() { [native code] }";
    }
    return source;
  }

  Object.defineProperty(Function.prototype, "toString", {
    value: normalizedToString,
    writable: true,
    enumerable: false,
    configurable: true
  });
  Object.defineProperty(normalizedToString, "name", {
    value: "toString",
    configurable: true
  });

  var forbidden = /(?:__cj_|cj-sandbox|node:|quickjs|file:|\/Users\/|\/home\/|internal\/)/i;

  function normalizeStack(error, raw) {
    if (typeof raw !== "string" || raw.length === 0) return raw;
    var header = "Error";
    var message = "";
    try {
      header = String(error.name || "Error");
    } catch (ignored) {
      void ignored;
    }
    try {
      message = String(error.message || "");
    } catch (ignoredMessage) {
      void ignoredMessage;
    }
    var lines = raw.split("\n");
    var frames = [];
    for (var index = 0; index < lines.length; index++) {
      var named = /^\s*at (.+?) \((.+?):(\d+):(\d+)\)\s*$/.exec(lines[index]);
      var frameName = "";
      var location = "";
      if (named) {
        frameName = named[1];
        location = named[2] + ":" + named[3] + ":" + named[4];
      } else {
        var bare = /^\s*at (.+?):(\d+):(\d+)\s*$/.exec(lines[index]);
        if (!bare) continue;
        location = bare[1] + ":" + bare[2] + ":" + bare[3];
      }
      if (forbidden.test(location)) continue;
      if (frameName === "<anonymous>" || frameName === "<eval>") {
        frames.push("    at " + location);
      } else {
        frames.push("    at " + frameName + " (" + location + ")");
      }
    }
    var text = message ? header + ": " + message : header;
    return frames.length > 0 ? text + "\n" + frames.join("\n") : text;
  }

  var stackDescriptor = Object.getOwnPropertyDescriptor(Error.prototype, "stack");
  if (stackDescriptor && typeof stackDescriptor.get === "function") {
    Object.defineProperty(Error.prototype, "stack", {
      get: function () {
        return normalizeStack(this, stackDescriptor.get.call(this));
      },
      set: stackDescriptor.set,
      enumerable: false,
      configurable: true
    });
  }

  var removed = [
    "InternalError",
    "SuppressedError",
    "DisposableStack",
    "AsyncDisposableStack",
    "Float16Array",
    "Iterator",
    "SharedArrayBuffer",
    "Atomics",
    "captureStackTrace",
    "prepareStackTrace"
  ];

  for (var i = 0; i < removed.length; i++) {
    var name = removed[i];
    try {
      if (name === "captureStackTrace" || name === "prepareStackTrace") {
        delete Error[name];
      } else {
        delete globalThis[name];
      }
    } catch (error) {
      void error;
    }
  }
})();
`;

export { loadQuickJSWasm };

/**
 * 创建一个受资源限制的 QuickJS 沙箱。
 *
 * `quickjs-wasi` 的 VM 创建是异步的，而 Babel pass 是同步的；因此执行被
 * 拆成两步：
 *
 * 1. `prepare(sources)`：异步为每个候选源码创建独立 VM 并执行；
 * 2. `prepareReplays(sources)`：同一源码在两个全新 VM 中各执行一次，只有
 *    两次结果完全一致（`Object.is`）才接受；任一失败 / 超时 / 非原始值 /
 *    结果不一致都缓存为拒绝；
 * 3. `evaluate(source)`：同步读取预计算结果。
 *
 * 每次执行都使用独立的 VM，只暴露标准 JS 内建对象以及最小化的
 * atob / btoa；没有网络、文件、定时器、process 等宿主能力。
 *
 * @param {object} [options]
 * @returns {Promise<{
 *   limits: object,
 *   prepare(sources: Iterable<string>): Promise<void>,
 *   prepareReplays(sources: Iterable<string>): Promise<void>,
 *   evaluate(source: string): { ok: boolean, value?: unknown, error?: object },
 * }>}
 */
export async function createQuickJSSandbox(options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...options };
  const cache = new Map();
  let replayExecutions = 0;
  let replayBytes = 0;
  const stats = {
    direct: {
      sources: 0,
      executions: 0,
      bytes: 0,
      failed: 0,
      refused: 0,
    },
    replay: { sources: 0, executions: 0, bytes: 0, failed: 0, refused: 0 },
    doubleRun: { checked: 0, agreed: 0, mismatched: 0, failed: 0 },
  };

  return {
    limits,

    /** 执行证据快照：源码数 / 执行次数 / 字节数 / 双跑一致性 / 预算。 */
    stats() {
      return {
        direct: { ...stats.direct },
        replay: { ...stats.replay },
        doubleRun: { ...stats.doubleRun },
        limits: {
          timeoutMs: limits.timeoutMs,
          memoryLimitBytes: limits.memoryLimitBytes,
          maxStackSizeBytes: limits.maxStackSizeBytes,
          maxStringLength: limits.maxStringLength,
          maxSourceLength: limits.maxSourceLength,
          maxReplaySourceLength: limits.maxReplaySourceLength,
          maxReplayExecutions: limits.maxReplayExecutions,
          maxReplayTotalBytes: limits.maxReplayTotalBytes,
          maxDirectExecutions: limits.maxDirectExecutions,
          maxDirectTotalBytes: limits.maxDirectTotalBytes,
          doubleRunDirect: limits.doubleRunDirect === true,
        },
      };
    },

    async prepare(sources) {
      for (const source of new Set(sources)) {
        if (cache.has(source)) {
          continue;
        }

        const sourceLength = typeof source === "string" ? source.length : 0;
        const runsPerSource = limits.doubleRunDirect === true ? 2 : 1;

        if (
          stats.direct.executions + runsPerSource >
            limits.maxDirectExecutions ||
          stats.direct.bytes + sourceLength * runsPerSource >
            limits.maxDirectTotalBytes
        ) {
          stats.direct.refused += 1;
          cache.set(source, failure("direct decoder budget exceeded"));
          continue;
        }

        stats.direct.sources += 1;
        stats.direct.executions += 1;
        stats.direct.bytes += sourceLength;

        const outcome = await evaluate(limits, source);

        if (!outcome.ok) {
          stats.direct.failed += 1;
          cache.set(source, outcome);
          continue;
        }

        if (limits.doubleRunDirect !== true) {
          cache.set(source, outcome);
          continue;
        }

        // verified clean：普通解码器也要在两个全新 VM 中各执行一次。
        stats.direct.executions += 1;
        stats.direct.bytes += sourceLength;

        const second = await evaluate(limits, source);

        stats.doubleRun.checked += 1;

        if (second.ok && Object.is(second.value, outcome.value)) {
          stats.doubleRun.agreed += 1;
          cache.set(source, outcome);
        } else {
          if (second.ok) {
            stats.doubleRun.mismatched += 1;
          } else {
            stats.doubleRun.failed += 1;
          }

          cache.set(source, failure("nondeterministic direct decoder"));
        }
      }
    },

    async prepareReplays(sources) {
      for (const source of new Set(sources)) {
        if (cache.has(source)) {
          continue;
        }

        stats.replay.sources += 1;

        const budget = replayBudget(
          limits,
          source,
          replayExecutions,
          replayBytes
        );

        if (!budget.ok) {
          stats.replay.refused += 1;
          cache.set(source, failure(budget.message));
          continue;
        }

        const first = await evaluate(
          limits,
          source,
          limits.maxReplaySourceLength
        );

        replayExecutions += 1;
        replayBytes += source.length;
        stats.replay.executions += 1;
        stats.replay.bytes += source.length;

        if (!first.ok) {
          stats.replay.failed += 1;
          cache.set(source, first);
          continue;
        }

        const second = await evaluate(
          limits,
          source,
          limits.maxReplaySourceLength
        );

        replayExecutions += 1;
        replayBytes += source.length;
        stats.replay.executions += 1;
        stats.replay.bytes += source.length;
        stats.doubleRun.checked += 1;

        if (second.ok && Object.is(second.value, first.value)) {
          stats.doubleRun.agreed += 1;
          cache.set(source, first);
        } else {
          if (second.ok) {
            stats.doubleRun.mismatched += 1;
          } else {
            stats.doubleRun.failed += 1;
          }

          cache.set(source, failure("nondeterministic replay"));
        }
      }
    },

    evaluate(source) {
      return cache.get(source) ?? failure("sandbox result not prepared");
    },
  };
}

function replayBudget(limits, source, executions, bytes) {
  if (typeof source !== "string") {
    return { ok: false, message: "invalid source" };
  }

  if (source.length > limits.maxReplaySourceLength) {
    return { ok: false, message: "replay source too large" };
  }

  if (executions + 2 > limits.maxReplayExecutions) {
    return { ok: false, message: "replay execution budget exceeded" };
  }

  if (bytes + source.length * 2 > limits.maxReplayTotalBytes) {
    return { ok: false, message: "replay byte budget exceeded" };
  }

  return { ok: true, message: null };
}

async function evaluate(
  limits,
  source,
  maxSourceLength = limits.maxSourceLength
) {
  if (typeof source !== "string") {
    return failure("invalid source");
  }

  if (source.length > maxSourceLength) {
    return failure("source too large");
  }

  const state = {
    ticks: 0,
    maxTicks: Math.max(1, Math.ceil(limits.timeoutMs * INTERRUPT_TICKS_PER_MS)),
  };
  let vm = null;

  try {
    vm = await createQuickJSVM({
      memoryLimit: limits.memoryLimitBytes,
      maxStackSize: limits.maxStackSizeBytes,
      interruptHandler: () => {
        state.ticks += 1;

        return state.ticks > state.maxTicks;
      },
    });

    const base64 = vm.evalCode(SANDBOX_BASE64_SOURCE, SANDBOX_FILENAME);
    base64.dispose();

    const stealth = vm.evalCode(SANDBOX_STEALTH_SOURCE, SANDBOX_FILENAME);
    stealth.dispose();

    const result = vm.evalCode(source, SANDBOX_FILENAME);
    const value = safeDump(vm, result);
    result.dispose();

    if (!isPrimitive(value)) {
      return failure("non-primitive result");
    }

    if (typeof value === "string" && value.length > limits.maxStringLength) {
      return failure("string result too long");
    }

    return { ok: true, value };
  } catch (error) {
    const message = error?.message ?? String(error);

    try {
      error?.dispose?.();
    } catch (disposeError) {
      void disposeError;
    }

    return failure(message);
  } finally {
    vm?.dispose();
  }
}

function safeDump(vm, handle) {
  try {
    return vm.dump(handle);
  } catch {
    return { name: "Error", message: "unable to dump value" };
  }
}

function isPrimitive(value) {
  return (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  );
}

function failure(message) {
  return { ok: false, error: { name: "SandboxError", message } };
}
