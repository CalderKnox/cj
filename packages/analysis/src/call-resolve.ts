import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { collectGlobalTaint } from "@cj/core/utils/globals.js";

import type { CalleeIdentity } from "./call-shape.js";
import {
  isClassNode,
  isExpressionFunction,
  isFunctionNode,
  staticKeyOf,
} from "./op-ast.js";
import { childPath, childPaths, presentPath } from "./reference-path.js";
import type { ReferencePathInput } from "./reference-path.js";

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

  const dynamicScope = dynamicScopeReason(callPath);

  if (dynamicScope) {
    return unresolved(dynamicScope);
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

/** direct eval / Function 构造器 / with 会改写作用域或对象形状，拒绝静态目标。 */
function dynamicScopeReason(callPath: NodePath<CallNode>) {
  const programPath = callPath.findParent((path) => path.isProgram());

  if (!programPath || !t.isProgram(programPath.node)) {
    return null;
  }

  // SAFETY: the `t.isProgram()` guard above proves the resolved node is a Program.
  const programNodePath = programPath as NodePath<t.Program>;
  const taint = collectGlobalTaint(programNodePath);

  if (taint.hasDirectEval) {
    return "direct-eval";
  }

  if (taint.hasDynamicCode) {
    return "function-constructor";
  }

  if (taint.hasWith) {
    return "with-statement";
  }

  return null;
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

  if (!bindingPath?.node || binding.constant === false) {
    return null;
  }

  if (isFunctionNode(bindingPath.node)) {
    return bindingNodeOfBinding(binding, bindingPath.node);
  }

  const declarator = declaratorOfBinding(binding);

  if (declarator) {
    const init = declarator.get("init");

    if (init?.node && isExpressionFunction(init.node)) {
      return bindingNodeOfBinding(binding, init.node);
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
      return bindingNodeOfBinding(binding, parent.node);
    }
  }

  return null;
}

function bindingNodeOfBinding(binding: Binding, node: t.Node) {
  if (isAnnexBShadowCandidate(binding) && hasBlockFunctionShadow(binding)) {
    return null;
  }

  return node;
}

function isAnnexBShadowCandidate(binding: Binding) {
  const { kind } = binding;

  return kind === "var" || kind === "hoisted" || kind === "local";
}

const blockShadowCache = new WeakMap<Binding, boolean>();

/** Annex B 块级同名函数声明可能重写外层函数 / var 绑定。 */
function hasBlockFunctionShadow(binding: Binding) {
  const cached = blockShadowCache.get(binding);
  if (cached !== undefined) return cached;
  let shadowed = false;
  const declared = binding.path?.node;
  const name =
    binding.identifier?.name ??
    (declared && t.isFunctionDeclaration(declared) ? declared.id?.name : null);
  const root = binding.scope?.path;

  if (name && root?.traverse && root.node) {
    root.traverse({
      Class(path) {
        path.skip();
      },
      FunctionDeclaration(path) {
        if (path.node === declared || path.node.id?.name !== name) return;
        let ancestor: NodePath<t.Node> | null = path.parentPath;
        while (ancestor && ancestor !== root) {
          if (isFunctionNode(ancestor.node)) return;
          ancestor = ancestor.parentPath;
        }
        shadowed = true;
        path.stop();
      },
    });
  }

  blockShadowCache.set(binding, shadowed);
  return shadowed;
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

  if (isParameterOrLocal(binding)) {
    return "parameter-or-local-binding";
  }

  if (declaratorOfBinding(binding)) {
    return "non-function-initializer";
  }

  if (bindingPath.isIdentifier()) {
    return "parameter-or-local-binding";
  }

  return "non-function-binding";
}

function isParameterOrLocal(binding: Binding) {
  if (binding.kind === "param") {
    return true;
  }

  let current = binding.path;

  while (current?.node) {
    if (current.isCatchClause()) {
      return true;
    }

    if (current.isFunction() || current.isVariableDeclarator()) {
      return false;
    }

    current = current.parentPath;
  }

  return false;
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
  let unknownKey = false;

  for (const propertyPath of properties) {
    const propertyNode = propertyPath.node;

    if (t.isSpreadElement(propertyNode)) {
      unknownKey = true;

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
      unknownKey = true;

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
    return unresolved(
      unknownKey ? "dynamic-object-shape" : "property-not-found"
    );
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
    return objectLiteralMutatesReceiver(objectPath) ? null : objectPath;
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

  if (
    !binding ||
    binding.constant === false ||
    hasMemberMutation(binding) ||
    (isAnnexBShadowCandidate(binding) && hasBlockFunctionShadow(binding))
  ) {
    return null;
  }

  const declarator = declaratorOfBinding(binding);

  if (!declarator) {
    return null;
  }

  const init = declarator.get("init");

  if (!init?.isObjectExpression()) {
    return null;
  }

  return objectLiteralMutatesReceiver(init) ? null : init;
}

const mutationCache = new WeakMap<Binding, boolean>();
const receiverMutationCache = new WeakMap<t.Node, boolean>();

function hasMemberMutation(binding: Binding | null) {
  if (!binding) return false;
  const cached = mutationCache.get(binding);
  if (cached !== undefined) return cached;
  const seen = new Set<Binding>();
  const stack: Binding[] = [binding];
  let mutated = false;

  while (stack.length > 0 && !mutated) {
    const current = stack.pop();
    if (!current || seen.has(current)) continue;
    const known = mutationCache.get(current);

    if (known === true) {
      mutated = true;
      break;
    }

    if (known === false) continue;
    seen.add(current);

    if (isExportedBinding(current)) {
      mutated = true;
      break;
    }

    for (const reference of current.referencePaths ?? []) {
      const parent = reference.parentPath;

      if (
        isMemberMutationTarget(reference) ||
        escapesReference(reference, parent)
      ) {
        mutated = true;
        break;
      }

      const alias = aliasBindingOf(reference, parent);

      if (alias && !seen.has(alias)) {
        stack.push(alias);
      }
    }
  }

  mutationCache.set(binding, mutated);
  return mutated;
}

function isExportedBinding(binding: Binding) {
  let declaration: NodePath | null = binding.path ?? null;

  if (declaration?.isIdentifier()) {
    declaration = declaration.parentPath;
  }

  if (declaration?.isVariableDeclarator()) {
    declaration = declaration.parentPath;
  }

  const parent = declaration?.parentPath ?? null;

  return Boolean(
    parent &&
    (parent.isExportNamedDeclaration() || parent.isExportDefaultDeclaration())
  );
}

function aliasBindingOf(
  reference: NodePath,
  parent: NodePath | null | undefined
) {
  const node = parent?.node;

  if (
    !node ||
    node.type !== "VariableDeclarator" ||
    node.init !== reference.node ||
    node.id.type !== "Identifier"
  ) {
    return null;
  }

  try {
    return parent?.scope.getBinding(node.id.name) ?? null;
  } catch {
    return null;
  }
}

function isMemberMutationTarget(path: NodePath) {
  if (!path?.node) return false;
  let current = unwrapTransparent(path);
  let parent = current.parentPath;
  let member = false;

  while (
    parent?.node &&
    (parent.node.type === "MemberExpression" ||
      parent.node.type === "OptionalMemberExpression") &&
    Reflect.get(parent.node, "object") === current.node
  ) {
    member = true;
    current = parent;
    parent = parent.parentPath;
  }

  return member && isWriteTargetPath(current);
}

function unwrapTransparent(path: NodePath) {
  let current = path;
  let parent = path.parentPath;

  while (parent?.node && isTransparentWrapper(parent, current.node)) {
    current = parent;
    parent = parent.parentPath;
  }

  return current;
}

function isWriteTargetPath(path: NodePath | null | undefined) {
  let current = path;
  let parent = path?.parentPath;

  while (current?.node && parent?.node) {
    const node = parent.node;

    if (
      (node.type === "AssignmentExpression" && node.left === current.node) ||
      (node.type === "UpdateExpression" && node.argument === current.node) ||
      (node.type === "UnaryExpression" &&
        node.operator === "delete" &&
        node.argument === current.node) ||
      ((node.type === "ForInStatement" || node.type === "ForOfStatement") &&
        node.left === current.node)
    ) {
      return true;
    }

    const pattern =
      (node.type === "ObjectProperty" && node.value === current.node) ||
      (node.type === "AssignmentPattern" && node.left === current.node) ||
      (node.type === "RestElement" && node.argument === current.node) ||
      node.type === "ArrayPattern" ||
      node.type === "ObjectPattern";

    if (!pattern) return false;
    current = parent;
    parent = parent.parentPath;
  }

  return false;
}

function isTransparentWrapper(parent: NodePath, node: t.Node | null) {
  if (!parent?.node || !node) return false;
  const wrapper = parent.node;

  switch (wrapper.type) {
    case "SequenceExpression": {
      return wrapper.expressions.at(-1) === node;
    }
    case "ConditionalExpression": {
      return wrapper.consequent === node || wrapper.alternate === node;
    }
    case "LogicalExpression": {
      return wrapper.left === node || wrapper.right === node;
    }
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
    case "TypeCastExpression": {
      return Reflect.get(wrapper, "expression") === node;
    }
    default: {
      return false;
    }
  }
}

/** 对象离开本地可证明范围的所有通道。 */
function escapesReference(
  reference: NodePath,
  parent: NodePath | null | undefined
) {
  let child = reference;
  let parentPath = parent;
  let wrapped = false;

  while (parentPath?.node && isTransparentWrapper(parentPath, child.node)) {
    wrapped = true;
    child = parentPath;
    parentPath = parentPath.parentPath;
  }

  const node = child.node;
  if (!parentPath?.node || !node) return false;
  const parentNode = parentPath.node;

  if (isComputedKeyReference(node, parentNode)) {
    return true;
  }

  if (
    parentNode.type === "CallExpression" ||
    parentNode.type === "OptionalCallExpression" ||
    parentNode.type === "NewExpression"
  ) {
    return isCallArgumentReference(node, parentNode);
  }

  return escapesByParentType(node, parentNode, wrapped, parentPath);
}

function isComputedKeyReference(node: t.Node, parentNode: t.Node) {
  return (
    Reflect.get(parentNode, "computed") === true &&
    Reflect.get(parentNode, "key") === node
  );
}

function isCallArgumentReference(node: t.Node, parentNode: t.Node) {
  const args = Reflect.get(parentNode, "arguments");

  if (!Array.isArray(args)) {
    return false;
  }

  for (const arg of args) {
    if (arg === node) {
      return true;
    }
  }

  return false;
}

function escapesByParentType(
  node: t.Node,
  parentNode: t.Node,
  wrapped: boolean,
  parentPath: NodePath
) {
  switch (parentNode.type) {
    case "AssignmentExpression": {
      return parentNode.right === node;
    }
    case "AssignmentPattern": {
      return parentNode.right === node;
    }
    case "VariableDeclarator": {
      return wrapped && parentNode.init === node;
    }
    case "ReturnStatement":
    case "ThrowStatement": {
      return parentNode.argument === node;
    }
    case "JSXExpressionContainer":
    case "JSXSpreadAttribute":
    case "JSXSpreadChild": {
      return true;
    }
    case "ArrowFunctionExpression": {
      return parentNode.body === node;
    }
    case "YieldExpression":
    case "AwaitExpression":
    case "TaggedTemplateExpression":
    case "TemplateLiteral":
    case "ArrayExpression":
    case "SpreadElement":
    case "UpdateExpression": {
      return true;
    }
    case "WithStatement": {
      return Reflect.get(parentNode, "object") === node;
    }
    case "BinaryExpression": {
      return (
        parentNode.operator !== "===" &&
        parentNode.operator !== "!==" &&
        (parentNode.left === node || parentNode.right === node)
      );
    }
    case "UnaryExpression": {
      return (
        (parentNode.operator === "+" ||
          parentNode.operator === "-" ||
          parentNode.operator === "~") &&
        parentNode.argument === node
      );
    }
    case "MemberExpression":
    case "OptionalMemberExpression": {
      if (parentNode.object === node && isMutatingMemberCall(parentPath)) {
        return true;
      }

      return parentNode.computed && parentNode.property === node;
    }
    case "ClassProperty":
    case "ClassPrivateProperty":
    case "ClassAccessorProperty": {
      return Reflect.get(parentNode, "value") === node;
    }
    case "ForInStatement": {
      return parentNode.right === node;
    }
    case "ForOfStatement": {
      return parentNode.right === node;
    }
    case "ImportExpression": {
      return parentNode.source === node;
    }
    case "ExportSpecifier": {
      return parentNode.local === node;
    }
    case "ExportDefaultDeclaration": {
      return parentNode.declaration === node;
    }
    case "ExportNamedDeclaration": {
      return parentNode.declaration === node;
    }
    case "ObjectProperty": {
      return parentNode.value === node;
    }
    default: {
      return false;
    }
  }
}

const MUTATING_RECEIVER_METHODS = new Set([
  "__defineGetter__",
  "__defineSetter__",
  "watch",
  "unwatch",
]);

/** `o.__defineGetter__('m', ...)` 等旧式内建方法会直接改写接收者自身属性。 */
function isMutatingMemberCall(memberPath: NodePath) {
  const call = memberPath.parentPath?.node;

  if (
    !call ||
    (call.type !== "CallExpression" &&
      call.type !== "OptionalCallExpression") ||
    Reflect.get(call, "callee") !== memberPath.node
  ) {
    return false;
  }

  const member = memberPath.node;

  if (
    !member ||
    (member.type !== "MemberExpression" &&
      member.type !== "OptionalMemberExpression")
  ) {
    return false;
  }

  const property = staticKeyOf(member.property, member.computed, "reference");

  return property != null && MUTATING_RECEIVER_METHODS.has(property);
}

function objectLiteralMutatesReceiver(
  objectPath: NodePath<t.ObjectExpression>
) {
  const cached = receiverMutationCache.get(objectPath.node);
  if (cached !== undefined) return cached;
  let mutates = false;

  for (const property of objectPath.get("properties")) {
    let target: NodePath | null = null;

    if (property.isObjectMethod()) {
      target = property;
    } else if (property.isObjectProperty()) {
      const value = property.get("value");

      if (value?.node?.type === "FunctionExpression") {
        target = value;
      }
    }

    if (target && functionBodyMutatesReceiver(target)) {
      mutates = true;
      break;
    }
  }

  receiverMutationCache.set(objectPath.node, mutates);
  return mutates;
}

function functionBodyMutatesReceiver(functionPath: ReferencePathInput) {
  for (const key of ["params", "body"]) {
    for (const child of childPaths(functionPath, key)) {
      if (scanReceiverMutation(child)) {
        return true;
      }
    }
  }

  return false;
}

function scanReceiverMutation(path: ReferencePathInput | null | undefined) {
  const node = path?.node;

  if (!node) {
    return false;
  }

  if (t.isThisExpression(node) || t.isSuper(node)) {
    const present = presentPath(path);

    return present ? thisReferenceMutates(present) : false;
  }

  if (isFunctionNode(node)) {
    if (t.isArrowFunctionExpression(node)) {
      return scanChildrenForReceiverMutation(path);
    }

    return scanComputedKeyAndDecorators(path);
  }

  if (isClassNode(node)) {
    return scanClassHeritageAndKeys(path);
  }

  return scanChildrenForReceiverMutation(path);
}

function scanChildrenForReceiverMutation(path: ReferencePathInput) {
  for (const key of t.VISITOR_KEYS[path.node?.type ?? ""] ?? []) {
    for (const child of childPaths(path, key)) {
      if (scanReceiverMutation(child)) {
        return true;
      }
    }
  }

  return false;
}

/** 嵌套方法的计算键 / 装饰器在外层 this 中求值；参数与函数体拥有自己的 this。 */
function scanComputedKeyAndDecorators(path: ReferencePathInput) {
  const node = path.node;

  if (Reflect.get(node ?? {}, "computed") === true) {
    if (scanReceiverMutation(childPath(path, "key"))) {
      return true;
    }
  }

  for (const decorator of childPaths(path, "decorators")) {
    if (scanReceiverMutation(decorator)) {
      return true;
    }
  }

  return false;
}

/** 类继承表达式、装饰器与计算键在外层 this 中求值；方法体 / 字段值 / static block 不是。 */
function scanClassHeritageAndKeys(path: ReferencePathInput) {
  if (scanReceiverMutation(childPath(path, "superClass"))) {
    return true;
  }

  for (const decorator of childPaths(path, "decorators")) {
    if (scanReceiverMutation(decorator)) {
      return true;
    }
  }

  const body = childPath(path, "body");

  if (!body?.node) {
    return false;
  }

  for (const element of childPaths(body, "body")) {
    if (!element?.node) {
      continue;
    }

    for (const decorator of childPaths(element, "decorators")) {
      if (scanReceiverMutation(decorator)) {
        return true;
      }
    }

    if (Reflect.get(element.node, "computed") === true) {
      if (scanReceiverMutation(childPath(element, "key"))) {
        return true;
      }
    }
  }

  return false;
}

function thisReferenceMutates(path: NodePath) {
  if (isMemberMutationTarget(path)) return true;
  const parent = path.parentPath;
  const node = parent?.node;
  if (!node || !path.node) return false;

  if (node.type === "VariableDeclarator" && node.init === path.node) {
    return true;
  }

  if (
    node.type === "MemberExpression" ||
    node.type === "OptionalMemberExpression"
  ) {
    return node.object !== path.node;
  }

  return escapesReference(path, parent);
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
