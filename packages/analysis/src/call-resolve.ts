import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import type { CalleeIdentity } from "./call-shape.js";
import { isExpressionFunction, isFunctionNode, staticKeyOf } from "./op-ast.js";

type CallNode = t.CallExpression | t.NewExpression | t.OptionalCallExpression;

type ResolutionKind = "direct" | "iife" | "method" | "unresolved" | "dynamic";

interface FunctionCFGView {
  id: number;
}

/** 调用解析所需的函数节点 / CFG 索引。 */
export interface ResolutionContext {
  functionByNode: WeakMap<t.Node, FunctionCFGView>;
  functionIdByCfgId: Map<number, string>;
}

/** 单个调用点的解析结果。 */
export interface CallResolution {
  resolution: ResolutionKind;
  resolved: string[];
  reason: string | null;
}

/** 调用解析的唯一所有者：路径事实 → resolution / resolved / reason。 */
export function resolveCall(
  callee: CalleeIdentity | null,
  callPath: NodePath<CallNode> | null,
  context: ResolutionContext
) {
  if (!callPath?.node) {
    return unresolved("missing-call-path");
  }

  const calleePath = callPath.get("callee");

  if (!calleePath?.node) {
    return unresolved("missing-callee");
  }

  const kind =
    callee?.calleeKind ??
    (calleePath.isIdentifier()
      ? "identifier"
      : calleePath.node.type === "OptionalMemberExpression"
        ? "optional-member"
        : calleePath.isMemberExpression()
          ? "member"
          : calleePath.node.type === "Super"
            ? "super"
            : "expression");

  if (
    callee?.optional ||
    callPath.node.type === "OptionalCallExpression" ||
    calleePath.node.type === "OptionalMemberExpression"
  ) {
    return dynamic("optional-chaining");
  }

  if (isExpressionFunction(calleePath.node)) {
    return resolvedAs("iife", [calleePath.node], context);
  }

  if (kind === "identifier" && t.isIdentifier(calleePath.node)) {
    return resolveIdentifierCallee(
      // SAFETY: the enclosing `t.isIdentifier` guard narrows this callee node.
      calleePath as NodePath<t.Identifier>,
      context
    );
  }

  if (
    (kind === "member" || kind === "optional-member") &&
    (t.isMemberExpression(calleePath.node) ||
      t.isOptionalMemberExpression(calleePath.node))
  ) {
    return resolveMethodCallee(
      // SAFETY: the enclosing member-expression guards narrow this callee node.
      calleePath as NodePath<t.MemberExpression | t.OptionalMemberExpression>,
      context
    );
  }

  return unresolved("unsupported-callee");
}

