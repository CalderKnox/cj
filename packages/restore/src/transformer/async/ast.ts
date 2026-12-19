import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

/**
 * 跨子模块共享的纯 AST 辅助。
 *
 * 这里不包含任何 pass 语义，只做解包、静态成员名与子树布尔查询，便于
 * 守卫、链解析和 microtask 分析共用同一实现。
 */
export function unwrapNode(node: t.Node | null | undefined) {
  let current = node;

  while (current && t.isParenthesizedExpression(current)) {
    current = current.expression ?? null;
  }

  return current ?? null;
}

/** 静态字符串 / 数字 / 无插值模板键；未知或动态键返回 null。 */
export function staticKeyName(node: t.Node | null | undefined) {
  const key = unwrapNode(node);

  if (t.isStringLiteral(key)) {
    return key.value;
  }

  if (t.isNumericLiteral(key)) {
    return String(key.value);
  }

  if (t.isTemplateLiteral(key)) {
    return templateKeyName(key);
  }

  return null;
}

/** 解包括号表达式路径，返回最内层表达式路径。 */
export function unwrapExpressionPath(path: NodePath) {
  let current: NodePath = path;

  while (current?.isParenthesizedExpression?.()) {
    current = current.get("expression");
  }

  return current;
}

/** 非计算属性名 / 字符串字面量计算属性名；动态键返回 null。 */
export function memberName(member: t.Node | null | undefined) {
  if (
    !member ||
    (!t.isMemberExpression(member) && !t.isOptionalMemberExpression(member))
  ) {
    return null;
  }

  if (!member.computed && t.isIdentifier(member.property)) {
    return member.property.name;
  }

  if (member.computed) {
    if (t.isStringLiteral(member.property)) {
      return member.property.value;
    }

    if (t.isTemplateLiteral(member.property)) {
      return templateKeyName(member.property);
    }
  }

  return null;
}

/** 无插值模板字面量键；含插值返回 null。 */
function templateKeyName(node: t.TemplateLiteral) {
  if (node.expressions.length !== 0) {
    return null;
  }

  const quasi = node.quasis[0];

  return quasi?.value.cooked ?? quasi?.value.raw ?? null;
}

/** 对象成员节点。 */
type ObjectMemberNode = t.ObjectMethod | t.ObjectProperty;
/** class 成员节点。 */
type ClassMemberNode = t.ClassMethod | t.ClassProperty;
/** 带静态键名的对象 / class 成员节点。 */
type KeyedMemberNode = ObjectMemberNode | ClassMemberNode;

/** 对象 / class 成员的静态键名；计算键或动态键返回 null。 */
export function propertyKeyName(node: KeyedMemberNode | null | undefined) {
  if (!node || !("key" in node) || !node.key) {
    return null;
  }

  if (!node.computed && t.isIdentifier(node.key)) {
    return node.key.name;
  }

  if (t.isStringLiteral(node.key)) {
    return node.key.value;
  }

  if (t.isTemplateLiteral(node.key)) {
    return templateKeyName(node.key);
  }

  return null;
}

/** 子树是否包含 `this`（不跨越函数边界判断）。 */
export function containsThis(path: NodePath) {
  let found = false;

  path.traverse({
    ThisExpression() {
      found = true;
    },
  });

  return found;
}

/** 子树是否引用了指定标识符名。 */
export function containsIdentifier(path: NodePath, name: string) {
  let found = false;

  path.traverse({
    ReferencedIdentifier(identifierPath) {
      if (identifierPath.node.name === name) {
        found = true;
      }
    },
  });

  return found;
}

/** 子树是否包含 `new.target`。 */
export function containsNewTarget(path: NodePath) {
  let found = false;

  path.traverse({
    MetaProperty(metaPath) {
      if (
        metaPath.node.meta.name === "new" &&
        metaPath.node.property.name === "target"
      ) {
        found = true;
      }
    },
  });

  return found;
}

/** 子树是否包含 `super`。 */
export function containsSuper(path: NodePath) {
  let found = false;

  path.traverse({
    Super() {
      found = true;
    },
  });

  return found;
}

/** 把一棵 AST 子树的所有节点加入集合（跳过位置字段）。 */
export function markSubtree(
  set: Set<t.Node>,
  node: t.Node | null | undefined
): void {
  if (!node || typeof node !== "object") {
    return;
  }

  set.add(node);

  for (const key of Object.keys(node)) {
    if (key === "loc" || key === "start" || key === "end") {
      continue;
    }

    const value: unknown = Reflect.get(node, key);

    if (Array.isArray(value)) {
      for (const item of value) {
        markSubtree(set, item);
      }
    } else if (t.isNode(value)) {
      markSubtree(set, value);
    }
  }
}

/**
 * 展开赋值模式，返回实际写入的叶子目标节点。
 *
 * 解构赋值（`[Promise.resolve] = [fn]`）与 `for-in/of` 左值可以写成员
 * 表达式，只看顶层节点会漏掉 Promise / thenable 改写。
 */
export function collectWriteTargetNodes(
  node: t.Node | null | undefined,
  targets: t.Node[] = []
) {
  const current = unwrapNode(node);

  if (!current) {
    return targets;
  }

  if (t.isAssignmentPattern(current)) {
    collectWriteTargetNodes(current.left, targets);
    return targets;
  }

  if (t.isRestElement(current)) {
    collectWriteTargetNodes(current.argument, targets);
    return targets;
  }

  if (t.isArrayPattern(current)) {
    for (const element of current.elements) {
      if (element) {
        collectWriteTargetNodes(element, targets);
      }
    }

    return targets;
  }

  if (t.isObjectPattern(current)) {
    for (const property of current.properties) {
      if (t.isRestElement(property)) {
        collectWriteTargetNodes(property.argument, targets);
      } else if (t.isObjectProperty(property)) {
        collectWriteTargetNodes(property.value, targets);
      }
    }

    return targets;
  }

  targets.push(current);

  return targets;
}

/** 写入目标（含解构 / for-in/of 模式）是否包含 `.then` 成员写入。 */
export function writesThenTarget(target: t.Node | null | undefined) {
  for (const leaf of collectWriteTargetNodes(target)) {
    if (
      (t.isMemberExpression(leaf) || t.isOptionalMemberExpression(leaf)) &&
      memberName(leaf) === "then"
    ) {
      return true;
    }
  }

  return false;
}
