import type { Scope } from "@babel/traverse";
import * as t from "@babel/types";

import {
  UNKNOWN_VALUE_NODE,
  isUnknownValueNode,
} from "./globals-alias-values.js";
import type { ExpressionSource } from "./globals-alias-values.js";
import {
  arrayPatternIndex,
  extractArrayLiteralElement,
  extractArrayPatternSources,
  extractObjectPatternSources,
  staticPatternKey,
  unwrapPatternSource,
} from "./globals-getter-patterns.js";

type GetterReturnSources = (
  method: t.ObjectMethod,
  scope: Scope
) => ExpressionSource[];

type LocalValueMap = Map<string, t.Node[]>;

interface GetterExpansionBudget {
  remaining: number;
  overflow: boolean;
}

const MAX_GETTER_EXPANSION_SOURCES = 256;
const MAX_GETTER_EXPANSION_DEPTH = 32;

function createExpansionBudget() {
  return { remaining: MAX_GETTER_EXPANSION_SOURCES, overflow: false };
}

function consumeExpansionBudget(budget: GetterExpansionBudget, count = 1) {
  if (budget.overflow) {
    return false;
  }

  budget.remaining -= count;

  if (budget.remaining < 0) {
    budget.overflow = true;
    return false;
  }

  return true;
}

function addLocalValue(locals: LocalValueMap, name: string, value: t.Node) {
  const values = locals.get(name) ?? [];

  if (!values.includes(value)) {
    values.push(value);
  }

  locals.set(name, values);
}

function getterLocalValues(
  node: t.Node | null | undefined,
  locals: LocalValueMap,
  declared: Set<string>
) {
  if (!node) {
    return;
  }

  if (t.isFunctionDeclaration(node)) {
    if (node.id) {
      addLocalValue(locals, node.id.name, node);
      declared.add(node.id.name);
    }

    return;
  }

  if (t.isFunction(node) || t.isClass(node)) {
    return;
  }

  if (t.isVariableDeclarator(node)) {
    recordPatternValues(node.id, node.init ?? null, true, locals, declared);
  } else if (t.isAssignmentExpression(node)) {
    recordAssignmentTarget(
      node.left,
      node.right,
      node.operator,
      locals,
      declared
    );
  } else if (t.isUpdateExpression(node)) {
    recordUpdateTarget(node.argument, locals);
  } else if (t.isUnaryExpression(node) && node.operator === "delete") {
    recordMemberMutation(node.argument, locals);
  } else if (t.isForOfStatement(node)) {
    recordLoopWrite(node.left, node.right, false, locals, declared);
  } else if (t.isForInStatement(node)) {
    recordLoopWrite(node.left, null, true, locals, declared);
  }

  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const child = Reflect.get(node, key);

    if (Array.isArray(child)) {
      for (const item of child) {
        if (isAstNode(item)) {
          getterLocalValues(item, locals, declared);
        }
      }
    } else if (isAstNode(child)) {
      getterLocalValues(child, locals, declared);
    }
  }
}

function recordAssignmentTarget(
  left: t.Node,
  right: t.Node,
  operator: string,
  locals: LocalValueMap,
  declared: Set<string>
) {
  if (t.isIdentifier(left)) {
    if (
      operator === "=" ||
      operator === "||=" ||
      operator === "&&=" ||
      operator === "??="
    ) {
      addLocalValue(locals, left.name, right);
    } else {
      addLocalValue(locals, left.name, UNKNOWN_VALUE_NODE);
    }

    return;
  }

  if (t.isObjectPattern(left) || t.isArrayPattern(left)) {
    if (operator === "=") {
      recordPatternValues(left, right, false, locals, declared);
    } else {
      markPatternUnknown(left, false, locals, declared);
    }

    return;
  }

  recordMemberMutation(left, locals);
}

function recordUpdateTarget(argument: t.Node, locals: LocalValueMap) {
  if (t.isIdentifier(argument)) {
    addLocalValue(locals, argument.name, UNKNOWN_VALUE_NODE);

    return;
  }

  recordMemberMutation(argument, locals);
}

