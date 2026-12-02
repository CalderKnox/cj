import * as t from "@babel/types";

import {
  collectGlobalTaint,
  isUnshadowedGlobal,
} from "../../../utils/globals.js";
import { evaluateConstant } from "./evaluator.js";

const VALID_FLAGS = /^[dgimsuvy]*$/;

/**
 * `new RegExp("\\d+", "g")` / `RegExp("\\d+", "g")` → `/\d+/g`。
 *
 * 只处理字面量参数，并且要求：
 * - RegExp 全局未被遮蔽 / 改写；
 * - pattern 非空、不含 `/` 与行终止符（Babel 生成 regex literal 时不会
 *   自动转义 `/`）；
 * - flags 合法且能通过 `new RegExp` 校验。
 */
export function desugarRegExp() {
  return {
    name: "desugar-regexp",
    visitor: {
      Program: {
        enter(programPath, state) {
          state.globalTaint = collectGlobalTaint(programPath);
        },
      },

      "CallExpression|NewExpression": {
        exit(path, state) {
          if (!state.globalTaint) {
            return;
          }

          const { node } = path;

          if (!t.isIdentifier(node.callee, { name: "RegExp" })) {
            return;
          }

          if (!isUnshadowedGlobal(path, "RegExp", state.globalTaint)) {
            return;
          }

          const args = node.arguments;

          if (args.length < 1 || args.length > 2) {
            return;
          }

          if (args.some((argument) => t.isSpreadElement(argument))) {
            return;
          }

          const patternResult = evaluateConstant(args[0]);

          if (!patternResult.ok || typeof patternResult.value !== "string") {
            return;
          }

          let flags = "";

          if (args.length === 2) {
            const flagsResult = evaluateConstant(args[1]);

            if (!flagsResult.ok || typeof flagsResult.value !== "string") {
              return;
            }

            flags = flagsResult.value;
          }

          const pattern = patternResult.value;

          if (
            pattern === "" ||
            pattern.includes("/") ||
            hasLineTerminator(pattern)
          ) {
            return;
          }

          if (
            !VALID_FLAGS.test(flags) ||
            new Set(flags).size !== flags.length
          ) {
            return;
          }

          try {
            new RegExp(pattern, flags);
          } catch {
            return;
          }

          path.replaceWith(t.regExpLiteral(pattern, flags));
        },
      },
    },
  };
}

function hasLineTerminator(value) {
  if (/[\n\r]/.test(value)) {
    return true;
  }

  return (
    value.includes(String.fromCharCode(0x20_28)) ||
    value.includes(String.fromCharCode(0x20_29))
  );
}
