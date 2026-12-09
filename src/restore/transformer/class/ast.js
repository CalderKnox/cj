import * as t from "@babel/types";

import { PROTOTYPE } from "./constants.js";

/**
 * Class reconstruction 共用的 AST / NodePath 判定辅助。
 *
 * 这些函数只读取节点与路径，不修改 AST，也不写裁决。
 */

export function memberPropertyName(node) {
  if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression?.(node)) {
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

  return null;
}

/** 成员调用的静态 `{ object, property }`；非标识符接收者或动态键返回 null。 */
export function memberCalleeName(calleePath) {
  if (!calleePath?.isMemberExpression?.()) {
    return null;
  }

  const objectPath = calleePath.get("object");

  if (!objectPath.isIdentifier()) {
    return null;
  }

  const property = memberPropertyName(calleePath.node);

  if (!property) {
    return null;
  }

  return { object: objectPath.node.name, property };
}

/** 描述符对象是否包含 getter / setter。 */
export function isAccessorDescriptor(descriptorPath) {
  if (!descriptorPath?.isObjectExpression?.()) {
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
export function objectChainHasMethod(objectNode, methodNames) {
  let current = objectNode;

  while (
    t.isMemberExpression(current) ||
    t.isOptionalMemberExpression?.(current)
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
export function isPrototypeReference(refPath) {
  return getPrototypeMemberPath(refPath) !== null;
}

/**
 * 若 `refPath` 是 `Foo.prototype` 中的 `Foo`，返回 `Foo.prototype` 的
 * MemberExpression 路径；否则返回 null。
 */
export function getPrototypeMemberPath(refPath) {
  const parentPath = refPath?.parentPath;

  if (!parentPath?.isMemberExpression?.()) {
    return null;
  }

  if (parentPath.node.object !== refPath.node) {
    return null;
  }

  if (memberPropertyName(parentPath.node) !== PROTOTYPE) {
    return null;
  }

  return parentPath;
}

/** 向上找到最近的 ExpressionStatement 节点；不存在时返回 null。 */
export function getEnclosingStatementNode(assignmentPath) {
  const statementPath = assignmentPath?.findParent?.((path) =>
    path.isExpressionStatement()
  );

  return statementPath?.node ?? null;
}

/** 块路径是否正好是某个函数的函数体。 */
export function isFunctionBodyBlock(parentPath) {
  return Boolean(
    parentPath?.isBlockStatement?.() &&
    parentPath.parentPath?.isFunction?.() &&
    parentPath.parentPath.node.body === parentPath.node
  );
}

/** 同一语句列表内是否有其它同名声明（var / function / class）。 */
export function hasSiblingDeclaration(bodyNode, name, functionNode) {
  if (!Array.isArray(bodyNode?.body)) {
    return false;
  }

  return bodyNode.body.some((statement) => {
    if (statement === functionNode) {
      return false;
    }

    if (
      (t.isFunctionDeclaration(statement) || t.isClassDeclaration(statement)) &&
      statement.id?.name === name
    ) {
      return true;
    }

    if (!t.isVariableDeclaration(statement)) {
      return false;
    }

    return statement.declarations.some(
      (declarator) =>
        t.isIdentifier(declarator.id) && declarator.id.name === name
    );
  });
}
