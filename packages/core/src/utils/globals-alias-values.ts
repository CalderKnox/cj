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
  readonly applyUnknown: boolean;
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

  if (t.isFunctionExpression(functionNode) && functionNode.id) {
    const selfBinding = functionPath.scope.getBinding(functionNode.id.name);

    if (selfBinding && selfBinding !== functionBinding) {
      collectCallSitesForBinding(selfBinding, sites, visited);
    }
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
  let enclosing = enclosingValuePath(valuePath);
  const assignment = enclosing.parentPath;

  // `(f = function () {})()`：赋值表达式的结果直接作为被调值，按被调函数处理。
  if (
    assignment?.isAssignmentExpression() &&
    assignment.node.operator === "=" &&
    assignment.node.right === enclosing.node
  ) {
    enclosing = enclosingValuePath(assignment);
  }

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
      applyUnknown: false,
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
      applyUnknown: false,
    });

    return;
  }

  const arrayArgument = callPath.node.arguments[1];
  const unwrappedArray = unwrapValueNode(arrayArgument);

  if (unwrappedArray && t.isArrayExpression(unwrappedArray)) {
    sites.push({
      arguments: [],
      scope: callPath.scope,
      argumentStart: 0,
      applyArray: unwrappedArray,
      applyUnknown: false,
    });
    return;
  }

  const arrayBinding =
    unwrappedArray && t.isIdentifier(unwrappedArray)
      ? callPath.scope.getBinding(unwrappedArray.name)
      : null;
  const init =
    arrayBinding?.constant &&
    arrayBinding.path.isVariableDeclarator() &&
    arrayBinding.path.node.init
      ? unwrapValueNode(arrayBinding.path.node.init)
      : null;

  const staticArray =
    init &&
    arrayBinding &&
    unwrappedArray &&
    t.isArrayExpression(init) &&
    bindingReferencesAreReadStable(arrayBinding, unwrappedArray)
      ? init
      : null;

  sites.push({
    arguments: [],
    // The array literal lives at the binding declaration, not the call site;
    // resolving its elements in the call-site scope can bind shadowed names.
    scope: arrayBinding?.path.scope ?? callPath.scope,
    argumentStart: 0,
    applyArray: staticArray,
    applyUnknown: staticArray === null,
  });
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
          if (nested.unbounded) {
            sources.push({ node: UNKNOWN_VALUE_NODE, scope });
          }
        }

        minimumIndex += nested.minimumLength;

        if (nested.unbounded) {
          unbounded = true;
        }
      } else {
        unbounded = true;
        if (target >= minimumIndex) {
          sources.push({ node: UNKNOWN_VALUE_NODE, scope });
        }
      }

      continue;
    }

    if (!t.isExpression(element)) {
      unbounded = true;
      if (target >= minimumIndex) {
        sources.push({ node: UNKNOWN_VALUE_NODE, scope });
      }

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

/** 赋值运算符是否可能把右值保留为左值的目标值（直接或条件式赋值）。 */
export function isAliasingAssignmentOperator(operator: string) {
  return (
    operator === "=" ||
    operator === "||=" ||
    operator === "&&=" ||
    operator === "??="
  );
}

/**
 * 绑定除查询节点外的所有引用是否都是不会改写 / 逃逸容器的只读使用。
 *
 * 供 spread 与 `.apply` 实参数组静态展开前校验：容器一旦被其它引用写入、
 * 调用成员或以别名逃逸，初始数组字面量就不再代表运行时内容，必须失败关闭。
 */
export function bindingReferencesAreReadStable(
  binding: Binding,
  queriedNode: t.Node
) {
  for (const reference of binding.referencePaths) {
    if (reference.node === queriedNode) {
      continue;
    }

    let current: NodePath = reference;

    while (current.parentPath?.isParenthesizedExpression()) {
      current = current.parentPath;
    }

    const parent = current.parentPath;

    if (!parent) {
      return false;
    }

    if (parent.isSpreadElement()) {
      continue;
    }

    if (!parent.isMemberExpression() && !parent.isOptionalMemberExpression()) {
      return false;
    }

    if (parent.node.object !== current.node) {
      return false;
    }

    let member: NodePath = parent;

    while (
      member.parentPath &&
      (member.parentPath.isMemberExpression() ||
        member.parentPath.isOptionalMemberExpression()) &&
      member.parentPath.node.object === member.node
    ) {
      member = member.parentPath;
    }

    if (memberReferenceWritesOrEscapes(member)) {
      return false;
    }
  }

  return true;
}

function memberReferenceWritesOrEscapes(member: NodePath) {
  let current: NodePath = member;

  while (true) {
    const parent = current.parentPath;

    if (!parent) {
      return false;
    }

    if (
      (parent.isCallExpression() || parent.isOptionalCallExpression()) &&
      parent.node.callee === current.node
    ) {
      return true;
    }

    if (parent.isNewExpression() && parent.node.callee === current.node) {
      return true;
    }

    if (
      parent.isTaggedTemplateExpression() &&
      parent.node.tag === current.node
    ) {
      return true;
    }

    if (
      (parent.isAssignmentExpression() && parent.node.left === current.node) ||
      ((parent.isForInStatement() || parent.isForOfStatement()) &&
        parent.node.left === current.node) ||
      (parent.isUpdateExpression() && parent.node.argument === current.node) ||
      (parent.isUnaryExpression() &&
        parent.node.operator === "delete" &&
        parent.node.argument === current.node)
    ) {
      return true;
    }

    if (
      (parent.isAssignmentPattern() && parent.node.left === current.node) ||
      (parent.isRestElement() && parent.node.argument === current.node) ||
      parent.isArrayPattern() ||
      parent.isObjectPattern() ||
      (parent.isObjectProperty() &&
        parent.node.value === current.node &&
        parent.parentPath?.isObjectPattern())
    ) {
      current = parent;
      continue;
    }

    return false;
  }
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

    const store = findMemberStoreTarget(memberPath);

    if (!store) {
      continue;
    }

    if (store.isAssignmentExpression()) {
      if (!isAliasingAssignmentOperator(store.node.operator)) {
        continue;
      }

      for (const valueNode of extractPatternTargetValues(
        store.node.left,
        memberPath.node,
        store.node.right,
        store.scope
      )) {
        results.push({ node: valueNode, scope: store.scope });
      }
    } else if (store.isForOfStatement()) {
      results.push({ node: UNKNOWN_VALUE_NODE, scope: store.scope });
    }
  }
}

