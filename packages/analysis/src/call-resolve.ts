import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import type { CalleeIdentity } from "./call-shape.js";
import {
  isClassNode,
  isExpressionFunction,
  isFunctionNode,
  staticKeyOf,
} from "./op-ast.js";
import { dynamicScopeReason } from "./reference-dynamic-scope.js";
import { childPath, childPaths, presentPath } from "./reference-path.js";
import type { ReferencePathInput } from "./reference-path.js";

type CallNode = t.CallExpression | t.NewExpression | t.OptionalCallExpression;

type ResolutionKind = "direct" | "iife" | "method" | "unresolved" | "dynamic";

/** 保守调用解析的结构化 reason code。 */
export const CALL_REASON_CODES = Object.freeze({
  MULTIPLE_DEFINITIONS: "call/multiple-definitions",
  MUTABLE_BINDING: "call/mutable-binding",
  GETTER_OR_PROXY: "call/getter-or-proxy",
  CALL_APPLY_BIND: "call/call-apply-bind",
  IDENTITY_ESCAPE: "call/identity-escape",
  DYNAMIC_KEY: "call/dynamic-key",
  RECURSION: "call/recursion",
  BUDGET_EXCEEDED: "call/budget-exceeded",
  DYNAMIC_SCOPE: "call/dynamic-scope",
  OPTIONAL_CHAINING: "call/optional-chaining",
  UNBOUND: "call/unbound",
  NO_STATIC_TARGET: "call/no-static-target",
  UNSUPPORTED: "call/unsupported",
});

/** 结构化 reason code 类型。 */
export type CallReasonCode =
  (typeof CALL_REASON_CODES)[keyof typeof CALL_REASON_CODES];

const CALL_METHOD_NAMES: ReadonlySet<string> = new Set([
  "call",
  "apply",
  "bind",
]);
const DEFAULT_MAX_RESOLUTION_STEPS = 10_000;

interface FunctionCFGView {
  id: number;
}

/** 调用解析所需的函数节点 / CFG 索引。 */
export interface ResolutionContext {
  functionByNode: WeakMap<t.Node, FunctionCFGView>;
  functionIdByCfgId: Map<number, string>;
  readonly maxResolutionSteps?: number;
}

/** 单个调用点的解析结果。 */
export interface CallResolution {
  resolution: ResolutionKind;
  resolved: string[];
  reason: string | null;
  reasonCode: CallReasonCode | null;
}

interface ResolutionBudget {
  remaining: number;
}

class ResolutionBudgetError extends Error {
  constructor() {
    super("call-resolution-budget-exceeded");
    this.name = "ResolutionBudgetError";
  }
}

function consumeBudget(budget: ResolutionBudget) {
  if (budget.remaining <= 0) {
    throw new ResolutionBudgetError();
  }

  budget.remaining -= 1;
}

/** 调用解析的唯一所有者：路径事实 → resolution / resolved / reason。 */
export function resolveCall(
  callee: CalleeIdentity | null,
  callPath: NodePath<CallNode> | null,
  context: ResolutionContext
) {
  const requested = context.maxResolutionSteps;
  const budget: ResolutionBudget = {
    remaining:
      typeof requested === "number" &&
      Number.isInteger(requested) &&
      requested > 0
        ? requested
        : DEFAULT_MAX_RESOLUTION_STEPS,
  };

  try {
    return resolveCallWithinBudget(callee, callPath, context, budget);
  } catch (error) {
    if (error instanceof ResolutionBudgetError) {
      return unresolved("resolution-budget", CALL_REASON_CODES.BUDGET_EXCEEDED);
    }

    throw error;
  }
}

