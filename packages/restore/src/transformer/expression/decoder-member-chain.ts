import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

/** 解析后的成员访问链：根路径、静态名称序列与是否含动态键。 */
export interface MemberChain {
  root: NodePath<t.Node>;
  names: string[];
  dynamic: boolean;
}

/** 把成员访问链解析成 `{ root, names, dynamic }`。 */
export function getMemberChain(memberPath: NodePath<t.MemberExpression>) {
  const names: string[] = [];
  let current: NodePath<t.Node> = memberPath;
  let dynamic = false;

  while (current.isMemberExpression()) {
    const { property } = current.node;

    if (!current.node.computed) {
      if (!t.isIdentifier(property)) {
        return null;
      }

      names.unshift(property.name);
    } else if (t.isStringLiteral(property) || t.isNumericLiteral(property)) {
      names.unshift(String(property.value));
    } else {
      dynamic = true;
    }

    current = current.get("object");
  }

  const chain: MemberChain = { root: current, names, dynamic };

  return chain;
}
