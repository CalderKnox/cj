import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

/**
 * 恒等 call-through 形状：`return p0(p1, ..., pn-1);`
 *
 * 只接受“被调是第 0 个形参、其余形参按原顺序作为实参”的唯一形态：
 * - 原调用按 p0, p1, ... 的顺序求值实参；内联后的调用按同样的顺序求值
 *   （被调 p0 先于实参 p1...），副作用次数与顺序不变；
 * - 每个形参恰好使用一次，不会丢弃或复制实参求值；
 * - 被调是成员表达式 / 嵌套调用 / `this` 的形态不在该证明范围内。
 *
 * 该形状既用于函数内联，也用于证明常量池方法本身不会改写池
 * （`resolve-function.js#isPurePoolMethodValue`）：方法体只是把回调原样
 * 调用一次，池的写入仍来自调用点实参，会被 `isReadOnlyPool` 的引用扫描
 * 捕获。
 */
export function isIdentityCallThrough(
  returnExpressionPath: NodePath<t.Expression>,
  params: readonly t.Node[]
) {
  const { node } = returnExpressionPath;

  const calleeParam = params[0];

  if (
    !t.isCallExpression(node) ||
    !calleeParam ||
    !t.isIdentifier(calleeParam) ||
    !hasUniqueIdentifierParams(params)
  ) {
    return false;
  }

  if (!t.isIdentifier(node.callee, { name: calleeParam.name })) {
    return false;
  }

  if (node.arguments.length !== params.length - 1) {
    return false;
  }

  for (let index = 0; index < node.arguments.length; index++) {
    const argument = node.arguments[index];
    const param = params[index + 1];

    if (
      !param ||
      !t.isIdentifier(param) ||
      !t.isIdentifier(argument) ||
      argument.name !== param.name
    ) {
      return false;
    }
  }

  return true;
}

/**
 * 纯偏移 call-through 形状：`return <freeFn>(<arithmetic over params>...);`
 *
 * 典型混淆器包装器：
 *
 *     function w(a, b, c) { return dec(b - 96, a); }
 *     w("x", 336, 0)        →  dec(240, "x")
 *
 * 与恒等 call-through 的区别：被调是**自由函数绑定**（不是形参），实参是
 * 只由形参与字面量组成的纯算术表达式。
 *
 * 安全前提（调用方保证）：
 * - 调用点所有实参都是字面量（无副作用、不会抛错），因此形参可用于任意
 *   位置、未使用形参的实参可以安全丢弃；
 * - 自由函数引用在调用点解析到同一 Binding（`validateFreeReferences`
 *   的重绑定检查）；绑定是否 constant 无关紧要——引用被原样重新发射，
 *   求值时刻不变；
 * - 实参表达式不含成员访问 / 调用 / this / spread / 赋值 / 嵌套函数。
 */
export function isPureCallThrough(
  returnExpressionPath: NodePath<t.Expression>,
  params: readonly t.Node[]
) {
  const { node } = returnExpressionPath;

  if (
    !t.isCallExpression(node) ||
    params.length === 0 ||
    !hasUniqueIdentifierParams(params)
  ) {
    return false;
  }

  if (!t.isIdentifier(node.callee)) {
    return false;
  }

  const identifiers = params.filter((param) => t.isIdentifier(param));

  if (identifiers.length !== params.length) {
    return false;
  }

  const names = new Set(identifiers.map((param) => param.name));

  if (names.has(node.callee.name)) {
    return false; // 形参当被调：由恒等 call-through 处理
  }

  // `eval(...)` 的“直接 eval”由**语法位置**决定：把包装器里的自由 callee
  // 重新发射到调用点，可能把间接调用变成直接 eval，作用域随之改变。
  if (node.callee.name === "eval") {
    return false;
  }

  if (node.arguments.some((argument) => t.isSpreadElement(argument))) {
    return false;
  }

  for (const argument of node.arguments) {
    if (!isPureParameterArithmetic(argument, names)) {
      return false;
    }
  }

  const used = new Map<string, number>();
  let valid = true;

  t.traverseFast(node, (child) => {
    if (!valid || !t.isIdentifier(child) || !names.has(child.name)) {
      return;
    }

    const count = (used.get(child.name) ?? 0) + 1;

    if (count > 1) {
      valid = false;

      return;
    }

    used.set(child.name, count);
  });

  return valid;
}

/** 形参必须全是 Identifier 且名字互不重复（重复形参会让替换按名字覆盖）。 */
function hasUniqueIdentifierParams(params: readonly t.Node[]) {
  const names = new Set<string>();

  for (const param of params) {
    if (!t.isIdentifier(param) || names.has(param.name)) {
      return false;
    }

    names.add(param.name);
  }

  return true;
}

/** 只由形参、原始字面量与算术 / 一元运算组成的表达式。 */
function isPureParameterArithmetic(node: t.Node, names: ReadonlySet<string>) {
  let ok = true;

  t.traverseFast(node, (child) => {
    if (!ok) {
      return;
    }

    if (t.isIdentifier(child)) {
      if (!names.has(child.name)) {
        ok = false;
      }

      return;
    }

    if (t.isUnaryExpression(child) && child.operator === "delete") {
      ok = false;

      return;
    }

    if (
      t.isStringLiteral(child) ||
      t.isNumericLiteral(child) ||
      t.isBooleanLiteral(child) ||
      t.isNullLiteral(child) ||
      t.isBigIntLiteral(child) ||
      t.isParenthesizedExpression(child) ||
      t.isUnaryExpression(child) ||
      t.isBinaryExpression(child)
    ) {
      return;
    }

    ok = false;
  });

  return ok;
}
