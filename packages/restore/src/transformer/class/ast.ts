import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { PROTOTYPE } from "./constants.js";

/**
 * Class reconstruction 共用的 AST / NodePath 判定辅助。
 *
 * 这些函数只读取节点与路径，不修改 AST，也不写裁决。
 */
export function memberPropertyName(node: t.Node | null | undefined) {
  if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
    return null;
  }

  if (!node.computed) {
    return t.isIdentifier(node.property) ? node.property.name : null;
  }

  if (t.isStringLiteral(node.property)) {
    return node.property.value;
  }

  if (t.isNumericLiteral(node.property)) {
    return String(node.property.value);
  }

  if (
    t.isTemplateLiteral(node.property) &&
    node.property.expressions.length === 0
  ) {
    const quasi = node.property.quasis[0];

    return quasi?.value.cooked ?? quasi?.value.raw ?? null;
  }

  return null;
}

/** 成员调用的静态 `{ object, property }`；非标识符接收者或动态键返回 null。 */
export function memberCalleeName(calleePath: NodePath | null | undefined) {
  const node = calleePath?.node;

  if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
    return null;
  }

  if (!t.isIdentifier(node.object)) {
    return null;
  }

  const property = memberPropertyName(node);

  if (!property) {
    return null;
  }

  return { object: node.object.name, property };
}

/** 描述符对象是否包含 getter / setter。 */
export function isAccessorDescriptor(
  descriptorPath: NodePath | null | undefined
) {
  if (!descriptorPath?.isObjectExpression()) {
    return false;
  }

  return descriptorPath.node.properties.some((property) => {
    if (t.isObjectMethod(property)) {
      return property.kind === "get" || property.kind === "set";
    }

    if (
      t.isObjectProperty(property) &&
      !property.computed &&
      t.isIdentifier(property.key)
    ) {
      return property.key.name === "get" || property.key.name === "set";
    }

    return false;
  });
}

/** 对象 / 成员链上是否出现任一指定方法名。 */
export function objectChainHasMethod(
  objectNode: t.Node,
  methodNames: ReadonlySet<string>
) {
  let current = objectNode;

  while (
    t.isMemberExpression(current) ||
    t.isOptionalMemberExpression(current)
  ) {
    const property = memberPropertyName(current);

    if (property && methodNames.has(property)) {
      return true;
    }

    current = current.object;
  }

  return false;
}

/** 引用路径是否位于 `Foo.prototype` 表达式中。 */
export function isPrototypeReference(refPath: NodePath) {
  return getPrototypeMemberPath(refPath) !== null;
}

/** `Foo.prototype` 的 MemberExpression 路径。 */
export type PrototypeMemberPath = NodePath<t.MemberExpression>;

/**
 * 若 `refPath` 是 `Foo.prototype` 中的 `Foo`，返回 `Foo.prototype` 的
 * MemberExpression 路径；否则返回 null。
 */
export function getPrototypeMemberPath(refPath: NodePath | null | undefined) {
  if (!refPath?.node) {
    return null;
  }

  const parentPath = refPath?.parentPath;

  if (!parentPath?.isMemberExpression()) {
    return null;
  }

  if (parentPath.node.object !== refPath.node) {
    return null;
  }

  if (memberPropertyName(parentPath.node) !== PROTOTYPE) {
    return null;
  }

  const protoPath: PrototypeMemberPath = parentPath;

  return protoPath;
}

/** 向上找到最近的 ExpressionStatement 节点；不存在时返回 null。 */
export function getEnclosingStatementNode(
  assignmentPath: NodePath | null | undefined
) {
  const statementPath = assignmentPath?.findParent((path) =>
    path.isExpressionStatement()
  );
  const node = statementPath?.node;

  return node && t.isStatement(node) ? node : null;
}

/** 块路径是否正好是某个函数的函数体。 */
export function isFunctionBodyBlock(parentPath: NodePath | null | undefined) {
  return Boolean(
    parentPath?.isBlockStatement() &&
    parentPath.parentPath?.isFunction() &&
    parentPath.parentPath.node.body === parentPath.node
  );
}

/** Program 或块语句体。 */
type StatementBodyNode = t.Program | t.BlockStatement;

/** 同一语句列表内是否有其它同名声明（var / function / class）。 */
export function hasSiblingDeclaration(
  bodyNode: StatementBodyNode | null | undefined,
  name: string,
  functionNode: t.Node
) {
  if (!Array.isArray(bodyNode?.body)) {
    return false;
  }

  let found = false;

  const visit = (node: t.Node | null | undefined, direct: boolean): void => {
    if (found || !node || node === functionNode) {
      return;
    }

    if (t.isFunctionDeclaration(node)) {
      // Direct declarations are same-scope duplicates; nested block function
      // declarations hoist through Annex B in sloppy functions. Both conflict
      // with the lexical class binding the candidate would become.
      if (node.id?.name === name) {
        found = true;
      }

      return;
    }

    if (t.isFunction(node)) {
      // Function expressions / arrows / methods open their own scope.
      return;
    }

    if (t.isClass(node)) {
      if (direct && t.isClassDeclaration(node) && node.id?.name === name) {
        found = true;
      }

      // Class bodies (methods / static blocks) have their own scope.
      return;
    }

    if (t.isVariableDeclaration(node)) {
      // Direct lexical declarations conflict in the same body; nested `var`
      // declarations hoist to the enclosing function scope.
      if (
        (direct || node.kind === "var") &&
        Object.hasOwn(t.getBindingIdentifiers(node), name)
      ) {
        found = true;
      }

      return;
    }

    for (const key of t.VISITOR_KEYS[node.type] ?? []) {
      const value: unknown = Reflect.get(node, key);

      if (Array.isArray(value)) {
        for (const child of value) {
          if (t.isNode(child)) {
            visit(child, false);
          }
        }
      } else if (t.isNode(value)) {
        visit(value, false);
      }
    }
  };

  for (const statement of bodyNode.body) {
    visit(statement, true);
  }

  return found;
}