function resolveCallWithinBudget(
  callee: CalleeIdentity | null,
  callPath: NodePath<CallNode> | null,
  context: ResolutionContext,
  budget: ResolutionBudget
) {
  if (!callPath?.node) {
    return unresolved("missing-call-path", CALL_REASON_CODES.UNSUPPORTED);
  }

  const calleePath = callPath.get("callee");

  if (!calleePath?.node) {
    return unresolved("missing-callee", CALL_REASON_CODES.UNSUPPORTED);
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
    return dynamic("optional-chaining", CALL_REASON_CODES.OPTIONAL_CHAINING);
  }

  const dynamicScope = dynamicScopeReason(callPath);

  if (dynamicScope) {
    return unresolved(dynamicScope, CALL_REASON_CODES.DYNAMIC_SCOPE);
  }

  if (isExpressionFunction(calleePath.node)) {
    return resolvedAs("iife", [calleePath.node], context);
  }

  if (kind === "identifier" && t.isIdentifier(calleePath.node)) {
    return resolveIdentifierCallee(
      // SAFETY: the enclosing `t.isIdentifier` guard narrows this callee node.
      calleePath as NodePath<t.Identifier>,
      context,
      budget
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
      context,
      budget
    );
  }

  return unresolved("unsupported-callee", CALL_REASON_CODES.UNSUPPORTED);
}

function resolveIdentifierCallee(
  callee: NodePath<t.Identifier>,
  context: ResolutionContext,
  budget: ResolutionBudget
) {
  const { name } = callee.node;
  let binding: Binding | null = null;

  try {
    binding = callee.scope.getBinding(name) ?? null;
  } catch {
    binding = null;
  }

  if (!binding) {
    return unresolved("unbound-identifier", CALL_REASON_CODES.UNBOUND);
  }

  const constantCode = bindingConstantReasonCode(binding);

  if (constantCode) {
    return unresolved(describeNonFunctionBinding(binding), constantCode);
  }

  const target = functionNodeOfBinding(binding, budget);

  if (target) {
    return resolvedAs("direct", [target], context);
  }

  return unresolved(
    describeNonFunctionBinding(binding),
    CALL_REASON_CODES.NO_STATIC_TARGET
  );
}

function bindingConstantReasonCode(binding: Binding) {
  if (binding.constant !== false) {
    return null;
  }

  return binding.constantViolations.some((violation) => {
    const type = violation.node?.type;

    return type === "FunctionDeclaration" || type === "VariableDeclarator";
  })
    ? CALL_REASON_CODES.MULTIPLE_DEFINITIONS
    : CALL_REASON_CODES.MUTABLE_BINDING;
}

function functionNodeOfBinding(binding: Binding, budget: ResolutionBudget) {
  const bindingPath = binding.path;

  if (!bindingPath?.node || binding.constant === false) {
    return null;
  }

  if (isFunctionNode(bindingPath.node)) {
    return bindingNodeOfBinding(binding, bindingPath.node, budget);
  }

  const declarator = declaratorOfBinding(binding);

  if (declarator) {
    const init = declarator.get("init");

    if (init?.node && isExpressionFunction(init.node)) {
      return bindingNodeOfBinding(binding, init.node, budget);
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
      return bindingNodeOfBinding(binding, parent.node, budget);
    }
  }

  return null;
}

