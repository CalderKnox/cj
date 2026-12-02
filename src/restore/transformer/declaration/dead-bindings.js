import * as t from "@babel/types";

import { collectGlobalTaint } from "../../../utils/globals.js";
import { isAlive } from "../../../utils/path.js";
import { isPureExpression } from "../../analysis/effect-model.js";
import { refuse } from "../../model/stats.js";
import { removalPromotesDirective } from "../statement/directive.js";
import { removeStatementOrEmpty } from "../statement/statement.js";

/**
 * 删除函数作用域内“零引用、零写入、初始化器无副作用”的局部绑定。
 *
 * 安全论证（guard: `unreferenced-binding-pure-init`）：
 * - 零引用 ⇒ 没有任何读取点会观察绑定的值；
 * - 零写入 / 零重复声明（Babel 把重复声明记入 `constantViolations`）⇒
 *   不改变 last-wins / Annex B 语义；
 * - 初始化器无副作用（或没有初始化器）⇒ 删除不改变求值效果；
 * - 只处理函数作用域 ⇒ 顶层 `var` / function 会创建全局属性，模块顶层
 *   绑定可能被模块链接观察，二者都跳过。
 *
 * 直接 `eval` / `with` 存在时整体拒绝，因为运行时可以按名字访问绑定。
 */
export function removeDeadBindings(stats) {
  return {
    name: "rebuild-dead-bindings",
    visitor: {
      Program: {
        exit(programPath) {
          const dynamic = dynamicScopeCode(programPath);

          if (dynamic) {
            refuse(stats, dynamic, "meta", "动态作用域使绑定可达性不可判定");

            return;
          }

          programPath.scope.crawl();

          const scopes = new Set([programPath.scope]);
          programPath.traverse({
            Scopable(path) {
              scopes.add(path.scope);
            },
          });

          const functions = [];
          const variables = new Map();

          for (const scope of scopes) {
            if (scope.path.isProgram()) {
              refuse(
                stats,
                "program-scope",
                "bind",
                "顶层绑定可能创建全局属性 / 模块导出"
              );
              continue;
            }

            for (const binding of Object.values(scope.bindings)) {
              collectCandidate(binding, stats, functions, variables);
            }
          }

          const removed = new Set();

          functions.sort(
            (left, right) =>
              left.getAncestry().length - right.getAncestry().length
          );

          for (const path of functions) {
            if (!isAlive(path)) {
              continue;
            }

            if (path.findParent((parent) => removed.has(parent))) {
              continue;
            }

            // 删除函数声明后，紧随其后的字符串语句可能被提升为 directive。
            if (removalPromotesDirective(path)) {
              refuse(
                stats,
                "directive-promotion",
                "control",
                "删除函数声明会把后续字符串提升为 directive"
              );
              continue;
            }

            path.remove();
            removed.add(path);
            stats.deadBindingRemoval++;
          }

          for (const [declarationPath, declarators] of variables) {
            if (!isAlive(declarationPath)) {
              continue;
            }

            if (declarationPath.findParent((parent) => removed.has(parent))) {
              continue;
            }

            const allDead =
              declarators.length === declarationPath.node.declarations.length;

            if (allDead) {
              // 删除整条声明后，紧随其后的字符串语句可能被提升为 directive。
              if (removalPromotesDirective(declarationPath)) {
                refuse(
                  stats,
                  "directive-promotion",
                  "control",
                  "删除声明会把后续字符串提升为 directive"
                );
                continue;
              }

              removeStatementOrEmpty(declarationPath);
              removed.add(declarationPath);
              stats.deadBindingRemoval += declarators.length;
              continue;
            }

            for (const declaratorPath of declarators) {
              if (!isAlive(declaratorPath)) {
                continue;
              }

              declaratorPath.remove();
              removed.add(declaratorPath);
              stats.deadBindingRemoval++;
            }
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

function collectCandidate(binding, stats, functions, variables) {
  if (
    binding.referencePaths.length > 0 ||
    binding.constantViolations.length > 0
  ) {
    return;
  }

  if (!["var", "let", "const", "hoisted"].includes(binding.kind)) {
    return;
  }

  const { path } = binding;

  if (!isAlive(path)) {
    return;
  }

  const declarationPath = path.parentPath;

  if (!declarationPath) {
    return;
  }

  if (isExported(declarationPath)) {
    refuse(stats, "exported-binding", "module", "导出绑定属于模块链接");

    return;
  }

  if (path.isFunctionDeclaration()) {
    if (!isDirectFunctionBody(declarationPath)) {
      refuse(
        stats,
        "annex-b-function",
        "bind",
        "块级 / 单语句位置的函数声明具有 Annex B 语义"
      );

      return;
    }

    functions.push(path);

    return;
  }

  if (path.isClassDeclaration()) {
    refuse(
      stats,
      "class-declaration",
      "bind",
      "类声明求值可能带静态块 / 计算键"
    );

    return;
  }

  if (!path.isVariableDeclarator()) {
    return;
  }

  // 解构声明会在初始化时触发 getter / 迭代器协议，不能按“纯对象字面量”
  // 处理；这里的保守拒绝是 fail-closed 的一部分。
  if (!t.isIdentifier(path.node.id)) {
    refuse(
      stats,
      "destructuring-declaration",
      "read",
      "解构初始化可能触发 getter / 迭代器"
    );

    return;
  }

  if (isForHead(declarationPath)) {
    refuse(stats, "for-head-binding", "bind", "for 头部的声明不能独立删除");

    return;
  }

  const { init } = path.node;

  if (init && !isPureExpression(init, path.get("init"))) {
    refuse(
      stats,
      "effectful-initializer",
      "call",
      "初始化器可能有副作用，不能删除"
    );

    return;
  }

  const group = variables.get(declarationPath) ?? [];
  group.push(path);
  variables.set(declarationPath, group);
}

function isExported(path) {
  return Boolean(
    path.findParent(
      (parent) =>
        parent.isExportNamedDeclaration() || parent.isExportDefaultDeclaration()
    )
  );
}

function isForHead(declarationPath) {
  const parent = declarationPath.parentPath;

  return Boolean(
    parent &&
    (parent.isForStatement() ||
      parent.isForInStatement() ||
      parent.isForOfStatement())
  );
}

function isDirectFunctionBody(declarationPath) {
  return Boolean(
    declarationPath.isBlockStatement() &&
    declarationPath.parentPath &&
    declarationPath.parentPath.isFunction()
  );
}
