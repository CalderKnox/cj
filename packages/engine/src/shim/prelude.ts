/**
 * guest realm 的引导代码（以源码形式注入，不在宿主执行）。
 *
 * 职责：
 * 1. native 伪装：把 shim 函数登记到 WeakSet，使
 *    `Function.prototype.toString` 返回 `[native code]`；
 * 2. 安全序列化：只走自有属性描述符 / 类型标签，避免触发 getter；
 * 3. 虚拟时钟与定时器：可确定性推进；
 * 4. 日志捕获；
 * 5. 基础 codec：base64 / URL / TextEncoder。
 *
 * 任何辅助对象都不会挂到 globalThis：环境构建完成后，宿主只保留函数
 * 引用并立刻 `delete` 引导期暴露的全局，用户代码运行时无内部痕迹。
 *
 * `__MULBERRY_SOURCE__` 由 environment.js 替换为 identity.js 中同一份
 * `mulberry32` 源码，保证宿主与 guest 的 PRNG 字节级一致。
 */
import { DATE_SHIM_SOURCE } from "./prelude-date.js";
import { SERIALIZER_SOURCE } from "./prelude-serializer.js";

export const HELPERS_SOURCE =
  String.raw`
var __cj_helpers = (function () {
  "use strict";
  var g = globalThis;
  var cfg = __cj_config;
  var limits = cfg.limits;

  var objectToString = Object.prototype.toString;
  var objectKeys = Object.keys;
  var getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  var getOwnPropertyNames = Object.getOwnPropertyNames;
  var getOwnPropertySymbols = Object.getOwnPropertySymbols;
  var symbolKeyFor =
    typeof Symbol === "function" && typeof Symbol.keyFor === "function"
      ? Symbol.keyFor
      : null;
  var defineProperty = Object.defineProperty;
  var arrayIsArray = Array.isArray;
  var arraySlice = Array.prototype.slice;
  var stringSlice = String.prototype.slice;
  var stringSplit = String.prototype.split;
  var stringIndexOf = String.prototype.indexOf;
  var arrayJoin = Array.prototype.join;
  var regexpTest = RegExp.prototype.test;
  var regexpExec = RegExp.prototype.exec;
  var weakSetAdd = WeakSet.prototype.add;
  var weakSetHas = WeakSet.prototype.has;
  var reflectApply = Reflect.apply;
  var numberIsFinite = Number.isFinite;
  var numberFunction = Number;
  var mathFloor = Math.floor;
  var mathMax = Math.max;

  // 内部数组追加必须绕过 guest 可写的 Array.prototype（含索引 accessor）。
  function arrayAppend(array, value) {
    defineProperty(array, array.length, {
      value: value,
      writable: true,
      enumerable: true,
      configurable: true
    });
  }

  // 捕获 symbol 描述 getter 与 well-known symbol 身份：序列化发生在用户
  // 代码之后，直接读 symbol.description / Symbol.iterator 可能已被
  // 猴补丁替换。这里只用于生成稳定标签，不改变 symbol 身份本身。
  var symbolDescriptionGetter = null;
  try {
    var symbolDescriptionDescriptor = getOwnPropertyDescriptor(
      Symbol.prototype,
      "description"
    );
    if (symbolDescriptionDescriptor && typeof symbolDescriptionDescriptor.get === "function") {
      symbolDescriptionGetter = symbolDescriptionDescriptor.get;
    }
  } catch (ignoredSymbolDescriptor) {
    void ignoredSymbolDescriptor;
  }

  var wellKnownSymbols = (function () {
    var result = [];
    if (typeof Symbol !== "function") return result;
    try {
      var names = getOwnPropertyNames(Symbol);
      for (var i = 0; i < names.length; i++) {
        var value = Symbol[names[i]];
        if (typeof value === "symbol") result.push([value, "Symbol." + names[i]]);
      }
    } catch (ignoredSymbols) {
      void ignoredSymbols;
    }
    return result;
  })();

  function symbolDescription(symbol) {
    try {
      var description = symbolDescriptionGetter
        ? reflectApply(symbolDescriptionGetter, symbol, [])
        : symbol.description;
      return typeof description === "string" ? description : "";
    } catch (ignoredDescription) {
      return "";
    }
  }

  // 生成符号键的稳定标签。注册符号使用 Symbol.for(key)；well-known
  // symbol 使用 Symbol.iterator 等名字；其余按 Symbol(description)
  // 并在同次序列化内用序号区分同描述符的不同 symbol（身份仍不跨进程
  // 可证，见 docs/observation-gaps.md）。
  function symbolLabel(symbol, state) {
    try {
      var key = symbolKeyFor ? symbolKeyFor(symbol) : null;
      if (typeof key === "string") return "Symbol.for(" + key + ")";
    } catch (ignoredKey) {
      void ignoredKey;
    }
    for (var w = 0; w < wellKnownSymbols.length; w++) {
      if (wellKnownSymbols[w][0] === symbol) return wellKnownSymbols[w][1];
    }
    for (var s = 0; s < state.symbols.length; s++) {
      if (state.symbols[s] === symbol) return state.symbolLabels[s];
    }
    var base = "Symbol(" + symbolDescription(symbol) + ")";
    var label = base;
    var ordinal = 1;
    var taken;
    do {
      taken = false;
      for (var l = 0; l < state.symbolLabels.length; l++) {
        if (state.symbolLabels[l] === label) {
          taken = true;
          break;
        }
      }
      if (taken) {
        ordinal++;
        label = base + "#" + ordinal;
      }
    } while (taken);
    arrayAppend(state.symbols, symbol);
    arrayAppend(state.symbolLabels, label);
    return label;
  }

  /* ── native 伪装 ─────────────────────────────────────────────── */

  var nativeSet = new WeakSet();
  var originalToString = Function.prototype.toString;

  // 引导期引擎判别：V8 的 vm context 有 Intl / WebAssembly，quickjs-wasi
  // 两者都没有。此判断只用于选择宿主清理策略，不会暴露给用户代码。
  var isQuickJS =
    typeof g.Intl === "undefined" && typeof g.WebAssembly === "undefined";

  function markNative(fn, name) {
    if (typeof fn !== "function") return fn;
    try {
      reflectApply(weakSetAdd, nativeSet, [fn]);
      if (name) defineProperty(fn, "name", { value: name, configurable: true });
    } catch (error) {
      void error;
    }
    return fn;
  }

  // QuickJS 的 native 源码是多行缩进格式，V8 是单行格式；
  // 后者才是浏览器观测面。
  var QUICKJS_NATIVE_SOURCE =
    /^function(?: [^()]*)?\(\) \{\n    \[native code\]\n\}$/;
  var V8_NATIVE_SOURCE = /^function(?: [^()]*)?\(\) \{ \[native code\] \}$/;
  var SNAPSHOT_WRAPPER_SOURCE =
    /(?:pendingDelayedTimers|pendingIntervals|pendingFrameCallbacks|pendingIdleCallbacks|function (?:setTimeout|setInterval|clearTimeout|clearInterval|requestAnimationFrame|requestIdleCallback|cancelAnimationFrame|cancelIdleCallback)Tracked\b)/;

  function nativeName(fn) {
    var name = "";
    try {
      name = typeof fn.name === "string" ? fn.name : "";
    } catch (error) {
      name = "";
    }
    // V8 对 bound function 的 toString 不显示目标名。
    if (reflectApply(regexpTest, /^bound /, [name])) return "";
    return name;
  }

  function nativeToString() {
    var fn = this;
    if (typeof fn !== "function") return reflectApply(originalToString, fn, []);
    var source = "";
    try {
      source = reflectApply(originalToString, fn, []);
    } catch (error) {
      source = "";
    }
    if (
      reflectApply(weakSetHas, nativeSet, [fn]) ||
      reflectApply(regexpTest, QUICKJS_NATIVE_SOURCE, [source]) ||
      reflectApply(regexpTest, V8_NATIVE_SOURCE, [source]) ||
      // closed runtime 的定时器计数包装：源码里包含 pending* 计数器，
      // 不能让 guest 通过 toString 看到快照实现细节。
      reflectApply(regexpTest, SNAPSHOT_WRAPPER_SOURCE, [source])
    ) {
      return "function " + nativeName(fn) + "() { [native code] }";
    }
    return source;
  }

  if (cfg.policy.cloakNative) {
    markNative(nativeToString, "toString");
    defineProperty(Function.prototype, "toString", {
      value: nativeToString,
      writable: true,
      enumerable: false,
      configurable: true
    });
  }

  /**
   * 栈清洗。
   *
   * QuickJS 的 Error.stack 是原型访问器：包装 getter 即可把 native 的
   * 帧文本改写成 V8 浏览器格式，同时不留下
   * Error.prepareStackTrace / Error.captureStackTrace（浏览器没有它们）。
   *
   * V8 的 Error.stack 是实例自有数据属性，必须在捕获时就过滤宿主帧，
   * 因此 vm 运行时仍需 Error.prepareStackTrace；该差异只存在于弱隔离
   * 运行时，并由 verification 文档显式记录。
   */
  var STACK_FORBIDDEN =
    /(?:__cj_|cj-engine|node:|internal\/|\/Users\/|\/home\/|\/root\/|quickjs|file:)/i;

  function sanitizeStackLocation(location) {
    if (reflectApply(regexpTest, STACK_FORBIDDEN, [location])) return null;
    // Windows 盘符只可能出现在 token 起始处；避免把 https 的冒号斜杠
    // 误判为宿主路径。
    if (
      reflectApply(regexpTest, /(?:^|\s)[A-Za-z]:[\\/]/, [location])
    ) {
      return null;
    }
    return location;
  }

  function normalizeStack(error, raw) {
    if (typeof raw !== "string" || raw.length === 0) return raw;
    var name = safeText(readDataProperty(error, "name"), "Error") || "Error";
    var message = safeText(readDataProperty(error, "message"), "");
    var lines = reflectApply(stringSplit, raw, ["\n"]);
    var frames = [];
    for (var index = 0; index < lines.length; index++) {
      var line = lines[index];
      var frameName = "";
      var location = "";
      var named = reflectApply(
        regexpExec,
        /^\s*at (.+?) \((.+?):(\d+):(\d+)\)\s*$/,
        [line]
      );
      if (named) {
        frameName = named[1];
        location = named[2] + ":" + named[3] + ":" + named[4];
      } else {
        var bare = reflectApply(
          regexpExec,
          /^\s*at (.+?):(\d+):(\d+)\s*$/,
          [line]
        );
        if (!bare) continue;
        location = bare[1] + ":" + bare[2] + ":" + bare[3];
      }
      if (!sanitizeStackLocation(location)) continue;
      if (frameName === "<anonymous>" || frameName === "<eval>") {
        arrayAppend(frames, "    at " + location);
      } else {
        arrayAppend(frames, "    at " + frameName + " (" + location + ")");
      }
    }
    var header = message ? name + ": " + message : name;
    if (frames.length === 0) return header;
    return header + "\n" + reflectApply(arrayJoin, frames, ["\n"]);
  }

  // Capture the engine's own stack accessor before guest code can replace it,
  // so serialization can read native stacks without invoking guest getters.
  var trustedStackGetter = null;
  try {
    var initialStackDescriptor = isQuickJS
      ? getOwnPropertyDescriptor(Error.prototype, "stack")
      : getOwnPropertyDescriptor(new Error(), "stack");
    if (
      initialStackDescriptor &&
      typeof initialStackDescriptor.get === "function"
    ) {
      trustedStackGetter = initialStackDescriptor.get;
    }
  } catch (initialStackError) {
    void initialStackError;
  }

  if (cfg.policy.scrubStack) {
    if (isQuickJS) {
      var stackDescriptor = getOwnPropertyDescriptor(Error.prototype, "stack");
      var nativeStackGetter = stackDescriptor && stackDescriptor.get;
      if (typeof nativeStackGetter === "function") {
        var normalizedStackGetter = function () {
          var raw;
          try {
            raw = reflectApply(nativeStackGetter, this, []);
          } catch (stackError) {
            void stackError;
            return undefined;
          }
          return normalizeStack(this, raw);
        };
        markNative(normalizedStackGetter, "get stack");
        defineProperty(Error.prototype, "stack", {
          get: normalizedStackGetter,
          set: stackDescriptor.set,
          enumerable: false,
          configurable: true
        });
        trustedStackGetter = normalizedStackGetter;
      }
    } else if (typeof Error.captureStackTrace === "function") {
      var prepareStackTrace = function (error, frames) {
        var reportedName = readDataProperty(error, "name");
        var reportedMessage = readDataProperty(error, "message");
        var header =
          typeof reportedName === "string" && reportedName
            ? reportedName
            : "Error";
        if (typeof reportedMessage === "string" && reportedMessage) {
          header += ": " + reportedMessage;
        }
        var lines = [header];
        for (var i = 0; i < frames.length; i++) {
          var frame = frames[i];
          var file = "";
          try {
            file = frame.getFileName() || "";
          } catch (ignored) {
            file = "";
          }
          if (file === "cj-engine-bootstrap.js" || file === "cj-engine-cleanup.js") continue;
          if (
            reflectApply(stringIndexOf, file, ["node:"]) === 0 ||
            reflectApply(stringIndexOf, file, ["file:"]) === 0 ||
            file[0] === "/" ||
            reflectApply(regexpTest, /^[A-Za-z]:[\\/]/, [file])
          ) {
            continue;
          }
          var frameName = "";
          var lineNumber = 0;
          var columnNumber = 0;
          try {
            frameName = frame.getFunctionName() || "";
            lineNumber = frame.getLineNumber() || 0;
            columnNumber = frame.getColumnNumber() || 0;
          } catch (ignoredFrame) {
            void ignoredFrame;
          }
          var location = (file || "<anonymous>") + ":" + lineNumber + ":" + columnNumber;
          if (frameName) {
            arrayAppend(lines, "    at " + frameName + " (" + location + ")");
          } else {
            arrayAppend(lines, "    at " + location);
          }
        }
        return reflectApply(arrayJoin, lines, ["\n"]);
      };
      markNative(prepareStackTrace, "prepareStackTrace");
      defineProperty(Error, "prepareStackTrace", {
        value: prepareStackTrace,
        writable: true,
        enumerable: false,
        configurable: true
      });
    }

    // 浏览器没有 V8 的 captureStackTrace；不清除会在 typeof 上暴露宿主。
    try {
      delete Error.captureStackTrace;
    } catch (ignoredCapture) {
      void ignoredCapture;
    }
    if (isQuickJS) {
      try {
        delete Error.prepareStackTrace;
      } catch (ignoredPrepare) {
        void ignoredPrepare;
      }
    }
  }

  /* ── 属性安装助手 ────────────────────────────────────────────── */

  function define(target, name, value, options) {
    options = options || {};
    defineProperty(target, name, {
      value: value,
      writable: options.writable !== false,
      enumerable: options.enumerable === true,
      configurable: options.configurable !== false
    });
    return value;
  }

  function accessor(target, name, descriptor, options) {
    options = options || {};
    var getter = descriptor.get;
    var setter = descriptor.set;
    if (getter) markNative(getter, "get " + name);
    if (setter) markNative(setter, "set " + name);
    defineProperty(target, name, {
      get: getter,
      set: setter,
      enumerable: options.enumerable !== false,
      configurable: options.configurable !== false
    });
  }

  function accessors(target, source, options) {
    var names = getOwnPropertyNames(source);
    for (var i = 0; i < names.length; i++) {
      var descriptor = getOwnPropertyDescriptor(source, names[i]);
      if (descriptor && (descriptor.get || descriptor.set)) {
        accessor(target, names[i], descriptor, options);
      }
    }
  }

  function methods(target, source) {
    var names = getOwnPropertyNames(source);
    for (var i = 0; i < names.length; i++) {
      var descriptor = getOwnPropertyDescriptor(source, names[i]);
      if (descriptor && typeof descriptor.value === "function") {
        define(target, names[i], markNative(descriptor.value, names[i]), {
          writable: true,
          enumerable: false,
          configurable: true
        });
      }
    }
  }

  function operations(target, source, options) {
    var names = getOwnPropertyNames(source);
    for (var i = 0; i < names.length; i++) {
      var descriptor = getOwnPropertyDescriptor(source, names[i]);
      if (descriptor && typeof descriptor.value === "function") {
        define(target, names[i], markNative(descriptor.value, names[i]), {
          writable: options && options.writable === false ? false : true,
          enumerable: options && options.enumerable === false ? false : true,
          configurable: true
        });
      }
    }
  }

  /**
   * 同时安装到 Window.prototype 与 window 自身。
   *
   * 浏览器里这些属性在原型链上可枚举（for...in），同时 window 的命名
   * 属性又能被 Object.keys 看到；两边都定义才与真实观测面一致。
   */
  function windowAccessors(source, options) {
    var target = this.windowProto || g;
    accessors(target, source, options);
    if (target !== g) accessors(g, source, options);
  }

  function tag(object, name) {
    define(object, Symbol.toStringTag, name, {
      writable: false,
      enumerable: false,
      configurable: true
    });
  }

  function illegalConstructor(name) {
    var Constructor = function () {
      throw new TypeError("Illegal constructor");
    };
    markNative(Constructor, name);
    return Constructor;
  }

  function defineClass(name, parentPrototype) {
    var Constructor = illegalConstructor(name);
    Constructor.prototype = Object.create(parentPrototype || Object.prototype);
    define(Constructor.prototype, "constructor", Constructor, {
      writable: true,
      enumerable: false,
      configurable: true
    });
    tag(Constructor.prototype, name);
    return Constructor;
  }

  /* ── 确定性 PRNG ─────────────────────────────────────────────── */

  __MULBERRY_SOURCE__

  var mathRandom = mulberry32(cfg.seed);
  var entropyRandom = mulberry32((cfg.seed ^ 0x5bd1e995) >>> 0);

  /* ── 虚拟时钟 / 定时器 ───────────────────────────────────────── */

  var realDateNow = Date.now;
  var clock = {
    mode: cfg.clock.mode === "real" ? "real" : "virtual",
    now: cfg.clock.startEpochMs,
    origin: cfg.clock.performanceOriginMs,
    timezoneOffset: cfg.clock.timezoneOffsetMinutes
  };

  function now() {
    if (clock.mode === "real") clock.now = reflectApply(realDateNow, Date, []);
    return clock.now;
  }

  var timers = [];
  var timerSequence = 1;

  function schedule(fn, delay, args, interval) {
    if (typeof fn !== "function") {
      throw new TypeError("Timer callback must be a function");
    }
    var ms = numberFunction(delay);
    if (!numberIsFinite(ms) || ms < 0) ms = 0;
    var entry = {
      id: timerSequence++,
      at: now() + ms,
      fn: fn,
      args: args || [],
      interval: interval ? mathMax(ms, 1) : 0,
      active: true
    };
    arrayAppend(timers, entry);
    return entry.id;
  }

  function removeTimerAt(index) {
    for (var i = index; i < timers.length - 1; i++) {
      timers[i] = timers[i + 1];
    }
    timers.length = timers.length - 1;
  }

  function cancel(id) {
    var numeric = numberFunction(id);
    for (var i = 0; i < timers.length; i++) {
      if (timers[i].id === numeric) {
        timers[i].active = false;
        removeTimerAt(i);
        return;
      }
    }
  }

  function earliestTimer(target) {
    var best = null;
    for (var i = 0; i < timers.length; i++) {
      var timer = timers[i];
      if (!timer.active || timer.at > target) continue;
      if (!best || timer.at < best.at || (timer.at === best.at && timer.id < best.id)) {
        best = timer;
      }
    }
    return best;
  }

  function fireDue(target, limit) {
    var fired = 0;
    while (fired < limit) {
      var timer = earliestTimer(target);
      if (!timer) break;
      clock.now = mathMax(clock.now, timer.at);
      if (timer.interval) {
        timer.at = clock.now + timer.interval;
      } else {
        timer.active = false;
        for (var index = 0; index < timers.length; index++) {
          if (timers[index] === timer) {
            removeTimerAt(index);
            break;
          }
        }
      }
      fired++;
      try {
        reflectApply(timer.fn, undefined, timer.args);
      } catch (error) {
        log("error", ["timer callback threw", error]);
      }
    }
    return fired;
  }

  function timerCallbackLimit() {
    var configured = limits && limits.maxTimerCallbacks;
    if (
      typeof configured === "number" &&
      numberIsFinite(configured) &&
      configured >= 0
    ) {
      return mathFloor(configured);
    }
    return 10000;
  }

  function advance(ms) {
    var delta = numberFunction(ms);
    if (!numberIsFinite(delta) || delta < 0) delta = 0;
    var target = clock.now + delta;
    var fired = fireDue(target, timerCallbackLimit());
    clock.now = mathMax(clock.now, target);
    return fired;
  }

  /* 有界排空：跳到窗口内到期时刻；预算耗尽且仍有到期定时器时为截断。 */
  function drain(horizonMs, maxCallbacks) {
    var horizon = numberFunction(horizonMs);
    if (!numberIsFinite(horizon) || horizon < 0) horizon = 0;
    var budget = numberFunction(maxCallbacks);
    if (!numberIsFinite(budget) || budget < 0) budget = 0;
    budget = mathFloor(budget);
    var deadline = clock.now + horizon;
    var fired = fireDue(deadline, budget);
    var pending = 0;
    for (var index = 0; index < timers.length; index++) {
      if (timers[index].active) pending++;
    }
    return {
      fired: fired,
      truncated: fired === budget && earliestTimer(deadline) !== null,
      pending: pending
    };
  }


${DATE_SHIM_SOURCE}
  function installRandom() {
    if (!cfg.random || !cfg.random.deterministic) return;
    define(Math, "random", markNative(function random() {
      return mathRandom();
    }, "random"), { writable: true, enumerable: false, configurable: true });
  }

  /* ── base64 ──────────────────────────────────────────────────── */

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
    var padIndex = text.indexOf("=");
    if (padIndex >= 0 && !/^={1,2}$/.test(text.slice(padIndex))) {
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

  /* ── URL ─────────────────────────────────────────────────────── */

  var URL_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(?:([^@\/?#]*)@)?(\[[^\]]*\]|[^:\/?#]*)(?::(\d*))?([^?#]*)(\?[^#]*)?(#.*)?$/;

  function joinUrl(base, relative) {
    if (relative.indexOf("//") === 0) {
      return base.slice(0, base.indexOf(":") + 1) + relative;
    }
    var match = URL_PATTERN.exec(base);
    if (!match) return relative;
    var authority = (match[2] ? match[2] + "@" : "") + match[3] + (match[4] ? ":" + match[4] : "");
    if (relative.charAt(0) === "/") return match[1] + "://" + authority + relative;
    var withoutHash = base.split("#")[0];
    var cut = withoutHash.lastIndexOf("/");
    return (cut >= 0 ? withoutHash.slice(0, cut + 1) : withoutHash + "/") + relative;
  }

  function parseUrl(input, base) {
    var raw = String(input);
    var resolved = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) ? raw : base ? joinUrl(String(base), raw) : raw;
    var match = URL_PATTERN.exec(resolved);
    if (!match) return null;
    var userinfo = match[2] || "";
    var username = "";
    var password = "";
    if (userinfo) {
      var separator = userinfo.indexOf(":");
      if (separator >= 0) {
        username = userinfo.slice(0, separator);
        password = userinfo.slice(separator + 1);
      } else {
        username = userinfo;
      }
    }
    var hostname = match[3] || "";
    var port = match[4] || "";
    var host = hostname + (port ? ":" + port : "");
    var protocol = match[1].toLowerCase() + ":";
    return {
      href: resolved,
      protocol: protocol,
      host: host,
      hostname: hostname,
      port: port,
      pathname: match[5] || "/",
      search: match[6] || "",
      hash: match[7] || "",
      origin: protocol + "//" + host,
      username: username,
      password: password
    };
  }

  function installUrl() {
    if (typeof g.URL === "function") return;

    function URL(input, base) {
      if (!new.target) throw new TypeError("Failed to construct 'URL': Please use the 'new' operator.");
      var parsed = parseUrl(input, base);
      if (!parsed) throw new TypeError("Invalid URL");
      var searchParams = new URLSearchParams(parsed.search);
      this.href = parsed.href;
      this.protocol = parsed.protocol;
      this.host = parsed.host;
      this.hostname = parsed.hostname;
      this.port = parsed.port;
      this.pathname = parsed.pathname;
      this.search = parsed.search;
      this.hash = parsed.hash;
      this.origin = parsed.origin;
      this.username = parsed.username;
      this.password = parsed.password;
      this.searchParams = searchParams;
    }
    URL.prototype.toString = markNative(function toString() {
      return this.href;
    }, "toString");
    URL.prototype.toJSON = markNative(function toJSON() {
      return this.href;
    }, "toJSON");
    tag(URL.prototype, "URL");
    markNative(URL, "URL");
    define(g, "URL", URL, { writable: true, enumerable: false, configurable: true });

    function URLSearchParams(init) {
      this._entries = [];
      if (init === undefined || init === null) return;
      if (typeof init === "string") {
        var query = init.charAt(0) === "?" ? init.slice(1) : init;
        if (!query) return;
        var pairs = query.split("&");
        for (var i = 0; i < pairs.length; i++) {
          if (!pairs[i]) continue;
          var parts = pairs[i].split("=");
          var key = decodeURIComponent(parts[0].replace(/\+/g, " "));
          var value = parts.length > 1 ? decodeURIComponent(parts.slice(1).join("=").replace(/\+/g, " ")) : "";
          this._entries.push([key, value]);
        }
        return;
      }
      if (typeof init === "object") {
        if (typeof init.forEach === "function" && init._entries) {
          for (var j = 0; j < init._entries.length; j++) this._entries.push([init._entries[j][0], init._entries[j][1]]);
          return;
        }
        var keys = objectKeys(init);
        for (var k = 0; k < keys.length; k++) this._entries.push([keys[k], String(init[keys[k]])]);
      }
    }
    var paramsMethods = {
      append(key, value) {
        this._entries.push([String(key), String(value)]);
      },
      delete(key) {
        var target = String(key);
        this._entries = this._entries.filter(function (entry) {
          return entry[0] !== target;
        });
      },
      get(key) {
        var target = String(key);
        for (var i = 0; i < this._entries.length; i++) {
          if (this._entries[i][0] === target) return this._entries[i][1];
        }
        return null;
      },
      getAll(key) {
        var target = String(key);
        var result = [];
        for (var i = 0; i < this._entries.length; i++) {
          if (this._entries[i][0] === target) result.push(this._entries[i][1]);
        }
        return result;
      },
      has(key) {
        return this.get(key) !== null;
      },
      set(key, value) {
        var target = String(key);
        var replaced = false;
        var next = [];
        for (var i = 0; i < this._entries.length; i++) {
          if (this._entries[i][0] !== target) next.push(this._entries[i]);
          else if (!replaced) {
            next.push([target, String(value)]);
            replaced = true;
          }
        }
        if (!replaced) next.push([target, String(value)]);
        this._entries = next;
      },
      sort() {
        this._entries.sort(function (left, right) {
          return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0;
        });
      },
      forEach(callback, thisArg) {
        for (var i = 0; i < this._entries.length; i++) {
          callback.call(thisArg, this._entries[i][1], this._entries[i][0], this);
        }
      },
      toString() {
        var parts = [];
        for (var i = 0; i < this._entries.length; i++) {
          parts.push(encodeURIComponent(this._entries[i][0]) + "=" + encodeURIComponent(this._entries[i][1]));
        }
        return parts.join("&");
      }
    };
    methods(URLSearchParams.prototype, paramsMethods);
    define(URLSearchParams.prototype, Symbol.iterator, markNative(function values() {
      return this._entries[Symbol.iterator]();
    }, "values"), { writable: true, enumerable: false, configurable: true });
    tag(URLSearchParams.prototype, "URLSearchParams");
    markNative(URLSearchParams, "URLSearchParams");
    define(g, "URLSearchParams", URLSearchParams, {
      writable: true,
      enumerable: false,
      configurable: true
    });
  }

  /* ── TextEncoder / TextDecoder ───────────────────────────────── */

  function utf8Encode(input) {
    var text = String(input);
    var bytes = [];
    for (var i = 0; i < text.length; i++) {
      var code = text.codePointAt(i);
      if (code > 0xffff) i++;
      if (code < 0x80) {
        bytes.push(code);
      } else if (code < 0x800) {
        bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
      } else if (code < 0x10000) {
        bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
      } else {
        bytes.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 63),
          0x80 | ((code >> 6) & 63),
          0x80 | (code & 63)
        );
      }
    }
    return bytes;
  }

  function utf8Decode(bytes) {
    var output = "";
    for (var i = 0; i < bytes.length; ) {
      var first = bytes[i++];
      var code;
      if (first < 0x80) {
        code = first;
      } else if (first < 0xe0) {
        code = ((first & 0x1f) << 6) | (bytes[i++] & 0x3f);
      } else if (first < 0xf0) {
        code = ((first & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
      } else {
        code =
          ((first & 0x07) << 18) |
          ((bytes[i++] & 0x3f) << 12) |
          ((bytes[i++] & 0x3f) << 6) |
          (bytes[i++] & 0x3f);
      }
      output += String.fromCodePoint(code);
    }
    return output;
  }

  function installTextCodec() {
    if (typeof g.TextEncoder !== "function") {
      function TextEncoder() {}
      methods(TextEncoder.prototype, {
        encode(input) {
          return new Uint8Array(utf8Encode(input));
        }
      });
      markNative(TextEncoder, "TextEncoder");
      define(g, "TextEncoder", TextEncoder, { writable: true, enumerable: false, configurable: true });
    }
    if (typeof g.TextDecoder !== "function") {
      function TextDecoder() {}
      methods(TextDecoder.prototype, {
        decode(input) {
          if (input === undefined || input === null) return "";
          var view = input instanceof Uint8Array ? input : new Uint8Array(input);
          return utf8Decode(view);
        }
      });
      markNative(TextDecoder, "TextDecoder");
      define(g, "TextDecoder", TextDecoder, { writable: true, enumerable: false, configurable: true });
    }
  }
` +
  SERIALIZER_SOURCE +
  String.raw`
  /* ── 导出给 installer 与宿主的接口 ───────────────────────────── */

  var encodeBase64 = btoa;
  var decodeBase64 = atob;

  return {
    global: g,
    config: cfg,
    isQuickJS: isQuickJS,
    windowProto: null,
    define: define,
    accessor: accessor,
    accessors: accessors,
    windowAccessors: windowAccessors,
    methods: methods,
    operations: operations,
    tag: tag,
    mark: markNative,
    illegal: illegalConstructor,
    defineClass: defineClass,
    now: now,
    timezoneOffset: clock.timezoneOffset,
    clock: clock,
    schedule: schedule,
    cancelTimer: cancel,
    advance: advance,
    drain: drain,
    mathRandom: mathRandom,
    entropyRandom: entropyRandom,
    installDateShim: installDateShim,
    installRandom: installRandom,
    installBase64: function () {
      define(g, "atob", markNative(function atob(input) {
        return decodeBase64(input);
      }, "atob"), { writable: true, enumerable: true, configurable: true });
      define(g, "btoa", markNative(function btoa(input) {
        return encodeBase64(input);
      }, "btoa"), { writable: true, enumerable: true, configurable: true });
    },
    installUrl: installUrl,
    installTextCodec: installTextCodec,
    parseUrl: parseUrl,
    log: log,
    serialize: serialize,
    ownKeys: getOwnPropertyNames,
    drainLogs: drainLogs,
    formatArgs: formatArgs
  };
})();
`;

