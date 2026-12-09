import * as t from "@babel/types";

import { evaluateConstant } from "../../expression/evaluator.js";
import { isCaseBodySafe } from "../case-body-safety.js";
import { switchKey } from "../state-key.js";
import { JUMP_CODES, JUMP_REASONS, UNKNOWN_STATE } from "./constants.js";
import {
  collectStateIdentifiers,
  decodeSwitchKey,
  evalIndexExpression,
  isConditionSafe,
} from "./state-analysis.js";

/* --------------------------- case 解析与转移 --------------------------- */

/** 解析 switch 的 case，并在每个状态上归一化转移目标。 */
export function parseIndirectCases(switchPath, ctx) {
  const list = new Map();
  let hasDefault = false;
  let transitionCount = 0;

  for (const casePath of switchPath.get("cases")) {
    let key = "default";
    let currentState = UNKNOWN_STATE;

    if (casePath.node.test == null) {
      if (hasDefault) {
        return failCase(
          JUMP_REASONS.UNSUPPORTED_STRUCTURE,
          JUMP_CODES.DUPLICATE_CASE
        );
      }

      hasDefault = true;
    } else {
      const value = evaluateConstant(casePath.node.test);

      if (!value.ok) {
        return failCase(
          JUMP_REASONS.UNSUPPORTED_STRUCTURE,
          JUMP_CODES.NON_CONSTANT_CASE_TEST
        );
      }

      key = switchKey(value.value);

      if (key == null) {
        return failCase(
          JUMP_REASONS.UNSUPPORTED_STRUCTURE,
          JUMP_CODES.NON_PRIMITIVE_CASE_TEST
        );
      }

      if (list.has(key)) {
        return failCase(
          JUMP_REASONS.UNSUPPORTED_STRUCTURE,
          JUMP_CODES.DUPLICATE_CASE
        );
      }

      currentState = decodeSwitchKey(key);
    }

    const parsed = parseCase(casePath, currentState, ctx);

    if (!parsed.ok) {
      return parsed;
    }

    parsed.value.node = casePath.node;
    transitionCount += countTransitions(parsed.value);
    list.set(key, parsed.value);
  }

  if (transitionCount > ctx.budgets.maxTransitions) {
    return budgetFailure();
  }

  if (list.size > ctx.budgets.maxStates) {
    return budgetFailure();
  }

  let statementCount = 0;

  for (const parsed of list.values()) {
    statementCount += parsed.body.length;

    if (parsed.kind === "terminal") {
      statementCount += 1;
    }
  }

  if (statementCount > ctx.budgets.maxStatements) {
    return budgetFailure();
  }

  return {
    ok: true,
    cases: { list, hasDefault },
    transitionCount,
  };
}

function budgetFailure() {
  return {
    ok: false,
    stage: "budget",
    reason: JUMP_REASONS.BUDGET,
    code: JUMP_CODES.BUDGET_EXHAUSTED,
  };
}

function countTransitions(parsed) {
  if (parsed.kind === "jump") {
    return 1;
  }

  if (parsed.kind === "branch") {
    return 2;
  }

  return 0;
}

function failCase(reason, code) {
  return { ok: false, stage: "case", reason, code };
}

function parseCase(casePath, currentState, ctx) {
  const statementPaths = casePath.get("consequent");

  if (statementPaths.length === 0) {
    return failCase(JUMP_REASONS.UNSUPPORTED_STRUCTURE, JUMP_CODES.FALLTHROUGH);
  }

  const last = statementPaths.at(-1);

  if (last.isReturnStatement() || last.isThrowStatement()) {
    const bodyPaths = statementPaths.slice(0, -1);

    if (!isCaseBodySafe(bodyPaths)) {
      return failCase(
        JUMP_REASONS.UNSUPPORTED_STRUCTURE,
        JUMP_CODES.UNSAFE_CASE_BODY
      );
    }

    return {
      ok: true,
      value: {
        kind: "terminal",
        body: bodyPaths.map((path) => path.node),
        terminal: last.node,
      },
    };
  }

  if (last.isContinueStatement() || last.isBreakStatement()) {
    if (last.node.label) {
      return failCase(
        JUMP_REASONS.UNSUPPORTED_STRUCTURE,
        JUMP_CODES.LABELED_JUMP
      );
    }

    const beforeJump = statementPaths.slice(0, -1);
    const previous = beforeJump.at(-1);

    if (!previous) {
      return failCase(
        JUMP_REASONS.UNSUPPORTED_STRUCTURE,
        JUMP_CODES.FALLTHROUGH
      );
    }

    const bodyPaths = beforeJump.slice(0, -1);

    if (previous.isExpressionStatement()) {
      const transition = readTransition(
        previous.node.expression,
        currentState,
        ctx
      );

      if (!transition.ok) {
        return transition;
      }

      if (!isCaseBodySafe(bodyPaths)) {
        return failCase(
          JUMP_REASONS.UNSUPPORTED_STRUCTURE,
          JUMP_CODES.UNSAFE_CASE_BODY
        );
      }

      return {
        ok: true,
        value: {
          kind: "jump",
          body: bodyPaths.map((path) => path.node),
          target: transition.target,
          transitionNode: transition.transitionNode,
        },
      };
    }

    if (previous.isIfStatement()) {
      const branch = parseBranch(previous, currentState, ctx, "assignment");

      if (!branch.ok) {
        return branch;
      }

      if (!isCaseBodySafe(bodyPaths)) {
        return failCase(
          JUMP_REASONS.UNSUPPORTED_STRUCTURE,
          JUMP_CODES.UNSAFE_CASE_BODY
        );
      }

      return {
        ok: true,
        value: {
          kind: "branch",
          body: bodyPaths.map((path) => path.node),
          ...branch.value,
        },
      };
    }

    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNSUPPORTED_TRANSITION
    );
  }

  if (last.isIfStatement()) {
    const branch = parseBranch(last, currentState, ctx, "jump");

    if (!branch.ok) {
      return branch;
    }

    const bodyPaths = statementPaths.slice(0, -1);

    if (!isCaseBodySafe(bodyPaths)) {
      return failCase(
        JUMP_REASONS.UNSUPPORTED_STRUCTURE,
        JUMP_CODES.UNSAFE_CASE_BODY
      );
    }

    return {
      ok: true,
      value: {
        kind: "branch",
        body: bodyPaths.map((path) => path.node),
        ...branch.value,
      },
    };
  }

  return failCase(JUMP_REASONS.UNSUPPORTED_STRUCTURE, JUMP_CODES.FALLTHROUGH);
}

