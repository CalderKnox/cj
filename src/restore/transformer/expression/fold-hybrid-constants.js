import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { collectGlobalTaint } from "../../../utils/globals.js";
import { decodeCall } from "./decoder-calls.js";
import { createHybridAnalysis } from "./hybrid-analysis.js";
import { toLiteralNode } from "./literal-node.js";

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
 * @param {{ maxReplacements?: number }} [options]
 */
export function foldHybridConstants(options = {}) {
  const maxReplacements = options.maxReplacements ?? 512;

  return {
    name: "fold-hybrid-constants",
    visitor: {
      Program: {
        exit(programPath) {
          const taint = collectGlobalTaint(programPath);
          if (taint.hasDirectEval || taint.hasWith) return;
          if (usesUnboundArguments(programPath)) return;

          const memberWrites = collectMemberWriteNames(programPath);

          let analysis;
          const getAnalysis = () => {
            if (analysis === undefined) analysis = createHybridAnalysis(programPath);
            return analysis;
          };

          let replacements = 0;

          programPath.traverse({
            ReferencedIdentifier(path) {
              if (replacements >= maxReplacements) return;
              if (isGlobalAliasRisk(path, programPath, memberWrites)) return;
              if (!isReplaceableIdentifier(path)) return;
              if (!isConstantCandidate(path)) return;

              const resolved = getAnalysis()?.resolveConstant(path);
              if (!resolved) return;

              const literal = toLiteralNode(resolved.value);
              if (!literal) return;
              if (!canReplaceWithStringLiteral(path, literal)) return;

              replacements += 1;
              path.replaceWith(literal);
            },

            CallExpression(path) {
              if (replacements >= maxReplacements) return;

              const literal = decodeCall(path, taint, (argumentPath) => {
                return getAnalysis()?.resolveConstant(argumentPath) ?? null;
              });
              if (!literal) return;
              if (!canReplaceWithStringLiteral(path, literal)) return;

              replacements += 1;
              path.replaceWith(literal);
            },
          });
        },
      },
    },
  };
}

/** 只替换读取位置；写入位置、shorthand 属性和模块说明符保持原样。 */
function isReplaceableIdentifier(path) {
  if (!path.isIdentifier()) return false;
  if (!path.isReferencedIdentifier()) return false;
  if (isWritePosition(path)) return false;
  if (isShorthandValue(path)) return false;
  if (isModuleSpecifier(path)) return false;
  return true;
}

function isWritePosition(path) {
  const parent = path.parentPath;
  if (!parent?.node) return false;
  if (parent.isAssignmentExpression() && parent.node.left === path.node) return true;
  if (parent.isUpdateExpression() && parent.node.argument === path.node) return true;
  if (parent.isUnaryExpression({ operator: "delete" }) && parent.node.argument === path.node) {
    return true;
  }
  if ((parent.isForInStatement() || parent.isForOfStatement()) && parent.node.left === path.node) {
    return true;
  }
  return false;
}

function isShorthandValue(path) {
  const parent = path.parentPath;
  return Boolean(
    parent?.isObjectProperty?.() && parent.node.shorthand && parent.node.value === path.node,
  );
}

function isModuleSpecifier(path) {
  const parent = path.parentPath;
  return Boolean(
    parent?.isExportSpecifier?.() ||
    parent?.isExportDefaultSpecifier?.() ||
    parent?.isImportSpecifier?.() ||
    parent?.isImportDefaultSpecifier?.() ||
    parent?.isImportNamespaceSpecifier?.(),
  );
}

/** 便宜的语法预筛：只有“声明带初始化器”或“唯一一次赋值”的绑定才值得分析。 */
function isConstantCandidate(path) {
  const binding = path.scope.getBinding(path.node.name);
  if (!binding) return false;
  if (binding.path?.isVariableDeclarator() && binding.path.get("init")?.node) return true;
  return (binding.constantViolations ?? []).length === 1;
}

/**
 * 顶层 `var` / 函数声明在 script 中同时是全局对象属性；`window.a = ...`、
 * `Object.defineProperty(globalThis, "a", ...)` 等成员写会绕过局部数据流。
 * 只在“script + Program 作用域 var/hoisted 绑定 + 同名成员写存在”时放弃。
 */
function isGlobalAliasRisk(path, programPath, memberWrites) {
  if (programPath.node.sourceType === "module") return false;
  if (!memberWrites.has(path.node.name)) return false;

  const binding = path.scope.getBinding(path.node.name);
  if (!binding) return false;
  if (!binding.scope?.path?.isProgram?.()) return false;
  return binding.kind === "var" || binding.kind === "hoisted";
}

/** 收集所有可能改写全局属性的成员写 / defineProperty 键名。 */
function collectMemberWriteNames(programPath) {
  const names = new Set();

  const markMember = (path) => {
    const node = path?.node;
    if (node?.type !== "MemberExpression") return;
    if (!node.computed && node.property?.type === "Identifier") names.add(node.property.name);
    else if (node.computed && node.property?.type === "StringLiteral") {
      names.add(node.property.value);
    }
  };

  programPath.traverse({
    AssignmentExpression(path) {
      markMember(path.get("left"));
    },
    UpdateExpression(path) {
      markMember(path.get("argument"));
    },
    UnaryExpression(path) {
      if (path.node.operator === "delete") markMember(path.get("argument"));
    },
    ForInStatement(path) {
      markMember(path.get("left"));
    },
    ForOfStatement(path) {
      markMember(path.get("left"));
    },
    CallExpression(path) {
      const callee = path.node.callee;
      if (callee?.type !== "MemberExpression" || callee.computed) return;
      if (callee.property?.type !== "Identifier" || callee.property.name !== "defineProperty") {
        return;
      }
      const key = path.node.arguments?.[1];
      if (key?.type === "StringLiteral") names.add(key.value);
    },
  });

  return names;
}

/**
 * sloppy 模式下 `arguments` 与具名参数互为别名，任意元素写入都可能改写
 * 参数绑定。检测到未绑定的 `arguments` 时整体跳过混合折叠。
 */
function usesUnboundArguments(programPath) {
  let found = false;

  programPath.traverse({
    ReferencedIdentifier(path) {
      if (path.node.name !== "arguments") return;
      if (path.scope.getBinding("arguments")) return;
      found = true;
      path.stop();
    },
  });

  return found;
}