function recordLoopWrite(
  left: t.Node,
  right: t.Node | null,
  isForIn: boolean,
  locals: LocalValueMap,
  declared: Set<string>
) {
  const declaration = t.isVariableDeclaration(left);
  const targets = declaration
    ? left.declarations.map((declarator) => declarator.id)
    : [left];

  for (const target of targets) {
    if (t.isIdentifier(target)) {
      if (declaration) {
        declared.add(target.name);
      }

      if (!isForIn && right) {
        const elements = staticArrayIterableElements(right);

        if (elements) {
          for (const element of elements) {
            if (element) {
              addLocalValue(locals, target.name, element);
            }
          }
        } else {
          addLocalValue(locals, target.name, UNKNOWN_VALUE_NODE);
        }
      } else {
        addLocalValue(locals, target.name, UNKNOWN_VALUE_NODE);
      }

      continue;
    }

    markPatternUnknown(target, declaration, locals, declared);
  }
}

function staticArrayIterableElements(node: t.Node | null | undefined) {
  const current = unwrapPatternSource(node);

  if (!current || !t.isArrayExpression(current)) {
    return null;
  }

  const elements: (t.Expression | null)[] = [];

  for (const element of current.elements) {
    if (element === null) {
      elements.push(null);
      continue;
    }

    if (t.isSpreadElement(element)) {
      return null;
    }

    elements.push(element);
  }

  return elements;
}

function recordMemberMutation(
  node: t.Node | null | undefined,
  locals: LocalValueMap
) {
  const root = memberRootIdentifier(node);

  if (root) {
    addLocalValue(locals, root.name, UNKNOWN_VALUE_NODE);
  }
}

function memberRootIdentifier(node: t.Node | null | undefined) {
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

    if (
      t.isMemberExpression(current) ||
      t.isOptionalMemberExpression(current)
    ) {
      current = current.object;
      continue;
    }

    break;
  }

  return t.isIdentifier(current) ? current : null;
}

function markPatternUnknown(
  pattern: t.Node,
  isDeclaration: boolean,
  locals: LocalValueMap,
  declared: Set<string>
) {
  if (t.isIdentifier(pattern)) {
    if (isDeclaration) {
      declared.add(pattern.name);
    }

    addLocalValue(locals, pattern.name, UNKNOWN_VALUE_NODE);

    return;
  }

  if (t.isAssignmentPattern(pattern)) {
    markPatternUnknown(pattern.left, isDeclaration, locals, declared);

    return;
  }

  if (t.isRestElement(pattern)) {
    markPatternUnknown(pattern.argument, isDeclaration, locals, declared);

    return;
  }

  if (t.isObjectPattern(pattern)) {
    for (const property of pattern.properties) {
      if (t.isObjectProperty(property)) {
        markPatternUnknown(property.value, isDeclaration, locals, declared);
      } else if (t.isRestElement(property)) {
        markPatternUnknown(property.argument, isDeclaration, locals, declared);
      }
    }

    return;
  }

  if (t.isArrayPattern(pattern)) {
    for (const element of pattern.elements) {
      if (element) {
        markPatternUnknown(element, isDeclaration, locals, declared);
      }
    }

    return;
  }

  if (t.isMemberExpression(pattern) || t.isOptionalMemberExpression(pattern)) {
    recordMemberMutation(pattern, locals);
  }
}

function recordPatternValues(
  pattern: t.Node,
  source: t.Node | null,
  isDeclaration: boolean,
  locals: LocalValueMap,
  declared: Set<string>
) {
  if (t.isIdentifier(pattern)) {
    if (isDeclaration) {
      declared.add(pattern.name);
    }

    if (source) {
      addLocalValue(locals, pattern.name, source);
    }

    return;
  }

  if (t.isAssignmentPattern(pattern)) {
    recordPatternValues(pattern.left, source, isDeclaration, locals, declared);
    recordPatternValues(
      pattern.left,
      pattern.right,
      isDeclaration,
      locals,
      declared
    );

    return;
  }

  if (t.isRestElement(pattern)) {
    markPatternUnknown(pattern.argument, isDeclaration, locals, declared);

    return;
  }

  if (t.isMemberExpression(pattern) || t.isOptionalMemberExpression(pattern)) {
    recordMemberMutation(pattern, locals);

    return;
  }

  if (t.isObjectPattern(pattern)) {
    recordObjectPatternValues(pattern, source, isDeclaration, locals, declared);

    return;
  }

  if (t.isArrayPattern(pattern)) {
    recordArrayPatternValues(pattern, source, isDeclaration, locals, declared);
  }
}

