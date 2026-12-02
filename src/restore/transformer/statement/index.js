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

export { parenthesizeConditions } from "./parenthesize-conditions.js";

export {
  getNextStatementSibling,
  isStatementListParent,
  removeStatementOrEmpty,
  replaceStatementWithStatements,
} from "./statement.js";
