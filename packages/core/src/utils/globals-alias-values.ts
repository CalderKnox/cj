import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

/** 表达式节点及其解析绑定所用的作用域。 */
export interface ExpressionSource {
  readonly node: t.Node;
  readonly scope: Scope;
}

/**
 * 未知值哨兵：静态展开超过预算时用它表示“任意值”。
 *
 * 使用节点身份比较而不是标识符名称，避免与用户源码中的同名标识符混淆。
 * 消费者（全局对象别名 / 原型别名判定）看到哨兵时必须按通配失败关闭。
 */
export const UNKNOWN_VALUE_NODE: t.Expression = t.identifier(
  "__cj_unknown_value__"
);

/** 节点是否表示超过静态分析预算的未知值。 */
export function isUnknownValueNode(node: t.Node | null | undefined) {
  return node === UNKNOWN_VALUE_NODE;
}

/** Unwrap parentheses and take the last expression of a sequence. */
export function unwrapValueNode(node: t.Node | null | undefined) {
  let current = node;

  while (current) {
    if (t.isParenthesizedExpression(current)) {
      current = current.expression;

      continue;
    }

    if (t.isSequenceExpression(current)) {
      const last = current.expressions.at(-1);

      if (!last) {
        return null;
      }

      current = last;

      continue;
    }

    return current;
  }

  return null;
}

/** 一次可能把实参传给目标函数的调用点。 */
export interface FunctionCallSite {
  readonly arguments: readonly t.Node[];
  readonly scope: Scope;
  readonly argumentStart: number;
  readonly applyArray: t.ArrayExpression | null;
}

type FunctionCallSitesOf = (
  functionNode: t.Function,
  functionPath: NodePath<t.Node>
) => FunctionCallSite[];

/** 收集函数本身、别名及 call/apply/new 调用点。 */
export const functionCallSitesOf: FunctionCallSitesOf = (
  functionNode,
  functionPath
) => {
  const sites: FunctionCallSite[] = [];
  const visited = new Set<Binding>();

  recordCallSitesAtValuePath(functionPath, sites);

  const functionBinding = functionBindingOfPath(functionNode, functionPath);

  if (functionBinding) {
    collectCallSitesForBinding(functionBinding, sites, visited);
  }

  return sites;
};

function collectCallSitesForBinding(
  binding: Binding,
  sites: FunctionCallSite[],
  visited: Set<Binding>
) {
  if (visited.has(binding)) {
    return;
  }

  visited.add(binding);

  for (const reference of binding.referencePaths) {
    recordCallSitesAtValuePath(reference, sites);

    const aliasBinding = aliasBindingForReference(reference);

    if (aliasBinding) {
      collectCallSitesForBinding(aliasBinding, sites, visited);
    }
  }
}

function recordCallSitesAtValuePath(
  valuePath: NodePath,
  sites: FunctionCallSite[]
) {
  const enclosing = enclosingValuePath(valuePath);
  const parent = enclosing.parentPath;

  if (!parent?.node) {
    return;
  }

  if (
    (parent.isCallExpression() ||
      parent.isOptionalCallExpression() ||
      parent.isNewExpression()) &&
    parent.node.callee === enclosing.node
  ) {
    sites.push({
      arguments: parent.node.arguments,
      scope: parent.scope,
      argumentStart: 0,
      applyArray: null,
    });

    return;
  }

  if (
    !(parent.isMemberExpression() || parent.isOptionalMemberExpression()) ||
    parent.node.object !== enclosing.node
  ) {
    return;
  }

  const method = staticMemberKey(parent.node);

  if (method !== "call" && method !== "apply") {
    return;
  }

  const callPath = parent.parentPath;

  if (
    !callPath?.node ||
    (!callPath.isCallExpression() && !callPath.isOptionalCallExpression()) ||
    callPath.node.callee !== parent.node
  ) {
    return;
  }

  if (method === "call") {
    sites.push({
      arguments: callPath.node.arguments,
      scope: callPath.scope,
      argumentStart: 1,
      applyArray: null,
    });

    return;
  }

  const arrayArgument = callPath.node.arguments[1];

  if (arrayArgument && t.isArrayExpression(arrayArgument)) {
    sites.push({
      arguments: [],
      scope: callPath.scope,
      argumentStart: 0,
      applyArray: arrayArgument,
    });
  }
}

