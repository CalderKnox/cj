import { isExpressionFunction, isFunctionNode, staticKeyOf } from "./op-ast.js";

/** 调用解析的唯一所有者：路径事实 → resolution / resolved / reason。 */
export function resolveCall(callee, callPath, context) {
  if (!callPath?.node) {
    return unresolved("missing-call-path");
  }

  const calleePath = callPath.get("callee");

  if (!calleePath?.node) {
    return unresolved("missing-callee");
  }

  const kind =
    callee?.calleeKind ??
    (calleePath.isIdentifier?.()
      ? "identifier"
      : calleePath.node.type === "OptionalMemberExpression"
        ? "optional-member"
        : calleePath.isMemberExpression?.()
          ? "member"
          : calleePath.node.type === "Super"
            ? "super"
            : "expression");

  if (
    callee?.optional ||
    callPath.node.type === "OptionalCallExpression" ||
    callPath.node.optional === true ||
    calleePath.node.type === "OptionalMemberExpression"
  ) {
    return dynamic("optional-chaining");
  }

  if (isExpressionFunction(calleePath.node)) {
    return resolvedAs("iife", [calleePath.node], context);
  }

  if (kind === "identifier") {
    return resolveIdentifierCallee(calleePath, context);
  }

  if (kind === "member" || kind === "optional-member") {
    return resolveMethodCallee(calleePath, context);
  }

  return unresolved("unsupported-callee");
}

function resolveIdentifierCallee(callee, context) {
  const { name } = callee.node;
  let binding = null;

  try {
    binding = callee.scope.getBinding(name);
  } catch {
    binding = null;
  }

  if (!binding) {
    return unresolved("unbound-identifier");
  }

  const target = functionNodeOfBinding(binding);

  if (target) {
    return resolvedAs("direct", [target], context);
  }

  return unresolved(describeNonFunctionBinding(binding));
}

function functionNodeOfBinding(binding) {
  const bindingPath = binding?.path;

  if (!bindingPath?.node) {
    return null;
  }

  // 被重新赋值的绑定不再是稳定的直接调用目标（`var h=f1; h=f2; h()`）。
  if (binding.constant === false) {
    return null;
  }

  if (isFunctionNode(bindingPath.node)) {
    return bindingPath.node;
  }

  const declarator = declaratorOfBinding(binding);

  if (declarator) {
    const init = declarator.get("init");

    if (init?.node && isExpressionFunction(init.node)) {
      return init.node;
    }

    return null;
  }

  if (bindingPath.isIdentifier?.()) {
    const parent = bindingPath.parentPath;

    if (
      parent?.node &&
      isFunctionNode(parent.node) &&
      parent.node.id === bindingPath.node
    ) {
      return parent.node;
    }
  }

  return null;
}

function declaratorOfBinding(binding) {
  const bindingPath = binding?.path;

  if (bindingPath?.isVariableDeclarator?.()) {
    return bindingPath;
  }

  const parent = bindingPath?.parentPath;

  if (bindingPath?.isIdentifier?.() && parent?.isVariableDeclarator?.()) {
    return parent;
  }

  return null;
}

function describeNonFunctionBinding(binding) {
  const bindingPath = binding?.path;

  if (!bindingPath?.node) {
    return "binding-without-path";
  }

  if (declaratorOfBinding(binding)) {
    return "non-function-initializer";
  }

  if (bindingPath.isIdentifier?.()) {
    return "parameter-or-local-binding";
  }

  return "non-function-binding";
}

function resolveMethodCallee(callee, context) {
  const property = staticKeyOf(
    callee.node?.property,
    callee.node?.computed,
    "reference"
  );

  if (property == null) {
    return dynamic("computed-property");
  }

  const objectPath = callee.get("object");
  const objectExpression = objectExpressionOf(objectPath);

  if (!objectExpression) {
    return unresolved(
      objectPath?.isThisExpression?.() ? "this-member" : "non-literal-object"
    );
  }

  const properties = objectExpression.get("properties");
  let matched = null;
  let shadowed = false;

  for (const propertyPath of properties) {
    const propertyNode = propertyPath.node;

    if (propertyNode.type === "SpreadElement") {
      if (matched) {
        shadowed = true;
      }

      continue;
    }

    const key = staticKeyOf(
      propertyNode?.key,
      propertyNode?.computed,
      "object-key"
    );

    if (key == null) {
      // 动态计算键可能覆盖任意属性。
      if (matched) {
        shadowed = true;
      }

      continue;
    }

    if (key === property) {
      matched = propertyPath;
    }
  }

  if (!matched) {
    return unresolved("property-not-found");
  }

  if (shadowed) {
    return unresolved("dynamic-object-shape");
  }

  const matchedNode = matched.node;

  if (matchedNode.type === "ObjectMethod") {
    if (matchedNode.kind === "get" || matchedNode.kind === "set") {
      return unresolved("accessor-property");
    }

    return resolvedAs("method", [matchedNode], context);
  }

  if (matchedNode.type === "ObjectProperty") {
    const valuePath = matched.get("value");

    if (valuePath?.node && isExpressionFunction(valuePath.node)) {
      return resolvedAs("method", [valuePath.node], context);
    }

    return unresolved("non-function-property");
  }

  return unresolved("unsupported-property");
}

