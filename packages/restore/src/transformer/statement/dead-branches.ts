import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { dynamicScopeReason } from "@cj/core/utils/globals.js";
import { isAlive } from "@cj/core/utils/path.js";

import { recordDecision, refuse } from "../../model/stats.js";
import type { TransformStats } from "../../model/stats.js";
import { evaluateConstant } from "../expression/evaluator.js";
import { isProgramCompletionPosition } from "./completion-value.js";

const PASS = "deadBranches";
const KIND = "fold-branch";
const NODE_TYPE = "IfStatement";
const ACCEPT_CHECK = "constant-test";

/**
 * 裁决约定（C1 统一）：`check` 是守卫族，`code` 是具体拒绝码。
 * - accept：`constant-test`；
 * - 动态作用域：`dynamic-scope` + `direct-eval` / `with-statement`；
 * - 完成值：`completion-value` + `completion-value`；
 * - 提升 / 声明位置：`hoisting` + `declaration-branch` /
 *   `hoisted-binding-in-branch`；
 * - directive：`directive-prologue` + `directive-branch`。
 */
const GUARD_DYNAMIC_SCOPE = "dynamic-scope";
const GUARD_COMPLETION_VALUE = "completion-value";
const GUARD_HOISTING = "hoisting";
const GUARD_DIRECTIVE_PROLOGUE = "directive-prologue";

/**
 * 折叠常量条件分支：`if (false) { ... }` / `if (true) { ... }`。
 *
 * 只有 test 能被 `evaluateConstant` 静态求值为原始值时才处理——这同时
 * 证明 test 自身无副作用、不会抛异常。被选中 / 删除的分支按以下守卫处理：
 *
 * 1. **被选中的分支**不能是裸函数声明（sloppy 模式 Annex B 会把函数绑定
 *    提升到 var 作用域），也不能以字符串字面量开头（包成 BlockStatement
 *    后会变成 directive）。
 * 2. **被删除的分支**不能包含任何 `var` 声明或函数声明：`var` / function
 *    的提升与 Annex B 绑定在分支不执行时依然存在，删除会改变同名绑定的
 *    可观察性（`x` vs `typeof x`）。这是 fail-closed 的保守选择。
 * 3. 替换结果始终是一条语句（BlockStatement 或 EmptyStatement），因此不会
 *    把后续字符串暴露成 directive。
 *
 * 守卫：`constant-test-no-hoisting`。
 */
export function runDeadBranches(
  programPath: NodePath<t.Program>,
  stats: TransformStats,
  dynamic: string | null = dynamicScopeReason(programPath)
) {
  if (dynamic) {
    refuse(stats, dynamic, "meta", "动态作用域使分支折叠不可靠");
    // 整 pass 拒绝没有具体 IfStatement 可锚定，用 Program 作为稳定的
    // 合成 anchor，让裁决日志说明“为什么整个 pass 没有做任何事”。
    recordDecision(stats, {
      pass: PASS,
      kind: KIND,
      nodeType: "Program",
      start: null,
      end: null,
      path: "Program",
      ordinal: 0,
      verdict: "reject",
      check: GUARD_DYNAMIC_SCOPE,
      code: dynamic,
    });

    return;
  }

  const targets: {
    path: NodePath<t.IfStatement>;
    kept: t.Statement | null;
    ordinal: number;
    start: number | null;
    end: number | null;
  }[] = [];
  let ordinal = 0;

  programPath.traverse({
    IfStatement(path) {
      const test = evaluateConstant(path.node.test);

      if (!test.ok) {
        return;
      }

      const decisionOrdinal = ordinal++;
      const truthy = Boolean(test.value);
      const keptPath = path.get(truthy ? "consequent" : "alternate");
      const removedPath = path.get(truthy ? "alternate" : "consequent");
      const kept = keptPath?.node ?? null;
      const removed = removedPath?.node ?? null;

      // IfStatement 会把空完成值的分支结果更新为 undefined（非空）。
      // 处于脚本完成值位置时，只有能证明替换后仍产生非空完成值才折叠。
      if (isProgramCompletionPosition(path) && !completionIsNonEmpty(kept)) {
        refuse(
          stats,
          "completion-value",
          "control",
          "分支折叠会改变脚本完成值"
        );
        recordReject(
          stats,
          path,
          decisionOrdinal,
          GUARD_COMPLETION_VALUE,
          "completion-value"
        );

        return;
      }

      if (
        kept &&
        (t.isFunctionDeclaration(kept) || t.isClassDeclaration(kept))
      ) {
        refuse(stats, "declaration-branch", "control", "被选中分支是声明语句");
        recordReject(
          stats,
          path,
          decisionOrdinal,
          GUARD_HOISTING,
          "declaration-branch"
        );

        return;
      }

      if (kept && startsWithDirectiveString(kept)) {
        refuse(
          stats,
          "directive-branch",
          "control",
          "被选中分支会被提升为 directive"
        );
        recordReject(
          stats,
          path,
          decisionOrdinal,
          GUARD_DIRECTIVE_PROLOGUE,
          "directive-branch"
        );

        return;
      }

      if (removedPath?.node && removed && !isBranchRemovable(removedPath)) {
        refuse(
          stats,
          "hoisted-binding-in-branch",
          "bind",
          "被删除分支包含 var / function 提升绑定"
        );
        recordReject(
          stats,
          path,
          decisionOrdinal,
          GUARD_HOISTING,
          "hoisted-binding-in-branch"
        );

        return;
      }

      targets.push({
        path,
        kept,
        ordinal: decisionOrdinal,
        start: path.node.start ?? null,
        end: path.node.end ?? null,
      });
    },
  });

  for (const target of targets) {
    if (!isAlive(target.path)) {
      continue;
    }

    recordDecision(stats, {
      pass: PASS,
      kind: KIND,
      nodeType: NODE_TYPE,
      ...anchorFor(target.start, target.end, target.ordinal),
      ordinal: target.ordinal,
      verdict: "accept",
      check: ACCEPT_CHECK,
      code: null,
    });

    const replacement = target.kept
      ? t.isBlockStatement(target.kept)
        ? target.kept
        : t.blockStatement([target.kept])
      : t.emptyStatement();

    target.path.replaceWith(replacement);
    stats.deadBranchFold++;
  }
}