/** 列表元素按位置匹配的结果以及最短长度 / 是否受 spread 影响。 */
export interface ElementSelection {
  readonly sources: ExpressionSource[];
  readonly minimumLength: number;
  readonly unbounded: boolean;
}

type ElementSourcesAt = (
  elements: readonly (t.Node | null | undefined)[],
  target: number,
  scope: Scope
) => ElementSelection;

/** 返回列表中可能落在目标下标的表达式来源（spread 保守展开）。 */
export const elementSourcesAt: ElementSourcesAt = (elements, target, scope) => {
  const sources: ExpressionSource[] = [];
  let minimumIndex = 0;
  let unbounded = false;

  for (const element of elements) {
    if (element === null || element === undefined) {
      minimumIndex += 1;

      continue;
    }

    if (t.isSpreadElement(element)) {
      if (t.isArrayExpression(element.argument)) {
        const nested = elementSourcesAt(
          element.argument.elements,
          target - minimumIndex,
          scope
        );

        if (target >= minimumIndex) {
          sources.push(...nested.sources);
        }

        minimumIndex += nested.minimumLength;

        if (nested.unbounded) {
          unbounded = true;
        }
      } else {
        unbounded = true;
      }

      continue;
    }

    if (!t.isExpression(element)) {
      unbounded = true;

      continue;
    }

    if (unbounded ? target >= minimumIndex : minimumIndex === target) {
      sources.push({ node: element, scope });
    }

    minimumIndex += 1;
  }

  return { sources, minimumLength: minimumIndex, unbounded };
};

function enclosingValuePath(path: NodePath) {
  let current = path;

  while (true) {
    const parent = current.parentPath;

    if (!parent?.node) {
      return current;
    }

    if (
      parent.isParenthesizedExpression() &&
      parent.node.expression === current.node
    ) {
      current = parent;

      continue;
    }

    if (
      parent.isSequenceExpression() &&
      parent.node.expressions.at(-1) === current.node
    ) {
      current = parent;

      continue;
    }

    if (
      parent.isConditionalExpression() &&
      (parent.node.consequent === current.node ||
        parent.node.alternate === current.node)
    ) {
      current = parent;

      continue;
    }

    if (
      parent.isLogicalExpression() &&
      (parent.node.left === current.node || parent.node.right === current.node)
    ) {
      current = parent;

      continue;
    }

    return current;
  }
}

function isAliasingAssignmentOperator(operator: string) {
  return (
    operator === "=" ||
    operator === "||=" ||
    operator === "&&=" ||
    operator === "??="
  );
}

function aliasBindingForReference(reference: NodePath) {
  const valuePath = enclosingValuePath(reference);
  const parent = valuePath.parentPath;

  if (!parent?.node) {
    return null;
  }

  if (
    parent.isVariableDeclarator() &&
    parent.node.init === valuePath.node &&
    t.isIdentifier(parent.node.id)
  ) {
    return parent.scope.getBinding(parent.node.id.name) ?? null;
  }

  if (
    parent.isAssignmentExpression() &&
    parent.node.right === valuePath.node &&
    t.isIdentifier(parent.node.left) &&
    isAliasingAssignmentOperator(parent.node.operator)
  ) {
    return parent.scope.getBinding(parent.node.left.name) ?? null;
  }

  return null;
}