/**
 * 环境源码收尾：把宿主需要的捕获函数短暂挂到 globalThis。
 *
 * 运行时会立刻取走引用并删除这些属性，用户代码执行期间它们不存在。
 */
export const ENVIRONMENT_EPILOGUE = String.raw`
Object.defineProperty(globalThis, "__cj_serialize", {
  value: __cj_helpers.serialize,
  writable: false,
  enumerable: false,
  configurable: true
});
Object.defineProperty(globalThis, "__cj_own_keys", {
  value: __cj_helpers.ownKeys,
  writable: false,
  enumerable: false,
  configurable: true
});
Object.defineProperty(globalThis, "__cj_drain_logs", {
  value: __cj_helpers.drainLogs,
  writable: false,
  enumerable: false,
  configurable: true
});
Object.defineProperty(globalThis, "__cj_advance", {
  value: __cj_helpers.advance,
  writable: false,
  enumerable: false,
  configurable: true
});
Object.defineProperty(globalThis, "__cj_drain", {
  value: __cj_helpers.drain,
  writable: false,
  enumerable: false,
  configurable: true
});
Object.defineProperty(globalThis, "__cj_now", {
  value: __cj_helpers.now,
  writable: false,
  enumerable: false,
  configurable: true
});
`;

/** 引导期暴露、随后必须删除的全局名。 */
export const BOOTSTRAP_GLOBALS = Object.freeze([
  "__cj_serialize",
  "__cj_own_keys",
  "__cj_drain_logs",
  "__cj_advance",
  "__cj_drain",
  "__cj_now",
]);