function recordObjectPatternValues(
  pattern: t.ObjectPattern,
  source: t.Node | null,
  isDeclaration: boolean,
  locals: LocalValueMap,
  declared: Set<string>
) {
  for (const property of pattern.properties) {
    if (t.isRestElement(property)) {
      markPatternUnknown(property.argument, isDeclaration, locals, declared);
      continue;
    }

    if (!t.isObjectProperty(property)) {
      continue;
    }

    const key = staticPatternKey(property);
    const extracted =
      key === null || source === null
        ? null
        : extractObjectPatternSources(
            source,
            key,
            property.computed,
            locals,
            new Set<string>()
          );

    if (!extracted) {
      recordPatternValues(
        property.value,
        UNKNOWN_VALUE_NODE,
        isDeclaration,
        locals,
        declared
      );
      continue;
    }

    if (extracted.length === 0) {
      recordPatternValues(
        property.value,
        null,
        isDeclaration,
        locals,
        declared
      );
      continue;
    }

    for (const value of extracted) {
      recordPatternValues(
        property.value,
        value,
        isDeclaration,
        locals,
        declared
      );
    }
  }
}

function recordArrayPatternValues(
  pattern: t.ArrayPattern,
  source: t.Node | null,
  isDeclaration: boolean,
  locals: LocalValueMap,
  declared: Set<string>
) {
  for (let index = 0; index < pattern.elements.length; index += 1) {
    const element = pattern.elements[index];

    if (!element) {
      continue;
    }

    if (t.isRestElement(element)) {
      markPatternUnknown(element.argument, isDeclaration, locals, declared);
      continue;
    }

    const extracted =
      source === null
        ? null
        : extractArrayPatternSources(source, index, locals, new Set<string>());

    if (!extracted) {
      recordPatternValues(
        element,
        UNKNOWN_VALUE_NODE,
        isDeclaration,
        locals,
        declared
      );
      continue;
    }

    if (extracted.length === 0) {
      recordPatternValues(element, null, isDeclaration, locals, declared);
      continue;
    }

    for (const value of extracted) {
      recordPatternValues(element, value, isDeclaration, locals, declared);
    }
  }
}