function functionBindingOfPath(
  functionNode: t.Function,
  functionPath: NodePath<t.Node>
) {
  if (t.isFunctionDeclaration(functionNode) && functionNode.id) {
    return (
      functionPath.parentPath?.scope.getBinding(functionNode.id.name) ??
      functionPath.scope.getBinding(functionNode.id.name) ??
      null
    );
  }

  const parent = functionPath.parentPath;

  if (parent?.isVariableDeclarator() && t.isIdentifier(parent.node.id)) {
    return parent.scope.getBinding(parent.node.id.name) ?? null;
  }

  if (
    parent?.isAssignmentExpression() &&
    parent.node.right === functionNode &&
    t.isIdentifier(parent.node.left)
  ) {
    return parent.scope.getBinding(parent.node.left.name) ?? null;
  }

  return null;
}

type ReceiverPropertyWriteSources = (
  receiver: ExpressionSource,
  key: string | null
) => ExpressionSource[];

/** 收集对接收者（含局部别名链）属性赋值的右值来源。 */
export const receiverPropertyWriteSources: ReceiverPropertyWriteSources = (
  receiver,
  key
) => {
  const results: ExpressionSource[] = [];

  collectReceiverPropertyWriteSources(
    receiver,
    key,
    new Set<Binding>(),
    results
  );

  return results;
};

function collectReceiverPropertyWriteSources(
  receiver: ExpressionSource,
  key: string | null,
  visited: Set<Binding>,
  results: ExpressionSource[]
) {
  const node = unwrapValueNode(receiver.node);

  if (!node) {
    return;
  }

  if (t.isConditionalExpression(node)) {
    collectReceiverPropertyWriteSources(
      { node: node.consequent, scope: receiver.scope },
      key,
      visited,
      results
    );
    collectReceiverPropertyWriteSources(
      { node: node.alternate, scope: receiver.scope },
      key,
      visited,
      results
    );

    return;
  }

  if (t.isLogicalExpression(node)) {
    collectReceiverPropertyWriteSources(
      { node: node.left, scope: receiver.scope },
      key,
      visited,
      results
    );
    collectReceiverPropertyWriteSources(
      { node: node.right, scope: receiver.scope },
      key,
      visited,
      results
    );

    return;
  }

  if (!t.isIdentifier(node)) {
    return;
  }

  const binding = receiver.scope.getBinding(node.name);

  if (!binding) {
    return;
  }

  collectBindingReceiverWrites(binding, key, visited, results);
}

function collectBindingReceiverWrites(
  binding: Binding,
  key: string | null,
  visited: Set<Binding>,
  results: ExpressionSource[]
) {
  if (visited.has(binding)) {
    return;
  }

  visited.add(binding);

  for (const sourceBinding of directValueSourceBindings(binding)) {
    collectBindingReceiverWrites(sourceBinding, key, visited, results);
  }

  for (const reference of binding.referencePaths) {
    const aliasBinding = aliasBindingForReference(reference);

    if (aliasBinding) {
      collectBindingReceiverWrites(aliasBinding, key, visited, results);
    }

    const valuePath = enclosingValuePath(reference);
    const memberPath = valuePath.parentPath;

    if (!memberPath?.node) {
      continue;
    }

    if (
      (!t.isMemberExpression(memberPath.node) &&
        !t.isOptionalMemberExpression(memberPath.node)) ||
      memberPath.node.object !== valuePath.node
    ) {
      continue;
    }

    const memberKey = staticMemberKey(memberPath.node);

    if (key != null && memberKey != null && memberKey !== key) {
      continue;
    }

    const assignmentPath = memberPath.parentPath;

    if (
      !assignmentPath?.isAssignmentExpression() ||
      assignmentPath.node.left !== memberPath.node ||
      !isAliasingAssignmentOperator(assignmentPath.node.operator)
    ) {
      continue;
    }

    results.push({
      node: assignmentPath.node.right,
      scope: assignmentPath.scope,
    });
  }
}

