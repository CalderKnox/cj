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
export const HELPERS_SOURCE = String.raw`
var __cj_helpers = (function () {
  "use strict";
  var g = globalThis;
  var cfg = __cj_config;
  var limits = cfg.limits;

  var objectToString = Object.prototype.toString;
  var objectKeys = Object.keys;
  var getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  var getOwnPropertyNames = Object.getOwnPropertyNames;
  var defineProperty = Object.defineProperty;
  var arrayIsArray = Array.isArray;
  var numberIsFinite = Number.isFinite;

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
      nativeSet.add(fn);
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

  function nativeName(fn) {
    var name = "";
    try {
      name = typeof fn.name === "string" ? fn.name : "";
    } catch (error) {
      name = "";
    }
    // V8 对 bound function 的 toString 不显示目标名。
    if (/^bound /.test(name)) return "";
    return name;
  }

  function nativeToString() {
    var fn = this;
    if (typeof fn !== "function") return originalToString.call(fn);
    var source = "";
    try {
      source = originalToString.call(fn);
    } catch (error) {
      source = "";
    }
    if (
      nativeSet.has(fn) ||
      QUICKJS_NATIVE_SOURCE.test(source) ||
      V8_NATIVE_SOURCE.test(source)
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
    if (STACK_FORBIDDEN.test(location)) return null;
    // Windows 盘符只可能出现在 token 起始处；避免把 https 的冒号斜杠
    // 误判为宿主路径。
    if (/(?:^|\s)[A-Za-z]:[\\/]/.test(location)) return null;
    return location;
  }

  function normalizeStack(error, raw) {
    if (typeof raw !== "string" || raw.length === 0) return raw;
    var name = "Error";
    var message = "";
    try {
      name = String(error.name || "Error");
    } catch (ignoredName) {
      void ignoredName;
    }
    try {
      message = String(error.message || "");
    } catch (ignoredMessage) {
      void ignoredMessage;
    }
    var lines = raw.split("\n");
    var frames = [];
    for (var index = 0; index < lines.length; index++) {
      var line = lines[index];
      var frameName = "";
      var location = "";
      var named = /^\s*at (.+?) \((.+?):(\d+):(\d+)\)\s*$/.exec(line);
      if (named) {
        frameName = named[1];
        location = named[2] + ":" + named[3] + ":" + named[4];
      } else {
        var bare = /^\s*at (.+?):(\d+):(\d+)\s*$/.exec(line);
        if (!bare) continue;
        location = bare[1] + ":" + bare[2] + ":" + bare[3];
      }
      if (!sanitizeStackLocation(location)) continue;
      if (frameName === "<anonymous>" || frameName === "<eval>") {
        frames.push("    at " + location);
      } else {
        frames.push("    at " + frameName + " (" + location + ")");
      }
    }
    var header = message ? name + ": " + message : name;
    if (frames.length === 0) return header;
    return header + "\n" + frames.join("\n");
  }

  if (cfg.policy.scrubStack) {
    if (isQuickJS) {
      var stackDescriptor = getOwnPropertyDescriptor(Error.prototype, "stack");
      var nativeStackGetter = stackDescriptor && stackDescriptor.get;
      if (typeof nativeStackGetter === "function") {
        var normalizedStackGetter = function () {
          var raw;
          try {
            raw = nativeStackGetter.call(this);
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
      }
    } else if (typeof Error.captureStackTrace === "function") {
      var prepareStackTrace = function (error, frames) {
        var header = error && error.name ? String(error.name) : "Error";
        if (error && error.message) header += ": " + String(error.message);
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
            file.indexOf("node:") === 0 ||
            file.indexOf("file:") === 0 ||
            file.charAt(0) === "/" ||
            /^[A-Za-z]:[\\/]/.test(file)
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
            lines.push("    at " + frameName + " (" + location + ")");
          } else {
            lines.push("    at " + location);
          }
        }
        return lines.join("\n");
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
    if (clock.mode === "real") clock.now = realDateNow.call(Date);
    return clock.now;
  }

  var timers = [];
  var timerSequence = 1;

  function schedule(fn, delay, args, interval) {
    if (typeof fn !== "function") {
      throw new TypeError("Timer callback must be a function");
    }
    var ms = Number(delay);
    if (!numberIsFinite(ms) || ms < 0) ms = 0;
    var entry = {
      id: timerSequence++,
      at: now() + ms,
      fn: fn,
      args: args || [],
      interval: interval ? Math.max(ms, 1) : 0,
      active: true
    };
    timers.push(entry);
    return entry.id;
  }

  function cancel(id) {
    var numeric = Number(id);
    for (var i = 0; i < timers.length; i++) {
      if (timers[i].id === numeric) {
        timers[i].active = false;
        timers.splice(i, 1);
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
      clock.now = Math.max(clock.now, timer.at);
      if (timer.interval) {
        timer.at = clock.now + timer.interval;
      } else {
        timer.active = false;
        var index = timers.indexOf(timer);
        if (index >= 0) timers.splice(index, 1);
      }
      fired++;
      try {
        timer.fn.apply(undefined, timer.args);
      } catch (error) {
        log("error", ["timer callback threw", error]);
      }
    }
    return fired;
  }

  function advance(ms) {
    var delta = Number(ms);
    if (!numberIsFinite(delta) || delta < 0) delta = 0;
    var target = clock.now + delta;
    var fired = fireDue(target, 10000);
    clock.now = Math.max(clock.now, target);
    return fired;
  }

  /* 有界排空：跳到窗口内到期时刻；预算耗尽且仍有到期定时器时为截断。 */
  function drain(horizonMs, maxCallbacks) {
    var horizon = Number(horizonMs);
    if (!numberIsFinite(horizon) || horizon < 0) horizon = 0;
    var budget = Number(maxCallbacks);
    if (!numberIsFinite(budget) || budget < 0) budget = 0;
    budget = Math.floor(budget);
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

  function installDateShim() {
    var RealDate = Date;
    var readNow = now;
    function ShimDate(year, month, day, hours, minutes, seconds, millis) {
      if (!new.target) return new RealDate(now()).toString();
      if (arguments.length === 0) return Reflect.construct(RealDate, [now()], new.target);
      return Reflect.construct(RealDate, arguments, new.target);
    }
    Object.setPrototypeOf(ShimDate, RealDate);
    ShimDate.prototype = Object.create(RealDate.prototype);
    define(ShimDate.prototype, "constructor", ShimDate, {
      writable: true,
      enumerable: false,
      configurable: true
    });
    var names = getOwnPropertyNames(RealDate.prototype);
    for (var i = 0; i < names.length; i++) {
      if (names[i] === "constructor") continue;
      defineProperty(
        ShimDate.prototype,
        names[i],
        getOwnPropertyDescriptor(RealDate.prototype, names[i])
      );
    }
    define(ShimDate, "now", markNative(function now() {
      return readNow();
    }, "now"), { writable: true, enumerable: false, configurable: true });
    define(ShimDate, "parse", RealDate.parse, {
      writable: true,
      enumerable: false,
      configurable: true
    });
    define(ShimDate, "UTC", RealDate.UTC, {
      writable: true,
      enumerable: false,
      configurable: true
    });
    define(ShimDate.prototype, "getTimezoneOffset", markNative(function getTimezoneOffset() {
      return clock.timezoneOffset;
    }, "getTimezoneOffset"), { writable: true, enumerable: false, configurable: true });
    markNative(ShimDate, "Date");
    define(g, "Date", ShimDate, { writable: true, enumerable: false, configurable: true });
  }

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

  /* ── 日志与安全序列化 ────────────────────────────────────────── */

  var logs = [];
  var droppedLogs = 0;

  function safeName(fn) {
    try {
      return typeof fn.name === "string" ? fn.name : "";
    } catch (error) {
      return "";
    }
  }

  function safeLength(value) {
    try {
      var length = value.length;
      return numberIsFinite(length) ? Math.floor(length) : 0;
    } catch (error) {
      return 0;
    }
  }

  function safeTag(value) {
    try {
      return objectToString.call(value);
    } catch (error) {
      return "[object Unknown]";
    }
  }

  function numberNode(value) {
    if (value !== value) return { type: "number", value: "NaN" };
    if (value === Infinity) return { type: "number", value: "Infinity" };
    if (value === -Infinity) return { type: "number", value: "-Infinity" };
    if (value === 0 && 1 / value === -Infinity) return { type: "number", value: "-0" };
    return { type: "number", value: value };
  }

  function scrubStack(stack) {
    if (!cfg.policy.scrubStack) return stack;
    var forbidden = /(?:__cj_|cj-engine|node:|quickjs|\/Users\/|\/home\/|internal\/)/;
    return String(stack)
      .split("\n")
      .filter(function (line) {
        return !forbidden.test(line);
      })
      .join("\n");
  }

  function errorNode(error) {
    var node = {
      type: "error",
      name: safeName(error) || "Error",
      message: ""
    };
    try {
      node.name = String(error.name || node.name);
    } catch (ignored) {
      void ignored;
    }
    try {
      node.message = String(error.message || "");
    } catch (ignored) {
      void ignored;
    }
    if (cfg.policy.captureStack) {
      try {
        if (typeof error.stack === "string") node.stack = scrubStack(error.stack);
      } catch (ignored) {
        void ignored;
      }
    }
    return node;
  }

  function serialize(value) {
    var state = { truncated: false, seen: [] };
    var node = walk(value, 0, state);
    return { node: node, truncated: state.truncated };
  }

  function walk(value, depth, state) {
    var type = typeof value;
    try {
      if (value === null) return { type: "null" };
      if (type === "undefined") return { type: "undefined" };
      if (type === "boolean") return { type: "boolean", value: value };
      if (type === "number") return numberNode(value);
      if (type === "bigint") return { type: "bigint", value: String(value) };
      if (type === "symbol") {
        return { type: "symbol", description: typeof value.description === "string" ? value.description : "" };
      }
      if (type === "string") {
        if (value.length > limits.maxStringLength) {
          state.truncated = true;
          return { type: "string", value: value.slice(0, limits.maxStringLength), truncated: true };
        }
        return { type: "string", value: value };
      }
      if (type === "function") return { type: "function", name: safeName(value), length: safeLength(value) };
    } catch (error) {
      return { type: "opaque", tag: "Throwing" };
    }

    if (depth >= limits.maxResultDepth) {
      state.truncated = true;
      return { type: "truncated", reason: "depth" };
    }
    for (var s = 0; s < state.seen.length; s++) {
      if (state.seen[s] === value) {
        state.truncated = true;
        return { type: "truncated", reason: "cycle" };
      }
    }
    state.seen.push(value);

    try {
      var tagName = safeTag(value);
      if (tagName === "[object Date]") {
        return { type: "date", value: Number(value.getTime()) };
      }
      if (tagName === "[object RegExp]") {
        return { type: "regexp", source: String(value.source), flags: String(value.flags) };
      }
      if (tagName === "[object Error]") return errorNode(value);
      if (arrayIsArray(value)) return arrayNode(value, depth, state);
      if (tagName === "[object Map]") return mapNode(value, depth, state);
      if (tagName === "[object Set]") return setNode(value, depth, state);
      if (isTypedArray(value)) return typedNode(value, depth, state);
      return objectNode(value, depth, state);
    } finally {
      state.seen.pop();
    }
  }

  function isTypedArray(value) {
    if (typeof ArrayBuffer === "undefined" || typeof ArrayBuffer.isView !== "function") return false;
    if (!ArrayBuffer.isView(value)) return false;
    return safeTag(value) !== "[object DataView]";
  }

  function arrayNode(value, depth, state) {
    var length = safeLength(value);
    var limit = Math.min(length, limits.maxResultEntries);
    var items = [];
    for (var i = 0; i < limit; i++) {
      var item;
      try {
        item = walk(value[i], depth + 1, state);
      } catch (error) {
        item = { type: "opaque", tag: "Throwing" };
      }
      items.push(item);
    }
    if (length > limit) state.truncated = true;
    return { type: "array", items: items, truncated: length > limit };
  }

  function objectNode(value, depth, state) {
    var keys;
    try {
      keys = objectKeys(value);
    } catch (error) {
      return { type: "opaque", tag: "Unreadable" };
    }
    var limit = Math.min(keys.length, limits.maxResultEntries);
    var entries = [];
    for (var i = 0; i < limit; i++) {
      var key = keys[i];
      var node;
      try {
        var descriptor = getOwnPropertyDescriptor(value, key);
        if (descriptor && "value" in descriptor) {
          node = walk(descriptor.value, depth + 1, state);
        } else if (descriptor) {
          node = { type: "accessor", get: typeof descriptor.get === "function", set: typeof descriptor.set === "function" };
        } else {
          node = { type: "undefined" };
        }
      } catch (error) {
        node = { type: "opaque", tag: "Throwing" };
      }
      entries.push([key, node]);
    }
    if (keys.length > limit) state.truncated = true;
    return { type: "object", entries: entries, truncated: keys.length > limit, tag: safeTag(value) };
  }

  function mapNode(value, depth, state) {
    var entries = [];
    var truncated = false;
    try {
      value.forEach(function (entryValue, entryKey) {
        if (entries.length >= limits.maxResultEntries) {
          truncated = true;
          return;
        }
        entries.push([walk(entryKey, depth + 1, state), walk(entryValue, depth + 1, state)]);
      });
    } catch (error) {
      return { type: "opaque", tag: "Unreadable" };
    }
    if (truncated) state.truncated = true;
    return { type: "map", entries: entries, truncated: truncated };
  }

  function setNode(value, depth, state) {
    var items = [];
    var truncated = false;
    try {
      value.forEach(function (entryValue) {
        if (items.length >= limits.maxResultEntries) {
          truncated = true;
          return;
        }
        items.push(walk(entryValue, depth + 1, state));
      });
    } catch (error) {
      return { type: "opaque", tag: "Unreadable" };
    }
    if (truncated) state.truncated = true;
    return { type: "set", items: items, truncated: truncated };
  }

  function typedNode(value, depth, state) {
    var length = safeLength(value);
    var limit = Math.min(length, limits.maxResultEntries);
    var items = [];
    for (var i = 0; i < limit; i++) items.push(Number(value[i]));
    if (length > limit) state.truncated = true;
    var constructorName = "Uint8Array";
    try {
      constructorName = (value.constructor && value.constructor.name) || constructorName;
    } catch (ignored) {
      void ignored;
    }
    return { type: "typed", ctor: constructorName, items: items, truncated: length > limit };
  }

  function preview(value, depth, seen) {
    var type = typeof value;
    if (value === null) return "null";
    if (type === "undefined") return "undefined";
    if (type === "string") return value.length > 200 ? value.slice(0, 200) + "…" : value;
    if (type === "number") return Object.is(value, -0) ? "-0" : String(value);
    if (type === "bigint") return String(value) + "n";
    if (type === "boolean") return value ? "true" : "false";
    if (type === "symbol") return "Symbol(" + (value.description || "") + ")";
    if (type === "function") return "[Function " + safeName(value) + "]";
    if (depth > 2) return "[" + safeTag(value).slice(8, -1) + "]";
    for (var s = 0; s < seen.length; s++) if (seen[s] === value) return "[Circular]";
    seen.push(value);
    var output;
    try {
      if (value instanceof Date) {
        output = Number.isNaN(value.getTime()) ? "Date(Invalid)" : "Date(" + value.toISOString() + ")";
      } else if (value instanceof RegExp) {
        output = "RegExp(" + value.source + "/" + value.flags + ")";
      } else if (value instanceof Error) {
        output = "Error(" + value.name + ": " + value.message + ")";
      } else if (value instanceof Map) {
        var mapItems = [];
        var mapCount = 0;
        value.forEach(function (item, key) {
          if (mapCount >= 10) return;
          mapItems.push(preview(key, depth + 1, seen) + ": " + preview(item, depth + 1, seen));
          mapCount++;
        });
        output = "Map{" + mapItems.join(", ") + (value.size > 10 ? ", …" : "") + "}";
      } else if (value instanceof Set) {
        var setItems = [];
        var setCount = 0;
        value.forEach(function (item) {
          if (setCount >= 10) return;
          setItems.push(preview(item, depth + 1, seen));
          setCount++;
        });
        output = "Set{" + setItems.join(", ") + (value.size > 10 ? ", …" : "") + "}";
      } else if (arrayIsArray(value)) {
        var items = [];
        for (var i = 0; i < Math.min(value.length, 10); i++) items.push(preview(value[i], depth + 1, seen));
        output = "[" + items.join(", ") + (value.length > 10 ? ", …" : "") + "]";
      } else {
        var keys = objectKeys(value);
        var entries = [];
        for (var k = 0; k < Math.min(keys.length, 10); k++) {
          var descriptor = getOwnPropertyDescriptor(value, keys[k]);
          if (descriptor && "value" in descriptor) {
            entries.push(keys[k] + ": " + preview(descriptor.value, depth + 1, seen));
          }
        }
        output = "{" + entries.join(", ") + (keys.length > 10 ? ", …" : "") + "}";
      }
    } catch (error) {
      output = "[" + safeTag(value).slice(8, -1) + "]";
    }
    seen.pop();
    return output;
  }

  function formatArgs(args) {
    var parts = [];
    for (var i = 0; i < args.length; i++) parts.push(preview(args[i], 0, []));
    return parts.join(" ");
  }

  function log(level, args) {
    if (logs.length >= limits.maxLogEntries) {
      droppedLogs++;
      return;
    }
    logs.push({ level: level, text: formatArgs(args) });
  }

  function drainLogs() {
    var entries = logs.slice();
    logs.length = 0;
    var dropped = droppedLogs;
    droppedLogs = 0;
    return { entries: entries, dropped: dropped };
  }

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
  "__cj_drain_logs",
  "__cj_advance",
  "__cj_drain",
  "__cj_now",
]);
