import type { Binding, Scope } from "@babel/traverse";
import * as t from "@babel/types";

import {
  elementSourcesAt,
  functionCallSitesOf,
  receiverPropertyWriteSources,
  staticMemberKey,
  staticObjectPropertyName,
  unwrapValueNode,
} from "./globals-alias-values.js";
import type { ExpressionSource } from "./globals-alias-values.js";

export { staticMemberKey, staticObjectPropertyName, unwrapValueNode };

/** 全局对象（脚本顶层 `this` 与常见宿主 / 引擎别名）。 */
const GLOBAL_OBJECT_NAMES: ReadonlySet<string> = new Set([
  "globalThis",
  "window",
  "self",
  "global",
  "frames",
  "top",
]);

/** 表达式是否指向全局对象（脚本顶层 this、未遮蔽的全局别名或局部别名）。 */
export function isGlobalObjectExpression(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined
) {
  return isGlobalObjectExpressionNode(node, scope, new Set<Binding>());
}

type IsGlobalObjectExpressionNode = (
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  seen: Set<Binding>
) => boolean;

const isGlobalObjectExpressionNode: IsGlobalObjectExpressionNode = (
  node,
  scope,
  seen
) => {
  const current = unwrapValueNode(node);

  if (!current) {
    return false;
  }

  if (t.isThisExpression(current)) {
    return true;
  }

  if (t.isIdentifier(current)) {
    const binding = scope?.getBinding(current.name);

    if (GLOBAL_OBJECT_NAMES.has(current.name) && !binding) {
      return true;
    }

    if (!binding || seen.has(binding)) {
      return false;
    }

    return bindingHoldsGlobalObject(binding, seen);
  }

  if (t.isConditionalExpression(current)) {
    return (
      isGlobalObjectExpressionNode(current.consequent, scope, seen) ||
      isGlobalObjectExpressionNode(current.alternate, scope, seen)
    );
  }

  if (t.isLogicalExpression(current)) {
    return (
      isGlobalObjectExpressionNode(current.left, scope, seen) ||
      isGlobalObjectExpressionNode(current.right, scope, seen)
    );
  }

  if (t.isAssignmentExpression(current) && current.operator === "=") {
    return isGlobalObjectExpressionNode(current.right, scope, seen);
  }

  if (t.isMemberExpression(current) || t.isOptionalMemberExpression(current)) {
    if (!scope) {
      return false;
    }

    const key = staticMemberKey(current);

    if (
      key != null &&
      GLOBAL_OBJECT_NAMES.has(key) &&
      isGlobalObjectExpressionNode(current.object, scope, seen)
    ) {
      return true;
    }

    return memberPropertySourcesFromValue(
      { node: current.object, scope },
      key,
      seen
    ).some((source) =>
      isGlobalObjectExpressionNode(source.node, source.scope, seen)
    );
  }

  return false;
};

/**
 * `const g = globalThis` / `var g; g = globalThis` 这类稳定别名同样指向全局对象；
 * 解构写入、对象属性别名、参数默认值与直接调用实参都保守地视为可能的全局别名。
 */
type BindingHoldsGlobalObject = (
  binding: Binding,
  seen: Set<Binding>
) => boolean;

const bindingHoldsGlobalObject: BindingHoldsGlobalObject = (binding, seen) => {
  if (seen.has(binding)) {
    return false;
  }

  seen.add(binding);

  try {
    return bindingValueSources(binding, seen).some((source) => {
      const values = valueSourcesOf(source, seen);

      return values.some((value) =>
        isGlobalObjectExpressionNode(value.node, value.scope, seen)
      );
    });
  } finally {
    seen.delete(binding);
  }
};

type ValueSourcesOf = (
  source: ExpressionSource,
  seen: Set<Binding>
) => ExpressionSource[];

