import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import {
  getObjectPropertyKey,
  isReadUse,
} from "../../expression/literal-lookup.js";
import {
  isPureSmallExpression,
  isPureSmallFunction,
} from "../expression-purity.js";
import {
  isIdentityCallThrough,
  isPureCallThrough,
} from "../identity-call-through.js";
import { getReturnExpressionPath } from "../return-expression.js";
import {
  CALL_LIKE_METHODS,
  EQUALITY_OPERATORS,
  IDENTITY_PROPERTIES,
  INDIRECT_REASONS,
  MUTATING_METHODS,
} from "./constants.js";
import {
  arrayIndexFromKey,
  bindingKeyOf,
  countNodes,
  rejectReference,
  staticKeyOfMember,
} from "./evidence.js";
import type { IndirectFacts } from "./facts.js";
import {
  identifierInside,
  referencesInside,
  scanThisSensitivity,
} from "./guards.js";
import type { TableRootResult } from "./table-root.js";

/**
 * 表引用分类与诊断。
 *
 * `classifyTableReferences` 负责判定表绑定是否可以安全读取；
 * `diagnosePoolFailure` 产出与 `resolvePoolMethod` 失败一致的稳定原因。
 * 两者共享同一套引用形状规则，但返回结构不同（accept / fail vs. 诊断）。
 */

type ResolvedTable = Extract<TableRootResult, { ok: true }>;

type TableMemberPath = NodePath<
  t.MemberExpression | t.OptionalMemberExpression
>;

interface TableReferenceContext {
  readonly chainBindings: ReadonlySet<string | null>;
  readonly callPath: NodePath<t.CallExpression>;
  readonly rootInitPath: NodePath;
}

/** 复用 resolver 的拒绝结果，并固定 `ok` 字面量以保持可判别。 */
function tableReject(reason: string, code: string) {
  return { ...rejectReference(reason, code), ok: false as const };
}

/**
 * 分类表绑定的全部引用：只允许只读成员读取、别名初始化、以及对纯函数
 * 值的直接调用。规则对齐 `isReadOnlyPool`，并额外拒绝身份逃逸。
 */
export function classifyTableReferences(
  chain: Binding[],
  callPath: NodePath<t.CallExpression>,
  initPath: NodePath
) {
  const context: TableReferenceContext = {
    chainBindings: new Set(chain.map((binding) => bindingKeyOf(binding))),
    callPath,
    rootInitPath: initPath,
  };

  for (const binding of chain) {
    for (const reference of binding.referencePaths ?? []) {
      const verdict = classifyTableReference(reference, context);

      if (verdict) {
        return verdict;
      }
    }
  }

  return { ok: true as const };
}

function classifyTableReference(
  reference: NodePath,
  context: TableReferenceContext
) {
  if (!reference?.node) {
    return tableReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "detached-reference");
  }

  const parent = reference.parentPath;

  if (!parent?.node) {
    return tableReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "table-escaped");
  }

  // `const U = T`：别名初始化放行（链已单独验证）。
  if (parent.isVariableDeclarator() && parent.node.init === reference.node) {
    return classifyAliasInitialization(parent, context.chainBindings);
  }

  if (
    !(parent.isMemberExpression() || parent.isOptionalMemberExpression()) ||
    parent.node.object !== reference.node
  ) {
    return tableReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "table-escaped");
  }

  if (!isReadUse(parent)) {
    return tableMutated();
  }

  const key = staticKeyOfMember(parent.node);

  if (key != null && MUTATING_METHODS.has(key)) {
    return tableMutated();
  }

  const memberParent = parent.parentPath;

  if (!memberParent?.node) {
    return tableReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "table-escaped");
  }

  return classifyMemberEscape(memberParent, parent, key, context);
}

function classifyAliasInitialization(
  parent: NodePath<t.VariableDeclarator>,
  chainBindings: ReadonlySet<string | null>
) {
  const { id } = parent.node;
  const alias = t.isIdentifier(id)
    ? parent.scope.getBinding(id.name)
    : undefined;

  if (alias && chainBindings.has(bindingKeyOf(alias))) {
    return null;
  }

  return tableReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "argument-as-value");
}

