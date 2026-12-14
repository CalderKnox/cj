import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";

import { evaluateConstant } from "../../expression/evaluator.js";
import type {
  BranchTarget,
  ParsedSwitchCase as ParsedIndirectCase,
} from "../case-branch.js";
import { failCase, parseSwitchCases } from "../case-parser.js";
import type { CaseFailure } from "../case-parser.js";
import { switchKey } from "../state-key.js";
import { JUMP_CODES, JUMP_REASONS } from "./constants.js";
import type { UNKNOWN_STATE } from "./constants.js";
import type { JumpContext } from "./guards.js";
import {
  collectStateIdentifiers,
  decodeSwitchKey,
  evalIndexExpression,
} from "./state-analysis.js";

/* --------------------------- case 解析与转移 --------------------------- */

type StateValue = PrimitiveConstant | typeof UNKNOWN_STATE;

type TransitionResult = { ok: true; value: BranchTarget } | CaseFailure;

type TargetKeyResult = { ok: true; targetKey: string } | CaseFailure;

type TableValueResult = { ok: true; value: PrimitiveConstant } | CaseFailure;

export type {
  ParsedBranchCase,
  ParsedJumpCase,
  ParsedTerminalCase,
  ParsedSwitchCase as ParsedIndirectCase,
} from "../case-branch.js";

/** switch 的全部 case 与 default 标记。 */
export interface ParsedCases {
  list: Map<string, ParsedIndirectCase>;
  hasDefault: boolean;
}

type IndirectParseResult =
  | { ok: true; cases: ParsedCases; transitionCount: number }
  | CaseFailure;

/** 解析 switch 的 case，并在每个状态上归一化转移目标。 */
export const parseIndirectCases: (
  switchPath: NodePath<t.SwitchStatement>,
  ctx: JumpContext
) => IndirectParseResult = (switchPath, ctx) => {
  const parsed = parseSwitchCases(switchPath, (expression, key) =>
    readTransition(expression, decodeSwitchKey(key), ctx)
  );
  if (!parsed.ok) {
    return parsed;
  }
  let transitionCount = 0;
  let statementCount = 0;
  for (const entry of parsed.value.list.values()) {
    transitionCount += countTransitions(entry);
    statementCount += entry.body.length + (entry.kind === "terminal" ? 1 : 0);
  }
  if (
    transitionCount > ctx.budgets.maxTransitions ||
    parsed.value.list.size > ctx.budgets.maxStates ||
    statementCount > ctx.budgets.maxStatements
  ) {
    return budgetFailure();
  }

  return {
    ok: true,
    cases: parsed.value,
    transitionCount,
  };
};

const budgetFailure: () => CaseFailure = () => ({
  ok: false,
  stage: "budget",
  reason: JUMP_REASONS.BUDGET,
  code: JUMP_CODES.BUDGET_EXHAUSTED,
});

function countTransitions(parsed: ParsedIndirectCase) {
  if (parsed.kind === "jump") {
    return 1;
  }

  if (parsed.kind === "branch") {
    return 2;
  }

  return 0;
}

const readTransition: (
  expression: t.Expression,
  currentState: StateValue,
  ctx: JumpContext
) => TransitionResult = (expression, currentState, ctx) => {
  const stateName = ctx.stateName;

  if (
    stateName == null ||
    !t.isAssignmentExpression(expression) ||
    expression.operator !== "=" ||
    !t.isIdentifier(expression.left, { name: stateName })
  ) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNSUPPORTED_TRANSITION
    );
  }

  const resolved =
    ctx.variant === "selector-table"
      ? resolveSelectorRhs(expression.right, currentState, ctx)
      : resolveTransitionRhs(expression.right, currentState, ctx);

  if (!resolved.ok) {
    return resolved;
  }

  ctx.allowedWriteNodes.add(expression);

  return {
    ok: true,
    value: { target: resolved.targetKey, transitionNode: expression },
  };
};

const resolveSelectorRhs: (
  right: t.Expression,
  _currentState: StateValue,
  ctx: JumpContext
) => TargetKeyResult = (right, _currentState, ctx) => {
  if (t.isMemberExpression(right)) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNSUPPORTED_TRANSITION
    );
  }

  const value = evaluateConstant(right);

  if (!value.ok) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNSUPPORTED_TRANSITION
    );
  }

  const stateKey = switchKey(value.value);

  if (stateKey == null) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.NON_PRIMITIVE_TRANSITION
    );
  }

  ctx.stateValueKeys.add(stateKey);

  const selectorIndex = ctx.selectorIndex;
  const selectorTable = ctx.selectorTable;
  const stateName = ctx.stateName;

  if (!selectorIndex || !selectorTable || stateName == null) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNSUPPORTED_TRANSITION
    );
  }

  const index = evalIndexExpression(selectorIndex, stateName, value.value);

  if (!index.ok) {
    return failCase(index.reason, index.code);
  }

  const projected = selectorTable.lookup(index.value);

  if (!projected.ok) {
    return failCase(projected.reason, projected.code);
  }

  const targetKey = switchKey(projected.value);

  if (targetKey == null) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.NON_PRIMITIVE_TABLE_VALUE
    );
  }

  return { ok: true, targetKey };
};

const resolveTransitionRhs: (
  right: t.Expression,
  currentState: StateValue,
  ctx: JumpContext
) => TargetKeyResult = (right, currentState, ctx) => {
  if (t.isMemberExpression(right)) {
    const tableValue = readTableValue(right, currentState, ctx);

    if (!tableValue.ok) {
      return tableValue;
    }

    const targetKey = switchKey(tableValue.value);

    if (targetKey == null) {
      return failCase(
        JUMP_REASONS.UNSUPPORTED_STRUCTURE,
        JUMP_CODES.NON_PRIMITIVE_TABLE_VALUE
      );
    }

    return { ok: true, targetKey };
  }

  const value = evaluateConstant(right);

  if (!value.ok) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNSUPPORTED_TRANSITION
    );
  }

  const targetKey = switchKey(value.value);

  if (targetKey == null) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.NON_PRIMITIVE_TRANSITION
    );
  }

  return { ok: true, targetKey };
};

const readTableValue: (
  memberNode: t.MemberExpression,
  currentState: StateValue,
  ctx: JumpContext
) => TableValueResult = (memberNode, currentState, ctx) => {
  if (!memberNode.computed || !t.isIdentifier(memberNode.object)) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNSUPPORTED_TRANSITION
    );
  }

  const scope = ctx.scope;

  if (!scope) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNBOUND_TABLE
    );
  }

  const binding = scope.getBinding(memberNode.object.name);

  if (!binding) {
    return {
      ok: false,
      stage: "table",
      reason: JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      code: JUMP_CODES.UNBOUND_TABLE,
    };
  }

  const resolved = ctx.tableResolver.resolve(binding);

  if (!resolved.ok) {
    return resolved;
  }

  const stateName = ctx.stateName;

  if (stateName == null) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNSUPPORTED_TRANSITION
    );
  }

  collectStateIdentifiers(memberNode.property, stateName, ctx.allowedReadNodes);

  const index = evalIndexExpression(
    memberNode.property,
    stateName,
    currentState
  );

  if (!index.ok) {
    return failCase(index.reason, index.code);
  }

  const entry = resolved.table.lookup(index.value);

  if (!entry.ok) {
    return failCase(entry.reason, entry.code);
  }

  ctx.indirectReads += 1;

  return { ok: true, value: entry.value };
};
