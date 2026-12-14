import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

import { evaluateConstant } from "../expression/evaluator.js";
import { isCaseBodySafe } from "./case-body-safety.js";
import { isConditionSafe, readBranchExpression } from "./case-branch.js";
import type { BranchTarget, ParsedSwitchCase } from "./case-branch.js";
import { readStateAssignment } from "./state-assignment.js";
import { switchKey } from "./state-key.js";

/** 解析失败时供间接跳转裁决使用的诊断。 */
export interface CaseFailure {
  ok: false;
  stage: string;
  reason: string;
  code: string;
}

type Result<T> = { ok: true; value: T } | CaseFailure;
type TransitionReader = (
  expression: t.Expression,
  caseKey: string
) => Result<BranchTarget>;

/** 保留失败的阶段、守卫与原因码。 */
export const failCase: (reason: string, code: string) => CaseFailure = (
  reason,
  code
) => ({
  ok: false,
  stage: "case",
  reason,
  code,
});

function unsupported(code: string) {
  return failCase("unsupported-shape", code);
}

/** 解析直接 switch 转移；任一分支未被证明时放弃整个结果。 */
export function parseCases(
  switchPath: NodePath<t.SwitchStatement>,
  stateName: string
) {
  const parsed = parseSwitchCases(switchPath, (expression) => {
    const assignment = readStateAssignment(expression, stateName);
    const target = assignment && switchKey(assignment.value);
    return target == null
      ? unsupported("unsupported-transition")
      : { ok: true, value: { target, transitionNode: expression } };
  });
  return parsed.ok ? parsed.value : null;
}

/** 校验 case 标签和终止结构，按源码顺序解析目标；保留首个拒绝原因。 */
export function parseSwitchCases(
  switchPath: NodePath<t.SwitchStatement>,
  read: TransitionReader
) {
  const list = new Map<string, ParsedSwitchCase>();
  for (const casePath of switchPath.get("cases")) {
    let key = "default";
    if (casePath.node.test != null) {
      const value = evaluateConstant(casePath.node.test);
      if (!value.ok) {
        return unsupported("non-constant-case-test");
      }
      const label = switchKey(value.value);
      if (label == null) {
        return unsupported("non-primitive-case-test");
      }
      key = label;
    }
    if (list.has(key)) {
      return unsupported("duplicate-case");
    }
    const parsed = parseCase(casePath, (expression) => read(expression, key));
    if (!parsed.ok) {
      return parsed;
    }
    parsed.value.node = casePath.node;
    list.set(key, parsed.value);
  }
  return {
    ok: true as const,
    value: { list, hasDefault: list.has("default") },
  };
}

type ReadTarget = (expression: t.Expression) => Result<BranchTarget>;

const parseCase: (
  path: NodePath<t.SwitchCase>,
  read: ReadTarget
) => Result<ParsedSwitchCase> = (path, read) => {
  const statements = path.get("consequent");
  const last = statements.at(-1);
  if (!last) {
    return unsupported("fallthrough");
  }
  const sharedJump = last.isBreakStatement() || last.isContinueStatement();
  if (sharedJump && last.node.label) {
    return unsupported("labeled-jump");
  }
  const tail = sharedJump ? statements.at(-2) : last;
  if (!tail) {
    return unsupported("fallthrough");
  }

  const bodyPaths = statements.slice(0, sharedJump ? -2 : -1);
  const body = bodyPaths.map((statement) => statement.node);
  let value: ParsedSwitchCase;
  if (!sharedJump && (tail.isReturnStatement() || tail.isThrowStatement())) {
    value = { kind: "terminal", body, terminal: tail.node };
  } else if (sharedJump && tail.isExpressionStatement()) {
    const transition = read(tail.node.expression);
    if (!transition.ok) {
      return transition;
    }
    value = { kind: "jump", body, ...transition.value };
  } else if (tail.isIfStatement()) {
    const alternatePath = tail.get("alternate");
    if (!alternatePath?.node || !isConditionSafe(tail.node.test)) {
      return unsupported("unsupported-branch");
    }
    const mode = sharedJump ? "assignment" : "jump";
    function readArm(arm: NodePath<t.Statement>) {
      const branch = readBranchExpression(arm, mode);
      return branch.ok ? read(branch.expression) : unsupported(branch.code);
    }
    const consequent = readArm(tail.get("consequent"));
    if (!consequent.ok) {
      return consequent;
    }
    const alternate = readArm(alternatePath);
    if (!alternate.ok) {
      return alternate;
    }
    value = {
      kind: "branch",
      body,
      test: tail.node.test,
      consequent: consequent.value,
      alternate: alternate.value,
    };
  } else {
    return unsupported(sharedJump ? "unsupported-transition" : "fallthrough");
  }

  return isCaseBodySafe(bodyPaths)
    ? { ok: true, value }
    : unsupported("unsafe-case-body");
};
