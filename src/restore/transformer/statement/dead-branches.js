import * as t from "@babel/types";

import { collectGlobalTaint } from "../../../utils/globals.js";
import { isAlive } from "../../../utils/path.js";
import { refuse } from "../../model/stats.js";
import { evaluateConstant } from "../expression/evaluator.js";
import { isProgramCompletionPosition } from "./completion-value.js";

/**
 * 折叠常量条件分支：`if (false) { ... }` / `if (true) { ... }`。
 *
 * 只有 test 能被 `evaluateConstant` 静态求值为原始值时才处理——这同时
 * 证明 test 自身无副作用、不会抛异常。被选中 / 删除的分支按以下守卫处理：
 *
 * 1. **被选中的分支**不能是裸函数声明（sloppy 模式 Annex B 会把函数绑定
 *    提升到 var 作用域），也不能以字符串字面量开头（包成 BlockStatement
 *    后会变成 directive）。
 * 2. **被删除的分支**不能包含任何 `var` 声明或函数声明：`var` / function
 *    的提升与 Annex B 绑定在分支不执行时依然存在，删除会改变同名绑定的
 *    可观察性（`x` vs `typeof x`）。这是 fail-closed 的保守选择。
 * 3. 替换结果始终是一条语句（BlockStatement 或 EmptyStatement），因此不会
 *    把后续字符串暴露成 directive。
 *
 * 守卫：`constant-test-no-hoisting`。
 */
export function foldDeadBranches(stats) {
  return {
    name: "rebuild-dead-branches",
    visitor: {
      Program: {
        exit(programPath) {
          const dynamic = dynamicScopeCode(programPath);

          if (dynamic) {
            refuse(stats, dynamic, "meta", "动态作用域使分支折叠不可靠");

            return;
          }

          const targets = [];

          programPath.traverse({
            IfStatement(path) {
              const test = evaluateConstant(path.node.test);

              if (!test.ok) {
                return;
              }

              const truthy = Boolean(test.value);
              const keptPath = path.get(truthy ? "consequent" : "alternate");
              const removedPath = path.get(truthy ? "alternate" : "consequent");
              const kept = keptPath?.node ?? null;
              const removed = removedPath?.node ?? null;

              // IfStatement 会把空完成值的分支结果更新为 undefined（非空）。
              // 处于脚本完成值位置时，只有能证明替换后仍产生非空完成值才折叠。
              if (
                isProgramCompletionPosition(path) &&
                !completionIsNonEmpty(kept)
              ) {
                refuse(
                  stats,
                  "completion-value",
                  "control",
                  "分支折叠会改变脚本完成值"
                );

                return;
              }

              if (
                kept &&
                (t.isFunctionDeclaration(kept) || t.isClassDeclaration(kept))
              ) {
                refuse(
                  stats,
                  "declaration-branch",
                  "control",
                  "被选中分支是声明语句"
                );

                return;
              }

              if (kept && startsWithDirectiveString(kept)) {
                refuse(
                  stats,
                  "directive-branch",
                  "control",
                  "被选中分支会被提升为 directive"
                );

                return;
              }

              if (removed && !isBranchRemovable(removedPath)) {
                refuse(
                  stats,
                  "hoisted-binding-in-branch",
                  "bind",
                  "被删除分支包含 var / function 提升绑定"
                );

                return;
              }

              targets.push({ path, kept });
            },
          });

          for (const target of targets) {
            if (!isAlive(target.path)) {
              continue;
            }

            const replacement = target.kept
              ? t.isBlockStatement(target.kept)
                ? target.kept
                : t.blockStatement([target.kept])
              : t.emptyStatement();

            target.path.replaceWith(replacement);
            stats.deadBranchFold++;
          }
        },
      },
    },
  };
}

function dynamicScopeCode(programPath) {
  const { hasDirectEval, hasWith } = collectGlobalTaint(programPath);

  if (hasDirectEval) {
    return "direct-eval";
  }

  if (hasWith) {
    return "with-statement";
  }

  return null;
}

function startsWithDirectiveString(statement) {
  if (t.isExpressionStatement(statement)) {
    return t.isStringLiteral(statement.expression);
  }

  if (t.isBlockStatement(statement)) {
    return (
      statement.body.length > 0 && startsWithDirectiveString(statement.body[0])
    );
  }

  return false;
}

/**
 * 保守判断一条语句的完成值是否必然非空。
 *
 * IfStatement 会把“空完成值”的分支结果更新为 `undefined`（仍是非空完成值），
 * 因此当它处于脚本完成值位置时，用一条空完成值的语句替换它会让列表里更早
 * 的值复活。只有表达式语句、abrupt 语句，以及以它们结尾的块才能证明安全。
 */
function completionIsNonEmpty(statement) {
  if (!statement) {
    return false;
  }

  if (t.isExpressionStatement(statement)) {
    return true;
  }

  if (t.isThrowStatement(statement) || t.isReturnStatement(statement)) {
    return true;
  }

  // `break` / `continue` 的完成值是 empty；IfStatement 会把它更新为
  // undefined，而替换成 `{ break; }` 不会。不能在完成值位置折叠。
  if (t.isBlockStatement(statement)) {
    if (statement.body.length === 0) {
      return false;
    }

    return completionIsNonEmpty(statement.body.at(-1));
  }

  return false;
}

/** 被删除分支是否不携带任何提升到外层的绑定。 */
function isBranchRemovable(branchPath) {
  // `path.traverse()` 不会访问根节点本身：`if (false) var x = 1;`
  // 的 consequent 就是 VariableDeclaration。必须先检查根节点。
  if (branchPath.isFunctionDeclaration()) {
    return false;
  }

  if (branchPath.isVariableDeclaration() && branchPath.node.kind === "var") {
    return false;
  }

  let removable = true;

  branchPath.traverse({
    FunctionDeclaration() {
      removable = false;
    },
    VariableDeclaration(path) {
      if (path.node.kind === "var") {
        removable = false;
      }
    },
  });

  return removable;
}
