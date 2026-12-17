import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";
import {
  GLOBAL_MEMBER_WILDCARD,
  isPrototypeTainted,
} from "@cj/core/utils/globals.js";
import { isScopeInside } from "@cj/core/utils/scope.js";

import { getMemberChain } from "./decoder-member-chain.js";
import {
  FORBIDDEN_MEMBER_NAMES,
  SAFE_GLOBAL_OBJECTS,
} from "./decoder-safety-constants.js";
import type {
  AllowedDecodeBindings,
  DecoderTaint,
} from "./decoder-safety-constants.js";

interface ValueProvenance {
  readonly fn: boolean;
  readonly err: boolean;
  readonly errCtor: boolean;
  readonly container?: boolean;
}

const NO_PROVENANCE: ValueProvenance = Object.freeze({
  fn: false,
  err: false,
  errCtor: false,
});

const FUNCTION_PROVENANCE: ValueProvenance = Object.freeze({
  fn: true,
  err: false,
  errCtor: false,
});

const ERROR_PROVENANCE: ValueProvenance = Object.freeze({
  fn: false,
  err: true,
  errCtor: false,
});

const ERROR_CTOR_PROVENANCE: ValueProvenance = Object.freeze({
  fn: true,
  err: false,
  errCtor: true,
});

const ERROR_CONSTRUCTORS = new Set([
  "Error",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
]);

/** ECMAScript exact-spec Math operations; transcendental/approx ops excluded. */
export const DETERMINISTIC_MATH_MEMBERS = new Set([
  "abs",
  "ceil",
  "clz32",
  "floor",
  "fround",
  "imul",
  "max",
  "min",
  "round",
  "sign",
  "trunc",
]);

/** Locale / Intl dependent methods whose result depends on host environment. */
const LOCALE_SENSITIVE_MEMBERS = new Set([
  "localeCompare",
  "toLocaleLowerCase",
  "toLocaleString",
  "toLocaleUpperCase",
]);

const FUNCTION_SOURCE_MEMBERS = new Set([
  "join",
  "toLocaleString",
  "toString",
  "valueOf",
]);

const MAX_PROVENANCE_DEPTH = 64;

function mergeProvenance(left: ValueProvenance, right: ValueProvenance) {
  if (left === NO_PROVENANCE) {
    return right;
  }

  if (right === NO_PROVENANCE) {
    return left;
  }

  return {
    fn: left.fn || right.fn,
    err: left.err || right.err,
    errCtor: left.errCtor || right.errCtor,
    ...(left.container || right.container ? { container: true } : {}),
  };
}

function hasProvenance(value: ValueProvenance) {
  return value.fn || value.err || value.errCtor || Boolean(value.container);
}

interface ProvenanceSeen {
  readonly bindings: Set<Binding>;
  readonly depth: number;
}

function provenanceOfIdentifier(
  node: t.Identifier,
  scope: Scope,
  seen: ProvenanceSeen
) {
  const binding = scope.getBinding(node.name);

  if (binding) {
    return provenanceOfBinding(binding, seen);
  }

  if (ERROR_CONSTRUCTORS.has(node.name)) {
    return ERROR_CTOR_PROVENANCE;
  }

  return SAFE_GLOBAL_OBJECTS.has(node.name)
    ? FUNCTION_PROVENANCE
    : NO_PROVENANCE;
}

