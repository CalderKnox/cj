import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

import { isReadUse } from "./literal-lookup.js";

/** 检查指定全局的所有未遮蔽引用；由各 pass 自行判定允许的用途。 */
export function allGlobalReferencesMatch(
  programPath: NodePath<t.Program>,
  name: string,
  matches: (path: NodePath<t.Identifier | t.JSXIdentifier>) => boolean
) {
  let safe = true;
  programPath.traverse({
    ReferencedIdentifier(path) {
      if (safe && path.node.name === name && !path.scope.getBinding(name)) {
        safe = matches(path);
      }
    },
  });
  return safe;
}

/** 检查成员是否作为值读取，并排除赋值、更新、delete 与解构模式位置。 */
export function isReadPosition(memberPath: NodePath<t.MemberExpression>) {
  return isReadUse(memberPath);
}
