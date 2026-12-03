import * as t from "@babel/types";

import { collectGlobalTaint } from "../../../utils/globals.js";
import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { evaluateConstant } from "./evaluator.js";
import { toLiteralNode } from "./literal-node.js";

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
        enter(programPath, state) {
          const taint = collectGlobalTaint(programPath);

          state.foldOptions = {
            assumeCleanPrototypes:
              !taint.hasDirectEval &&
              !taint.hasWith &&
              taint.prototypeTainted.size === 0,
          };
        },
      },

      "UnaryExpression|BinaryExpression|LogicalExpression|ConditionalExpression|SequenceExpression|TemplateLiteral|MemberExpression":
        {
          exit(path, state) {
            fold(path, state);
          },
        },
    },
  };
}

function fold(path, state) {
  const { node } = path;

  // `void 0` 本身已经是安全表示；继续折叠会导致无限替换
  if (t.isUnaryExpression(node) && node.operator === "void") {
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

  if (t.isLogicalExpression(node) && foldShortCircuit(path, state)) {
    return;
  }

  const result = evaluateConstant(node, state.foldOptions);

  if (!result.ok) {
    return;
  }

  const replacement = toLiteralNode(result.value);

  if (!replacement) {
    return;
  }

  if (isCanonicalLiteralOf(node, result.value)) {
    return;
  }

  replace(path, replacement);
}

/**
 * 短路逻辑可以在不求出右侧值的情况下简化：
 * `false && x` → `false`，`true || x` → `true`，`true && x` → `x`。
 */
function foldShortCircuit(path, state) {
  const { node } = path;
  const left = evaluateConstant(node.left, state.foldOptions);

  if (!left.ok) {
    return false;
  }

  let keepLeft;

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

function replace(path, replacement) {
  if (!canReplaceWithStringLiteral(path, replacement)) {
    return false;
  }

  path.replaceWith(replacement);

  return true;
}

/** 成员表达式是否处于写入 / 删除目标位置（含解构模式内部）。 */
function isWriteTarget(path) {
  let current = path;
  let parent = path.parentPath;

  while (
    parent &&
    (parent.isObjectProperty?.() ||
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

  if (parent.isUpdateExpression()) {
    return true;
  }

  if (parent.isUnaryExpression() && parent.node.operator === "delete") {
    return true;
  }

  return (
    (parent.isForInStatement() || parent.isForOfStatement()) &&
    parent.node.left === current.node
  );
}

function isCanonicalLiteralOf(node, value) {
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
