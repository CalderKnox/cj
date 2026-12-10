import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { dynamicScopeReason } from "@cj/core/utils/globals.js";

/**
 * 删除未使用的 catch 绑定：`catch (e) {...}` → `catch {...}`（ES2019）。
 *
 * 只有当绑定满足以下全部条件时才删除：
 * - 绑定是简单标识符（解构参数保持原样）；
 * - 零引用、零写入 / 重复声明（嵌套闭包捕获也会体现为引用）；
 * - 程序不存在直接 `eval` / `with`（动态作用域可能按名访问 catch 绑定）。
 *
 * catch 绑定本身的创建 / 初始化没有可观察副作用；删除后 `catch` 的参数值
 * 不再存在，但因为零引用，程序行为不变。该 pass 同时消除
 * `no-unused-vars` 诊断，改善最严格 lint 结果。
 */
export function dropUnusedCatchBinding() {
  return {
    name: "drop-unused-catch-binding",
    visitor: {
      Program: {
        exit(programPath: NodePath<t.Program>) {
          if (dynamicScopeReason(programPath)) {
            return;
          }

          const targets: NodePath<t.CatchClause>[] = [];

          programPath.traverse({
            CatchClause(path: NodePath<t.CatchClause>) {
              const paramPath = path.get("param");

              if (!paramPath?.isIdentifier()) {
                return;
              }

              const binding = paramPath.scope.getBinding(paramPath.node.name);

              if (
                !binding ||
                binding.referencePaths.length > 0 ||
                binding.constantViolations.length > 0
              ) {
                return;
              }

              if (redeclaresCatchBinding(path, paramPath.node.name)) {
                return;
              }

              targets.push(path);
            },
          });

          for (const path of targets) {
            if (path.node) {
              path.node.param = null;
            }
          }
        },
      },
    },
  };
}

/**
 * catch 体内的 `var` / function 声明可能绑定到外层同名绑定：`var e = 5`
 * 的初始化会写到 catch 参数 `e`（sloppy 模式下 emulating），删除参数后
 * 就会改写外层变量。嵌套函数内部的声明是独立绑定，不在此列。
 */
function redeclaresCatchBinding(
  catchPath: NodePath<t.CatchClause>,
  name: string
) {
  let found = false;

  catchPath.get("body").traverse({
    Function(path) {
      if (path.isFunctionDeclaration() && path.node.id?.name === name) {
        found = true;
      }

      path.skip();
    },
    VariableDeclaration(path) {
      for (const declarator of path.get("declarations")) {
        if (Object.hasOwn(t.getBindingIdentifiers(declarator.node.id), name)) {
          found = true;
          return;
        }
      }
    },
  });

  return found;
}
