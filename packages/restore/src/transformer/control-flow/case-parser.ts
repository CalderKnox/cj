import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { evaluateConstant } from "../expression/evaluator.js";
import { isCaseBodySafe } from "./case-body-safety.js";
import { readStateAssignment } from "./state-assignment.js";
import { switchKey } from "./state-key.js";

interface ParsedTerminalCase {
  kind: "terminal";
  body: t.Statement[];
  terminal: t.Statement;
  node?: t.SwitchCase;
}

interface ParsedJumpCase {
  kind: "jump";
  body: t.Statement[];
  target: string;
  transitionNode: t.Expression;
  node?: t.SwitchCase;
}

interface BranchTarget {
  target: string;
  transitionNode: t.Expression;
}

interface ParsedBranchCase {
  kind: "branch";
  body: t.Statement[];
  test: t.Expression;
  consequent: BranchTarget;
  alternate: BranchTarget;
  node?: t.SwitchCase;
}

type ParsedSwitchCase = ParsedTerminalCase | ParsedJumpCase | ParsedBranchCase;

type BranchReader = (
  branchPath: NodePath<t.Statement>,
  stateName: string
) => BranchTarget | null;

/**
 * 解析 switch 的所有 case：
 * - case test 必须可静态求值且无重复；
 * - 每个 case 必须以确定的终止符结束（return / throw / `state=const; continue|break`
 *   / 条件状态转移）；
 * - default 最多一个。
 */
export function parseCases(
  switchPath: NodePath<t.SwitchStatement>,
  stateName: string
) {
  const list = new Map<string, ParsedSwitchCase>();
  let hasDefault = false;

  for (const casePath of switchPath.get("cases")) {
    let key: string | null = "default";

    if (casePath.node.test == null) {
      if (hasDefault) {
        return null;
      }
      hasDefault = true;
    } else {
      const value = evaluateConstant(casePath.node.test);

      if (!value.ok) {
        return null;
      }
      key = switchKey(value.value);

      if (key == null || list.has(key)) {
        return null;
      }
    }

    const parsed = parseCase(casePath, stateName);

    if (!parsed) {
      return null;
    }

    parsed.node = casePath.node;

    list.set(key, parsed);
  }

  return { list, hasDefault };
}

const parseCase: (
  casePath: NodePath<t.SwitchCase>,
  stateName: string
) => ParsedSwitchCase | null = (casePath, stateName) => {
  const statementPaths = casePath.get("consequent");

  if (statementPaths.length === 0) {
    return null;
  }

  const last = statementPaths.at(-1);

  if (!last) {
    return null;
  }

  if (last.isReturnStatement() || last.isThrowStatement()) {
    const bodyPaths = statementPaths.slice(0, -1);

    if (!isCaseBodySafe(bodyPaths)) {
      return null;
    }

    return {
      kind: "terminal",
      body: bodyPaths.map((path) => path.node),
      terminal: last.node,
    };
  }

  if (last.isContinueStatement() || last.isBreakStatement()) {
    if (last.node.label) {
      return null;
    }

    const beforeJump = statementPaths.slice(0, -1);
    const previous = beforeJump.at(-1);

    if (!previous) {
      return null;
    }

    const bodyPaths = beforeJump.slice(0, -1);

    if (previous.isExpressionStatement()) {
      const assignment = readStateAssignment(
        previous.node.expression,
        stateName
      );

      if (!assignment) {
        return null;
      }

      const target = switchKey(assignment.value);

      if (target == null) {
        return null;
      }

      if (!isCaseBodySafe(bodyPaths)) {
        return null;
      }

      return {
        kind: "jump",
        body: bodyPaths.map((path) => path.node),
        target,
        transitionNode: previous.node.expression,
      };
    }

    if (previous.isIfStatement()) {
      const branch = parseBranch(previous, stateName, readBranchAssignment);

      if (!branch) {
        return null;
      }

      if (!isCaseBodySafe(bodyPaths)) {
        return null;
      }

      return {
        kind: "branch",
        body: bodyPaths.map((path) => path.node),
        ...branch,
      };
    }

    return null;
  }

  // `if (test) { state = A; continue; } else { state = B; continue; }`
  if (last.isIfStatement()) {
    const branch = parseBranch(last, stateName, readBranchJump);

    if (!branch) {
      return null;
    }

    const bodyPaths = statementPaths.slice(0, -1);

    if (!isCaseBodySafe(bodyPaths)) {
      return null;
    }

    return {
      kind: "branch",
      body: bodyPaths.map((path) => path.node),
      ...branch,
    };
  }

  return null;
};

/**
 * 解析条件状态转移。`reader` 决定分支的合法形态：
 * `readBranchAssignment` 用于末尾共享 continue / break 的写法，
 * `readBranchJump` 用于每个分支自带 continue / break 的写法。
 */
function parseBranch(
  ifPath: NodePath<t.IfStatement>,
  stateName: string,
  reader: BranchReader
) {
  const alternatePath = ifPath.get("alternate");

  if (!alternatePath?.node) {
    return null;
  }

  if (!isConditionSafe(ifPath.node.test)) {
    return null;
  }

  const consequent = reader(ifPath.get("consequent"), stateName);
  const alternate = reader(alternatePath, stateName);

  if (!consequent || !alternate) {
    return null;
  }

  return { test: ifPath.node.test, consequent, alternate };
}

function readBranchAssignment(
  branchPath: NodePath<t.Statement>,
  stateName: string
) {
  const expressionPath = unwrapSingleExpression(branchPath);

  if (!expressionPath) {
    return null;
  }

  const assignment = readStateAssignment(
    expressionPath.node.expression,
    stateName
  );

  if (!assignment) {
    return null;
  }

  const target = switchKey(assignment.value);

  if (target == null) {
    return null;
  }

  return { target, transitionNode: expressionPath.node.expression };
}

function readBranchJump(branchPath: NodePath<t.Statement>, stateName: string) {
  if (!branchPath.isBlockStatement()) {
    return null;
  }

  const statements = branchPath.get("body");

  if (statements.length !== 2) {
    return null;
  }

  const [assignmentPath, jumpPath] = statements;

  if (!assignmentPath || !jumpPath) {
    return null;
  }

  if (!assignmentPath.isExpressionStatement()) {
    return null;
  }

  if (!jumpPath.isContinueStatement() && !jumpPath.isBreakStatement()) {
    return null;
  }

  if (jumpPath.node.label) {
    return null;
  }

  const assignment = readStateAssignment(
    assignmentPath.node.expression,
    stateName
  );

  if (!assignment) {
    return null;
  }

  const target = switchKey(assignment.value);

  if (target == null) {
    return null;
  }

  return { target, transitionNode: assignmentPath.node.expression };
}

function unwrapSingleExpression(branchPath: NodePath<t.Statement>) {
  if (branchPath.isExpressionStatement()) {
    return branchPath;
  }

  if (!branchPath.isBlockStatement()) {
    return null;
  }

  const statements = branchPath.get("body");

  if (statements.length !== 1) {
    return null;
  }

  const first = statements[0];

  return first?.isExpressionStatement() ? first : null;
}

/**
 * 条件表达式会被移到 dispatcher 之外，因此拒绝会改变挂起 / 恢复语义的
 * `await` / `yield` 以及动态 `import()`。
 */
function isConditionSafe(test: t.Expression) {
  let unsafe =
    t.isAwaitExpression(test) ||
    t.isYieldExpression(test) ||
    t.isImportExpression(test);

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
