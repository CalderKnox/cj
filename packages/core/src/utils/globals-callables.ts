import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

/** Candidate function value together with the scope used to resolve its body. */
export interface CallableInfo {
  readonly node: t.Function;
  readonly scope: Scope | null;
}

/** Collect expression-valued return sites, excluding nested functions and classes. */
export function functionReturnArguments(functionNode: t.Function) {
  const { body } = functionNode;

  if (!t.isBlockStatement(body)) {
    return [body];
  }

  const returned: (t.Expression | null)[] = [];
  collectReturnArguments(body, returned);

  return returned;
}

function collectReturnArguments(
  node: t.Node | null | undefined,
  returned: (t.Expression | null)[]
) {
  if (!node || t.isFunction(node) || t.isClass(node)) {
    return;
  }

  if (t.isReturnStatement(node)) {
    returned.push(node.argument ?? null);

    return;
  }

  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const child = Reflect.get(node, key);

    if (Array.isArray(child)) {
      for (const item of child) {
        if (isAstNode(item)) {
          collectReturnArguments(item, returned);
        }
      }
    } else if (isAstNode(child)) {
      collectReturnArguments(child, returned);
    }
  }
}

function isAstNode(value: unknown): value is t.Node {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof value.type === "string"
  );
}

/**
 * 调用目标解析为本地函数声明 / 函数表达式 / 箭头函数（含 IIFE、
 * `var f; f = function () {}`、条件 / 逻辑选择与工厂返回的工厂），
 * 并尽量带回函数自身作用域。
 */
export type CallableSeen = Set<Binding | t.Function>;

type CallableInfosOfExpression = (
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  seen: CallableSeen
) => CallableInfo[];

/** Resolve an expression that may evaluate to one or more local callables. */
export const callableInfosOfExpression: CallableInfosOfExpression = (
  node,
  scope,
  seen
) => {
  if (!node) {
    return [];
  }

  if (t.isParenthesizedExpression(node)) {
    return callableInfosOfExpression(node.expression, scope, seen);
  }

  if (t.isSequenceExpression(node)) {
    const last = node.expressions.at(-1);

    return last ? callableInfosOfExpression(last, scope, seen) : [];
  }

  if (t.isConditionalExpression(node)) {
    return [
      ...callableInfosOfExpression(node.consequent, scope, seen),
      ...callableInfosOfExpression(node.alternate, scope, seen),
    ];
  }

  if (t.isLogicalExpression(node)) {
    return [
      ...callableInfosOfExpression(node.left, scope, seen),
      ...callableInfosOfExpression(node.right, scope, seen),
    ];
  }

  if (isFunctionNode(node)) {
    return [{ node, scope: scope ?? null }];
  }

  if (t.isIdentifier(node)) {
    const binding = scope?.getBinding(node.name);

    return binding ? callableInfosOfBinding(binding, seen) : [];
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    return callableInfosOfMember(node, scope, seen);
  }

  if (t.isCallExpression(node)) {
    return callableInfosReturnedByCall(node, scope, seen);
  }

  return [];
};

interface CallableValueSource {
  readonly node: t.Node;
  readonly scope: Scope | null | undefined;
}

type ExpressionValueSources = (
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  seen: CallableSeen
) => CallableValueSource[];

/** Resolve an expression to the literal/callable container values it may produce. */
const expressionValueSources: ExpressionValueSources = (node, scope, seen) => {
  if (!node) {
    return [];
  }

  if (t.isParenthesizedExpression(node)) {
    return expressionValueSources(node.expression, scope, seen);
  }

  if (t.isSequenceExpression(node)) {
    const last = node.expressions.at(-1);

    return last ? expressionValueSources(last, scope, seen) : [];
  }

  if (t.isConditionalExpression(node)) {
    return [
      ...expressionValueSources(node.consequent, scope, seen),
      ...expressionValueSources(node.alternate, scope, seen),
    ];
  }

  if (t.isLogicalExpression(node)) {
    return [
      ...expressionValueSources(node.left, scope, seen),
      ...expressionValueSources(node.right, scope, seen),
    ];
  }

  if (t.isAssignmentExpression(node) && node.operator === "=") {
    return expressionValueSources(node.right, scope, seen);
  }

  if (
    t.isObjectExpression(node) ||
    t.isArrayExpression(node) ||
    isFunctionNode(node)
  ) {
    return [{ node, scope }];
  }

  if (t.isIdentifier(node)) {
    const binding = scope?.getBinding(node.name);

    if (!binding || seen.has(binding)) {
      return [];
    }

    seen.add(binding);

    try {
      return bindingContainerValueSources(binding, seen);
    } finally {
      seen.delete(binding);
    }
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const key = staticCallableMemberKey(node);

    return key == null
      ? []
      : memberValueSourcesOf(node.object, key, scope, seen);
  }

  if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
    return callReturnValueSources(node, scope, seen);
  }

  return [];
};

