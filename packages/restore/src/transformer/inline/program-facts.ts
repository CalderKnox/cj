import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  collectGlobalMemberWrites,
  isDynamicCallee,
  isGlobalObjectExpression,
  staticMemberName,
} from "@cj/core/utils/globals-dynamic-code.js";

/** 动态作用域证据；与 `collectGlobalTaint` 的三个布尔字段同口径。 */
export interface InlineDynamicScope {
  readonly hasDirectEval: boolean;
  readonly hasDynamicCode: boolean;
  readonly hasWith: boolean;
}

/** 单次 pass 内共享的 inline 全程序事实（动态作用域 + 全局成员写入）。 */
export interface InlineProgramFacts {
  readonly dynamicScope: InlineDynamicScope;
  readonly memberWrites: ReadonlySet<string>;
}

interface DynamicScopeState {
  hasDirectEval: boolean;
  hasDynamicCode: boolean;
  hasWith: boolean;
}

/**
 * 直接验证当前 AST 的动态作用域证据。
 *
 * 不复用进程级 Program 缓存：pipeline 会就地改写同一棵 AST，上一轮或上一
 * 个 pass 的缓存可能漏掉新出现的 eval / with / Function。判定规则复用
 * `globals-dynamic-code` 的共享辅助，与 `collectGlobalTaint` 保持一致。
 */
export function collectInlineDynamicScope(programPath: NodePath<t.Program>) {
  const state: DynamicScopeState = {
    hasDirectEval: false,
    hasDynamicCode: false,
    hasWith: false,
  };

  programPath.traverse({
    WithStatement() {
      state.hasWith = true;
    },
    ReferencedIdentifier(path) {
      const { name } = path.node;

      if (
        (name === "eval" || name === "Function") &&
        !path.scope.getBinding(name)
      ) {
        state.hasDynamicCode = true;
      }
    },
    MemberExpression(path) {
      if (isGlobalDynamicMember(path)) {
        state.hasDynamicCode = true;
      }
    },
    OptionalMemberExpression(path) {
      if (isGlobalDynamicMember(path)) {
        state.hasDynamicCode = true;
      }
    },
    NewExpression(path) {
      if (isDynamicCallee(path.node.callee, path.scope)) {
        state.hasDynamicCode = true;
      }
    },
    CallExpression(path) {
      markCallDynamicScope(path, state);
    },
    OptionalCallExpression(path) {
      markCallDynamicScope(path, state);
    },
  });

  return {
    hasDirectEval: state.hasDirectEval,
    hasDynamicCode: state.hasDynamicCode,
    hasWith: state.hasWith,
  };
}

function markCallDynamicScope(
  path: NodePath<t.CallExpression> | NodePath<t.OptionalCallExpression>,
  state: DynamicScopeState
) {
  const { callee } = path.node;

  if (
    path.isCallExpression() &&
    t.isIdentifier(callee, { name: "eval" }) &&
    !path.scope.getBinding("eval")
  ) {
    state.hasDirectEval = true;
  }

  if (isDynamicCallee(callee, path.scope)) {
    state.hasDynamicCode = true;
  }
}

function isGlobalDynamicMember(
  path: NodePath<t.MemberExpression | t.OptionalMemberExpression>
) {
  const name = staticMemberName(path.node);

  return (
    (name === "eval" || name === "Function") &&
    isGlobalObjectExpression(path.node.object, path.scope)
  );
}

/** 一次收集动态作用域与全局成员写入；不读取任何跨调用缓存。 */
export function collectInlineProgramFacts(programPath: NodePath<t.Program>) {
  const facts: InlineProgramFacts = {
    dynamicScope: collectInlineDynamicScope(programPath),
    memberWrites: collectGlobalMemberWrites(programPath),
  };

  return facts;
}

/** 按 pass 实例持有的惰性事实缓存；Program 变化时自动重建。 */
export function createInlineFactsCache() {
  let programNode: t.Program | null = null;
  let facts: InlineProgramFacts | null = null;

  return {
    reset() {
      programNode = null;
      facts = null;
    },
    factsFor(programPath: NodePath<t.Program>) {
      if (facts === null || programNode !== programPath.node) {
        facts = collectInlineProgramFacts(programPath);
        programNode = programPath.node;
      }

      return facts;
    },
  };
}

/** 把 NodePath 解析到 Program；无法证明时返回 null（调用方 fail-closed）。 */
export const programPathOf: (
  path: NodePath | null | undefined
) => NodePath<t.Program> | null = (path) => {
  const programPath = path?.scope?.getProgramParent?.()?.path;

  return programPath?.isProgram() ? programPath : null;
};

/** 复用调用方提供的 pass 事实；没有时按当前 AST 重新收集。 */
export function inlineFactsFor(
  programPath: NodePath<t.Program> | null | undefined,
  facts?: InlineProgramFacts
) {
  if (facts) {
    return facts;
  }

  return programPath ? collectInlineProgramFacts(programPath) : null;
}

/** 仅 direct eval / with（与核心 `dynamicScopeReason` 同口径）。 */
export function directOrWithScopeReason(dynamic: InlineDynamicScope) {
  if (dynamic.hasDirectEval) {
    return "direct-eval";
  }

  if (dynamic.hasWith) {
    return "with-statement";
  }

  return null;
}

/** inline 的保守动态作用域拒绝码：同时覆盖 eval / Function 动态代码。 */
export function inlineDynamicScopeReason(dynamic: InlineDynamicScope) {
  if (dynamic.hasDirectEval) {
    return "direct-eval";
  }

  if (dynamic.hasDynamicCode) {
    return "function-constructor";
  }

  if (dynamic.hasWith) {
    return "with-statement";
  }

  return null;
}
