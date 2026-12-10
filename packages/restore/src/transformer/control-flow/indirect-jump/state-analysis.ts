import type { Binding, Scope } from "@babel/traverse";
import * as t from "@babel/types";
import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";

import {
  applyBinaryOperator,
  applyUnaryOperator,
} from "../../expression/evaluator.js";
import { JUMP_CODES, JUMP_REASONS, UNKNOWN_STATE } from "./constants.js";

/* ------------------------------ 索引求值 ------------------------------ */

type IndexValue = PrimitiveConstant | typeof UNKNOWN_STATE;

type IndexEvaluation =
  | { ok: true; value: PrimitiveConstant }
  | { ok: false; reason: string; code: string };

type ContainmentResult =
  | { ok: true }
  | { ok: false; reason: string; code: string };

class IndexFailureError extends Error {
  readonly indexReason = JUMP_REASONS.SIDE_EFFECTFUL_KEY;
  readonly indexCode: string;

  constructor(code: string) {
    super(code);
    this.name = "IndexFailureError";
    this.indexCode = code;
  }
}

function indexFailure(code: string) {
  return new IndexFailureError(code);
}

/** 把索引表达式归一化为具体状态值（仅状态标识符与常量运算）。 */
export const evalIndexExpression: (
  node: t.Node,
  stateName: string | null,
  stateValue: IndexValue
) => IndexEvaluation = (node, stateName, stateValue) => {
  try {
    return { ok: true, value: evalIndexNode(node, stateName, stateValue) };
  } catch (error) {
    if (error instanceof IndexFailureError) {
      return {
        ok: false,
        reason: error.indexReason,
        code: error.indexCode,
      };
    }

    return {
      ok: false,
      reason: JUMP_REASONS.SIDE_EFFECTFUL_KEY,
      code: JUMP_CODES.NON_STATIC_INDEX,
    };
  }
};

const evalIndexNode: (
  node: t.Node | null | undefined,
  stateName: string | null,
  stateValue: IndexValue
) => PrimitiveConstant = (node, stateName, stateValue) => {
  if (!node) {
    throw indexFailure(JUMP_CODES.NON_STATIC_INDEX);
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
    return node.value;
  }

  if (t.isParenthesizedExpression(node)) {
    return evalIndexNode(node.expression, stateName, stateValue);
  }

  if (t.isIdentifier(node)) {
    if (node.name !== stateName || stateValue === UNKNOWN_STATE) {
      throw indexFailure(JUMP_CODES.NON_STATIC_INDEX);
    }

    return stateValue;
  }

  if (t.isUnaryExpression(node)) {
    return applyUnaryOperator(
      node.operator,
      evalIndexNode(node.argument, stateName, stateValue)
    );
  }

  if (t.isBinaryExpression(node)) {
    return applyBinaryOperator(
      node.operator,
      evalIndexNode(node.left, stateName, stateValue),
      evalIndexNode(node.right, stateName, stateValue)
    );
  }

  if (t.isLogicalExpression(node)) {
    const left = evalIndexNode(node.left, stateName, stateValue);

    if (node.operator === "&&") {
      return left ? evalIndexNode(node.right, stateName, stateValue) : left;
    }

    if (node.operator === "||") {
      return left ? left : evalIndexNode(node.right, stateName, stateValue);
    }

    return left !== null && left !== undefined
      ? left
      : evalIndexNode(node.right, stateName, stateValue);
  }

  if (t.isConditionalExpression(node)) {
    return evalIndexNode(node.test, stateName, stateValue)
      ? evalIndexNode(node.consequent, stateName, stateValue)
      : evalIndexNode(node.alternate, stateName, stateValue);
  }

  if (t.isCallExpression(node) || t.isNewExpression(node)) {
    throw indexFailure(JUMP_CODES.CALL_INDEX);
  }

  if (t.isAssignmentExpression(node) || t.isUpdateExpression(node)) {
    throw indexFailure(JUMP_CODES.ASSIGNMENT_INDEX);
  }

  throw indexFailure(JUMP_CODES.NON_STATIC_INDEX);
};

/* ------------------------------ 状态包含性 ------------------------------ */

/** 确认状态变量的读写都被 dispatcher 包含。 */
export const checkStateContainment: (
  binding: Binding,
  loop: t.WhileStatement | t.ForStatement,
  allowedReads: ReadonlySet<t.Node>,
  allowedWrites: ReadonlySet<t.Node>
) => ContainmentResult = (binding, loop, allowedReads, allowedWrites) => {
  for (const reference of binding.referencePaths) {
    if (!allowedReads.has(reference.node)) {
      return {
        ok: false,
        reason: JUMP_REASONS.DYNAMIC_WRITE,
        code: JUMP_CODES.STATE_EXTERNAL_READ,
      };
    }
  }

  for (const violation of binding.constantViolations) {
    if (violation.node && allowedWrites.has(violation.node)) {
      continue;
    }

    if (
      violation.node &&
      typeof violation.node.end === "number" &&
      typeof loop.start === "number" &&
      violation.node.end <= loop.start
    ) {
      return {
        ok: false,
        reason: JUMP_REASONS.MULTIPLE_REACHING_DEFINITIONS,
        code: JUMP_CODES.STATE_MULTIPLE_DEFINITIONS,
      };
    }

    return {
      ok: false,
      reason: JUMP_REASONS.DYNAMIC_WRITE,
      code: JUMP_CODES.STATE_EXTERNAL_WRITE,
    };
  }

  return { ok: true };
};

