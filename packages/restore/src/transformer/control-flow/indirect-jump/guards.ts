import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
} from "@cj/core/utils/globals.js";

import { readEntry } from "../entry-state.js";
import { getLoopSwitch, isTruthyInfiniteLoop } from "../loop-pattern.js";
import { switchKey } from "../state-key.js";
import {
  isReassignedConstBinding,
  isScriptGlobalVarBinding,
} from "../state-usage.js";
import {
  DEFAULT_BUDGETS,
  JUMP_CODES,
  JUMP_REASONS,
  UNKNOWN_STATE,
} from "./constants.js";
import { bindingKey } from "./evidence.js";
import {
  bindingHasMultipleDefinitions,
  collectStateIdentifiers,
  containsCallApplyBind,
  decodeSwitchKey,
  evalIndexExpression,
  findStateName,
  isTableIndex,
} from "./state-analysis.js";
import { bindingInit, createTableResolver } from "./table-analysis.js";
import type {
  JumpTable,
  TableAnalysisOptions,
  TableAnalysisSuccess,
  TableResolver,
} from "./table-analysis.js";

/** 候选循环节点：`while` / `for`。 */
export type LoopNode = t.WhileStatement | t.ForStatement;

/** 间接跳转的两种表形态。 */
export type JumpVariant = "selector-table" | "transition-table";

/** 调用方可覆盖的解析预算。 */
export interface JumpBudgets {
  maxStates?: number;
  maxStatements?: number;
  maxTableEntries?: number;
  maxTransitions?: number;
}

interface RequiredBudgets {
  maxStates: number;
  maxStatements: number;
  maxTableEntries: number;
  maxTransitions: number;
}

interface JumpTaint {
  hasDirectEval?: boolean;
  hasDynamicCode?: boolean;
  hasWith?: boolean;
}

/** resolver 入口接收的纯数据事实。 */
export interface JumpFacts {
  snapshotId?: string;
  taint?: JumpTaint;
  observations?: { arrayHoles?: boolean };
  budgets?: JumpBudgets;
  memberWrites?: ReadonlySet<string> | null;
}

/** 解析阶段共享的工作上下文。 */
export interface JumpContext {
  snapshotId: string;
  facts: JumpFacts;
  budgets: RequiredBudgets;
  analysisOptions: TableAnalysisOptions;
  checks: string[];
  allowedReadNodes: Set<t.Node>;
  allowedWriteNodes: Set<t.Node>;
  stateValueKeys: Set<string | null>;
  indirectReads: number;
  variant: JumpVariant | null;
  stateName: string | null;
  scope: Scope | null;
  stateBinding: Binding | null;
  selectorTable: JumpTable | null;
  selectorResolved: TableAnalysisSuccess | null;
  selectorIndex?: t.Expression;
  tableResolver: TableResolver;
  loopPath: NodePath<LoopNode>;
}

/** 纯 JSON 证据：只包含可序列化的稳定字段。 */
// oxlint-disable-next-line typescript/consistent-type-definitions -- type alias keeps the implicit JSON index signature consumed by verdict records
export type ResolverEvidence = {
  snapshotId?: string;
  stage?: string;
  code?: string;
  variant?: string;
  stateBindingKey?: string;
  tableBindingKey?: string | null;
  checks?: string[];
  entryKey?: string;
  entryProjected?: boolean;
  tableEntries?: number;
  transitionCount?: number;
};

/** 统一的 resolver 拒绝结果。 */
export interface ResolverFailure {
  ok: false;
  target: null;
  evidence: ResolverEvidence;
  reason: string;
}

interface PhaseFailure {
  ok: false;
  failure: ResolverFailure;
}

type PhaseResult<T> = PhaseFailure | ({ ok: true } & T);

/**
 * 解析阶段共享的上下文。
 *
 * 只保存纯数据与集合；NodePath / Binding 仅作为内部工作状态，不进入
 * `evidence`。
 */
