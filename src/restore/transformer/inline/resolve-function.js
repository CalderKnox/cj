import * as t from "@babel/types";

/**
 * 判断一个 callee Identifier 是否指向一个可以尝试内联的本地函数。
 *
 * 返回 `{ binding, functionNode, functionPath, params }` 或 null。
 *
 * 只接受：
 * - FunctionDeclaration；
 * - const/let/var 绑定到 FunctionExpression / ArrowFunctionExpression；
 * - 非 async / generator；
 * - 参数全部是简单 Identifier（无默认值 / rest / 解构）。
 *
 * `options.allowSelfMutation` 仅供沙箱解码路径使用：允许函数在**自身函数体
 * 内**把自己重赋值为一个新的函数表达式（常见的惰性记忆化 `fn = function...`
 * 形态）。函数体外的任何重赋值仍然拒绝。
 *
 * @param {import("@babel/traverse").NodePath} calleePath
 * @param {{ allowSelfMutation?: boolean }} [options]
 */
export function resolveInlineFunction(calleePath, options = {}) {
  if (!calleePath.isIdentifier()) {
    return null;
  }

  const binding = calleePath.scope.getBinding(calleePath.node.name);

  if (!binding) {
    return null;
  }

  if (!binding.constant && !isSelfMemoizing(binding, options)) {
    return null;
  }

  if (binding.path.isFunctionDeclaration()) {
    const functionPath = binding.path;

    if (!isSupportedFunction(functionPath.node)) {
      return null;
    }

    return {
      binding,
      functionNode: functionPath.node,
      functionPath,
      params: functionPath.node.params,
    };
  }

  if (binding.path.isVariableDeclarator()) {
    const initPath = binding.path.get("init");

    if (!initPath.node) {
      return null;
    }

    if (
      !initPath.isFunctionExpression() &&
      !initPath.isArrowFunctionExpression()
    ) {
      return null;
    }

    if (!isSupportedFunction(initPath.node)) {
      return null;
    }

    return {
      binding,
      functionNode: initPath.node,
      functionPath: initPath,
      params: initPath.node.params,
    };
  }

  return null;
}

function isSupportedFunction(node) {
  if (node.async || node.generator) {
    return false;
  }

  return node.params.every((param) => t.isIdentifier(param));
}

/**
 * 所有重赋值都必须是“在自身函数体内把绑定重新赋值为函数表达式”。
 * 这是惰性记忆化实现的常见形态；函数体外的重赋值仍然拒绝。
 */
function isSelfMemoizing(binding, options) {
  return options.allowSelfMutation === true && isSelfMemoizingBinding(binding);
}

/**
 * 绑定的所有重赋值是否都是“在自身函数体内把自己重赋值为函数表达式”。
 *
 * 导出给重放规划器使用：这类绑定可以出现在依赖闭包里，但只允许沙箱内
 * 的写入（运行的是副本）。
 */
export function isSelfMemoizingBinding(binding) {
  const functionNode = functionNodeOf(binding);
  const violations = binding.constantViolations ?? [];

  if (!functionNode || violations.length === 0) {
    return false;
  }

  return violations.every((violation) => {
    if (
      !violation.isAssignmentExpression() ||
      violation.node.operator !== "="
    ) {
      return false;
    }

    const { left, right } = violation.node;

    return (
      t.isIdentifier(left, { name: binding.identifier.name }) &&
      (t.isFunctionExpression(right) || t.isArrowFunctionExpression(right)) &&
      !right.async &&
      !right.generator &&
      isInsideNode(violation.node, functionNode)
    );
  });
}

function functionNodeOf(binding) {
  if (binding.path.isFunctionDeclaration()) {
    return binding.path.node;
  }

  if (binding.path.isVariableDeclarator()) {
    const { init } = binding.path.node;

    if (t.isFunctionExpression(init) || t.isArrowFunctionExpression(init)) {
      return init;
    }
  }

  return null;
}

function isInsideNode(node, ancestor) {
  return (
    typeof node.start === "number" &&
    typeof ancestor.start === "number" &&
    node.start >= ancestor.start &&
    node.end <= ancestor.end
  );
}
