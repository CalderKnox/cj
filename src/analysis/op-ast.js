import * as t from "@babel/types";

const CALLABLE_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);

/** @param {object | null | undefined} node @returns {boolean} */
export function isFunctionNode(node) {
  return CALLABLE_TYPES.has(node?.type);
}

/** @param {object | null | undefined} node @returns {boolean} */
export function isClassNode(node) {
  return node?.type === "ClassDeclaration" || node?.type === "ClassExpression";
}

/** @param {object | null | undefined} node @returns {boolean} */
export function isExpressionFunction(node) {
  return (
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression"
  );
}

/** 求值可能得到对象（从而在强制转换时调用 valueOf / toString / @@toPrimitive）。 */
export function mayBeObject(node) {
  if (!node) {
    return false;
  }

  switch (node.type) {
    case "ObjectExpression":
    case "ArrayExpression":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
    case "RegExpLiteral":
    case "ClassExpression": {
      return true;
    }

    case "ParenthesizedExpression": {
      return mayBeObject(node.expression);
    }

    case "SequenceExpression": {
      return mayBeObject(node.expressions.at(-1));
    }

    case "ConditionalExpression": {
      return mayBeObject(node.consequent) || mayBeObject(node.alternate);
    }

    case "LogicalExpression": {
      return mayBeObject(node.left) || mayBeObject(node.right);
    }

    default: {
      // 标识符 / 调用等已经由 read / call 覆盖，不会落入 `none`。
      return false;
    }
  }
}

/** 读取静态键；mode 区分 reference / pattern / object-key 三种语义。 */
export function staticKeyOf(keyNode, computed, mode) {
  if (!keyNode) {
    return null;
  }

  if (mode === "object-key") {
    if (!computed && t.isIdentifier(keyNode)) {
      return keyNode.name;
    }

    if (!computed && t.isPrivateName(keyNode)) {
      return `#${keyNode.id.name}`;
    }

    if (t.isStringLiteral(keyNode)) {
      return keyNode.value;
    }

    if (t.isNumericLiteral(keyNode)) {
      return String(keyNode.value);
    }

    return null;
  }

  if (!computed && t.isIdentifier(keyNode)) {
    return keyNode.name;
  }

  if (!computed && t.isPrivateName(keyNode)) {
    return mode === "reference" ? `#${keyNode.id.name}` : null;
  }

  if (computed && t.isStringLiteral(keyNode)) {
    return keyNode.value;
  }

  if (computed && t.isNumericLiteral(keyNode)) {
    return String(keyNode.value);
  }

  return null;
}