function getterExpressionSources(
  node: t.Node | null | undefined,
  scope: Scope,
  locals: LocalValueMap,
  declared: Set<string>,
  visiting: Set<string>,
  budget: GetterExpansionBudget,
  depth: number
): ExpressionSource[] {
  if (!node || budget.overflow) {
    return [];
  }

  if (isUnknownValueNode(node)) {
    return consumeExpansionBudget(budget) ? [{ node, scope }] : [];
  }

  if (depth > MAX_GETTER_EXPANSION_DEPTH) {
    budget.overflow = true;
    return [];
  }

  if (t.isParenthesizedExpression(node)) {
    return getterExpressionSources(
      node.expression,
      scope,
      locals,
      declared,
      visiting,
      budget,
      depth + 1
    );
  }

  if (t.isSequenceExpression(node)) {
    const last = node.expressions.at(-1);

    return last
      ? getterExpressionSources(
          last,
          scope,
          locals,
          declared,
          visiting,
          budget,
          depth + 1
        )
      : [];
  }

  if (t.isConditionalExpression(node)) {
    return [
      ...getterExpressionSources(
        node.consequent,
        scope,
        locals,
        declared,
        visiting,
        budget,
        depth + 1
      ),
      ...getterExpressionSources(
        node.alternate,
        scope,
        locals,
        declared,
        visiting,
        budget,
        depth + 1
      ),
    ];
  }

  if (t.isLogicalExpression(node)) {
    return [
      ...getterExpressionSources(
        node.left,
        scope,
        locals,
        declared,
        visiting,
        budget,
        depth + 1
      ),
      ...getterExpressionSources(
        node.right,
        scope,
        locals,
        declared,
        visiting,
        budget,
        depth + 1
      ),
    ];
  }

  if (
    t.isAssignmentExpression(node) &&
    (node.operator === "=" ||
      node.operator === "||=" ||
      node.operator === "&&=" ||
      node.operator === "??=")
  ) {
    if (node.operator === "=") {
      return getterExpressionSources(
        node.right,
        scope,
        locals,
        declared,
        visiting,
        budget,
        depth + 1
      );
    }

    return [
      ...getterExpressionSources(
        node.left,
        scope,
        locals,
        declared,
        visiting,
        budget,
        depth + 1
      ),
      ...getterExpressionSources(
        node.right,
        scope,
        locals,
        declared,
        visiting,
        budget,
        depth + 1
      ),
    ];
  }

  if (t.isIdentifier(node)) {
    if (!locals.has(node.name)) {
      return consumeExpansionBudget(budget) ? [{ node, scope }] : [];
    }

    if (visiting.has(node.name)) {
      return [];
    }

    visiting.add(node.name);

    try {
      const values = locals.get(node.name) ?? [];
      const expanded = values.flatMap((value) =>
        getterExpressionSources(
          value,
          scope,
          locals,
          declared,
          visiting,
          budget,
          depth + 1
        )
      );

      // Assignments to an outer binding leave the original binding value
      // possible as well, so keep both the outer reference and assigned values.
      if (declared.has(node.name)) {
        return expanded;
      }

      return consumeExpansionBudget(budget)
        ? [{ node, scope }, ...expanded]
        : [];
    } finally {
      visiting.delete(node.name);
    }
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    return expandGetterMember(
      node,
      scope,
      locals,
      declared,
      visiting,
      budget,
      depth
    );
  }

  if (t.isObjectExpression(node) || t.isArrayExpression(node)) {
    return expandGetterContainer(
      node,
      scope,
      locals,
      declared,
      visiting,
      budget,
      depth + 1
    );
  }

  return consumeExpansionBudget(budget) ? [{ node, scope }] : [];
}

function expandGetterMember(
  node: t.MemberExpression | t.OptionalMemberExpression,
  scope: Scope,
  locals: LocalValueMap,
  declared: Set<string>,
  visiting: Set<string>,
  budget: GetterExpansionBudget,
  depth: number
) {
  const objectSources = getterExpressionSources(
    node.object,
    scope,
    locals,
    declared,
    visiting,
    budget,
    depth + 1
  );
  const propertySources =
    node.computed && t.isIdentifier(node.property)
      ? getterExpressionSources(
          node.property,
          scope,
          locals,
          declared,
          visiting,
          budget,
          depth + 1
        )
      : [{ node: node.property, scope }];

  if (budget.overflow) {
    return [];
  }

  if (
    objectSources.length === 1 &&
    objectSources[0]?.node === node.object &&
    propertySources.length === 1 &&
    propertySources[0]?.node === node.property
  ) {
    return consumeExpansionBudget(budget) ? [{ node, scope }] : [];
  }

  const staticKey = getterMemberStaticKey(node, propertySources);
  const results: ExpressionSource[] = [];

  for (const objectSource of objectSources) {
    const literalSources = extractLiteralMemberSources(
      objectSource,
      staticKey,
      scope,
      locals,
      declared,
      visiting,
      budget,
      depth
    );

    if (literalSources !== null) {
      results.push(...literalSources);
      continue;
    }

    for (const propertySource of propertySources) {
      if (
        t.isExpression(objectSource.node) &&
        t.isExpression(propertySource.node)
      ) {
        if (!consumeExpansionBudget(budget)) {
          return [];
        }

        results.push({
          node: t.isOptionalMemberExpression(node)
            ? t.optionalMemberExpression(
                objectSource.node,
                propertySource.node,
                node.computed,
                node.optional
              )
            : t.memberExpression(
                objectSource.node,
                propertySource.node,
                node.computed
              ),
          scope,
        });
      }
    }
  }

  return results;
}

