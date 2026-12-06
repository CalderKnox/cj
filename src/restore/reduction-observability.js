import traverseModule from "@babel/traverse";
import * as t from "@babel/types";

import { staticDescriptorObject } from "../utils/globals-dynamic-code.js";
import { collectGlobalTaint } from "../utils/globals.js";

const traverse = traverseModule.default ?? traverseModule;

/**
 * 当前 AST 中使删除 / 桩化不可接受的源码位置：不可观测写入本身，以及沿
 * 静态可解析调用边可能触达这些写入的调用点。同时返回无法静态解析、但可能
 * 触达隐藏写入的调用点（仅在程序中存在隐藏写入函数时有意义）。
 */
export function collectUnobservableEffectStarts(ast) {
  let programPath = null;

  traverse(ast, {
    Program(path) {
      programPath = path;
      path.stop();
    },
  });

  if (!programPath) {
    return { starts: [], unresolvedStarts: [] };
  }

  const writes = collectGlobalTaint(programPath).unobservableWrites;
  const closure = collectHiddenEffectStarts(programPath, writes);

  return {
    starts: [...writes, ...closure.starts],
    unresolvedStarts: closure.unresolvedStarts,
  };
}

/** 调用 / accessor 边界闭包：被触达的函数体内含不可观测写入时，触发点同样不可删除。 */
function collectHiddenEffectStarts(programPath, writeStarts) {
  if (writeStarts.length === 0) {
    return { starts: [], unresolvedStarts: [] };
  }

  const accessors = new Map();

  programPath.traverse({
    ObjectMethod(path) {
      recordObjectAccessor(path, accessors);
    },
    CallExpression(path) {
      recordCallAccessor(path, accessors);
    },
  });

  const writes = new Set(writeStarts);
  const hiddenFunctions = new Set();
  const edges = [];
  const accesses = [];
  const unresolved = [];
  const stack = [];

  const markOwner = (node) => {
    if (!writes.has(node?.start)) {
      return;
    }

    const owner = stack.at(-1);

    if (owner) {
      hiddenFunctions.add(owner);
    }
  };

  const recordCallEdge = (path, callee, node) => {
    markOwner(node);

    const caller = stack.at(-1) ?? null;
    const targets = resolveCallTargets(callee, path.scope);

    if (targets.length === 0 && isUnresolvedCallee(callee, path.scope)) {
      unresolved.push(node.start);
    }

    for (const target of targets) {
      edges.push({ start: node.start, caller, target });
    }
  };

  programPath.traverse({
    Function: {
      enter(path) {
        stack.push(path.node);
      },
      exit() {
        stack.pop();
      },
    },
    AssignmentExpression(path) {
      markOwner(path.node.left);

      if (accessors.size > 0) {
        recordDestructuringAccess(
          path.node.left,
          path.node.right,
          path.scope,
          path.node.start,
          accessors,
          accesses,
          stack
        );
      }
    },
    UpdateExpression(path) {
      markOwner(path.node.argument);
    },
    ForInStatement(path) {
      markOwner(path.node.left);
    },
    ForOfStatement(path) {
      markOwner(path.node.left);
    },
    VariableDeclarator(path) {
      if (accessors.size > 0) {
        recordDestructuringAccess(
          path.node.id,
          path.node.init,
          path.scope,
          path.node.start,
          accessors,
          accesses,
          stack
        );
      }
    },
    MemberExpression(path) {
      if (accessors.size > 0) {
        recordMemberAccess(path, accesses, stack);
      }
    },
    SpreadElement(path) {
      if (accessors.size > 0) {
        recordSpreadAccess(path, accessors, accesses, stack);
      }
    },
    CallExpression(path) {
      recordCallEdge(path, path.node.callee, path.node);

      if (accessors.size > 0) {
        recordBuiltinAccessorCall(path, accessors, accesses, stack);
      }
    },
    NewExpression(path) {
      recordCallEdge(path, path.node.callee, path.node);
    },
    OptionalCallExpression(path) {
      recordCallEdge(path, path.node.callee, path.node);
    },
    TaggedTemplateExpression(path) {
      recordCallEdge(path, path.node.tag, path.node);
    },
  });

  for (const access of accesses) {
    const kinds = accessors.get(access.binding)?.get(access.key);

    if (!kinds) {
      continue;
    }

    const targets = [];

    if (access.kind === "set" || access.kind === "both") {
      targets.push(...kinds.set);
    }

    if (access.kind === "get" || access.kind === "both") {
      targets.push(...kinds.get);
    }

    for (const target of targets) {
      edges.push({ start: access.start, caller: access.caller, target });
    }
  }

  let grew = true;

  while (grew) {
    grew = false;

    for (const { caller, target } of edges) {
      if (
        caller &&
        hiddenFunctions.has(target) &&
        !hiddenFunctions.has(caller)
      ) {
        hiddenFunctions.add(caller);
        grew = true;
      }
    }
  }

  return {
    starts: edges
      .filter(({ target }) => hiddenFunctions.has(target))
      .map(({ start }) => start),
    unresolvedStarts: hiddenFunctions.size > 0 ? [...new Set(unresolved)] : [],
  };
}

