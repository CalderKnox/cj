import * as t from "@babel/types";

/** Browserify pass 的纯 AST 辅助（无状态、无副作用）。 */

/**
 * 带父节点 / 祖父节点的纯 AST 遍历，用于判定某个标识符是否只出现在
 * 允许位置。
 *
 */
type ReferenceVisitor = (
  node: t.Node,
  parent: t.Node | null,
  grandparent: t.Node | null
) => void;

function scanReferences(
  node: t.Node | null | undefined,
  parent: t.Node | null,
  grandparent: t.Node | null,
  visitor: ReferenceVisitor
): void {
  if (!node || typeof node !== "object") {
    return;
  }

  if (Array.isArray(node)) {
    for (const item of node) {
      scanReferences(item, parent, grandparent, visitor);
    }

    return;
  }

  visitor(node, parent, grandparent);

  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const child: unknown = Reflect.get(node, key);

    if (Array.isArray(child)) {
      for (const item of child) {
        if (t.isNode(item)) {
          scanReferences(item, node, parent, visitor);
        }
      }
    } else {
      scanReferences(t.isNode(child) ? child : null, node, parent, visitor);
    }
  }
}

/* -------------------------------------------------------------------------- *
 * Pure helpers
 * -------------------------------------------------------------------------- */

function isLiteralModuleId(node: t.Node | null | undefined) {
  return t.isStringLiteral(node) || t.isNumericLiteral(node);
}

function staticModuleKey(property: t.ObjectProperty) {
  if (!property.computed && t.isIdentifier(property.key)) {
    return property.key.name;
  }
  return isLiteralModuleId(property.key) ? String(property.key.value) : null;
}

function rootIdentifier(node: t.Node | null | undefined) {
  let current = node;

  while (
    t.isMemberExpression(current) ||
    t.isOptionalMemberExpression(current)
  ) {
    current = current.object;
  }

  return t.isIdentifier(current) ? current : null;
}

function isEmptyObject(node: t.Node | null | undefined) {
  return t.isObjectExpression(node) && node.properties.length === 0;
}

function isModuleObject(node: t.Node | null | undefined) {
  if (!t.isObjectExpression(node) || node.properties.length !== 1) {
    return false;
  }

  const [property] = node.properties;

  if (!t.isObjectProperty(property) || property.computed) {
    return false;
  }

  if (
    !t.isIdentifier(property.key, { name: "exports" }) &&
    !t.isStringLiteral(property.key, { value: "exports" })
  ) {
    return false;
  }

  return isEmptyObject(property.value);
}

function isModuleExports(node: t.Node | null | undefined, moduleName: string) {
  if (!t.isMemberExpression(node) || node.computed) {
    return false;
  }

  return (
    t.isIdentifier(node.object, { name: moduleName }) &&
    t.isIdentifier(node.property, { name: "exports" })
  );
}

function walk(
  node: t.Node | null | undefined,
  visitor: (node: t.Node) => void
) {
  scanReferences(node, null, null, (current) => visitor(current));
}

function countNodes(node: t.Node | null | undefined) {
  let count = 0;

  walk(node, () => {
    count++;
  });

  return count;
}

function collectUsedNames(programNode: t.Program) {
  const used = new Set<string>();

  walk(programNode, (node) => {
    if (t.isIdentifier(node)) {
      used.add(node.name);
    } else if (t.isStringLiteral(node)) {
      used.add(node.value);
    }
  });

  return used;
}

export {
  scanReferences,
  isLiteralModuleId,
  staticModuleKey,
  isLiteralModuleId as isStaticProperty,
  rootIdentifier,
  isEmptyObject,
  isModuleObject,
  isModuleExports,
  walk,
  countNodes,
  collectUsedNames,
};
