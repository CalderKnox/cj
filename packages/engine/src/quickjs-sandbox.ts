import type { JSValueHandle, QuickJS } from "quickjs-wasi";

import {
  MAX_LIMIT_VALUES,
  createInterruptBudget,
  normalizePositiveLimitNumber,
} from "./runtime/limits.js";
import { createQuickJSVM, loadQuickJSWasm } from "./runtime/quickjs-wasi.js";
import { maxBigIntBitsFor, sanitizeMessage } from "./runtime/result.js";

const DEFAULT_LIMITS: Readonly<QuickJSSandboxLimits> = Object.freeze({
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
});

const SANDBOX_FILENAME = "https://example.com/";

/** Limits enforced by the decoder sandbox. */
export interface QuickJSSandboxLimits {
  timeoutMs: number;
  memoryLimitBytes: number;
  maxStackSizeBytes: number;
  maxStringLength: number;
  maxSourceLength: number;
  maxReplaySourceLength: number;
  maxReplayExecutions: number;
  maxReplayTotalBytes: number;
  maxDirectExecutions: number;
  maxDirectTotalBytes: number;
  doubleRunDirect: boolean;
}

const QUICKJS_NUMERIC_LIMIT_KEYS = Object.freeze([
  "timeoutMs",
  "memoryLimitBytes",
  "maxStackSizeBytes",
  "maxStringLength",
  "maxSourceLength",
  "maxReplaySourceLength",
  "maxReplayExecutions",
  "maxReplayTotalBytes",
  "maxDirectExecutions",
  "maxDirectTotalBytes",
] as const);

const QUICKJS_OPTION_KEYS = new Set<string>([
  ...QUICKJS_NUMERIC_LIMIT_KEYS,
  "doubleRunDirect",
]);

const QUICKJS_LIMIT_MAXIMA: Readonly<
  Record<(typeof QUICKJS_NUMERIC_LIMIT_KEYS)[number], number>
> = Object.freeze({
  timeoutMs: MAX_LIMIT_VALUES.timeoutMs,
  memoryLimitBytes: MAX_LIMIT_VALUES.memoryLimitBytes,
  maxStackSizeBytes: MAX_LIMIT_VALUES.maxStackSizeBytes,
  maxStringLength: MAX_LIMIT_VALUES.maxStringLength,
  maxSourceLength: MAX_LIMIT_VALUES.maxSourceLength,
  maxReplaySourceLength: MAX_LIMIT_VALUES.maxSourceLength,
  maxReplayExecutions: 100_000,
  maxReplayTotalBytes: 268_435_456,
  maxDirectExecutions: 100_000,
  maxDirectTotalBytes: 268_435_456,
});

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- sandbox options are validated at this boundary
function normalizeQuickJSLimits(options: unknown) {
  if (options === undefined) {
    return DEFAULT_LIMITS;
  }

  if (
    typeof options !== "object" ||
    options === null ||
    Array.isArray(options)
  ) {
    throw new TypeError("sandbox options must be an object");
  }

  const prototype = Object.getPrototypeOf(options);

  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("sandbox options must be a plain object");
  }

  const keys = Reflect.ownKeys(options);

  for (const key of keys) {
    if (typeof key !== "string" || !QUICKJS_OPTION_KEYS.has(key)) {
      throw new TypeError(`unknown sandbox option: ${String(key)}`);
    }

    const descriptor = Object.getOwnPropertyDescriptor(options, key);

    if (!descriptor || !("value" in descriptor)) {
      throw new TypeError(`invalid sandbox option: ${key}`);
    }
  }

  const limits: QuickJSSandboxLimits = { ...DEFAULT_LIMITS };

  for (const key of QUICKJS_NUMERIC_LIMIT_KEYS) {
    const descriptor = Object.getOwnPropertyDescriptor(options, key);

    if (
      !descriptor ||
      !("value" in descriptor) ||
      descriptor.value === undefined
    ) {
      continue;
    }

    limits[key] = normalizePositiveLimitNumber(
      descriptor.value,
      key,
      QUICKJS_LIMIT_MAXIMA[key]
    );
  }

  const doubleRun = Object.getOwnPropertyDescriptor(options, "doubleRunDirect");

  if (doubleRun && "value" in doubleRun && doubleRun.value !== undefined) {
    if (typeof doubleRun.value !== "boolean") {
      throw new TypeError("limits.doubleRunDirect must be a boolean");
    }

    limits.doubleRunDirect = doubleRun.value;
  }

  return Object.freeze(limits);
}

/** Primitive values accepted as sandbox observations. */
export type SandboxPrimitive =
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined;