export const createContext: (
  loopPath: NodePath<LoopNode>,
  facts: JumpFacts
) => JumpContext = (loopPath, facts) => {
  const budgets: RequiredBudgets = { ...DEFAULT_BUDGETS };
  const budgetKeys: (keyof RequiredBudgets)[] = [
    "maxStates",
    "maxStatements",
    "maxTableEntries",
    "maxTransitions",
  ];

  for (const key of budgetKeys) {
    const value = facts?.budgets?.[key];

    if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
      budgets[key] = value;
    }
  }

  const programPath = loopPath?.findParent((path) => path.isProgram());
  const memberWrites =
    facts?.memberWrites ??
    (programPath && programPath.isProgram()
      ? collectGlobalMemberWrites(programPath)
      : null);

  const analysisOptions: TableAnalysisOptions = {
    budgets,
    observations: facts?.observations ?? {},
    memberWrites,
    readPath: loopPath,
  };

  const context: JumpContext = {
    snapshotId:
      typeof facts?.snapshotId === "string" ? facts.snapshotId : "no-source",
    facts: facts ?? {},
    budgets,
    analysisOptions,
    checks: [],
    allowedReadNodes: new Set(),
    allowedWriteNodes: new Set(),
    stateValueKeys: new Set(),
    indirectReads: 0,
    variant: null,
    stateName: null,
    scope: null,
    stateBinding: null,
    selectorTable: null,
    selectorResolved: null,
    tableResolver: createTableResolver(analysisOptions),
    loopPath,
  };

  return context;
};

/** 构造统一的 resolver 失败结果。 */
export const fail: (
  ctx: JumpContext,
  stage: string,
  reason: string,
  code: string
) => ResolverFailure = (ctx, stage, reason, code) => ({
  ok: false,
  target: null,
  evidence: {
    snapshotId: ctx.snapshotId,
    stage,
    code,
    ...(ctx.variant == null ? {} : { variant: ctx.variant }),
    ...(ctx.stateBinding == null
      ? {}
      : { stateBindingKey: bindingKey(ctx.stateBinding) }),
    ...(ctx.tableResolver.first
      ? { tableBindingKey: ctx.tableResolver.first.bindingKey }
      : {}),
    checks: [...ctx.checks],
  },
  reason,
});

const phaseFailure: (failure: ResolverFailure) => PhaseFailure = (failure) => ({
  ok: false,
  failure,
});

/* ------------------------------ 阶段：动态作用域 ------------------------------ */

/** 直接 eval / `with` 会让静态裁决失效，必须在形状分析前拒绝。 */
export function guardDynamicScope(
  loopPath: NodePath<LoopNode>,
  facts: JumpFacts,
  ctx: JumpContext
) {
  const programPath = loopPath.findParent((path) => path.isProgram());
  const taint =
    facts.taint ??
    (programPath && programPath.isProgram()
      ? collectGlobalTaint(programPath)
      : {});

  if (taint?.hasDirectEval) {
    return phaseFailure(
      fail(
        ctx,
        "dynamic-scope",
        JUMP_REASONS.DYNAMIC_SCOPE,
        JUMP_CODES.DIRECT_EVAL
      )
    );
  }

  // `Function("...")` 与间接 eval（`(0, eval)(...)`）不会触发 hasDirectEval，
  // 但同样能动态改写表 / 状态；必须 fail-closed。
  if (taint?.hasDynamicCode) {
    return phaseFailure(
      fail(
        ctx,
        "dynamic-scope",
        JUMP_REASONS.DYNAMIC_SCOPE,
        JUMP_CODES.FUNCTION_CONSTRUCTOR
      )
    );
  }

  if (taint?.hasWith || loopPath.findParent((path) => path.isWithStatement())) {
    return phaseFailure(
      fail(
        ctx,
        "dynamic-scope",
        JUMP_REASONS.DYNAMIC_SCOPE,
        JUMP_CODES.WITH_STATEMENT
      )
    );
  }

  return null;
}

