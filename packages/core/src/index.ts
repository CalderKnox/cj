export { generate, transformSync } from "./utils/babel.js";
export {
  assertNoPathCollision,
  readTextFile,
  writeTextFile,
} from "./utils/fs.js";
export {
  GLOBAL_MEMBER_WILDCARD,
  beginGlobalAnalysisRound,
  collectGlobalMemberWrites,
  collectGlobalTaint,
  dynamicScopeReason,
  isGlobalObjectAliasRisk,
  isPrototypeTainted,
  isUnshadowedGlobal,
} from "./utils/globals.js";
export {
  PROTOTYPE_WILDCARD,
  addPrototypeName,
  descriptorIsObservable,
  descriptorsHaveUnobservable,
  isDynamicCallee,
  isGlobalObjectExpression,
  isReflectPrototypeWrite,
  staticDescriptorObject,
  staticMemberName,
  staticObjectKey,
} from "./utils/globals-dynamic-code.js";
export { isAlive } from "./utils/path.js";
export {
  collectPatternNames,
  functionBindingOf,
  getVarScope,
  isGlobalBindingWritableByDynamicCode,
  isImmutableExpressionNameBinding,
  isNonWritableGlobalBinding,
  isSameBinding,
  isScopeInside,
} from "./utils/scope.js";
export {
  PURE_STRING_METHOD_NAMES,
  PURE_STRING_METHOD_NAME_SET,
  isPureStringMethodName,
  pureStringMethodNameSet,
} from "./utils/string-method-names.js";
export { assertTestHookAllowed, isTestProcess } from "./utils/test-hooks.js";

export { isArithmeticBody, isWritePosition } from "./shared/ast-predicates.js";
export { boundaryValues } from "./shared/boundary-values.js";
export { ROUND_BUDGETS, fixpointStopReason } from "./shared/budgets.js";
export {
  applyBinaryOperator,
  applyUnaryOperator,
  evaluateConstant,
} from "./shared/constant-eval.js";
export {
  iterateToFixpoint,
  iterateToFixpointAsync,
} from "./shared/fixpoint.js";

export {
  CJ_ERROR_DEFINITIONS,
  CjError,
  ERROR_ENVELOPE_SCHEMA_VERSION,
  createErrorEnvelope,
  describeErrorCause,
  errorDefinition,
  isCjError,
  isKnownErrorCode,
  mapErrorToStderr,
  normalizeError,
  sanitizeJsonValue,
  sanitizeText,
  serializeErrorEnvelope,
  stableJsonStringify,
  toSafeJsonObject,
} from "./errors.js";
export type {
  CjErrorCategory,
  CjErrorCode,
  CjErrorDefinition,
  CjErrorEnvelope,
  CjErrorOptions,
  NormalizedCjError,
  SafeErrorCause,
  SafeJsonObject,
  SafeJsonValue,
  StderrMappingOptions,
  StderrMappingResult,
} from "./errors.js";
export { EVENT_SINK_SCHEMA_VERSION, createEventSink } from "./observability.js";
export type { CjEvent, EventSink, EventSinkOptions } from "./observability.js";
export {
  SCHEMA_COMPATIBILITY_MATRIX,
  SCHEMA_VERSION_REGISTRY,
  assertDocumentSchemaVersion,
  assertSchemaVersion,
  checkSchemaVersion,
  getSchemaEntry,
  isSchemaKind,
  isSchemaVersionSupported,
  knownSchemaKinds,
  schemaVersionOf,
} from "./schema-versions.js";
export type {
  SchemaCheckResult,
  SchemaCompatibilityPolicy,
  SchemaCompatibilityRow,
  SchemaKind,
  SchemaMissingPolicy,
  SchemaVersionEntry,
  SchemaVersionValue,
} from "./schema-versions.js";
