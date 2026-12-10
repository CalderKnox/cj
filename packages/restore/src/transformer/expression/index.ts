export { isSimpleAssignmentTo, isUnchainedAssignmentTo } from "./assignment.js";

export { foldConstants } from "./constant-folding.js";

export { foldHybridConstants } from "./fold-hybrid-constants.js";

export { foldLocalConstants } from "./constant-propagation.js";

export { scalarPropagation } from "./scalar-propagation.js";

export { foldRightHandSides } from "./right-value-folding.js";

export { decodeStringLiterals } from "./decode-literals.js";

export { executeDecoderCalls } from "./execute-decoder.js";

export { foldDecoderCalls } from "./decoder-calls.js";

export { evaluateConstant } from "./evaluator.js";

export { toLiteralNode } from "./literal-node.js";

export { normalizeLiterals } from "./literal-normalizer.js";

export { resolveMemberAccess } from "./member-access.js";

export { resolveJsonLiterals } from "./json-literal.js";

export { resolveNumericBuiltins } from "./numeric-builtins.js";

export { resolveObjectGlobals } from "./object-globals.js";

export { resolveSplitProjections } from "./split-projection.js";

export { resolveArrayProjections } from "./array-projection.js";

export { desugarRegExp } from "./regexp-literal.js";

export { flattenSequenceExpression } from "./sequence.js";

export { isStaticInitializer } from "./static-initializer.js";
