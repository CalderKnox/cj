import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

import { memberPropertyName } from "./ast.js";
import {
  CALL_APPLY_BIND,
  CODE_PROTOTYPE_REFLECTION,
  GUARD_PROTOTYPE_IDENTITY,
  mappedRefusal,
} from "./constants.js";

const GLOBAL_OBJECT_NAMES = new Set(["globalThis", "window", "self", "global"]);

/** 反射别名可指向的接收者类别。 */
export type ReceiverName = "Object" | "Reflect" | "global";

/** 单个方法别名解析结果。 */
export interface MethodOption {
  object: "Object" | "Reflect";
  property: string | null;
}

/** 单个表达式可能指向的接收者集合与反射方法集合。 */
export interface ReflectionTarget {
  receivers: Set<ReceiverName>;
  methods: MethodOption[];
}

/** 程序级 Object / Reflect / 全局对象及反射方法别名。 */
export interface ReflectionAliases {
  bindings: Map<Binding, ReflectionTarget>;
  names: Map<string, ReflectionTarget>;
}

interface AliasDefinition {
  binding: Binding | null;
  name: string | null;
  init: t.Node;
  scope: Scope;
  pattern?: t.ObjectPattern;
}

function unwrap(node: t.Node | null | undefined) {
  let current = node;

  while (current && t.isParenthesizedExpression(current)) {
    current = current.expression ?? null;
  }

  return current ?? null;
}

function emptyTarget() {
  const target: ReflectionTarget = {
    receivers: new Set<ReceiverName>(),
    methods: [],
  };

  return target;
}

function addMethod(
  target: ReflectionTarget,
  object: "Object" | "Reflect",
  property: string | null
) {
  if (
    target.methods.some(
      (option) => option.object === object && option.property === property
    )
  ) {
    return false;
  }

  target.methods.push({ object, property });

  return true;
}

function addReceiver(target: ReflectionTarget, name: ReceiverName) {
  if (target.receivers.has(name)) {
    return false;
  }

  target.receivers.add(name);

  return true;
}

function mergeTarget(destination: ReflectionTarget, source: ReflectionTarget) {
  let changed = false;

  for (const name of source.receivers) {
    if (addReceiver(destination, name)) {
      changed = true;
    }
  }

  for (const option of source.methods) {
    if (addMethod(destination, option.object, option.property)) {
      changed = true;
    }
  }

  return changed;
}

function isEmptyTarget(target: ReflectionTarget) {
  return target.receivers.size === 0 && target.methods.length === 0;
}

function lookupAlias(
  identifier: t.Identifier,
  scope: Scope,
  aliases: ReflectionAliases
) {
  const binding = scope.getBinding(identifier.name);

  if (binding) {
    return aliases.bindings.get(binding) ?? null;
  }

  return aliases.names.get(identifier.name) ?? null;
}

