import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

const GLOBAL_OBJECT_NAMES = new Set(["globalThis", "window", "self", "global"]);

/** Resolve an assignment violation targeting the given binding. */
export const violationAssignmentForBinding: (
  violation: NodePath,
  binding: Binding
) => NodePath<t.AssignmentExpression> | null = (violation, binding) => {
  if (!violation.isAssignmentExpression()) {
    return null;
  }
  const name = binding.identifier?.name;
  if (
    !name ||
    !Object.hasOwn(t.getBindingIdentifiers(violation.node.left), name)
  ) {
    return null;
  }
  return violation;
};

function unwrapExpression(node: t.Node | null | undefined = null) {
  let current = node;
  while (current && t.isParenthesizedExpression(current)) {
    current = current.expression ?? null;
  }
  return current;
}

interface GlobalAliasLookup {
  scope: Scope;
  isTopLevelThis: () => boolean;
}

function isTopLevelThisPath(path: NodePath) {
  let current = path.getFunctionParent();
  while (current && current.isArrowFunctionExpression()) {
    current = current.parentPath?.getFunctionParent() ?? null;
  }
  return current == null;
}

function isTopLevelThisScope(scope: Scope) {
  let current: NodePath | null = scope.path;
  while (current) {
    if (current.isFunction() && !current.isArrowFunctionExpression()) {
      return false;
    }
    current = current.parentPath;
  }
  return true;
}

function lookupForPath(path: NodePath) {
  return { scope: path.scope, isTopLevelThis: () => isTopLevelThisPath(path) };
}

function lookupForScope(scope: Scope) {
  return {
    scope,
    isTopLevelThis: () => isTopLevelThisScope(scope),
  };
}

interface AliasValue {
  node: t.Node;
  path: NodePath;
}

function bindingAliasValues(binding: Binding) {
  const values: AliasValue[] = [];
  if (binding.path.isVariableDeclarator() && binding.path.node.init) {
    values.push({ node: binding.path.node.init, path: binding.path });
  }
  for (const violation of binding.constantViolations) {
    const assignment = violationAssignmentForBinding(violation, binding);
    if (assignment?.node.right) {
      values.push({ node: assignment.node.right, path: assignment });
    }
  }
  return values;
}

function isGlobalObjectExpression(
  node: t.Node | null | undefined,
  lookup: GlobalAliasLookup,
  seen: Set<Binding>
): boolean {
  const value = unwrapExpression(node);
  if (!value) {
    return false;
  }
  if (t.isIdentifier(value)) {
    if (
      GLOBAL_OBJECT_NAMES.has(value.name) &&
      !lookup.scope.getBinding(value.name)
    ) {
      return true;
    }
    const binding = lookup.scope.getBinding(value.name);
    if (!binding || seen.has(binding)) {
      return false;
    }
    seen.add(binding);
    return bindingAliasesGlobalObject(binding, seen);
  }
  if (t.isThisExpression(value)) {
    return lookup.isTopLevelThis();
  }
  if (t.isLogicalExpression(value)) {
    return (
      isGlobalObjectExpression(value.left, lookup, new Set(seen)) ||
      isGlobalObjectExpression(value.right, lookup, new Set(seen))
    );
  }
  if (t.isConditionalExpression(value)) {
    return (
      isGlobalObjectExpression(value.consequent, lookup, new Set(seen)) ||
      isGlobalObjectExpression(value.alternate, lookup, new Set(seen))
    );
  }
  if (t.isSequenceExpression(value)) {
    return isGlobalObjectExpression(value.expressions.at(-1), lookup, seen);
  }
  if (t.isAssignmentExpression(value)) {
    return isGlobalObjectExpression(value.right, lookup, seen);
  }
  if (t.isMemberExpression(value) || t.isOptionalMemberExpression(value)) {
    const property = staticMemberName(value);
    return (
      property !== null &&
      GLOBAL_OBJECT_NAMES.has(property) &&
      isGlobalObjectExpression(value.object, lookup, new Set(seen))
    );
  }
  return false;
}

function bindingAliasesGlobalObject(binding: Binding, seen: Set<Binding>) {
  for (const value of bindingAliasValues(binding)) {
    if (
      isGlobalObjectExpression(
        value.node,
        lookupForPath(value.path),
        new Set(seen)
      )
    ) {
      return true;
    }
  }
  return false;
}

/** Whether an expression refers to the host global object. */
export function isGlobalObject(node: t.Node, path: NodePath) {
  return isGlobalObjectExpression(node, lookupForPath(path), new Set());
}

/** Whether a call argument is a global-object target or a member of one. */
export function isGlobalTarget(
  node: t.Node | null | undefined,
  path: NodePath
) {
  return Boolean(
    node &&
    !t.isSpreadElement(node) &&
    (isGlobalObject(node, path) || isGlobalMemberTarget(node, path))
  );
}

/** Whether a member expression writes through the global object. */
export function isGlobalMemberTarget(node: t.Node, path: NodePath) {
  if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
    return false;
  }
  let root: t.Node = node.object;
  while (t.isMemberExpression(root) || t.isOptionalMemberExpression(root)) {
    root = root.object;
  }
  return isGlobalObject(root, path);
}

