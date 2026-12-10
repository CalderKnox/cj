import type { Binding, NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

import { parseIndirectCases } from "./branch-parsing.js";
import type { ParsedCases } from "./branch-parsing.js";
import { JUMP_CODES, JUMP_REASONS } from "./constants.js";
import { reconstructStatements } from "./control-flow.js";
import { bindingKey, serializeCases } from "./evidence.js";
import {
  createContext,
  fail,
  guardDynamicScope,
  resolveEntry,
  resolveLoopPattern,
  resolveStateBinding,
  resolveTableSetup,
  resolveVariant,
} from "./guards.js";
import type {
  JumpContext,
  JumpFacts,
  JumpVariant,
  LoopNode,
  ResolverEvidence,
  ResolverFailure,
} from "./guards.js";
import { checkStateContainment } from "./state-analysis.js";
import type { TableAnalysisSuccess } from "./table-analysis.js";

export { JUMP_CODES, JUMP_REASONS } from "./constants.js";

/** 间接跳转解析成功时交给接入方的纯数据目标。 */
export interface IndirectJumpTarget {
  kind: "indirect-jump";
  variant: JumpVariant;
  state: {
    name: string;
    bindingKey: string;
    entryKey: string;
  };
  entryKey: string;
  tableBindingKey: string | null;
  cases: {
    list: ReturnType<typeof serializeCases>;
    hasDefault: boolean;
  };
  statements: t.Statement[];
}

/** resolver 的稳定返回面：成功目标或统一拒绝。 */
export type IndirectJumpResolution =
  | ResolverFailure
  | {
      ok: true;
      target: IndirectJumpTarget;
      evidence: ResolverEvidence;
      reason: null;
    };

interface FinalizeInput {
  loopPath: NodePath<LoopNode>;
  variant: { variant: JumpVariant; stateName: string };
  state: { stateBinding: Binding };
  table: { selectorResolved: TableAnalysisSuccess | null };
  entry: { entryKey: string };
  parsedCases: { cases: ParsedCases; transitionCount: number };
  ctx: JumpContext;
}

/**
 * 间接跳转 resolver（Phase 2 / P2-B）。
 *
 * 只做静态裁决，不做任何 AST 改写：识别
 *
 *     const J = [1, 2, 3];
 *     var state = 0;
 *     while (true) {
 *       switch (J[state]) {          // selector-table
 *         case 1: step(); state = 1; continue;
 *         ...
 *       }
 *     }
 *
 * 以及
 *
 *     const J = [1, 2, 3];
 *     var state = 0;
 *     while (true) {
 *       switch (state) {             // transition-table
 *         case 0: step(); state = J[state]; continue;
 *         ...
 *       }
 *     }
 *
 * 返回 `target.statements` 供接入方（P2-F）替换，`target.cases` 是纯数据摘要，
 * `evidence` 只包含可 JSON 序列化的字段。所有拒绝都返回稳定 reason / code。
 *
 * 接线不在本文件：现有 `analyzeDispatcher` / `analyzeArrayDispatcher` /
 * `switch-dispatcher.js` 保持不变。
 *
 * 解析本身按阶段拆分到同目录子模块；本入口只负责顺序编排：
 * 动态作用域 -> 循环形态 -> selector/state 形态 -> 状态绑定 -> 表 ->
 * 入口 -> case 解析 -> 包含性 -> 控制流重建。
 */
export const resolveIndirectJump: (
  loopPath: NodePath<LoopNode>,
  facts?: JumpFacts
) => IndirectJumpResolution = (loopPath, facts = {}) => {
  const ctx = createContext(loopPath, facts);

  if (!loopPath?.node) {
    return fail(
      ctx,
      "shape",
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.MISSING_PATH
    );
  }

  const scopeFailure = guardDynamicScope(loopPath, facts, ctx);

  if (scopeFailure) {
    return scopeFailure.failure;
  }

  const loopPattern = resolveLoopPattern(loopPath, ctx);

  if (!loopPattern.ok) {
    return loopPattern.failure;
  }

  const variant = resolveVariant(loopPattern.switchPath, ctx);

  if (!variant.ok) {
    return variant.failure;
  }

  const state = resolveStateBinding(
    loopPattern.switchPath,
    variant.stateName,
    ctx
  );

  if (!state.ok) {
    return state.failure;
  }

  const table = resolveTableSetup(
    loopPattern.switchPath,
    variant.variant,
    variant.stateName,
    ctx
  );

  if (!table.ok) {
    return table.failure;
  }

  const entry = resolveEntry(loopPath, ctx);

  if (!entry.ok) {
    return entry.failure;
  }

  const parsedCases = parseIndirectCases(loopPattern.switchPath, ctx);

  if (!parsedCases.ok) {
    return fail(ctx, parsedCases.stage, parsedCases.reason, parsedCases.code);
  }

  return finalizeResolution({
    loopPath,
    variant,
    state,
    table,
    entry,
    parsedCases,
    ctx,
  });
};

/**
 * 收尾阶段：入口投影标记、包含性检查、控制流重建与 target/evidence 组装。
 *
 * 与入口解析分开，保证 `resolveIndirectJump` 只做阶段编排。
 */
const finalizeResolution: (input: FinalizeInput) => IndirectJumpResolution = ({
  loopPath,
  variant,
  state,
  table,
  entry,
  parsedCases,
  ctx,
}) => {
  // `entryProjected` 是纯数据标记：selector-table 的入口 selector 是否落在
  // dispatcher 自己的状态值集合（入口状态 + 所有显式转移目标）之外。
  // 只有真正“只能通过表投影才知道入口”时才推出 `entry-projected`；否则
  // P2-F / P2-G 把 accept code 保持为 null。
  const entryProjected =
    variant.variant === "selector-table" &&
    !ctx.stateValueKeys.has(entry.entryKey);

  if (entryProjected) {
    ctx.checks.push("entry-projected");
  }

  if (variant.variant === "transition-table" && ctx.indirectReads === 0) {
    return fail(
      ctx,
      "shape",
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.NOT_INDIRECT
    );
  }

  ctx.checks.push("unique-table");

  const containment = checkStateContainment(
    state.stateBinding,
    loopPath.node,
    ctx.allowedReadNodes,
    ctx.allowedWriteNodes
  );

  if (!containment.ok) {
    return fail(ctx, "state", containment.reason, containment.code);
  }

  ctx.checks.push("state-contained");

  const statements = reconstructStatements(parsedCases.cases, entry.entryKey);

  if (!statements) {
    return fail(
      ctx,
      "graph",
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNSUPPORTED_GRAPH
    );
  }

  ctx.checks.push("control-flow-reconstructed");

  const resolvedTable =
    variant.variant === "selector-table"
      ? table.selectorResolved
      : ctx.tableResolver.first;

  const target: IndirectJumpTarget = {
    kind: "indirect-jump",
    variant: variant.variant,
    state: {
      name: variant.stateName,
      bindingKey: bindingKey(state.stateBinding),
      entryKey: entry.entryKey,
    },
    entryKey: entry.entryKey,
    tableBindingKey: resolvedTable?.bindingKey ?? null,
    cases: {
      list: serializeCases(parsedCases.cases),
      hasDefault: parsedCases.cases.hasDefault,
    },
    statements,
  };

  const evidence: ResolverEvidence = {
    snapshotId: ctx.snapshotId,
    stage: "resolved",
    variant: variant.variant,
    stateBindingKey: bindingKey(state.stateBinding),
    tableBindingKey: resolvedTable?.bindingKey ?? null,
    entryKey: entry.entryKey,
    entryProjected,
    tableEntries: resolvedTable?.table.size ?? 0,
    transitionCount: parsedCases.transitionCount,
    checks: [...ctx.checks],
  };

  return { ok: true, target, evidence, reason: null };
};