function bindingContainerValueSources(binding: Binding, seen: CallableSeen) {
  const results: CallableValueSource[] = [];
  const bindingPath = binding.path;

  if (bindingPath.isFunctionDeclaration()) {
    results.push({ node: bindingPath.node, scope: bindingPath.scope });
  } else if (bindingPath.isVariableDeclarator()) {
    const { id, init } = bindingPath.node;

    if (init && t.isIdentifier(id)) {
      results.push(...expressionValueSources(init, binding.scope, seen));
    }
  }

  for (const violation of binding.constantViolations) {
    if (
      violation.isAssignmentExpression() &&
      violation.node.operator === "=" &&
      t.isIdentifier(violation.node.left, {
        name: binding.identifier.name,
      })
    ) {
      results.push(
        ...expressionValueSources(violation.node.right, violation.scope, seen)
      );
    }
  }

  return results;
}

type CallReturnValueSources = (
  callNode: t.CallExpression | t.OptionalCallExpression,
  scope: Scope | null | undefined,
  seen: CallableSeen
) => CallableValueSource[];
const callReturnValueSources: CallReturnValueSources = (
  callNode,
  scope,
  seen
) => {
  const results: CallableValueSource[] = [];

  for (const callee of callableInfosOfExpression(
    callNode.callee,
    scope,
    seen
  )) {
    if (seen.has(callee.node)) {
      continue;
    }

    seen.add(callee.node);

    try {
      const returnScope = callee.scope ?? scope;

      for (const expression of functionReturnArguments(callee.node)) {
        if (expression) {
          results.push(
            ...expressionValueSources(expression, returnScope, seen)
          );
        }
      }
    } finally {
      seen.delete(callee.node);
    }
  }

  return results;
};

type MemberValueSourcesOf = (
  objectNode: t.Node | null | undefined,
  key: string,
  scope: Scope | null | undefined,
  seen: CallableSeen
) => CallableValueSource[];
const memberValueSourcesOf: MemberValueSourcesOf = (
  objectNode,
  key,
  scope,
  seen
) => {
  const results: CallableValueSource[] = [];

  for (const candidate of expressionValueSources(objectNode, scope, seen)) {
    const node = unwrapExpressionNode(candidate.node);

    if (!node) {
      continue;
    }

    if (t.isObjectExpression(node)) {
      results.push(
        ...objectMemberValueSources(node, key, candidate.scope, seen)
      );
    } else if (t.isArrayExpression(node)) {
      results.push(
        ...arrayMemberValueSources(node, key, candidate.scope, seen)
      );
    }
  }

  return results;
};

function objectMemberValueSources(
  node: t.ObjectExpression,
  key: string,
  scope: Scope | null | undefined,
  seen: CallableSeen
) {
  const results: CallableValueSource[] = [];

  for (const property of node.properties) {
    if (t.isSpreadElement(property)) {
      results.push(
        ...memberValueSourcesOf(property.argument, key, scope, seen)
      );
      continue;
    }

    if (t.isObjectMethod(property)) {
      if (staticObjectMemberKey(property) !== key) {
        continue;
      }

      if (property.kind === "get") {
        for (const expression of functionReturnArguments(property)) {
          if (expression) {
            results.push({ node: expression, scope });
          }
        }
      }

      continue;
    }

    if (t.isObjectProperty(property)) {
      const staticKey = staticObjectMemberKey(property);

      if (staticKey == null ? property.computed : staticKey === key) {
        results.push({ node: property.value, scope });
      }
    }
  }

  return results;
}

