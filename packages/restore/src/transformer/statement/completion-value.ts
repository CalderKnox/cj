import type { NodePath } from "@babel/traverse";

/**
 * 判断一条语句的完成值（completion value）是否可能传播到脚本顶层。
 *
 * 脚本 / `eval` 的完成值可被宿主观察。把 `a = 1;` 合并成
 * `var a = 1;` 会把表达式语句的完成值改成空值，从而改变：
 *
 *     var a; a = 1;   // 完成值 1
 *     var a = 1;      // 完成值 undefined
 *
 * 完成值传播的关键不是“必须是列表最后一条语句”，而是脚本 / 块 / case
 * 取**最后一条非空完成值**（Script Evaluation 与 Block / CaseBlock 的
 * `UpdateEmpty` 语义）。因此 `var a; a = 1; var b;` 的完成值仍是 1：
 * `var b;` 是空完成值，不会覆盖前面的 1。只有当列表里最后一条语句产生
 * 非空完成值时，当前值才被覆盖。
 *
 * 该判定是**保守过近似**：只在能证明“值不会传播”时才返回 false；
 * 拿不准时返回 true，宁可少合并也不改变可观察行为。这里只把规范保证
 * “必然产生非空完成值”的语句（表达式语句、`if` / `switch` / `try` /
 * 循环）视为覆盖前值；声明 / 空语句 / `debugger` 视为恒为空完成值而跳过；
 * 其余语句（`break` / `continue` / `throw`、块、labeled、`with` 等）都可能
 * 保留当前值，因此一律按“可能传播”处理。覆盖判断必须与传播链做**合取**：
 * 内层值一旦被某一层列表覆盖，外层列表保留的是被覆盖后的值，而不是内层的值。
 *
 * 函数体 / 类静态块 / 类体内部的完成值不参与调用结果或类定义，因此
 * 向上遇到这些边界时一律返回 false。
 *
 */
export function isProgramCompletionPosition(path: NodePath) {
  let current: NodePath = path;
  // 当前语句的完成值是否可能恰好是 `current` 的完成值。一旦某层语句列表
  // 用非空完成值覆盖了它，后续外层列表无论是否“保留”都不会让它复活。
  let mayPropagate = true;

  while (current?.parentPath) {
    const parent = current.parentPath;

    // 完成值不能离开函数 / 类静态块 / 类体：调用结果与类定义都不暴露它。
    if (parent.isFunction() || parent.isStaticBlock() || parent.isClassBody()) {
      return false;
    }

    if (parent.isProgram()) {
      // ES module 没有脚本完成值，合并不会改变可观察行为。
      if (parent.node.sourceType === "module") {
        return false;
      }

      return mayPropagate && valueSurvivesList(current, parent.get("body"));
    }

    if (parent.isBlockStatement()) {
      mayPropagate =
        mayPropagate && valueSurvivesList(current, parent.get("body"));
      current = parent;
      continue;
    }

    if (parent.isIfStatement()) {
      if (current.key === "consequent" || current.key === "alternate") {
        current = parent;
        continue;
      }

      return false;
    }

    if (
      parent.isWhileStatement() ||
      parent.isDoWhileStatement() ||
      parent.isForStatement() ||
      parent.isForInStatement() ||
      parent.isForOfStatement()
    ) {
      if (current.key === "body") {
        current = parent;
        continue;
      }

      return false;
    }

    if (parent.isSwitchCase()) {
      // case 的完成值同样取 consequent 的最后一条非空值；后面的语句若
      // 是声明 / 空语句 / `break`，都不会覆盖当前值。
      mayPropagate =
        mayPropagate && valueSurvivesList(current, parent.get("consequent"));
      current = parent;
      continue;
    }

    if (parent.isSwitchStatement()) {
      current = parent;
      continue;
    }

    if (parent.isCatchClause()) {
      current = parent;
      continue;
    }

    if (parent.isTryStatement()) {
      if (
        current.key === "block" ||
        current.key === "handler" ||
        current.key === "finalizer"
      ) {
        current = parent;
        continue;
      }

      return false;
    }

    if (parent.isLabeledStatement() || parent.isWithStatement()) {
      current = parent;
      continue;
    }

    // 其他结构：完成值不会传播到脚本顶层。
    return false;
  }

  return false;
}

/**
 * `current` 的完成值是否可能成为 `list` 的最后一条非空完成值。
 *
 * 列表语义是 `UpdateEmpty`：后续语句只在产生非空完成值时才会覆盖当前值。
 * 这里跳过可证明完成值为空的语句；遇到第一条可能非空的语句时，只有它
 * 必然产生非空完成值才判定当前值被覆盖，否则保守地视为“可能保留”。
 */
function valueSurvivesList(current: NodePath, list: readonly NodePath[]) {
  if (!Array.isArray(list) || list.length === 0) {
    return false;
  }

  const index = list.findIndex((entry) => entry.node === current.node);

  // 定位失败说明 AST 与预期不符：保守地认为值可能传播。
  if (index === -1) {
    return true;
  }

  for (let i = index + 1; i < list.length; i++) {
    // 声明 / 空语句 / `debugger` 的完成值为空，不会覆盖当前值，继续向后看。
    const statement = list[i];

    if (!statement || alwaysEmptyCompletion(statement)) {
      continue;
    }

    // 第一条可能产生非空完成值的语句决定结果：它必然覆盖时当前值才安全。
    return !alwaysOverwrites(statement);
  }

  // 当前语句是最后一条，或者后续语句都是空完成值：当前值就是最后非空值。
  return true;
}

/** 该语句的完成值是否恒为空（不覆盖列表之前的值）。 */
function alwaysEmptyCompletion(statementPath: NodePath) {
  return (
    statementPath.isVariableDeclaration() ||
    statementPath.isFunctionDeclaration() ||
    statementPath.isClassDeclaration() ||
    statementPath.isEmptyStatement() ||
    statementPath.isDebuggerStatement()
  );
}

/** 该语句是否必然产生非空完成值，从而覆盖列表之前的值。 */
function alwaysOverwrites(statementPath: NodePath) {
  // 表达式语句的完成值就是表达式本身的值（包括显式的 undefined），
  // 恒为非空，因此一定会覆盖掉当前值。
  if (statementPath.isExpressionStatement()) {
    return true;
  }

  // 以下语句在规范里都以 `UpdateEmpty(..., undefined)` 收尾，或把循环
  // 累积值作为 `NormalCompletion(V)` 返回：即使分支未执行 / body 为空，
  // 完成值也是 undefined（非空），同样会覆盖当前值。
  //
  // 注意：`BlockStatement`（空块可能保留前值）、`LabeledStatement` 与
  // `WithStatement` 不在此列，保守地按“可能保留”处理。
  return (
    statementPath.isIfStatement() ||
    statementPath.isSwitchStatement() ||
    statementPath.isTryStatement() ||
    statementPath.isWhileStatement() ||
    statementPath.isDoWhileStatement() ||
    statementPath.isForStatement() ||
    statementPath.isForInStatement() ||
    statementPath.isForOfStatement()
  );
}
