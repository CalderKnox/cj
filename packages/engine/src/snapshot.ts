/**
 * 构造“执行后状态快照”的 bootstrap 源码。
 *
 * 关键点：所有内建（`Object.keys` / `getOwnPropertyDescriptor` /
 * `Reflect.apply` / 存储方法等）在**执行用户代码之前**被闭包捕获，并以
 * 不可配置、不可枚举的 `__cj_snapshot` 函数安装到 guest。
 *
 * 这样即使用户代码改写 `Object.keys`、`Math.min`、`Storage.prototype`，
 * 快照仍然使用原始函数，不会因为 guest 篡改而“看不见”状态变化。
 *
 * 基线全局名在安装时由 guest 侧 `Object.getOwnPropertyNames(globalThis)`
 * 计算：宿主序列化回来的 `Object.keys` 受 `limits.maxResultEntries`
 * 约束，可能被截断，进而把内建误判为用户新增。
 *
 * @param {string[]} [_baselineNames] 兼容旧调用；当前实现在 guest 侧计算
 *   基线，参数保留以维持公开 API 形状。
 * @returns {string}
 */
export function buildSnapshotInstaller(_baselineNames?: readonly string[]) {
  return `(function () {
  "use strict";
  var g = globalThis;
  var gopd = Object.getOwnPropertyDescriptor;
  var gops = Object.getOwnPropertySymbols;
  var gopn = Object.getOwnPropertyNames;
  var symbolKeyFor =
    typeof Symbol === "function" && typeof Symbol.keyFor === "function"
      ? Symbol.keyFor
      : null;
  var apply = Reflect.apply;
  var string = String;
  var defineProperty = Object.defineProperty;

  // 安装期（用户代码执行前）的全局自有名字基线。包含非枚举内建，
  // 因此快照可以用 getOwnPropertyNames 只报告真正新增的全局（含
  // defineProperty 写入的非枚举全局）。
  var baseline = gopn(g);
  var skip = Object.create(null);
  for (var baselineIndex = 0; baselineIndex < baseline.length; baselineIndex++) {
    skip[baseline[baselineIndex]] = true;
  }
  var baselineSymbols = gops ? gops(g) : [];

  var captured = {
    localStorage: g.localStorage,
    sessionStorage: g.sessionStorage,
    location: g.location,
    document: g.document,
    window: g.window
  };
  var storageMethods = {};
  function captureStorage(name) {
    var storage = captured[name];
    if (!storage) return;
    storageMethods[name] = {
      key: storage.key,
      getItem: storage.getItem
    };
  }
  captureStorage("localStorage");
  captureStorage("sessionStorage");

${timerTrackingSource()}

  var watchNames = [
    "console", "setTimeout", "setInterval", "clearTimeout", "atob", "btoa",
    "fetch", "JSON", "Math", "Object", "Array", "String", "Number", "Promise",
    "Reflect", "Date", "RegExp", "Error", "window", "document", "navigator",
    "location", "history", "screen", "performance", "crypto", "localStorage",
    "sessionStorage"
  ];

  function member(object, name) {
    if (!object) return "[missing]";
    var descriptor = gopd(object, name);
    if (!descriptor) return "[missing]";
    if (!("value" in descriptor)) return "[accessor]";
    var value = descriptor.value;
    if (typeof value === "function") return "function:" + value.name + "/" + value.length;
    return typeof value;
  }

  function readStorage(name) {
    var storage = captured[name];
    var methods = storageMethods[name];
    if (!storage || !methods) return "[missing]";
    try {
      var entries = {};
      var length = storage.length;
      for (var index = 0; index < length; index++) {
        var key = apply(methods.key, storage, [index]);
        var value = apply(methods.getItem, storage, [key]);
        defineProperty(entries, key, {
          value: value,
          writable: true,
          enumerable: true,
          configurable: true
        });
      }
      return entries;
    } catch (error) {
      return "[unreadable]";
    }
  }

  function safeName(fn) {
    try {
      return typeof fn.name === "string" ? fn.name : "";
    } catch (error) {
      return "";
    }
  }

  function safeLength(fn) {
    try {
      var length = fn.length;
      return typeof length === "number" && length === length ? length : 0;
    } catch (error) {
      return 0;
    }
  }

  // 默认数据属性（全 true）沿用原有“直接记录值”的形状，只有非默认
  // 描述符才附带标志；非枚举全局属性因此既能被看到，又不改变普通
  // 全局赋值的既有指纹。accessor 同理：默认（enumerable/configurable
  // 均 true）保持 "[accessor]"。
  function descriptorEntry(descriptor) {
    if ("value" in descriptor) {
      if (
        descriptor.enumerable === true &&
        descriptor.writable === true &&
        descriptor.configurable === true
      ) {
        return descriptor.value;
      }
      return {
        "@@descriptor": "data",
        value: descriptor.value,
        enumerable: descriptor.enumerable === true,
        writable: descriptor.writable === true,
        configurable: descriptor.configurable === true
      };
    }

    if (descriptor.enumerable === true && descriptor.configurable === true) {
      return "[accessor]";
    }

    var accessor = {
      "@@descriptor": "accessor",
      get: typeof descriptor.get === "function",
      set: typeof descriptor.set === "function",
      enumerable: descriptor.enumerable === true,
      configurable: descriptor.configurable === true
    };
    if (typeof descriptor.get === "function") {
      accessor.getterName = safeName(descriptor.get);
      accessor.getterLength = safeLength(descriptor.get);
    }
    if (typeof descriptor.set === "function") {
      accessor.setterName = safeName(descriptor.set);
      accessor.setterLength = safeLength(descriptor.set);
    }
    return accessor;
  }

  // symbol 身份：注册符号用 Symbol.for(key) 规范名；同次快照内重复的
  // 描述字符串追加序号。跨进程 symbol 身份仍不可证。
  function symbolLabel(symbol, used) {
    try {
      var key = symbolKeyFor ? symbolKeyFor(symbol) : null;
      if (typeof key === "string") return "Symbol.for(" + key + ")";
    } catch (ignoredKey) {
      void ignoredKey;
    }
    var base = string(symbol);
    var label = base;
    var ordinal = 1;
    while (used[label] === true) {
      ordinal++;
      label = base + "#" + ordinal;
    }
    used[label] = true;
    return label;
  }

  function isBaselineSymbol(symbol) {
    for (var index = 0; index < baselineSymbols.length; index++) {
      if (baselineSymbols[index] === symbol) return true;
    }
    return false;
  }

${snapshotFunctionSource()}
  // configurable 必须为 true：宿主在 bootstrap 后立即取走函数句柄并删除
  // 该全局，用户代码执行时 globalThis 上不能存在 __cj_snapshot。
  // writable/enumerable 仍为 false，且宿主在删除前不执行任何用户代码。
  defineProperty(g, "__cj_snapshot", {
    value: snapshot,
    writable: false,
    enumerable: false,
    configurable: true
  });

  return true;
})()`;
}

