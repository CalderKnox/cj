import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

/** 分支转移的目标键与原赋值表达式。 */
export interface BranchTarget {
  target: string;
  transitionNode: t.Expression;
}

/** 终止型 case：以 return / throw 结束。 */
export interface ParsedTerminalCase {
  kind: "terminal";
  body: t.Statement[];
  terminal: t.Statement;
  node?: t.SwitchCase;
}

/** 线性转移型 case：`state = <const>` 后 continue / break。 */
export interface ParsedJumpCase {
  kind: "jump";
  body: t.Statement[];
  target: string;
  transitionNode: t.Expression;
  node?: t.SwitchCase;
}

/** 条件转移型 case：`if (test) state = A; else state = B`。 */
export interface ParsedBranchCase {
  kind: "branch";
  body: t.Statement[];
  test: t.Expression;
  consequent: BranchTarget;
  alternate: BranchTarget;
  node?: t.SwitchCase;
}

/** 归一化后的 switch case。 */
export type ParsedSwitchCase =
  | ParsedJumpCase
  | ParsedBranchCase
  | ParsedTerminalCase;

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

/** 根据跳转的位置，读取单条赋值表达式或“赋值 + 无标签跳转”块。 */
export function readBranchExpression(
  branch: NodePath<t.Statement>,
  mode: "assignment" | "jump"
) {
  if (mode === "assignment" && branch.isExpressionStatement()) {
    return { ok: true as const, expression: branch.node.expression };
  }

  if (branch.isBlockStatement()) {
    const [assignment, jump] = branch.node.body;
    const length = mode === "assignment" ? 1 : 2;
    if (
      branch.node.body.length === length &&
      t.isExpressionStatement(assignment)
    ) {
      if (mode === "assignment") {
        return { ok: true as const, expression: assignment.expression };
      }
      if (t.isContinueStatement(jump) || t.isBreakStatement(jump)) {
        if (jump.label) {
          return { ok: false as const, code: "labeled-jump" as const };
        }
        return { ok: true as const, expression: assignment.expression };
      }
    }
  }

  return { ok: false as const, code: "unsupported-branch" as const };
}
