import type { Binding, Scope } from "@babel/traverse";
import * as t from "@babel/types";
import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";

import { evaluateStateNode } from "../state-expression.js";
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
  readonly indexReason: string;
  readonly indexCode: string;

  constructor(code: string, reason: string = JUMP_REASONS.SIDE_EFFECTFUL_KEY) {
    super(code);
    this.name = "IndexFailureError";
    this.indexReason = reason;
    this.indexCode = code;
  }
}

function indexFailure(
  code: string,
  reason: string = JUMP_REASONS.SIDE_EFFECTFUL_KEY
) {
  return new IndexFailureError(code, reason);
}

/** 绑定是否来自多个声明（重复 function / var / let 声明）。 */
export function bindingHasMultipleDefinitions(binding: Binding) {
  return binding.constantViolations.some((violation) => {
    const type = violation.node?.type;

    return type === "FunctionDeclaration" || type === "VariableDeclarator";
  });
}

const CALL_APPLY_BIND_NAMES: ReadonlySet<string> = new Set([
  "call",
  "apply",
  "bind",
]);

/** 表达式是否显式使用 call / apply / bind（含 Reflect.apply）。 */
export function containsCallApplyBind(
  node: t.Node | null | undefined,
  depth = 0
): boolean {
  if (!node || typeof node !== "object" || depth > 64) {
    return false;
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const key = node.computed
      ? t.isStringLiteral(node.property) || t.isNumericLiteral(node.property)
        ? String(node.property.value)
        : null
      : t.isIdentifier(node.property)
        ? node.property.name
        : null;

    if (key != null && CALL_APPLY_BIND_NAMES.has(key)) {
      return true;
    }

    if (
      !node.computed &&
      t.isIdentifier(node.object, { name: "Reflect" }) &&
      t.isIdentifier(node.property, { name: "apply" })
    ) {
      return true;
    }
  }

  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const child = Reflect.get(node, key);

    if (Array.isArray(child)) {
      for (const entry of child) {
        // SAFETY: VISITOR_KEYS children are AST nodes or null; non-object entries
        // are filtered by the typeof guard before recursion.
        if (
          entry &&
          typeof entry === "object" &&
          containsCallApplyBind(entry as t.Node, depth + 1)
        ) {
          return true;
        }
      }
    } else if (child && typeof child === "object") {
      // SAFETY: VISITOR_KEYS children are AST nodes or null; the typeof guard
      // narrows the remaining value before recursion.
      if (containsCallApplyBind(child as t.Node, depth + 1)) {
        return true;
      }
    }
  }

  return false;
}

/** 把索引表达式归一化为具体状态值（仅状态标识符与常量运算）。 */
export const evalIndexExpression: (
  node: t.Node,
  stateName: string | null,
  stateValue: IndexValue
) => IndexEvaluation = (node, stateName, stateValue) => {
  try {
    const value = evaluateStateNode(node, (part) => {
      if (t.isBigIntLiteral(part)) {
        return part.value;
      }
      if (
        t.isIdentifier(part) &&
        part.name === stateName &&
        stateValue !== UNKNOWN_STATE
      ) {
        return stateValue;
      }
      if (t.isCallExpression(part) || t.isNewExpression(part)) {
        throw containsCallApplyBind(part)
          ? indexFailure(
              JUMP_CODES.CALL_APPLY_BIND,
              JUMP_REASONS.CALL_APPLY_BIND
            )
          : indexFailure(JUMP_CODES.CALL_INDEX);
      }
      if (t.isAssignmentExpression(part) || t.isUpdateExpression(part)) {
        throw indexFailure(JUMP_CODES.ASSIGNMENT_INDEX);
      }
      throw indexFailure(JUMP_CODES.NON_STATIC_INDEX);
    });
    return { ok: true, value };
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

export { isConditionSafe } from "../case-branch.js";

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
