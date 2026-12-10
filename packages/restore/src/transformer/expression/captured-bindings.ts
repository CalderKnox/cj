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

  if (path.isFunction() || path.isProgram()) {
    return path;
  }

  return (
    path.findParent((parent) => parent.isFunction() || parent.isProgram()) ??
    null
  );
}