/** 记录 `var obj = { get x() {...} }` / `set x(v) {...}` 形式的 accessor。 */
function recordObjectAccessor(path, accessors) {
  const { kind } = path.node;

  if (kind !== "get" && kind !== "set") {
    return;
  }

  const declarator = path.parentPath?.parentPath;

  if (!declarator?.isVariableDeclarator()) {
    return;
  }

  const { id } = declarator.node;

  if (!t.isIdentifier(id)) {
    return;
  }

  addAccessor(
    accessors,
    path.scope.getBinding(id.name),
    staticPropertyKey(path.node),
    kind,
    path.node
  );
}

/** 记录 `Object.defineProperty` / `defineProperties` / `__defineSetter__` 形式的 accessor。 */
function recordCallAccessor(path, accessors) {
  const { callee, arguments: args } = path.node;
  const method = staticCalleeName(callee);

  if (method === "defineProperty" || method === "defineProperties") {
    const target = args[0];

    if (!t.isIdentifier(target)) {
      return;
    }

    const binding = resolveAliasBinding(path.scope.getBinding(target.name));

    if (method === "defineProperty") {
      addDescriptorAccessors(
        accessors,
        binding,
        staticKeyValue(args[1]),
        args[2],
        path.scope
      );

      return;
    }

    const descriptors = staticDescriptorObject(args[1], path.scope);

    if (!descriptors) {
      return;
    }

    for (const property of descriptors.properties) {
      if (!t.isObjectProperty(property)) {
        continue;
      }

      addDescriptorAccessors(
        accessors,
        binding,
        staticPropertyKey(property),
        property.value,
        path.scope
      );
    }

    return;
  }

  if (method !== "__defineSetter__" && method !== "__defineGetter__") {
    return;
  }

  if (!t.isMemberExpression(callee) || !t.isIdentifier(callee.object)) {
    return;
  }

  const accessor = method === "__defineSetter__" ? "set" : "get";
  const binding = resolveAliasBinding(
    path.scope.getBinding(callee.object.name)
  );
  const key = staticKeyValue(args[0]);

  for (const target of resolveValueTargets(args[1], path.scope)) {
    addAccessor(accessors, binding, key, accessor, target);
  }
}

function addDescriptorAccessors(accessors, binding, key, descriptor, scope) {
  const object = staticDescriptorObject(descriptor, scope);

  if (!object) {
    return;
  }

  for (const property of object.properties) {
    if (!t.isObjectProperty(property) && !t.isObjectMethod(property)) {
      continue;
    }

    const name = staticPropertyKey(property);

    if (name !== "get" && name !== "set") {
      continue;
    }

    if (t.isObjectMethod(property)) {
      addAccessor(accessors, binding, key, name, property);

      continue;
    }

    for (const target of resolveValueTargets(property.value, scope)) {
      addAccessor(accessors, binding, key, name, target);
    }
  }
}

/** 记录对绑定对象属性的读写：写入触发 setter，读取触发 getter。 */
function recordMemberAccess(path, accesses, stack) {
  const node = path.node;
  const key = staticMemberKey(node);

  if (key == null || !t.isIdentifier(node.object)) {
    return;
  }

  const binding = resolveAliasBinding(path.scope.getBinding(node.object.name));

  if (!binding) {
    return;
  }

  const kind = memberAccessKind(path);

  if (kind === "none") {
    return;
  }

  accesses.push({
    start: node.start,
    caller: stack.at(-1) ?? null,
    binding,
    key,
    kind,
  });
}

/** 成员表达式在父节点中的访问方式：读取、写入或读写。 */
function memberAccessKind(path) {
  let current = path;
  let parent = current.parentPath;

  while (
    parent &&
    (parent.isArrayPattern() ||
      parent.isObjectPattern() ||
      parent.isRestElement() ||
      parent.isAssignmentPattern())
  ) {
    current = parent;
    parent = parent.parentPath;
  }

  if (parent?.isAssignmentExpression() && parent.node.left === current.node) {
    return parent.node.operator === "=" ? "set" : "both";
  }

  if (parent?.isUpdateExpression() && parent.node.argument === current.node) {
    return "both";
  }

  if (
    (parent?.isForInStatement() || parent?.isForOfStatement()) &&
    parent.node.left === current.node
  ) {
    return "set";
  }

  if (
    parent?.isUnaryExpression({ operator: "delete" }) &&
    parent.node.argument === current.node
  ) {
    return "none";
  }

  return "get";
}