function arrayMemberValueSources(
  node: t.ArrayExpression,
  key: string,
  scope: Scope | null | undefined,
  seen: CallableSeen
) {
  const index = arrayIndexFromKey(key);

  if (index == null) {
    return [];
  }

  const hasEarlierSpread = node.elements
    .slice(0, index + 1)
    .some((element) => element !== null && t.isSpreadElement(element));

  if (!hasEarlierSpread) {
    const target = node.elements[index];

    return target && !t.isSpreadElement(target)
      ? [{ node: target, scope }]
      : [];
  }

  return allArrayValueSources(node.elements, scope, seen);
}

function allArrayValueSources(
  elements: readonly (t.Expression | t.SpreadElement | null)[],
  scope: Scope | null | undefined,
  seen: CallableSeen
): CallableValueSource[] {
  const results: CallableValueSource[] = [];

  for (const element of elements) {
    if (!element) {
      continue;
    }

    if (!t.isSpreadElement(element)) {
      results.push({ node: element, scope });
      continue;
    }

    for (const source of expressionValueSources(
      element.argument,
      scope,
      seen
    )) {
      const candidate = unwrapExpressionNode(source.node);

      if (candidate && t.isArrayExpression(candidate)) {
        results.push(
          ...allArrayValueSources(candidate.elements, source.scope, seen)
        );
      }
    }
  }

  return results;
}

type CallableInfosOfPath = (
  path: NodePath<t.Node | null> | null | undefined,
  seen: CallableSeen
) => CallableInfo[];

const callableInfosOfPath: CallableInfosOfPath = (path, seen) => {
  if (!path?.node) {
    return [];
  }

  if (path.isParenthesizedExpression()) {
    return callableInfosOfPath(path.get("expression"), seen);
  }

  if (path.isSequenceExpression()) {
    const expressions = path.get("expressions");
    const last = expressions.at(-1);

    return last ? callableInfosOfPath(last, seen) : [];
  }

  if (path.isConditionalExpression()) {
    return [
      ...callableInfosOfPath(path.get("consequent"), seen),
      ...callableInfosOfPath(path.get("alternate"), seen),
    ];
  }

  if (path.isLogicalExpression()) {
    return [
      ...callableInfosOfPath(path.get("left"), seen),
      ...callableInfosOfPath(path.get("right"), seen),
    ];
  }

  if (path.isFunctionExpression() || path.isArrowFunctionExpression()) {
    return [{ node: path.node, scope: path.scope }];
  }

  if (path.isIdentifier()) {
    const binding = path.scope.getBinding(path.node.name);

    return binding ? callableInfosOfBinding(binding, seen) : [];
  }

  if (path.isMemberExpression() || path.isOptionalMemberExpression()) {
    const key = staticCallableMemberKey(path.node);

    return key == null
      ? []
      : callableInfosFromObjectPath(path.get("object"), key, seen);
  }

  if (path.isCallExpression() || path.isOptionalCallExpression()) {
    return callableInfosReturnedByCall(path.node, path.scope, seen);
  }

  return [];
};

type CallableInfosOfBinding = (
  binding: Binding,
  seen: CallableSeen
) => CallableInfo[];

const callableInfosOfBinding: CallableInfosOfBinding = (binding, seen) => {
  if (seen.has(binding)) {
    return [];
  }

  seen.add(binding);

  try {
    const results: CallableInfo[] = [];
    const bindingPath = binding.path;

    if (bindingPath.isFunctionDeclaration()) {
      results.push({ node: bindingPath.node, scope: bindingPath.scope });
    } else if (bindingPath.isVariableDeclarator()) {
      const { id } = bindingPath.node;

      results.push(...callableInfosOfPath(bindingPath.get("init"), seen));

      if (!t.isIdentifier(id)) {
        for (const expression of defaultExpressionsForBinding(
          id,
          binding.identifier
        )) {
          results.push(
            ...callableInfosOfExpression(expression, binding.scope, seen)
          );
        }
      }
    }

    if (binding.kind === "param" || bindingPath.isAssignmentPattern()) {
      for (const expression of defaultExpressionsForBinding(
        bindingPath.node,
        binding.identifier
      )) {
        results.push(
          ...callableInfosOfExpression(expression, binding.scope, seen)
        );
      }
    }

    for (const violation of binding.constantViolations) {
      if (!violation.isAssignmentExpression()) {
        continue;
      }

      const { left, operator } = violation.node;

      if (
        operator === "=" &&
        t.isIdentifier(left, { name: binding.identifier.name })
      ) {
        results.push(...callableInfosOfPath(violation.get("right"), seen));
      }
    }

    return results;
  } finally {
    seen.delete(binding);
  }
};

