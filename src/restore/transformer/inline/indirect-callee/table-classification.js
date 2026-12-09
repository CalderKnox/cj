import * as t from "@babel/types";

import {
  getObjectPropertyKey,
  isReadUse,
} from "../../expression/literal-lookup.js";
import { isPureSmallExpression } from "../expression-purity.js";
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
import {
  identifierInside,
  referencesInside,
  scanThisSensitivity,
} from "./guards.js";

/**
 * 表引用分类与诊断。
 *
 * `classifyTableReferences` 负责判定表绑定是否可以安全读取；
 * `diagnosePoolFailure` 产出与 `resolvePoolMethod` 失败一致的稳定原因。
 * 两者共享同一套引用形状规则，但返回结构不同（accept / fail vs. 诊断）。
 */

/**
 * 分类表绑定的全部引用：只允许只读成员读取、别名初始化、以及对纯函数
 * 值的直接调用。规则对齐 `isReadOnlyPool`，并额外拒绝身份逃逸。
 */
export function classifyTableReferences(chain, callPath, initPath) {
  const context = {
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

  return { ok: true };
}

function classifyTableReference(reference, context) {
  if (!reference?.node) {
    return rejectReference(
      INDIRECT_REASONS.IDENTITY_ESCAPE,
      "detached-reference"
    );
  }

  const parent = reference.parentPath;

  if (!parent?.node) {
    return rejectReference(INDIRECT_REASONS.IDENTITY_ESCAPE, "table-escaped");
  }

  // `const U = T`：别名初始化放行（链已单独验证）。
  if (isAliasInitialization(reference, parent)) {
    return classifyAliasInitialization(parent, context.chainBindings);
  }

  if (!isTableMemberReference(reference, parent)) {
    return rejectReference(INDIRECT_REASONS.IDENTITY_ESCAPE, "table-escaped");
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
    return rejectReference(INDIRECT_REASONS.IDENTITY_ESCAPE, "table-escaped");
  }

  return classifyMemberEscape(memberParent, parent, key, context);
}

function isAliasInitialization(reference, parent) {
  return parent.isVariableDeclarator() && parent.node.init === reference.node;
}

function classifyAliasInitialization(parent, chainBindings) {
  const alias = parent.scope.getBinding(parent.node.id?.name);

  if (alias && chainBindings.has(bindingKeyOf(alias))) {
    return null;
  }

  return rejectReference(INDIRECT_REASONS.IDENTITY_ESCAPE, "argument-as-value");
}

function isTableMemberReference(reference, parent) {
  return (
    (parent.isMemberExpression() || parent.isOptionalMemberExpression()) &&
    parent.node.object === reference.node
  );
}

function tableMutated() {
  return {
    ok: false,
    reason: INDIRECT_REASONS.MUTABLE_BINDING,
    code: "table-mutated",
  };
}

function classifyMemberEscape(memberParent, parent, key, context) {
  // 成员链逃逸：`T.m.call(...)` / `T.m.name` 等。
  if (isOuterMember(memberParent, parent)) {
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
      ok: false,
      reason: INDIRECT_REASONS.CALL_APPLY_BIND,
      code: "new-callee",
    };
  }

  if (
    memberParent.isTaggedTemplateExpression() &&
    memberParent.node.tag === parent.node
  ) {
    return {
      ok: false,
      reason: INDIRECT_REASONS.CALL_APPLY_BIND,
      code: "tagged-template",
    };
  }

  if (memberParent.isCallExpression() || memberParent.isNewExpression()) {
    return rejectReference(
      INDIRECT_REASONS.IDENTITY_ESCAPE,
      "argument-as-value"
    );
  }

  if (memberParent.isReturnStatement()) {
    return rejectReference(INDIRECT_REASONS.IDENTITY_ESCAPE, "returned");
  }

  if (
    memberParent.isVariableDeclarator() ||
    memberParent.isAssignmentExpression()
  ) {
    return rejectReference(
      INDIRECT_REASONS.IDENTITY_ESCAPE,
      "argument-as-value"
    );
  }

  if (memberParent.isUnaryExpression({ operator: "typeof" })) {
    return rejectReference(INDIRECT_REASONS.IDENTITY_ESCAPE, "typeof");
  }

  if (
    memberParent.isBinaryExpression() &&
    EQUALITY_OPERATORS.has(memberParent.node.operator)
  ) {
    return rejectReference(
      INDIRECT_REASONS.IDENTITY_ESCAPE,
      "identity-comparison"
    );
  }

  return rejectReference(INDIRECT_REASONS.IDENTITY_ESCAPE, "escape");
}