/**
 * 记录一条拒绝裁决，锚点仍是原始 IfStatement 的 span，保证与 accept
 * 使用同一种稳定身份；缺少 span 时退回到确定性的遍历序号路径。
 * `check` 是守卫族，`code` 是既有 refusal ledger 的具体拒绝码。
 */
function recordReject(
  stats: TransformStats,
  path: NodePath<t.IfStatement>,
  ordinal: number,
  check: string,
  code: string
) {
  recordDecision(stats, {
    pass: PASS,
    kind: KIND,
    nodeType: NODE_TYPE,
    ...anchorFor(path.node.start ?? null, path.node.end ?? null, ordinal),
    ordinal,
    verdict: "reject",
    check,
    code,
  });
}

function anchorFor(start: number | null, end: number | null, ordinal: number) {
  if (Number.isFinite(start) && Number.isFinite(end)) {
    return { start, end };
  }

  return { start: null, end: null, path: `IfStatement[${ordinal}]` };
}

/**
 * 结构删除 pass 的独立包装；重建流水线使用合并后的单一 pass，这里保留
 * 以便单独测试。
 */
export function foldDeadBranches(stats: TransformStats) {
  return {
    name: "rebuild-dead-branches",
    visitor: {
      Program: {
        exit(programPath: NodePath<t.Program>) {
          runDeadBranches(programPath, stats);
        },
      },
    },
  };
}

const startsWithDirectiveString: (
  statement: t.Node | null | undefined
) => boolean = (statement) => {
  if (t.isExpressionStatement(statement)) {
    return t.isStringLiteral(statement.expression);
  }

  if (t.isBlockStatement(statement)) {
    return (
      statement.body.length > 0 && startsWithDirectiveString(statement.body[0])
    );
  }

  return false;
};

/**
 * 保守判断一条语句的完成值是否必然非空。
 *
 * IfStatement 会把“空完成值”的分支结果更新为 `undefined`（仍是非空完成值），
 * 因此当它处于脚本完成值位置时，用一条空完成值的语句替换它会让列表里更早
 * 的值复活。只有表达式语句、abrupt 语句，以及以它们结尾的块才能证明安全。
 */
const completionIsNonEmpty: (
  statement: t.Node | null | undefined
) => boolean = (statement) => {
  if (!statement) {
    return false;
  }

  if (t.isExpressionStatement(statement)) {
    return true;
  }

  if (t.isThrowStatement(statement) || t.isReturnStatement(statement)) {
    return true;
  }

  // `break` / `continue` 的完成值是 empty；IfStatement 会把它更新为
  // undefined，而替换成 `{ break; }` 不会。不能在完成值位置折叠。
  if (t.isBlockStatement(statement)) {
    if (statement.body.length === 0) {
      return false;
    }

    return completionIsNonEmpty(statement.body.at(-1));
  }

  return false;
};

/** 被删除分支是否不携带任何提升到外层的绑定。 */
function isBranchRemovable(branchPath: NodePath<t.Statement>) {
  // `path.traverse()` 不会访问根节点本身：`if (false) var x = 1;`
  // 的 consequent 就是 VariableDeclaration。必须先检查根节点。
  if (branchPath.isFunctionDeclaration()) {
    return false;
  }

  if (branchPath.isVariableDeclaration() && branchPath.node.kind === "var") {
    return false;
  }

  let removable = true;

  branchPath.traverse({
    FunctionDeclaration() {
      removable = false;
    },
    VariableDeclaration(path) {
      if (path.node.kind === "var") {
        removable = false;
      }
    },
  });

  return removable;
}
