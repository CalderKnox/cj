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
 */
export function resolveInlineFunction(calleePath) {
  if (!calleePath.isIdentifier()) {
    return null;
  }

  const binding = calleePath.scope.getBinding(calleePath.node.name);

  if (!binding || !binding.constant) {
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
