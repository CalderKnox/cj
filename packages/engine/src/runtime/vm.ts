/* oxlint-disable sonarjs/code-eval -- vm adapter intentionally executes sandboxed guest source under explicit timeout/context controls */
import process from "node:process";
import { types } from "node:util";
import { promiseHooks } from "node:v8";
import vm from "node:vm";
import type { Context } from "node:vm";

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
import { normalizeLimits } from "./limits.js";
import type { RuntimeLimits } from "./limits.js";
import {
  normalizeAdvanceMs,
  normalizeDrainPayload,
  normalizeDrainRequest,
  normalizeLogs,
  normalizeResultPayload,
} from "./normalize.js";
import {
  boundThrownDescription,
  buildFailure,
  describeThrown,
  isVmTimeout,
} from "./result.js";
import type { ThrownDescription } from "./result.js";

let callSequence = 0;

/**
 * guest 异步错误的进程级护栏。
 *
 * Node `vm` 的 guest 异步错误通过当前 tick 末尾的
 * `uncaughtException` / `unhandledRejection` 暴露；护栏只在有存活 sandbox
 * 时安装，按 realm 标记与已注册脚本 URL 归因到对应 sink，并在释放后保留
 * 一个 tick 以消费已排队事件。宿主错误不会被存活 sandbox 吸收或拆除护栏。
 */
interface AsyncGuardState {
  count: number;
  installed: boolean;
  removal: NodeJS.Immediate | null;
  sinks: VmAsyncSink[];
  markers: Map<GuestMarker, number>;
  stopPromiseTracking: (() => void) | null;
  activeSink: VmAsyncSink | null;
  sinkByPromise: WeakMap<object, VmAsyncSink>;
}

interface VmAsyncSink {
  readonly markers: readonly GuestMarker[];
  readonly errors: ThrownDescription[];
  dropped: number;
  hardTruncated: boolean;
}

const MAX_PROTOTYPE_WALK = 32;
const MAX_ASYNC_ERRORS = 100;
const MAX_ASYNC_FILENAME_CHARS = 4096;
const hostRethrows = new WeakSet<object>();

const asyncGuard: AsyncGuardState = {
  count: 0,
  installed: false,
  removal: null,
  sinks: [],
  markers: new Map(),
  stopPromiseTracking: null,
  activeSink: null,
  sinkByPromise: new WeakMap(),
};

// oxlint-disable-next-line anti-slop/no-object-parameters -- guest realm markers are opaque identity objects
function retainMarker(marker: GuestMarker) {
  asyncGuard.markers.set(marker, (asyncGuard.markers.get(marker) ?? 0) + 1);
}

function installPromiseTracking() {
  asyncGuard.activeSink = null;
  asyncGuard.sinkByPromise = new WeakMap();
  // v8 promise hooks observe creation without attaching Node async_hooks
  // symbol properties to promises; async_hooks resources would leak
  // `Symbol(async_id_symbol)` keys into guest-observable own symbols.
  // SAFETY: v8.promiseHooks.createHook returns a zero-argument stop function.
  const stop = promiseHooks.createHook({
    init(promise) {
      const sink = asyncGuard.activeSink;
      if (!sink) {
        return;
      }
      if (
        promise === null ||
        (typeof promise !== "object" && typeof promise !== "function")
      ) {
        return;
      }
      // SAFETY: real Promise resources are objects; the WeakMap key is used
      // only for identity lookup and never inspected.
      asyncGuard.sinkByPromise.set(promise, sink);
    },
  }) as () => void;
  asyncGuard.stopPromiseTracking = stop;
}