function provenanceOfBinding(binding: Binding, seen: ProvenanceSeen) {
  if (seen.depth > MAX_PROVENANCE_DEPTH || seen.bindings.has(binding)) {
    return NO_PROVENANCE;
  }

  const nextSeen: ProvenanceSeen = {
    bindings: new Set(seen.bindings),
    depth: seen.depth + 1,
  };

  nextSeen.bindings.add(binding);

  const path = binding.path;
  let declared = NO_PROVENANCE;

  if (path.isCatchClause()) {
    declared = ERROR_PROVENANCE;
  } else if (path.isFunctionDeclaration() || path.isFunctionExpression()) {
    declared = FUNCTION_PROVENANCE;
  } else if (path.isClassDeclaration() || path.isClassExpression()) {
    const superClass = path.node.superClass;
    declared =
      superClass && provenanceOfNode(superClass, path.scope, nextSeen).errCtor
        ? ERROR_CTOR_PROVENANCE
        : FUNCTION_PROVENANCE;
  } else if (path.isVariableDeclarator() && path.node.init) {
    declared = provenanceOfNode(path.node.init, path.scope, nextSeen);
  }

  let assigned = NO_PROVENANCE;
  let hasNonFunctionWrite = false;

  for (const violation of binding.constantViolations) {
    const assignment = assignmentOfViolation(violation);

    if (
      assignment &&
      assignmentTargetContainsName(
        assignment.node.left,
        binding.identifier?.name
      )
    ) {
      const value = provenanceOfNode(
        assignment.node.right,
        assignment.scope,
        nextSeen
      );

      if (value.fn || value.err || value.errCtor) {
        assigned = mergeProvenance(assigned, value);
      } else {
        hasNonFunctionWrite = true;
      }
    } else {
      hasNonFunctionWrite = true;
    }
  }

  if (hasNonFunctionWrite) {
    return NO_PROVENANCE;
  }

  const base = mergeProvenance(declared, assigned);
  const stored = containerStoreProvenance(binding, nextSeen);

  if (!(stored.fn || stored.err || stored.errCtor)) {
    return hasProvenance(base) ? base : NO_PROVENANCE;
  }

  const result = mergeProvenance(base, stored);

  return stored.container ? asContainerProvenance(result) : result;
}

function assignmentOfViolation(violation: NodePath) {
  if (violation.isAssignmentExpression()) {
    return violation;
  }

  const parent = violation.parentPath;

  return parent?.isAssignmentExpression() && parent.node.left === violation.node
    ? parent
    : null;
}

function assignmentTargetContainsName(
  target: t.Node | null | undefined,
  name: string | undefined
) {
  if (!target || !name) {
    return false;
  }

  return Object.hasOwn(t.getBindingIdentifiers(target), name);
}

function containerStoreProvenance(binding: Binding, seen: ProvenanceSeen) {
  let result = NO_PROVENANCE;
  let sawStore = false;

  for (const reference of binding.referencePaths) {
    const parent = reference.parentPath;

    if (!parent?.node) {
      continue;
    }

    if (findMemberStoreAssignment(reference, parent)) {
      sawStore = true;
    }

    result = mergeProvenance(
      result,
      memberAssignmentStoreProvenance(reference, parent, seen)
    );

    if (hasBuiltinStoreReference(reference, parent)) {
      sawStore = true;
    }

    result = mergeProvenance(
      result,
      builtinStoreProvenance(reference, parent, seen)
    );
  }

  if (hasProvenance(result)) {
    return asContainerProvenance(result);
  }

  return sawStore ? UNKNOWN_CONTAINER_PROVENANCE : NO_PROVENANCE;
}

const UNKNOWN_CONTAINER_PROVENANCE: ValueProvenance = Object.freeze({
  fn: false,
  err: false,
  errCtor: false,
  container: true,
});

function asContainerProvenance(value: ValueProvenance) {
  if (!hasProvenance(value)) {
    return NO_PROVENANCE;
  }

  return {
    fn: value.fn,
    err: value.err,
    errCtor: value.errCtor,
    container: true,
  };
}

function findMemberStoreAssignment(reference: NodePath, parent: NodePath) {
  if (
    (!parent.isMemberExpression() && !parent.isOptionalMemberExpression()) ||
    parent.node.object !== reference.node
  ) {
    return null;
  }

  let target: NodePath = parent;

  while (target.parentPath) {
    const parentPath: NodePath = target.parentPath;

    if (
      (parentPath.isMemberExpression() ||
        parentPath.isOptionalMemberExpression()) &&
      parentPath.node.object === target.node
    ) {
      target = parentPath;
      continue;
    }

    if (
      parentPath.isArrayPattern() ||
      parentPath.isObjectPattern() ||
      parentPath.isAssignmentPattern() ||
      parentPath.isRestElement() ||
      (parentPath.isObjectProperty() && parentPath.node.value === target.node)
    ) {
      target = parentPath;
      continue;
    }

    if (
      parentPath.isAssignmentExpression() &&
      parentPath.node.left === target.node
    ) {
      return parentPath;
    }

    if (
      (parentPath.isForInStatement() || parentPath.isForOfStatement()) &&
      parentPath.node.left === target.node
    ) {
      return parentPath;
    }

    return null;
  }

  return null;
}

