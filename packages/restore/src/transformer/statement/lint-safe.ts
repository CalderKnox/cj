import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

/**
 * 该表达式放在语句位置不会触发 `no-unused-expressions`。
 *
 * 结构变换把值被丢弃的表达式提升为独立语句时必须使用该白名单：clean 的
 * 差分 oxlint 门禁把新引入的诊断视为失败，`x;` / `tag\`x\`;` 这类语句虽然
 * 语义正确，但会新增 lint 诊断。
 */
export function isLintSafeStatementExpression(node: t.Expression): boolean {
  if (
    t.isAssignmentExpression(node) ||
    t.isUpdateExpression(node) ||
    t.isCallExpression(node) ||
    t.isNewExpression(node) ||
    t.isAwaitExpression(node) ||
    t.isYieldExpression(node)
  ) {
    return true;
  }

  if (t.isUnaryExpression(node) && node.operator === "delete") {
    return true;
  }

  return (
    t.isSequenceExpression(node) &&
    node.expressions.every(isLintSafeStatementExpression)
  );
}

/**
 * 语句是否位于同一语句列表中无条件终止语句（return / throw / break /
 * continue）之后。不可达代码保持原样：拆分只会把一条 `no-unreachable`
 * 诊断变成多条，让差分类 lint 门禁误判为“新引入诊断”。
 */
export function isAfterUnconditionalTerminator(path: NodePath) {
  const parent = path.parentPath;

  if (!parent) {
    return false;
  }

  let list: readonly t.Statement[] | null = null;

  if (parent.isSwitchCase()) {
    list = parent.node.consequent;
  } else if (
    parent.isProgram() ||
    parent.isBlockStatement() ||
    parent.isStaticBlock()
  ) {
    list = parent.node.body;
  }

  if (!Array.isArray(list)) {
    return false;
  }

  const index = list.indexOf(path.node);

  for (let i = index - 1; i >= 0; i--) {
    const previous = list[i];

    if (!previous) {
      continue;
    }

    if (t.isEmptyStatement(previous)) {
      continue;
    }

    return (
      t.isReturnStatement(previous) ||
      t.isThrowStatement(previous) ||
      t.isBreakStatement(previous) ||
      t.isContinueStatement(previous)
    );
  }

  return false;
}

const NON_OBSERVABLE_GLOBAL_NAMES = new Set(["undefined", "NaN", "Infinity"]);

/** 向上查找 Program 路径（含当前节点本身）。 */
export const findProgramPath: (path: NodePath) => NodePath<t.Program> | null = (
  path
) => {
  let current: NodePath | null = path;

  while (current) {
    if (current.isProgram()) {
      // SAFETY: the isProgram() guard proves the path node is a Program.
      return current as NodePath<t.Program>;
    }

    current = current.parentPath;
  }

  return null;
};

/**
 * 脚本顶层 `var` / 函数声明绑定是全局对象属性。宿主或先前脚本若在该全局
 * 名称上定义了访问器，读取绑定会执行 getter，因此不能按无副作用读取处理。
 * 模块顶层绑定不映射到全局对象。
 */
export function isObservableScriptGlobalBinding(
  binding: Binding | null | undefined,
  programPath: NodePath<t.Program> | null | undefined
) {
  if (!binding || !programPath) {
    return false;
  }

  if (programPath.node.sourceType === "module") {
    return false;
  }

  if (binding.kind !== "var" && binding.kind !== "hoisted") {
    return false;
  }

  return Boolean(
    binding.scope.path.isProgram() &&
    binding.scope.path.node === programPath.node
  );
}

