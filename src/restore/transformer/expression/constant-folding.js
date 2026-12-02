import * as t from "@babel/types";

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
 * - 三元 / 逗号 / 模板字符串。
 *
 * 不折叠任何标识符或函数调用；求值结果无法安全表示（NaN / Infinity /
 * -0）时保持原样。
 */
export function foldConstants() {
  return {
    name: "fold-constants",
    visitor: {
      "UnaryExpression|BinaryExpression|LogicalExpression|ConditionalExpression|SequenceExpression|TemplateLiteral":
        {
          exit(path) {
            fold(path);
          },
        },
    },
  };
}

function fold(path) {
  const { node } = path;

  // `void 0` 本身已经是安全表示；继续折叠会导致无限替换
  if (t.isUnaryExpression(node) && node.operator === "void") {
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

  if (t.isLogicalExpression(node) && foldShortCircuit(path)) {
    return;
  }

  const result = evaluateConstant(node);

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
function foldShortCircuit(path) {
  const { node } = path;
  const left = evaluateConstant(node.left);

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
