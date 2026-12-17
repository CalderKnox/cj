import type { Binding, NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

/** 收集被嵌套函数捕获的绑定。 */
export function collectCapturedBindings(programPath: NodePath<t.Program>) {
  const captured = new Set<Binding>();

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

function enclosingFunctionPath(path: NodePath | null | undefined) {
  if (!path) {
    return null;
  }

  let current: NodePath = path;
  let previous: NodePath | null = null;

  while (true) {
    if (current.isFunction() || current.isProgram()) {
      return current;
    }

    // 类实例字段初始化器在类定义时不执行，而是在实例构造时求值；对它的
    // 引用按闭包捕获处理。静态字段 / 计算键 / static block 在类定义位置
    // 同步求值，仍归属外层函数边界。
    if (
      (current.isClassProperty() ||
        current.isClassPrivateProperty() ||
        current.isClassAccessorProperty()) &&
      !current.node.static &&
      current.node.value === previous?.node
    ) {
      return current;
    }

    previous = current;

    const parent: NodePath | null = current.parentPath;

    if (!parent) {
      return null;
    }

    current = parent;
  }
}