/** Static property name of a member expression, if statically known. */
export function staticMemberName(node: t.Node | null | undefined) {
  if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
    return null;
  }
  if (!node.computed && t.isIdentifier(node.property)) {
    return node.property.name;
  }
  if (node.computed && t.isStringLiteral(node.property)) {
    return node.property.value;
  }
  if (
    node.computed &&
    t.isTemplateLiteral(node.property) &&
    node.property.expressions.length === 0
  ) {
    return node.property.quasis[0]?.value?.cooked ?? null;
  }
  return null;
}

function isModuleExports(node: t.Node | null | undefined) {
  return (
    (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) &&
    staticMemberName(node) === "exports" &&
    t.isIdentifier(node.object, { name: "module" })
  );
}

/** Whether an expression refers to the CommonJS exports object. */
export function isCjsExportTarget(
  node: t.Node | null | undefined,
  scope: Scope,
  seen = new Set<Binding>()
) {
  return isCjsExportExpression(node, scope, seen);
}

const isCjsExportExpression: (
  node: t.Node | null | undefined,
  scope: Scope,
  seen?: Set<Binding>
) => boolean = (node, scope, seen = new Set()) => {
  if (!node) {
    return false;
  }
  if (t.isIdentifier(node)) {
    if (node.name === "exports") {
      return true;
    }
    if (node.name === "module") {
      return false;
    }
    const binding = scope.getBinding(node.name);
    if (!binding || seen.has(binding)) {
      return false;
    }
    seen.add(binding);
    if (
      binding.path.isVariableDeclarator() &&
      binding.path.node.init &&
      isCjsExportExpression(binding.path.node.init, binding.path.scope, seen)
    ) {
      return true;
    }
    for (const violation of binding.constantViolations) {
      const assignment = violationAssignmentForBinding(violation, binding);
      if (
        assignment?.node.right &&
        isCjsExportExpression(assignment.node.right, assignment.scope, seen)
      ) {
        return true;
      }
    }
    return false;
  }
  if (isModuleExports(node)) {
    return true;
  }
  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    return isCjsExportExpression(node.object, scope, seen);
  }
  if (t.isConditionalExpression(node)) {
    return (
      isCjsExportExpression(node.consequent, scope, seen) ||
      isCjsExportExpression(node.alternate, scope, seen)
    );
  }
  if (t.isLogicalExpression(node)) {
    return (
      isCjsExportExpression(node.left, scope, seen) ||
      isCjsExportExpression(node.right, scope, seen)
    );
  }
  if (t.isAssignmentExpression(node)) {
    return isCjsExportExpression(node.right, scope, seen);
  }
  if (t.isSequenceExpression(node)) {
    return isCjsExportExpression(node.expressions.at(-1), scope, seen);
  }
  return false;
};

function bindingAliasesReceiver(
  binding: Binding,
  name: string,
  seen: Set<Binding>
) {
  for (const value of bindingAliasValues(binding)) {
    if (
      isGlobalReceiverExpression(
        value.node,
        lookupForPath(value.path),
        name,
        new Set(seen)
      )
    ) {
      return true;
    }
  }
  return false;
}

function isGlobalReceiverExpression(
  node: t.Node | null | undefined,
  lookup: GlobalAliasLookup,
  name: string,
  seen: Set<Binding>
): boolean {
  const value = unwrapExpression(node);
  if (!value) {
    return false;
  }
  if (t.isIdentifier(value)) {
    if (value.name === name && !lookup.scope.getBinding(name)) {
      return true;
    }
    const binding = lookup.scope.getBinding(value.name);
    if (!binding || seen.has(binding)) {
      return false;
    }
    seen.add(binding);
    return bindingAliasesReceiver(binding, name, seen);
  }
  if (t.isMemberExpression(value) || t.isOptionalMemberExpression(value)) {
    return (
      staticMemberName(value) === name &&
      isGlobalObjectExpression(value.object, lookup, new Set())
    );
  }
  if (t.isLogicalExpression(value)) {
    return (
      isGlobalReceiverExpression(value.left, lookup, name, new Set(seen)) ||
      isGlobalReceiverExpression(value.right, lookup, name, new Set(seen))
    );
  }
  if (t.isConditionalExpression(value)) {
    return (
      isGlobalReceiverExpression(
        value.consequent,
        lookup,
        name,
        new Set(seen)
      ) ||
      isGlobalReceiverExpression(value.alternate, lookup, name, new Set(seen))
    );
  }
  if (t.isSequenceExpression(value)) {
    return isGlobalReceiverExpression(
      value.expressions.at(-1),
      lookup,
      name,
      seen
    );
  }
  if (t.isAssignmentExpression(value)) {
    return isGlobalReceiverExpression(value.right, lookup, name, seen);
  }
  return false;
}

/** Whether an expression is an unshadowed or aliased global object receiver. */
export const isGlobalReceiver: (
  node: t.Node | null | undefined,
  scope: Scope,
  name: string,
  seen?: Set<Binding>
) => boolean = (node, scope, name, seen = new Set()) =>
  isGlobalReceiverExpression(node, lookupForScope(scope), name, new Set(seen));
