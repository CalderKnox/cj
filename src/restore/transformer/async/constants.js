/**
 * Async/await reconstruction 的稳定常量。
 *
 * `pass` / `check` / `code` 是裁决日志的公共契约；子模块只从这里引用，
 * 避免同一字符串在多个实现点漂移。
 */

export const ASYNC_AWAIT_PASS = "asyncAwait";
export const ASYNC_AWAIT_PLUGIN_NAME = "async-await-reconstruction";

export const KIND = "promise-chain-to-async";

/** `check` 守卫族；`code` 是具体拒绝码。 */
export const ASYNC_AWAIT_CHECKS = Object.freeze({
  dynamicScope: "dynamic-scope",
  nativePromise: "native-promise",
  functionUsage: "function-shape",
  identityEscape: "no-identity-escape",
  thisStable: "this-stable",
  lexicalBindings: "lexical-bindings",
  exceptionSemantics: "exception-semantics",
  microtaskOrder: "microtask-order",
  callbackContract: "callback-shape",
  generatorInterop: "generator-interop",
  supportedBody: "supported-body",
  accept: "native-promise-chain",
});

export const LINK_NAMES = new Set(["then", "catch", "finally"]);

export const PROMISE_ROOT_METHODS = new Set([
  "resolve",
  "reject",
  "all",
  "allSettled",
  "race",
  "any",
]);

export const PROMISE_ARRAY_METHODS = new Set([
  "all",
  "allSettled",
  "race",
  "any",
]);

export const HELPER_NAMES = new Set(["__awaiter", "__generator"]);

export const GLOBAL_OBJECT_NAMES = new Set([
  "globalThis",
  "window",
  "self",
  "global",
]);

export const DEFINE_METHODS = new Set([
  "defineProperty",
  "defineProperties",
  "assign",
  "set",
  "setPrototypeOf",
]);

/** 能承载 `Object.defineProperty` / `Reflect.set` 等改写 API 的接收者。 */
export const DEFINE_RECEIVERS = new Set([
  "Object",
  "Reflect",
  ...GLOBAL_OBJECT_NAMES,
]);