function tableMutated() {
  return {
    ok: false as const,
    reason: INDIRECT_REASONS.MUTABLE_BINDING,
    code: "table-mutated",
  };
}

function classifyMemberEscape(
  memberParent: NodePath,
  parent: TableMemberPath,
  key: string | null,
  context: TableReferenceContext
) {
  // 成员链逃逸：`T.m.call(...)` / `T.m.name` 等。
  if (
    (memberParent.isMemberExpression() ||
      memberParent.isOptionalMemberExpression()) &&
    memberParent.node.object === parent.node
  ) {
    return classifyOuterMember(memberParent);
  }

  if (memberParent.isCallExpression()) {
    return classifyCallMember(memberParent, parent, key, context);
  }

  if (memberParent.isOptionalCallExpression()) {
    return classifyOptionalCallMember(memberParent, parent);
  }

  if (
    memberParent.isNewExpression() &&
    memberParent.node.callee === parent.node
  ) {
    return {
      ok: false as const,
      reason: INDIRECT_REASONS.CALL_APPLY_BIND,
      code: "new-callee",
    };
  }

  if (
    memberParent.isTaggedTemplateExpression() &&
    memberParent.node.tag === parent.node
  ) {
    return {
      ok: false as const,
      reason: INDIRECT_REASONS.CALL_APPLY_BIND,
      code: "tagged-template",
    };
  }

  if (memberParent.isCallExpression() || memberParent.isNewExpression()) {
    return tableReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "argument-as-value");
  }

  if (memberParent.isReturnStatement()) {
    return tableReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "returned");
  }

  if (
    memberParent.isVariableDeclarator() ||
    memberParent.isAssignmentExpression()
  ) {
    return tableReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "argument-as-value");
  }

  if (memberParent.isUnaryExpression({ operator: "typeof" })) {
    return tableReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "typeof");
  }

  if (
    memberParent.isBinaryExpression() &&
    EQUALITY_OPERATORS.has(memberParent.node.operator)
  ) {
    return tableReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "identity-comparison");
  }

  return tableReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "escape");
}

function classifyOuterMember(memberParent: TableMemberPath) {
  const outer = staticKeyOfMember(memberParent.node);

  if (outer != null && CALL_LIKE_METHODS.has(outer)) {
    return {
      ok: false as const,
      reason: INDIRECT_REASONS.CALL_APPLY_BIND,
      code: outer,
    };
  }

  if (outer != null && IDENTITY_PROPERTIES.has(outer)) {
    return tableReject(INDIRECT_REASONS.IDENTITY_ESCAPE, outer);
  }

  return tableReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "property");
}

function classifyCallMember(
  memberParent: NodePath<t.CallExpression>,
  parent: TableMemberPath,
  key: string | null,
  context: TableReferenceContext
) {
  const callNode: t.CallExpression & { optional?: boolean } = memberParent.node;

  if (callNode.callee !== parent.node) {
    return tableReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "argument-as-value");
  }

  if (callNode.optional) {
    return {
      ok: false as const,
      reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      code: "optional-callee",
    };
  }

  // 当前正在解析的调用本身允许；其它调用必须是纯表方法。
  if (callResultEscapes(memberParent)) {
    return tableReject(
      INDIRECT_REASONS.IDENTITY_ESCAPE,
      "method-result-escape"
    );
  }

  if (memberParent === context.callPath) {
    return null;
  }

  if (!isPureTableCall(key, context.rootInitPath)) {
    return {
      ok: false as const,
      reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      code: "impure-table-method",
    };
  }

  return null;
}

/** 表方法调用结果继续作为被调 / 成员对象 / tag 使用时的逃逸判定。 */
function callResultEscapes(callPath: NodePath<t.CallExpression>) {
  const parent = callPath.parentPath;

  if (!parent?.node || !callPath.node) {
    return false;
  }

  const parentNode = parent.node;

  if (
    t.isMemberExpression(parentNode) ||
    t.isOptionalMemberExpression(parentNode)
  ) {
    return parentNode.object === callPath.node;
  }

  if (
    t.isCallExpression(parentNode) ||
    t.isOptionalCallExpression(parentNode) ||
    t.isNewExpression(parentNode)
  ) {
    return parentNode.callee === callPath.node;
  }

  if (t.isTaggedTemplateExpression(parentNode)) {
    return parentNode.tag === callPath.node;
  }

  return false;
}

