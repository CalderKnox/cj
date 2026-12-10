import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";
import type { GlobalTaint } from "@cj/core/utils/globals.js";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  GLOBAL_MEMBER_WILDCARD,
  isGlobalObjectAliasRisk,
  isUnshadowedGlobal,
} from "@cj/core/utils/globals.js";

import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { evaluateConstant } from "./evaluator.js";
import { toLiteralNode } from "./literal-node.js";

/**
 * 捕获宿主内置，避免工具进程内其它模块改写后影响折叠结果。输入从未执行，
 * 这些内置只负责计算规范语义。
 */
const MATH_FUNCTIONS = Object.freeze({
  abs: Math.abs,
  cbrt: Math.cbrt,
  ceil: Math.ceil,
  clz32: Math.clz32,
  exp: Math.exp,
  floor: Math.floor,
  fround: Math.fround,
  hypot: Math.hypot,
  imul: Math.imul,
  log: Math.log,
  log10: Math.log10,
  log2: Math.log2,
  max: Math.max,
  min: Math.min,
  pow: Math.pow,
  round: Math.round,
  sign: Math.sign,
  sqrt: Math.sqrt,
  trunc: Math.trunc,
});
const GLOBAL_FUNCTIONS = Object.freeze({
  parseInt: Number.parseInt,
  parseFloat: Number.parseFloat,
  Number,
  isNaN: globalThis.isNaN,
  isFinite: globalThis.isFinite,
});

type MathMethodName = keyof typeof MATH_FUNCTIONS;
type GlobalFunctionName = keyof typeof GLOBAL_FUNCTIONS;

type BuiltinFunction = (...args: never[]) => PrimitiveConstant;

interface NumericBuiltinGuard {
  readonly taint: GlobalTaint;
  readonly memberWrites: Set<string>;
  readonly disabled: boolean;
}

type BuiltinTarget =
  | { readonly kind: "math"; readonly name: MathMethodName }
  | { readonly kind: "global"; readonly name: GlobalFunctionName };

/** `Math.random` 等非确定性 / 不适用的方法不在白名单。 */
const MATH_METHOD_NAMES: ReadonlySet<string> = new Set(
  Object.keys(MATH_FUNCTIONS)
);
const GLOBAL_FUNCTION_NAMES: ReadonlySet<string> = new Set(
  Object.keys(GLOBAL_FUNCTIONS)
);

/** 只读数值常量：允许与折叠调用共存，但写入 / delete 仍整体禁用。 */
const MATH_READ_ONLY_CONSTANTS = new Set([
  "PI",
  "E",
  "LN2",
  "LN10",
  "LOG2E",
  "LOG10E",
  "SQRT1_2",
  "SQRT2",
]);

/**
 * 纯数值内建调用折叠：`Math.max(1,2)` → `2`、`parseInt("10",10)` → `10`、
 * `Number("5")` → `5`、`isNaN(1)` → `false`。
 *
 * 只接受：未遮蔽 / 未被改写的全局；常量原始实参；结果为可表示的有限数值
 * 或布尔。`Math` 的实参必须是 number；`Math.random` 不在白名单；NaN /
 * Infinity / -0 由 `toLiteralNode` 拒绝。
 */
export function resolveNumericBuiltins() {
  let guard: NumericBuiltinGuard | null = null;

  return {
    name: "resolve-numeric-builtins",
    visitor: {
      Program: {
        enter(programPath: NodePath<t.Program>) {
          const taint = collectGlobalTaint(programPath);

          guard = {
            taint,
            memberWrites: collectGlobalMemberWrites(programPath),
            disabled:
              taint.hasDirectEval ||
              taint.hasDynamicCode ||
              taint.hasWith ||
              !hasOnlyDirectMathReferences(programPath),
          };
        },
      },
      CallExpression: {
        exit(callPath: NodePath<t.CallExpression>) {
          if (!guard || guard.disabled) {
            return;
          }

          const target = resolveTarget(callPath, guard);

          if (!target) {
            return;
          }

          const values: PrimitiveConstant[] = [];

          for (const argument of callPath.node.arguments) {
            if (t.isSpreadElement(argument)) {
              return;
            }

            const result = evaluateConstant(argument);

            if (!result.ok) {
              return;
            }

            values.push(result.value);
          }

          const outcome = evaluate(target, values);

          if (!outcome) {
            return;
          }

          const replacement = toReplacement(outcome.value);

          if (!replacement) {
            return;
          }

          if (!canReplaceWithStringLiteral(callPath, replacement)) {
            return;
          }

          callPath.replaceWith(replacement);
        },
      },
    },
  };
}

