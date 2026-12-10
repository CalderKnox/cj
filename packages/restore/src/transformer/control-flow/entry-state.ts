import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { evaluateConstant } from "../expression/evaluator.js";
import { isStatementListParent } from "../statement/statement.js";
import { readStateAssignment } from "./state-assignment.js";
import { switchKey } from "./state-key.js";

type LoopNode = t.WhileStatement | t.ForStatement;

/** dispatcher 入口状态：稳定 key 与用于包含性校验的入口赋值节点。 */
export interface DispatcherEntry {
  key: string;
  assignments: t.Expression[];
}

/**
 * 读取 dispatcher 的入口状态：
 * - for 循环优先使用 init；
 * - 否则要求循环前一条语句是状态声明 / 赋值。
 *
 * 同时返回入口赋值节点（用于后续“状态变量只在 dispatcher 内使用”的校验）。
 */
export function readEntry(loopPath: NodePath<LoopNode>, binding: Binding) {
  const loop = loopPath.node;
  const assignments: t.Expression[] = [];

  if (t.isForStatement(loop) && loop.init) {
    return readEntryFromInit(loopPath, binding);
  }

  if (!isStatementListParent(loopPath.parentPath)) {
    return null;
  }

  const previous = loopPath.getPrevSibling();

  if (!previous || !previous.node) {
    return null;
  }

  if (previous.isVariableDeclaration()) {
    for (const declaratorPath of previous.get("declarations")) {
      if (declaratorPath.node.id !== binding.identifier) {
        continue;
      }

      if (!declaratorPath.node.init) {
        return null;
      }

      const value = evaluateConstant(declaratorPath.node.init);

      if (!value.ok) {
        return null;
      }

      const key = switchKey(value.value);

      if (key == null) {
        return null;
      }

      const entry: DispatcherEntry = { key, assignments };

      return entry;
    }

    return null;
  }

  if (previous.isExpressionStatement()) {
    const value = readStateAssignment(
      previous.node.expression,
      binding.identifier.name
    );

    if (!value) {
      return null;
    }

    if (previous.scope.getBinding(binding.identifier.name) !== binding) {
      return null;
    }

    const key = switchKey(value.value);

    if (key == null) {
      return null;
    }

    const entry: DispatcherEntry = {
      key,
      assignments: [previous.node.expression],
    };

    return entry;
  }

  return null;
}

function readEntryFromInit(loopPath: NodePath<LoopNode>, binding: Binding) {
  const loop = loopPath.node;

  if (!t.isForStatement(loop)) {
    return null;
  }

  const { init } = loop;
  const assignments: t.Expression[] = [];

  if (t.isVariableDeclaration(init)) {
    if (init.declarations.length !== 1) {
      return null;
    }

    const declarator = init.declarations[0];

    if (
      !declarator ||
      declarator.id !== binding.identifier ||
      !declarator.init
    ) {
      return null;
    }

    const value = evaluateConstant(declarator.init);

    if (!value.ok) {
      return null;
    }

    const key = switchKey(value.value);

    if (key == null) {
      return null;
    }

    const entry: DispatcherEntry = { key, assignments };

    return entry;
  }

  if (t.isAssignmentExpression(init) && init.operator === "=") {
    if (!t.isIdentifier(init.left, { name: binding.identifier.name })) {
      return null;
    }

    if (loopPath.scope.getBinding(binding.identifier.name) !== binding) {
      return null;
    }

    const value = evaluateConstant(init.right);

    if (!value.ok) {
      return null;
    }

    const key = switchKey(value.value);

    if (key == null) {
      return null;
    }

    const entry: DispatcherEntry = { key, assignments: [init] };

    return entry;
  }

  return null;
}
