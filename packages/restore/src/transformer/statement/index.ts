export {
  canReplaceWithStringLiteral,
  isInDirectivePrologue,
  isInEffectiveDirectivePrologue,
  isInEffectiveDirectivePrologueIgnoring,
  isStringLiteralExpression,
  protectDirectives,
  protectParenthesizedPrologueStrings,
  removalPromotesDirective,
} from "./directive.js";

export { convertExpressionsToIf } from "./expression-to-if.js";

export { dropUnusedCatchBinding } from "./drop-unused-catch-binding.js";

export { parenthesizeConditions } from "./parenthesize-conditions.js";

export { splitSequences } from "./split-sequences.js";

export {
  getNextStatementSibling,
  isStatementListParent,
  removeStatementOrEmpty,
  replaceStatementWithStatements,
} from "./statement.js";