/** Successful synchronous sandbox lookup. */
export interface SandboxSuccess {
  readonly ok: true;
  readonly value: SandboxPrimitive;
}

/** Fail-closed sandbox refusal. */
export interface SandboxFailure {
  readonly ok: false;
  readonly error: {
    readonly name: "SandboxError";
    readonly message: string;
  };
}

/** Synchronous sandbox lookup result. */
export type SandboxOutcome = SandboxSuccess | SandboxFailure;

interface SandboxCounter {
  sources: number;
  executions: number;
  bytes: number;
  failed: number;
  refused: number;
}

/** Accumulated deterministic execution evidence. */
export interface QuickJSSandboxStats {
  readonly direct: SandboxCounter;
  readonly replay: SandboxCounter;
  readonly doubleRun: {
    readonly checked: number;
    readonly agreed: number;
    readonly mismatched: number;
    readonly failed: number;
  };
  readonly limits: QuickJSSandboxLimits;
}

/** Async preparation / synchronous lookup sandbox surface. */
export interface QuickJSSandbox {
  readonly limits: QuickJSSandboxLimits;
  readonly stats: () => QuickJSSandboxStats;
  readonly prepare: (sources: Iterable<string>) => Promise<void>;
  readonly prepareReplays: (sources: Iterable<string>) => Promise<void>;
  readonly evaluate: (source: string) => SandboxOutcome;
}

interface MutableSandboxStats {
  readonly direct: SandboxCounter;
  readonly replay: SandboxCounter;
  readonly doubleRun: {
    checked: number;
    agreed: number;
    mismatched: number;
    failed: number;
  };
}

interface ReplayBudgetSuccess {
  readonly ok: true;
  readonly message: null;
}

interface ReplayBudgetFailure {
  readonly ok: false;
  readonly message: string;
}

type ReplayBudget = ReplayBudgetSuccess | ReplayBudgetFailure;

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

