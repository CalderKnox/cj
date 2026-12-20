import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

import {
  UNKNOWN_VALUE_NODE,
  arrayIndexFromKey,
  elementSourcesAt,
  functionCallSitesOf,
  isAliasingAssignmentOperator,
  isUnknownValueNode,
  patternContainsIdentifier,
  receiverPropertyWriteSources,
  staticMemberKey,
  staticObjectPropertyName,
  unwrapValueNode,
} from "./globals-alias-values.js";
import type { ExpressionSource } from "./globals-alias-values.js";
import { getterReturnSources } from "./globals-getter-sources.js";

export { getterReturnSources };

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

type Seen = Set<Binding | t.Node>;

let unboundAssignmentCache = new WeakMap<
  t.Program,
  Map<string, ExpressionSource[]>
>();
const activeUnboundNames = new Set<string>();

/** 使未绑定别名缓存失效（每轮变换开始时调用）。 */
export function resetGlobalAliasSourceCache() {
  unboundAssignmentCache = new WeakMap();
  activeUnboundNames.clear();
}

/** 表达式是否指向全局对象（脚本顶层 this、未遮蔽的全局别名或局部别名）。 */
export function isGlobalObjectExpression(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined
) {
  return isGlobalObjectExpressionNode(node, scope, new Set<Binding | t.Node>());
}

type IsGlobalObjectExpressionNode = (
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  seen: Seen
) => boolean;

type UnboundNameHoldsGlobal = (
  name: string,
  scope: Scope | null | undefined,
  seen: Seen
) => boolean;

const unboundNameHoldsGlobal: UnboundNameHoldsGlobal = (name, scope, seen) => {
  if (!scope || activeUnboundNames.has(name)) {
    return false;
  }

  const programPath = scope.getProgramParent().path;

  if (!programPath?.isProgram()) {
    return false;
  }

  const sources = unboundAssignmentSources(programPath).get(name) ?? [];

  if (sources.length === 0) {
    return false;
  }

  activeUnboundNames.add(name);

  try {
    return sources.some((source) =>
      isGlobalObjectExpressionNode(source.node, source.scope, seen)
    );
  } finally {
    activeUnboundNames.delete(name);
  }
};

function unboundAssignmentSources(programPath: NodePath<t.Program>) {
  const cached = unboundAssignmentCache.get(programPath.node);

  if (cached) {
    return cached;
  }

  const map = new Map<string, ExpressionSource[]>();
  const add = (name: string, source: ExpressionSource) => {
    const sources = map.get(name) ?? [];

    sources.push(source);
    map.set(name, sources);
  };

  programPath.traverse({
    AssignmentExpression(path) {
      const { left, right, operator } = path.node;

      if (t.isIdentifier(left)) {
        if (
          isAliasingAssignmentOperator(operator) &&
          !path.scope.getBinding(left.name)
        ) {
          add(left.name, { node: right, scope: path.scope });
        }

        return;
      }

      if (operator !== "=") {
        return;
      }

      if (!t.isObjectPattern(left) && !t.isArrayPattern(left)) {
        return;
      }

      const identifiers: t.Identifier[] = [];

      collectPatternIdentifiers(left, identifiers);

      for (const identifier of identifiers) {
        if (path.scope.getBinding(identifier.name)) {
          continue;
        }

        const sources = patternValueSources(
          left,
          identifier,
          { node: right, scope: path.scope },
          path.scope,
          new Set<Binding | t.Node>()
        );

        for (const source of sources) {
          add(identifier.name, source);
        }
      }
    },
  });

  unboundAssignmentCache.set(programPath.node, map);

  return map;
}

function collectPatternIdentifiers(pattern: t.Node, results: t.Identifier[]) {
  if (t.isIdentifier(pattern)) {
    results.push(pattern);
    return;
  }

  if (t.isAssignmentPattern(pattern)) {
    collectPatternIdentifiers(pattern.left, results);
    return;
  }

  if (t.isRestElement(pattern)) {
    collectPatternIdentifiers(pattern.argument, results);
    return;
  }

  if (t.isObjectPattern(pattern)) {
    for (const property of pattern.properties) {
      collectPatternIdentifiers(
        t.isRestElement(property) ? property.argument : property.value,
        results
      );
    }

    return;
  }

  if (t.isArrayPattern(pattern)) {
    for (const element of pattern.elements) {
      if (element) {
        collectPatternIdentifiers(element, results);
      }
    }
  }
}

const isGlobalObjectExpressionNode: IsGlobalObjectExpressionNode = (
  node,
  scope,
  seen
) => {
  const current = unwrapValueNode(node);

  if (!current || seen.has(current)) {
    return false;
  }

  seen.add(current);

  try {
    return isGlobalObjectExpressionNodeInner(current, scope, seen);
  } finally {
    seen.delete(current);
  }
};

