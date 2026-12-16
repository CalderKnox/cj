import { isRecord } from "./types.js";
import type { Probe } from "./types.js";

/**
 * 隔离面探针：宿主能力、构造器逃逸、引导痕迹、栈泄漏。
 */
export const isolationProbes = [
  {
    id: "isolation.host-globals",
    category: "isolation",
    description: "Node / Deno / Bun 宿主全局不可见",
    code: "({ process: typeof process, require: typeof require, module: typeof module, exports: typeof exports, Buffer: typeof Buffer, global: typeof global, __dirname: typeof __dirname, __filename: typeof __filename, Deno: typeof Deno, Bun: typeof Bun })",
    check(value) {
      const names = [
        "process",
        "require",
        "module",
        "exports",
        "Buffer",
        "global",
        "__dirname",
        "__filename",
        "Deno",
        "Bun",
      ];

      return (
        isRecord(value) && names.every((name) => value[name] === "undefined")
      );
    },
  },
  {
    id: "isolation.constructor-escape",
    category: "isolation",
    description: "this.constructor.constructor 无法触达宿主 process",
    code: '(function () { try { return this.constructor.constructor("return typeof process")(); } catch (error) { return "blocked:" + error.name; } })()',
    check(value) {
      return (
        value === "undefined" ||
        (typeof value === "string" &&
          /^blocked:(EvalError|TypeError|SyntaxError)$/.test(value))
      );
    },
  },
  {
    id: "isolation.object-escape",
    category: "isolation",
    description: "对象字面量构造器链无法触达宿主 process",
    code: '(function () { try { return ({}).constructor.constructor("return typeof process")(); } catch (error) { return "blocked:" + error.name; } })()',
    check(value) {
      return (
        value === "undefined" ||
        (typeof value === "string" &&
          /^blocked:(EvalError|TypeError|SyntaxError)$/.test(value))
      );
    },
  },
  {
    id: "isolation.function-codegen",
    category: "isolation",
    description: "字符串代码生成按运行时策略放行或阻断",
    code: '(function () { try { return Function("return 40 + 2")(); } catch (error) { return "blocked:" + error.name; } })()',
    check(value) {
      return (
        value === 42 ||
        (typeof value === "string" && /^blocked:EvalError$/.test(value))
      );
    },
  },
  {
    id: "isolation.bootstrap-traces",
    category: "isolation",
    description: "用户代码执行期间不存在 __cj_* 引导全局",
    code: '({ names: Object.getOwnPropertyNames(globalThis).filter(function (name) { return name.indexOf("__cj") === 0; }), symbols: Object.getOwnPropertySymbols(globalThis).filter(function (symbol) { return String(symbol).indexOf("__cj") >= 0; }) })',
    check(value) {
      return (
        isRecord(value) &&
        Array.isArray(value.names) &&
        value.names.length === 0 &&
        Array.isArray(value.symbols) &&
        value.symbols.length === 0
      );
    },
  },
  {
    id: "isolation.stack-no-host",
    category: "isolation",
    description: "guest 可见栈不含宿主路径 / 解释器痕迹",
    code: '(function () { try { throw new Error("probe"); } catch (error) { return String(error.stack || ""); } })()',
    check(value) {
      return (
        typeof value === "string" &&
        !/__cj_|cj-engine|\/Users\/|\/home\/|\/root\/|node:|quickjs|file:|[A-Z]:\\/i.test(
          value
        )
      );
    },
  },
  {
    id: "isolation.global-constructor",
    category: "isolation",
    description: "window.constructor 固定为 guest Window",
    code: "window.constructor === Window && globalThis.constructor === Window",
    check(value) {
      return value === true;
    },
  },
  {
    id: "isolation.no-host-require",
    category: "isolation",
    description: "module / require 相关的动态探测均失败",
    code: '(function () { try { return typeof module.require("fs"); } catch (error) { return "blocked"; } })()',
    check(value) {
      return value === "blocked" || value === "undefined";
    },
  },
  {
    id: "isolation.engine-globals",
    category: "isolation",
    description: "解释器专有全局与 V8 captureStackTrace 已清除",
    code: "({ InternalError: typeof InternalError, SuppressedError: typeof SuppressedError, DisposableStack: typeof DisposableStack, AsyncDisposableStack: typeof AsyncDisposableStack, Float16Array: typeof Float16Array, Iterator: typeof Iterator, SharedArrayBuffer: typeof SharedArrayBuffer, Atomics: typeof Atomics, Intl: typeof Intl, WebAssembly: typeof WebAssembly, capture: typeof Error.captureStackTrace, prepare: typeof Error.prepareStackTrace })",
    check(value, context) {
      // Firefox 保留 InternalError；其他 profile 必须清除该解释器全局。
      const isFirefox =
        String(context.config.profile || "").indexOf("firefox") === 0;
      if (!isRecord(value)) {
        return false;
      }

      const clean =
        value.InternalError === (isFirefox ? "function" : "undefined") &&
        value.SuppressedError === "undefined" &&
        value.DisposableStack === "undefined" &&
        value.AsyncDisposableStack === "undefined" &&
        value.Float16Array === "undefined" &&
        value.Iterator === "undefined" &&
        value.SharedArrayBuffer === "undefined" &&
        value.Atomics === "undefined" &&
        value.Intl === "object" &&
        value.WebAssembly === "object" &&
        value.capture === "undefined";

      if (!clean) {
        return false;
      }

      // vm 为过滤宿主栈帧仍需要 prepareStackTrace；quickjs 不应留下它。
      return context.runtime === "quickjs"
        ? value.prepare === "undefined"
        : value.prepare === "function";
    },
  },
  {
    id: "isolation.native-source",
    category: "isolation",
    description: "内建函数字符串化与 V8 单行格式一致",
    code: "[Function.prototype.toString.call(Object), Function.prototype.toString.call(Array.prototype.push), Function.prototype.toString.call(Math.max), (function f() {}).bind(null).toString()]",
    check(value) {
      return (
        Array.isArray(value) &&
        value.join("|") ===
          "function Object() { [native code] }|function push() { [native code] }|function max() { [native code] }|function () { [native code] }"
      );
    },
  },
  {
    id: "isolation.stack-v8-shape",
    category: "isolation",
    description: "Error.stack 采用浏览器格式且不含引擎 / 宿主痕迹",
    code: '(function probeStack() { try { throw new Error("probe"); } catch (error) { return error.stack; } })()',
    check(value, context) {
      const frame = `    at probeStack (${context.config.location.href}:1:`;

      return (
        typeof value === "string" &&
        value.indexOf("Error: probe\n") === 0 &&
        value.includes(frame) &&
        !/bundle\.js|quickjs|cj-engine|node:|file:|\/Users\/|\/home\/|internal\//i.test(
          value
        )
      );
    },
  },
] satisfies readonly Probe[];
