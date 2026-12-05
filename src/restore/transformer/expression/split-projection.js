import * as t from "@babel/types";

import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  GLOBAL_MEMBER_WILDCARD,
  PROTOTYPE_WILDCARD,
} from "../../../utils/globals.js";
import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { evaluateConstant } from "./evaluator.js";
import { getStaticPropertyKey, isReadUse } from "./literal-lookup.js";
import { toLiteralNode } from "./literal-node.js";
import { readStaticPath, collectResultChain } from "./projection-read.js";

/** 捕获宿主内置，避免工具进程内其它模块改写后影响折叠结果。 */
const STRING_SPLIT = String.prototype.split;

/**
 * 字符串字面量的 `split` 端点投影：
 *
 *     "a,b,c".split(",")[1]     → "b"
 *     "a,b,c".split(",").length → 3
 *
 * `split` 返回新数组（身份可观测），因此只接受：
 * - 接收者是字符串字面量；
 * - 实参是 0–2 个常量（分隔符为 string / undefined，limit 为 number）；
 * - `String.prototype.split` 未被原型改写；
 * - 结果继续被静态索引 / 读 length，且终点是原始值。
 */
export function resolveSplitProjections() {
  let guard = null;

  return {
    name: "resolve-split-projections",
    visitor: {
      Program: {
        enter(programPath) {
          const taint = collectGlobalTaint(programPath);

          guard = {
            taint,
            memberWrites: collectGlobalMemberWrites(programPath),
            disabled:
              taint.hasDirectEval || taint.hasDynamicCode || taint.hasWith,
          };
        },
      },
      CallExpression: {
        exit(callPath) {
          if (!guard || guard.disabled) {
            return;
          }

          const receiverPath = resolveSplitReceiver(callPath, guard);

          if (!receiverPath) {
            return;
          }

          const values = [];

          for (const argument of callPath.node.arguments) {
            if (t.isSpreadElement(argument)) {
              return;
            }

            const result = evaluateConstant(argument);

            if (!result.ok) {
              return;
            }

            values.push(result.value);
          }

          if (!validSplitArgs(values)) {
            return;
          }

          let result;

          try {
            result = STRING_SPLIT.apply(receiverPath.node.value, values);
          } catch {
            return;
          }

          const chain = collectResultChain(callPath);

          if (!chain || !isReadUse(chain.outermost)) {
            return;
          }

          const resolved = readStaticPath(result, chain.keys);

          if (!resolved.ok) {
            return;
          }

          const replacement = toLiteralNode(resolved.value);

          if (!replacement) {
            return;
          }

          if (!canReplaceWithStringLiteral(chain.outermost, replacement)) {
            return;
          }

          chain.outermost.replaceWith(replacement);
        },
      },
    },
  };
}

function resolveSplitReceiver(callPath, guard) {
  const calleePath = callPath.get("callee");

  if (!calleePath.isMemberExpression()) {
    return null;
  }

  if (getStaticPropertyKey(calleePath.node) !== "split") {
    return null;
  }

  if (
    guard.taint.prototypeTainted.has("split") ||
    guard.taint.prototypeTainted.has(PROTOTYPE_WILDCARD)
  ) {
    return null;
  }

  // 通过原型别名（`Object.getPrototypeOf("").split = ...`）改写时不会进入
  // prototypeTainted；任何 `split` 成员写都保守拒绝。
  if (
    guard.memberWrites.has("split") ||
    guard.memberWrites.has(GLOBAL_MEMBER_WILDCARD)
  ) {
    return null;
  }

  const objectPath = calleePath.get("object");

  return objectPath.isStringLiteral() ? objectPath : null;
}

function validSplitArgs(values) {
  if (values.length > 2) {
    return false;
  }

  if (values.length >= 1 && !isSeparator(values[0])) {
    return false;
  }

  return values.length < 2 || typeof values[1] === "number";
}

function isSeparator(value) {
  return value === undefined || typeof value === "string";
}
