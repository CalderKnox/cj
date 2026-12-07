import * as t from "@babel/types";

import {
  applyBinaryOperator,
  applyUnaryOperator,
} from "../expression/evaluator.js";
import { toLiteralNode } from "../expression/literal-node.js";

/**
 * 状态向量表达式的求值与重写。
 *
 * - `evalStateExpression`：只求值“常量 + 具体 `states[i]` 读取”，用于
 *   case 标签、`if` 条件、索引与状态更新右值；
 * - `rewriteExpression` / `rewriteStatement`：把具体状态读取替换成数字
 *   字面量后发射；任何无法替换的状态引用、写入或嵌套函数 / 类都失败；
 * - `containsStatesWrite`：识别对状态向量的写入（赋值 / update / delete /
 *   for-in-of / 解构）；
 * - `usesArguments`：sloppy 参数映射会让 `arguments` 别名改写 states。
 *
 * 所有函数都是只读的：要么返回值，要么构造新节点，绝不修改输入 AST。
 */

/**
 * 只求值“常量 + 具体 state 读取”的表达式；任何标识符 / 调用都失败。
 */
export function evalStateExpression(node, vector, statesName) {
  try {
    return { ok: true, value: evalNode(node, vector, statesName) };
  } catch {
    return { ok: false, value: undefined };
  }
}

function evalNode(node, vector, statesName) {
  if (!node) {
    throw new Error("not evaluable");
  }

  if (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node)
  ) {
    return node.value;
  }

  if (t.isNullLiteral(node)) {
    return null;
  }

  if (t.isBigIntLiteral(node)) {
    throw new Error("bigint state");
  }

  if (t.isParenthesizedExpression(node)) {
    return evalNode(node.expression, vector, statesName);
  }

  if (t.isUnaryExpression(node)) {
    return applyUnaryOperator(
      node.operator,
      evalNode(node.argument, vector, statesName)
    );
  }

  if (t.isBinaryExpression(node)) {
    return applyBinaryOperator(
      node.operator,
      evalNode(node.left, vector, statesName),
      evalNode(node.right, vector, statesName)
    );
  }

  if (t.isLogicalExpression(node)) {
    const left = evalNode(node.left, vector, statesName);

    if (node.operator === "&&") {
      return left ? evalNode(node.right, vector, statesName) : left;
    }

    if (node.operator === "||") {
      return left ? left : evalNode(node.right, vector, statesName);
    }

    return left !== null && left !== undefined
      ? left
      : evalNode(node.right, vector, statesName);
  }

  if (t.isConditionalExpression(node)) {
    return evalNode(node.test, vector, statesName)
      ? evalNode(node.consequent, vector, statesName)
      : evalNode(node.alternate, vector, statesName);
  }

  if (t.isSequenceExpression(node)) {
    let value;

    for (const expression of node.expressions) {
      value = evalNode(expression, vector, statesName);
    }

    return value;
  }

  if (t.isTemplateLiteral(node)) {
    let result = "";

    for (let i = 0; i < node.quasis.length; i++) {
      result += node.quasis[i].value.cooked ?? "";

      if (i < node.expressions.length) {
        result += String(evalNode(node.expressions[i], vector, statesName));
      }
    }

    return result;
  }

  if (t.isMemberExpression(node)) {
    return readStateMember(node, vector, statesName);
  }

  throw new Error("not evaluable");
}

function readStateMember(node, vector, statesName) {
  if (!t.isIdentifier(node.object, { name: statesName })) {
    throw new Error("not a state read");
  }

  if (!node.computed) {
    if (t.isIdentifier(node.property, { name: "length" })) {
      return vector.length;
    }

    throw new Error("not a state read");
  }

  const index = evalNode(node.property, vector, statesName);

  if (
    typeof index !== "number" ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= vector.length
  ) {
    throw new Error("bad state index");
  }

  return vector[index];
}

/**
 * 把表达式 / 语句里的具体 `states[i]` 读取替换成数字字面量。
 * 任何无法替换的状态引用、嵌套函数 / 类、写入都返回 null。
 */
