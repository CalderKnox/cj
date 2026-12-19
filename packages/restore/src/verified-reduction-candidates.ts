import traverseModule from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { isPureExpression } from "@cj/analysis/effect-model.js";
import {
  isDeadBinding,
  isDirectFunctionBody,
} from "@cj/analysis/references.js";

import {
  analyzeIife,
  hoistableIifeAssignment,
  hoistableIifeInitializer,
  iifeOverhead,
  inlineIifeExpression,
  isPrimitiveLiteral,
} from "./iife-reduction.js";
import { isResourceDeclaration } from "./transformer/declaration/declaration-kind.js";

const traverse = traverseModule;

/** 归约预算。 */
export interface ReductionSettings {
  maxCandidates: number;
  maxAccepted: number;
  maxRounds: number;
  minBodyBytes: number;
  minLiteralEntries: number;
  maxAttemptsInAudit: number;
}

/** 洞察证据里参与候选排序的条目。 */
export interface EvidenceEntry {
  name?: string;
  bindingKey?: string;
  accessPath?: string;
}

/** 仅用于候选排序的洞察证据子集。 */
export interface ReductionEvidence {
  candidates?: {
    unreachableFunctions?: readonly EvidenceEntry[];
    deadBindings?: readonly EvidenceEntry[];
    nonCallableCalls?: readonly EvidenceEntry[];
  };
}

/** 候选对不可观测副作用的观测分类。 */
export type UnobservableEffectClass =
  | "observed"
  | "partial"
  | "opaque"
  | "static-guard-required";

/** 归约种类 × 不可观测副作用矩阵的单行。 */
export interface ReductionEffectPolicy {
  readonly classification: UnobservableEffectClass;
  readonly staticGuard: string;
  readonly reason: string;
}

const STATIC_GUARD_REASON =
  "candidate-range-can-delete-or-rewrite-unobservable-effects";

/**
 * 归约种类 × 不可观测副作用矩阵。
 *
 * 每一类候选必须明确归类；门禁只读取该矩阵，不以 limitation 文案代替拒绝。
 * 未知种类按 `opaque` 失败关闭。
 */
export const REDUCTION_EFFECT_MATRIX: Readonly<
  Record<string, ReductionEffectPolicy>
> = Object.freeze({
  "inline-iife-expression": Object.freeze({
    classification: "static-guard-required",
    staticGuard: "range-unobservable-write",
    reason: STATIC_GUARD_REASON,
  }),
  "remove-declarator": Object.freeze({
    classification: "static-guard-required",
    staticGuard: "range-unobservable-write",
    reason: STATIC_GUARD_REASON,
  }),
  "remove-statement": Object.freeze({
    classification: "static-guard-required",
    staticGuard: "range-unobservable-write",
    reason: STATIC_GUARD_REASON,
  }),
  "stub-function-body": Object.freeze({
    classification: "static-guard-required",
    staticGuard: "range-unobservable-write",
    reason: STATIC_GUARD_REASON,
  }),
  "stub-initializer": Object.freeze({
    classification: "static-guard-required",
    staticGuard: "range-unobservable-write",
    reason: STATIC_GUARD_REASON,
  }),
  "unwrap-if-assignment": Object.freeze({
    classification: "static-guard-required",
    staticGuard: "range-unobservable-write",
    reason: STATIC_GUARD_REASON,
  }),
  "hoist-iife-initializer": Object.freeze({
    classification: "static-guard-required",
    staticGuard: "range-unobservable-write",
    reason: STATIC_GUARD_REASON,
  }),
  "hoist-iife-assignment": Object.freeze({
    classification: "static-guard-required",
    staticGuard: "range-unobservable-write",
    reason: STATIC_GUARD_REASON,
  }),
  "unwrap-iife": Object.freeze({
    classification: "static-guard-required",
    staticGuard: "range-unobservable-write",
    reason: STATIC_GUARD_REASON,
  }),
  "unwrap-iife-return": Object.freeze({
    classification: "static-guard-required",
    staticGuard: "range-unobservable-write",
    reason: STATIC_GUARD_REASON,
  }),
  "strip-initializer": Object.freeze({
    classification: "observed",
    staticGuard: "primitive-literal-only",
    reason: "primitive-literal-initializer-cannot-write-hidden-state",
  }),
  "inline-simple-functions": Object.freeze({
    classification: "partial",
    staticGuard: "internal-purity-and-argument-guards",
    reason: "whole-program-candidate-guarded-by-purity-and-argument-guards",
  }),
});