function bindingNodeOfBinding(
  binding: Binding,
  node: t.Node,
  budget: ResolutionBudget
) {
  if (
    isAnnexBShadowCandidate(binding) &&
    hasBlockFunctionShadow(binding, budget)
  ) {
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
function hasBlockFunctionShadow(binding: Binding, budget: ResolutionBudget) {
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
        consumeBudget(budget);
        path.skip();
      },
      FunctionDeclaration(path) {
        consumeBudget(budget);
        if (path.node === declared || path.node.id?.name !== name) return;
        let ancestor: NodePath<t.Node> | null = path.parentPath;
        while (ancestor && ancestor !== root) {
          consumeBudget(budget);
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
  context: ResolutionContext,
  budget: ResolutionBudget
) {
  const property = staticKeyOf(
    callee.node.property,
    callee.node.computed,
    "reference"
  );

  if (property == null) {
    return dynamic("computed-property", CALL_REASON_CODES.DYNAMIC_KEY);
  }

  if (CALL_METHOD_NAMES.has(property)) {
    return unresolved("call-apply-bind", CALL_REASON_CODES.CALL_APPLY_BIND);
  }

  const resolvedObject = resolveObjectExpression(callee.get("object"), budget);

  if (!resolvedObject.ok) {
    return unresolved(resolvedObject.reason, resolvedObject.reasonCode);
  }

  const objectExpression = resolvedObject.node;
  const properties = objectExpression.get("properties");
  let matched: NodePath<t.ObjectProperty | t.ObjectMethod> | null = null;
  let shadowed = false;
  let unknownKey = false;

  for (const propertyPath of properties) {
    consumeBudget(budget);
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
      unknownKey ? "dynamic-object-shape" : "property-not-found",
      unknownKey
        ? CALL_REASON_CODES.DYNAMIC_KEY
        : CALL_REASON_CODES.NO_STATIC_TARGET
    );
  }

  if (shadowed) {
    return unresolved("dynamic-object-shape", CALL_REASON_CODES.DYNAMIC_KEY);
  }

  const matchedNode = matched.node;

  if (t.isObjectMethod(matchedNode)) {
    if (matchedNode.kind === "get" || matchedNode.kind === "set") {
      return unresolved("accessor-property", CALL_REASON_CODES.GETTER_OR_PROXY);
    }

    return resolvedAs("method", [matchedNode], context);
  }

  if (t.isObjectProperty(matchedNode)) {
    const valuePath = matched.get("value");

    if (valuePath?.node && isExpressionFunction(valuePath.node)) {
      return resolvedAs("method", [valuePath.node], context);
    }

    return unresolved(
      "non-function-property",
      CALL_REASON_CODES.NO_STATIC_TARGET
    );
  }

  return unresolved("unsupported-property", CALL_REASON_CODES.UNSUPPORTED);
}

type ObjectResolution =
  | { ok: true; node: NodePath<t.ObjectExpression> }
  | { ok: false; reason: string; reasonCode: CallReasonCode };

const objectResolutionFailure: (
  reason: string,
  reasonCode: CallReasonCode
) => ObjectResolution = (reason, reasonCode) => ({
  ok: false,
  reason,
  reasonCode,
});

const resolveObjectExpression: (
  objectPath: NodePath | null,
  budget: ResolutionBudget
) => ObjectResolution = (objectPath, budget) => {
  if (!objectPath?.node) {
    return objectResolutionFailure(
      "non-literal-object",
      CALL_REASON_CODES.NO_STATIC_TARGET
    );
  }

  if (objectPath.isThisExpression()) {
    return objectResolutionFailure(
      "this-member",
      CALL_REASON_CODES.NO_STATIC_TARGET
    );
  }

  if (objectPath.isObjectExpression()) {
    return objectReceiverResolution(objectPath, budget);
  }

  if (!objectPath.isIdentifier()) {
    return objectResolutionFailure(
      "non-literal-object",
      CALL_REASON_CODES.NO_STATIC_TARGET
    );
  }

  const { name } = objectPath.node;
  let binding: Binding | null = null;

  try {
    binding = objectPath.scope.getBinding(name) ?? null;
  } catch {
    binding = null;
  }

  if (!binding) {
    return objectResolutionFailure(
      "non-literal-object",
      CALL_REASON_CODES.UNBOUND
    );
  }

  const constantCode = bindingConstantReasonCode(binding);

  if (constantCode) {
    return objectResolutionFailure("non-literal-object", constantCode);
  }

  const mutation = hasMemberMutation(binding, budget);

  if (mutation.reasonCode) {
    return objectResolutionFailure("non-literal-object", mutation.reasonCode);
  }

  if (mutation.mutated) {
    return objectResolutionFailure(
      "non-literal-object",
      CALL_REASON_CODES.IDENTITY_ESCAPE
    );
  }

  if (
    isAnnexBShadowCandidate(binding) &&
    hasBlockFunctionShadow(binding, budget)
  ) {
    return objectResolutionFailure(
      "non-literal-object",
      CALL_REASON_CODES.MULTIPLE_DEFINITIONS
    );
  }

  const declarator = declaratorOfBinding(binding);

  if (!declarator) {
    return objectResolutionFailure(
      "non-literal-object",
      CALL_REASON_CODES.NO_STATIC_TARGET
    );
  }

  const init = declarator.get("init");

  if (init?.node && isProxyConstruction(init.node)) {
    return objectResolutionFailure(
      "proxy-object",
      CALL_REASON_CODES.GETTER_OR_PROXY
    );
  }

  if (!init?.isObjectExpression()) {
    return objectResolutionFailure(
      "non-literal-object",
      CALL_REASON_CODES.NO_STATIC_TARGET
    );
  }

  return objectReceiverResolution(init, budget);
};

const objectReceiverResolution: (
  objectPath: NodePath<t.ObjectExpression>,
  budget: ResolutionBudget
) => ObjectResolution = (objectPath, budget) =>
  objectLiteralMutatesReceiver(objectPath, budget)
    ? objectResolutionFailure(
        "non-literal-object",
        CALL_REASON_CODES.IDENTITY_ESCAPE
      )
    : { ok: true, node: objectPath };

function isProxyConstruction(node: t.Node) {
  if (!t.isNewExpression(node) && !t.isCallExpression(node)) {
    return false;
  }

  const { callee } = node;

  if (t.isIdentifier(callee, { name: "Proxy" })) {
    return true;
  }

  return (
    t.isMemberExpression(callee) &&
    !callee.computed &&
    t.isIdentifier(callee.object, { name: "Proxy" }) &&
    t.isIdentifier(callee.property, { name: "revocable" })
  );
}

interface MutationResult {
  readonly mutated: boolean;
  readonly reasonCode: CallReasonCode | null;
}

const mutationCache = new WeakMap<Binding, MutationResult>();
const receiverMutationCache = new WeakMap<t.Node, boolean>();

function hasMemberMutation(binding: Binding | null, budget: ResolutionBudget) {
  if (!binding) {
    return { mutated: false, reasonCode: null } satisfies MutationResult;
  }

  const cached = mutationCache.get(binding);
  if (cached !== undefined) return cached;
  const seen = new Set<Binding>();
  const stack: Binding[] = [binding];
  let mutated = false;
  let reasonCode: CallReasonCode | null = null;

  while (stack.length > 0 && !mutated) {
    consumeBudget(budget);
    const current = stack.pop();
    if (!current) continue;
    if (seen.has(current)) {
      mutated = true;
      reasonCode = CALL_REASON_CODES.RECURSION;
      break;
    }
    const known = mutationCache.get(current);

    if (known?.mutated === true) {
      mutated = true;
      reasonCode = known.reasonCode;
      break;
    }

    if (known && !known.mutated) continue;
    seen.add(current);

    if (isExportedBinding(current)) {
      mutated = true;
      break;
    }

    for (const reference of current.referencePaths ?? []) {
      consumeBudget(budget);
      const parent = reference.parentPath;

      if (
        isMemberMutationTarget(reference) ||
        escapesReference(reference, parent)
      ) {
        mutated = true;
        break;
      }

      const alias = aliasBindingOf(reference, parent);

      if (alias) {
        if (seen.has(alias)) {
          mutated = true;
          reasonCode = CALL_REASON_CODES.RECURSION;
          break;
        }

        stack.push(alias);
      }
    }
  }

  const result = { mutated, reasonCode } satisfies MutationResult;
  mutationCache.set(binding, result);
  return result;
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
  objectPath: NodePath<t.ObjectExpression>,
  budget: ResolutionBudget
) {
  const cached = receiverMutationCache.get(objectPath.node);
  if (cached !== undefined) return cached;
  let mutates = false;

  for (const property of objectPath.get("properties")) {
    consumeBudget(budget);
    let target: NodePath | null = null;

    if (property.isObjectMethod()) {
      target = property;
    } else if (property.isObjectProperty()) {
      const value = property.get("value");

      if (value?.node?.type === "FunctionExpression") {
        target = value;
      }
    }

    if (target && functionBodyMutatesReceiver(target, budget)) {
      mutates = true;
      break;
    }
  }

  receiverMutationCache.set(objectPath.node, mutates);
  return mutates;
}

function functionBodyMutatesReceiver(
  functionPath: ReferencePathInput,
  budget: ResolutionBudget
) {
  for (const key of ["params", "body"]) {
    for (const child of childPaths(functionPath, key)) {
      if (scanReceiverMutation(child, budget)) {
        return true;
      }
    }
  }

  return false;
}

function scanReceiverMutation(
  path: ReferencePathInput | null | undefined,
  budget: ResolutionBudget
) {
  consumeBudget(budget);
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
      return scanChildrenForReceiverMutation(path, budget);
    }

    return scanComputedKeyAndDecorators(path, budget);
  }

  if (isClassNode(node)) {
    return scanClassHeritageAndKeys(path, budget);
  }

  return scanChildrenForReceiverMutation(path, budget);
}

