import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

/** 解析后的成员访问链：根路径、静态名称序列与是否含动态键。 */
export interface MemberChain {
  root: NodePath<t.Node>;
  names: string[];
  dynamic: boolean;
}

const MAX_MEMBER_CHAIN_DEPTH = 256;

/** 把成员访问链解析成 `{ root, names, dynamic }`。 */
export function getMemberChain(memberPath: NodePath<t.MemberExpression>) {
  const names: string[] = [];
  const seen = new Set<t.Node>();
  let current: NodePath<t.Node> = memberPath;
  let dynamic = false;
  let depth = 0;

  while (current.isMemberExpression()) {
    const node = current.node;

    if (seen.has(node) || depth >= MAX_MEMBER_CHAIN_DEPTH) {
      return null;
    }

    seen.add(node);
    depth += 1;
    const { property } = node;

    if (!node.computed) {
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