const OPAQUE_EFFECT_POLICY: ReductionEffectPolicy = Object.freeze({
  classification: "opaque",
  staticGuard: "reject-unknown-kind",
  reason: "unknown-reduction-kind-cannot-classify-unobservable-effects",
});

/** 查找候选种类的不可观测副作用分类；未知种类返回 opaque。 */
export function reductionEffectPolicy(kind: string) {
  return Object.hasOwn(REDUCTION_EFFECT_MATRIX, kind)
    ? (REDUCTION_EFFECT_MATRIX[kind] ?? OPAQUE_EFFECT_POLICY)
    : OPAQUE_EFFECT_POLICY;
}

/** 一条删除 / 桩化候选。 */
export interface ReductionCandidate {
  kind: string;
  nodeType: string;
  start: number | null;
  end: number | null;
  estimate: number;
  label?: string;
  path?: string;
  staticallyDead?: boolean;
  literalKind?: "array" | "object";
  unresolvedHiddenCall?: boolean;
  unobservableEffect?: UnobservableEffectClass;
  staticGuard?: string;
}

/**
 * 候选发现阶段：只做确定性遍历并记录候选，不做静态守卫 / 去重。
 * 输出顺序即 AST 遍历顺序，由调用方按同一顺序做验证与过滤。
 *
 * 声明候选仍有结构性排除：资源声明、解构声明、顶层死绑定和带副作用的
 * 死绑定不能进入可应用的候选集合。它们没有 verifiedReduction 的候选级
 * refusal ledger；缺少候选本身就是该 consumer 的 fail-closed 结果。
 */