const analyzeTarget: (
  node: t.Node | null | undefined,
  scope: Scope,
  aliases: ReflectionAliases
) => ReflectionTarget = (node, scope, aliases) => {
  const target = emptyTarget();
  const value = unwrap(node);

  if (!value) {
    return target;
  }

  if (t.isIdentifier(value)) {
    if (value.name === "Object") {
      addReceiver(target, "Object");
    } else if (value.name === "Reflect") {
      addReceiver(target, "Reflect");
    } else if (
      GLOBAL_OBJECT_NAMES.has(value.name) &&
      !scope.getBinding(value.name)
    ) {
      addReceiver(target, "global");
    }

    const stored = lookupAlias(value, scope, aliases);

    if (stored) {
      mergeTarget(target, stored);
    }

    return target;
  }

  if (t.isMemberExpression(value) || t.isOptionalMemberExpression(value)) {
    const property = memberPropertyName(value);
    const objectTarget = analyzeTarget(value.object, scope, aliases);

    if (objectTarget.receivers.has("global")) {
      if (property === "Object") {
        addReceiver(target, "Object");
      } else if (property === "Reflect") {
        addReceiver(target, "Reflect");
      } else if (property === null && value.computed) {
        addReceiver(target, "Object");
        addReceiver(target, "Reflect");
      }
    }

    for (const receiver of ["Object", "Reflect"] as const) {
      if (objectTarget.receivers.has(receiver)) {
        addMethod(target, receiver, property);
      }
    }

    if (
      property !== null &&
      CALL_APPLY_BIND.has(property) &&
      objectTarget.methods.length > 0
    ) {
      mergeTarget(target, objectTarget);
    }

    return target;
  }

  if (t.isLogicalExpression(value)) {
    mergeTarget(target, analyzeTarget(value.left, scope, aliases));
    mergeTarget(target, analyzeTarget(value.right, scope, aliases));

    return target;
  }

  if (t.isConditionalExpression(value)) {
    mergeTarget(target, analyzeTarget(value.consequent, scope, aliases));
    mergeTarget(target, analyzeTarget(value.alternate, scope, aliases));

    return target;
  }

  if (t.isSequenceExpression(value)) {
    return analyzeTarget(value.expressions.at(-1), scope, aliases);
  }

  if (t.isAssignmentExpression(value)) {
    return analyzeTarget(value.right, scope, aliases);
  }

  if (t.isCallExpression(value) || t.isOptionalCallExpression(value)) {
    const callee = unwrap(value.callee);

    if (
      callee &&
      (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) &&
      memberPropertyName(callee) === "bind"
    ) {
      mergeTarget(target, analyzeTarget(callee.object, scope, aliases));
    }
  }

  return target;
};

function objectPropertyKey(property: t.ObjectProperty) {
  if (!property.computed && t.isIdentifier(property.key)) {
    return property.key.name;
  }

  if (t.isStringLiteral(property.key)) {
    return property.key.value;
  }

  if (t.isNumericLiteral(property.key)) {
    return String(property.key.value);
  }

  return null;
}

interface AliasKeyEntry {
  readonly get: () => ReflectionTarget | undefined;
  readonly set: (value: ReflectionTarget) => void;
}

type AliasKey = (
  aliases: ReflectionAliases,
  binding: Binding | null,
  name: string | null
) => AliasKeyEntry | null;

const aliasKey: AliasKey = (aliases, binding, name) => {
  if (binding) {
    const key = binding;

    return {
      get: () => aliases.bindings.get(key),
      set: (value) => {
        aliases.bindings.set(key, value);
      },
    };
  }

  if (!name) {
    return null;
  }

  const key = name;

  return {
    get: () => aliases.names.get(key),
    set: (value) => {
      aliases.names.set(key, value);
    },
  };
};

function addAliasTarget(
  aliases: ReflectionAliases,
  binding: Binding | null,
  name: string | null,
  incoming: ReflectionTarget
) {
  if (isEmptyTarget(incoming)) {
    return false;
  }

  const entry = aliasKey(aliases, binding, name);

  if (!entry) {
    return false;
  }

  const existing = entry.get();

  if (!existing) {
    const copy = emptyTarget();
    mergeTarget(copy, incoming);
    entry.set(copy);

    return true;
  }

  return mergeTarget(existing, incoming);
}