function getterMemberStaticKey(
  node: t.MemberExpression | t.OptionalMemberExpression,
  propertySources: readonly ExpressionSource[]
) {
  if (!node.computed) {
    const { property } = node;

    if (t.isIdentifier(property)) {
      return property.name;
    }
  }

  if (propertySources.length === 1) {
    const candidate = unwrapPatternSource(propertySources[0]?.node);

    if (t.isStringLiteral(candidate)) {
      return candidate.value;
    }

    if (t.isNumericLiteral(candidate)) {
      return String(candidate.value);
    }
  }

  return null;
}

function extractLiteralMemberSources(
  objectSource: ExpressionSource,
  key: string | null,
  scope: Scope,
  locals: LocalValueMap,
  declared: Set<string>,
  visiting: Set<string>,
  budget: GetterExpansionBudget,
  depth: number
) {
  const node = unwrapPatternSource(objectSource.node);

  if (!node) {
    return null;
  }

  if (t.isObjectExpression(node)) {
    if (key === null) {
      return null;
    }

    const results: ExpressionSource[] = [];

    for (const property of node.properties) {
      if (t.isSpreadElement(property)) {
        results.push({ node: UNKNOWN_VALUE_NODE, scope });
        continue;
      }

      if (t.isObjectMethod(property)) {
        if (staticPatternKey(property) === key) {
          results.push({ node: UNKNOWN_VALUE_NODE, scope });
        }
        continue;
      }

      if (t.isObjectProperty(property) && staticPatternKey(property) === key) {
        results.push(
          ...getterExpressionSources(
            property.value,
            scope,
            locals,
            declared,
            visiting,
            budget,
            depth + 1
          )
        );
      }
    }

    return results;
  }

  if (t.isArrayExpression(node)) {
    if (key === null) {
      return null;
    }

    const index = arrayPatternIndex(key);

    if (index === null) {
      return [];
    }

    const elements = extractArrayLiteralElement(node, index);

    if (!elements) {
      return [{ node: UNKNOWN_VALUE_NODE, scope }];
    }

    return elements.flatMap((element) =>
      getterExpressionSources(
        element,
        scope,
        locals,
        declared,
        visiting,
        budget,
        depth + 1
      )
    );
  }

  return null;
}

function expandGetterContainer(
  node: t.ObjectExpression | t.ArrayExpression,
  scope: Scope,
  locals: LocalValueMap,
  declared: Set<string>,
  visiting: Set<string>,
  budget: GetterExpansionBudget,
  depth: number
) {
  if (budget.overflow) {
    return [];
  }

  if (depth > MAX_GETTER_EXPANSION_DEPTH) {
    budget.overflow = true;
    return [];
  }

  if (t.isArrayExpression(node)) {
    const elementChoices: (t.Expression | t.SpreadElement | null)[][] = [];

    for (const element of node.elements) {
      if (!element) {
        elementChoices.push([null]);
        continue;
      }

      const spread = t.isSpreadElement(element);
      const sources = getterExpressionSources(
        spread ? element.argument : element,
        scope,
        locals,
        declared,
        visiting,
        budget,
        depth + 1
      );
      const choices = sources.flatMap((source) => {
        if (!t.isExpression(source.node)) {
          return [];
        }

        return [spread ? t.spreadElement(source.node) : source.node] satisfies (
          | t.Expression
          | t.SpreadElement
        )[];
      });

      elementChoices.push(choices.length > 0 ? choices : [element]);
    }

    const evaluated = combinations(elementChoices, budget);

    return evaluated
      ? evaluated.map((combination) => ({
          node: t.arrayExpression(combination),
          scope,
        }))
      : [];
  }

  const propertyChoices: (
    | t.ObjectProperty
    | t.ObjectMethod
    | t.SpreadElement
  )[][] = [];

  for (const property of node.properties) {
    if (t.isSpreadElement(property)) {
      const choices = getterExpressionSources(
        property.argument,
        scope,
        locals,
        declared,
        visiting,
        budget,
        depth + 1
      ).flatMap((source) =>
        t.isExpression(source.node)
          ? [t.spreadElement(source.node) satisfies t.SpreadElement]
          : []
      );

      propertyChoices.push(choices.length > 0 ? choices : [property]);
      continue;
    }

    if (!t.isObjectProperty(property)) {
      propertyChoices.push([property]);
      continue;
    }

    const choices = getterExpressionSources(
      property.value,
      scope,
      locals,
      declared,
      visiting,
      budget,
      depth + 1
    ).flatMap((source) =>
      t.isExpression(source.node)
        ? [
            t.objectProperty(
              property.key,
              source.node,
              property.computed,
              false
            ),
          ]
        : []
    );

    propertyChoices.push(choices.length > 0 ? choices : [property]);
  }

  const evaluated = combinations(propertyChoices, budget);

  return evaluated
    ? evaluated.map((combination) => ({
        node: t.objectExpression(combination),
        scope,
      }))
    : [];
}

