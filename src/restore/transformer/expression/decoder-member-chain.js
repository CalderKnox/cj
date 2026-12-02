import * as t from "@babel/types";

/**
 * 把成员访问链解析成 `{ root, names, dynamic }`。
 *
 * - root 是最内层的对象 NodePath；
 * - names 是静态属性名（非 computed Identifier 或 computed 字面量）；
 * - dynamic 表示存在无法静态确定的 computed 属性。
 */
export function getMemberChain(memberPath) {
  const names = [];
  let current = memberPath;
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

  return { root: current, names, dynamic };
}
