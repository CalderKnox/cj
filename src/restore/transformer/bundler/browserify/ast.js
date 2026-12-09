import * as t from "@babel/types";

/** Browserify pass 的纯 AST 辅助（无状态、无副作用）。 */

/**
 * 带父节点 / 祖父节点的纯 AST 遍历，用于判定某个标识符是否只出现在
 * 允许位置。
 *
 * @param {object} node
 * @param {object|null} parent
 * @param {object|null} grandparent
 * @param {(node: object, parent: object|null, grandparent: object|null) => void} visitor
 */
function scanReferences(node, parent, grandparent, visitor) {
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
    const child = node[key];

    if (Array.isArray(child)) {
      for (const item of child) {
        scanReferences(item, node, parent, visitor);
      }
    } else {
      scanReferences(child, node, parent, visitor);
    }
  }
}

/* -------------------------------------------------------------------------- *
 * Pure helpers
 * -------------------------------------------------------------------------- */

function isLiteralModuleId(node) {
  return Boolean(node) && (t.isStringLiteral(node) || t.isNumericLiteral(node));
}

function staticModuleKey(property) {
  if (property.computed) {
    if (t.isStringLiteral(property.key) || t.isNumericLiteral(property.key)) {
      return String(property.key.value);
    }

    return null;
  }

  if (t.isIdentifier(property.key)) {
    return property.key.name;
  }

  if (t.isStringLiteral(property.key) || t.isNumericLiteral(property.key)) {
    return String(property.key.value);
  }

  return null;
}

function isStaticProperty(node) {
  return t.isStringLiteral(node) || t.isNumericLiteral(node);
}

function rootIdentifier(node) {
  let current = node;

  while (
    t.isMemberExpression(current) ||
    t.isOptionalMemberExpression(current)
  ) {
    current = current.object;
  }

  return t.isIdentifier(current) ? current : null;
}

function isEmptyObject(node) {
  return t.isObjectExpression(node) && node.properties.length === 0;
}

function isModuleObject(node) {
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

function isModuleExports(node, moduleName) {
  if (!t.isMemberExpression(node) || node.computed) {
    return false;
  }

  return (
    t.isIdentifier(node.object, { name: moduleName }) &&
    t.isIdentifier(node.property, { name: "exports" })
  );
}

function walk(node, visitor) {
  if (!node || typeof node !== "object") {
    return;
  }

  visitor(node);

  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const child = node[key];

    if (Array.isArray(child)) {
      for (const item of child) {
        walk(item, visitor);
      }
    } else if (child && typeof child === "object") {
      walk(child, visitor);
    }
  }
}

function countNodes(node) {
  let count = 0;

  walk(node, () => {
    count++;
  });

  return count;
}

function collectUsedNames(programNode) {
  const used = new Set();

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
  isStaticProperty,
  rootIdentifier,
  isEmptyObject,
  isModuleObject,
  isModuleExports,
  walk,
  countNodes,
  collectUsedNames,
};
