import type { PluginObject } from "@babel/core";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { decodeEncodedString } from "./string-decoders.js";

/**
 * 启发式字符串解码 pass（默认关闭，通过 `decodeStrings: true` 开启）。
 *
 * 会尝试 URL Decode / HTML Entity / Base64。由于是启发式，可能误伤
 * 看起来像编码的普通字符串；因此跳过 import/export/require 等承载
 * 模块说明符的位置，并保留 directive 安全保护。
 */
export function decodeStringLiterals() {
  const plugin: PluginObject = {
    name: "decode-string-literals",
    visitor: {
      StringLiteral(path) {
        if (!isValueLiteral(path)) {
          return;
        }

        const decoded = decodeEncodedString(path.node.value);

        if (decoded == null) {
          return;
        }

        const replacement = t.stringLiteral(decoded);

        if (!canReplaceWithStringLiteral(path, replacement)) {
          return;
        }

        path.replaceWith(replacement);
      },
    },
  };

  return plugin;
}

function isValueLiteral(path: NodePath<t.StringLiteral>) {
  const parent = path.parentPath;

  if (!parent) {
    return false;
  }

  if (
    parent.isImportDeclaration() ||
    parent.isExportNamedDeclaration() ||
    parent.isExportAllDeclaration() ||
    parent.isImportExpression()
  ) {
    return false;
  }

  if (parent.isCallExpression()) {
    const { callee } = parent.node;

    if (
      t.isIdentifier(callee, { name: "require" }) &&
      parent.node.arguments[0] === path.node
    ) {
      return false;
    }
  }

  return true;
}
