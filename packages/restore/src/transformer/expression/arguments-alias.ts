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

/**
 * 真正遮蔽隐式 `arguments` 对象的绑定种类。
 *
 * `var arguments`（以及函数声明）不会移除隐式 arguments 对象：`var arguments;`
 * 之后 `arguments[0]` 仍与简单形参按索引互相映射。只有形参或词法声明会
 * 建立独立绑定并切断映射。
 */
const ARGUMENTS_SHADOWING_BINDING_KINDS: ReadonlySet<string> = new Set([
  "param",
  "let",
  "const",
  "module",
]);

/** 当前读取点上的 `arguments` 是否已被真正遮蔽。 */
export function hasShadowingArgumentsBinding(
  path: NodePath | null | undefined
) {
  const binding = path?.scope.getBinding("arguments");

  return Boolean(
    binding && ARGUMENTS_SHADOWING_BINDING_KINDS.has(binding.kind)
  );
}