/** 纯初始化器里是否包含会触发脚本全局访问器的 `typeof` 读取。 */
export const hasObservableGlobalTypeof: (
  node: t.Node | null | undefined,
  scope: Scope,
  programPath: NodePath<t.Program> | null | undefined
) => boolean = (node, scope, programPath) => {
  if (!node) {
    return false;
  }

  if (t.isUnaryExpression(node)) {
    if (node.operator === "typeof" && t.isIdentifier(node.argument)) {
      return isObservableScriptGlobalBinding(
        scope.getBinding(node.argument.name),
        programPath
      );
    }

    return hasObservableGlobalTypeof(node.argument, scope, programPath);
  }

  if (t.isParenthesizedExpression(node)) {
    return hasObservableGlobalTypeof(node.expression, scope, programPath);
  }

  if (t.isSequenceExpression(node)) {
    return node.expressions.some((expression) =>
      hasObservableGlobalTypeof(expression, scope, programPath)
    );
  }

  if (t.isConditionalExpression(node)) {
    return (
      hasObservableGlobalTypeof(node.test, scope, programPath) ||
      hasObservableGlobalTypeof(node.consequent, scope, programPath) ||
      hasObservableGlobalTypeof(node.alternate, scope, programPath)
    );
  }

  if (t.isArrayExpression(node)) {
    return node.elements.some(
      (element) =>
        element != null &&
        !t.isSpreadElement(element) &&
        hasObservableGlobalTypeof(element, scope, programPath)
    );
  }

  if (t.isObjectExpression(node)) {
    return node.properties.some(
      (property) =>
        t.isObjectProperty(property) &&
        ((property.computed &&
          hasObservableGlobalTypeof(property.key, scope, programPath)) ||
          hasObservableGlobalTypeof(property.value, scope, programPath))
    );
  }

  return false;
};

/**
 * `let a; a = <init>;` 合并为 `let a = <init>;` 后，`a` 在求值 `<init>`
 * 期间处于 TDZ。任何可能被 getter/`with` 动态解析的标识符读取都不能提前。
 */
export const hasUnsafeLetInitializerRead: (
  node: t.Node | null | undefined,
  scope: Scope,
  programPath: NodePath<t.Program> | null | undefined,
  underWith: boolean
) => boolean = (node, scope, programPath, underWith) => {
  if (!node) {
    return false;
  }

  // `!x` / `void x` / `typeof x` 仍会读取 x；递归避免漏掉一元运算符内的
  // 动态标识符读取（仍可能触发 getter / with 解析并在 TDZ 期间观察目标）。
  if (t.isUnaryExpression(node)) {
    return hasUnsafeLetInitializerRead(
      node.argument,
      scope,
      programPath,
      underWith
    );
  }

  if (t.isIdentifier(node)) {
    if (underWith) {
      return true;
    }

    const binding = scope.getBinding(node.name);

    if (!binding) {
      return !NON_OBSERVABLE_GLOBAL_NAMES.has(node.name);
    }

    if (isObservableScriptGlobalBinding(binding, programPath)) {
      return true;
    }

    // 词法绑定（let / const / class / module）在读取时可能尚未初始化（TDZ），
    // 提前到 `let a = <init>` 会让异常发生在 a 初始化之前，改变随后可观察的
    // 绑定状态（例如提前逃逸的闭包）。只有入口即初始化的绑定可以安全读取。
    return (
      binding.kind !== "var" &&
      binding.kind !== "param" &&
      binding.kind !== "hoisted"
    );
  }

  if (t.isParenthesizedExpression(node)) {
    return hasUnsafeLetInitializerRead(
      node.expression,
      scope,
      programPath,
      underWith
    );
  }

  if (t.isSequenceExpression(node)) {
    return node.expressions.some((expression) =>
      hasUnsafeLetInitializerRead(expression, scope, programPath, underWith)
    );
  }

  if (t.isConditionalExpression(node)) {
    return (
      hasUnsafeLetInitializerRead(node.test, scope, programPath, underWith) ||
      hasUnsafeLetInitializerRead(
        node.consequent,
        scope,
        programPath,
        underWith
      ) ||
      hasUnsafeLetInitializerRead(node.alternate, scope, programPath, underWith)
    );
  }

  if (t.isArrayExpression(node)) {
    return node.elements.some(
      (element) =>
        element != null &&
        !t.isSpreadElement(element) &&
        hasUnsafeLetInitializerRead(element, scope, programPath, underWith)
    );
  }

  if (t.isObjectExpression(node)) {
    return node.properties.some(
      (property) =>
        t.isObjectProperty(property) &&
        ((property.computed &&
          hasUnsafeLetInitializerRead(
            property.key,
            scope,
            programPath,
            underWith
          )) ||
          hasUnsafeLetInitializerRead(
            property.value,
            scope,
            programPath,
            underWith
          ))
    );
  }

  return false;
};