export function discoverCandidates(ast: t.File, settings: ReductionSettings) {
  const candidates: ReductionCandidate[] = [];
  let callCount = 0;
  let hasResourceDeclaration = false;

  traverse(ast, {
    VariableDeclaration(path) {
      hasResourceDeclaration ||= isResourceDeclaration(path.node);
    },
    Function(path) {
      collectFunctionCandidate(path, candidates, settings);
    },
    VariableDeclarator(path) {
      const { init, id, start, end } = path.node;

      if (!init || start == null || end == null || !t.isIdentifier(id)) {
        return;
      }

      const declarationPath = path.parentPath;

      if (!declarationPath?.isVariableDeclaration()) {
        return;
      }

      if (isResourceDeclaration(declarationPath.node)) {
        return;
      }

      if (containsResourceDeclaration(path)) {
        return;
      }

      const binding = path.scope.getBinding(id.name);
      const deadBinding = isDeadBinding(binding);

      if (
        deadBinding &&
        (declarationPath.scope.path.isProgram() ||
          !isPureExpression(init, path.get("init")))
      ) {
        return;
      }

      const initLength = (init.end ?? 0) - (init.start ?? 0);

      if (deadBinding) {
        candidates.push({
          kind: "remove-declarator",
          nodeType: path.node.type,
          start,
          end,
          estimate: Math.max(0, end - start),
          label: id.name,
        });
      }

      if (
        t.isArrayExpression(init) &&
        init.elements.length >= settings.minLiteralEntries
      ) {
        candidates.push({
          kind: "stub-initializer",
          nodeType: path.node.type,
          start,
          end,
          estimate: Math.max(0, initLength - 2),
          label: id.name,
          literalKind: "array",
        });
      }

      if (
        t.isObjectExpression(init) &&
        init.properties.length >= settings.minLiteralEntries
      ) {
        candidates.push({
          kind: "stub-initializer",
          nodeType: path.node.type,
          start,
          end,
          estimate: Math.max(0, initLength - 2),
          label: id.name,
          literalKind: "object",
        });
      }

      if (isPrimitiveLiteral(init) && path.parentPath.node.kind !== "const") {
        candidates.push({
          kind: "strip-initializer",
          nodeType: path.node.type,
          start,
          end,
          estimate: Math.max(0, initLength + 3),
          label: id.name,
        });
      }

      if (hoistableIifeInitializer(path)) {
        candidates.push({
          kind: "hoist-iife-initializer",
          nodeType: path.node.type,
          start,
          end,
          estimate: Math.max(0, initLength),
          label: id.name,
        });
      }
    },
    AssignmentExpression(path) {
      const statementPath = path.parentPath;

      if (!statementPath?.isExpressionStatement()) {
        return;
      }

      if (containsResourceDeclaration(path)) {
        return;
      }

      if (!hoistableIifeAssignment(path.node)) {
        return;
      }

      const statement = statementPath.node;

      if (statement.start == null || statement.end == null) {
        return;
      }

      candidates.push({
        kind: "hoist-iife-assignment",
        nodeType: statement.type,
        start: statement.start,
        end: statement.end,
        estimate: Math.max(
          0,
          (path.node.right.end ?? 0) - (path.node.right.start ?? 0)
        ),
        label: "iife-assign",
      });
    },
    IfStatement(path) {
      if (containsResourceDeclaration(path)) {
        return;
      }

      const statement = unwrapIfAssignment(path.node);

      if (!statement) {
        return;
      }

      const { start, end } = path.node;

      if (start == null || end == null) {
        return;
      }

      candidates.push({
        kind: "unwrap-if-assignment",
        nodeType: path.node.type,
        start,
        end,
        estimate: Math.max(
          0,
          end - start - ((statement.end ?? 0) - (statement.start ?? 0))
        ),
        label: "if-assignment",
      });
    },
    ExpressionStatement(path) {
      if (containsResourceDeclaration(path)) {
        return;
      }

      const allowVar = !path.parentPath?.isProgram();
      const analysis = analyzeIife(path.node, {
        allowVar,
        allowTopLevelVar: true,
        allowTrailingReturn: true,
      });

      if (analysis) {
        candidates.push({
          kind: analysis.trailingReturn ? "unwrap-iife-return" : "unwrap-iife",
          nodeType: "ExpressionStatement",
          start: path.node.start ?? null,
          end: path.node.end ?? null,
          estimate: iifeOverhead(path.node, {
            allowVar,
            allowTopLevelVar: true,
          }),
          label: "iife",
        });

        return;
      }

      if (!path.parentPath?.isProgram()) {
        return;
      }

      if (!isRemovableTopLevelStatement(path.node)) {
        return;
      }

      if (path.node.start == null || path.node.end == null) {
        return;
      }

      candidates.push({
        kind: "remove-statement",
        nodeType: path.node.type,
        start: path.node.start,
        end: path.node.end,
        estimate: Math.max(0, path.node.end - path.node.start - 1),
        label: "top-level-statement",
      });
    },
    CallExpression(path) {
      callCount += 1;

      if (containsResourceDeclaration(path)) {
        return;
      }

      const argument = inlineIifeExpression(path.node);

      if (argument) {
        if (path.node.start == null || path.node.end == null) {
          return;
        }

        candidates.push({
          kind: "inline-iife-expression",
          nodeType: "CallExpression",
          start: path.node.start,
          end: path.node.end,
          estimate: Math.max(
            0,
            path.node.end -
              path.node.start -
              ((argument.end ?? 0) - (argument.start ?? 0))
          ),
          label: "iife-call",
        });
      }
    },
  });

  if (callCount > 0 && !hasResourceDeclaration) {
    candidates.push({
      kind: "inline-simple-functions",
      nodeType: "Program",
      start: null,
      end: null,
      path: "inline-simple-functions",
      estimate: 500,
      label: "inline",
    });
  }

  for (const candidate of candidates) {
    const policy = reductionEffectPolicy(candidate.kind);
    candidate.unobservableEffect = policy.classification;
    candidate.staticGuard = policy.staticGuard;
  }

  return candidates;
}

function collectFunctionCandidate(
  path: NodePath<t.Function>,
  candidates: ReductionCandidate[],
  settings: ReductionSettings
) {
  if (
    !path.isFunctionDeclaration() &&
    !path.isFunctionExpression() &&
    !path.isArrowFunctionExpression()
  ) {
    return;
  }

  const { body, start, end } = path.node;

  if (
    !body ||
    start == null ||
    end == null ||
    containsResourceDeclaration(path)
  ) {
    return;
  }

  const bodyLength = (body.end ?? 0) - (body.start ?? 0);

  if (
    bodyLength < settings.minBodyBytes ||
    (body.type === "BlockStatement" && body.body.length === 0)
  ) {
    return;
  }

  candidates.push({
    kind: "stub-function-body",
    nodeType: path.node.type,
    start,
    end,
    estimate: Math.max(0, bodyLength - 2),
    label: functionLabel(path.node),
    staticallyDead: isStaticallyDeadFunction(path),
  });
}

