import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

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

/** 检查成员是否作为值读取，并排除 delete、更新与循环赋值位置。 */
export function isReadPosition(memberPath: NodePath<t.MemberExpression>) {
  if (!memberPath.isReferenced()) {
    return false;
  }

  const parent = memberPath.parentPath;

  if (parent?.isUnaryExpression({ operator: "delete" })) {
    return false;
  }

  if (parent?.isUpdateExpression()) {
    return false;
  }

  return !(
    (parent?.isForInStatement() || parent?.isForOfStatement()) &&
    parent.node.left === memberPath.node
  );
}
