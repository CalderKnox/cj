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
 * 判断绑定是否是具名函数 / 类表达式自身的不可变名字绑定。
 *
 * 非严格模式下对这类绑定的写入会被静默忽略，回读得到的是函数 / 类对象
 * 而不是赋入的值；严格模式下写入会抛 TypeError。因此它们既不能参与
 * “先写、后读”的链式赋值拆分，也不能把写入值当作常量传播。
 */
export function isImmutableExpressionNameBinding(binding) {
  return Boolean(
    binding &&
    binding.kind === "local" &&
    (binding.path.isFunctionExpression() || binding.path.isClassExpression())
  );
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

/**
 * 函数路径对应的绑定（函数声明名 / 变量声明符名）。
 *
 * 匿名函数表达式返回 null。
 *
 * @param {import("@babel/traverse").NodePath} functionPath
 * @returns {object | null}
 */
export function functionBindingOf(functionPath) {
  const { node } = functionPath;

  if (t.isFunctionDeclaration(node) && node.id) {
    return (
      functionPath.scope.getBinding(node.id.name) ??
      functionPath.parentPath?.scope.getBinding(node.id.name) ??
      null
    );
  }

  const parent = functionPath.parentPath;

  if (parent?.isVariableDeclarator() && t.isIdentifier(parent.node.id)) {
    return parent.scope.getBinding(parent.node.id.name) ?? null;
  }

  return null;
}

/** 内建只读全局：程序作用域的 var / 函数声明不能改写它们的值。 */
const NON_WRITABLE_GLOBAL_NAMES = new Set(["undefined", "NaN", "Infinity"]);

/**
 * 程序作用域的 `var undefined = ...` / `var NaN = ...` / `var Infinity = ...`
 * 不等于“绑定值就是初始化器”：它们是只读全局属性，sloppy 脚本中的赋值
 * 静默失败，strict / module 在运行期抛 TypeError。读取点仍然是内建值，
 * 因此任何常量证明都必须拒绝这类绑定。函数作用域的同名 `var` 是真正的
 * 局部绑定，不在此列。
 *
 * @param {object | null | undefined} binding
 * @returns {boolean}
 */
export function isNonWritableGlobalBinding(binding) {
  if (!binding || !NON_WRITABLE_GLOBAL_NAMES.has(binding.identifier?.name)) {
    return false;
  }

  if (binding.kind !== "var" && binding.kind !== "hoisted") {
    return false;
  }

  return binding.scope?.path?.isProgram?.() === true;
}

/**
 * 程序作用域的可写 `var` / `let` 绑定可能被间接动态代码（eval / Function）
 * 改写：间接 eval 与 Function 构造器在全局作用域执行，能看到并写入脚本的
 * 全局 `var` / 全局词法 `let`。函数局部绑定、模块绑定与 `const` 不受影响。
 *
 * 这是程序作用域常量证明的额外前提：存在动态代码入口时，不能把全局
 * 可写绑定当作常量，无论其语法初始化器是什么。
 *
 * @param {object | null | undefined} binding
 * @param {{hasDynamicCode?: boolean} | null | undefined} taint
 * @returns {boolean}
 */
export function isGlobalBindingWritableByDynamicCode(binding, taint) {
  if (!binding || taint?.hasDynamicCode !== true) {
    return false;
  }

  const scopePath = binding.scope?.path;

  if (!scopePath?.isProgram?.()) {
    return false;
  }

  // 模块绑定不是全局对象 / 全局词法环境的属性，间接 eval 无法写入。
  if (scopePath.node?.sourceType === "module") {
    return false;
  }

  return binding.kind === "var" || binding.kind === "let";
}
