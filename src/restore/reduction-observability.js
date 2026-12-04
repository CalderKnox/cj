import traverseModule from "@babel/traverse";
import * as t from "@babel/types";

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
    MemberExpression(path) {
      if (accessors.size > 0) {
        recordMemberAccess(path, accesses, stack);
      }
    },
    CallExpression(path) {
      markOwner(path.node);

      const caller = stack.at(-1) ?? null;
      const targets = resolveCallTargets(path);

      if (
        targets.length === 0 &&
        isUnresolvedCallee(path.node.callee, path.scope)
      ) {
        unresolved.push(path.node.start);
      }

      for (const target of targets) {
        edges.push({ start: path.node.start, caller, target });
      }
    },
  });

  for (const access of accesses) {
    const kinds = accessors.get(access.binding)?.get(access.key);

    if (!kinds) {
      continue;
    }

    for (const target of access.kind === "set" ? kinds.set : kinds.get) {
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

    const descriptors = resolveStaticObject(args[1], path.scope);

    if (!descriptors) {
      return;
    }

    for (const property of descriptors.properties) {
      if (!t.isObjectProperty(property) || property.computed) {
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

  const fn = args[1];

  if (!isFunctionValue(fn)) {
    return;
  }

  addAccessor(
    accessors,
    resolveAliasBinding(path.scope.getBinding(callee.object.name)),
    staticKeyValue(args[0]),
    method === "__defineSetter__" ? "set" : "get",
    fn
  );
}

function addDescriptorAccessors(accessors, binding, key, descriptor, scope) {
  const object = resolveStaticObject(descriptor, scope);

  if (!object) {
    return;
  }

  for (const property of object.properties) {
    if (!t.isObjectProperty(property) || property.computed) {
      continue;
    }

    const name = staticPropertyKey(property);

    if (
      (name !== "get" && name !== "set") ||
      !isFunctionValue(property.value)
    ) {
      continue;
    }

    addAccessor(accessors, binding, key, name, property.value);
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

  const parent = path.parentPath;
  const writing = parent?.isAssignmentExpression() && parent.node.left === node;

  accesses.push({
    start: node.start,
    caller: stack.at(-1) ?? null,
    binding,
    key,
    kind: writing ? "set" : "get",
  });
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

/** 解析对象字面量或其静态别名绑定；重绑定的绑定不解析。 */
function resolveStaticObject(node, scope) {
  if (t.isObjectExpression(node)) {
    return node;
  }

  if (!t.isIdentifier(node)) {
    return null;
  }

  const binding = scope.getBinding(node.name);

  if (
    !binding?.path.isVariableDeclarator() ||
    binding.constantViolations.length > 0
  ) {
    return null;
  }

  const { init } = binding.path.node;

  return t.isObjectExpression(init) ? init : null;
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

/** 静态可解析的调用目标：直接函数值与未重绑定的函数绑定。 */
function resolveCallTargets(path) {
  const { callee } = path.node;

  if (isFunctionValue(callee)) {
    return [callee];
  }

  if (t.isMemberExpression(callee)) {
    return resolveMemberTargets(callee, path.scope);
  }

  if (!t.isIdentifier(callee)) {
    return [];
  }

  const binding = path.scope.getBinding(callee.name);

  if (!binding) {
    return [];
  }

  const targets = [];
  const { path: bindingPath } = binding;

  if (bindingPath.isFunctionDeclaration()) {
    targets.push(bindingPath.node);
  } else if (bindingPath.isVariableDeclarator()) {
    const { init } = bindingPath.node;

    if (isFunctionValue(init)) {
      targets.push(init);
    }
  }

  for (const violation of binding.constantViolations) {
    if (!violation.isAssignmentExpression()) {
      continue;
    }

    const { right } = violation.node;

    if (isFunctionValue(right)) {
      targets.push(right);
    }
  }

  return targets;
}

function isFunctionValue(node) {
  return t.isFunctionExpression(node) || t.isArrowFunctionExpression(node);
}

/** 调用的静态目标是否未知且可能指向用户函数（排除未绑定的全局内建）。 */
function isUnresolvedCallee(callee, scope) {
  if (t.isIdentifier(callee)) {
    return !scope.getBinding(callee.name);
  }

  if (!t.isMemberExpression(callee) || !t.isIdentifier(callee.object)) {
    return true;
  }

  return Boolean(scope.getBinding(callee.object.name));
}

/** `obj.method()`：obj 绑定到对象字面量且成员是静态函数值时解析到该函数。 */
function resolveMemberTargets(member, scope) {
  const property = staticMemberKey(member);

  if (property == null || !t.isIdentifier(member.object)) {
    return [];
  }

  const binding = scope.getBinding(member.object.name);

  if (!binding || !binding.path.isVariableDeclarator()) {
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

    if (entry.computed || staticPropertyKey(entry) !== property) {
      continue;
    }

    if (t.isObjectMethod(entry)) {
      targets.push(entry);
    } else if (isFunctionValue(entry.value)) {
      targets.push(entry.value);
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
  if (t.isIdentifier(property.key)) {
    return property.key.name;
  }

  if (t.isStringLiteral(property.key)) {
    return property.key.value;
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
