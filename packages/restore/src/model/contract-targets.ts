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

/** Whether an expression refers to the host global object. */
export function isGlobalObject(node: t.Node, path: NodePath) {
  if (t.isIdentifier(node)) {
    return (
      GLOBAL_OBJECT_NAMES.has(node.name) && !path.scope.getBinding(node.name)
    );
  }
  if (t.isThisExpression(node)) {
    let current = path.getFunctionParent();
    while (current && current.isArrowFunctionExpression()) {
      current = current.parentPath?.getFunctionParent() ?? null;
    }
    return current == null;
  }
  return false;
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

/** Whether an expression is an unshadowed or aliased global object receiver. */
export const isGlobalReceiver: (
  node: t.Node | null | undefined,
  scope: Scope,
  name: string,
  seen?: Set<Binding>
) => boolean = (node, scope, name, seen = new Set()) => {
  if (!t.isIdentifier(node)) {
    return false;
  }
  if (node.name === name) {
    return !scope.getBinding(name);
  }
  const binding = scope.getBinding(node.name);
  if (!binding || seen.has(binding) || !binding.constant) {
    return false;
  }
  seen.add(binding);
  return (
    binding.path.isVariableDeclarator() &&
    Boolean(binding.path.node.init) &&
    isGlobalReceiver(binding.path.node.init, binding.path.scope, name, seen)
  );
};
