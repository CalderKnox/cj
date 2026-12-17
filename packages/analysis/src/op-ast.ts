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

/** 求值可能得到对象；无法证明为原始值时 fail-closed 返回 true。 */
export function mayBeObject(node: t.Node | null | undefined) {
  if (node === null || node === undefined) {
    return false;
  }

  return mayBeObjectInner(node, new Set<t.Node>(), 0);
}

const MAX_MAY_BE_OBJECT_DEPTH = 256;

const UNARY_OPERATORS: ReadonlySet<string> = new Set([
  "-",
  "+",
  "!",
  "~",
  "typeof",
  "void",
  "delete",
]);

const UPDATE_OPERATORS: ReadonlySet<string> = new Set(["++", "--"]);

const BINARY_OPERATORS: ReadonlySet<string> = new Set([
  "==",
  "!=",
  "===",
  "!==",
  "<",
  "<=",
  ">",
  ">=",
  "in",
  "instanceof",
  "<<",
  ">>",
  ">>>",
  "+",
  "-",
  "*",
  "/",
  "%",
  "**",
  "|",
  "^",
  "&",
]);

const COMPOUND_ASSIGN_OPERATORS: ReadonlySet<string> = new Set([
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "**=",
  "<<=",
  ">>=",
  ">>>=",
  "|=",
  "^=",
  "&=",
]);

const PRIMITIVE_LITERAL_TYPES: ReadonlySet<string> = new Set([
  "StringLiteral",
  "NumericLiteral",
  "BooleanLiteral",
  "NullLiteral",
  "BigIntLiteral",
  "DecimalLiteral",
]);

const TRANSPARENT_WRAPPER_TYPES: ReadonlySet<string> = new Set([
  "TSAsExpression",
  "TSTypeAssertion",
  "TSNonNullExpression",
  "TSInstantiationExpression",
  "TypeCastExpression",
  "ChainExpression",
]);

type MayBeFn = (
  node: t.Node | null | undefined,
  active: Set<t.Node>,
  depth: number
) => boolean;

type ClassifyFn = (node: t.Node, active: Set<t.Node>, depth: number) => boolean;

const mayBeObjectInner: MayBeFn = (node, active, depth) => {
  if (
    node === null ||
    node === undefined ||
    typeof node !== "object" ||
    Array.isArray(node) ||
    typeof node.type !== "string"
  ) {
    return true;
  }

  if (depth >= MAX_MAY_BE_OBJECT_DEPTH) {
    return true;
  }

  if (active.has(node)) {
    return true;
  }

  active.add(node);

  try {
    return classifyObjectPossibility(node, active, depth + 1);
  } finally {
    active.delete(node);
  }
};

const mayBeChildObject = (
  child: t.Node | null | undefined,
  active: Set<t.Node>,
  depth: number
) => {
  if (child === null || child === undefined) {
    return true;
  }

  return mayBeObjectInner(child, active, depth);
};

const classifyObjectPossibility: ClassifyFn = (node, active, depth) => {
  if (PRIMITIVE_LITERAL_TYPES.has(node.type)) {
    return false;
  }

  switch (node.type) {
    case "Identifier":
    case "CallExpression":
    case "OptionalCallExpression":
    case "NewExpression":
    case "MemberExpression":
    case "OptionalMemberExpression":
    case "TaggedTemplateExpression":
    case "RegExpLiteral":
    case "ObjectExpression":
    case "ArrayExpression":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
    case "ClassExpression":
    case "ThisExpression":
    case "Super":
    case "MetaProperty":
    case "ImportExpression":
    case "YieldExpression": {
      return true;
    }

    case "TemplateLiteral": {
      return !(Array.isArray(node.quasis) && Array.isArray(node.expressions));
    }

    case "UnaryExpression": {
      const operator: unknown = Reflect.get(node, "operator");

      return typeof operator !== "string" || !UNARY_OPERATORS.has(operator);
    }

    case "UpdateExpression": {
      const operator: unknown = Reflect.get(node, "operator");

      return typeof operator !== "string" || !UPDATE_OPERATORS.has(operator);
    }

    case "BinaryExpression": {
      const operator: unknown = Reflect.get(node, "operator");

      return typeof operator !== "string" || !BINARY_OPERATORS.has(operator);
    }

    case "AssignmentExpression": {
      const operator: unknown = Reflect.get(node, "operator");

      if (operator === "=") {
        return mayBeChildObject(node.right, active, depth);
      }

      return !(
        typeof operator === "string" && COMPOUND_ASSIGN_OPERATORS.has(operator)
      );
    }

    case "AwaitExpression": {
      return mayBeChildObject(node.argument, active, depth);
    }

    case "ParenthesizedExpression": {
      return mayBeChildObject(node.expression, active, depth);
    }

    case "SequenceExpression": {
      if (!Array.isArray(node.expressions) || node.expressions.length === 0) {
        return true;
      }

      return mayBeChildObject(node.expressions.at(-1), active, depth);
    }

    case "ConditionalExpression": {
      return (
        mayBeChildObject(node.consequent, active, depth) ||
        mayBeChildObject(node.alternate, active, depth)
      );
    }

    case "LogicalExpression": {
      return (
        mayBeChildObject(node.left, active, depth) ||
        mayBeChildObject(node.right, active, depth)
      );
    }

    default: {
      if (TRANSPARENT_WRAPPER_TYPES.has(node.type)) {
        // SAFETY: transparent wrapper AST nodes expose an `expression` child.
        const expression = Reflect.get(node, "expression") as
          | t.Node
          | null
          | undefined;

        return mayBeChildObject(expression, active, depth);
      }

      return true;
    }
  }
};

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
