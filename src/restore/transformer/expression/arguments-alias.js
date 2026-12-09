/**
 * sloppy 模式下 `arguments[i]` 与简单参数列表按索引别名：写入 `arguments[0]`
 * 会改写第一个参数。任何“参数读取点是常量”的证明在函数出现未绑定的
 * `arguments` 参考时都不再可靠。
 *
 * 这两个 helper 供事实驱动的标量传播与混合分析共用，避免两套别名判定漂移。
 */

/**
 * 收集函数体内出现未绑定 `arguments` 参考的函数节点。
 *
 * 箭头函数没有自己的 `arguments`，向上归到最近的普通函数 / 方法；因此
 * `function f(a){ return () => arguments[0]; }` 仍会把 `f` 计入集合。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @returns {Set<object>}
 */
export function collectArgumentsFunctions(programPath) {
  const functions = new Set();

  programPath.traverse({
    ReferencedIdentifier(path) {
      if (path.node.name !== "arguments") {
        return;
      }

      const owner = argumentsOwner(path.getFunctionParent());

      if (owner) {
        functions.add(owner);
      }
    },
  });

  return functions;
}

/**
 * 找到拥有 `arguments` 的普通函数节点。
 *
 * @param {import("@babel/traverse").NodePath | null | undefined} functionPath
 * @returns {object | null}
 */
export function argumentsOwner(functionPath = null) {
  let current = functionPath;

  while (current?.isArrowFunctionExpression?.()) {
    current = current.getFunctionParent?.() ?? null;
  }

  return current?.isFunction?.() ? current.node : null;
}
