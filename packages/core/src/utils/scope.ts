import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

/** 返回一个 Babel Scope 对应的变量作用域。 */
export function getVarScope(scope: Scope) {
  return scope.getFunctionParent() ?? scope.getProgramParent();
}

/** `name` 在 `scope` 中解析出的绑定是否就是 `binding`。 */
export function isSameBinding(
  scope: Scope,
  name: string,
  binding: Binding | null | undefined
) {
  return Boolean(binding) && scope.getBinding(name) === binding;
}

/** `scope` 是否位于 `ancestorScope` 之内（含自身）。 */
export function isScopeInside(scope: Scope, ancestorScope: Scope) {
  for (
    let current: Scope | undefined = scope;
    current;
    current = current.parent
  ) {
    if (current === ancestorScope) {
      return true;
    }
  }

  return false;
}

/** 判断绑定是否是具名函数 / 类表达式自身的不可变名字绑定。 */
export function isImmutableExpressionNameBinding(
  binding: Binding | null | undefined
) {
  return Boolean(
    binding?.kind === "local" &&
    (binding.path.isFunctionExpression() || binding.path.isClassExpression())
  );
}

/** 收集一个绑定模式中出现的所有绑定名。 */
export function collectPatternNames(
  pattern: t.Node,
  out: Set<string> = new Set<string>()
) {
  for (const name of Object.keys(t.getBindingIdentifiers(pattern))) {
    out.add(name);
  }

  return out;
}

/** 函数路径对应的绑定；没有声明绑定（如调用实参中的函数表达式）返回 null。 */
export function functionBindingOf(functionPath: NodePath) {
  const { node } = functionPath;

  if (t.isFunctionDeclaration(node) && node.id) {
    // 函数声明绑定在父作用域；`function f() { var f = 1; }` 的内部同名绑定
    // 不能遮住声明本身。
    return (
      functionPath.parentPath?.scope.getBinding(node.id.name) ??
      functionPath.scope.getBinding(node.id.name) ??
      null
    );
  }

  const parent = functionPath.parentPath;

  if (parent?.isVariableDeclarator() && t.isIdentifier(parent.node.id)) {
    return parent.scope.getBinding(parent.node.id.name) ?? null;
  }

  return null;
}

const NON_WRITABLE_GLOBAL_NAMES = new Set(["undefined", "NaN", "Infinity"]);

/** 内建只读全局的程序作用域 var 声明不能提供常量证明。 */
export function isNonWritableGlobalBinding(
  binding: Binding | null | undefined
) {
  if (!binding || !NON_WRITABLE_GLOBAL_NAMES.has(binding.identifier.name)) {
    return false;
  }

  if (binding.kind !== "var" && binding.kind !== "hoisted") {
    return false;
  }

  return (
    binding.scope.path.isProgram() &&
    binding.scope.path.node.sourceType !== "module"
  );
}

/** 程序作用域的可写绑定是否可能被动态代码改写。 */
export function isGlobalBindingWritableByDynamicCode(
  binding: Binding | null | undefined,
  taint:
    | {
        readonly hasDynamicCode?: boolean;
        readonly hasDirectEval?: boolean;
      }
    | null
    | undefined
) {
  if (!binding) {
    return false;
  }

  const hasDirectEval = taint?.hasDirectEval === true;
  const hasDynamicCode = taint?.hasDynamicCode === true;

  if (!hasDirectEval && !hasDynamicCode) {
    return false;
  }

  const scopePath = binding.scope.path;

  if (!scopePath.isProgram()) {
    return false;
  }

  if (
    binding.kind !== "var" &&
    binding.kind !== "let" &&
    binding.kind !== "hoisted"
  ) {
    return false;
  }

  // 模块绑定不受间接 eval / Function 改写；只有模块内的直接 eval
  // 才能访问并改写顶层 var / let / 函数声明绑定。
  if (scopePath.node.sourceType === "module") {
    return hasDirectEval;
  }

  return true;
}

type BoundFunction =
  | t.FunctionDeclaration
  | t.FunctionExpression
  | t.ArrowFunctionExpression;

/** 解析声明或变量初始化器中的函数路径。 */
export const functionPathOfBinding: (
  binding: Binding | null | undefined
) => NodePath<BoundFunction> | null = (binding) => {
  if (!binding) {
    return null;
  }

  if (binding.path.isFunctionDeclaration()) {
    return binding.path;
  }

  if (binding.path.isVariableDeclarator()) {
    const { id } = binding.path.node;

    if (!t.isIdentifier(id) || id.name !== binding.identifier.name) {
      return null;
    }

    const initPath = binding.path.get("init");

    if (
      initPath.isFunctionExpression() ||
      initPath.isArrowFunctionExpression()
    ) {
      return initPath;
    }
  }

  return null;
};

/** 查找绑定对应的变量声明路径。 */
export const findDeclarator: (
  binding: Binding | null | undefined
) => NodePath<t.VariableDeclarator> | null = (binding) => {
  if (!binding) {
    return null;
  }

  const name = binding.identifier.name;

  if (binding.path.isVariableDeclarator()) {
    const { id } = binding.path.node;

    return t.isIdentifier(id) && id.name === name ? binding.path : null;
  }

  if (binding.path.isVariableDeclaration()) {
    return (
      binding.path.get("declarations").find((candidate) => {
        const { id } = candidate.node;

        return t.isIdentifier(id) && id.name === name;
      }) ?? null
    );
  }

  return null;
};
