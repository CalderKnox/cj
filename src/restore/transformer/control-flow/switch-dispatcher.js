import { replaceStatementWithStatements } from "../statement/statement.js";
import { collectGlobalTaint } from "../../../utils/globals.js";
import { analyzeDispatcher } from "./analyze-dispatcher.js";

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
 * 只有在状态转移图从入口开始是一条无环、无歧义的链时才展开成顺序语句。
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
 * - `linearize.js` 沿状态图展开。
 */
export function restoreSwitchDispatchers() {
  return {
    name: "restore-switch-dispatchers",
    visitor: {
      Program: {
        exit(programPath) {
          if (collectGlobalTaint(programPath).hasDirectEval) return;

          const targets = [];

          programPath.traverse({
            "WhileStatement|ForStatement"(loopPath) {
              const statements = analyzeDispatcher(loopPath);
              if (statements) targets.push({ loopPath, statements });
            },
          });

          for (const { loopPath, statements } of targets) {
            if (!loopPath.node || loopPath.removed) continue;
            replaceStatementWithStatements(loopPath, statements);
          }
        },
      },
    },
  };
}
