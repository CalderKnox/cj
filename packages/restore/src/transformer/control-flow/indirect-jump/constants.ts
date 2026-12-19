/**
 * 间接跳转 resolver 的稳定 reason / code 与预算常量。
 *
 * 这些值是公共契约的一部分：`indirect-jump.js` 会原样 re-export
 * `JUMP_REASONS` / `JUMP_CODES`，测试与接入方依赖其字符串内容。
 */

export const JUMP_REASONS = Object.freeze({
  BUDGET: "budget",
  CALL_APPLY_BIND: "call-apply-bind",
  DYNAMIC_SCOPE: "dynamic-scope",
  DYNAMIC_WRITE: "dynamic-write",
  GETTER_OR_PROXY: "getter-or-proxy",
  IDENTITY_ESCAPE: "identity-escape",
  MULTIPLE_REACHING_DEFINITIONS: "multiple-reaching-definitions",
  MUTABLE_BINDING: "mutable-binding",
  RECURSION: "recursion",
  SIDE_EFFECTFUL_KEY: "side-effectful-key",
  UNINITIALIZED: "uninitialized",
  UNSUPPORTED_STRUCTURE: "unsupported-shape",
});

export const JUMP_CODES = Object.freeze({
  ACCESSOR: "accessor",
  ALIAS_CYCLE: "alias-cycle",
  ALIAS_DEPTH: "alias-depth",
  ASSIGNMENT_INDEX: "assignment-index",
  BUDGET_EXHAUSTED: "budget-exhausted",
  CALL_APPLY_BIND: "call-apply-bind",
  CALL_INDEX: "call-index",
  DIRECT_EVAL: "direct-eval",
  DUPLICATE_CASE: "duplicate-case",
  ENTRY_NOT_PROVABLE: "entry-not-provable",
  FALLTHROUGH: "fallthrough",
  FUNCTION_CONSTRUCTOR: "function-constructor",
  GLOBAL_ALIAS_WRITE: "global-alias-write",
  LABELED_JUMP: "labeled-jump",
  MISSING_PATH: "missing-path",
  MULTIPLE_DEFINITIONS: "multiple-definitions",
  MULTIPLE_TABLES: "multiple-tables",
  NON_CONSTANT_CASE_TEST: "non-constant-case-test",
  NON_PRIMITIVE_CASE_TEST: "non-primitive-case-test",
  NON_PRIMITIVE_TABLE_VALUE: "non-primitive-table-value",
  NON_PRIMITIVE_TRANSITION: "non-primitive-transition",
  NON_STATIC_INDEX: "non-static-index",
  NON_STATIC_TABLE_KEY: "non-static-table-key",
  NOT_INDIRECT: "not-indirect",
  PROTO_KEY: "proto-key",
  PROXY: "proxy",
  SPARSE_TABLE: "sparse-table",
  STATE_BINDING_REASSIGNED: "state-binding-reassigned",
  STATE_EXTERNAL_READ: "state-external-read",
  STATE_EXTERNAL_WRITE: "state-external-write",
  STATE_MULTIPLE_DEFINITIONS: "state-multiple-definitions",
  TABLE_ENTRY_MISSING: "table-entry-missing",
  TABLE_ESCAPED: "table-escaped",
  TABLE_MUTATED: "table-mutated",
  TABLE_REASSIGNED: "table-reassigned",
  UNBOUND_STATE: "unbound-state",
  UNBOUND_TABLE: "unbound-table",
  UNSAFE_CASE_BODY: "unsafe-case-body",
  UNSAFE_TABLE: "unsafe-table",
  UNSUPPORTED_BRANCH: "unsupported-branch",
  UNSUPPORTED_GRAPH: "unsupported-graph",
  UNSUPPORTED_LOOP: "unsupported-loop",
  UNSUPPORTED_SELECTOR: "unsupported-selector",
  UNSUPPORTED_TABLE_STRUCTURE: "unsupported-table-shape",
  UNSUPPORTED_TRANSITION: "unsupported-transition",
  WITH_STATEMENT: "with-statement",
});

export const DEFAULT_BUDGETS = Object.freeze({
  maxStates: 512,
  maxStatements: 4096,
  maxTableEntries: 4096,
  maxTransitions: 1024,
});

/** 与 `reference/table-analysis.js:54` 的 `MAX_ALIAS_DEPTH` 对齐。 */
export const MAX_ALIAS_DEPTH = 8;

/**
 * 非破坏性数组方法：与 `reference/table-analysis.js:40-48` 的
 * `READ_ONLY_METHODS` 保持一致。这里只是失败路径的分类器使用，真正放行
 * 仍由 `safeLiteralTableForBinding` 决定。
 */
export const READ_ONLY_METHODS = new Set([
  "slice",
  "join",
  "concat",
  "indexOf",
  "lastIndexOf",
  "includes",
  "at",
]);

export const UNKNOWN_STATE = Symbol("unknown-state");
