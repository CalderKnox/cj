import type { NodePath } from "@babel/traverse";

/**
 * case 中除终止符外的语句是否可控地移入顺序 block：
 * - 不允许作用域相关声明（let/const/function/class）；
 * - 不允许 abrupt control flow（return/throw/break/continue/with/await/yield/import）。
 */
export function isCaseBodySafe(statementPaths: readonly NodePath[]) {
  for (const statementPath of statementPaths) {
    if (
      statementPath.isFunctionDeclaration() ||
      statementPath.isClassDeclaration() ||
      statementPath.isReturnStatement() ||
      statementPath.isThrowStatement() ||
      statementPath.isBreakStatement() ||
      statementPath.isContinueStatement() ||
      statementPath.isWithStatement()
    ) {
      return false;
    }

    if (
      statementPath.isVariableDeclaration() &&
      statementPath.node.kind !== "var"
    ) {
      return false;
    }

    let unsafe = false;

    statementPath.traverse({
      Function(path) {
        // 块级 FunctionDeclaration 在 sloppy 函数里会通过 Annex B 提升出
        // 函数作用域绑定；丢弃 / 复制 case 语句会改变该绑定的存在性与值。
        if (path.isFunctionDeclaration()) {
          unsafe = true;
        }

        path.skip();
      },
      Class(path) {
        path.skip();
      },
      ReturnStatement() {
        unsafe = true;
      },
      ThrowStatement() {
        unsafe = true;
      },
      BreakStatement() {
        unsafe = true;
      },
      ContinueStatement() {
        unsafe = true;
      },
      WithStatement() {
        unsafe = true;
      },
      AwaitExpression() {
        unsafe = true;
      },
      YieldExpression() {
        unsafe = true;
      },
      ImportExpression() {
        unsafe = true;
      },
    });

    if (unsafe) {
      return false;
    }
  }

  return true;
}
