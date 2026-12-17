import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

import { applyInline } from "./apply-inline.js";
import { isWithinExpressionNodeBudget } from "./expression-purity.js";
import { createInlineFactsCache, programPathOf } from "./program-facts.js";
import {
  resolveInlineFunction,
  resolvePoolMethod,
} from "./resolve-function.js";
import { getReturnExpressionPath } from "./return-expression.js";
import { isInsideWith } from "./with-scope.js";

/**
 * 受限函数内联 / 特化。
 *
 * 目标形态：
 *
 *     function d(i) { return table[i - 0x10]; }
 *     use(d(0x13));        →  use("value")
 *
 * 只处理：
 * - 本地函数声明 / 函数表达式 / 箭头函数绑定；
 * - 单一 return 表达式（多语句 / 循环留给沙箱阶段）；
 * - 纯表达式体：无调用、赋值、this、arguments、嵌套函数、eval、with；
 * - 所有实参是常量；
 * - 自由引用在调用点解析到同一 Binding，且初始化顺序可证明。
 *
 * 内联后必须化简成字面量或常量表读取结果，否则放弃，不留半成品。
 */
export function inlineSimpleFunctions() {
  const factsCache = createInlineFactsCache();

  return {
    name: "inline-simple-functions",
    visitor: {
      Program: {
        enter() {
          factsCache.reset();
        },
        exit() {
          factsCache.reset();
        },
      },
      CallExpression: {
        exit(path: NodePath<t.CallExpression>) {
          inlineCall(path, factsCache);
        },
      },
    },
  };
}

function inlineCall(
  callPath: NodePath<t.CallExpression>,
  factsCache: ReturnType<typeof createInlineFactsCache>
) {
  if (isInsideWith(callPath)) {
    return;
  }

  const programPath = programPathOf(callPath);

  if (!programPath) {
    return;
  }

  const facts = factsCache.factsFor(programPath);
  const calleePath = callPath.get("callee");

  const resolved = calleePath.isIdentifier()
    ? resolveInlineFunction(calleePath, { facts })
    : resolvePoolMethod(calleePath, { facts });

  if (!resolved) {
    return;
  }

  const returnPath = getReturnExpressionPath(
    resolved.functionPath,
    resolved.functionNode
  );

  if (!returnPath || !isWithinExpressionNodeBudget(returnPath.node)) {
    return;
  }

  const applied = applyInline(
    callPath,
    {
      targetPath: resolved.functionPath,
      targetNode: resolved.functionNode,
      params: resolved.params,
      binding: resolved.binding,
      containerBinding: resolved.containerBinding ?? null,
    },
    { facts }
  );

  if (applied.ok) {
    callPath.replaceWith(applied.replacement);
  }
}
