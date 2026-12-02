import * as t from "@babel/types";

/**
 * 返回一个 Babel Scope 对应的“变量作用域”（var scope）。
 *
 * var 声明会提升到最近的函数 / Program / 类静态块，而 Babel 的
 * `getFunctionParent()` 恰好把 StaticBlock 也视为函数作用域。因此：
 *
 * - 函数内部      -> Function* 对应的 scope
 * - 顶层 / 模块   -> Program scope
 * - 类静态块      -> StaticBlock scope
 */
export function getVarScope(scope) {
  return scope.getFunctionParent() ?? scope.getProgramParent();
}

/** `name` 在 `scope` 中解析出的绑定是否就是 `binding`（身份比较）。 */
export function isSameBinding(scope, name, binding) {
  return Boolean(binding) && scope.getBinding(name) === binding;
}

/** `scope` 是否位于 `ancestorScope` 之内（含自身）。 */
export function isScopeInside(scope, ancestorScope) {
  for (let current = scope; current; current = current.parent) {
    if (current === ancestorScope) {
      return true;
    }
  }

  return false;
}

/**
 * 收集一个绑定模式（Identifier / ObjectPattern / ArrayPattern / RestElement）
 * 中出现的所有绑定名。用于判断 let 初始化表达式是否引用了后续声明。
 */
export function collectPatternNames(pattern, out = new Set()) {
  for (const name of Object.keys(t.getBindingIdentifiers(pattern))) {
    out.add(name);
  }

  return out;
}