/* ------------------------------ 阶段：循环形状 ------------------------------ */

/**
 * 校验恒真无限循环并取出内部 switch。
 */
export const resolveLoopPattern: (
  loopPath: NodePath<LoopNode>,
  ctx: JumpContext
) => PhaseResult<{ switchPath: NodePath<t.SwitchStatement> }> = (
  loopPath,
  ctx
) => {
  const loop = loopPath.node;

  if (
    (!t.isWhileStatement(loop) && !t.isForStatement(loop)) ||
    !isTruthyInfiniteLoop(loop)
  ) {
    return phaseFailure(
      fail(
        ctx,
        "shape",
        JUMP_REASONS.UNSUPPORTED_STRUCTURE,
        JUMP_CODES.UNSUPPORTED_LOOP
      )
    );
  }

  const switchPath = getLoopSwitch(loopPath);

  if (!switchPath) {
    return phaseFailure(
      fail(
        ctx,
        "shape",
        JUMP_REASONS.UNSUPPORTED_STRUCTURE,
        JUMP_CODES.UNSUPPORTED_LOOP
      )
    );
  }

  ctx.checks.push("loop-infinite", "single-switch");

  return { ok: true, switchPath };
};

/* ------------------------------ 阶段：形态与状态名 ------------------------------ */

/** 识别 selector-table / transition-table 形态。 */
export const resolveVariant: (
  switchPath: NodePath<t.SwitchStatement>,
  ctx: JumpContext
) => PhaseResult<{ variant: JumpVariant; stateName: string }> = (
  switchPath,
  ctx
) => {
  const discriminant = switchPath.node.discriminant;
  let variant: JumpVariant;
  let stateName: string | null;

  if (t.isMemberExpression(discriminant) && isTableIndex(discriminant)) {
    variant = "selector-table";

    if (!t.isIdentifier(discriminant.object)) {
      return phaseFailure(
        fail(
          ctx,
          "shape",
          JUMP_REASONS.UNSUPPORTED_STRUCTURE,
          JUMP_CODES.UNSUPPORTED_SELECTOR
        )
      );
    }

    stateName = findStateName(discriminant.property, switchPath.scope);

    if (!stateName) {
      // 索引里没有可识别的状态变量时，先区分动态键（调用 / 赋值 / update）
      // 与“只是没有状态驱动”的 selector；前者必须返回稳定的 J7 code。
      const probe = evalIndexExpression(
        discriminant.property,
        null,
        UNKNOWN_STATE
      );

      if (!probe.ok && probe.code !== JUMP_CODES.NON_STATIC_INDEX) {
        return phaseFailure(fail(ctx, "case", probe.reason, probe.code));
      }

      return phaseFailure(
        fail(
          ctx,
          "shape",
          JUMP_REASONS.UNSUPPORTED_STRUCTURE,
          JUMP_CODES.UNSUPPORTED_SELECTOR
        )
      );
    }
  } else if (t.isIdentifier(discriminant)) {
    variant = "transition-table";
    stateName = discriminant.name;
  } else {
    return phaseFailure(
      fail(
        ctx,
        "shape",
        JUMP_REASONS.UNSUPPORTED_STRUCTURE,
        JUMP_CODES.UNSUPPORTED_SELECTOR
      )
    );
  }

  ctx.variant = variant;
  ctx.stateName = stateName;
  ctx.scope = switchPath.scope;

  return { ok: true, variant, stateName };
};

/* ------------------------------ 阶段：状态绑定 ------------------------------ */