function resolveTarget(
  callPath: NodePath<t.CallExpression>,
  guard: NumericBuiltinGuard
) {
  const calleePath = callPath.get("callee");

  if (calleePath.isMemberExpression()) {
    const method = staticMemberName(calleePath.node);

    if (!isMathMethodName(method)) {
      return null;
    }

    const objectPath = calleePath.get("object");

    if (!objectPath.isIdentifier({ name: "Math" })) {
      return null;
    }

    if (!isUnshadowedGlobal(objectPath, "Math", guard.taint)) {
      return null;
    }

    if (isGlobalObjectAliasRisk(objectPath, guard.memberWrites)) {
      return null;
    }

    // 别名写入（`const M = globalThis.Math; M.max = ...`）只会记录成员名，
    // 不会记录 `Math` 本身；按方法名保守拒绝。
    if (
      guard.memberWrites.has(method) ||
      guard.memberWrites.has(GLOBAL_MEMBER_WILDCARD)
    ) {
      return null;
    }

    return { kind: "math", name: method } satisfies BuiltinTarget;
  }

  if (!calleePath.isIdentifier()) {
    return null;
  }

  const { name } = calleePath.node;

  if (!isGlobalFunctionName(name)) {
    return null;
  }

  if (!isUnshadowedGlobal(calleePath, name, guard.taint)) {
    return null;
  }

  if (
    guard.memberWrites.has(name) ||
    guard.memberWrites.has(GLOBAL_MEMBER_WILDCARD)
  ) {
    return null;
  }

  return { kind: "global", name } satisfies BuiltinTarget;
}

function isMathMethodName(name: string | null): name is MathMethodName {
  return name !== null && MATH_METHOD_NAMES.has(name);
}

function isGlobalFunctionName(name: string): name is GlobalFunctionName {
  return GLOBAL_FUNCTION_NAMES.has(name);
}

/**
 * 每个未遮蔽的全局 `Math` 引用都必须是白名单方法的直接调用，或只读常量读取。
 * 别名、`Math.random`、间接 `.call` 或任何写入都整体禁用本 pass。
 */
function hasOnlyDirectMathReferences(programPath: NodePath<t.Program>) {
  let safe = true;

  programPath.traverse({
    ReferencedIdentifier(
      referencePath: NodePath<t.Identifier | t.JSXIdentifier>
    ) {
      if (!safe || referencePath.node.name !== "Math") {
        return;
      }

      // 局部遮蔽的 Math 由调用点的 `isUnshadowedGlobal` 负责拒绝。
      if (referencePath.scope.getBinding("Math")) {
        return;
      }

      if (!isSafeMathReference(referencePath)) {
        safe = false;
      }
    },
  });

  return safe;
}

function isSafeMathReference(
  referencePath: NodePath<t.Identifier | t.JSXIdentifier>
) {
  const memberPath = referencePath.parentPath;

  if (!memberPath?.isMemberExpression()) {
    return false;
  }

  if (memberPath.node.object !== referencePath.node) {
    return false;
  }

  const method = staticMemberName(memberPath.node);

  if (method == null) {
    return false;
  }

  if (MATH_READ_ONLY_CONSTANTS.has(method)) {
    return isReadPosition(memberPath);
  }

  if (!MATH_METHOD_NAMES.has(method)) {
    return false;
  }

  const callPath = memberPath.parentPath;

  if (!callPath?.isCallExpression()) {
    return false;
  }

  if (callPath.node.callee !== memberPath.node) {
    return false;
  }

  for (const argument of callPath.node.arguments) {
    if (t.isSpreadElement(argument) || !evaluateConstant(argument).ok) {
      return false;
    }
  }

  return true;
}

function isReadPosition(memberPath: NodePath<t.MemberExpression>) {
  if (!memberPath.isReferenced()) {
    return false;
  }

  const parent = memberPath.parentPath;

  if (parent?.isUnaryExpression({ operator: "delete" })) {
    return false;
  }

  if (parent?.isUpdateExpression()) {
    return false;
  }

  return !(
    (parent?.isForInStatement() || parent?.isForOfStatement()) &&
    parent.node.left === memberPath.node
  );
}

function evaluate(target: BuiltinTarget, values: PrimitiveConstant[]) {
  if (target.kind === "math") {
    if (!values.every((value) => typeof value === "number")) {
      return null;
    }

    return callSafely(MATH_FUNCTIONS[target.name], values);
  }

  if (!validGlobalArgs(target.name, values)) {
    return null;
  }

  return callSafely(GLOBAL_FUNCTIONS[target.name], values);
}

function validGlobalArgs(
  name: GlobalFunctionName,
  values: PrimitiveConstant[]
) {
  if (name === "parseInt") {
    return (
      (values.length === 1 || values.length === 2) &&
      isStringOrNumber(values[0]) &&
      (values.length === 1 || typeof values[1] === "number")
    );
  }

  if (name === "parseFloat") {
    return values.length === 1 && isStringOrNumber(values[0]);
  }

  if (name === "Number") {
    return values.length === 1;
  }

  return values.length === 1 && typeof values[0] === "number";
}

function isStringOrNumber(value: PrimitiveConstant | undefined) {
  return typeof value === "string" || typeof value === "number";
}

function callSafely(fn: BuiltinFunction, values: PrimitiveConstant[]) {
  try {
    const result: PrimitiveConstant = Function.prototype.apply.call(
      fn,
      undefined,
      values
    );

    return { value: result };
  } catch {
    return null;
  }
}

function toReplacement(value: PrimitiveConstant) {
  if (typeof value === "boolean") {
    return t.booleanLiteral(value);
  }

  return typeof value === "number" ? toLiteralNode(value) : null;
}

function staticMemberName(node: t.MemberExpression) {
  if (!node.computed && t.isIdentifier(node.property)) {
    return node.property.name;
  }

  if (node.computed && t.isStringLiteral(node.property)) {
    return node.property.value;
  }

  return null;
}
