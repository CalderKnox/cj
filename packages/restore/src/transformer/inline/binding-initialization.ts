import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  isGlobalObjectExpression,
  staticMemberName,
} from "@cj/core/utils/globals-dynamic-code.js";
import { functionBindingOf } from "@cj/core/utils/scope.js";

type FunctionSeen = Set<Binding | t.Function>;

type RunsAfter = (
  functionPath: NodePath<t.Function>,
  container: NodePath,
  list: readonly t.Node[],
  declarationIndex: number,
  seen: FunctionSeen
) => boolean;

type ReferenceRunsAfter = (
  reference: NodePath,
  container: NodePath,
  list: readonly t.Node[],
  declarationIndex: number,
  seen: FunctionSeen,
  selfPath: NodePath
) => boolean;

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
export function isBindingInitializedBefore(
  binding: Binding | null | undefined,
  callPath: NodePath
) {
  if (!binding) {
    return false;
  }

  if (binding.kind === "param") {
    return !isParamInOwnInitializer(binding, callPath);
  }

  if (binding.kind === "hoisted" || binding.kind === "module") {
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

  if (!blockPath) {
    return false;
  }

  const list = statementListBody(blockPath);

  if (!list) {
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

  const declarationIndex = list.indexOf(declarationStatement.node);
  const callIndex = list.indexOf(callStatement.node);

  return declarationIndex !== -1 && callIndex > declarationIndex;
}

function findStatementChildOfBlock(path: NodePath, blockPath: NodePath) {
  let current: NodePath | null = path;

  while (current && current.parentPath) {
    if (current.parentPath === blockPath) {
      return current.isStatement() ? current : current.getStatementParent();
    }

    current = current.parentPath;
  }

  return null;
}

/**
 * 形参在其所属函数的参数初始化列表里可能仍处于 TDZ：
 * - 计算第 j 个参数的默认值时，只有更早的参数已初始化；
 * - 同一参数内部/更晚参数（含嵌套函数）的读取都视为未初始化。
 */
function isParamInOwnInitializer(binding: Binding, usePath: NodePath) {
  const functionPath = binding.scope.path;

  if (!functionPath.isFunction()) {
    return false;
  }

  const params = functionPath.node.params;
  const hasNonSimpleParams = params.some((param) => !t.isIdentifier(param));

  if (hasNonSimpleParams) {
    // 默认值 / 解构形参求值期间可能调用嵌套函数；嵌套函数里对参数的读取
    // 无法静态证明已经初始化，保守按未初始化处理。
    const useFunction = usePath.getFunctionParent();

    if (useFunction?.node !== functionPath.node) {
      return true;
    }
  }

  const useParamIndex = parameterIndexContainingPath(usePath, functionPath);

  if (useParamIndex < 0) {
    return false;
  }

  const bindingParamIndex = parameterIndexContainingNode(
    binding.identifier,
    params
  );

  return bindingParamIndex < 0 || bindingParamIndex >= useParamIndex;
}

function parameterIndexContainingPath(
  usePath: NodePath,
  functionPath: NodePath<t.Function>
) {
  let current: NodePath | null = usePath;

  while (current?.parentPath) {
    if (current.parentPath === functionPath) {
      if (current.listKey !== "params") {
        return -1;
      }

      return typeof current.key === "number" ? current.key : -1;
    }

    current = current.parentPath;
  }

  return -1;
}

function parameterIndexContainingNode(
  identifier: t.Identifier | null | undefined,
  params: readonly t.Node[]
) {
  if (!identifier) {
    return -1;
  }

  for (let index = 0; index < params.length; index += 1) {
    const param = params[index];

    if (param && isNodeInside(identifier, param)) {
      return index;
    }
  }

  return -1;
}

/** Statement path owning a binding path, or null when it has detached. */
export type StatementParent = NodePath<t.Statement>;

/**
 * `getStatementParent` 在 binding 路径已脱离当前树（被前置 pass 替换）时会
 * 直接抛错；这里统一降级为 null，让调用方 fail-closed。
 */
export function statementParentOf(path: NodePath | null | undefined) {
  try {
    const statement: StatementParent | null =
      path?.getStatementParent?.() ?? null;

    return statement;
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
 */
export function isBindingInitializedBeforeUse(
  binding: Binding | null | undefined,
  usePath: NodePath
) {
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

  let current: NodePath | null = usePath;

  while (current && current.parentPath !== declaration) {
    current = current.parentPath;
  }

  if (!current || current.parentPath !== declaration) {
    return false;
  }

  if (!current.isVariableDeclarator()) {
    return false;
  }

  const declarators = declaration.get("declarations");
  const declarationIndex = declarators.indexOf(declarator);
  const useIndex = declarators.indexOf(current);

  return (
    declarationIndex !== -1 && useIndex !== -1 && declarationIndex < useIndex
  );
}

function isNodeInside(
  node: t.Node | null | undefined,
  ancestor: t.Node | null | undefined
) {
  return Boolean(
    node &&
    ancestor &&
    typeof node.start === "number" &&
    typeof ancestor.start === "number" &&
    typeof node.end === "number" &&
    typeof ancestor.end === "number" &&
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
export function isInitializedBeforeRead(binding: Binding, readPath: NodePath) {
  if (isBindingInitializedBeforeUse(binding, readPath)) {
    return true;
  }

  const declaration = statementParentOf(binding.path);
  const container = declaration?.parentPath;

  if (!declaration || !container) {
    return false;
  }

  const list = statementContainerBody(container);

  if (!list) {
    return false;
  }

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

/** 语句列表容器：Program / BlockStatement / SwitchCase / StaticBlock。 */
function statementListBody(path: NodePath) {
  if (path.isProgram() || path.isBlockStatement() || path.isStaticBlock()) {
    return path.node.body;
  }

  // SwitchCase 的语句列表是 `consequent`，其它容器是 `body`。
  if (path.isSwitchCase()) {
    return path.node.consequent;
  }

  return null;
}

/** 只包含 Program / BlockStatement / StaticBlock 的语句列表容器。 */
function statementContainerBody(path: NodePath | null | undefined) {
  if (!path) {
    return null;
  }

  if (path.isProgram() || path.isBlockStatement() || path.isStaticBlock()) {
    return path.node.body;
  }

  return null;
}

/**
 * 函数是否只可能在声明之后的兄弟语句求值时被调用。
 */
const functionRunsAfter: RunsAfter = (
  functionPath,
  container,
  list,
  declarationIndex,
  seen
) => {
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

  // 脚本顶层 `var` / 函数声明同时是全局对象属性；`globalThis.f()` 这类
  // 成员访问不会出现在 binding.referencePaths 中，却可以在声明执行前调用
  // 函数体，读取尚未初始化的表绑定。存在此类访问时无法证明调用时机。
  if (
    isPathInside(functionPath, container) &&
    isScriptGlobalProperty(binding) &&
    hasGlobalObjectMemberAccess(functionPath, binding.identifier?.name)
  ) {
    return false;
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
};

function isPathInside(path: NodePath, ancestorPath: NodePath) {
  let current: NodePath | null = path;

  while (current) {
    if (current === ancestorPath || current.node === ancestorPath.node) {
      return true;
    }

    current = current.parentPath;
  }

  return false;
}

function isScriptGlobalProperty(binding: Binding) {
  const scopePath = binding.scope?.path;

  return Boolean(
    scopePath?.isProgram() &&
    scopePath.node.sourceType !== "module" &&
    (binding.kind === "var" || binding.kind === "hoisted")
  );
}

function hasGlobalObjectMemberAccess(
  functionPath: NodePath<t.Function>,
  name: string | null | undefined
) {
  if (!name) {
    return true;
  }

  const programPath = functionPath.scope.getProgramParent().path;

  if (!programPath.isProgram()) {
    return true;
  }

  let risky = false;

  programPath.traverse({
    "MemberExpression|OptionalMemberExpression"(path) {
      if (risky) {
        path.stop();

        return;
      }

      if (!isGlobalObjectExpression(path.node.object, path.scope)) {
        return;
      }

      const key = staticMemberName(path.node);

      if (key == null || key === name) {
        risky = true;
      }
    },
  });

  return risky;
}

const referenceIsAfter: ReferenceRunsAfter = (
  reference,
  container,
  list,
  declarationIndex,
  seen,
  selfPath
) => {
  let current: NodePath | null = reference;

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

  // 引用外层函数声明时，函数声明位置不等于执行时机：提升后的函数可能在
  // 声明语句之前被调用（含 `globalThis.f()` 这类成员调用），必须复用调用
  // 图判定，而不是只比较声明语句在列表中的下标。
  if (current.isFunction()) {
    return functionRunsAfter(current, container, list, declarationIndex, seen);
  }

  return list.indexOf(current.node) > declarationIndex;
};

const anonymousRunsAfter: RunsAfter = (
  functionPath,
  container,
  list,
  declarationIndex,
  seen
) => {
  let current: NodePath | null = functionPath;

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
};