const SANDBOX_SETUP_PROBE_SOURCE = String.raw`
(function () {
  if (typeof atob !== "function" || typeof btoa !== "function") return "missing-codec";
  try {
    if (atob("aGVsbG8=") !== "hello" || btoa("hello") !== "aGVsbG8=") return "invalid-codec";
  } catch (error) {
    return "invalid-codec";
  }
  if (typeof Function.prototype.toString !== "function") return "missing-stealth";
  if (typeof InternalError !== "undefined") return "stealth-leak";
  if (typeof Error.prepareStackTrace !== "undefined") return "stealth-leak";
  return "ok";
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
type CreateQuickJSSandbox = (
  options?: Partial<QuickJSSandboxLimits>
) => Promise<QuickJSSandbox>;

interface CachedSandboxOutcome {
  readonly outcome: SandboxOutcome;
  readonly replayOwned: boolean;
  readonly bytes: number;
}

const MAX_SANDBOX_CACHE_ENTRIES = 4096;
const MAX_SANDBOX_CACHE_BYTES = 128 * 1024 * 1024;

function bigintStorageBytes(value: bigint) {
  const magnitude = value < 0n ? -value : value;

  return Math.max(1, Math.ceil(magnitude.toString(16).length / 2));
}

function outcomeStorageSize(outcome: SandboxOutcome) {
  if (outcome.ok) {
    if (typeof outcome.value === "string") {
      return outcome.value.length;
    }

    return typeof outcome.value === "bigint"
      ? bigintStorageBytes(outcome.value)
      : 0;
  }

  return outcome.error.message.length;
}

function createOutcomeCache(
  limits: QuickJSSandboxLimits,
  isSourceInflight: (source: string) => boolean
) {
  const cache = new Map<string, CachedSandboxOutcome>();
  const cacheEntryLimit = Math.max(
    1,
    Math.min(
      MAX_SANDBOX_CACHE_ENTRIES,
      limits.maxDirectExecutions + limits.maxReplayExecutions
    )
  );
  const cacheByteLimit = Math.max(
    1,
    Math.min(
      MAX_SANDBOX_CACHE_BYTES,
      limits.maxDirectTotalBytes + limits.maxReplayTotalBytes
    )
  );
  let cacheBytes = 0;
  const removeCachedOutcome = (source: string) => {
    const existing = cache.get(source);

    if (!existing) {
      return;
    }

    cache.delete(source);
    cacheBytes = Math.max(0, cacheBytes - existing.bytes);
  };
  const evictForCache = (replacingSource: string, requiredBytes: number) => {
    for (;;) {
      const hasReplacing = cache.has(replacingSource);
      const replacingBytes = hasReplacing
        ? (cache.get(replacingSource)?.bytes ?? 0)
        : 0;
      const effectiveEntries = cache.size - (hasReplacing ? 1 : 0) + 1;
      const effectiveBytes = cacheBytes - replacingBytes + requiredBytes;

      if (
        effectiveEntries <= cacheEntryLimit &&
        effectiveBytes <= cacheByteLimit
      ) {
        return true;
      }

      let victim: string | null = null;

      for (const key of cache.keys()) {
        if (key === replacingSource) {
          continue;
        }

        const entry = cache.get(key);

        if (!isSourceInflight(key) && entry?.replayOwned !== true) {
          victim = key;
          break;
        }
      }

      if (victim === null) {
        for (const key of cache.keys()) {
          if (key !== replacingSource && !isSourceInflight(key)) {
            victim = key;
            break;
          }
        }
      }

      if (victim === null) {
        return false;
      }

      removeCachedOutcome(victim);
    }
  };
  const storeCachedOutcome = (
    source: string,
    outcome: SandboxOutcome,
    replayOwned = false
  ) => {
    if (typeof source !== "string") {
      return;
    }

    const existing = cache.get(source);

    if (existing?.replayOwned === true && !replayOwned) {
      return;
    }

    const owned = replayOwned || existing?.replayOwned === true;
    let storedOutcome = outcome;
    let bytes = source.length + outcomeStorageSize(storedOutcome);

    if (bytes > cacheByteLimit) {
      storedOutcome = failure("result too large");
      bytes = source.length + outcomeStorageSize(storedOutcome);
    }

    if (bytes > cacheByteLimit || !evictForCache(source, bytes)) {
      storedOutcome = failure("result too large");
      bytes = source.length + outcomeStorageSize(storedOutcome);

      if (bytes > cacheByteLimit || !evictForCache(source, bytes)) {
        return;
      }
    }

    removeCachedOutcome(source);
    cache.set(source, {
      outcome: storedOutcome,
      replayOwned: owned,
      bytes,
    });
    cacheBytes += bytes;
  };
  const cacheOutcome = (source: string, outcome: SandboxOutcome) => {
    storeCachedOutcome(source, outcome, false);
  };

  return { cache, storeCachedOutcome, cacheOutcome };
}

/** Create one bounded QuickJS sandbox with asynchronous preparation. */
export const createQuickJSSandbox: CreateQuickJSSandbox = async (
  options = {}
) => {
  const limits = normalizeQuickJSLimits(options);
  const inflightDirect = new Map<string, Promise<void>>();
  const inflightReplay = new Map<string, Promise<void>>();
  const { cache, storeCachedOutcome, cacheOutcome } = createOutcomeCache(
    limits,
    (source) => inflightDirect.has(source) || inflightReplay.has(source)
  );
  let replayExecutions = 0;
  let replayBytes = 0;
  let reservedDirectExecutions = 0;
  let reservedDirectBytes = 0;
  let reservedReplayExecutions = 0;
  let reservedReplayBytes = 0;
  const pendingFailure = () => failure("sandbox result pending");
  const track = (
    map: Map<string, Promise<void>>,
    source: string,
    operation: () => Promise<void>
  ) => {
    const promise = operation().finally(() => {
      if (map.get(source) === promise) {
        map.delete(source);
      }
    });

    map.set(source, promise);

    return promise;
  };
  const stats: MutableSandboxStats = {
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

  const runDirect = async (source: string) => {
    const sourceLength = typeof source === "string" ? source.length : 0;
    const runsPerSource = limits.doubleRunDirect === true ? 2 : 1;

    if (
      stats.direct.executions + reservedDirectExecutions + runsPerSource >
        limits.maxDirectExecutions ||
      stats.direct.bytes + reservedDirectBytes + sourceLength * runsPerSource >
        limits.maxDirectTotalBytes
    ) {
      stats.direct.refused += 1;
      cacheOutcome(source, failure("direct decoder budget exceeded"));
      return;
    }

    storeCachedOutcome(source, pendingFailure());
    reservedDirectExecutions += runsPerSource;
    reservedDirectBytes += sourceLength * runsPerSource;
    let pendingReserved = runsPerSource;

    try {
      pendingReserved -= 1;
      reservedDirectExecutions -= 1;
      reservedDirectBytes -= sourceLength;
      stats.direct.sources += 1;
      stats.direct.executions += 1;
      stats.direct.bytes += sourceLength;

      const outcome = await evaluate(limits, source);

      if (!outcome.ok) {
        stats.direct.failed += 1;
        cacheOutcome(source, outcome);
        return;
      }

      if (limits.doubleRunDirect !== true) {
        cacheOutcome(source, outcome);
        return;
      }

      // verified clean：普通解码器也要在两个全新 VM 中各执行一次。
      pendingReserved -= 1;
      reservedDirectExecutions -= 1;
      reservedDirectBytes -= sourceLength;
      stats.direct.executions += 1;
      stats.direct.bytes += sourceLength;

      const second = await evaluate(limits, source);

      stats.doubleRun.checked += 1;

      if (second.ok && Object.is(second.value, outcome.value)) {
        stats.doubleRun.agreed += 1;
        cacheOutcome(source, outcome);
      } else {
        if (second.ok) {
          stats.doubleRun.mismatched += 1;
        } else {
          stats.doubleRun.failed += 1;
        }

        cacheOutcome(source, failure("nondeterministic direct decoder"));
      }
    } finally {
      reservedDirectExecutions -= pendingReserved;
      reservedDirectBytes -= sourceLength * pendingReserved;
      const pendingReplay = inflightReplay.get(source);

      if (pendingReplay) {
        try {
          await pendingReplay;
        } catch (error) {
          void error;
        }
      }
    }
  };

  const runReplay = async (source: string) => {
    // A replay request owns the cache entry and its verdict.
    storeCachedOutcome(source, pendingFailure(), true);
    stats.replay.sources += 1;

    const budget = replayBudget(
      limits,
      source,
      replayExecutions + reservedReplayExecutions,
      replayBytes + reservedReplayBytes
    );

    if (!budget.ok) {
      stats.replay.refused += 1;
      storeCachedOutcome(source, failure(budget.message), true);
      return;
    }
    const sourceLength = source.length;
    reservedReplayExecutions += 2;
    reservedReplayBytes += sourceLength * 2;
    let pendingReserved = 2;

    try {
      pendingReserved -= 1;
      reservedReplayExecutions -= 1;
      reservedReplayBytes -= sourceLength;
      replayExecutions += 1;
      replayBytes += sourceLength;
      stats.replay.executions += 1;
      stats.replay.bytes += sourceLength;

      const first = await evaluate(
        limits,
        source,
        limits.maxReplaySourceLength
      );

      if (!first.ok) {
        stats.replay.failed += 1;
        storeCachedOutcome(source, first, true);
        return;
      }

      pendingReserved -= 1;
      reservedReplayExecutions -= 1;
      reservedReplayBytes -= sourceLength;
      replayExecutions += 1;
      replayBytes += sourceLength;
      stats.replay.executions += 1;
      stats.replay.bytes += sourceLength;

      const second = await evaluate(
        limits,
        source,
        limits.maxReplaySourceLength
      );

      stats.doubleRun.checked += 1;

      if (second.ok && Object.is(second.value, first.value)) {
        stats.doubleRun.agreed += 1;
        storeCachedOutcome(source, first, true);
      } else {
        if (second.ok) {
          stats.doubleRun.mismatched += 1;
        } else {
          stats.doubleRun.failed += 1;
        }

        storeCachedOutcome(source, failure("nondeterministic replay"), true);
      }
    } finally {
      reservedReplayExecutions -= pendingReserved;
      reservedReplayBytes -= sourceLength * pendingReserved;
    }
  };

  return {
    limits,

    /** 执行证据快照：源码数 / 执行次数 / 字节数 / 双跑一致性 / 预算。 */
    stats() {
      return Object.freeze({
        direct: Object.freeze({ ...stats.direct }),
        replay: Object.freeze({ ...stats.replay }),
        doubleRun: Object.freeze({ ...stats.doubleRun }),
        limits: Object.freeze({ ...limits }),
      });
    },

    async prepare(sources: Iterable<string>) {
      for (const source of new Set(sources)) {
        const pendingReplay = inflightReplay.get(source);

        if (pendingReplay) {
          await pendingReplay;
          continue;
        }

        if (cache.get(source)?.replayOwned === true) {
          continue;
        }

        const pendingDirect = inflightDirect.get(source);

        if (pendingDirect) {
          await pendingDirect;
          continue;
        }

        if (cache.has(source)) {
          continue;
        }

        await track(inflightDirect, source, () => runDirect(source));
      }
    },

    async prepareReplays(sources: Iterable<string>) {
      for (const source of new Set(sources)) {
        const pendingReplay = inflightReplay.get(source);

        if (pendingReplay) {
          await pendingReplay;
          continue;
        }

        if (cache.get(source)?.replayOwned === true) {
          continue;
        }

        await track(inflightReplay, source, () => runReplay(source));
      }
    },

    evaluate(source: string) {
      return (
        cache.get(source)?.outcome ?? failure("sandbox result not prepared")
      );
    },
  };
};

type ReplayBudgetOf = (
  limits: QuickJSSandboxLimits,
  source: string,
  executions: number,
  bytes: number
) => ReplayBudget;

const replayBudget: ReplayBudgetOf = (limits, source, executions, bytes) => {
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
};

type Evaluate = (
  limits: QuickJSSandboxLimits,
  source: string,
  maxSourceLength?: number
) => Promise<SandboxOutcome>;

function evaluateSetupScript(vm: QuickJS, source: string, expected?: string) {
  const result = vm.evalCode(source, SANDBOX_FILENAME);
  let value;

  try {
    value = readPrimitive(result);
  } finally {
    result.dispose();
  }

  if (expected === undefined) {
    if (value !== undefined) {
      throw new Error("sandbox setup failed");
    }

    return;
  }

  if (value !== expected) {
    throw new Error("sandbox setup verification failed");
  }
}

const evaluate: Evaluate = async (
  limits,
  source,
  maxSourceLength = limits.maxSourceLength
) => {
  if (typeof source !== "string") {
    return failure("invalid source");
  }

  if (source.length > maxSourceLength) {
    return failure("source too large");
  }

  const state = createInterruptBudget(limits.timeoutMs);
  let vm: QuickJS | null = null;

  try {
    vm = await createQuickJSVM({
      memoryLimit: limits.memoryLimitBytes,
      maxStackSize: limits.maxStackSizeBytes,
      // Decoder results must not depend on the host machine's timezone.
      timezoneOffset: 0,
      interruptHandler: () => {
        state.ticks += 1;

        return state.ticks > state.maxTicks;
      },
    });

    evaluateSetupScript(vm, SANDBOX_BASE64_SOURCE);
    evaluateSetupScript(vm, SANDBOX_STEALTH_SOURCE);
    evaluateSetupScript(vm, SANDBOX_SETUP_PROBE_SOURCE, "ok");

    const result = vm.evalCode(source, SANDBOX_FILENAME);
    let value;

    try {
      value = readPrimitive(result, maxBigIntBitsFor(limits.maxStringLength));
    } finally {
      result.dispose();
    }

    if (value === UNSUPPORTED_DUMP) {
      return failure("non-primitive result");
    }

    if (typeof value === "string" && value.length > limits.maxStringLength) {
      return failure("string result too long");
    }

    return { ok: true, value };
  } catch (error) {
    disposeThrown(error);

    return failure(
      sanitizeMessage(errorMessage(error), limits.maxStringLength)
    );
  } finally {
    vm?.dispose();
  }
};

interface ErrorLike {
  readonly message?: unknown;
  readonly dispose?: () => void;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function isErrorLike(error: unknown): error is ErrorLike {
  return typeof error === "object" && error !== null;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorMessage(error: unknown) {
  if (isErrorLike(error)) {
    try {
      if (typeof error.message === "string") {
        return error.message;
      }
    } catch (messageError) {
      void messageError;
    }
  }

  try {
    return String(error);
  } catch (stringError) {
    void stringError;

    return "sandbox execution failed";
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function disposeThrown(error: unknown) {
  if (!isErrorLike(error)) {
    return;
  }

  try {
    if (typeof error.dispose === "function") {
      error.dispose();
    }
  } catch {
    // Disposal failures must not replace the actionable execution error.
  }
}

const UNSUPPORTED_DUMP = Symbol("unsupported-dump");

// oxlint-disable-next-line sonarjs/no-inconsistent-returns -- undefined is a valid primitive result
function readPrimitive(
  handle: JSValueHandle,
  maxBigIntBits: number | null = null
) {
  if (handle.disposed) {
    return UNSUPPORTED_DUMP;
  }

  if (handle.isUndefined) {
    return;
  }

  if (handle.isNull) {
    return null;
  }

  if (handle.isBool) {
    return handle.toBoolean();
  }

  if (handle.isNumber) {
    return handle.toNumber();
  }

  if (handle.isString) {
    return handle.toString();
  }

  if (handle.isBigInt) {
    const value = handle.toBigInt();

    if (maxBigIntBits !== null && bigintExceedsBits(value, maxBigIntBits)) {
      throw new Error("bigint result too large");
    }

    return value;
  }

  return UNSUPPORTED_DUMP;
}

function bigintExceedsBits(value: bigint, bits: number) {
  const limit = 1n << BigInt(Math.max(1, bits));

  return value >= limit || value <= -limit;
}

const failure: (message: string) => SandboxFailure = (message) => {
  return { ok: false, error: { name: "SandboxError", message } };
};
