import type { PluginPass } from "@babel/core";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";
import { collectGlobalTaint } from "@cj/core/utils/globals.js";

import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { evaluateConstant } from "./evaluator.js";
import { toLiteralNode } from "./literal-node.js";

const NUMERIC_OPERATORS = new Set([
  "-",
  "*",
  "/",
  "%",
  "**",
  "<<",
  ">>",
  ">>>",
  "&",
  "|",
  "^",
]);

interface FoldOptions {
  readonly assumeCleanPrototypes: boolean;
}

interface FoldState extends PluginPass {
  foldOptions?: FoldOptions;
}

/**
 * 常量折叠 pass。
 *
 * 覆盖：
 * - 算术 / 位运算 / 比较：`0x10 * 2`、`1 << 4`；
 * - 逻辑：`!0` → `true`、`!1` → `false`，以及可判定的短路；
 * - 字符串拼接：`"he" + "llo"`；
 * - 三元 / 逗号 / 模板字符串；
 * - 字面量数组 / 对象的自身属性读取：`"false"[0]` → `"f"`、
 *   `[1, 2].length` → `2`、`({ a: 1 }).a` → `1`。
 *
 * 不折叠任何标识符、函数调用或原型继承属性；求值结果无法安全表示
 * （NaN / Infinity / -0 / 对象）时保持原样。只有程序里不存在任何原型
 * 写入时，才把 `""` / 越界下标这类不可能存在的属性补成 `undefined`。
 */
export function foldConstants() {
  return {
    name: "fold-constants",
    visitor: {
      Program: {
        enter(programPath: NodePath<t.Program>, state: FoldState) {
          const taint = collectGlobalTaint(programPath);

          state.foldOptions = {
            assumeCleanPrototypes:
              !taint.hasDirectEval &&
              !taint.hasDynamicCode &&
              !taint.hasWith &&
              taint.prototypeTainted.size === 0,
          };
        },
      },

      "UnaryExpression|BinaryExpression|LogicalExpression|ConditionalExpression|SequenceExpression|TemplateLiteral|MemberExpression":
        {
          exit(path: NodePath, state: FoldState) {
            fold(path, state);
          },
        },
    },
  };
}

function fold(path: NodePath, state: FoldState) {
  const { node } = path;

  // `void 0` 本身已经是安全表示；继续折叠会导致无限替换
  if (
    (t.isUnaryExpression(node) && node.operator === "void") ||
    coalesceStringRun(path)
  ) {
    return;
  }

  // 赋值 / update / delete 目标上的成员读取不是右值，替换会破坏写入语义。
  if (t.isMemberExpression(node) && isWriteTarget(path)) {
    return;
  }

  // tagged template 的 quasi 必须保持 TemplateLiteral；把它折成字符串会
  // 破坏 AST，也会改变 tag 函数收到的原始模板对象。
  if (
    t.isTemplateLiteral(node) &&
    path.parentPath?.isTaggedTemplateExpression()
  ) {
    return;
  }

  if (path.isLogicalExpression() && foldShortCircuit(path, state)) {
    return;
  }

  const result = evaluateConstant(node, state.foldOptions);

  if (!result.ok) {
    normalizeNumericStringOperands(path);

    return;
  }

  const replacement = toLiteralNode(result.value);

  if (!replacement || isCanonicalLiteralOf(node, result.value)) {
    return;
  }

  replace(path, replacement);
}

/**
 * 合并 `+` 左结合链上连续的字符串字面量。
 *
 *     X + "n" + "s" + "t"   →   X + "nst"
 *
 * 逐节点求值看不到这种形态：`X` 非常量时 `(X + "n")` 整体不可求值，但它
 * 的右操作数是字符串，后续拼接必然仍是字符串连接。左值只做一次
 * `ToPrimitive`，两种写法调用 `valueOf` / `toString` 的次数、抛错位置和
 * 结果都相同。
 */
function coalesceStringRun(path: NodePath) {
  const { node } = path;

  if (
    !t.isBinaryExpression(node, { operator: "+" }) ||
    !t.isStringLiteral(node.right)
  ) {
    return false;
  }

  const pieces = [node.right.value];
  let left = node.left;

  while (
    t.isBinaryExpression(left, { operator: "+" }) &&
    t.isStringLiteral(left.right)
  ) {
    pieces.unshift(left.right.value);
    left = left.left;
  }

  // 只有一段时交给普通常量折叠处理。
  if (pieces.length < 2) {
    return false;
  }

  return replace(
    path,
    t.binaryExpression("+", left, t.stringLiteral(pieces.join("")))
  );
}