function isOuterMember(memberParent, parent) {
  return (
    (memberParent.isMemberExpression() ||
      memberParent.isOptionalMemberExpression()) &&
    memberParent.node.object === parent.node
  );
}

function classifyOuterMember(memberParent) {
  const outer = staticKeyOfMember(memberParent.node);

  if (outer != null && CALL_LIKE_METHODS.has(outer)) {
    return {
      ok: false,
      reason: INDIRECT_REASONS.CALL_APPLY_BIND,
      code: outer,
    };
  }

  if (outer != null && IDENTITY_PROPERTIES.has(outer)) {
    return rejectReference(INDIRECT_REASONS.IDENTITY_ESCAPE, outer);
  }

  return rejectReference(INDIRECT_REASONS.IDENTITY_ESCAPE, "property");
}

function classifyCallMember(memberParent, parent, key, context) {
  if (memberParent.node.callee !== parent.node) {
    return rejectReference(
      INDIRECT_REASONS.IDENTITY_ESCAPE,
      "argument-as-value"
    );
  }

  if (memberParent.node.optional) {
    return {
      ok: false,
      reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      code: "optional-callee",
    };
  }

  // 当前正在解析的调用本身允许；其它调用必须是纯表方法。
  if (memberParent === context.callPath) {
    return null;
  }

  if (!isPureTableCall(key, context.rootInitPath)) {
    return {
      ok: false,
      reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      code: "impure-table-method",
    };
  }

  return null;
}

function classifyOptionalCallMember(memberParent, parent) {
  if (memberParent.node.callee === parent.node) {
    return {
      ok: false,
      reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      code: "optional-callee",
    };
  }

  return rejectReference(INDIRECT_REASONS.IDENTITY_ESCAPE, "argument-as-value");
}

function isPureTableCall(key, initPath) {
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

  const returnPath = getReturnExpressionPath(valuePath, valuePath.node);

  return Boolean(returnPath && isPureSmallExpression(returnPath));
}

/** 对象静态键池解析失败时的诊断；只用于生成稳定 reason / code。 */
export function diagnosePoolFailure(table, key, facts) {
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
function diagnoseTargetBody(valuePath, chain, facts) {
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

  if (node.id && identifierInside(node.body, node.id.name)) {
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

function diagnoseMissingValue(initPath, key) {
  if (initPath.isObjectExpression()) {
    for (const propertyPath of initPath.get("properties")) {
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

function diagnoseTableReference(reference, chain) {
  const parent = reference?.parentPath;

  if (!parent?.node) {
    return diagnoseEscape("detached-reference");
  }

  if (parent.isVariableDeclarator() && parent.node.init === reference.node) {
    const alias = parent.scope.getBinding(parent.node.id?.name);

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
    return null;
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
    if (memberParent.node.callee === parent.node) {
      return null;
    }

    return diagnoseEscape("argument-as-value");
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

  return null;
}

function diagnoseEscape(code) {
  return {
    reason: INDIRECT_REASONS.IDENTITY_ESCAPE,
    stage: "references",
    code,
  };
}

/** 从数组 / 对象字面量取目标键的值；失败返回稳定 reason / code。 */
export function tableValuePath(initPath, key, facts) {
  if (initPath.isArrayExpression()) {
    if (initPath.node.elements.length > facts.budgets.maxTableEntries) {
      return {
        ok: false,
        reason: INDIRECT_REASONS.BUDGET,
        stage: "budget",
        code: "budget-exhausted",
      };
    }
  }

  if (initPath.isObjectExpression()) {
    if (initPath.node.properties.length > facts.budgets.maxTableEntries) {
      return {
        ok: false,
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

  return { ok: true, path };
}

/** 不做预算检查的取值；对象重复键按字面量语义取最后一个。 */
function tableValuePathUnchecked(initPath, key) {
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

    return initPath.get("elements")[index];
  }

  if (initPath.isObjectExpression()) {
    let found = null;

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