const valueSourcesOf: ValueSourcesOf = (source, seen) => {
  const node = unwrapValueNode(source.node);

  if (!node) {
    return [];
  }

  if (t.isConditionalExpression(node)) {
    return [
      ...valueSourcesOf({ node: node.consequent, scope: source.scope }, seen),
      ...valueSourcesOf({ node: node.alternate, scope: source.scope }, seen),
    ];
  }

  if (t.isLogicalExpression(node)) {
    return [
      ...valueSourcesOf({ node: node.left, scope: source.scope }, seen),
      ...valueSourcesOf({ node: node.right, scope: source.scope }, seen),
    ];
  }

  if (t.isAssignmentExpression(node) && node.operator === "=") {
    return valueSourcesOf({ node: node.right, scope: source.scope }, seen);
  }

  if (t.isIdentifier(node)) {
    const binding = source.scope.getBinding(node.name);

    if (!binding) {
      return [{ node, scope: source.scope }];
    }

    if (seen.has(binding)) {
      return [];
    }

    seen.add(binding);

    try {
      return bindingValueSources(binding, seen).flatMap((valueSource) =>
        valueSourcesOf(valueSource, seen)
      );
    } finally {
      seen.delete(binding);
    }
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const key = staticMemberKey(node);

    return memberPropertySourcesFromValue(
      { node: node.object, scope: source.scope },
      key,
      seen
    ).flatMap((propertySource) => valueSourcesOf(propertySource, seen));
  }

  return [{ node, scope: source.scope }];
};

type BindingValueSources = (
  binding: Binding,
  seen: Set<Binding>
) => ExpressionSource[];

const bindingValueSources: BindingValueSources = (binding, seen) => {
  const sources: ExpressionSource[] = [];
  const bindingPath = binding.path;
  const bindingScope = binding.scope;

  if (bindingPath.isVariableDeclarator()) {
    const { id, init } = bindingPath.node;

    if (init) {
      if (t.isIdentifier(id)) {
        sources.push({ node: init, scope: bindingScope });
      } else {
        sources.push(
          ...patternValueSources(
            id,
            binding.identifier,
            { node: init, scope: bindingScope },
            bindingScope,
            seen
          )
        );
      }
    }
  } else if (binding.kind === "param" || bindingPath.isAssignmentPattern()) {
    sources.push(
      ...patternValueSources(
        bindingPath.node,
        binding.identifier,
        null,
        bindingScope,
        seen
      )
    );
  }

  for (const violation of binding.constantViolations) {
    if (!violation.isAssignmentExpression()) {
      continue;
    }

    const { left, operator, right } = violation.node;

    if (
      operator === "=" ||
      operator === "||=" ||
      operator === "&&=" ||
      operator === "??="
    ) {
      if (t.isIdentifier(left, { name: binding.identifier.name })) {
        sources.push({ node: right, scope: violation.scope });
      } else if (
        operator === "=" &&
        (t.isObjectPattern(left) || t.isArrayPattern(left))
      ) {
        sources.push(
          ...patternValueSources(
            left,
            binding.identifier,
            { node: right, scope: violation.scope },
            violation.scope,
            seen
          )
        );
      }
    }
  }

  if (binding.kind === "param") {
    sources.push(...paramCallArgumentSources(binding, seen));
  }

  return sources;
};

type ParamCallArgumentSources = (
  binding: Binding,
  seen: Set<Binding>
) => ExpressionSource[];

const paramCallArgumentSources: ParamCallArgumentSources = (binding, seen) => {
  const functionScope = binding.scope;
  const functionPath = functionScope.path;
  const functionNode = functionPath.node;

  if (!t.isFunction(functionNode)) {
    return [];
  }

  const params = functionNode.params;
  const paramIndex = params.findIndex((param) =>
    patternContainsIdentifier(param, binding.identifier)
  );

  if (paramIndex < 0) {
    return [];
  }

  const param = params[paramIndex];

  if (!param) {
    return [];
  }

  const callSites = functionCallSitesOf(functionNode, functionPath);
  const sources: ExpressionSource[] = [];

  for (const callSite of callSites) {
    const argumentSources = callSite.applyArray
      ? elementSourcesAt(
          callSite.applyArray.elements,
          paramIndex,
          callSite.scope
        ).sources
      : elementSourcesAt(
          callSite.arguments.slice(callSite.argumentStart),
          paramIndex,
          callSite.scope
        ).sources;

    for (const argumentSource of argumentSources) {
      sources.push(
        ...patternValueSources(
          param,
          binding.identifier,
          argumentSource,
          functionScope,
          seen
        )
      );
    }
  }

  return sources;
};

