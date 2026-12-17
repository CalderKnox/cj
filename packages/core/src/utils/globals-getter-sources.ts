import type { Scope } from "@babel/traverse";
import * as t from "@babel/types";

import { UNKNOWN_VALUE_NODE } from "./globals-alias-values.js";
import type { ExpressionSource } from "./globals-alias-values.js";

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
      locals.set(node.id.name, [node]);
      declared.add(node.id.name);
    }

    return;
  }

  if (t.isFunction(node) || t.isClass(node)) {
    return;
  }

  if (t.isVariableDeclarator(node)) {
    collectLocalPattern(node.id, node.init, locals, declared);
  }

  if (t.isAssignmentExpression(node) && t.isIdentifier(node.left)) {
    const values = locals.get(node.left.name) ?? [];

    values.push(node.right);
    locals.set(node.left.name, values);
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

function collectLocalPattern(
  pattern: t.Node,
  init: t.Node | null | undefined,
  locals: LocalValueMap,
  declared: Set<string>
) {
  if (t.isIdentifier(pattern)) {
    const values = locals.get(pattern.name) ?? [];

    if (init) {
      values.push(init);
    }

    locals.set(pattern.name, values);
    declared.add(pattern.name);
    return;
  }

  if (t.isAssignmentPattern(pattern)) {
    collectLocalPattern(pattern.left, init ?? pattern.right, locals, declared);
    return;
  }

  if (t.isRestElement(pattern)) {
    collectLocalPattern(pattern.argument, null, locals, declared);
    return;
  }

  if (t.isObjectPattern(pattern)) {
    for (const property of pattern.properties) {
      if (t.isObjectProperty(property)) {
        collectLocalPattern(
          property.value,
          t.isIdentifier(property.value) ? init : null,
          locals,
          declared
        );
      } else if (t.isRestElement(property)) {
        collectLocalPattern(property.argument, null, locals, declared);
      }
    }

    return;
  }

  if (t.isArrayPattern(pattern)) {
    for (const element of pattern.elements) {
      if (element) {
        collectLocalPattern(element, null, locals, declared);
      }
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

  const results: ExpressionSource[] = [];

  for (const objectSource of objectSources) {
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