/** 解构读取会触发源对象的 getter。 */
function recordDestructuringAccess(
  pattern,
  source,
  scope,
  start,
  accessors,
  accesses,
  stack
) {
  if (!t.isObjectPattern(pattern) || !t.isIdentifier(source)) {
    return;
  }

  const binding = resolveAliasBinding(scope.getBinding(source.name));

  if (!binding) {
    return;
  }

  const caller = stack.at(-1) ?? null;

  for (const property of pattern.properties) {
    if (t.isRestElement(property)) {
      pushAllAccessorKeys(binding, accessors, accesses, start, caller, "get");

      continue;
    }

    if (!t.isObjectProperty(property)) {
      continue;
    }

    const key = staticPropertyKey(property);

    if (key == null) {
      pushAllAccessorKeys(binding, accessors, accesses, start, caller, "get");

      continue;
    }

    accesses.push({ start, caller, binding, key, kind: "get" });
  }
}

/** 对象展开会读取源对象的全部可枚举属性（含 getter）。 */
function recordSpreadAccess(path, accessors, accesses, stack) {
  const { argument } = path.node;

  if (!path.parentPath?.isObjectExpression() || !t.isIdentifier(argument)) {
    return;
  }

  const binding = resolveAliasBinding(path.scope.getBinding(argument.name));

  if (!binding) {
    return;
  }

  pushAllAccessorKeys(
    binding,
    accessors,
    accesses,
    path.node.start,
    stack.at(-1) ?? null,
    "get"
  );
}

/** `Object.assign` / `Reflect.set` / `Object.values` / `JSON.stringify` 的隐式 accessor 调用。 */
function recordBuiltinAccessorCall(path, accessors, accesses, stack) {
  const { callee, arguments: args } = path.node;
  const method = staticCalleeName(callee);
  const receiver = t.isIdentifier(callee.object) ? callee.object.name : null;

  if (!receiver || path.scope.getBinding(receiver)) {
    return;
  }

  const caller = stack.at(-1) ?? null;
  const start = path.node.start;

  if (method === "assign" && receiver === "Object") {
    const target = bindingOf(args[0], path.scope);

    if (target && t.isObjectExpression(args[1])) {
      for (const property of args[1].properties) {
        if (!t.isObjectProperty(property) && !t.isObjectMethod(property)) {
          continue;
        }

        const key = staticPropertyKey(property);

        if (key != null) {
          accesses.push({ start, caller, binding: target, key, kind: "set" });
        }
      }
    }

    const source = bindingOf(args[1], path.scope);

    if (source) {
      pushAllAccessorKeys(source, accessors, accesses, start, caller, "get");
    }

    return;
  }

  if (method === "set" && receiver === "Reflect") {
    const target = bindingOf(args[0], path.scope);
    const key = staticKeyValue(args[1]);

    if (target && key != null) {
      accesses.push({ start, caller, binding: target, key, kind: "set" });
    }

    return;
  }

  if ((method === "values" || method === "entries") && receiver === "Object") {
    const source = bindingOf(args[0], path.scope);

    if (source) {
      pushAllAccessorKeys(source, accessors, accesses, start, caller, "get");
    }

    return;
  }

  if (method === "stringify" && receiver === "JSON") {
    const source = bindingOf(args[0], path.scope);

    if (source) {
      pushAllAccessorKeys(source, accessors, accesses, start, caller, "get");
    }
  }
}

function bindingOf(node, scope) {
  return t.isIdentifier(node)
    ? resolveAliasBinding(scope.getBinding(node.name))
    : null;
}

function pushAllAccessorKeys(
  binding,
  accessors,
  accesses,
  start,
  caller,
  kind
) {
  const entry = accessors.get(binding);

  if (!entry) {
    return;
  }

  for (const key of entry.keys()) {
    accesses.push({ start, caller, binding, key, kind });
  }
}

/** 跟随 `var alias = target` 形式的静态别名链（别名不得被重绑定）。 */
function resolveAliasBinding(binding, seen = new Set()) {
  if (!binding || seen.has(binding)) {
    return binding;
  }

  seen.add(binding);

  const { path } = binding;

  if (!path?.isVariableDeclarator() || binding.constantViolations.length > 0) {
    return binding;
  }

  const { init } = path.node;

  if (!t.isIdentifier(init)) {
    return binding;
  }

  const next = path.scope.getBinding(init.name);

  return next && next !== binding ? resolveAliasBinding(next, seen) : binding;
}