function classifyOptionalCallMember(
  memberParent: NodePath<t.OptionalCallExpression>,
  parent: TableMemberPath
) {
  if (memberParent.node.callee === parent.node) {
    return {
      ok: false as const,
      reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      code: "optional-callee",
    };
  }

  return tableReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "argument-as-value");
}

function isPureTableCall(key: string | null, initPath: NodePath) {
  if (key == null) {
    return false;
  }

  const valuePath = tableValuePathUnchecked(initPath, key);

  if (
    !valuePath ||
    (!valuePath.isFunctionExpression() &&
      !valuePath.isArrowFunctionExpression())
  ) {
    return false;
  }

  return isPureSmallFunction(valuePath, valuePath.node);
}

/** 对象静态键池解析失败时的诊断；只用于生成稳定 reason / code。 */
export function diagnosePoolFailure(
  table: ResolvedTable,
  key: string,
  facts: IndirectFacts
) {
  const valuePath = tableValuePathUnchecked(table.initPath, key);

  if (!valuePath) {
    const diagnosis = diagnoseMissingValue(table.initPath, key);

    return (
      diagnosis ?? {
        reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
        stage: "target",
        code: "missing-table-key",
      }
    );
  }

  if (
    !valuePath.isFunctionExpression() &&
    !valuePath.isArrowFunctionExpression()
  ) {
    return {
      reason: INDIRECT_REASONS.NON_FUNCTION,
      stage: "target",
      code: "table-value-not-function",
    };
  }

  const target = diagnoseTargetBody(valuePath, table.chain, facts);

  if (target) {
    return target;
  }

  for (const binding of table.chain) {
    for (const reference of binding.referencePaths ?? []) {
      const verdict = diagnoseTableReference(reference, table.chain);

      if (verdict) {
        return verdict;
      }
    }
  }

  return {
    reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
    stage: "references",
    code: "table-not-read-only",
  };
}

/** 与 `checkFunctionTarget` 同序诊断，但只返回 reason / stage / code。 */
function diagnoseTargetBody(
  valuePath: NodePath<t.FunctionExpression | t.ArrowFunctionExpression>,
  chain: Binding[],
  facts: IndirectFacts
) {
  const node = valuePath.node;

  if (node.async || node.generator) {
    return {
      reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      stage: "target",
      code: "async-or-generator",
    };
  }

  if (!node.params.every((param) => t.isIdentifier(param))) {
    return {
      reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      stage: "target",
      code: node.params.some((param) => t.isRestElement(param))
        ? "rest-parameter"
        : "default-parameter",
    };
  }

  const paramNames = new Set<string>();

  for (const param of node.params) {
    if (!t.isIdentifier(param)) {
      return {
        reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
        stage: "target",
        code: "default-parameter",
      };
    }

    if (paramNames.has(param.name)) {
      return {
        reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
        stage: "target",
        code: "duplicate-parameter",
      };
    }

    paramNames.add(param.name);
  }

  if (node.params.length > facts.budgets.maxArguments) {
    return {
      reason: INDIRECT_REASONS.BUDGET,
      stage: "budget",
      code: "too-many-parameters",
    };
  }

  const sensitivity = scanThisSensitivity(node);

  if (sensitivity) {
    return {
      reason:
        sensitivity === "arguments"
          ? INDIRECT_REASONS.UNSUPPORTED_CALLEE
          : INDIRECT_REASONS.THIS_SENSITIVE,
      stage: "target",
      code: sensitivity,
    };
  }

  if (referencesInside(node, chain)) {
    return {
      reason: INDIRECT_REASONS.BUDGET,
      stage: "budget",
      code: "recursive",
    };
  }

  const functionId = "id" in node ? node.id : null;

  if (
    t.isIdentifier(functionId) &&
    identifierInside(node.body, functionId.name)
  ) {
    return {
      reason: INDIRECT_REASONS.BUDGET,
      stage: "budget",
      code: "recursive",
    };
  }

  const returnPath = getReturnExpressionPath(valuePath, node);

  if (!returnPath) {
    return {
      reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      stage: "target",
      code: "multi-statement-body",
    };
  }

  if (countNodes(returnPath.node) > facts.budgets.maxExpressionNodes) {
    return {
      reason: INDIRECT_REASONS.BUDGET,
      stage: "budget",
      code: "budget-exhausted",
    };
  }

  const identity = isIdentityCallThrough(returnPath, node.params);
  const pure = !identity && isPureCallThrough(returnPath, node.params);

  if (!identity && !pure && !isPureSmallExpression(returnPath)) {
    return {
      reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      stage: "target",
      code: "impure-return-expression",
    };
  }

  return null;
}