function memberAssignmentStoreProvenance(
  reference: NodePath,
  parent: NodePath,
  seen: ProvenanceSeen
) {
  const assignment = findMemberStoreAssignment(reference, parent);

  if (!assignment) {
    return NO_PROVENANCE;
  }

  if (assignment.isAssignmentExpression()) {
    return provenanceOfNode(assignment.node.right, assignment.scope, seen);
  }

  if (assignment.isForOfStatement()) {
    return provenanceOfNode(assignment.node.right, assignment.scope, seen);
  }

  return NO_PROVENANCE;
}

function hasBuiltinStoreReference(reference: NodePath, parent: NodePath) {
  if (parent.isMemberExpression() || parent.isOptionalMemberExpression()) {
    if (parent.node.object !== reference.node) {
      return false;
    }

    const call = parent.parentPath;
    const method = staticPropertyName(parent.node);

    return Boolean(
      call &&
      (call.isCallExpression() || call.isOptionalCallExpression()) &&
      call.node.callee === parent.node &&
      (method === "push" ||
        method === "unshift" ||
        method === "splice" ||
        method === "fill")
    );
  }

  if (
    (!parent.isCallExpression() && !parent.isOptionalCallExpression()) ||
    !parent.node.arguments.some((argument) => argument === reference.node)
  ) {
    return false;
  }

  return (
    isBuiltinStoreMethod(parent.node.callee, parent.scope, "Object", [
      "assign",
      "defineProperty",
      "defineProperties",
    ]) ||
    isBuiltinStoreMethod(parent.node.callee, parent.scope, "Reflect", [
      "set",
      "defineProperty",
    ])
  );
}

function builtinStoreProvenance(
  reference: NodePath,
  parent: NodePath,
  seen: ProvenanceSeen
) {
  if (parent.isMemberExpression() || parent.isOptionalMemberExpression()) {
    if (parent.node.object !== reference.node) {
      return NO_PROVENANCE;
    }
    const call = parent.parentPath;
    if (
      (!call?.isCallExpression() && !call?.isOptionalCallExpression()) ||
      call.node.callee !== parent.node
    ) {
      return NO_PROVENANCE;
    }
    const method = staticPropertyName(parent.node);
    if (
      method !== "push" &&
      method !== "unshift" &&
      method !== "splice" &&
      method !== "fill"
    ) {
      return NO_PROVENANCE;
    }
    return provenanceOfArguments(call.node.arguments, call.scope, seen);
  }
  if (
    (!parent.isCallExpression() && !parent.isOptionalCallExpression()) ||
    !parent.node.arguments.some((argument) => argument === reference.node)
  ) {
    return NO_PROVENANCE;
  }
  if (
    isBuiltinStoreMethod(parent.node.callee, parent.scope, "Object", ["assign"])
  ) {
    return provenanceOfArguments(
      parent.node.arguments.slice(1),
      parent.scope,
      seen
    );
  }
  if (
    isBuiltinStoreMethod(parent.node.callee, parent.scope, "Object", [
      "defineProperty",
    ])
  ) {
    return provenanceOfArguments(
      parent.node.arguments.slice(2),
      parent.scope,
      seen
    );
  }
  if (
    isBuiltinStoreMethod(parent.node.callee, parent.scope, "Object", [
      "defineProperties",
    ])
  ) {
    return provenanceOfArguments(
      parent.node.arguments.slice(1),
      parent.scope,
      seen
    );
  }
  if (
    isBuiltinStoreMethod(parent.node.callee, parent.scope, "Reflect", [
      "set",
      "defineProperty",
    ])
  ) {
    return provenanceOfArguments(
      parent.node.arguments.slice(2),
      parent.scope,
      seen
    );
  }
  return NO_PROVENANCE;
}

function isBuiltinStoreMethod(
  callee: t.Node,
  scope: Scope,
  objectName: string,
  methods: readonly string[]
) {
  if (
    (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee)) ||
    callee.computed
  ) {
    return false;
  }

  const name = staticPropertyName(callee);

  if (!name || !methods.includes(name)) {
    return false;
  }

  return (
    t.isIdentifier(callee.object, { name: objectName }) &&
    !scope.getBinding(objectName)
  );
}

