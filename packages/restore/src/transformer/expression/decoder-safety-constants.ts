import type { Binding } from "@babel/traverse";

/** 沙箱执行允许暴露给候选函数的标准、确定性内建。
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
  // 沙箱对 Error.stack 做了去特征归一，与宿主栈文本不一致。
  "stack",
]);

export const MAX_FUNCTION_NODES = 5000;

/**
 * 重放路径允许更大的函数体：sojson 的字符串表 provider 有 5,523 个节点，
 * 旋转 IIFE 与解码器合计约 6,195 个节点。
 */
export const MAX_REPLAY_NODES = 20_000;

/** Dynamic-scope / global-write facts consumed by decoder guards. */
export interface DecoderTaint {
  readonly tainted: ReadonlySet<string>;
  readonly prototypeTainted: ReadonlySet<string>;
  readonly hasDirectEval: boolean;
  readonly hasDynamicCode: boolean;
  readonly hasWith: boolean;
}

/** Optional exact bindings proven safe by the resolver. */
export type AllowedDecodeBindings = ReadonlySet<Binding> | null;
