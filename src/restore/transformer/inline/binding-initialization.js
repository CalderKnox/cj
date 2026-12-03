import { isStatementListParent } from "../statement/statement.js";

/**
 * 保守判断：绑定在调用点执行时是否一定已经初始化。
 *
 * 只允许能证明“声明语句在同一语句列表中先执行”的情况：
 * - 参数 / 导入 / 函数声明：进入作用域即已初始化；
 * - var / let / const：声明语句与调用所在语句必须属于同一个语句列表，
 *   且声明语句严格位于调用所在语句之前；
 * - 调用与声明必须位于同一个函数作用域（嵌套函数 / class 方法无法证明
 *   调用时机，直接拒绝）。
 *
 * 这样避免把 `f(); const f = ...` / 嵌套函数提前调用等场景中的 TDZ 或
 * “undefined is not a function”错误折叠掉。
 */
export function isBindingInitializedBefore(binding, callPath) {
  if (!binding) {
    return false;
  }

  if (
    binding.kind === "param" ||
    binding.kind === "hoisted" ||
    binding.kind === "module"
  ) {
    return true;
  }

  const bindingPath = binding.path;

  if (bindingPath.isFunctionDeclaration()) {
    return true;
  }

  if (!bindingPath.isVariableDeclarator()) {
    return false;
  }

  const declarationStatement = statementParentOf(bindingPath);

  if (!declarationStatement) {
    return false;
  }

  const blockPath = declarationStatement.parentPath;

  if (!blockPath || !isStatementListParent(blockPath)) {
    return false;
  }

  const declarationFunction = bindingPath.getFunctionParent();
  const callFunction = callPath.getFunctionParent();

  if ((declarationFunction?.node ?? null) !== (callFunction?.node ?? null)) {
    return false;
  }

  const callStatement = findStatementChildOfBlock(callPath, blockPath);

  if (!callStatement) {
    return false;
  }

  const { body } = blockPath.node;
  const declarationIndex = body.indexOf(declarationStatement.node);
  const callIndex = body.indexOf(callStatement.node);

  return declarationIndex !== -1 && callIndex > declarationIndex;
}

function findStatementChildOfBlock(path, blockPath) {
  let current = path;

  while (current && current.parentPath) {
    if (current.parentPath === blockPath) {
      return current.isStatement() ? current : current.getStatementParent();
    }

    current = current.parentPath;
  }

  return null;
}

/**
 * `getStatementParent` 在 binding 路径已脱离当前树（被前置 pass 替换）时会
 * 直接抛错；这里统一降级为 null，让调用方 fail-closed。
 */
export function statementParentOf(path) {
  try {
    return path?.getStatementParent?.() ?? null;
  } catch {
    return null;
  }
}

/**
 * 在 `isBindingInitializedBefore` 之外，额外允许**同一条多声明符声明**里
 * “前面的 declarator 先于后面的 declarator 求值”：
 *
 *     const table = { a: 1 }, args = { a: table.a };
 *
 * 声明符从左到右求值，因此前面的初始化器一定先执行；反过来
 * （`const a = b, b = 1`）仍然拒绝，因为会读到 TDZ / undefined。
 *
 * @param {object} binding
 * @param {import("@babel/traverse").NodePath} usePath
 */
export function isBindingInitializedBeforeUse(binding, usePath) {
  if (isBindingInitializedBefore(binding, usePath)) {
    return true;
  }

  const declarator = binding?.path;

  if (!declarator?.isVariableDeclarator()) {
    return false;
  }

  const declaration = declarator.parentPath;

  if (!declaration?.isVariableDeclaration()) {
    return false;
  }

  // for 头部的声明先于循环体 / 测试 / 更新求值；但声明自身内部的读取仍要
  // 按 declarator 从左到右判断（`for (var a = b, b = 1;;)` 的 b 尚未初始化）。
  const forPath = declaration.parentPath;

  if (
    forPath?.isForStatement() &&
    forPath.node.init === declaration.node &&
    isNodeInside(usePath.node, forPath.node) &&
    !isNodeInside(usePath.node, declaration.node)
  ) {
    return true;
  }

  let current = usePath;

  while (current && current.parentPath !== declaration) {
    current = current.parentPath;
  }

  if (!current || current.parentPath !== declaration) {
    return false;
  }

  const declarators = declaration.get("declarations");
  const declarationIndex = declarators.indexOf(declarator);
  const useIndex = declarators.indexOf(current);

  return (
    declarationIndex !== -1 && useIndex !== -1 && declarationIndex < useIndex
  );
}

function isNodeInside(node, ancestor) {
  return (
    Boolean(node) &&
    typeof node.start === "number" &&
    typeof ancestor.start === "number" &&
    node.start >= ancestor.start &&
    node.end <= ancestor.end
  );
}