/**
 * 生成执行后状态快照函数（guest 源码片段）。
 *
 * 从 `buildSnapshotInstaller` 的模板中提取，只为控制函数行数；它按字节
 * 插回原位置，依赖安装器 IIFE 中已捕获的 `g` / `gopd` / `skip` /
 * `baselineSymbols` / `watchNames` 等局部变量，不能单独执行。
 *
 * @returns {string}
 */
function snapshotFunctionSource() {
  return String.raw`  function snapshot() {
    var out = {
      added: {},
      addedSymbols: {},
      env: {},
      replaced: {},
      storage: {
        localStorage: readStorage("localStorage"),
        sessionStorage: readStorage("sessionStorage")
      },
      timer: {
        pendingDelayed: pendingDelayedTimers,
        pendingIntervals: pendingIntervals,
        pendingFrames: pendingFrameCallbacks,
        pendingIdleCallbacks: pendingIdleCallbacks
      },
      location: null,
      cookie: null,
      name: null
    };

    var names = gopn(g);
    for (var index = 0; index < names.length; index++) {
      var name = names[index];
      if (skip[name]) continue;
      var descriptor = gopd(g, name);
      if (!descriptor) continue;
      // defineProperty 而非赋值：保留 "__proto__" 等键为自有属性。
      defineProperty(out.added, name, {
        value: descriptorEntry(descriptor),
        writable: true,
        enumerable: true,
        configurable: true
      });
    }

    if (gops) {
      var symbols = gops(g);
      var usedSymbolLabels = Object.create(null);
      for (var s = 0; s < symbols.length; s++) {
        var symbol = symbols[s];
        if (isBaselineSymbol(symbol)) continue;
        var symbolDescriptor = gopd(g, symbol);
        if (!symbolDescriptor) continue;
        defineProperty(out.addedSymbols, symbolLabel(symbol, usedSymbolLabels), {
          value: descriptorEntry(symbolDescriptor),
          writable: true,
          enumerable: true,
          configurable: true
        });
      }
    }

    for (var w = 0; w < watchNames.length; w++) {
      var watched = watchNames[w];
      var watchedDescriptor = gopd(g, watched);
      if (!watchedDescriptor) {
        out.env[watched] = "[missing]";
        continue;
      }
      if (!("value" in watchedDescriptor)) {
        out.env[watched] = "[accessor]";
        continue;
      }
      var value = watchedDescriptor.value;
      if (value === null) out.env[watched] = "null";
      else if (typeof value === "function") {
        out.env[watched] = "function:" + value.name + "/" + value.length;
      } else out.env[watched] = typeof value;
    }

    out.env["Object.keys"] = member(g.Object, "keys");
    out.env["Object.getOwnPropertyDescriptor"] = member(g.Object, "getOwnPropertyDescriptor");
    out.env["JSON.stringify"] = member(g.JSON, "stringify");
    out.env["Math.random"] = member(g.Math, "random");
    out.env["Math.min"] = member(g.Math, "min");
    out.env["console.log"] = member(g.console, "log");

    out.replaced.window = captured.window != null && g.window !== captured.window;
    out.replaced.document = captured.document != null && g.document !== captured.document;
    out.replaced.location = captured.location != null && g.location !== captured.location;
    out.replaced.localStorage =
      captured.localStorage != null && g.localStorage !== captured.localStorage;
    out.replaced.sessionStorage =
      captured.sessionStorage != null && g.sessionStorage !== captured.sessionStorage;

    try {
      out.location = captured.location ? string(captured.location.href) : null;
    } catch (error) {
      out.location = "[unreadable]";
    }
    try {
      out.cookie = captured.document ? string(captured.document.cookie) : null;
    } catch (error) {
      out.cookie = "[unreadable]";
    }
    try {
      out.name = captured.window ? string(captured.window.name) : null;
    } catch (error) {
      out.name = "[unreadable]";
    }

    return out;
  }
`;
}

