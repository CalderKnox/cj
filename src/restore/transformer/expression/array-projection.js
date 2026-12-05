import * as t from "@babel/types";

import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  GLOBAL_MEMBER_WILDCARD,
  PROTOTYPE_WILDCARD,
} from "../../../utils/globals.js";
import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { evaluateConstant } from "./evaluator.js";
import { literalDataToValue } from "./literal-data.js";
import { getStaticPropertyKey, isReadUse } from "./literal-lookup.js";
import { toLiteralNode } from "./literal-node.js";
import { collectResultChain, readStaticPath } from "./projection-read.js";

/** 捕获宿主内置，避免工具进程内其它模块改写后影响折叠结果。 */
const ARRAY_FLAT = Array.prototype.flat;
const ARRAY_CONCAT = Array.prototype.concat;

/**
 * 内联数组字面量的 `flat` / `concat` 端点投影：
 *
 *     [1,[2,[3]]].flat()[1]      → 2
 *     [1].concat([2,3],4)[2]     → 3
 *
 * 结果数组身份可观测，因此只接受：
 * - 接收者是内联数组字面量；
 * - `flat` 的 depth 是 0.. 的整数常量；`concat` 实参都是纯字面量；
 * - 对应原型方法未被改写（含别名 / defineProperty / Reflect.set）；
 * - 结果继续被静态索引 / 读 length，且终点是原始值。
 */
export function resolveArrayProjections() {
  let guard = null;

  return {
    name: "resolve-array-projections",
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

          const method = resolveInlineArrayMethod(callPath, guard);

          if (!method) {
            return;
          }

          const result = callArrayMethod(callPath, method);

          if (!result) {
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

function resolveInlineArrayMethod(callPath, guard) {
  const calleePath = callPath.get("callee");

  if (!calleePath.isMemberExpression()) {
    return null;
  }

  const method = getStaticPropertyKey(calleePath.node);

  if (method !== "flat" && method !== "concat") {
    return null;
  }

  if (
    guard.taint.prototypeTainted.has(method) ||
    guard.taint.prototypeTainted.has(PROTOTYPE_WILDCARD) ||
    guard.memberWrites.has(method) ||
    guard.memberWrites.has(GLOBAL_MEMBER_WILDCARD)
  ) {
    return null;
  }

  const objectPath = calleePath.get("object");

  return objectPath.isArrayExpression() ? method : null;
}

function callArrayMethod(callPath, method) {
  const calleePath = callPath.get("callee");
  const receiver = literalDataToValue(calleePath.get("object").node, {
    holes: "absent",
  });

  if (!receiver.ok) {
    return null;
  }

  const args = callPath.node.arguments;

  if (args.some((argument) => t.isSpreadElement(argument))) {
    return null;
  }

  try {
    return method === "flat"
      ? callFlat(receiver.value, args)
      : callConcat(receiver.value, args);
  } catch {
    return null;
  }
}

function callFlat(receiver, args) {
  if (args.length > 1) {
    return null;
  }

  if (args.length === 0) {
    return ARRAY_FLAT.call(receiver, 1);
  }

  const depth = evaluateConstant(args[0]);

  if (
    !depth.ok ||
    typeof depth.value !== "number" ||
    !Number.isInteger(depth.value) ||
    depth.value < 0
  ) {
    return null;
  }

  return ARRAY_FLAT.call(receiver, depth.value);
}

function callConcat(receiver, args) {
  const values = [];

  for (const argument of args) {
    const value = literalDataToValue(argument, { holes: "absent" });

    if (!value.ok) {
      return null;
    }

    values.push(value.value);
  }

  return ARRAY_CONCAT.apply(receiver, values);
}