function applyPatternDefinition(
  definition: AliasDefinition,
  aliases: ReflectionAliases
) {
  const pattern = definition.pattern;

  if (!pattern) {
    return false;
  }

  const initTarget = analyzeTarget(definition.init, definition.scope, aliases);

  if (initTarget.receivers.size === 0) {
    return false;
  }

  let changed = false;

  for (const property of pattern.properties) {
    if (!t.isObjectProperty(property)) {
      continue;
    }

    const value = t.isAssignmentPattern(property.value)
      ? property.value.left
      : property.value;

    if (!t.isIdentifier(value)) {
      continue;
    }

    const key = objectPropertyKey(property);
    const target = emptyTarget();

    if (key === null) {
      if (initTarget.receivers.has("global")) {
        addReceiver(target, "Object");
        addReceiver(target, "Reflect");
      }

      for (const receiver of ["Object", "Reflect"] as const) {
        if (initTarget.receivers.has(receiver)) {
          addMethod(target, receiver, null);
        }
      }
    } else {
      if (initTarget.receivers.has("global")) {
        if (key === "Object") {
          addReceiver(target, "Object");
        } else if (key === "Reflect") {
          addReceiver(target, "Reflect");
        }
      }

      for (const receiver of ["Object", "Reflect"] as const) {
        if (initTarget.receivers.has(receiver)) {
          addMethod(target, receiver, key);
        }
      }
    }

    if (
      addAliasTarget(
        aliases,
        definition.scope.getBinding(value.name) ?? null,
        value.name,
        target
      )
    ) {
      changed = true;
    }
  }

  return changed;
}

/** 收集程序内 Object / Reflect / 全局对象及其方法形式的静态别名。 */
export function collectReflectionAliases(
  programPath: NodePath<t.Program> | null | undefined
) {
  const aliases: ReflectionAliases = {
    bindings: new Map(),
    names: new Map(),
  };

  if (!programPath) {
    return aliases;
  }

  const definitions: AliasDefinition[] = [];

  programPath.traverse({
    VariableDeclarator(path) {
      const { id, init } = path.node;

      if (!init) {
        return;
      }

      if (t.isIdentifier(id)) {
        definitions.push({
          binding: path.scope.getBinding(id.name) ?? null,
          name: id.name,
          init,
          scope: path.scope,
        });
      } else if (t.isObjectPattern(id)) {
        definitions.push({
          binding: null,
          name: null,
          init,
          scope: path.scope,
          pattern: id,
        });
      }
    },
    AssignmentExpression(path) {
      const { left, operator, right } = path.node;

      if (
        operator !== "=" &&
        operator !== "||=" &&
        operator !== "&&=" &&
        operator !== "??="
      ) {
        return;
      }

      if (t.isIdentifier(left)) {
        definitions.push({
          binding: path.scope.getBinding(left.name) ?? null,
          name: left.name,
          init: right,
          scope: path.scope,
        });
      } else if (t.isObjectPattern(left)) {
        definitions.push({
          binding: null,
          name: null,
          init: right,
          scope: path.scope,
          pattern: left,
        });
      }
    },
  });

  let changed = true;

  while (changed) {
    changed = false;

    for (const definition of definitions) {
      if (definition.pattern) {
        if (applyPatternDefinition(definition, aliases)) {
          changed = true;
        }

        continue;
      }

      if (definition.name === null) {
        continue;
      }

      const target = analyzeTarget(definition.init, definition.scope, aliases);

      if (
        addAliasTarget(aliases, definition.binding, definition.name, target)
      ) {
        changed = true;
      }
    }
  }

  return aliases;
}

/** 解析调用表达式 callee 可能命中的反射方法。 */
export function reflectionCallTargets(
  calleePath: NodePath | null | undefined,
  aliases: ReflectionAliases
) {
  if (!calleePath?.node) {
    return [];
  }

  return analyzeTarget(calleePath.node, calleePath.scope, aliases).methods;
}

/** 反射调用对应的拒绝原因；无命中返回 null。 */
export function reflectionCallRefusal(
  calleePath: NodePath | null | undefined,
  aliases: ReflectionAliases
) {
  const options = reflectionCallTargets(calleePath, aliases);

  for (const option of options) {
    if (option.property === null) {
      return [GUARD_PROTOTYPE_IDENTITY, CODE_PROTOTYPE_REFLECTION] as const;
    }

    const mapped = mappedRefusal({
      object: option.object,
      property: option.property,
    });

    if (mapped) {
      return mapped;
    }
  }

  return null;
}