/**
 * 生成“未结算定时器跟踪”的 guest 源码片段。
 *
 * closed runtime 以有界虚拟时钟排空到期定时器（窗口由
 * `limits.maxTimerHorizonMs` 决定）；窗口外、回调预算外或仍未到期的
 * interval / frame / idle callback 在同步排空结束后依然待执行，其回调
 * 产生的行为没有被观测。这里给它们包一层只做计数的包装，使快照能
 * 暴露「仍有未执行定时器」，由 closed runtime 标记为截断（inconclusive），
 * 而不是把未观测的行为静默判为等价。
 *
 * 片段被插入 `buildSnapshotInstaller` 的 IIFE 中，复用外层已捕获的
 * `g` / `apply` / `defineProperty`；包装只改变函数身份，不改变调度语义：
 * 参数、延迟归一化与回调 this 绑定均与 prelude 的实现保持一致。
 *
 * 同一机制也覆盖 `requestAnimationFrame` / `requestIdleCallback`：shim 将
 * 它们分别调度在 +16ms / +1ms，closed runtime 的 `advance(0)` 不会结算，
 * 因此回调行为同样未被观测。`setImmediate` 由 shim 以 delay=0 调度，
 * `advance(0)` 会结算，无需计数。
 *
 * @returns {string}
 */