type CallableInfosFromObjectPath = (
  objectPath: NodePath<t.Node | null> | null | undefined,
  key: string,
  seen: CallableSeen
) => CallableInfo[];

const callableInfosFromObjectPath: CallableInfosFromObjectPath = (
  objectPath,
  key,
  seen
) => {
  if (!objectPath?.node) {
    return [];
  }

  if (objectPath.isParenthesizedExpression()) {
    return callableInfosFromObjectPath(objectPath.get("expression"), key, seen);
  }

  if (objectPath.isSequenceExpression()) {
    const expressions = objectPath.get("expressions");
    const last = expressions.at(-1);

    return last ? callableInfosFromObjectPath(last, key, seen) : [];
  }

  if (objectPath.isConditionalExpression()) {
    return [
      ...callableInfosFromObjectPath(objectPath.get("consequent"), key, seen),
      ...callableInfosFromObjectPath(objectPath.get("alternate"), key, seen),
    ];
  }

  if (objectPath.isLogicalExpression()) {
    return [
      ...callableInfosFromObjectPath(objectPath.get("left"), key, seen),
      ...callableInfosFromObjectPath(objectPath.get("right"), key, seen),
    ];
  }

  if (objectPath.isObjectExpression()) {
    const results: CallableInfo[] = [];

    for (const propertyPath of objectPath.get("properties")) {
      if (propertyPath.isSpreadElement()) {
        results.push(
          ...callableInfosFromObjectPath(
            propertyPath.get("argument"),
            key,
            seen
          )
        );

        continue;
      }

      if (propertyPath.isObjectMethod()) {
        if (staticObjectMemberKey(propertyPath.node) === key) {
          results.push({
            node: propertyPath.node,
            scope: propertyPath.scope,
          });
        }

        continue;
      }

      if (!propertyPath.isObjectProperty()) {
        continue;
      }

      if (staticObjectMemberKey(propertyPath.node) !== key) {
        continue;
      }

      results.push(...callableInfosOfPath(propertyPath.get("value"), seen));
    }

    return results;
  }

  if (objectPath.isArrayExpression()) {
    return callableInfosFromArrayPath(objectPath, key, seen);
  }

  if (
    objectPath.isMemberExpression() ||
    objectPath.isOptionalMemberExpression()
  ) {
    return callableInfosOfMemberObject(
      objectPath.node,
      key,
      objectPath.scope,
      seen
    );
  }

  if (objectPath.isCallExpression() || objectPath.isOptionalCallExpression()) {
    return callableInfosOfMemberOnCall(
      objectPath.node,
      key,
      objectPath.scope,
      seen
    );
  }

  if (objectPath.isIdentifier()) {
    const binding = objectPath.scope.getBinding(objectPath.node.name);

    if (!binding || seen.has(binding)) {
      return [];
    }

    seen.add(binding);

    try {
      const results: CallableInfo[] = [];

      if (binding.path.isVariableDeclarator()) {
        results.push(
          ...callableInfosFromObjectPath(binding.path.get("init"), key, seen)
        );
      }

      results.push(...callableInfosFromBindingMemberWrites(binding, key, seen));

      return results;
    } finally {
      seen.delete(binding);
    }
  }

  return [];
};

type CallableInfosOfMemberObject = (
  objectNode: t.Node,
  key: string,
  scope: Scope | null | undefined,
  seen: CallableSeen
) => CallableInfo[];

