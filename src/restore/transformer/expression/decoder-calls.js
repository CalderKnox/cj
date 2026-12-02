import * as t from "@babel/types";

import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { collectGlobalTaint, isUnshadowedGlobal } from "../../../utils/globals.js";
import { evaluateConstant } from "./evaluator.js";

const STRING_DECODERS = new Set(["atob", "unescape", "decodeURI", "decodeURIComponent"]);

/**
 * 折叠已知全局解码函数的常量调用：
 *
 *     atob("aGVsbG8=")              → "hello"
 *     decodeURIComponent("%41")     → "A"
 *     String.fromCharCode(65, 66)   → "AB"
 *
 * 只有在该全局没有被本地绑定遮蔽、且程序中没有静态赋值改写它时才折叠；
 * 存在直接 eval / with 时整体放弃。
 */
export function foldDecoderCalls() {
  return {
    name: "fold-decoder-calls",
    visitor: {
      Program: {
        enter(programPath, state) {
          state.globalTaint = collectGlobalTaint(programPath);
        },
      },

      CallExpression: {
        exit(path, state) {
          if (!state.globalTaint) return;

          const replacement = decodeCall(path, state.globalTaint);
          if (!replacement) return;
          if (!canReplaceWithStringLiteral(path, replacement)) return;

          path.replaceWith(replacement);
        },
      },
    },
  };
}

function decodeCall(path, taint) {
  const { callee, arguments: args } = path.node;

  if (args.some((argument) => t.isSpreadElement(argument))) return null;

  if (t.isIdentifier(callee)) {
    if (!STRING_DECODERS.has(callee.name)) return null;
    if (!isUnshadowedGlobal(path, callee.name, taint)) return null;

    const values = evaluateArguments(args);
    if (!values) return null;

    try {
      const decoded = globalThis[callee.name](...values);
      return typeof decoded === "string" ? t.stringLiteral(decoded) : null;
    } catch {
      return null;
    }
  }

  if (
    t.isMemberExpression(callee) &&
    !callee.computed &&
    t.isIdentifier(callee.object, { name: "String" }) &&
    t.isIdentifier(callee.property)
  ) {
    const method = callee.property.name;
    if (method !== "fromCharCode" && method !== "fromCodePoint") return null;
    if (!isUnshadowedGlobal(path, "String", taint)) return null;
    if (taint.tainted.has(method)) return null;

    const values = evaluateArguments(args);
    if (!values) return null;

    try {
      const decoded = String[method](...values);
      return typeof decoded === "string" ? t.stringLiteral(decoded) : null;
    } catch {
      return null;
    }
  }

  return null;
}

function evaluateArguments(args) {
  const values = [];

  for (const argument of args) {
    const result = evaluateConstant(argument);
    if (!result.ok) return null;
    values.push(result.value);
  }

  return values;
}
