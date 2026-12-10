import * as t from "@babel/types";

/** 静态键解析模式。 */
export type StaticKeyMode = "reference" | "pattern" | "object-key";

/** 函数声明、表达式与方法节点的联合。 */
export type FunctionNode =
  | t.FunctionDeclaration
  | t.FunctionExpression
  | t.ArrowFunctionExpression
  | t.ObjectMethod
  | t.ClassMethod
  | t.ClassPrivateMethod;

/** 类声明与类表达式节点的联合。 */
export type ClassNode = t.ClassDeclaration | t.ClassExpression;

/** 可作为表达式的函数节点联合。 */
export type ExpressionFunctionNode =
  | t.FunctionExpression
  | t.ArrowFunctionExpression;

/** 节点是否为函数声明或函数表达式族。 */
export function isFunctionNode(
  node: t.Node | null | undefined
): node is FunctionNode {
  switch (node?.type) {
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
    case "ObjectMethod":
    case "ClassMethod":
    case "ClassPrivateMethod": {
      return true;
    }
    default: {
      return false;
    }
  }
}

/** 节点是否为类声明或类表达式。 */
export function isClassNode(
  node: t.Node | null | undefined
): node is ClassNode {
  return node?.type === "ClassDeclaration" || node?.type === "ClassExpression";
}

/** 节点是否为函数 / 箭头函数表达式。 */
export function isExpressionFunction(
  node: t.Node | null | undefined
): node is ExpressionFunctionNode {
  return (
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression"
  );
}

/** 求值可能得到对象。 */
export function mayBeObject(node: t.Node | null | undefined): boolean {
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
      return false;
    }
  }
}

/** 读取静态键；mode 区分 reference / pattern / object-key 三种语义。 */
export function staticKeyOf(
  keyNode: t.Node | null | undefined,
  computed: boolean,
  mode: StaticKeyMode
) {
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
