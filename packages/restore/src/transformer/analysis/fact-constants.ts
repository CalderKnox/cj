/** 只读事实层的结果与稳定原因码常量。 */

/** 事实结论。 */
export const FACT_RESULTS = Object.freeze({
  PROVEN: "proven",
  UNKNOWN: "unknown",
  CONTRADICTED: "contradicted",
});

/** 稳定原因码；写入审计后不再改名。 */
export const FACT_REASONS = Object.freeze({
  SOURCE_FINGERPRINT_MISMATCH: "source-fingerprint-mismatch",
  STALE_SNAPSHOT: "stale-snapshot",
  MISSING_BINDING: "missing-binding",
  MISSING_DEPENDENCY: "missing-dependency",
  UNMAPPED_READ: "unmapped-read",
  AMBIGUOUS_LOCATION: "ambiguous-location",
  MISSING_LOCATION: "missing-location",
  DYNAMIC_SCOPE: "dynamic-scope",
  CLASS_EFFECT: "class-effect",
  NOT_CONVERGED: "not-converged",
  BUDGET_EXHAUSTED: "budget-exhausted",
  UNSUPPORTED_CONTROL: "unsupported-control",
  CLOSURE_WRITE: "closure-write",
  NON_WRITABLE_GLOBAL: "non-writable-global",
  DYNAMIC_CODE_GLOBAL_WRITE: "dynamic-code-global-write",
  GLOBAL_ALIAS_WRITE: "global-alias-write",
  UNINITIALIZED: "uninitialized",
  NON_CONSTANT_JOIN: "non-constant-join",
  SIGNED_ZERO_AMBIGUITY: "signed-zero-ambiguity",
  SAME_NODE_WRITE: "same-node-write",
  NOT_PROVEN: "not-proven",
  CONTRADICTED: "contradicted",
});