function addAccessor(accessors, binding, key, kind, node) {
  if (!binding || key == null) {
    return;
  }

  let entry = accessors.get(binding);

  if (!entry) {
    entry = new Map();
    accessors.set(binding, entry);
  }

  let kinds = entry.get(key);

  if (!kinds) {
    kinds = { get: [], set: [] };
    entry.set(key, kinds);
  }

  kinds[kind].push(node);
}

function staticCalleeName(callee) {
  if (!t.isMemberExpression(callee) || callee.computed) {
    return null;
  }

  return t.isIdentifier(callee.property) ? callee.property.name : null;
}

function staticKeyValue(node) {
  return t.isStringLiteral(node) ? node.value : null;
}

/** 静态可解析的调用目标：直接函数值、未重绑定的函数绑定与静态别名。 */
function resolveCallTargets(callee, scope) {
  if (isFunctionValue(callee) || t.isObjectMethod?.(callee)) {
    return [callee];
  }

  if (t.isMemberExpression(callee) || t.isOptionalMemberExpression?.(callee)) {
    return resolveMemberTargets(callee, scope);
  }

  if (!t.isIdentifier(callee)) {
    return [];
  }

  return resolveIdentifierTargets(callee, scope);
}

function resolveIdentifierTargets(identifier, scope, seen = new Set()) {
  const binding = scope.getBinding(identifier.name);

  if (!binding || seen.has(binding)) {
    return [];
  }

  seen.add(binding);

  const targets = [];
  const { path: bindingPath } = binding;

  if (bindingPath.isFunctionDeclaration()) {
    targets.push(bindingPath.node);
  } else if (
    isFunctionValue(bindingPath.node) ||
    t.isObjectMethod?.(bindingPath.node)
  ) {
    targets.push(bindingPath.node);
  } else if (bindingPath.isVariableDeclarator()) {
    targets.push(
      ...resolveValueTargets(bindingPath.node.init, bindingPath.scope, seen)
    );
  }

  for (const violation of binding.constantViolations) {
    if (!violation.isAssignmentExpression()) {
      continue;
    }

    targets.push(
      ...resolveValueTargets(violation.node.right, violation.scope, seen)
    );
  }

  return targets;
}

function resolveValueTargets(node, scope, seen = new Set()) {
  if (!node) {
    return [];
  }

  if (isFunctionValue(node) || t.isObjectMethod?.(node)) {
    return [node];
  }

  if (t.isIdentifier(node)) {
    return resolveIdentifierTargets(node, scope, seen);
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression?.(node)) {
    return resolveMemberTargets(node, scope, seen);
  }

  return [];
}

function isFunctionValue(node) {
  return t.isFunctionExpression(node) || t.isArrowFunctionExpression(node);
}

/** 调用的静态目标是否未知且可能指向用户函数（排除未绑定的全局内建）。 */
function isUnresolvedCallee(callee, scope) {
  if (t.isIdentifier(callee)) {
    return Boolean(scope.getBinding(callee.name));
  }

  if (
    (!t.isMemberExpression(callee) &&
      !t.isOptionalMemberExpression?.(callee)) ||
    !t.isIdentifier(callee.object)
  ) {
    return true;
  }

  return Boolean(scope.getBinding(callee.object.name));
}

/** `obj.method()`：obj 绑定到对象字面量且成员是静态函数值时解析到该函数。 */
function resolveMemberTargets(member, scope, seen = new Set()) {
  const property = staticMemberKey(member);

  if (property == null || !t.isIdentifier(member.object)) {
    return [];
  }

  const binding = resolveAliasBinding(scope.getBinding(member.object.name));

  if (!binding?.path.isVariableDeclarator()) {
    return [];
  }

  const { init } = binding.path.node;

  if (!t.isObjectExpression(init)) {
    return [];
  }

  const targets = [];

  for (const entry of init.properties) {
    if (!t.isObjectProperty(entry) && !t.isObjectMethod(entry)) {
      continue;
    }

    if (staticPropertyKey(entry) !== property) {
      continue;
    }

    if (t.isObjectMethod(entry)) {
      targets.push(entry);
    } else {
      targets.push(...resolveValueTargets(entry.value, scope, seen));
    }
  }

  return targets;
}

function staticMemberKey(member) {
  if (!member.computed && t.isIdentifier(member.property)) {
    return member.property.name;
  }

  if (member.computed && t.isStringLiteral(member.property)) {
    return member.property.value;
  }

  return null;
}

function staticPropertyKey(property) {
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

/** 候选的删除 / 改写范围是否覆盖不可观测写入。 */
export function rangeContainsUnobservableWrite(unobservableWrites, candidate) {
  if (unobservableWrites.length === 0) {
    return false;
  }

  const { start, end } = candidate;

  return unobservableWrites.some(
    (position) => position >= start && position < end
  );
}