/**
 * 用洞察证据给 reduction 候选排序。证据只影响**尝试顺序**，不改变任何
 * 静态守卫或封闭运行时等价判定。
 */
export function evidenceHint(
  candidate: ReductionCandidate,
  evidence: ReductionEvidence | null
) {
  const label = candidate.label ?? null;

  if (!label || !evidence?.candidates) {
    return candidate.staticallyDead === true ? 1 : 0;
  }

  let score = candidate.staticallyDead === true ? 1 : 0;

  if (
    (evidence.candidates.unreachableFunctions ?? []).some(
      (entry) => entry.name === label
    )
  ) {
    score += 3;
  }

  if (
    (evidence.candidates.deadBindings ?? []).some(
      (entry) => entry.bindingKey === label || entry.accessPath === label
    )
  ) {
    score += 2;
  }

  if (
    (evidence.candidates.nonCallableCalls ?? []).some(
      (entry) => entry.bindingKey === label || entry.name === label
    )
  ) {
    score += 1;
  }

  return score;
}

/** 顶层仅含 IIFE 调用的表达式语句可以安全删除。 */
export function isRemovableTopLevelStatement(node: t.Statement) {
  if (!t.isExpressionStatement(node)) {
    return false;
  }

  const expression = node.expression;

  return (
    t.isCallExpression(expression) &&
    (t.isFunctionExpression(expression.callee) ||
      t.isArrowFunctionExpression(expression.callee))
  );
}

/** 把 `if (id) assignment;` 归一化为其中的赋值语句；其它形态返回 null。 */
export function unwrapIfAssignment(node: t.IfStatement) {
  if (node.alternate || !t.isIdentifier(node.test)) {
    return null;
  }

  let statement: t.Statement | undefined = node.consequent;

  if (t.isBlockStatement(statement)) {
    if (statement.body.length !== 1) {
      return null;
    }

    statement = statement.body[0];
  }

  if (
    !t.isExpressionStatement(statement) ||
    !t.isAssignmentExpression(statement.expression)
  ) {
    return null;
  }

  return statement;
}

/**
 * 与 dead-bindings 相同的静态死绑定证明：非 Program 作用域、零引用、零写入、
 * 直接函数体。Program 作用域函数可经全局名到达，不能据此证明不可达。
 */
function isStaticallyDeadFunction(path: NodePath<t.Function>) {
  if (path.isFunctionDeclaration()) {
    const { id } = path.node;

    if (!id) {
      return false;
    }

    const binding = path.scope.getBinding(id.name);

    return (
      isDeadBinding(binding) &&
      !path.scope.path.isProgram() &&
      isDirectFunctionBody(path)
    );
  }

  if (path.isFunctionExpression() || path.isArrowFunctionExpression()) {
    const declarator = path.parentPath;

    if (
      !declarator?.isVariableDeclarator() ||
      !t.isIdentifier(declarator.node.id)
    ) {
      return false;
    }

    const binding = declarator.scope.getBinding(declarator.node.id.name);

    return isDeadBinding(binding) && !declarator.scope.path.isProgram();
  }

  return false;
}

function containsResourceDeclaration(path: NodePath) {
  let ancestor: NodePath | null = path;

  while (ancestor) {
    if (
      ancestor.isVariableDeclaration() &&
      isResourceDeclaration(ancestor.node)
    ) {
      return true;
    }

    ancestor = ancestor.parentPath;
  }

  let found = false;

  path.traverse({
    VariableDeclaration(variablePath) {
      if (isResourceDeclaration(variablePath.node)) {
        found = true;
        variablePath.stop();
      }
    },
  });

  return found;
}

function functionLabel(node: t.Function) {
  if (
    (t.isFunctionDeclaration(node) || t.isFunctionExpression(node)) &&
    node.id
  ) {
    return node.id.name;
  }

  return "<anonymous>";
}