function objectExpressionOf(objectPath) {
  if (!objectPath?.node) {
    return null;
  }

  if (objectPath.isObjectExpression?.()) {
    return objectPath;
  }

  if (!objectPath.isIdentifier?.()) {
    return null;
  }

  const { name } = objectPath.node;
  let binding = null;

  try {
    binding = objectPath.scope.getBinding(name);
  } catch {
    binding = null;
  }

  if (!binding || binding.constant === false) {
    return null;
  }

  if (hasMemberMutation(binding)) {
    return null;
  }

  const declarator = declaratorOfBinding(binding);

  if (!declarator) {
    return null;
  }

  const init = declarator.get("init");

  return init?.isObjectExpression?.() ? init : null;
}

function hasMemberMutation(binding, seen = new Set()) {
  if (!binding || seen.has(binding)) return false;
  seen.add(binding);
  for (const reference of binding.referencePaths ?? []) {
    const parent = reference.parentPath;

    // 对象一旦离开本地可证明范围（实参、赋值右值、return、容器），
    // 任何持有者都可能改写它的成员（`mutate(o)`、`p = o`、`[o]`）。
    if (escapesReference(reference, parent)) {
      return true;
    }

    const declarator = reference.parentPath;

    if (
      declarator?.isVariableDeclarator?.() &&
      declarator.node.init === reference.node &&
      declarator.node.id?.type === "Identifier"
    ) {
      const alias = declarator.scope.getBinding(declarator.node.id.name);

      if (alias && alias !== binding && hasMemberMutation(alias, seen))
        return true;
    }

    if (
      !parent?.isMemberExpression?.() ||
      parent.node.object !== reference.node
    ) {
      continue;
    }

    const grand = parent.parentPath;

    if (grand?.isAssignmentExpression?.() && grand.node.left === parent.node)
      return true;
    if (grand?.isUpdateExpression?.()) return true;
    if (grand?.isUnaryExpression?.({ operator: "delete" })) return true;
  }

  return false;
}

/**
 * 对象离开本地可证明范围的所有通道：调用 / 构造实参、赋值右值、return、
 * 数组与对象字面量容器、spread。任一通道都意味着别的代码可能持有并改写它。
 */
function escapesReference(reference, parent) {
  if (!parent?.node) {
    return false;
  }

  const node = reference.node;

  if (
    (parent.isCallExpression?.() || parent.isNewExpression?.()) &&
    (parent.node.arguments ?? []).includes(node)
  ) {
    return true;
  }

  if (parent.isAssignmentExpression?.() && parent.node.right === node) {
    return true;
  }

  if (parent.isReturnStatement?.() || parent.isArrayExpression?.()) {
    return true;
  }

  if (parent.isObjectProperty?.() && parent.node.value === node) {
    return true;
  }

  return Boolean(parent.isSpreadElement?.());
}

function resolvedAs(kind, targets, context) {
  const resolved = [];

  for (const target of targets) {
    const cfg = context.functionByNode.get(target);

    if (!cfg) {
      continue;
    }

    const id = context.functionIdByCfgId.get(cfg.id);

    if (id && !resolved.includes(id)) {
      resolved.push(id);
    }
  }

  if (resolved.length === 0) {
    return unresolved("unregistered-function");
  }

  return { resolution: kind, resolved, reason: null };
}

function unresolved(reason) {
  return { resolution: "unresolved", resolved: [], reason };
}

function dynamic(reason) {
  return { resolution: "dynamic", resolved: [], reason };
}
