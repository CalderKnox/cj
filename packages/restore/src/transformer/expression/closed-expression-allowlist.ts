import { PURE_STRING_METHOD_NAMES } from "@cj/core/utils/string-method-names.js";

/**
 * 沙箱动态求值允许的确定性 API 白名单（单一来源）。
 *
 * 只收录“输入完全由原始值构成时，规范语义与引擎实现一致”的操作。刻意排除：
 * - `Math.random` 与依赖实现的超越函数（结果可能相差 ULP）；
 * - `toUpperCase` / `toLowerCase`（Unicode 大小写表随引擎版本变化）；
 * - 正则相关调用（`replace` / `split` / `match` 的 regex 形式与引擎 flags 相关）；
 * - 回调方法（`map` / `filter` / `reduce`）与任何返回对象 / 数组身份的值；
 * - 宿主 / IO / 时间 API。
 */

/** Unicode 大小写映射随引擎版本变化，只能交给宿主静态折叠。 */
const UNICODE_CASE_METHODS = new Set(["toUpperCase", "toLowerCase"]);

/** 原始字符串接收者上允许的方法；`split` / `replace` 只允许字符串形式实参。 */
export const CLOSED_STRING_METHODS = new Set([
  ...PURE_STRING_METHOD_NAMES.filter((name) => !UNICODE_CASE_METHODS.has(name)),
  "split",
  "replace",
]);

/** 字符串方法的结果类型；缺省为 string。 */
export const CLOSED_STRING_METHOD_RESULTS = new Map([
  ["indexOf", "number"],
  ["lastIndexOf", "number"],
  ["charCodeAt", "number"],
  ["codePointAt", "number"],
  ["includes", "boolean"],
  ["startsWith", "boolean"],
  ["endsWith", "boolean"],
  ["at", "unknown"],
  ["split", "array"],
]);

/** 数组字面量接收者上允许的方法（没有回调、没有身份泄漏）。 */
export const CLOSED_ARRAY_METHODS = new Map([
  ["join", "string"],
  ["slice", "array"],
  ["concat", "array"],
  ["reverse", "array"],
  ["flat", "array"],
  ["indexOf", "number"],
  ["lastIndexOf", "number"],
  ["includes", "boolean"],
  ["at", "unknown"],
  ["toString", "string"],
]);

/** number / boolean / bigint 原始值上允许的方法。 */
export const CLOSED_PRIMITIVE_METHODS = new Map([
  ["toString", "string"],
  ["valueOf", "unknown"],
]);

/** 未绑定全局函数调用及其结果类型。 */
export const CLOSED_GLOBAL_CALLS = new Map([
  ["String", "string"],
  ["Number", "number"],
  ["Boolean", "boolean"],
  ["BigInt", "bigint"],
  ["parseInt", "number"],
  ["parseFloat", "number"],
  ["isNaN", "boolean"],
  ["isFinite", "boolean"],
  ["encodeURI", "string"],
  ["encodeURIComponent", "string"],
  ["decodeURI", "string"],
  ["decodeURIComponent", "string"],
  ["atob", "string"],
  ["btoa", "string"],
  ["escape", "string"],
  ["unescape", "string"],
]);

/**
 * 全局对象上的静态方法：`{ objectName: { method: { kind, min, max } } }`。
 *
 * `min` / `max` 是允许的实参个数；固定参数签名同时要求没有 spread，
 * 避免把 `JSON.stringify(...args)` 这类形态交给沙箱做不同语义的调用。
 */
export const CLOSED_STATIC_CALLS = new Map([
  [
    "String",
    new Map([
      [
        "fromCharCode",
        { kind: "string", min: 0, max: Number.POSITIVE_INFINITY },
      ],
      [
        "fromCodePoint",
        { kind: "string", min: 0, max: Number.POSITIVE_INFINITY },
      ],
    ]),
  ],
  [
    "Number",
    new Map([
      ["isNaN", { kind: "boolean", min: 1, max: 1 }],
      ["isFinite", { kind: "boolean", min: 1, max: 1 }],
      ["isInteger", { kind: "boolean", min: 1, max: 1 }],
      ["isSafeInteger", { kind: "boolean", min: 1, max: 1 }],
      ["parseInt", { kind: "number", min: 1, max: 2 }],
      ["parseFloat", { kind: "number", min: 1, max: 1 }],
    ]),
  ],
  [
    "Math",
    new Map([
      ["abs", { kind: "number", min: 1, max: 1 }],
      ["ceil", { kind: "number", min: 1, max: 1 }],
      ["floor", { kind: "number", min: 1, max: 1 }],
      ["round", { kind: "number", min: 1, max: 1 }],
      ["trunc", { kind: "number", min: 1, max: 1 }],
      ["sign", { kind: "number", min: 1, max: 1 }],
      ["clz32", { kind: "number", min: 1, max: 1 }],
      ["fround", { kind: "number", min: 1, max: 1 }],
      ["min", { kind: "number", min: 0, max: Number.POSITIVE_INFINITY }],
      ["max", { kind: "number", min: 0, max: Number.POSITIVE_INFINITY }],
      ["imul", { kind: "number", min: 2, max: 2 }],
    ]),
  ],
  [
    "JSON",
    new Map([
      ["stringify", { kind: "string", min: 1, max: 1 }],
      ["parse", { kind: "unknown", min: 1, max: 1 }],
    ]),
  ],
  [
    "Object",
    new Map([
      ["keys", { kind: "array", min: 1, max: 1 }],
      ["values", { kind: "array", min: 1, max: 1 }],
      ["entries", { kind: "array", min: 1, max: 1 }],
      ["is", { kind: "boolean", min: 2, max: 2 }],
      ["hasOwn", { kind: "boolean", min: 2, max: 2 }],
    ]),
  ],
  [
    "Array",
    new Map([
      ["isArray", { kind: "boolean", min: 1, max: 1 }],
      ["from", { kind: "array", min: 1, max: 1 }],
    ]),
  ],
]);
