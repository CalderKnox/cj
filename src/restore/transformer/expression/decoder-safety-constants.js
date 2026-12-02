/**
 * 沙箱执行允许暴露给候选函数的标准、确定性内建。
 *
 * 不在白名单中的全局（window / process / Date / fetch / Function / eval…）
 * 会让候选被拒绝。
 */

const TYPED_ARRAYS = [
  "Uint8Array",
  "Uint8ClampedArray",
  "Uint16Array",
  "Uint32Array",
  "Int8Array",
  "Int16Array",
  "Int32Array",
  "Float32Array",
  "Float64Array",
];

export const SAFE_CALL_GLOBALS = new Set([
  "String",
  "Number",
  "Boolean",
  "BigInt",
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "encodeURIComponent",
  "decodeURIComponent",
  "atob",
  "btoa",
  "Array",
  "ArrayBuffer",
  "DataView",
  "Error",
  "TypeError",
  "RangeError",
  ...TYPED_ARRAYS,
]);

export const SAFE_GLOBAL_OBJECTS = new Set([
  ...SAFE_CALL_GLOBALS,
  "Math",
  "JSON",
]);

export const SAFE_GLOBALS = new Set([
  ...SAFE_GLOBAL_OBJECTS,
  "Infinity",
  "NaN",
  "undefined",
]);

export const FORBIDDEN_MEMBER_NAMES = new Set([
  "constructor",
  "prototype",
  "__proto__",
]);

export const MAX_FUNCTION_NODES = 5000;