type PatternValueSources = (
  pattern: t.Node,
  target: t.Identifier,
  source: ExpressionSource | null,
  patternScope: Scope,
  seen: Set<Binding>
) => ExpressionSource[];

const patternValueSources: PatternValueSources = (
  pattern,
  target,
  source,
  patternScope,
  seen
) => {
  if (!patternContainsIdentifier(pattern, target)) {
    return [];
  }

  if (t.isIdentifier(pattern)) {
    return source ? [source] : [];
  }

  if (t.isAssignmentPattern(pattern)) {
    return [
      ...patternValueSources(pattern.left, target, source, patternScope, seen),
      ...patternValueSources(
        pattern.left,
        target,
        { node: pattern.right, scope: patternScope },
        patternScope,
        seen
      ),
    ];
  }

  if (t.isRestElement(pattern)) {
    return patternValueSources(
      pattern.argument,
      target,
      null,
      patternScope,
      seen
    );
  }

  const results: ExpressionSource[] = [];

  if (t.isObjectPattern(pattern)) {
    for (const property of pattern.properties) {
      if (t.isRestElement(property)) {
        results.push(
          ...patternValueSources(
            property.argument,
            target,
            null,
            patternScope,
            seen
          )
        );

        continue;
      }

      if (
        !t.isObjectProperty(property) ||
        !patternContainsIdentifier(property.value, target)
      ) {
        continue;
      }

      const key = staticObjectPropertyName(property);

      if (source) {
        for (const valueSource of memberPropertySourcesFromValue(
          source,
          key,
          seen
        )) {
          results.push(
            ...patternValueSources(
              property.value,
              target,
              valueSource,
              patternScope,
              seen
            )
          );
        }
      }

      results.push(
        ...patternValueSources(property.value, target, null, patternScope, seen)
      );
    }

    return results;
  }

  if (t.isArrayPattern(pattern)) {
    for (const [index, element] of pattern.elements.entries()) {
      if (!element) {
        continue;
      }

      if (t.isRestElement(element)) {
        results.push(
          ...patternValueSources(
            element.argument,
            target,
            null,
            patternScope,
            seen
          )
        );

        continue;
      }

      if (!patternContainsIdentifier(element, target)) {
        continue;
      }

      if (source) {
        for (const valueSource of memberPropertySourcesFromValue(
          source,
          String(index),
          seen
        )) {
          results.push(
            ...patternValueSources(
              element,
              target,
              valueSource,
              patternScope,
              seen
            )
          );
        }
      }

      results.push(
        ...patternValueSources(element, target, null, patternScope, seen)
      );
    }
  }

  return results;
};

type MemberPropertySourcesFromValue = (
  source: ExpressionSource,
  key: string | null,
  seen: Set<Binding>
) => ExpressionSource[];

const memberPropertySourcesFromValue: MemberPropertySourcesFromValue = (
  source,
  key,
  seen
) => {
  const results: ExpressionSource[] = [
    ...receiverPropertyWriteSources(source, key),
  ];

  for (const candidate of valueSourcesOf(source, seen)) {
    const node = unwrapValueNode(candidate.node);

    if (!node) {
      continue;
    }

    if (t.isObjectExpression(node)) {
      results.push(...objectMemberSources(node, key, candidate.scope, seen));
      continue;
    }

    if (t.isArrayExpression(node)) {
      results.push(...arrayMemberSources(node, key, candidate.scope));
    }
  }

  return results;
};