const callableInfosOfMemberObject: CallableInfosOfMemberObject = (
  objectNode,
  key,
  scope,
  seen
) => {
  const node = unwrapExpressionNode(objectNode);

  if (!node) {
    return [];
  }

  if (t.isConditionalExpression(node)) {
    return [
      ...callableInfosOfMemberObject(node.consequent, key, scope, seen),
      ...callableInfosOfMemberObject(node.alternate, key, scope, seen),
    ];
  }

  if (t.isLogicalExpression(node)) {
    return [
      ...callableInfosOfMemberObject(node.left, key, scope, seen),
      ...callableInfosOfMemberObject(node.right, key, scope, seen),
    ];
  }

  if (t.isObjectExpression(node)) {
    return callableInfosFromRawObject(node, key, scope, seen);
  }

  if (t.isArrayExpression(node)) {
    return callableInfosFromRawArray(node, key, scope, seen);
  }

  if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
    return callableInfosOfMemberOnCall(node, key, scope, seen);
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const innerKey = staticCallableMemberKey(node);

    if (innerKey == null) {
      return [];
    }

    const results: CallableInfo[] = [];

    for (const source of memberValueSourcesOf(
      node.object,
      innerKey,
      scope,
      seen
    )) {
      results.push(
        ...callableInfosOfMemberObject(source.node, key, source.scope, seen)
      );
    }

    return results;
  }

  if (!t.isIdentifier(node)) {
    return [];
  }

  const binding = scope?.getBinding(node.name);

  if (!binding || seen.has(binding)) {
    return [];
  }

  seen.add(binding);

  try {
    const results: CallableInfo[] = [];

    if (binding.path.isVariableDeclarator()) {
      results.push(
        ...callableInfosFromObjectPath(binding.path.get("init"), key, seen)
      );
    }

    results.push(...callableInfosFromBindingMemberWrites(binding, key, seen));

    return results;
  } finally {
    seen.delete(binding);
  }
};

type CallableInfosOFMember = (
  node: t.MemberExpression | t.OptionalMemberExpression,
  scope: Scope | null | undefined,
  seen: CallableSeen
) => CallableInfo[];

const callableInfosOfMember: CallableInfosOFMember = (node, scope, seen) => {
  const key = staticCallableMemberKey(node);

  if (key == null) {
    return [];
  }

  return callableInfosOfMemberObject(node.object, key, scope, seen);
};

type CallableInfosFromArrayPath = (
  arrayPath: NodePath<t.ArrayExpression>,
  key: string,
  seen: CallableSeen
) => CallableInfo[];

const callableInfosFromArrayPath: CallableInfosFromArrayPath = (
  arrayPath,
  key,
  seen
) => {
  const index = arrayIndexFromKey(key);

  if (index == null) {
    return [];
  }

  // SAFETY: Babel child path arrays may include nullable path slots; callableInfosOfPath skips paths without nodes.
  const elements = arrayPath.get("elements") as readonly NodePath[];
  const hasEarlierSpread = elements
    .slice(0, index + 1)
    .some((elementPath) => elementPath.node && elementPath.isSpreadElement());

  if (!hasEarlierSpread) {
    const target = elements[index];

    return target?.node && !target.isSpreadElement()
      ? callableInfosOfPath(target, seen)
      : [];
  }

  return callableInfosOfAllArrayElements(elements, seen);
};

type CallableInfosOfAllArrayElements = (
  elements: readonly NodePath[],
  seen: CallableSeen
) => CallableInfo[];

const callableInfosOfAllArrayElements: CallableInfosOfAllArrayElements = (
  elements,
  seen
) => {
  const results: CallableInfo[] = [];

  for (const elementPath of elements) {
    if (!elementPath?.node) {
      continue;
    }

    if (elementPath.isSpreadElement()) {
      const argumentPath = elementPath.get("argument");

      for (const source of expressionValueSources(
        argumentPath.node,
        argumentPath.scope,
        seen
      )) {
        const candidate = unwrapExpressionNode(source.node);

        if (candidate && t.isArrayExpression(candidate)) {
          results.push(
            ...callableInfosOfAllRawArrayElements(
              candidate.elements,
              source.scope,
              seen
            )
          );
        }
      }

      continue;
    }

    results.push(...callableInfosOfPath(elementPath, seen));
  }

  return results;
};

