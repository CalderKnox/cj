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

  const declarationStatement = bindingPath.getStatementParent();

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