function parseBranch(ifPath, currentState, ctx, mode) {
  const alternatePath = ifPath.get("alternate");

  if (!alternatePath?.node) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNSUPPORTED_BRANCH
    );
  }

  if (!isConditionSafe(ifPath.node.test)) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNSUPPORTED_BRANCH
    );
  }

  const consequent = readBranch(
    ifPath.get("consequent"),
    currentState,
    ctx,
    mode
  );

  if (!consequent.ok) {
    return consequent;
  }

  const alternate = readBranch(alternatePath, currentState, ctx, mode);

  if (!alternate.ok) {
    return alternate;
  }

  return {
    ok: true,
    value: {
      test: ifPath.node.test,
      consequent: consequent.value,
      alternate: alternate.value,
    },
  };
}

function readBranch(branchPath, currentState, ctx, mode) {
  if (mode === "assignment") {
    const expressionPath = unwrapSingleExpression(branchPath);

    if (!expressionPath) {
      return failCase(
        JUMP_REASONS.UNSUPPORTED_STRUCTURE,
        JUMP_CODES.UNSUPPORTED_BRANCH
      );
    }

    const transition = readTransition(
      expressionPath.node.expression,
      currentState,
      ctx
    );

    if (!transition.ok) {
      return transition;
    }

    return {
      ok: true,
      value: {
        target: transition.target,
        transitionNode: transition.transitionNode,
      },
    };
  }

  if (!branchPath.isBlockStatement()) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNSUPPORTED_BRANCH
    );
  }

  const statements = branchPath.get("body");

  if (statements.length !== 2) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNSUPPORTED_BRANCH
    );
  }

  const [assignmentPath, jumpPath] = statements;

  if (!assignmentPath.isExpressionStatement()) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNSUPPORTED_BRANCH
    );
  }

  if (!jumpPath.isContinueStatement() && !jumpPath.isBreakStatement()) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNSUPPORTED_BRANCH
    );
  }

  if (jumpPath.node.label) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.LABELED_JUMP
    );
  }

  const transition = readTransition(
    assignmentPath.node.expression,
    currentState,
    ctx
  );

  if (!transition.ok) {
    return transition;
  }

  return {
    ok: true,
    value: {
      target: transition.target,
      transitionNode: transition.transitionNode,
    },
  };
}

function unwrapSingleExpression(path) {
  if (path.isExpressionStatement()) {
    return path;
  }

  if (!path.isBlockStatement()) {
    return null;
  }

  const statements = path.get("body");

  if (statements.length !== 1 || !statements[0].isExpressionStatement()) {
    return null;
  }

  return statements[0];
}

function readTransition(expression, currentState, ctx) {
  if (
    !t.isAssignmentExpression(expression) ||
    expression.operator !== "=" ||
    !t.isIdentifier(expression.left, { name: ctx.stateName })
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
    target: resolved.targetKey,
    transitionNode: expression,
  };
}

function resolveSelectorRhs(right, _currentState, ctx) {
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

  const index = evalIndexExpression(
    ctx.selectorIndex,
    ctx.stateName,
    value.value
  );

  if (!index.ok) {
    return failCase(index.reason, index.code);
  }

  const projected = ctx.selectorTable.lookup(index.value);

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
}

function resolveTransitionRhs(right, currentState, ctx) {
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

  if (switchKey(value.value) == null) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.NON_PRIMITIVE_TRANSITION
    );
  }

  return { ok: true, targetKey: switchKey(value.value) };
}

function readTableValue(memberNode, currentState, ctx) {
  if (
    !memberNode.computed ||
    memberNode.optional ||
    !t.isIdentifier(memberNode.object)
  ) {
    return failCase(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNSUPPORTED_TRANSITION
    );
  }

  const binding = ctx.scope.getBinding(memberNode.object.name);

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

  collectStateIdentifiers(
    memberNode.property,
    ctx.stateName,
    ctx.allowedReadNodes
  );

  const index = evalIndexExpression(
    memberNode.property,
    ctx.stateName,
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
}