function uninstallPromiseTracking() {
  asyncGuard.activeSink = null;
  asyncGuard.sinkByPromise = new WeakMap();
  const stop = asyncGuard.stopPromiseTracking;
  asyncGuard.stopPromiseTracking = null;
  if (!stop) {
    return;
  }
  try {
    stop();
  } catch (error) {
    void error;
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Node exposes rejection promises as unknown
function trackedSinkForPromise(promise: unknown) {
  if (
    promise === null ||
    (typeof promise !== "object" && typeof promise !== "function")
  ) {
    return null;
  }
  // SAFETY: object-like values are valid WeakMap identity keys without
  // consulting guest getters or Proxy traps.
  return asyncGuard.sinkByPromise.get(promise) ?? null;
}

function runWithGuestSink<T>(sink: VmAsyncSink, run: () => T) {
  const previous = asyncGuard.activeSink;
  asyncGuard.activeSink = sink;
  try {
    return run();
  } finally {
    asyncGuard.activeSink = previous;
  }
}

function acquireAsyncGuard(markers: readonly GuestMarker[], sink: VmAsyncSink) {
  asyncGuard.count += 1;
  for (const marker of markers) {
    retainMarker(marker);
  }
  if (!asyncGuard.sinks.includes(sink)) {
    asyncGuard.sinks.push(sink);
  }
  if (asyncGuard.removal) {
    clearImmediate(asyncGuard.removal);
    asyncGuard.removal = null;
  }
  if (asyncGuard.installed) {
    return;
  }
  asyncGuard.installed = true;
  installPromiseTracking();
  process.on("unhandledRejection", handleUnhandledRejection);
  process.on("uncaughtException", handleUncaughtException);
}

function releaseAsyncGuard(markers: readonly GuestMarker[], sink: VmAsyncSink) {
  const sinkIndex = asyncGuard.sinks.indexOf(sink);
  if (sinkIndex >= 0) {
    asyncGuard.sinks.splice(sinkIndex, 1);
  }
  asyncGuard.count = Math.max(0, asyncGuard.count - 1);
  for (const marker of markers) {
    const remaining = (asyncGuard.markers.get(marker) ?? 0) - 1;
    asyncGuard.markers.set(marker, Math.max(0, remaining));
  }
  if (asyncGuard.count > 0 || asyncGuard.removal) {
    return;
  }
  asyncGuard.removal = setImmediate(() => {
    asyncGuard.removal = null;
    if (asyncGuard.count > 0 || !asyncGuard.installed) {
      return;
    }
    asyncGuard.installed = false;
    process.off("unhandledRejection", handleUnhandledRejection);
    process.off("uncaughtException", handleUncaughtException);
    uninstallPromiseTracking();
    asyncGuard.markers.clear();
    asyncGuard.sinks.length = 0;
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
  uninstallPromiseTracking();
  asyncGuard.markers.clear();
  asyncGuard.sinks.length = 0;
}

function hasOtherUncaughtExceptionListener() {
  return process
    .listeners("uncaughtException")
    .some((listener) => listener !== handleUncaughtException);
}

function rethrowHostError(error: Error) {
  if (asyncGuard.count === 0) {
    detachAsyncGuard();
  } else {
    hostRethrows.add(error);
  }
  process.nextTick(() => {
    throw error;
  });
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Node exposes rejection reasons and promises as unknown
function handleUnhandledRejection(reason: unknown, promise: unknown) {
  const trackedSink = trackedSinkForPromise(promise);
  if (!trackedSink && !isGuestRejection(reason, promise)) {
    rethrowHostError(toHostRejectionError(reason));
    return;
  }
  if (asyncGuard.count === 0) {
    return;
  }
  const sink =
    trackedSink && asyncGuard.sinks.includes(trackedSink)
      ? trackedSink
      : findAsyncSink(reason, promise);
  if (sink) {
    pushAsyncError(sink, describeThrown(reason));
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Node exposes rejection reasons and promises as unknown
function isGuestRejection(reason: unknown, promise: unknown) {
  return isGuestError(reason) || isGuestRealmObject(promise);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Node exposes rejection reasons as unknown
function toHostRejectionError(reason: unknown) {
  if (reason instanceof Error) {
    return reason;
  }
  const info = describeThrown(reason);
  const detail =
    info.name === "Throw:string"
      ? info.message
      : [info.name, info.message].filter(Boolean).join(" ");
  return new Error(`Unhandled rejection: ${detail || "unknown"}`);
}

function handleUncaughtException(error: Error) {
  if (isRethrownHostError(error)) {
    return;
  }
  if (!isGuestError(error)) {
    rethrowHostError(error);
    return;
  }
  if (asyncGuard.count === 0) {
    return;
  }
  const sink = findAsyncSink(error, null);
  if (sink) {
    pushAsyncError(sink, describeThrown(error));
  }
}

function isRethrownHostError(error: Error) {
  if (!hostRethrows.has(error)) {
    return false;
  }
  hostRethrows.delete(error);
  if (asyncGuard.count > 0 && !hasOtherUncaughtExceptionListener()) {
    detachAsyncGuard();
    process.nextTick(() => {
      throw error;
    });
  }
  return true;
}

type GuestMarker = object;

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Node exposes rejection reasons as unknown
function ownStackInfo(error: unknown) {
  if (
    error === null ||
    (typeof error !== "object" && typeof error !== "function") ||
    types.isProxy(error)
  ) {
    return { text: "", getter: null };
  }
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, "stack");
    if (!descriptor) {
      return { text: "", getter: null };
    }
    if ("value" in descriptor) {
      return {
        text: typeof descriptor.value === "string" ? descriptor.value : "",
        getter: null,
      };
    }
    return {
      text: "",
      getter: typeof descriptor.get === "function" ? descriptor.get : null,
    };
  } catch {
    return { text: "", getter: null };
  }
}

// oxlint-disable-next-line anti-slop/no-object-parameters -- guest realm markers are opaque identity objects
function isGuestPrototype(marker: GuestMarker) {
  return asyncGuard.markers.has(marker);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest realm values are inspected by identity only
function isGuestRealmObject(value: unknown) {
  if (
    value === null ||
    (typeof value !== "object" && typeof value !== "function") ||
    types.isProxy(value)
  ) {
    return false;
  }
  // SAFETY: the guard above excludes primitives; all remaining object-like
  // values are valid identity keys for the host-side marker map.
  return hasGuestPrototype(value as GuestMarker);
}

// oxlint-disable-next-line anti-slop/no-object-parameters -- guest realm markers are opaque identity objects
function hasGuestPrototype(target: GuestMarker) {
  let current: GuestMarker | null = target;
  for (let depth = 0; current !== null && depth < MAX_PROTOTYPE_WALK; depth++) {
    if (isGuestPrototype(current)) {
      return true;
    }
    if (types.isProxy(current)) {
      return false;
    }
    try {
      // SAFETY: Object.getPrototypeOf returns an object or null.
      current = Object.getPrototypeOf(current) as GuestMarker | null;
    } catch {
      return false;
    }
  }
  return false;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Node exposes rejection reasons as unknown
function isGuestError(error: unknown) {
  if (
    error === null ||
    (typeof error !== "object" && typeof error !== "function") ||
    types.isProxy(error)
  ) {
    return false;
  }
  const target: GuestMarker = error;
  const stack = ownStackInfo(target);
  if (stack.getter && isGuestPrototype(stack.getter)) {
    return true;
  }
  return hasGuestPrototype(target);
}

// oxlint-disable-next-line anti-slop/no-object-parameters -- guest realm markers are opaque identity objects
function hasSinkPrototype(target: GuestMarker, sink: VmAsyncSink) {
  let current: GuestMarker | null = target;
  for (let depth = 0; current !== null && depth < MAX_PROTOTYPE_WALK; depth++) {
    if (sink.markers.includes(current)) {
      return true;
    }
    if (types.isProxy(current)) {
      return false;
    }
    try {
      // SAFETY: Object.getPrototypeOf returns an object or null.
      current = Object.getPrototypeOf(current) as GuestMarker | null;
    } catch {
      return false;
    }
  }
  return false;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest realm values are inspected by identity only
function sinkMatchesValue(value: unknown, sink: VmAsyncSink) {
  if (
    value === null ||
    (typeof value !== "object" && typeof value !== "function") ||
    types.isProxy(value)
  ) {
    return false;
  }
  // SAFETY: the guard above excludes primitives; all remaining object-like
  // values are valid identity keys for the sink marker array.
  return hasSinkPrototype(value as GuestMarker, sink);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest realm values are inspected by identity only
function sinkMatchesStack(error: unknown, sink: VmAsyncSink) {
  if (
    error === null ||
    (typeof error !== "object" && typeof error !== "function") ||
    types.isProxy(error)
  ) {
    return false;
  }
  const stack = ownStackInfo(error);
  return Boolean(stack.getter && hasSinkPrototype(stack.getter, sink));
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Node exposes rejection reasons and promises as unknown
function findAsyncSink(reason: unknown, promise: unknown) {
  for (const sink of asyncGuard.sinks) {
    if (
      sinkMatchesValue(promise, sink) ||
      sinkMatchesValue(reason, sink) ||
      sinkMatchesStack(reason, sink)
    ) {
      return sink;
    }
  }
  return null;
}

function pushAsyncError(sink: VmAsyncSink, described: ThrownDescription) {
  if (sink.errors.length >= MAX_ASYNC_ERRORS) {
    sink.dropped = Math.min(sink.dropped + 1, MAX_ASYNC_ERRORS);
    return;
  }
  sink.errors.push(described);
}

/** 取走并清空某个沙箱已捕获的 guest 异步错误（宿主从不 rethrow）。 */
function takeAsyncErrors(sink: VmAsyncSink) {
  const errors = sink.errors.splice(0);
  const dropped = sink.dropped;
  const hardTruncated = sink.hardTruncated;
  sink.dropped = 0;
  sink.hardTruncated = false;
  return { errors, dropped, hardTruncated };
}

function flushPendingAsyncEvents() {
  if (!asyncGuard.installed) {
    return;
  }
  const tick = Reflect.get(process, "_tickCallback");
  if (typeof tick !== "function") {
    return;
  }
  try {
    tick.call(process);
  } catch (error) {
    void error;
  }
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
  const context = createVmContext(options);
  const bridge = createBridgeHelpers(context, limits.timeoutMs);
  const source =
    options.environmentSource ??
    buildEnvironmentSource(options.config, limits, options);
  runVmScript(context, source, "cj-engine-bootstrap.js", limits.timeoutMs);
  const captured = capture(context, bridge, limits.timeoutMs);
  runVmScript(
    context,
    CLEANUP_SOURCE,
    "cj-engine-cleanup.js",
    limits.timeoutMs
  );
  hardenVmErrorStack(context, limits.timeoutMs);
  const guestMarkers = captureGuestMarkers(context, limits.timeoutMs);
  const registeredFilenames = new Set<string>([defaultFilename]);
  const asyncSink: VmAsyncSink = {
    markers: guestMarkers,
    errors: [],
    dropped: 0,
    hardTruncated: false,
  };
  acquireAsyncGuard(guestMarkers, asyncSink);
  let disposed = false;
  const session: VmSession = {
    context,
    captured,
    limits,
    defaultFilename,
    registeredFilenames,
    guestMarkers,
    asyncSink,
    readGlobalFunction: bridge.readGlobalFunction,
    removeGlobalProperty: bridge.removeGlobalProperty,
    ownedHandles: new WeakSet<GuestFunction>(),
    isDisposed: () => disposed,
  };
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
      hostileCodeSafe: false,
      processIsolated: false,
    },
    environmentHash: sha256(source),
    evaluate(code, evalOptions = {}) {
      return evaluateVm(session, code, evalOptions);
    },
    advance(ms) {
      return advanceVm(session, ms);
    },
    drain(horizonMs, maxCallbacks) {
      return drainVm(session, horizonMs, maxCallbacks);
    },
    now() {
      return nowVm(session);
    },
    /**
     * 取走一个 guest 全局函数并立即删除该全局（快照引导钩子）。
     *
     * @param {string} name
     * @returns {Function}
     */
    captureGlobal(name) {
      if (disposed) {
        throw new Error("sandbox disposed");
      }
      // SAFETY: the VM capture helper returns the callable handle branded by
      // the runtime contract; the facade only passes it back to this runtime.
      return captureGlobalVm(session, name) as EngineHandle;
    },
    /**
     * 通过句柄调用被捕获的 guest 函数，并复用与 evaluate 相同的序列化路径。
     *
     * @param {Function} fn
     * @returns {object}
     */
    invokeCaptured(fn) {
      return invokeCapturedVm(session, fn);
    },
    takeAsyncError() {
      if (disposed) {
        return null;
      }
      flushPendingAsyncEvents();
      const taken = takeAsyncErrors(asyncSink);
      // Keep the truncation signal for errors not returned to the caller:
      // either previously dropped overflow or additional errors discarded by
      // this single-error API. The next bounded observation reports it.
      const discarded = taken.dropped + Math.max(0, taken.errors.length - 1);
      if (discarded > 0) {
        asyncSink.dropped = Math.min(MAX_ASYNC_ERRORS, discarded);
      }
      if (taken.hardTruncated) {
        asyncSink.hardTruncated = true;
      }
      const error = taken.errors[0] ?? null;
      if (!error) {
        return null;
      }
      return boundThrownDescription(error, limits.maxStringLength).description;
    },
    async dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      releaseAsyncGuard(guestMarkers, asyncSink);
      asyncSink.errors.length = 0;
      asyncSink.dropped = 0;
      asyncSink.hardTruncated = false;
      registeredFilenames.clear();
    },
  };
};

function createVmContext(options: RuntimeCreateOptions) {
  // SAFETY: contextified sandbox prototype used only as a host property carrier.
  const bridgeCarrier = Object.create(null) as Context;
  const context = vm.createContext(Object.create(bridgeCarrier), {
    name: options.name ?? "cj-engine-vm",
    codeGeneration: options.codeGeneration ?? {
      strings: false,
      wasm: false,
    },
    microtaskMode: "afterEvaluate",
  });
  bridgeCarriers.set(context, bridgeCarrier);
  return context;
}

function captureGuestMarkers(context: Context, timeoutMs: number) {
  const markers: GuestMarker[] = [];
  const expressions = [
    "Object.getPrototypeOf(new Error())",
    "Object.prototype",
    "Promise.prototype",
    "(function () { var d = Object.getOwnPropertyDescriptor(new Error(), 'stack'); return d && typeof d.get === 'function' ? d.get : null; })()",
  ];
  for (const expression of expressions) {
    try {
      const script = new vm.Script(expression, {
        filename: "cj-engine-markers.js",
      });
      const value: unknown = script.runInContext(context, {
        timeout: timeoutMs,
        displayErrors: false,
      });
      if (
        (typeof value === "object" && value !== null) ||
        typeof value === "function"
      ) {
        markers.push(value);
      }
    } catch (error) {
      void error;
    }
  }
  return markers;
}

function elapsedMsSince(startedAt: bigint) {
  return Number(process.hrtime.bigint() - startedAt) / 1_000_000;
}

// Node's vm watchdog can fire marginally before timeoutMs because it is driven
// by millisecond timer resolution. A small bounded margin avoids rejecting real
// host timeouts without accepting immediate guest-forged timeout codes.
const VM_TIMEOUT_TOLERANCE_MS = 5;

function isHostVmTimeout(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- throw values are parsed at this boundary
  error: unknown,
  startedAt: bigint | null,
  timeoutMs: number
) {
  if (startedAt === null || !isVmTimeout(error)) {
    return false;
  }
  const tolerance = Math.min(VM_TIMEOUT_TOLERANCE_MS, timeoutMs * 0.1);
  return elapsedMsSince(startedAt) >= timeoutMs - tolerance;
}

function runVmScript(
  context: Context,
  source: string,
  filename: string,
  timeoutMs: number
) {
  const script = new vm.Script(source, { filename });
  script.runInContext(context, {
    timeout: timeoutMs,
    displayErrors: false,
  });
}

function drainVmLogs(session: VmSession) {
  try {
    return normalizeLogs(
      runWithGuestSink(session.asyncSink, () =>
        callGuarded(
          session.context,
          session.captured.drainLogs,
          [],
          session.limits.timeoutMs
        )
      ),
      session.limits
    );
  } catch (error) {
    void error;
    return { entries: [], dropped: 1 };
  }
}

function takeBoundedAsyncError(session: VmSession) {
  const { errors, dropped, hardTruncated } = takeAsyncErrors(session.asyncSink);
  let asyncError: ThrownDescription | null = null;
  let truncated = dropped > 0 || errors.length > 1 || hardTruncated;
  let boundedTruncated = false;
  for (const [index, error] of errors.entries()) {
    const bounded = boundThrownDescription(
      error,
      session.limits.maxStringLength
    );
    if (index === 0) {
      asyncError = bounded.description;
    }
    if (bounded.truncated) {
      truncated = true;
      boundedTruncated = true;
    }
  }
  const asyncOnly =
    errors.length === 1 && dropped === 0 && !boundedTruncated && !hardTruncated;
  return { asyncError, truncated, asyncOnly };
}

function failureFromVm(
  session: VmSession,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- throw values are parsed at this boundary
  error: unknown,
  started: number,
  sourceHash: string | null,
  timedOut: boolean
) {
  const info = describeThrown(error);
  const logResult = drainVmLogs(session);
  const asyncState = takeBoundedAsyncError(session);
  const failure = buildFailure(info.name, info.message, {
    code: info.code ?? undefined,
    timedOut,
    durationMs: Date.now() - started,
    sourceHash,
    maxStringLength: session.limits.maxStringLength,
  });
  return {
    ...failure,
    truncated:
      failure.truncated || asyncState.truncated || asyncState.asyncOnly,
    asyncOnlyTruncated: asyncState.asyncOnly && !failure.truncated,
    asyncError: asyncState.asyncError,
    logs: logResult.entries,
    droppedLogs: logResult.dropped,
  };
}

function isValidAgentFilename(filename: string) {
  return (
    filename.length > 0 &&
    filename.length <= MAX_ASYNC_FILENAME_CHARS &&
    !/[\r\n\0]/.test(filename)
  );
}

function retainEvalFilename(session: VmSession, filename: string) {
  if (
    !isValidAgentFilename(filename) ||
    session.registeredFilenames.has(filename)
  ) {
    return;
  }
  session.registeredFilenames.add(filename);
}

function evaluateVm(
  session: VmSession,
  code: string,
  evalOptions: EngineEvalOptions = {}
) {
  const { context, captured, limits, defaultFilename } = session;
  if (session.isDisposed()) {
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
  const requestedFilename = evalOptions.filename;
  const filename =
    typeof requestedFilename === "string" &&
    isValidAgentFilename(requestedFilename)
      ? requestedFilename
      : defaultFilename;
  retainEvalFilename(session, filename);
  let completion;
  let runStartedAt: bigint | null = null;
  try {
    const script = new vm.Script(code, { filename });
    runStartedAt = process.hrtime.bigint();
    completion = runWithGuestSink(session.asyncSink, () =>
      script.runInContext(context, {
        timeout: limits.timeoutMs,
        displayErrors: false,
      })
    );
  } catch (error) {
    return failureFromVm(
      session,
      error,
      started,
      sourceHash,
      isHostVmTimeout(error, runStartedAt, limits.timeoutMs)
    );
  }
  let payload;
  try {
    runStartedAt = process.hrtime.bigint();
    payload = runWithGuestSink(session.asyncSink, () =>
      callGuarded(context, captured.serialize, [completion], limits.timeoutMs)
    );
  } catch (error) {
    return failureFromVm(
      session,
      error,
      started,
      sourceHash,
      isHostVmTimeout(error, runStartedAt, limits.timeoutMs)
    );
  }
  const logResult = drainVmLogs(session);
  // guest 的异步错误在本 tick 结束时才派发；下一次 evaluate 会把它
  // 计入结果并标记 truncated，使闭环境观测显式“不完整”。
  const asyncState = takeBoundedAsyncError(session);
  const { value: decoded, truncated } = normalizeResultPayload(payload, limits);
  return {
    ok: true,
    value: decoded,
    truncated: truncated || asyncState.truncated || asyncState.asyncOnly,
    asyncOnlyTruncated:
      asyncState.asyncOnly && !truncated && !asyncState.truncated,
    asyncError: asyncState.asyncError,
    logs: logResult.entries,
    droppedLogs: logResult.dropped,
    error: null,
    timedOut: false,
    durationMs: Date.now() - started,
    sourceHash,
  };
}

function advanceVm(session: VmSession, ms: number) {
  if (session.isDisposed()) {
    return 0;
  }
  const delta = normalizeAdvanceMs(ms);
  const startedAt = process.hrtime.bigint();
  try {
    const value = runWithGuestSink(session.asyncSink, () =>
      callGuarded(
        session.context,
        session.captured.advance,
        [delta],
        session.limits.timeoutMs
      )
    );
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      pushAsyncError(
        session.asyncSink,
        describeThrown(new Error("invalid advance result"))
      );
      return 0;
    }
    return value;
  } catch (error) {
    if (isHostVmTimeout(error, startedAt, session.limits.timeoutMs)) {
      session.asyncSink.hardTruncated = true;
    }
    pushAsyncError(session.asyncSink, describeThrown(error));
    return 0;
  }
}

function drainVm(session: VmSession, horizonMs: number, maxCallbacks: number) {
  if (session.isDisposed()) {
    return { fired: 0, truncated: true, pending: 0 };
  }
  const request = normalizeDrainRequest(
    horizonMs,
    maxCallbacks,
    session.limits
  );
  if (!request) {
    return { fired: 0, truncated: true, pending: 0 };
  }
  const startedAt = process.hrtime.bigint();
  try {
    const payload = normalizeDrainPayload(
      runWithGuestSink(session.asyncSink, () =>
        callGuarded(
          session.context,
          session.captured.drain,
          [request.horizonMs, request.maxCallbacks],
          session.limits.timeoutMs
        )
      ),
      { maxCallbacks: request.maxCallbacks }
    );
    return request.clipped ? { ...payload, truncated: true } : payload;
  } catch (error) {
    if (isHostVmTimeout(error, startedAt, session.limits.timeoutMs)) {
      session.asyncSink.hardTruncated = true;
    }
    pushAsyncError(session.asyncSink, describeThrown(error));
    return { fired: 0, truncated: true, pending: 0 };
  }
}

function nowVm(session: VmSession) {
  if (session.isDisposed()) {
    return 0;
  }
  try {
    const value = runWithGuestSink(session.asyncSink, () =>
      callGuarded(
        session.context,
        session.captured.now,
        [],
        session.limits.timeoutMs
      )
    );
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  } catch (error) {
    void error;
    return 0;
  }
}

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

interface VmSession {
  readonly context: Context;
  readonly captured: VmCaptured;
  readonly limits: RuntimeLimits;
  readonly defaultFilename: string;
  readonly registeredFilenames: Set<string>;
  readonly guestMarkers: readonly GuestMarker[];
  readonly asyncSink: VmAsyncSink;
  readonly readGlobalFunction: GuestFunction;
  readonly removeGlobalProperty: GuestFunction;
  readonly ownedHandles: WeakSet<GuestFunction>;
  readonly isDisposed: () => boolean;
}

/** 取走 vm context 中的一个 guest 全局函数并删除该全局。 */
function captureGlobalVm(session: VmSession, name: string) {
  if (typeof name !== "string" || name.length === 0) {
    throw new TypeError("global name must be a non-empty string");
  }
  const value = runWithGuestSink(session.asyncSink, () =>
    callGuarded(
      session.context,
      session.readGlobalFunction,
      [name],
      session.limits.timeoutMs
    )
  );
  if (typeof value !== "function") {
    throw new Error(`missing bootstrap function ${name}`);
  }
  const removed = runWithGuestSink(session.asyncSink, () =>
    callGuarded(
      session.context,
      session.removeGlobalProperty,
      [name],
      session.limits.timeoutMs
    )
  );
  if (removed !== true) {
    throw new Error(`failed to remove bootstrap function ${name}`);
  }
  // SAFETY: the typeof check above establishes a callable guest function.
  const fn = value as GuestFunction;
  // Ownership is recorded only after capture and global removal both succeed.
  session.ownedHandles.add(fn);
  return fn;
}

/** 调用被捕获的 guest 函数，并用 capture 阶段的序列化器编码返回值。 */
function invokeCapturedVm(session: VmSession, handle: EngineHandle) {
  if (session.isDisposed()) {
    return buildFailure("SandboxError", "sandbox disposed", {
      truncated: true,
    });
  }
  const fn = ownedGuestFunction(session, handle);
  if (!fn) {
    return buildFailure("SandboxError", "captured guest handle is invalid", {
      truncated: true,
    });
  }
  const started = Date.now();
  let runStartedAt: bigint | null = null;
  try {
    runStartedAt = process.hrtime.bigint();
    const value = runWithGuestSink(session.asyncSink, () =>
      callGuarded(session.context, fn, [], session.limits.timeoutMs)
    );
    runStartedAt = process.hrtime.bigint();
    const payload = runWithGuestSink(session.asyncSink, () =>
      callGuarded(
        session.context,
        session.captured.serialize,
        [value],
        session.limits.timeoutMs
      )
    );
    const logResult = drainVmLogs(session);
    const asyncState = takeBoundedAsyncError(session);
    const { value: decoded, truncated } = normalizeResultPayload(
      payload,
      session.limits
    );
    return {
      ok: true,
      value: decoded,
      truncated: truncated || asyncState.truncated || asyncState.asyncOnly,
      asyncOnlyTruncated:
        asyncState.asyncOnly && !truncated && !asyncState.truncated,
      asyncError: asyncState.asyncError,
      logs: logResult.entries,
      droppedLogs: logResult.dropped,
      error: null,
      timedOut: false,
      durationMs: Date.now() - started,
      sourceHash: null,
    };
  } catch (error) {
    const info = describeThrown(error);
    const logResult = drainVmLogs(session);
    const asyncState = takeBoundedAsyncError(session);
    const failure = buildFailure(info.name, info.message, {
      code: info.code ?? undefined,
      timedOut: isHostVmTimeout(error, runStartedAt, session.limits.timeoutMs),
      durationMs: Date.now() - started,
      maxStringLength: session.limits.maxStringLength,
    });
    return {
      ...failure,
      truncated:
        failure.truncated || asyncState.truncated || asyncState.asyncOnly,
      asyncOnlyTruncated: asyncState.asyncOnly && !failure.truncated,
      asyncError: asyncState.asyncError,
      logs: logResult.entries,
      droppedLogs: logResult.dropped,
    };
  }
}

interface BridgeHelpers {
  readonly readGlobalFunction: GuestFunction;
  readonly removeGlobalProperty: GuestFunction;
}

const READ_GLOBAL_HELPER_SOURCE = `(function () {
  "use strict";
  var gopd = Object.getOwnPropertyDescriptor;
  return function (key) {
    var descriptor = gopd(this, key);
    if (!descriptor || !("value" in descriptor)) {
      return null;
    }
    return descriptor.value;
  };
})();`;

const REMOVE_GLOBAL_HELPER_SOURCE = `(function () {
  "use strict";
  var gopd = Object.getOwnPropertyDescriptor;
  return function (key) {
    var descriptor = gopd(this, key);
    if (!descriptor) return true;
    if (descriptor.configurable !== true) return false;
    return delete this[key];
  };
})();`;

function createBridgeHelpers(context: Context, timeoutMs: number) {
  const readScript = new vm.Script(READ_GLOBAL_HELPER_SOURCE, {
    filename: "cj-engine-bridge.js",
  });
  const removeScript = new vm.Script(REMOVE_GLOBAL_HELPER_SOURCE, {
    filename: "cj-engine-bridge.js",
  });
  const readValue: unknown = readScript.runInContext(context, {
    timeout: timeoutMs,
    displayErrors: false,
  });
  const removeValue: unknown = removeScript.runInContext(context, {
    timeout: timeoutMs,
    displayErrors: false,
  });
  if (typeof readValue !== "function" || typeof removeValue !== "function") {
    throw new Error("failed to install vm bridge helpers");
  }
  return {
    // SAFETY: the typeof guards above establish callable guest functions.
    readGlobalFunction: readValue as GuestFunction,
    // SAFETY: the typeof guards above establish callable guest functions.
    removeGlobalProperty: removeValue as GuestFunction,
  } satisfies BridgeHelpers;
}

function capture(context: Context, bridge: BridgeHelpers, timeoutMs: number) {
  const read: (name: string) => GuestFunction = (name) => {
    const value = callGuarded(
      context,
      bridge.readGlobalFunction,
      [name],
      timeoutMs
    );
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

const bridgeCarriers = new WeakMap<Context, Context>();

const ERROR_HARDENING_SOURCE = `(function () {
  var descriptor = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
  if (!descriptor || typeof descriptor.value !== "function") return;
  Object.defineProperty(Error, "prepareStackTrace", {
    value: descriptor.value,
    writable: false,
    enumerable: false,
    configurable: false
  });
  var globalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Error");
  if (globalDescriptor && "value" in globalDescriptor && globalDescriptor.value === Error) {
    Object.defineProperty(globalThis, "Error", {
      value: Error,
      writable: false,
      enumerable: globalDescriptor.enumerable,
      configurable: false
    });
  }
})();`;

function hardenVmErrorStack(context: Context, timeoutMs: number) {
  const script = new vm.Script(ERROR_HARDENING_SOURCE, {
    filename: "cj-engine-hardening.js",
  });
  script.runInContext(context, {
    timeout: timeoutMs,
    displayErrors: false,
  });
}

/**
 * 在 guest context 内调用一个已捕获的 guest 函数，并让 vm 的 timeout 覆盖
 * 整个调用（包括可能的 Proxy / getter 陷阱）。
 *
 * 参数通过 context 原型的临时载体传递而非 globalThis 自有属性：快照函数
 * 枚举 `Object.getOwnPropertyNames(globalThis)` 时看不到桥接键，也不会把
 * pid/调用序号带进确定性指纹。调用结束立即删除。
 */
type CallGuarded = (
  context: Context,
  fn: GuestFunction,
  args: readonly unknown[],
  timeoutMs: number
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- guest bridge results are parsed by callers
) => unknown;

const callGuarded: CallGuarded = (context, fn, args, timeoutMs) => {
  const carrier = bridgeCarriers.get(context) ?? context;
  const suffix = `${process.pid.toString(36)}_${(callSequence++).toString(36)}`;
  const fnKey = `__cj_fn_${suffix}`;
  const argKeys = args.map((_, index) => `__cj_arg_${suffix}_${index}`);
  Reflect.defineProperty(carrier, fnKey, {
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
    Reflect.defineProperty(carrier, key, {
      value: arg,
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }
  const expression = `this[${JSON.stringify(fnKey)}](${argKeys
    .map((key) => `this[${JSON.stringify(key)}]`)
    .join(", ")})`;
  try {
    return vm.runInContext(expression, context, {
      timeout: timeoutMs,
      displayErrors: false,
    });
  } finally {
    Reflect.deleteProperty(carrier, fnKey);
    for (const key of argKeys) {
      Reflect.deleteProperty(carrier, key);
    }
  }
};

function ownedGuestFunction(session: VmSession, handle: EngineHandle) {
  if (typeof handle !== "function") {
    return null;
  }
  // SAFETY: the typeof guard above establishes a callable guest function.
  const fn = handle as GuestFunction;
  return session.ownedHandles.has(fn) ? fn : null;
}

/* oxlint-enable sonarjs/code-eval */
