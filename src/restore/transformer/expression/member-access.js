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
 */
export function resolveMemberAccess() {
  return {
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
    },
  };
}

function resolveLiteralRead(path) {
  if (!isReadUse(path)) {
    return false;
  }

  const { node } = path;
  const key = getStaticPropertyKey(node);

  if (key == null) {
    return false;
  }

  let replacement = null;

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

function convertComputedKey(path) {
  const { node } = path;

  if (!node.computed || !t.isStringLiteral(node.property)) {
    return;
  }

  if (!IDENTIFIER_NAME.test(node.property.value)) {
    return;
  }

  node.property = t.identifier(node.property.value);
  node.computed = false;
}
