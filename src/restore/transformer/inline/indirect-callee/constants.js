/**
 * 间接 callee 解析器共享常量与拒绝原因（Phase 2 P2-A）。
 *
 * 这些值同时是 resolver 的公共契约：`INDIRECT_REASONS` /
 * `DEFAULT_INDIRECT_BUDGETS` 由 `indirect-callee.js` 重新导出。
 */
export const INDIRECT_REASONS = Object.freeze({
  MULTIPLE_REACHING_DEFINITIONS: "multiple-reaching-definitions",
  MUTABLE_BINDING: "mutable-binding",
  GETTER_OR_PROXY: "getter-or-proxy",
  CALL_APPLY_BIND: "call-apply-bind",
  THIS_SENSITIVE: "this-sensitive",
  IDENTITY_ESCAPE: "identity-escape",
  BUDGET: "budget",
  DYNAMIC_SCOPE: "dynamic-scope",
  UNSUPPORTED_CALLEE: "unsupported-shape",
  IMPURE_ARGUMENT: "impure-argument",
  UNINITIALIZED: "uninitialized",
  NON_FUNCTION: "non-function",
});

export const DEFAULT_INDIRECT_BUDGETS = Object.freeze({
  maxExpressionNodes: 100,
  maxArguments: 8,
  maxTableEntries: 4096,
  maxAliasDepth: 8,
  maxStates: 512,
  maxStatements: 4096,
  maxDispatches: 1024,
  maxDepth: 64,
});

/** 会改写数组 / 对象自身的成员方法；名字与 `table-analysis.js` 保持一致。 */
export const MUTATING_METHODS = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
  "set",
  "delete",
  "clear",
  "add",
]);

/** 以“方法”形式逃逸 / 改变接收者的属性名。 */
export const CALL_LIKE_METHODS = new Set(["call", "apply", "bind"]);

/** 会观测函数身份 / name / length / prototype 的成员名。 */
export const IDENTITY_PROPERTIES = new Set([
  "name",
  "length",
  "prototype",
  "toString",
]);

export const EQUALITY_OPERATORS = new Set(["==", "===", "!=", "!=="]);

export const CHECK_ORDER = Object.freeze([
  "dynamic-scope-clean",
  "callee-resolved",
  "read-only-table",
  "immutable-binding",
  "no-accessor-or-proxy",
  "no-identity-escape",
  "this-insensitive",
  "within-budget",
  "initialization-order",
  "argument-purity",
  "supported-shape",
  "directive-position",
]);