/**
 * 把算术 / 位运算中的数字字符串字面量规范化为数值。
 *
 *     x - "0x1d3"   →   x - 467
 *
 * 只处理 `- * / % ** << >> >>> & | ^`（`+` 可能是字符串拼接，关系 / 相等
 * 运算不在本规则内）。字符串字面量的 ToNumber 没有副作用；`NaN` /
 * `Infinity` / `-0` 无法安全字面量化时保持原样。
 */
function normalizeNumericStringOperands(path: NodePath) {
  const { node } = path;

  if (!t.isBinaryExpression(node) || !NUMERIC_OPERATORS.has(node.operator)) {
    return;
  }

  const left = numericStringToNumber(node.left);

  if (left) {
    node.left = left;
  }

  const right = numericStringToNumber(node.right);

  if (right) {
    node.right = right;
  }
}

function numericStringToNumber(node: t.Node) {
  if (!t.isStringLiteral(node)) {
    return null;
  }

  const value = Number(node.value);

  if (!Number.isFinite(value) || Object.is(value, -0)) {
    return null;
  }

  return toLiteralNode(value);
}

/**
 * 短路逻辑可以在不求出右侧值的情况下简化：
 * `false && x` → `false`，`true || x` → `true`，`true && x` → `x`。
 */
function foldShortCircuit(
  path: NodePath<t.LogicalExpression>,
  state: FoldState
) {
  const { node } = path;
  const left = evaluateConstant(node.left, state.foldOptions);

  if (!left.ok) {
    return false;
  }

  let keepLeft: boolean;

  switch (node.operator) {
    case "&&": {
      keepLeft = !left.value;
      break;
    }

    case "||": {
      keepLeft = Boolean(left.value);
      break;
    }

    case "??": {
      keepLeft = left.value !== null && left.value !== undefined;
      break;
    }

    default: {
      return false;
    }
  }

  if (keepLeft) {
    const replacement = toLiteralNode(left.value);

    if (!replacement) {
      return false;
    }

    replace(path, replacement);

    return true;
  }

  replace(path, node.right);

  return true;
}

function replace(path: NodePath, replacement: t.Node) {
  if (!canReplaceWithStringLiteral(path, replacement)) {
    return false;
  }

  path.replaceWith(replacement);

  return true;
}

/**
 * 表达式是否处于写入 / 删除目标位置（含解构模式内部）。
 *
 * 供所有把表达式替换成字面量的 pass 复用：赋值左值、update 参数、
 * `delete` 参数与 for-in/of 左侧都不是普通读取，替换会破坏写入语义。
 */
export function isWriteTarget(path: NodePath) {
  let current = path;
  let parent = path.parentPath;

  while (
    parent &&
    (parent.isParenthesizedExpression?.() ||
      parent.isObjectProperty?.() ||
      parent.isObjectPattern?.() ||
      parent.isArrayPattern?.() ||
      parent.isAssignmentPattern?.() ||
      parent.isRestElement?.())
  ) {
    current = parent;
    parent = parent.parentPath;
  }

  if (!parent) {
    return false;
  }

  if (parent.isAssignmentExpression()) {
    return parent.node.left === current.node;
  }

  if (
    parent.isUpdateExpression() ||
    (parent.isUnaryExpression() && parent.node.operator === "delete")
  ) {
    return true;
  }

  return (
    (parent.isForInStatement() || parent.isForOfStatement()) &&
    parent.node.left === current.node
  );
}

function isCanonicalLiteralOf(node: t.Node, value: PrimitiveConstant) {
  if (t.isStringLiteral(node)) {
    return typeof value === "string" && node.value === value;
  }

  if (t.isNumericLiteral(node)) {
    return typeof value === "number" && Object.is(node.value, value);
  }

  if (t.isBooleanLiteral(node)) {
    return typeof value === "boolean" && node.value === value;
  }

  if (t.isNullLiteral(node)) {
    return value === null;
  }

  if (t.isBigIntLiteral(node)) {
    return typeof value === "bigint" && node.value === value;
  }

  if (
    t.isUnaryExpression(node) &&
    (node.operator === "-" || node.operator === "+") &&
    t.isNumericLiteral(node.argument)
  ) {
    const numeric =
      node.operator === "-" ? -node.argument.value : +node.argument.value;

    return typeof value === "number" && Object.is(numeric, value);
  }

  if (
    t.isUnaryExpression(node) &&
    (node.operator === "-" || node.operator === "+") &&
    t.isBigIntLiteral(node.argument)
  ) {
    // BigIntLiteral.value 是字符串，不能先转 Number（会丢精度）。
    const magnitude = BigInt(node.argument.value);
    const numeric = node.operator === "-" ? -magnitude : magnitude;

    return typeof value === "bigint" && numeric === value;
  }

  return false;
}