function staticPropertyName(
  member: t.MemberExpression | t.OptionalMemberExpression
) {
  if (!member.computed && t.isIdentifier(member.property)) {
    return member.property.name;
  }

  if (member.computed && t.isStringLiteral(member.property)) {
    return member.property.value;
  }

  return null;
}

function provenanceOfArguments(
  args: readonly (t.Expression | t.SpreadElement | t.ArgumentPlaceholder)[],
  scope: Scope,
  seen: ProvenanceSeen
) {
  let result = NO_PROVENANCE;

  for (const argument of args) {
    const node = t.isSpreadElement(argument) ? argument.argument : argument;

    result = mergeProvenance(result, provenanceOfNode(node, scope, seen));

    if (hasProvenance(result)) {
      return result;
    }
  }

  return result;
}

const provenanceOfNode: (
  node: t.Node | null | undefined,
  scope: Scope,
  seen: ProvenanceSeen
) => ValueProvenance = (node, scope, seen) => {
  if (!node || seen.depth > MAX_PROVENANCE_DEPTH) {
    return NO_PROVENANCE;
  }

  const nextSeen: ProvenanceSeen = {
    bindings: seen.bindings,
    depth: seen.depth + 1,
  };

  if (t.isFunctionExpression(node) || t.isArrowFunctionExpression(node)) {
    return FUNCTION_PROVENANCE;
  }

  if (t.isClassExpression(node)) {
    const superClass = node.superClass;

    return superClass && provenanceOfNode(superClass, scope, nextSeen).errCtor
      ? ERROR_CTOR_PROVENANCE
      : FUNCTION_PROVENANCE;
  }

  if (t.isIdentifier(node)) {
    return provenanceOfIdentifier(node, scope, nextSeen);
  }

  if (t.isParenthesizedExpression(node)) {
    return provenanceOfNode(node.expression, scope, nextSeen);
  }

  if (t.isArrayExpression(node)) {
    let result = NO_PROVENANCE;

    for (const element of node.elements) {
      if (!element) {
        continue;
      }

      const value = t.isSpreadElement(element) ? element.argument : element;

      result = mergeProvenance(
        result,
        provenanceOfNode(value, scope, nextSeen)
      );

      if (hasProvenance(result)) {
        return asContainerProvenance(result);
      }
    }

    return NO_PROVENANCE;
  }

  if (t.isObjectExpression(node)) {
    let result = NO_PROVENANCE;

    for (const property of node.properties) {
      if (t.isSpreadElement(property)) {
        result = mergeProvenance(
          result,
          provenanceOfNode(property.argument, scope, nextSeen)
        );
      } else if (t.isObjectMethod(property)) {
        result = mergeProvenance(result, FUNCTION_PROVENANCE);
      } else if (t.isObjectProperty(property)) {
        result = mergeProvenance(
          result,
          provenanceOfNode(property.value, scope, nextSeen)
        );
      }

      if (hasProvenance(result)) {
        return asContainerProvenance(result);
      }
    }

    return NO_PROVENANCE;
  }

  if (t.isNewExpression(node)) {
    return callResultProvenance(node, scope, nextSeen);
  }

  if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
    return callResultProvenance(node, scope, nextSeen);
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const object = provenanceOfNode(node.object, scope, nextSeen);

    if (!hasProvenance(object)) {
      return NO_PROVENANCE;
    }

    if (object.container) {
      return object;
    }

    const property = staticPropertyName(node);

    if (
      property === null ||
      (node.computed && t.isIdentifier(node.property)) ||
      FUNCTION_SOURCE_MEMBERS.has(property)
    ) {
      return object;
    }

    if (isUnboundSafeGlobalRoot(node.object, scope)) {
      return object;
    }

    return NO_PROVENANCE;
  }

  if (t.isAssignmentExpression(node)) {
    return provenanceOfNode(node.right, scope, nextSeen);
  }

  if (t.isConditionalExpression(node)) {
    return mergeProvenance(
      provenanceOfNode(node.consequent, scope, nextSeen),
      provenanceOfNode(node.alternate, scope, nextSeen)
    );
  }

  if (t.isLogicalExpression(node)) {
    return mergeProvenance(
      provenanceOfNode(node.left, scope, nextSeen),
      provenanceOfNode(node.right, scope, nextSeen)
    );
  }

  if (t.isSequenceExpression(node)) {
    const last = node.expressions.at(-1);

    return provenanceOfNode(last, scope, nextSeen);
  }

  return NO_PROVENANCE;
};