function directValueSourceBindings(binding: Binding) {
  const sources: ExpressionSource[] = [];
  const bindingPath = binding.path;
  const bindingScope = binding.scope;

  if (bindingPath.isVariableDeclarator()) {
    const { id, init } = bindingPath.node;

    if (init && t.isIdentifier(id)) {
      sources.push({ node: init, scope: bindingScope });
    }
  }

  for (const violation of binding.constantViolations) {
    if (
      violation.isAssignmentExpression() &&
      t.isIdentifier(violation.node.left, { name: binding.identifier.name }) &&
      isAliasingAssignmentOperator(violation.node.operator)
    ) {
      sources.push({ node: violation.node.right, scope: violation.scope });
    }
  }

  const results = new Set<Binding>();

  for (const source of sources) {
    collectAliasBindings(source.node, source.scope, results);
  }

  return results;
}

function collectAliasBindings(
  node: t.Node | null | undefined,
  scope: Scope,
  results: Set<Binding>
) {
  const current = unwrapValueNode(node);

  if (!current) {
    return;
  }

  if (t.isConditionalExpression(current)) {
    collectAliasBindings(current.consequent, scope, results);
    collectAliasBindings(current.alternate, scope, results);

    return;
  }

  if (t.isLogicalExpression(current)) {
    collectAliasBindings(current.left, scope, results);
    collectAliasBindings(current.right, scope, results);

    return;
  }

  if (t.isAssignmentExpression(current) && current.operator === "=") {
    collectAliasBindings(current.right, scope, results);

    return;
  }

  if (!t.isIdentifier(current)) {
    return;
  }

  const binding = scope.getBinding(current.name);

  if (binding) {
    results.add(binding);
  }
}

/** 对象属性键的静态字符串形式；无法静态确定时返回 null。 */
export function staticObjectPropertyName(property: t.Node | null | undefined) {
  if (!property || property.type !== "ObjectProperty") {
    return null;
  }

  const { key, computed } = property;

  if (!computed) {
    if (key.type === "Identifier") {
      return key.name;
    }

    if (key.type === "StringLiteral") {
      return key.value;
    }

    if (key.type === "NumericLiteral" || key.type === "BigIntLiteral") {
      return String(key.value);
    }

    return null;
  }

  if (key.type === "StringLiteral") {
    return key.value;
  }

  if (key.type === "NumericLiteral") {
    return String(key.value);
  }

  return null;
}

/** 判断解构模式是否包含指向目标标识符的绑定。 */
export function patternContainsIdentifier(
  pattern: t.Node,
  target: t.Identifier
): boolean {
  if (t.isIdentifier(pattern)) {
    return pattern.name === target.name;
  }

  if (t.isAssignmentPattern(pattern)) {
    return patternContainsIdentifier(pattern.left, target);
  }

  if (t.isRestElement(pattern)) {
    return patternContainsIdentifier(pattern.argument, target);
  }

  if (t.isObjectPattern(pattern)) {
    return pattern.properties.some((property) =>
      t.isObjectProperty(property)
        ? patternContainsIdentifier(property.value, target)
        : t.isRestElement(property) &&
          patternContainsIdentifier(property.argument, target)
    );
  }

  if (t.isArrayPattern(pattern)) {
    return pattern.elements.some(
      (element) => element != null && patternContainsIdentifier(element, target)
    );
  }

  return false;
}

/** 把规范的非负数组下标键转成安全整数；其它键返回 null。 */
export function arrayIndexFromKey(key: string) {
  return /^(?:0|[1-9]\d*)$/.test(key) && Number.isSafeInteger(Number(key))
    ? Number(key)
    : null;
}

/** 成员访问的静态键；计算键非字符串 / 数字字面量时返回 null。 */
export function staticMemberKey(
  node: t.MemberExpression | t.OptionalMemberExpression
) {
  if (!node.computed && node.property?.type === "Identifier") {
    return node.property.name;
  }

  if (node.computed && node.property?.type === "StringLiteral") {
    return node.property.value;
  }

  if (node.computed && node.property?.type === "NumericLiteral") {
    return String(node.property.value);
  }

  return null;
}
