/**
 * 收集“被嵌套函数捕获”的绑定。
 *
 * 局部常量传播可以跨语句复用 `a = "..."` 的值，但任意一次未知调用都可能
 * 通过闭包改写被捕获的绑定。把这类绑定标出来，在调用 / getter / setter /
 * 迭代等位置从环境中清除，避免继续用陈旧的值折叠。
 */

export function collectCapturedBindings(programPath) {
  const captured = new Set();

  programPath.traverse({
    Identifier(path) {
      const binding = path.scope.getBinding(path.node.name);

      if (!binding) {
        return;
      }

      if (
        enclosingFunctionPath(binding.scope.path) !==
        enclosingFunctionPath(path)
      ) {
        captured.add(binding);
      }
    },
  });

  return captured;
}

/**
 * 最近的函数 / Program 路径。
 *
 * `binding.scope.path` 对函数作用域就是函数节点本身，不能只用
 * `findParent`（它会从父节点开始找）。
 */
function enclosingFunctionPath(path) {
  if (!path) {
    return null;
  }

  if (path.isFunction() || path.isProgram()) {
    return path;
  }

  return (
    path.findParent((parent) => parent.isFunction() || parent.isProgram()) ??
    null
  );
}