function objectMemberSources(
  node: t.ObjectExpression,
  key: string | null,
  scope: Scope,
  seen: Set<Binding>
) {
  const results: ExpressionSource[] = [];

  for (const property of node.properties) {
    if (t.isSpreadElement(property)) {
      results.push(
        ...memberPropertySourcesFromValue(
          { node: property.argument, scope },
          key,
          seen
        )
      );
      continue;
    }

    if (t.isObjectMethod(property)) {
      if (property.kind === "get" && objectMethodMayMatchKey(property, key)) {
        results.push(...getterReturnSources(property, scope));
      }
      continue;
    }

    if (
      t.isObjectProperty(property) &&
      objectPropertyMayMatchKey(property, key)
    ) {
      results.push({ node: property.value, scope });
    }
  }

  return results;
}

function arrayMemberSources(
  node: t.ArrayExpression,
  key: string | null,
  scope: Scope
) {
  const results: ExpressionSource[] = [];

  if (key == null) {
    for (const element of node.elements) {
      if (element && !t.isSpreadElement(element)) {
        results.push({ node: element, scope });
      }
    }

    return results;
  }

  const index = arrayIndexFromKey(key);

  if (index == null) {
    return results;
  }

  let spreadBefore = false;
  let element: t.Expression | t.SpreadElement | null = null;

  for (let cursor = 0; cursor <= index; cursor += 1) {
    const current = node.elements[cursor];

    if (current == null) {
      continue;
    }

    if (t.isSpreadElement(current)) {
      spreadBefore = true;
      break;
    }

    if (cursor === index) {
      element = current;
    }
  }

  if (!spreadBefore && element && !t.isSpreadElement(element)) {
    results.push({ node: element, scope });
  }

  return results;
}

function objectPropertyMayMatchKey(
  property: t.ObjectProperty,
  key: string | null
) {
  if (key == null) {
    return true;
  }

  const staticKey = staticObjectPropertyName(property);

  if (staticKey != null) {
    return staticKey === key;
  }

  return property.computed;
}

function objectMethodMayMatchKey(method: t.ObjectMethod, key: string | null) {
  if (key == null) {
    return true;
  }

  if (!method.computed) {
    if (t.isIdentifier(method.key)) {
      return method.key.name === key;
    }

    if (t.isStringLiteral(method.key)) {
      return method.key.value === key;
    }

    if (t.isNumericLiteral(method.key) || t.isBigIntLiteral(method.key)) {
      return String(method.key.value) === key;
    }

    return false;
  }

  if (t.isStringLiteral(method.key)) {
    return method.key.value === key;
  }

  if (t.isNumericLiteral(method.key)) {
    return String(method.key.value) === key;
  }

  return true;
}

type GetterReturnSources = (
  method: t.ObjectMethod,
  scope: Scope
) => ExpressionSource[];

const getterReturnSources: GetterReturnSources = (method, scope) => {
  const results: ExpressionSource[] = [];

  collectGetterReturnSources(method.body, scope, results);

  return results;
};

type CollectGetterReturnSources = (
  node: t.Node | null | undefined,
  scope: Scope,
  results: ExpressionSource[]
) => void;

const collectGetterReturnSources: CollectGetterReturnSources = (
  node,
  scope,
  results
) => {
  if (!node || t.isFunction(node) || t.isClass(node)) {
    return;
  }

  if (t.isReturnStatement(node)) {
    if (node.argument) {
      results.push({ node: node.argument, scope });
    }

    return;
  }

  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const child = Reflect.get(node, key);

    if (Array.isArray(child)) {
      for (const item of child) {
        if (isAstNode(item)) {
          collectGetterReturnSources(item, scope, results);
        }
      }
    } else if (isAstNode(child)) {
      collectGetterReturnSources(child, scope, results);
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

function arrayIndexFromKey(key: string) {
  return /^(?:0|[1-9]\d*)$/.test(key) && Number.isSafeInteger(Number(key))
    ? Number(key)
    : null;
}

type PatternContainsIdentifier = (
  pattern: t.Node,
  target: t.Identifier
) => boolean;

const patternContainsIdentifier: PatternContainsIdentifier = (
  pattern,
  target
) => {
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
};