/** 校验状态变量绑定与所有使用都包含在 dispatcher 内。 */
export const resolveStateBinding: (
  switchPath: NodePath<t.SwitchStatement>,
  stateName: string,
  ctx: JumpContext
) => PhaseResult<{ stateBinding: Binding }> = (switchPath, stateName, ctx) => {
  const stateBinding = switchPath.scope.getBinding(stateName);

  if (!stateBinding) {
    return phaseFailure(
      fail(ctx, "state", JUMP_REASONS.MUTABLE_BINDING, JUMP_CODES.UNBOUND_STATE)
    );
  }

  // 顶层 `var` / 函数声明是全局对象属性：`globalThis.state = ...` 会绕过
  // Babel binding 的常量性；同时被丢弃的转移赋值/声明也会暴露到全局对象。
  if (isScriptGlobalVarBinding(stateBinding)) {
    return phaseFailure(
      fail(
        ctx,
        "state",
        JUMP_REASONS.MUTABLE_BINDING,
        JUMP_CODES.GLOBAL_ALIAS_WRITE
      )
    );
  }

  if (bindingHasMultipleDefinitions(stateBinding)) {
    return phaseFailure(
      fail(
        ctx,
        "state",
        JUMP_REASONS.MULTIPLE_REACHING_DEFINITIONS,
        JUMP_CODES.MULTIPLE_DEFINITIONS
      )
    );
  }

  if (containsCallApplyBind(bindingInit(stateBinding))) {
    return phaseFailure(
      fail(
        ctx,
        "state",
        JUMP_REASONS.CALL_APPLY_BIND,
        JUMP_CODES.CALL_APPLY_BIND
      )
    );
  }

  // `const` 状态绑定的转移赋值在原程序会抛 TypeError；还原会丢弃这些赋值。
  if (isReassignedConstBinding(stateBinding)) {
    return phaseFailure(
      fail(
        ctx,
        "state",
        JUMP_REASONS.MUTABLE_BINDING,
        JUMP_CODES.STATE_BINDING_REASSIGNED
      )
    );
  }

  ctx.stateBinding = stateBinding;
  ctx.checks.push("state-bound");

  return { ok: true, stateBinding };
};

/* ------------------------------ 阶段：表与 selector ------------------------------ */

/** 解析跳转表根并校验只读 / 常量性。 */
export const resolveTableSetup: (
  switchPath: NodePath<t.SwitchStatement>,
  variant: JumpVariant,
  stateName: string,
  ctx: JumpContext
) => PhaseResult<{ selectorResolved: TableAnalysisSuccess | null }> = (
  switchPath,
  variant,
  stateName,
  ctx
) => {
  const discriminant = switchPath.node.discriminant;

  if (variant === "selector-table") {
    if (!t.isMemberExpression(discriminant)) {
      return phaseFailure(
        fail(
          ctx,
          "table",
          JUMP_REASONS.UNSUPPORTED_STRUCTURE,
          JUMP_CODES.UNBOUND_TABLE
        )
      );
    }

    const object = discriminant.object;

    if (!t.isIdentifier(object)) {
      return phaseFailure(
        fail(
          ctx,
          "table",
          JUMP_REASONS.UNSUPPORTED_STRUCTURE,
          JUMP_CODES.UNBOUND_TABLE
        )
      );
    }

    const tableBinding = switchPath.scope.getBinding(object.name);

    if (!tableBinding) {
      return phaseFailure(
        fail(
          ctx,
          "table",
          JUMP_REASONS.UNSUPPORTED_STRUCTURE,
          JUMP_CODES.UNBOUND_TABLE
        )
      );
    }

    const resolved = ctx.tableResolver.resolve(tableBinding);

    if (!resolved.ok) {
      return phaseFailure(
        fail(ctx, resolved.stage, resolved.reason, resolved.code)
      );
    }

    ctx.selectorTable = resolved.table;
    ctx.selectorResolved = resolved;

    if (t.isPrivateName(discriminant.property)) {
      return phaseFailure(
        fail(
          ctx,
          "table",
          JUMP_REASONS.UNSUPPORTED_STRUCTURE,
          JUMP_CODES.UNSUPPORTED_SELECTOR
        )
      );
    }

    ctx.selectorIndex = discriminant.property;
    collectStateIdentifiers(
      discriminant.property,
      stateName,
      ctx.allowedReadNodes
    );

    return { ok: true, selectorResolved: resolved };
  }

  ctx.allowedReadNodes.add(discriminant);

  return { ok: true, selectorResolved: null };
};

