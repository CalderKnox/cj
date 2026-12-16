import type { PluginObject } from "@babel/core";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
} from "@cj/core/utils/globals.js";

import { isStringLiteralExpression } from "../statement/directive.js";
import { replaceStatementWithStatements } from "../statement/statement.js";
import { analyzeDispatcher } from "./analyze-dispatcher.js";
import { analyzeArrayDispatcher } from "./array-dispatcher.js";

type LoopNode = t.WhileStatement | t.ForStatement;

/**
 * 保守的 switch 状态机（control-flow flattening）还原。
 *
 * 目标形态：
 *
 *     var state = 0;
 *     while (true) {
 *       switch (state) {
 *         case 0: a(); state = 1; continue;
 *         case 1: b(); state = 2; break;
 *         case 2: return c();
 *       }
 *     }
 *
 * 沿状态转移图做结构化重建：
 * - 线性状态链展开为顺序语句；
 * - `if (test) state = A; else state = B` 恢复为 `if` 分支；
 * - 分支的汇合点由后支配树给出，共享尾部只展开一次；
 * - 前向支配树的回边用于识别循环并拒绝还原。
 *
 * 任何以下情况都保持原结构：
 * - case 内有分支赋值 / 条件跳转 / fallthrough；
 * - 状态变量在 dispatcher 之外被读取或写入；
 * - case 内有 let/const/function/class 等作用域相关声明；
 * - case body 内出现 break/continue/return/throw（终止符除外）；
 * - 存在环、不可达 case 带 var 声明、外部 eval/with 等。
 *
 * 具体职责拆分：
 * - `loop-pattern.js` 识别无限循环 + switch；
 * - `case-parser.js` / `case-body-safety.js` 解析并校验 case；
 * - `entry-state.js` 读取入口状态；
 * - `state-usage.js` 校验状态变量只在 dispatcher 内使用；
 * - `dominator-tree.js` 计算支配 / 后支配树；
 * - `reconstruct.js` 按支配关系展开成结构化语句。
 */
export function restoreSwitchDispatchers() {
  const plugin: PluginObject = {
    name: "restore-switch-dispatchers",
    visitor: {
      Program: {
        exit(programPath) {
          // 前置 Program.exit pass 可能已替换节点；刷新绑定后再解析。
          programPath.scope.crawl();

          const taint = collectGlobalTaint(programPath);
          const memberWrites = collectGlobalMemberWrites(programPath);

          if (taint.hasDirectEval || taint.hasDynamicCode || taint.hasWith) {
            return;
          }

          const targets: {
            loopPath: NodePath<LoopNode>;
            statements: t.Statement[];
          }[] = [];

          programPath.traverse({
            "WhileStatement|ForStatement"(loopPath: NodePath<LoopNode>) {
              let statements: t.Statement[] | null = null;

              try {
                statements =
                  analyzeDispatcher(loopPath) ??
                  analyzeArrayDispatcher(loopPath, { ...taint, memberWrites });
              } catch {
                // fail-closed：分析异常时保持原循环，不中断整趟变换。
                statements = null;
              }

              if (statements) {
                targets.push({ loopPath, statements });
              }
            },
          });

          for (const { loopPath, statements } of targets) {
            if (!loopPath.node || loopPath.removed) {
              continue;
            }

            if (wouldIntroduceDirective(loopPath, statements)) {
              continue;
            }

            replaceStatementWithStatements(loopPath, statements);
          }
        },
      },
    },
  };

  return plugin;
}

/**
 * 替换结果首条语句是字符串表达式且循环位于 Program / 函数体的 directive
 * prologue 时，替换会把字符串提升为真正 directive（例如 `"use strict"`），
 * 改变整个脚本 / 函数的严格模式。此时保持原结构。
 */
function wouldIntroduceDirective(
  loopPath: NodePath<LoopNode>,
  statements: t.Statement[]
) {
  const first = statements[0];

  if (
    !first ||
    !t.isExpressionStatement(first) ||
    !isStringLiteralExpression(first.expression)
  ) {
    return false;
  }

  const parentPath = loopPath.parentPath;

  if (!parentPath?.node) {
    return false;
  }

  const body = directiveHostBody(parentPath);

  if (!body) {
    return false;
  }

  const index = body.indexOf(loopPath.node);

  if (index === -1) {
    return false;
  }

  for (let i = 0; i < index; i++) {
    const statement = body[i];

    if (
      !t.isExpressionStatement(statement) ||
      !isStringLiteralExpression(statement.expression)
    ) {
      return false;
    }
  }

  return true;
}

function directiveHostBody(parentPath: NodePath) {
  if (parentPath.isProgram()) {
    return parentPath.node.body;
  }

  if (!parentPath.isBlockStatement()) {
    return null;
  }

  const host = parentPath.parentPath;

  return host?.isFunction() && host.node.body === parentPath.node
    ? parentPath.node.body
    : null;
}