export function rewriteStatement(node, vector, statesName) {
  if (containsStatesWrite(node, statesName)) {
    return null;
  }

  return rewriteExpression(node, vector, statesName);
}

/** 把表达式里的具体 states[i] 读取替换为字面量；无法替换时返回 null。 */
export function rewriteExpression(node, vector, statesName) {
  let failed = false;

  const rewrite = (current) => {
    if (failed || !current || typeof current !== "object") {
      return current;
    }

    if (Array.isArray(current)) {
      return current.map(rewrite);
    }

    if (typeof current.type !== "string") {
      return current;
    }

    if (
      t.isFunction(current) ||
      t.isClass(current) ||
      t.isArrowFunctionExpression(current)
    ) {
      failed = true;

      return current;
    }

    if (t.isIdentifier(current, { name: statesName })) {
      failed = true;

      return current;
    }

    if (t.isMemberExpression(current)) {
      const value = tryReadStateMember(current, vector, statesName);

      if (value !== NO_VALUE) {
        const literal = toLiteralNode(value);

        if (!literal) {
          failed = true;

          return current;
        }

        return literal;
      }
    }

    const copy = { ...current };

    for (const key of Object.keys(current)) {
      if (
        key === "loc" ||
        key === "start" ||
        key === "end" ||
        key === "extra"
      ) {
        continue;
      }

      copy[key] = rewrite(current[key]);
    }

    return copy;
  };

  const result = rewrite(node);

  return failed ? null : result;
}

const NO_VALUE = Symbol("no-value");

function tryReadStateMember(node, vector, statesName) {
  if (!t.isIdentifier(node.object, { name: statesName })) {
    return NO_VALUE;
  }

  if (!node.computed) {
    return t.isIdentifier(node.property, { name: "length" })
      ? vector.length
      : NO_VALUE;
  }

  try {
    const index = evalNode(node.property, vector, statesName);

    if (
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= vector.length
    ) {
      return NO_VALUE;
    }

    return vector[index];
  } catch {
    return NO_VALUE;
  }
}

/** 语句 / 表达式是否写入了状态向量（含解构 / delete / for-in-of）。 */
export function containsStatesWrite(node, statesName) {
  return walk(node, (current) => {
    if (t.isAssignmentExpression(current)) {
      return isStatesTarget(current.left, statesName);
    }

    if (t.isUpdateExpression(current)) {
      return isStatesTarget(current.argument, statesName);
    }

    if (
      t.isUnaryExpression(current, { operator: "delete" }) &&
      isStatesTarget(current.argument, statesName)
    ) {
      return true;
    }

    if (
      (t.isForInStatement(current) || t.isForOfStatement(current)) &&
      isStatesTarget(current.left, statesName)
    ) {
      return true;
    }

    return false;
  });
}

function isStatesTarget(node, statesName) {
  if (!node || typeof node !== "object") {
    return false;
  }

  if (t.isIdentifier(node, { name: statesName })) {
    return true;
  }

  if (t.isMemberExpression(node)) {
    return t.isIdentifier(node.object, { name: statesName });
  }

  if (t.isObjectPattern(node) || t.isArrayPattern(node)) {
    return walk(node, (current) => isStatesTarget(current, statesName));
  }

  return false;
}

/** 语句 / 表达式是否引用了 `arguments`（sloppy 参数映射会影响 states 别名）。 */
export function usesArguments(node) {
  return walk(node, (current) =>
    t.isIdentifier(current, { name: "arguments" })
  );
}

/**
 * 通用只读遍历：访问者返回真即停止并返回真。
 */
function walk(node, visitor) {
  let found = false;

  const visit = (current) => {
    if (found || !current || typeof current !== "object") {
      return;
    }

    if (Array.isArray(current)) {
      for (const item of current) {
        visit(item);
      }

      return;
    }

    if (visitor(current)) {
      found = true;

      return;
    }

    for (const [key, value] of Object.entries(current)) {
      if (
        key === "loc" ||
        key === "start" ||
        key === "end" ||
        key === "extra"
      ) {
        continue;
      }

      visit(value);
    }
  };

  visit(node);

  return found;
}
