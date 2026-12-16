import type { Scope } from "@babel/traverse";
import * as t from "@babel/types";

import type { ExpressionSource } from "./globals-alias-values.js";

type GetterReturnSources = (
  method: t.ObjectMethod,
  scope: Scope
) => ExpressionSource[];

type LocalValueMap = Map<string, t.Node[]>;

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
  visiting: Set<string>
): ExpressionSource[] {
  if (!node) {
    return [];
  }

  if (t.isParenthesizedExpression(node)) {
    return getterExpressionSources(
      node.expression,
      scope,
      locals,
      declared,
      visiting
    );
  }

  if (t.isSequenceExpression(node)) {
    const last = node.expressions.at(-1);

    return last
      ? getterExpressionSources(last, scope, locals, declared, visiting)
      : [];
  }

  if (t.isConditionalExpression(node)) {
    return [
      ...getterExpressionSources(
        node.consequent,
        scope,
        locals,
        declared,
        visiting
      ),
      ...getterExpressionSources(
        node.alternate,
        scope,
        locals,
        declared,
        visiting
      ),
    ];
  }

  if (t.isLogicalExpression(node)) {
    return [
      ...getterExpressionSources(node.left, scope, locals, declared, visiting),
      ...getterExpressionSources(node.right, scope, locals, declared, visiting),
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
      visiting
    );
  }

  if (t.isIdentifier(node)) {
    if (!locals.has(node.name)) {
      return [{ node, scope }];
    }

    if (visiting.has(node.name)) {
      return [];
    }

    visiting.add(node.name);

    try {
      const values = locals.get(node.name) ?? [];
      const expanded = values.flatMap((value) =>
        getterExpressionSources(value, scope, locals, declared, visiting)
      );

      // Assignments to an outer binding leave the original binding value
      // possible as well, so keep both the outer reference and assigned values.
      return declared.has(node.name)
        ? expanded
        : [{ node, scope }, ...expanded];
    } finally {
      visiting.delete(node.name);
    }
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const objectSources = getterExpressionSources(
      node.object,
      scope,
      locals,
      declared,
      visiting
    );
    const propertySources =
      node.computed && t.isIdentifier(node.property)
        ? getterExpressionSources(
            node.property,
            scope,
            locals,
            declared,
            visiting
          )
        : [{ node: node.property, scope }];

    if (
      objectSources.length === 1 &&
      objectSources[0]?.node === node.object &&
      propertySources.length === 1 &&
      propertySources[0]?.node === node.property
    ) {
      return [{ node, scope }];
    }

    const results: ExpressionSource[] = [];

    for (const objectSource of objectSources) {
      for (const propertySource of propertySources) {
        if (
          t.isExpression(objectSource.node) &&
          t.isExpression(propertySource.node)
        ) {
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

  if (t.isObjectExpression(node) || t.isArrayExpression(node)) {
    return expandGetterContainer(node, scope, locals, declared, visiting);
  }

  return [{ node, scope }];
}

function expandGetterContainer(
  node: t.ObjectExpression | t.ArrayExpression,
  scope: Scope,
  locals: LocalValueMap,
  declared: Set<string>,
  visiting: Set<string>
) {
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
        visiting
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

    return combinations(elementChoices).map((combination) => ({
      node: t.arrayExpression(combination),
      scope,
    }));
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
        visiting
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
      visiting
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

  return combinations(propertyChoices).map((combination) => ({
    node: t.objectExpression(combination),
    scope,
  }));
}

function combinations<T>(parts: readonly T[][]) {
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

  getterLocalValues(method.body, locals, declared);

  const results: ExpressionSource[] = [];

  collectGetterReturnSources(method.body, scope, locals, declared, results);

  return results;
};

type CollectGetterReturnSources = (
  node: t.Node | null | undefined,
  scope: Scope,
  locals: LocalValueMap,
  declared: Set<string>,
  results: ExpressionSource[]
) => void;

const collectGetterReturnSources: CollectGetterReturnSources = (
  node,
  scope,
  locals,
  declared,
  results
) => {
  if (!node || t.isFunction(node) || t.isClass(node)) {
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
          new Set<string>()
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
          collectGetterReturnSources(item, scope, locals, declared, results);
        }
      }
    } else if (isAstNode(child)) {
      collectGetterReturnSources(child, scope, locals, declared, results);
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