function timerTrackingSource() {
  return `
  var realSetTimeout = g.setTimeout;
  var realSetInterval = g.setInterval;
  var realClearTimeout = g.clearTimeout;
  var realClearInterval = g.clearInterval;
  var realRequestAnimationFrame = g.requestAnimationFrame;
  var realCancelAnimationFrame = g.cancelAnimationFrame;
  var realRequestIdleCallback = g.requestIdleCallback;
  var realCancelIdleCallback = g.cancelIdleCallback;
  var toNumber = Number;
  var isFiniteNumber = Number.isFinite;
  var slice = Array.prototype.slice;
  var timerRecords = Object.create(null);
  var pendingDelayedTimers = 0;
  var pendingIntervals = 0;
  var pendingFrameCallbacks = 0;
  var pendingIdleCallbacks = 0;

  function buildTimerArguments(callback, delay, rest) {
    var args = [callback, delay];
    for (var index = 0; index < rest.length; index++) args[args.length] = rest[index];
    return args;
  }

  function prependArgument(first, rest) {
    var args = [first];
    for (var index = 0; index < rest.length; index++) args[args.length] = rest[index];
    return args;
  }

  function untrackTimer(id) {
    var state = timerRecords[id];
    if (!state || !state.active) return;
    state.active = false;
    if (state.repeating) pendingIntervals--;
    else if (state.delayed) pendingDelayedTimers--;
    else if (state.frame) pendingFrameCallbacks--;
    else if (state.idle) pendingIdleCallbacks--;
    delete timerRecords[id];
  }

  function setTimeoutTracked(fn) {
    if (typeof fn !== "function") return apply(realSetTimeout, g, arguments);
    var rawDelay = arguments.length > 1 ? arguments[1] : undefined;
    var delay = toNumber(rawDelay);
    var rest = apply(slice, arguments, [2]);
    var state = { id: null, active: true, repeating: false, delayed: isFiniteNumber(delay) && delay > 0 };
    if (state.delayed) pendingDelayedTimers++;
    var callback = function () {
      if (state.active) {
        state.active = false;
        if (state.delayed) pendingDelayedTimers--;
      }
      if (state.id !== null) delete timerRecords[state.id];
      return apply(fn, undefined, rest);
    };
    var id = apply(realSetTimeout, g, buildTimerArguments(callback, rawDelay, rest));
    state.id = id;
    timerRecords[id] = state;
    return id;
  }

  function setIntervalTracked(fn) {
    if (typeof fn !== "function") return apply(realSetInterval, g, arguments);
    var rawDelay = arguments.length > 1 ? arguments[1] : undefined;
    var rest = apply(slice, arguments, [2]);
    var state = { id: null, active: true, repeating: true, delayed: true };
    pendingIntervals++;
    var callback = function () {
      return apply(fn, undefined, rest);
    };
    var id = apply(realSetInterval, g, buildTimerArguments(callback, rawDelay, rest));
    state.id = id;
    timerRecords[id] = state;
    return id;
  }

  function clearTimeoutTracked(id) {
    untrackTimer(id);
    return apply(realClearTimeout, g, [id]);
  }

  function clearIntervalTracked(id) {
    untrackTimer(id);
    return apply(realClearInterval, g, [id]);
  }

  function scheduleFrameLike(kind, realSchedule, fn, sourceArguments) {
    var rest = apply(slice, sourceArguments, [1]);
    if (typeof fn !== "function") return apply(realSchedule, g, prependArgument(fn, rest));
    var state = {
      id: null,
      active: true,
      repeating: false,
      delayed: false,
      frame: kind === "frame",
      idle: kind === "idle"
    };
    if (state.frame) pendingFrameCallbacks++;
    else pendingIdleCallbacks++;
    var callback = function () {
      if (state.active) {
        state.active = false;
        if (state.frame) pendingFrameCallbacks--;
        else pendingIdleCallbacks--;
      }
      if (state.id !== null) delete timerRecords[state.id];
      return apply(fn, undefined, arguments);
    };
    var id = apply(realSchedule, g, prependArgument(callback, rest));
    state.id = id;
    timerRecords[id] = state;
    return id;
  }

  function requestAnimationFrameTracked(fn) {
    return scheduleFrameLike("frame", realRequestAnimationFrame, fn, arguments);
  }

  function requestIdleCallbackTracked(fn) {
    return scheduleFrameLike("idle", realRequestIdleCallback, fn, arguments);
  }

  function cancelAnimationFrameTracked(id) {
    untrackTimer(id);
    return apply(realCancelAnimationFrame, g, [id]);
  }

  function cancelIdleCallbackTracked(id) {
    untrackTimer(id);
    return apply(realCancelIdleCallback, g, [id]);
  }

  function installTrackedGlobal(name, tracked, real) {
    if (typeof real !== "function") return;
    defineProperty(tracked, "name", { value: name, configurable: true });
    defineProperty(g, name, {
      value: tracked,
      writable: true,
      enumerable: true,
      configurable: true
    });
  }

  function installFrameTracking() {
    installTrackedGlobal("requestAnimationFrame", requestAnimationFrameTracked, realRequestAnimationFrame);
    installTrackedGlobal("cancelAnimationFrame", cancelAnimationFrameTracked, realCancelAnimationFrame);
    installTrackedGlobal("requestIdleCallback", requestIdleCallbackTracked, realRequestIdleCallback);
    installTrackedGlobal("cancelIdleCallback", cancelIdleCallbackTracked, realCancelIdleCallback);
  }

  function installTimerTracking() {
    if (typeof realSetTimeout === "function") {
      defineProperty(setTimeoutTracked, "name", { value: "setTimeout", configurable: true });
      defineProperty(setTimeoutTracked, "length", { value: 0, configurable: true });
      defineProperty(g, "setTimeout", {
        value: setTimeoutTracked,
        writable: true,
        enumerable: true,
        configurable: true
      });
    }
    if (typeof realSetInterval === "function") {
      defineProperty(setIntervalTracked, "name", { value: "setInterval", configurable: true });
      defineProperty(setIntervalTracked, "length", { value: 0, configurable: true });
      defineProperty(g, "setInterval", {
        value: setIntervalTracked,
        writable: true,
        enumerable: true,
        configurable: true
      });
    }
    if (typeof realClearTimeout === "function") {
      defineProperty(clearTimeoutTracked, "name", { value: "clearTimeout", configurable: true });
      defineProperty(clearTimeoutTracked, "length", { value: 0, configurable: true });
      defineProperty(g, "clearTimeout", {
        value: clearTimeoutTracked,
        writable: true,
        enumerable: true,
        configurable: true
      });
    }
    if (typeof realClearInterval === "function") {
      defineProperty(clearIntervalTracked, "name", { value: "clearInterval", configurable: true });
      defineProperty(clearIntervalTracked, "length", { value: 0, configurable: true });
      defineProperty(g, "clearInterval", {
        value: clearIntervalTracked,
        writable: true,
        enumerable: true,
        configurable: true
      });
    }
  }

  installTimerTracking();
  installFrameTracking();
`;
}