function findMemberStoreTarget(memberPath: NodePath) {
  let current = memberPath;

  while (current.parentPath) {
    const parent = current.parentPath;

    if (parent.isAssignmentExpression() && parent.node.left === current.node) {
      return parent;
    }

    if (
      (parent.isForInStatement() || parent.isForOfStatement()) &&
      parent.node.left === current.node
    ) {
      return parent;
    }

    if (
      parent.isArrayPattern() ||
      parent.isObjectPattern() ||
      parent.isAssignmentPattern() ||
      parent.isRestElement() ||
      (parent.isObjectProperty() && parent.node.value === current.node)
    ) {
      current = parent;
      continue;
    }

    return null;
  }

  return null;
}

function patternContainsTarget(pattern: t.Node, target: t.Node): boolean {
  if (pattern === target) {
    return true;
  }

  if (t.isAssignmentPattern(pattern)) {
    return patternContainsTarget(pattern.left, target);
  }

  if (t.isRestElement(pattern)) {
    return patternContainsTarget(pattern.argument, target);
  }

  if (t.isObjectPattern(pattern)) {
    return pattern.properties.some((property) =>
      t.isObjectProperty(property)
        ? patternContainsTarget(property.value, target)
        : t.isRestElement(property) &&
          patternContainsTarget(property.argument, target)
    );
  }

  if (t.isArrayPattern(pattern)) {
    return pattern.elements.some(
      (element) => element != null && patternContainsTarget(element, target)
    );
  }

  return false;
}

function matchObjectPatternValue(
  value: t.Node | null | undefined,
  property: t.ObjectProperty
) {
  if (!value) {
    return null;
  }

  if (!t.isObjectExpression(value)) {
    return UNKNOWN_VALUE_NODE;
  }

  const key = staticObjectPropertyName(property);

  if (key === null) {
    return UNKNOWN_VALUE_NODE;
  }

  // Object literal properties are evaluated in order and later keys override
  // earlier keys; spreads after a match may also override it.
  let matched: t.Node | null = null;

  for (const rhs of value.properties) {
    if (t.isSpreadElement(rhs)) {
      matched = UNKNOWN_VALUE_NODE;
      continue;
    }

    if (t.isObjectMethod(rhs)) {
      const rhsKey = staticObjectMethodKey(rhs);

      if (rhsKey === null) {
        matched = UNKNOWN_VALUE_NODE;
      } else if (rhsKey === key) {
        matched = rhs.kind === "get" ? UNKNOWN_VALUE_NODE : null;
      }

      continue;
    }

    if (t.isObjectProperty(rhs)) {
      const rhsKey = staticObjectPropertyName(rhs);

      if (rhsKey === null) {
        matched = UNKNOWN_VALUE_NODE;
      } else if (rhsKey === key) {
        matched = rhs.value;
      }
    }
  }

  return matched;
}