/* ------------------------------ 状态识别 ------------------------------ */

/** 判断节点是否是跳转表索引表达式。 */
export const isTableIndex: (node: t.Node) => boolean = (node) =>
  t.isMemberExpression(node) && node.computed && t.isIdentifier(node.object);

/** 从 switch discriminant / 索引中恢复状态变量名。 */
export function findStateName(node: t.Node, scope: Scope) {
  const names: string[] = [];

  collectStateCandidates(node, scope, names, null, null);

  return names.length === 1 ? (names[0] ?? null) : null;
}

/**
 * 收集索引表达式里的状态候选标识符。
 *
 * 只忽略“不是值读取”的位置：调用 / new 的 callee、非计算成员属性、
 * 对象字面量键、变量声明 id。否则 `J[pick()]` 会把函数名 `pick` 误判为
 * 状态变量，导致先报 entry-not-provable 而不是 J7 的 call-index。
 */
const collectStateCandidates: (
  node: t.Node | null | undefined,
  scope: Scope,
  names: string[],
  parent: t.Node | null,
  parentKey: string | null
) => void = (node, scope, names, parent, parentKey) => {
  if (!node || typeof node !== "object") {
    return;
  }

  if (typeof node.type !== "string") {
    return;
  }

  if (t.isIdentifier(node)) {
    if (isNonStateIdentifierRole(parent, parentKey)) {
      return;
    }

    if (!names.includes(node.name) && scope.getBinding(node.name)) {
      names.push(node.name);
    }

    return;
  }

  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const child = Reflect.get(node, key);

    if (Array.isArray(child)) {
      for (const item of child) {
        collectStateCandidates(item, scope, names, node, key);
      }
    } else {
      collectStateCandidates(child, scope, names, node, key);
    }
  }
};

function isNonStateIdentifierRole(
  parent: t.Node | null,
  parentKey: string | null
) {
  if (!parent) {
    return false;
  }

  if (
    (t.isCallExpression(parent) ||
      t.isNewExpression(parent) ||
      t.isOptionalCallExpression(parent)) &&
    parentKey === "callee"
  ) {
    return true;
  }

  if (
    t.isMemberExpression(parent) &&
    parentKey === "property" &&
    !parent.computed
  ) {
    return true;
  }

  if (
    (t.isObjectProperty(parent) || t.isObjectMethod(parent)) &&
    parentKey === "key" &&
    !parent.computed
  ) {
    return true;
  }

  return t.isVariableDeclarator(parent) && parentKey === "id";
}

/** 收集表达式中的状态标识符读取。 */
export function collectStateIdentifiers(
  node: t.Node,
  stateName: string,
  target: Set<t.Node>
) {
  if (!node) {
    return;
  }

  if (t.isIdentifier(node, { name: stateName })) {
    target.add(node);
  }

  t.traverseFast(node, (child) => {
    if (t.isIdentifier(child, { name: stateName })) {
      target.add(child);
    }
  });
}

/** 拒绝包含 await / yield / import() 的条件。 */
export function isConditionSafe(test: t.Node) {
  let unsafe = false;

  t.traverseFast(test, (node) => {
    if (
      t.isAwaitExpression(node) ||
      t.isYieldExpression(node) ||
      t.isImportExpression(node)
    ) {
      unsafe = true;
    }
  });

  return !unsafe;
}

/** 把 case 键解码为 parseCases 兼容的稳定键。 */
export function decodeSwitchKey(key: string | null | undefined) {
  if (key === "null") {
    return null;
  }

  if (typeof key !== "string") {
    return UNKNOWN_STATE;
  }

  if (key.startsWith("s:")) {
    return key.slice(2);
  }

  if (key.startsWith("b:")) {
    return key.slice(2) === "true";
  }

  if (key.startsWith("i:")) {
    try {
      return BigInt(key.slice(2));
    } catch {
      return UNKNOWN_STATE;
    }
  }

  if (key.startsWith("n:")) {
    const value = Number(key.slice(2));

    if (Number.isNaN(value)) {
      return UNKNOWN_STATE;
    }

    return value === 0 ? 0 : value;
  }

  return UNKNOWN_STATE;
}