function scanChildrenForReceiverMutation(
  path: ReferencePathInput,
  budget: ResolutionBudget
) {
  for (const key of t.VISITOR_KEYS[path.node?.type ?? ""] ?? []) {
    for (const child of childPaths(path, key)) {
      if (scanReceiverMutation(child, budget)) {
        return true;
      }
    }
  }

  return false;
}

/** 嵌套方法的计算键 / 装饰器在外层 this 中求值；参数与函数体拥有自己的 this。 */
function scanComputedKeyAndDecorators(
  path: ReferencePathInput,
  budget: ResolutionBudget
) {
  const node = path.node;

  if (Reflect.get(node ?? {}, "computed") === true) {
    if (scanReceiverMutation(childPath(path, "key"), budget)) {
      return true;
    }
  }

  for (const decorator of childPaths(path, "decorators")) {
    if (scanReceiverMutation(decorator, budget)) {
      return true;
    }
  }

  return false;
}

/** 类继承表达式、装饰器与计算键在外层 this 中求值；方法体 / 字段值 / static block 不是。 */
function scanClassHeritageAndKeys(
  path: ReferencePathInput,
  budget: ResolutionBudget
) {
  if (scanReceiverMutation(childPath(path, "superClass"), budget)) {
    return true;
  }

  for (const decorator of childPaths(path, "decorators")) {
    if (scanReceiverMutation(decorator, budget)) {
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
      if (scanReceiverMutation(decorator, budget)) {
        return true;
      }
    }

    if (Reflect.get(element.node, "computed") === true) {
      if (scanReceiverMutation(childPath(element, "key"), budget)) {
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
    return unresolved("unregistered-function", CALL_REASON_CODES.UNSUPPORTED);
  }

  return {
    resolution: kind,
    resolved,
    reason: null,
    reasonCode: null,
  } satisfies CallResolution;
}

function unresolved(
  reason: string,
  reasonCode: CallReasonCode = CALL_REASON_CODES.NO_STATIC_TARGET
) {
  return {
    resolution: "unresolved",
    resolved: [],
    reason,
    reasonCode,
  } satisfies CallResolution;
}

function dynamic(
  reason: string,
  reasonCode: CallReasonCode = CALL_REASON_CODES.DYNAMIC_KEY
) {
  return {
    resolution: "dynamic",
    resolved: [],
    reason,
    reasonCode,
  } satisfies CallResolution;
}
