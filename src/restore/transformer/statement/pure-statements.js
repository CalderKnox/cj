import * as t from "@babel/types";

import { collectGlobalTaint } from "../../../utils/globals.js";
import { isAlive } from "../../../utils/path.js";
import { isPureExpression } from "../../analysis/effect-model.js";
import { refuse } from "../../model/stats.js";

/**
 * 删除函数体内的纯表达式语句与空语句。
 *
 * 为什么只处理函数体内？
 * - 脚本 / `eval` 的完成值（completion value）可以被外部观察；顶层语句
 *   即使“无副作用”，删掉最后一条值语句也会改变完成值。
 * - 函数体的完成值不参与调用结果，只由 `return` 决定，因此可以安全删除。
 *
 * 为什么按“语句列表”批量判定？
 * 逐条删除会制造新的 directive prologue：`0; "use strict";` 中删掉 `0;`
 * 会让 `"use strict"` 突然成为指令。批量规则是：如果删除后列表的第一条
 * 语句是字符串表达式语句，则保留它之前的所有候选，保证该字符串仍然不是
 * 列表首语句。
 *
 * 守卫：`no-observable-effect`。表达式必须满足 `isPureExpression`；出现
 * 直接 `eval` / `with` 时整体拒绝。
 */
export function removePureStatements(stats) {
  return {
    name: "rebuild-pure-statements",
    visitor: {
      Program: {
        exit(programPath) {
          const dynamic = dynamicScopeCode(programPath);

          if (dynamic) {
            refuse(stats, dynamic, "meta", "动态作用域使纯语句判定不可靠");

            return;
          }

          const targets = [];

          programPath.traverse({
            BlockStatement(path) {
              if (!isFunctionBodyScope(path)) {
                return;
              }

              collectFromList(path, "body", path.node.body, targets, stats);
            },
            StaticBlock(path) {
              collectFromList(path, "body", path.node.body, targets, stats);
            },
            SwitchCase(path) {
              if (!isInsideFunction(path)) {
                return;
              }

              collectFromList(
                path,
                "consequent",
                path.node.consequent,
                targets,
                stats
              );
            },
          });

          for (const entry of targets) {
            if (!isAlive(entry.path)) {
              continue;
            }

            entry.path.remove();
            stats.pureStatementRemoval++;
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

function isInsideFunction(path) {
  return (
    Boolean(path.getFunctionParent()) ||
    Boolean(path.findParent((p) => p.isStaticBlock()))
  );
}

function isFunctionBodyScope(path) {
  if (path.getFunctionParent()) {
    return true;
  }

  if (path.parentPath && path.parentPath.isFunction()) {
    return true;
  }

  return Boolean(path.findParent((p) => p.isStaticBlock()));
}

/**
 * 从一条语句列表中收集可删除的候选，并应用 directive 前缀保护。
 * @param {import("@babel/traverse").NodePath} listPath
 * @param {"body" | "consequent"} key
 * @param {import("@babel/types").Statement[]} body
 * @param {Array<{ path: import("@babel/traverse").NodePath }>} targets
 * @param {ReturnType<import("../../model/stats.js").createStats>} stats
 */
function collectFromList(listPath, key, body, targets, stats) {
  if (!Array.isArray(body) || body.length === 0) {
    return;
  }

  const candidates = Array.from({ length: body.length }, () => false);

  for (let index = 0; index < body.length; index++) {
    const statement = body[index];
    const path = listPath.get(`${key}.${index}`);

    if (!path || !isAlive(path)) {
      continue;
    }

    if (t.isEmptyStatement(statement)) {
      candidates[index] = true;
      continue;
    }

    if (!t.isExpressionStatement(statement)) {
      continue;
    }

    if (!isPureExpression(statement.expression, path.get("expression"))) {
      continue;
    }

    candidates[index] = true;
  }

  const firstKept = candidates.indexOf(false);

  if (firstKept > 0 && isStringExpression(body[firstKept])) {
    // 删除会让这个字符串成为新的 directive：保留它之前的全部候选。
    for (let index = 0; index < firstKept; index++) {
      candidates[index] = false;
    }

    refuse(
      stats,
      "directive-prologue",
      "control",
      "删除会制造新的 directive prologue"
    );
  }

  for (let index = 0; index < candidates.length; index++) {
    if (!candidates[index]) {
      continue;
    }

    targets.push({ path: listPath.get(`${key}.${index}`) });
  }
}

function isStringExpression(statement) {
  return (
    t.isExpressionStatement(statement) &&
    t.isStringLiteral(statement.expression)
  );
}
