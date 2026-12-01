export {
  canReplaceWithStringLiteral,
  isInDirectivePrologue,
  protectDirectives,
  protectParenthesizedPrologueStrings,
} from "./directive.js";
export { convertExpressionsToIf } from "./expression-to-if.js";
export {
  getNextStatementSibling,
  isStatementListParent,
  removeStatementOrEmpty,
  replaceStatementWithStatements,
} from "./statement.js";