function combinations<T>(parts: readonly T[][], budget: GetterExpansionBudget) {
  let total = 1;

  for (const part of parts) {
    total *= part.length;

    if (total === 0) {
      const empty: T[][] = [];

      return empty;
    }

    if (!Number.isSafeInteger(total) || total > budget.remaining) {
      budget.overflow = true;
      return null;
    }
  }

  if (!consumeExpansionBudget(budget, total)) {
    return null;
  }

  const results: T[][] = [[]];

  for (const part of parts) {
    const next: T[][] = [];

    for (const prefix of results) {
      for (const item of part) {
        next.push([...prefix, item]);
      }
    }

    results.splice(0, results.length, ...next);
  }

  return results;
}

/** Getter 返回的可能值来源；在 getter 自身局部作用域内解析局部变量。 */
export const getterReturnSources: GetterReturnSources = (method, scope) => {
  const locals: LocalValueMap = new Map<string, t.Node[]>();
  const declared = new Set<string>();
  const budget = createExpansionBudget();

  getterLocalValues(method.body, locals, declared);

  for (const name of declared) {
    const values = locals.get(name) ?? [];

    if (values.length === 0) {
      addLocalValue(locals, name, UNKNOWN_VALUE_NODE);
    }
  }

  const results: ExpressionSource[] = [];

  collectGetterReturnSources(
    method.body,
    scope,
    locals,
    declared,
    results,
    budget
  );

  if (budget.overflow) {
    return [{ node: UNKNOWN_VALUE_NODE, scope }];
  }

  return results;
};

type CollectGetterReturnSources = (
  node: t.Node | null | undefined,
  scope: Scope,
  locals: LocalValueMap,
  declared: Set<string>,
  results: ExpressionSource[],
  budget: GetterExpansionBudget
) => void;

const collectGetterReturnSources: CollectGetterReturnSources = (
  node,
  scope,
  locals,
  declared,
  results,
  budget
) => {
  if (!node || budget.overflow || t.isFunction(node) || t.isClass(node)) {
    return;
  }

  if (t.isReturnStatement(node)) {
    if (node.argument) {
      results.push(
        ...getterExpressionSources(
          node.argument,
          scope,
          locals,
          declared,
          new Set<string>(),
          budget,
          0
        )
      );
    }

    return;
  }

  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const child = Reflect.get(node, key);

    if (Array.isArray(child)) {
      for (const item of child) {
        if (isAstNode(item)) {
          collectGetterReturnSources(
            item,
            scope,
            locals,
            declared,
            results,
            budget
          );
        }
      }
    } else if (isAstNode(child)) {
      collectGetterReturnSources(
        child,
        scope,
        locals,
        declared,
        results,
        budget
      );
    }
  }
};

function isAstNode(value: unknown): value is t.Node {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof value.type === "string"
  );
}
