import { functionBindingOf } from "../../../utils/scope.js";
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

  // SwitchCase 的语句列表是 `consequent`，其它容器是 `body`。
  const list = blockPath.isSwitchCase()
    ? blockPath.node.consequent
    : blockPath.node.body;
  const declarationIndex = list.indexOf(declarationStatement.node);
  const callIndex = list.indexOf(callStatement.node);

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

/**
 * 读取点是否一定在绑定初始化之后执行。
 *
 * - 同一函数作用域：复用语句顺序证明；
 * - 嵌套函数：要求该函数（以及外层函数）的所有引用都出现在声明之后的
 *   兄弟语句里——单线程下，函数体只可能在这些引用求值之后运行；
 * - 匿名函数（IIFE / 回调）：按它所在的语句求值时机判断。
 *
 * 无法证明时返回 false，保持原样。
 */
export function isInitializedBeforeRead(binding, readPath) {
  if (isBindingInitializedBeforeUse(binding, readPath)) {
    return true;
  }

  const declaration = statementParentOf(binding.path);
  const container = declaration?.parentPath;

  if (!declaration || !isStatementContainer(container)) {
    return false;
  }

  const list = container.node.body;
  const declarationIndex = list.indexOf(declaration.node);

  if (declarationIndex < 0) {
    return false;
  }

  const functionPath = readPath.getFunctionParent();

  if (!functionPath) {
    return false;
  }

  return functionRunsAfter(
    functionPath,
    container,
    list,
    declarationIndex,
    new Set()
  );
}

function isStatementContainer(path) {
  return Boolean(
    path &&
    (path.isProgram() || path.isBlockStatement() || path.isStaticBlock())
  );
}

/**
 * 函数是否只可能在声明之后的兄弟语句求值时被调用。
 */
function functionRunsAfter(
  functionPath,
  container,
  list,
  declarationIndex,
  seen
) {
  const binding = functionBindingOf(functionPath);

  if (!binding) {
    return anonymousRunsAfter(
      functionPath,
      container,
      list,
      declarationIndex,
      seen
    );
  }

  if (seen.has(binding)) {
    return true;
  }

  seen.add(binding);

  for (const reference of binding.referencePaths) {
    if (
      !reference.node ||
      !referenceIsAfter(
        reference,
        container,
        list,
        declarationIndex,
        seen,
        functionPath
      )
    ) {
      return false;
    }
  }

  return true;
}

function referenceIsAfter(
  reference,
  container,
  list,
  declarationIndex,
  seen,
  selfPath
) {
  let current = reference;

  while (current?.parentPath && current.parentPath !== container) {
    if (current.isFunction()) {
      if (current === selfPath || seen.has(current.node)) {
        return true;
      }

      return functionRunsAfter(
        current,
        container,
        list,
        declarationIndex,
        seen
      );
    }

    current = current.parentPath;
  }

  if (!current || current.parentPath !== container) {
    return false;
  }

  return list.indexOf(current.node) > declarationIndex;
}

function anonymousRunsAfter(
  functionPath,
  container,
  list,
  declarationIndex,
  seen
) {
  let current = functionPath;

  while (current?.parentPath && current.parentPath !== container) {
    if (current !== functionPath && current.isFunction()) {
      return functionRunsAfter(
        current,
        container,
        list,
        declarationIndex,
        seen
      );
    }

    current = current.parentPath;
  }

  if (!current || current.parentPath !== container) {
    return false;
  }

  return list.indexOf(current.node) > declarationIndex;
}