/* ------------------------------ 阶段：入口状态 ------------------------------ */

/** 解析入口状态并按表形态投影。 */
export const resolveEntry: (
  loopPath: NodePath<LoopNode>,
  ctx: JumpContext
) => PhaseResult<{ entryKey: string }> = (loopPath, ctx) => {
  const { variant, stateName, stateBinding, selectorResolved } = ctx;
  const loop = loopPath.node;

  if (stateBinding == null || stateName == null) {
    return phaseFailure(
      fail(ctx, "state", JUMP_REASONS.MUTABLE_BINDING, JUMP_CODES.UNBOUND_STATE)
    );
  }

  const entry = readEntry(loopPath, stateBinding);

  if (!entry) {
    const writesBeforeLoop = stateBinding.constantViolations.filter(
      (violation) =>
        violation.node &&
        typeof violation.node.end === "number" &&
        typeof loop.start === "number" &&
        violation.node.end <= loop.start
    );

    // 单一条件写（如 `var s; if (1) { s = 0; }`）仍然只是“入口无法证明”；
    // 只有声明初始化 + 写入、或两次以上写入才构成多到达定义。
    const declaredWithInit = bindingInit(stateBinding) == null ? 0 : 1;
    const definitionCount = writesBeforeLoop.length + declaredWithInit;

    if (writesBeforeLoop.length > 0 && definitionCount >= 2) {
      return phaseFailure(
        fail(
          ctx,
          "state",
          JUMP_REASONS.MULTIPLE_REACHING_DEFINITIONS,
          JUMP_CODES.STATE_MULTIPLE_DEFINITIONS
        )
      );
    }

    return phaseFailure(
      fail(
        ctx,
        "entry",
        JUMP_REASONS.UNINITIALIZED,
        JUMP_CODES.ENTRY_NOT_PROVABLE
      )
    );
  }

  for (const assignment of entry.assignments) {
    ctx.allowedWriteNodes.add(assignment);
  }

  let entryKey: string;

  if (variant === "selector-table") {
    const entryValue = decodeSwitchKey(entry.key);

    if (entryValue === UNKNOWN_STATE) {
      return phaseFailure(
        fail(
          ctx,
          "entry",
          JUMP_REASONS.UNINITIALIZED,
          JUMP_CODES.ENTRY_NOT_PROVABLE
        )
      );
    }

    const selectorIndex = ctx.selectorIndex;

    if (!selectorIndex || !selectorResolved) {
      return phaseFailure(
        fail(
          ctx,
          "entry",
          JUMP_REASONS.UNINITIALIZED,
          JUMP_CODES.ENTRY_NOT_PROVABLE
        )
      );
    }

    const index = evalIndexExpression(selectorIndex, stateName, entryValue);

    if (!index.ok) {
      return phaseFailure(fail(ctx, "case", index.reason, index.code));
    }

    const projected = selectorResolved.table.lookup(index.value);

    if (!projected.ok) {
      return phaseFailure(
        fail(
          ctx,
          "entry",
          JUMP_REASONS.UNINITIALIZED,
          JUMP_CODES.ENTRY_NOT_PROVABLE
        )
      );
    }

    const key = switchKey(projected.value);

    if (key == null) {
      return phaseFailure(
        fail(
          ctx,
          "entry",
          JUMP_REASONS.UNINITIALIZED,
          JUMP_CODES.ENTRY_NOT_PROVABLE
        )
      );
    }

    entryKey = key;
    ctx.stateValueKeys.add(switchKey(entryValue));
  } else {
    entryKey = entry.key;
  }

  ctx.checks.push("entry-provable");

  return { ok: true, entryKey };
};