function resolveIdentifierCallee(
  callee: NodePath<t.Identifier>,
  context: ResolutionContext
) {
  const { name } = callee.node;
  let binding: Binding | null = null;

  try {
    binding = callee.scope.getBinding(name) ?? null;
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

function functionNodeOfBinding(binding: Binding) {
  const bindingPath = binding.path;

  if (!bindingPath?.node) {
    return null;
  }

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

  if (bindingPath.isIdentifier()) {
    const parent = bindingPath.parentPath;

    if (
      parent?.node &&
      (t.isFunctionDeclaration(parent.node) ||
        t.isFunctionExpression(parent.node)) &&
      parent.node.id === bindingPath.node
    ) {
      return parent.node;
    }
  }

  return null;
}

function declaratorOfBinding(binding: Binding) {
  const bindingPath = binding.path;

  if (bindingPath.isVariableDeclarator()) {
    return bindingPath;
  }

  const parent = bindingPath.parentPath;

  if (bindingPath.isIdentifier() && parent?.isVariableDeclarator()) {
    return parent;
  }

  return null;
}

function describeNonFunctionBinding(binding: Binding) {
  const bindingPath = binding.path;

  if (!bindingPath?.node) {
    return "binding-without-path";
  }

  if (declaratorOfBinding(binding)) {
    return "non-function-initializer";
  }

  if (bindingPath.isIdentifier()) {
    return "parameter-or-local-binding";
  }

  return "non-function-binding";
}

function resolveMethodCallee(
  callee: NodePath<t.MemberExpression | t.OptionalMemberExpression>,
  context: ResolutionContext
) {
  const property = staticKeyOf(
    callee.node.property,
    callee.node.computed,
    "reference"
  );

  if (property == null) {
    return dynamic("computed-property");
  }

  const objectPath = callee.get("object");
  const objectExpression = objectExpressionOf(objectPath);

  if (!objectExpression) {
    return unresolved(
      objectPath?.isThisExpression() ? "this-member" : "non-literal-object"
    );
  }

  const properties = objectExpression.get("properties");
  let matched: NodePath<t.ObjectProperty | t.ObjectMethod> | null = null;
  let shadowed = false;

  for (const propertyPath of properties) {
    const propertyNode = propertyPath.node;

    if (t.isSpreadElement(propertyNode)) {
      if (matched) {
        shadowed = true;
      }

      continue;
    }

    const key = staticKeyOf(
      propertyNode.key,
      propertyNode.computed,
      "object-key"
    );

    if (key == null) {
      if (matched) {
        shadowed = true;
      }

      continue;
    }

    if (
      key === property &&
      (t.isObjectProperty(propertyNode) || t.isObjectMethod(propertyNode))
    ) {
      matched =
        // SAFETY: the `t.isObjectProperty` / `t.isObjectMethod` guard above narrows this node.
        propertyPath as NodePath<t.ObjectProperty | t.ObjectMethod>;
    }
  }

  if (!matched) {
    return unresolved("property-not-found");
  }

  if (shadowed) {
    return unresolved("dynamic-object-shape");
  }

  const matchedNode = matched.node;

  if (t.isObjectMethod(matchedNode)) {
    if (matchedNode.kind === "get" || matchedNode.kind === "set") {
      return unresolved("accessor-property");
    }

    return resolvedAs("method", [matchedNode], context);
  }

  if (t.isObjectProperty(matchedNode)) {
    const valuePath = matched.get("value");

    if (valuePath?.node && isExpressionFunction(valuePath.node)) {
      return resolvedAs("method", [valuePath.node], context);
    }

    return unresolved("non-function-property");
  }

  return unresolved("unsupported-property");
}

function objectExpressionOf(objectPath: NodePath | null) {
  if (!objectPath?.node) {
    return null;
  }

  if (objectPath.isObjectExpression()) {
    return objectPath;
  }

  if (!objectPath.isIdentifier()) {
    return null;
  }

  const { name } = objectPath.node;
  let binding: Binding | null = null;

  try {
    binding = objectPath.scope.getBinding(name) ?? null;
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

  return init?.isObjectExpression() ? init : null;
}

function hasMemberMutation(
  binding: Binding | null,
  seen = new Set<Binding>()
): boolean {
  if (!binding || seen.has(binding)) return false;
  seen.add(binding);
  for (const reference of binding.referencePaths ?? []) {
    const parent = reference.parentPath;

    if (escapesReference(reference, parent)) {
      return true;
    }

    const declarator = reference.parentPath;

    if (
      declarator?.isVariableDeclarator() &&
      declarator.node.init === reference.node &&
      declarator.node.id.type === "Identifier"
    ) {
      const alias = declarator.scope.getBinding(declarator.node.id.name);

      if (alias && alias !== binding && hasMemberMutation(alias, seen))
        return true;
    }

    if (
      !parent?.isMemberExpression() ||
      parent.node.object !== reference.node
    ) {
      continue;
    }

    const grand = parent.parentPath;

    if (grand?.isAssignmentExpression() && grand.node.left === parent.node)
      return true;
    if (grand?.isUpdateExpression()) return true;
    if (grand?.isUnaryExpression({ operator: "delete" })) return true;
  }

  return false;
}

/** 对象离开本地可证明范围的所有通道。 */
function escapesReference(
  reference: NodePath,
  parent: NodePath | null | undefined
) {
  if (!parent?.node) {
    return false;
  }

  const node = reference.node;

  if (
    (parent.isCallExpression() || parent.isNewExpression()) &&
    parent.node.arguments.includes(
      // SAFETY: reference nodes are Babel expressions or spreads.
      node as t.Expression | t.SpreadElement
    )
  ) {
    return true;
  }

  if (parent.isAssignmentExpression() && parent.node.right === node) {
    return true;
  }

  if (parent.isReturnStatement() || parent.isArrayExpression()) {
    return true;
  }

  if (parent.isObjectProperty() && parent.node.value === node) {
    return true;
  }

  return parent.isSpreadElement();
}

function resolvedAs(
  kind: ResolutionKind,
  targets: readonly t.Node[],
  context: ResolutionContext
) {
  const resolved: string[] = [];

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

  return { resolution: kind, resolved, reason: null } satisfies CallResolution;
}

function unresolved(reason: string) {
  return {
    resolution: "unresolved",
    resolved: [],
    reason,
  } satisfies CallResolution;
}

function dynamic(reason: string) {
  return {
    resolution: "dynamic",
    resolved: [],
    reason,
  } satisfies CallResolution;
}