function staticObjectMethodKey(method: t.ObjectMethod) {
  if (!method.computed) {
    if (t.isIdentifier(method.key)) {
      return method.key.name;
    }

    if (t.isBigIntLiteral(method.key)) {
      return String(method.key.value);
    }
  }

  if (t.isStringLiteral(method.key)) {
    return method.key.value;
  }

  if (t.isNumericLiteral(method.key)) {
    return String(method.key.value);
  }

  return null;
}

function extractPatternTargetValues(
  pattern: t.Node | null | undefined,
  target: t.Node,
  value: t.Node | null | undefined,
  scope: Scope
): t.Node[] {
  if (!pattern || !patternContainsTarget(pattern, target)) {
    return [];
  }

  if (pattern === target) {
    return [value ?? UNKNOWN_VALUE_NODE];
  }

  if (t.isAssignmentPattern(pattern)) {
    return [
      ...extractPatternTargetValues(pattern.left, target, value, scope),
      ...extractPatternTargetValues(pattern.left, target, pattern.right, scope),
    ];
  }

  if (t.isRestElement(pattern)) {
    return [value ?? UNKNOWN_VALUE_NODE];
  }

  const results: t.Node[] = [];

  if (t.isObjectPattern(pattern)) {
    for (const property of pattern.properties) {
      if (t.isRestElement(property)) {
        if (patternContainsTarget(property.argument, target)) {
          results.push(value ?? UNKNOWN_VALUE_NODE);
        }

        continue;
      }

      if (
        !t.isObjectProperty(property) ||
        !patternContainsTarget(property.value, target)
      ) {
        continue;
      }

      const matched = matchObjectPatternValue(value, property);

      if (matched) {
        results.push(
          ...extractPatternTargetValues(property.value, target, matched, scope)
        );
      }
    }

    return results;
  }

  if (t.isArrayPattern(pattern)) {
    const arrayValue = resolvePatternArrayExpression(value, scope);

    for (const [index, element] of pattern.elements.entries()) {
      if (!element || !patternContainsTarget(element, target)) {
        continue;
      }

      if (t.isRestElement(element)) {
        results.push(value ?? UNKNOWN_VALUE_NODE);
        continue;
      }

      if (!arrayValue) {
        results.push(UNKNOWN_VALUE_NODE);
        continue;
      }

      const hasEarlierSpread = arrayValue.elements
        .slice(0, index + 1)
        .some((entry) => entry && t.isSpreadElement(entry));

      if (hasEarlierSpread) {
        results.push(UNKNOWN_VALUE_NODE);
        continue;
      }

      const rhs = arrayValue.elements[index];

      if (rhs && !t.isSpreadElement(rhs) && t.isExpression(rhs)) {
        results.push(
          ...extractPatternTargetValues(element, target, rhs, scope)
        );
      } else {
        results.push(UNKNOWN_VALUE_NODE);
      }
    }
  }

  return results;
}

function resolvePatternArrayExpression(
  value: t.Node | null | undefined,
  scope: Scope
) {
  const node = unwrapValueNode(value);

  if (!node || isUnknownValueNode(node)) {
    return null;
  }

  if (t.isArrayExpression(node)) {
    return node;
  }

  if (!t.isIdentifier(node)) {
    return null;
  }

  const binding = scope.getBinding(node.name);

  if (
    !binding ||
    !binding.constant ||
    !binding.path.isVariableDeclarator() ||
    !binding.path.node.init ||
    !t.isIdentifier(binding.path.node.id, { name: node.name }) ||
    !bindingReferencesAreReadStable(binding, node)
  ) {
    return null;
  }

  const init = unwrapValueNode(binding.path.node.init);

  return init && t.isArrayExpression(init) ? init : null;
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