function isGlobalObjectExpressionNodeInner(
  current: t.Node,
  scope: Scope | null | undefined,
  seen: Seen
) {
  if (isUnknownValueNode(current)) {
    return true;
  }

  if (t.isThisExpression(current)) {
    return true;
  }

  if (t.isIdentifier(current)) {
    const binding = scope?.getBinding(current.name);

    if (GLOBAL_OBJECT_NAMES.has(current.name) && !binding) {
      return true;
    }

    if (!binding) {
      return unboundNameHoldsGlobal(current.name, scope, seen);
    }

    if (seen.has(binding)) {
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

  if (t.isAssignmentExpression(current)) {
    if (current.operator === "=") {
      return isGlobalObjectExpressionNode(current.right, scope, seen);
    }

    if (
      current.operator === "||=" ||
      current.operator === "&&=" ||
      current.operator === "??="
    ) {
      return (
        isGlobalObjectExpressionNode(current.left, scope, seen) ||
        isGlobalObjectExpressionNode(current.right, scope, seen)
      );
    }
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
}

/**
 * `const g = globalThis` / `var g; g = globalThis` 这类稳定别名同样指向全局对象；
 * 解构写入、对象属性别名、参数默认值与直接调用实参都保守地视为可能的全局别名。
 */
type BindingHoldsGlobalObject = (binding: Binding, seen: Seen) => boolean;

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
  seen: Seen
) => ExpressionSource[];

const valueSourcesOf: ValueSourcesOf = (source, seen) => {
  const node = unwrapValueNode(source.node);

  if (!node || seen.has(node)) {
    return [];
  }

  seen.add(node);

  try {
    return valueSourcesOfNode(node, source, seen);
  } finally {
    seen.delete(node);
  }
};

function valueSourcesOfNode(
  node: t.Node,
  source: ExpressionSource,
  seen: Seen
) {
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
}

type BindingValueSources = (binding: Binding, seen: Seen) => ExpressionSource[];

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
  seen: Seen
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
    if (callSite.applyUnknown) {
      sources.push(
        ...patternValueSources(
          param,
          binding.identifier,
          { node: UNKNOWN_VALUE_NODE, scope: callSite.scope },
          functionScope,
          seen
        )
      );
      continue;
    }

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
  seen: Seen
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

type DestructuringValueSources = (
  pattern: t.Node,
  target: t.Identifier,
  source: t.Node,
  scope: Scope
) => ExpressionSource[];

/**
 * Resolve every expression a destructuring pattern target may receive from
 * `source`, following stable object/array bindings and spread semantics.
 */
export const destructuringValueSources: DestructuringValueSources = (
  pattern,
  target,
  source,
  scope
) =>
  patternValueSources(
    pattern,
    target,
    { node: source, scope },
    scope,
    new Set()
  );

type MemberPropertySourcesFromValue = (
  source: ExpressionSource,
  key: string | null,
  seen: Seen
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
  seen: Seen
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
      if (objectMethodMayMatchKey(property, key)) {
        if (property.kind === "get") {
          results.push(...getterReturnSources(property, scope));
        } else if (property.kind === "method") {
          results.push({ node: property, scope });
        }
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

interface ArraySlotExpansion {
  slots: (ExpressionSource | null)[];
  unknown: boolean;
}

function expandArraySlots(
  node: t.ArrayExpression,
  scope: Scope
): ArraySlotExpansion {
  const slots: (ExpressionSource | null)[] = [];
  let unknown = false;

  for (const element of node.elements) {
    if (element == null) {
      slots.push(null);
      continue;
    }

    if (t.isSpreadElement(element)) {
      const argument = unwrapValueNode(element.argument);

      if (argument && t.isArrayExpression(argument)) {
        const nested: ArraySlotExpansion = expandArraySlots(argument, scope);
        slots.push(...nested.slots);
        unknown ||= nested.unknown;
      } else {
        unknown = true;
        slots.push({
          node: argument ?? element.argument,
          scope,
        });
      }

      continue;
    }

    slots.push({ node: element, scope });
  }

  return { slots, unknown };
}

function arrayMemberSources(
  node: t.ArrayExpression,
  key: string | null,
  scope: Scope
) {
  const { slots, unknown } = expandArraySlots(node, scope);
  const sources = slots.filter(
    (slot): slot is ExpressionSource => slot !== null
  );

  if (key == null || unknown) {
    return unknown
      ? [...sources, { node: UNKNOWN_VALUE_NODE, scope }]
      : sources;
  }

  const index = arrayIndexFromKey(key);

  if (index == null) {
    return [];
  }

  const slot = slots[index];

  return slot ? [slot] : [];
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