function callResultProvenance(
  node: t.NewExpression | t.CallExpression | t.OptionalCallExpression,
  scope: Scope,
  seen: ProvenanceSeen
) {
  const callee = provenanceOfNode(node.callee, scope, seen);

  return callee.errCtor ? ERROR_PROVENANCE : NO_PROVENANCE;
}

function isUnboundSafeGlobalRoot(
  node: t.Node | null | undefined,
  scope: Scope
) {
  let current = node;

  while (
    t.isMemberExpression(current) ||
    t.isOptionalMemberExpression(current)
  ) {
    current = current.object;
  }

  return Boolean(
    t.isIdentifier(current) &&
    SAFE_GLOBAL_OBJECTS.has(current.name) &&
    !scope.getBinding(current.name)
  );
}

/** 表达式是否可能持有函数或 Error（含对象 / 数组存储传播）。 */
export function valueProvenance(path: NodePath<t.Node>) {
  return provenanceOfNode(path.node, path.scope, {
    bindings: new Set(),
    depth: 0,
  });
}

/** 表达式是否携带函数 / Error 来源，用于源码与 stack 观测门禁。 */
export function hasFunctionOrErrorProvenance(path: NodePath<t.Node>) {
  const value = valueProvenance(path);

  return value.fn || value.err;
}

/** 绑定值是否为函数 / 类对象（沿简单标识符别名追踪）。 */
export function isFunctionValueBinding(
  binding: Binding | null | undefined,
  seen = new Set<Binding>(),
  depth = 0
) {
  if (!binding || depth > 8 || seen.has(binding)) {
    return false;
  }

  seen.add(binding);
  const path = binding.path;

  if (
    path.isFunctionDeclaration() ||
    path.isFunctionExpression() ||
    path.isClassDeclaration() ||
    path.isClassExpression()
  ) {
    return true;
  }

  if (!path.isVariableDeclarator()) {
    return false;
  }

  const init = path.get("init");

  if (
    init?.isFunctionExpression() ||
    init?.isArrowFunctionExpression() ||
    init?.isClassExpression()
  ) {
    return true;
  }

  if (init?.isIdentifier()) {
    const target = init.scope.getBinding(init.node.name);

    return isFunctionValueBinding(target, seen, depth + 1);
  }

  return false;
}

/** 成员访问是否安全。 */
export function isSafeMember(
  path: NodePath<t.MemberExpression>,
  functionScope: Scope,
  taint: DecoderTaint,
  allowedBindings: AllowedDecodeBindings = null
) {
  const chain = getMemberChain(path);

  if (!chain) {
    return false;
  }

  for (const name of chain.names) {
    if (
      FORBIDDEN_MEMBER_NAMES.has(name) ||
      LOCALE_SENSITIVE_MEMBERS.has(name)
    ) {
      return false;
    }
  }

  const rootProvenance = valueProvenance(chain.root);

  if (
    (rootProvenance.fn || rootProvenance.err) &&
    (chain.dynamic ||
      chain.names.some((member) => FUNCTION_SOURCE_MEMBERS.has(member)))
  ) {
    return false;
  }

  const { root } = chain;

  if (root.isIdentifier()) {
    const { name } = root.node;
    const binding = root.scope.getBinding(name);

    if (binding) {
      if (
        !isScopeInside(binding.scope, functionScope) &&
        !(allowedBindings?.has(binding) ?? false)
      ) {
        return false;
      }

      return !chain.names.some((member) => isPrototypeTainted(taint, member));
    }

    if (
      !SAFE_GLOBAL_OBJECTS.has(name) ||
      taint.tainted.has(name) ||
      taint.tainted.has(GLOBAL_MEMBER_WILDCARD)
    ) {
      return false;
    }

    if (chain.dynamic) {
      return false;
    }

    if (
      chain.names.some(
        (member) =>
          taint.tainted.has(member) || taint.tainted.has(GLOBAL_MEMBER_WILDCARD)
      )
    ) {
      return false;
    }

    if (
      name === "Math" &&
      !DETERMINISTIC_MATH_MEMBERS.has(chain.names[0] ?? "")
    ) {
      return false;
    }

    return true;
  }

  return !chain.names.some((member) => isPrototypeTainted(taint, member));
}