function diagnoseMissingValue(initPath: NodePath, key: string) {
  if (initPath.isObjectExpression()) {
    for (const propertyPath of initPath.get("properties")) {
      if (propertyPath.isSpreadElement()) {
        return {
          reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
          stage: "target",
          code: "spread-table-entry",
        };
      }

      if (!propertyPath.isObjectProperty()) {
        return {
          reason: INDIRECT_REASONS.GETTER_OR_PROXY,
          stage: "target",
          code: "accessor",
        };
      }
    }
  }

  if (initPath.isArrayExpression()) {
    if (initPath.node.elements.some((element) => t.isSpreadElement(element))) {
      return {
        reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
        stage: "target",
        code: "spread-table-entry",
      };
    }
  }

  return {
    reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
    stage: "target",
    code: key === "length" ? "table-value-not-function" : "missing-table-key",
  };
}

function diagnoseTableReference(reference: NodePath, chain: Binding[]) {
  const parent = reference?.parentPath;

  if (!parent?.node) {
    return diagnoseEscape("detached-reference");
  }

  if (parent.isVariableDeclarator() && parent.node.init === reference.node) {
    const { id } = parent.node;
    const alias = t.isIdentifier(id)
      ? parent.scope.getBinding(id.name)
      : undefined;

    return alias && chain.includes(alias)
      ? null
      : diagnoseEscape("argument-as-value");
  }

  if (!parent.isMemberExpression() && !parent.isOptionalMemberExpression()) {
    return diagnoseEscape("table-escaped");
  }

  if (parent.node.object !== reference.node) {
    return diagnoseEscape("table-escaped");
  }

  if (!parent.isMemberExpression() || !isReadUse(parent)) {
    return parent.isOptionalMemberExpression()
      ? {
          reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
          stage: "references",
          code: "optional-callee",
        }
      : {
          reason: INDIRECT_REASONS.MUTABLE_BINDING,
          stage: "references",
          code: "table-mutated",
        };
  }

  const key = staticKeyOfMember(parent.node);

  if (key != null && MUTATING_METHODS.has(key)) {
    return {
      reason: INDIRECT_REASONS.MUTABLE_BINDING,
      stage: "references",
      code: "table-mutated",
    };
  }

  const memberParent = parent.parentPath;

  if (!memberParent?.node) {
    return diagnoseEscape("table-escaped");
  }

  if (
    (memberParent.isMemberExpression() ||
      memberParent.isOptionalMemberExpression()) &&
    memberParent.node.object === parent.node
  ) {
    const outer = staticKeyOfMember(memberParent.node);

    if (outer != null && CALL_LIKE_METHODS.has(outer)) {
      return {
        reason: INDIRECT_REASONS.CALL_APPLY_BIND,
        stage: "references",
        code: outer,
      };
    }

    if (outer != null && IDENTITY_PROPERTIES.has(outer)) {
      return diagnoseEscape(outer);
    }

    return diagnoseEscape("property");
  }

  if (memberParent.isCallExpression()) {
    if (memberParent.node.callee !== parent.node) {
      return diagnoseEscape("argument-as-value");
    }

    return callResultEscapes(memberParent)
      ? diagnoseEscape("method-result-escape")
      : null;
  }

  if (memberParent.isOptionalCallExpression()) {
    return memberParent.node.callee === parent.node
      ? {
          reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
          stage: "references",
          code: "optional-callee",
        }
      : diagnoseEscape("argument-as-value");
  }

  if (
    memberParent.isNewExpression() &&
    memberParent.node.callee === parent.node
  ) {
    return {
      reason: INDIRECT_REASONS.CALL_APPLY_BIND,
      stage: "references",
      code: "new-callee",
    };
  }

  if (memberParent.isNewExpression()) {
    return diagnoseEscape("argument-as-value");
  }

  if (
    memberParent.isTaggedTemplateExpression() &&
    memberParent.node.tag === parent.node
  ) {
    return {
      reason: INDIRECT_REASONS.CALL_APPLY_BIND,
      stage: "references",
      code: "tagged-template",
    };
  }

  if (memberParent.isReturnStatement()) {
    return diagnoseEscape("returned");
  }

  if (
    memberParent.isVariableDeclarator() ||
    memberParent.isAssignmentExpression()
  ) {
    return diagnoseEscape("argument-as-value");
  }

  if (memberParent.isUnaryExpression({ operator: "typeof" })) {
    return diagnoseEscape("typeof");
  }

  if (
    memberParent.isBinaryExpression() &&
    EQUALITY_OPERATORS.has(memberParent.node.operator)
  ) {
    return diagnoseEscape("identity-comparison");
  }

  return diagnoseEscape("escape");
}

