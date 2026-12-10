import type { PluginObject } from "@babel/core";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { canReplaceWithStringLiteral } from "../statement/directive.js";
import {
  getStaticPropertyKey,
  isReadUse,
  resolveArrayLiteralProperty,
  resolveObjectLiteralProperty,
  resolveStringLiteralProperty,
} from "./literal-lookup.js";

const IDENTIFIER_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * 成员访问化简。
 *
 * 1. 解析字面量对象 / 数组 / 字符串的自身属性：
 *
 *        ({"a": 1})["a"]  → 1
 *        [1, 2][0]        → 1
 *        "abc".length     → 3
 *
 *    缺失属性不折叠（可能来自原型链），越界索引不折叠（可能来自被扩展的
 *    原型），访问器 / spread 也不折叠。
 *
 * 2. `obj["key"]` → `obj.key`（仅限合法 ASCII 标识符）。
 *
 * 3. 对象字面量 / 方法上的静态计算键展平：
 *
 *        ({ ["a"]: 1 })   → ({ a: 1 })
 *        ({ ["m"]() {} }) → ({ m() {} })
 *
 *    例外是 `"__proto__"`：计算键创建**自有属性**，非计算键设置原型，
 *    两者语义不同，必须保持原样。
 */
export function resolveMemberAccess() {
  const plugin: PluginObject = {
    name: "resolve-member-access",
    visitor: {
      MemberExpression: {
        exit(path) {
          if (resolveLiteralRead(path)) {
            return;
          }

          convertComputedKey(path);
        },
      },
      ObjectProperty: {
        exit: flattenComputedObjectKey,
      },
      ObjectMethod: {
        exit: flattenComputedObjectKey,
      },
    },
  };

  return plugin;
}

function resolveLiteralRead(path: NodePath<t.MemberExpression>) {
  if (!isReadUse(path)) {
    return false;
  }

  const { node } = path;
  const key = getStaticPropertyKey(node);

  if (key == null) {
    return false;
  }

  let replacement: t.Expression | null = null;

  if (t.isObjectExpression(node.object)) {
    replacement = resolveObjectLiteralProperty(node.object, key);
  } else if (t.isArrayExpression(node.object)) {
    replacement = resolveArrayLiteralProperty(node.object, key);
  } else if (t.isStringLiteral(node.object)) {
    replacement = resolveStringLiteralProperty(node.object, key);
  }

  if (!replacement) {
    return false;
  }

  if (!canReplaceWithStringLiteral(path, replacement)) {
    return false;
  }

  path.replaceWith(replacement);

  return true;
}

function convertComputedKey(path: NodePath<t.MemberExpression>) {
  const { node } = path;

  if (!node.computed || !t.isStringLiteral(node.property)) {
    return;
  }

  if (!IDENTIFIER_NAME.test(node.property.value)) {
    return;
  }

  Object.assign(node, {
    property: t.identifier(node.property.value),
    computed: false,
  });
}

/**
 * `{ ["key"]: value }` → `{ key: value }`。
 *
 * 计算键 `"__proto__"` 创建自有属性，而非计算键会设置原型，语义不同，
 * 必须保持原样。
 */
function flattenComputedObjectKey(
  path: NodePath<t.ObjectProperty | t.ObjectMethod>
) {
  const { node } = path;

  if (!node.computed || !t.isStringLiteral(node.key)) {
    return;
  }

  if (node.key.value === "__proto__") {
    return;
  }

  if (!IDENTIFIER_NAME.test(node.key.value)) {
    return;
  }

  Object.assign(node, {
    key: t.identifier(node.key.value),
    computed: false,
  });
}