type CallableInfosFromRawArray = (
  node: t.ArrayExpression,
  key: string,
  scope: Scope | null | undefined,
  seen: CallableSeen
) => CallableInfo[];

const callableInfosFromRawArray: CallableInfosFromRawArray = (
  node,
  key,
  scope,
  seen
) => {
  const index = arrayIndexFromKey(key);

  if (index == null) {
    return [];
  }

  const hasEarlierSpread = node.elements
    .slice(0, index + 1)
    .some((element) => element !== null && t.isSpreadElement(element));

  if (!hasEarlierSpread) {
    const target = node.elements[index];

    return target && !t.isSpreadElement(target)
      ? callableInfosOfExpression(target, scope, seen)
      : [];
  }

  return callableInfosOfAllRawArrayElements(node.elements, scope, seen);
};

type CallableInfosOfAllRawArrayElements = (
  elements: readonly (t.Expression | t.SpreadElement | null)[],
  scope: Scope | null | undefined,
  seen: CallableSeen
) => CallableInfo[];

const callableInfosOfAllRawArrayElements: CallableInfosOfAllRawArrayElements = (
  elements,
  scope,
  seen
) => {
  const results: CallableInfo[] = [];

  for (const element of elements) {
    if (!element) {
      continue;
    }

    if (t.isSpreadElement(element)) {
      for (const source of expressionValueSources(
        element.argument,
        scope,
        seen
      )) {
        const candidate = unwrapExpressionNode(source.node);

        if (candidate && t.isArrayExpression(candidate)) {
          results.push(
            ...callableInfosOfAllRawArrayElements(
              candidate.elements,
              source.scope,
              seen
            )
          );
        }
      }

      continue;
    }

    results.push(...callableInfosOfExpression(element, scope, seen));
  }

  return results;
};

type CallableInfosOfMemberOnCall = (
  callNode: t.CallExpression | t.OptionalCallExpression,
  key: string,
  scope: Scope | null | undefined,
  seen: CallableSeen
) => CallableInfo[];

const callableInfosOfMemberOnCall: CallableInfosOfMemberOnCall = (
  callNode,
  key,
  scope,
  seen
) => {
  const results: CallableInfo[] = [];
  const callees = callableInfosOfExpression(callNode.callee, scope, seen);

  for (const callee of callees) {
    if (seen.has(callee.node)) {
      continue;
    }

    seen.add(callee.node);

    try {
      const returnScope = callee.scope ?? scope;

      for (const expression of functionReturnArguments(callee.node)) {
        if (!expression) {
          continue;
        }

        results.push(
          ...callableInfosOfMemberObject(expression, key, returnScope, seen)
        );
      }
    } finally {
      seen.delete(callee.node);
    }
  }

  return results;
};

type CallableInfosFromBindingMemberWrites = (
  binding: Binding,
  key: string,
  seen: CallableSeen
) => CallableInfo[];

const callableInfosFromBindingMemberWrites: CallableInfosFromBindingMemberWrites =
  (binding, key, seen) => {
    const results: CallableInfo[] = [];

    for (const reference of binding.referencePaths) {
      const memberPath = reference.parentPath;

      if (!memberPath?.node) {
        continue;
      }

      if (
        (!memberPath.isMemberExpression() &&
          !memberPath.isOptionalMemberExpression()) ||
        memberPath.node.object !== reference.node
      ) {
        continue;
      }

      if (staticCallableMemberKey(memberPath.node) !== key) {
        continue;
      }

      const assignmentPath = memberPath.parentPath;

      if (
        !assignmentPath?.isAssignmentExpression() ||
        assignmentPath.node.left !== memberPath.node ||
        !(
          assignmentPath.node.operator === "=" ||
          assignmentPath.node.operator === "||=" ||
          assignmentPath.node.operator === "&&=" ||
          assignmentPath.node.operator === "??="
        )
      ) {
        continue;
      }

      results.push(...callableInfosOfPath(assignmentPath.get("right"), seen));
    }

    return results;
  };