function diagnoseEscape(code: string) {
  return {
    reason: INDIRECT_REASONS.IDENTITY_ESCAPE,
    stage: "references",
    code,
  };
}

/** One successful table-value lookup. */
export interface TableValueSuccess {
  readonly ok: true;
  readonly path: NodePath<t.Node | null>;
}

/** Stable rejection produced when a table value cannot be read. */
export interface TableValueRejection {
  readonly ok: false;
  readonly reason: string;
  readonly stage: string;
  readonly code: string;
}

/** Result of a guarded table-value lookup. */
export type TableValuePath = TableValueSuccess | TableValueRejection;

/** 从数组 / 对象字面量取目标键的值；失败返回稳定 reason / code。 */
export function tableValuePath(
  initPath: NodePath,
  key: string,
  facts: IndirectFacts
) {
  if (initPath.isArrayExpression()) {
    if (initPath.node.elements.length > facts.budgets.maxTableEntries) {
      return {
        ok: false as const,
        reason: INDIRECT_REASONS.BUDGET,
        stage: "budget",
        code: "budget-exhausted",
      };
    }
  }

  if (initPath.isObjectExpression()) {
    if (initPath.node.properties.length > facts.budgets.maxTableEntries) {
      return {
        ok: false as const,
        reason: INDIRECT_REASONS.BUDGET,
        stage: "budget",
        code: "budget-exhausted",
      };
    }
  }

  const path = tableValuePathUnchecked(initPath, key);

  if (!path) {
    return diagnoseMissingValue(initPath, key);
  }

  const success: TableValuePath = { ok: true, path };

  return success;
}

/** 不做预算检查的取值；对象重复键按字面量语义取最后一个。 */
function tableValuePathUnchecked(initPath: NodePath, key: string) {
  if (initPath.isArrayExpression()) {
    const { elements } = initPath.node;

    if (elements.some((element) => t.isSpreadElement(element))) {
      return null;
    }

    if (key === "length") {
      return null;
    }

    const index = arrayIndexFromKey(key);

    if (index == null || index >= elements.length) {
      return null;
    }

    const element = elements[index];

    if (element == null) {
      return null;
    }

    return initPath.get("elements")[index] ?? null;
  }

  if (initPath.isObjectExpression()) {
    let found: NodePath<t.Expression | t.PatternLike> | null = null;

    for (const propertyPath of initPath.get("properties")) {
      if (!propertyPath.isObjectProperty()) {
        return null; // getter / setter / method / spread
      }

      const propertyKey = getObjectPropertyKey(propertyPath.node);

      if (propertyKey == null || propertyKey === "__proto__") {
        return null;
      }

      if (propertyKey === key) {
        found = propertyPath.get("value");
      }
    }

    return found;
  }

  return null;
}
