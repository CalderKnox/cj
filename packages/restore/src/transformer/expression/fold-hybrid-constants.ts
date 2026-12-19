import type { PluginObject } from "@babel/core";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { isWritePosition } from "@cj/core/shared/ast-predicates.js";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  GLOBAL_MEMBER_WILDCARD,
  isGlobalObjectAliasRisk,
} from "@cj/core/utils/globals.js";

import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { hasShadowingArgumentsBinding } from "./arguments-alias.js";
import { hasUnsafeGlobalComputedWrite } from "./closed-expression-safety.js";
import { decodeCall } from "./decoder-calls.js";
import { createHybridAnalysis } from "./hybrid-analysis.js";
import { toLiteralNode } from "./literal-node.js";
import type { LiteralValue } from "./literal-node.js";

interface HybridFoldOptions {
  readonly maxReplacements?: number;
}

interface HybridAnalysis {
  resolveConstant: (path: NodePath) => { readonly value: LiteralValue } | null;
}

/**
 * 混合程序分析驱动的常量折叠 / 解码 pass。
 *
 * 它在 `foldLocalConstants` 之后运行，把“局部直线传播已经放弃、但程序分析
 * 仍能证明”的表达式折叠成字面量：
 *
 * - 读取点只有唯一到达定义，且抽象解释 / 符号执行给出一致常量；
 * - 已知全局解码调用（`atob` / `decodeURI` / `String.fromCharCode` 等）
 *   的实参可以由同一套证明解析，因此不必等到下一轮常量传播。
 *
 * 与所有折叠 pass 一样，它只替换**读取位置**：
 *
 * - 赋值 / 更新 / `delete` / 解构目标 / for-in/of 左值不替换；
 * - 对象字面量 shorthand（`{ a }`）不替换，避免产生非法属性；
 * - `export { a }` 等模块说明符不替换；
 * - 读取点所在函数使用未绑定的 `arguments`（sloppy 参数别名）时跳过；
 * - 直接 `eval` / `with`、未收敛、符号预算截断、抽象与符号分歧时跳过。
 *
 * 每个 Program 最多替换 `maxReplacements` 处，避免在超大 bundle 上产生
 * 不可控的分析与输出成本。
 *
 */
export function foldHybridConstants(options: HybridFoldOptions = {}) {
  const maxReplacements = options.maxReplacements ?? 512;

  const plugin: PluginObject = {
    name: "fold-hybrid-constants",
    visitor: {
      Program: {
        exit(programPath) {
          programPath.scope.crawl();

          const taint = collectGlobalTaint(programPath);

          if (
            taint.hasDirectEval ||
            taint.hasWith ||
            usesUnboundArguments(programPath)
          ) {
            return;
          }

          const memberWrites = collectGlobalMemberWrites(programPath);

          if (hasUnsafeGlobalComputedWrite(programPath)) {
            memberWrites.add(GLOBAL_MEMBER_WILDCARD);
          }

          let analysis: HybridAnalysis | null | undefined;

          const getAnalysis = () => {
            if (analysis === undefined) {
              // SAFETY: createHybridAnalysis() exposes the documented resolver surface.
              analysis = createHybridAnalysis(programPath, {
                memberWrites,
              }) as HybridAnalysis;
            }

            return analysis ?? null;
          };

          let replacements = 0;

          programPath.traverse({
            ReferencedIdentifier(path) {
              if (!path.isIdentifier() || replacements >= maxReplacements) {
                return;
              }

              if (isGlobalObjectAliasRisk(path, memberWrites)) {
                return;
              }

              if (
                !isReplaceableIdentifier(path) ||
                !isConstantCandidate(path)
              ) {
                return;
              }

              const resolved = getAnalysis()?.resolveConstant(path);

              if (!resolved) {
                return;
              }

              const literal = toLiteralNode(resolved.value);

              if (!literal || !canReplaceWithStringLiteral(path, literal)) {
                return;
              }

              replacements += 1;
              path.replaceWith(literal);
            },

            CallExpression(path) {
              if (replacements >= maxReplacements) {
                return;
              }

              const literal = decodeCall(
                path,
                taint,
                (argumentPath) => {
                  // 解码调用的实参与标识符分支共用同一份全局别名证据，避免
                  // `window.s = ...` / `Object.assign(globalThis, { s: ... })`
                  // 通过调用实参绕过顶层绑定改写检查。
                  if (isGlobalObjectAliasRisk(argumentPath, memberWrites)) {
                    return null;
                  }

                  return getAnalysis()?.resolveConstant(argumentPath) ?? null;
                },
                memberWrites
              );

              if (!literal || !canReplaceWithStringLiteral(path, literal)) {
                return;
              }

              replacements += 1;
              path.replaceWith(literal);
            },
          });
        },
      },
    },
  };

  return plugin;
}

/** 只替换读取位置；写入位置、shorthand 属性和模块说明符保持原样。 */
function isReplaceableIdentifier(path: NodePath) {
  if (
    !path.isIdentifier() ||
    !path.isReferencedIdentifier() ||
    isWritePosition(path)
  ) {
    return false;
  }

  if (isShorthandValue(path) || isModuleSpecifier(path)) {
    return false;
  }

  return true;
}

function isShorthandValue(path: NodePath<t.Identifier>) {
  const parent = path.parentPath;

  return Boolean(
    parent?.isObjectProperty?.() &&
    parent.node.shorthand &&
    parent.node.value === path.node
  );
}

function isModuleSpecifier(path: NodePath<t.Identifier>) {
  const parent = path.parentPath;

  return Boolean(
    parent?.isExportSpecifier?.() ||
    parent?.isExportDefaultSpecifier?.() ||
    parent?.isImportSpecifier?.() ||
    parent?.isImportDefaultSpecifier?.() ||
    parent?.isImportNamespaceSpecifier?.()
  );
}

/** 便宜的语法预筛：只有“声明带初始化器”或“唯一一次赋值”的绑定才值得分析。 */
function isConstantCandidate(path: NodePath<t.Identifier>) {
  const binding = path.scope.getBinding(path.node.name);

  if (!binding) {
    return false;
  }

  if (binding.path?.isVariableDeclarator() && binding.path.get("init")?.node) {
    return true;
  }

  return (binding.constantViolations ?? []).length === 1;
}

/**
 * sloppy 模式下 `arguments` 与具名参数互为别名，任意元素写入都可能改写
 * 参数绑定。检测到未绑定的 `arguments` 时整体跳过混合折叠。
 */
function usesUnboundArguments(programPath: NodePath<t.Program>) {
  let found = false;

  programPath.traverse({
    ReferencedIdentifier(path) {
      if (!path.isIdentifier() || path.node.name !== "arguments") {
        return;
      }

      if (hasShadowingArgumentsBinding(path)) {
        return;
      }

      found = true;
      path.stop();
    },
  });

  return found;
}
