import * as t from "@babel/types";

import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
} from "../../../../utils/globals.js";
import { isScriptGlobalAliasWritten } from "../../analysis/indirect-shared.js";
import { readEntry } from "../entry-state.js";
import { getLoopSwitch, isTruthyInfiniteLoop } from "../loop-pattern.js";
import { switchKey } from "../state-key.js";
import {
  DEFAULT_BUDGETS,
  JUMP_CODES,
  JUMP_REASONS,
  UNKNOWN_STATE,
} from "./constants.js";
import { bindingKey, compact } from "./evidence.js";
import {
  collectStateIdentifiers,
  decodeSwitchKey,
  evalIndexExpression,
  findStateName,
  isTableIndex,
} from "./state-analysis.js";
import { bindingInit, createTableResolver } from "./table-analysis.js";

/**
 * 解析阶段共享的上下文。
 *
 * 只保存纯数据与集合；NodePath / Binding 仅作为内部工作状态，不进入
 * `evidence`。
 */
export function createContext(loopPath, facts) {
  const budgets = { ...DEFAULT_BUDGETS };

  for (const key of Object.keys(DEFAULT_BUDGETS)) {
    const value = facts?.budgets?.[key];

    if (Number.isInteger(value) && value >= 0) {
      budgets[key] = value;
    }
  }

  const programPath = loopPath?.findParent?.((path) => path.isProgram?.());
  const memberWrites =
    facts?.memberWrites ??
    (programPath ? collectGlobalMemberWrites(programPath) : null);

  const analysisOptions = {
    budgets,
    observations: facts?.observations ?? {},
    memberWrites,
  };

  return {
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
}

/** 构造统一的 resolver 失败结果。 */
export function fail(ctx, stage, reason, code) {
  return {
    ok: false,
    target: null,
    evidence: compact({
      snapshotId: ctx.snapshotId,
      stage,
      code,
      variant: ctx.variant ?? undefined,
      stateBindingKey:
        ctx.stateBinding == null ? undefined : bindingKey(ctx.stateBinding),
      tableBindingKey: ctx.tableResolver?.first?.bindingKey,
      checks: [...ctx.checks],
    }),
    reason,
  };
}

function phaseFailure(failure) {
  return { ok: false, failure };
}

/* ------------------------------ 阶段：动态作用域 ------------------------------ */

/** 直接 eval / `with` 会让静态裁决失效，必须在形状分析前拒绝。 */
export function guardDynamicScope(loopPath, facts, ctx) {
  const programPath = loopPath.findParent((path) => path.isProgram?.());
  const taint =
    facts.taint ?? (programPath ? collectGlobalTaint(programPath) : {});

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

/** 校验恒真无限循环并取出内部 switch。 */
export function resolveLoopPattern(loopPath, ctx) {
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
}

/* ------------------------------ 阶段：形态与状态名 ------------------------------ */

/** 识别 selector-table / transition-table 形态。 */
export function resolveVariant(switchPath, ctx) {
  const discriminant = switchPath.node.discriminant;
  let variant;
  let stateName;

  if (isTableIndex(discriminant)) {
    variant = "selector-table";

    if (discriminant.optional || !t.isIdentifier(discriminant.object)) {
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
}

/* ------------------------------ 阶段：状态绑定 ------------------------------ */

/** 校验状态变量绑定与所有使用都包含在 dispatcher 内。 */
export function resolveStateBinding(switchPath, stateName, ctx) {
  const stateBinding = switchPath.scope.getBinding(stateName);

  if (!stateBinding) {
    return phaseFailure(
      fail(ctx, "state", JUMP_REASONS.MUTABLE_BINDING, JUMP_CODES.UNBOUND_STATE)
    );
  }

  // 顶层 `var` / 函数声明是全局对象属性：`globalThis.state = ...` 会绕过
  // Babel binding 的常量性，必须在包含性分析前拒绝。
  if (
    isScriptGlobalAliasWritten(stateBinding, ctx.analysisOptions.memberWrites)
  ) {
    return phaseFailure(
      fail(
        ctx,
        "state",
        JUMP_REASONS.MUTABLE_BINDING,
        JUMP_CODES.GLOBAL_ALIAS_WRITE
      )
    );
  }

  ctx.stateBinding = stateBinding;
  ctx.checks.push("state-bound");

  return { ok: true, stateBinding };
}

/* ------------------------------ 阶段：表与 selector ------------------------------ */

/** 解析跳转表根并校验只读 / 常量性。 */
export function resolveTableSetup(switchPath, variant, stateName, ctx) {
  const discriminant = switchPath.node.discriminant;

  if (variant === "selector-table") {
    const tableBinding = switchPath.scope.getBinding(discriminant.object.name);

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
}

/* ------------------------------ 阶段：入口状态 ------------------------------ */

/** 解析入口状态并按表形态投影。 */
export function resolveEntry(loopPath, ctx) {
  const { variant, stateName, stateBinding, selectorResolved } = ctx;
  const loop = loopPath.node;
  const entry = readEntry(loopPath, stateBinding);

  if (!entry) {
    const writesBeforeLoop = stateBinding.constantViolations.filter(
      (violation) =>
        violation.node &&
        typeof violation.node.end === "number" &&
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

  let entryKey;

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

    const index = evalIndexExpression(ctx.selectorIndex, stateName, entryValue);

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

    entryKey = switchKey(projected.value);

    if (entryKey == null) {
      return phaseFailure(
        fail(
          ctx,
          "entry",
          JUMP_REASONS.UNINITIALIZED,
          JUMP_CODES.ENTRY_NOT_PROVABLE
        )
      );
    }

    ctx.stateValueKeys.add(switchKey(entryValue));
  } else {
    entryKey = entry.key;
  }

  ctx.checks.push("entry-provable");

  return { ok: true, entryKey };
}
