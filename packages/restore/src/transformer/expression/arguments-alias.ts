import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

/** 收集函数体内出现未绑定 arguments 的函数节点。 */
export function collectArgumentsFunctions(programPath: NodePath<t.Program>) {
  const functions = new Set<t.Function>();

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

/** 找到拥有 arguments 的普通函数节点。 */
export function argumentsOwner(
  functionPath: NodePath | null | undefined = null
) {
  let current = functionPath;

  while (current?.isArrowFunctionExpression()) {
    current = current.getFunctionParent() ?? null;
  }

  return current?.isFunction() ? current.node : null;
}