function staticCallableMemberKey(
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

function arrayIndexFromKey(key: string) {
  return /^(?:0|[1-9]\d*)$/.test(key) && Number.isSafeInteger(Number(key))
    ? Number(key)
    : null;
}

type CallableInfosFromRawObject = (
  node: t.ObjectExpression,
  key: string,
  scope: Scope | null | undefined,
  seen: CallableSeen
) => CallableInfo[];

const callableInfosFromRawObject: CallableInfosFromRawObject = (
  node,
  key,
  scope,
  seen
) => {
  const results: CallableInfo[] = [];

  for (const property of node.properties) {
    if (t.isSpreadElement(property)) {
      results.push(
        ...callableInfosOfMemberObject(property.argument, key, scope, seen)
      );

      continue;
    }

    if (staticObjectMemberKey(property) !== key) {
      continue;
    }

    if (t.isObjectMethod(property)) {
      results.push({ node: property, scope: scope ?? null });

      continue;
    }

    if (t.isObjectProperty(property)) {
      results.push(...callableInfosOfExpression(property.value, scope, seen));
    }
  }

  return results;
};

type CallableInfosReturnedByCall = (
  callNode: t.CallExpression | t.OptionalCallExpression,
  scope: Scope | null | undefined,
  seen: CallableSeen
) => CallableInfo[];

const callableInfosReturnedByCall: CallableInfosReturnedByCall = (
  callNode,
  scope,
  seen
) => {
  const results: CallableInfo[] = [];
  const callees = callableInfosOfExpression(callNode.callee, scope, seen);

  for (const callee of callees) {
    if (seen.has(callee.node)) {
      continue;
    }

    seen.add(callee.node);

    try {
      const returned = functionReturnArguments(callee.node);
      const returnScope = callee.scope ?? scope;

      for (const expression of returned) {
        if (!expression) {
          continue;
        }

        results.push(
          ...callableInfosOfExpression(expression, returnScope, seen)
        );
      }
    } finally {
      seen.delete(callee.node);
    }
  }

  return results;
};

function unwrapExpressionNode(node: t.Node | null | undefined) {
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

type PatternContainsTarget = (pattern: t.Node, target: t.Identifier) => boolean;

const patternContainsTarget: PatternContainsTarget = (pattern, target) => {
  if (t.isIdentifier(pattern)) {
    return pattern.name === target.name;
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
};

type DefaultExpressionsForBinding = (
  pattern: t.Node,
  target: t.Identifier
) => t.Expression[];

const defaultExpressionsForBinding: DefaultExpressionsForBinding = (
  pattern,
  target
) => {
  if (t.isIdentifier(pattern)) {
    return [];
  }

  if (t.isAssignmentPattern(pattern)) {
    return patternContainsTarget(pattern.left, target)
      ? [pattern.right, ...defaultExpressionsForBinding(pattern.left, target)]
      : [];
  }

  if (t.isObjectPattern(pattern)) {
    return pattern.properties.flatMap((property) => {
      if (t.isObjectProperty(property)) {
        return defaultExpressionsForBinding(property.value, target);
      }

      if (t.isRestElement(property)) {
        return defaultExpressionsForBinding(property.argument, target);
      }

      return [];
    });
  }

  if (t.isArrayPattern(pattern)) {
    return pattern.elements.flatMap((element) =>
      element ? defaultExpressionsForBinding(element, target) : []
    );
  }

  if (t.isRestElement(pattern)) {
    return defaultExpressionsForBinding(pattern.argument, target);
  }

  return [];
};

function staticObjectMemberKey(property: t.ObjectProperty | t.ObjectMethod) {
  if (!property.computed) {
    if (t.isIdentifier(property.key)) {
      return property.key.name;
    }

    if (t.isBigIntLiteral(property.key)) {
      return String(property.key.value);
    }
  }

  if (t.isStringLiteral(property.key)) {
    return property.key.value;
  }

  if (t.isNumericLiteral(property.key)) {
    return String(property.key.value);
  }

  return null;
}

function isFunctionNode(
  node: t.Node | null | undefined
): node is t.FunctionExpression | t.ArrowFunctionExpression {
  return t.isFunctionExpression(node) || t.isArrowFunctionExpression(node);
}
