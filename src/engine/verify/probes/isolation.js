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

      return names.every((name) => value[name] === "undefined");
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
        /^blocked:(EvalError|TypeError|SyntaxError)$/.test(value)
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
        /^blocked:(EvalError|TypeError|SyntaxError)$/.test(value)
      );
    },
  },
  {
    id: "isolation.function-codegen",
    category: "isolation",
    description: "字符串代码生成按运行时策略放行或阻断",
    code: '(function () { try { return Function("return 40 + 2")(); } catch (error) { return "blocked:" + error.name; } })()',
    check(value) {
      return value === 42 || /^blocked:EvalError$/.test(value);
    },
  },
  {
    id: "isolation.bootstrap-traces",
    category: "isolation",
    description: "用户代码执行期间不存在 __cj_* 引导全局",
    code: '({ names: Object.getOwnPropertyNames(globalThis).filter(function (name) { return name.indexOf("__cj") === 0; }), symbols: Object.getOwnPropertySymbols(globalThis).filter(function (symbol) { return String(symbol).indexOf("__cj") >= 0; }) })',
    check(value) {
      return value.names.length === 0 && value.symbols.length === 0;
    },
  },
  {
    id: "isolation.stack-no-host",
    category: "isolation",
    description: "guest 可见栈不含宿主路径 / 解释器痕迹",
    code: '(function () { try { throw new Error("probe"); } catch (error) { return String(error.stack || ""); } })()',
    check(value) {
      return !/__cj_|cj-engine|\/Users\/|\/home\/|\/root\/|node:|quickjs|file:|[A-Za-z]:\\/i.test(
        value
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
];
