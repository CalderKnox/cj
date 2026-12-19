import traverseModule from "@babel/traverse";
import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";
import { staticDescriptorObject } from "@cj/core/utils/globals-dynamic-code.js";
import { collectGlobalTaint } from "@cj/core/utils/globals.js";

const traverse = traverseModule;
type ClassNode = t.ClassDeclaration | t.ClassExpression;
type ClassSide = "static" | "instance";
interface AccessorKinds {
  get: t.Node[];
  set: t.Node[];
}
type AccessorOwner = Binding | t.ObjectExpression;
type AccessorMap = Map<AccessorOwner, Map<string, AccessorKinds>>;
const WILDCARD_ACCESSOR_KEY = "*";
type AccessorKindsMap = Map<string, AccessorKinds>;
interface ClassMembers {
  constructorNode: t.ClassMethod | null;
  staticAccessors: AccessorKindsMap;
  instanceAccessors: AccessorKindsMap;
  staticMembers: Map<string, t.Node[]>;
  instanceMembers: Map<string, t.Node[]>;
}
type ClassMap = Map<ClassNode, ClassMembers>;
interface AccessorTarget {
  binding: Binding | null;
  classNode: ClassNode | null;
  classSide: ClassSide | "both";
  objectNodes?: readonly t.ObjectExpression[];
}
interface CallEdge {
  start: number | null | undefined;
  caller: t.Node | null;
  target: t.Node;
}
interface AccessRecord {
  start: number | null | undefined;
  caller: t.Node | null;
  target: AccessorTarget;
  key: string;
  kind: string;
}
interface AccessorContext {
  accessors: AccessorMap;
  classes: ClassMap;
  accesses: AccessRecord[];
  stack: t.Node[];
}
interface CandidateRange {
  start: number | null;
  end: number | null;
}
/** 收集不可删除 / 桩化的不可观测写入位置与无法静态解析的调用点。 */
export function collectUnobservableEffectStarts(ast: t.File) {
  let programPath: NodePath<t.Program> | null = null;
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
function collectHiddenEffectStarts(
  programPath: NodePath<t.Program>,
  writeStarts: readonly (number | null | undefined)[]
) {
  if (writeStarts.length === 0) {
    return { starts: [], unresolvedStarts: [] };
  }
  const accessors: AccessorMap = new Map();
  const classes: ClassMap = new Map();
  programPath.traverse({
    ObjectMethod(path) {
      recordObjectAccessor(path, accessors);
    },
    Class(path) {
      recordClassMembers(path, classes);
    },
    CallExpression(path) {
      recordCallAccessor(path, accessors);
    },
    OptionalCallExpression(path) {
      recordCallAccessor(path, accessors);
    },
  });
  const writes = new Set(writeStarts);
  const hiddenFunctions = new Set<t.Node>();
  const edges: CallEdge[] = [];
  const accesses: AccessRecord[] = [];
  const unresolved: (number | null | undefined)[] = [];
  const stack: t.Node[] = [];
  const pushedClassFields = new WeakSet<t.ClassProperty>();
  const context: AccessorContext = { accessors, classes, accesses, stack };
  const enabled = () => accessors.size > 0 || classes.size > 0;
  const markOwner = (node: t.Node | null | undefined) => {
    if (!writes.has(node?.start)) {
      return;
    }
    const owner = stack.at(-1);
    if (owner) {
      hiddenFunctions.add(owner);
    }
  };
  const recordCallEdge = (path: NodePath, callee: t.Node, node: t.Node) => {
    markOwner(node);
    const caller = stack.at(-1) ?? null;
    const targets = resolveCallTargets(callee, path.scope, classes);
    if (t.isNewExpression(node)) {
      const classNode = resolveNewClass(node, path.scope);
      if (classNode) {
        targets.push(classNode);
        const constructorNode = classes.get(classNode)?.constructorNode;
        if (constructorNode) {
          targets.push(constructorNode);
        }
      }
    }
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
    ClassProperty: {
      enter(path) {
        if (
          path.node.static ||
          !path.node.value ||
          staticClassKey(path.node) == null
        ) {
          return;
        }
        const classNode = enclosingClassNode(path);
        if (classNode) {
          stack.push(classNode);
          pushedClassFields.add(path.node);
        }
      },
      exit(path) {
        if (pushedClassFields.delete(path.node)) {
          stack.pop();
        }
      },
    },
    AssignmentExpression(path) {
      markOwner(path.node.left);
      if (enabled()) {
        recordDestructuringAccess(
          path.node.left,
          path.node.right,
          path.scope,
          path.node.start,
          context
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
      if (enabled()) {
        recordDestructuringAccess(
          path.node.id,
          path.node.init,
          path.scope,
          path.node.start,
          context
        );
      }
    },
    MemberExpression(path) {
      markOwner(path.node);
      if (enabled()) {
        recordMemberAccess(path, context);
      }
    },
    OptionalMemberExpression(path) {
      markOwner(path.node);
      if (enabled()) {
        recordMemberAccess(path, context);
      }
    },
    ObjectExpression(path) {
      markOwner(path.node);
    },
    UnaryExpression(path) {
      if (path.node.operator === "delete") {
        markOwner(path.node.argument);
      }
    },
    SpreadElement(path) {
      if (enabled()) {
        recordSpreadAccess(path, context);
      }
    },
    CallExpression(path) {
      recordCallEdge(path, path.node.callee, path.node);
      if (enabled()) {
        recordBuiltinAccessorCall(path, context);
      }
    },
    NewExpression(path) {
      recordCallEdge(path, path.node.callee, path.node);
    },
    OptionalCallExpression(path) {
      recordCallEdge(path, path.node.callee, path.node);
      if (enabled()) {
        recordBuiltinAccessorCall(path, context);
      }
    },
    TaggedTemplateExpression(path) {
      recordCallEdge(path, path.node.tag, path.node);
    },
  });
  for (const access of accesses) {
    const kinds = accessorKindsFor(access.target, access.key, context);
    if (!kinds) {
      continue;
    }
    const targets: t.Node[] = [];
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
function recordObjectAccessor(
  path: NodePath<t.ObjectMethod>,
  accessors: AccessorMap
) {
  const { kind } = path.node;
  const objectPath = path.parentPath;
  if ((kind !== "get" && kind !== "set") || !objectPath?.isObjectExpression()) {
    return;
  }
  addAccessor(
    accessors,
    objectPath.node,
    objectMethodKey(path),
    kind,
    path.node
  );
}
function objectMethodKey(path: NodePath<t.ObjectMethod>) {
  const direct = staticPropertyKey(path.node);
  if (direct !== null) {
    return direct;
  }
  if (!path.node.computed || !t.isIdentifier(path.node.key)) {
    return null;
  }
  const binding = path.scope.getBinding(path.node.key.name);
  if (!binding?.constant || !binding.path.isVariableDeclarator()) {
    return null;
  }
  const init = binding.path.node.init;
  if (t.isStringLiteral(init)) {
    return init.value;
  }
  return t.isNumericLiteral(init) ? String(init.value) : null;
}
function recordCallAccessor(
  path: NodePath<t.CallExpression | t.OptionalCallExpression>,
  accessors: AccessorMap
) {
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
  if (
    (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee)) ||
    !t.isIdentifier(callee.object)
  ) {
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
function addDescriptorAccessors(
  accessors: AccessorMap,
  binding: Binding | null,
  key: string | null,
  descriptor: t.Node | null | undefined,
  scope: Scope
) {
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
function recordMemberAccess(
  path: NodePath<t.MemberExpression | t.OptionalMemberExpression>,
  context: AccessorContext
) {
  const node = path.node;
  const key = staticMemberKey(node);
  const kind = key == null ? "none" : memberAccessKind(path);
  if (key == null || kind === "none") {
    return;
  }
  const target = resolveAccessorTarget(node.object, path.scope);
  if (!target) {
    return;
  }
  context.accesses.push({
    start: node.start,
    caller: context.stack.at(-1) ?? null,
    target,
    key,
    kind,
  });
}
function memberAccessKind(
  path: NodePath<t.MemberExpression | t.OptionalMemberExpression>
) {
  let current: NodePath = path;
  let parent: NodePath | null = current.parentPath;
  while (
    parent &&
    (parent.isArrayPattern() ||
      parent.isObjectPattern() ||
      parent.isRestElement() ||
      parent.isAssignmentPattern() ||
      (parent.isObjectProperty() && parent.node.value === current.node))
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
function recordDestructuringAccess(
  pattern: t.Node,
  source: t.Node | null | undefined,
  scope: Scope,
  start: number | null | undefined,
  context: AccessorContext
) {
  if (!t.isObjectPattern(pattern)) {
    return;
  }
  const target = resolveAccessorTarget(source, scope);
  if (!target) {
    return;
  }
  const caller = context.stack.at(-1) ?? null;
  for (const property of pattern.properties) {
    if (t.isRestElement(property)) {
      pushAllAccessorKeys(context, target, start, "get");
      continue;
    }
    if (!t.isObjectProperty(property)) {
      continue;
    }
    const key = staticPropertyKey(property);
    if (key == null) {
      pushAllAccessorKeys(context, target, start, "get");
      continue;
    }
    context.accesses.push({ start, caller, target, key, kind: "get" });
  }
}
function recordSpreadAccess(
  path: NodePath<t.SpreadElement>,
  context: AccessorContext
) {
  const { argument } = path.node;
  if (!path.parentPath?.isObjectExpression()) {
    return;
  }
  const target = resolveAccessorTarget(argument, path.scope);
  if (!target) {
    return;
  }
  pushAllAccessorKeys(context, target, path.node.start, "get");
}
function recordBuiltinAccessorCall(
  path: NodePath<t.CallExpression | t.OptionalCallExpression>,
  context: AccessorContext
) {
  const { callee, arguments: args } = path.node;
  const method = staticCalleeName(callee);
  const receiver =
    (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) &&
    t.isIdentifier(callee.object)
      ? callee.object.name
      : null;
  if (!receiver || path.scope.getBinding(receiver)) {
    return;
  }
  const caller = context.stack.at(-1) ?? null;
  const start = path.node.start;
  if (method === "assign" && receiver === "Object") {
    const target = resolveAccessorTarget(args[0], path.scope);
    if (target && t.isObjectExpression(args[1])) {
      for (const property of args[1].properties) {
        if (!t.isObjectProperty(property) && !t.isObjectMethod(property)) {
          continue;
        }
        const key = staticPropertyKey(property);
        if (key != null) {
          context.accesses.push({ start, caller, target, key, kind: "set" });
        }
      }
    }
    const source = resolveAccessorTarget(args[1], path.scope);
    if (source) {
      pushAllAccessorKeys(context, source, start, "get");
    }
    return;
  }
  if (method === "set" && receiver === "Reflect") {
    const target = resolveAccessorTarget(args[0], path.scope);
    const key = staticKeyValue(args[1]);
    if (target && key != null) {
      context.accesses.push({ start, caller, target, key, kind: "set" });
    }
    return;
  }
  if ((method === "values" || method === "entries") && receiver === "Object") {
    const source = resolveAccessorTarget(args[0], path.scope);
    if (source) {
      pushAllAccessorKeys(context, source, start, "get");
    }
    return;
  }
  if (method === "stringify" && receiver === "JSON") {
    const source = resolveAccessorTarget(args[0], path.scope);
    if (source) {
      pushAllAccessorKeys(context, source, start, "get");
    }
  }
}
function pushAllAccessorKeys(
  context: AccessorContext,
  target: AccessorTarget,
  start: number | null | undefined,
  kind: string
) {
  const caller = context.stack.at(-1) ?? null;
  for (const key of accessorKeysFor(target, context)) {
    context.accesses.push({ start, caller, target, key, kind });
  }
}
function accessorKeysFor(target: AccessorTarget, context: AccessorContext) {
  const keys = new Set<string>();
  const collect = (owner: AccessorOwner | null) => {
    if (!owner) {
      return;
    }
    for (const key of context.accessors.get(owner)?.keys() ?? []) {
      keys.add(key);
    }
  };
  collect(target.binding);
  for (const objectNode of target.objectNodes ?? []) {
    collect(objectNode);
  }
  const entry = target.classNode
    ? context.classes.get(target.classNode)
    : undefined;
  if (entry) {
    if (target.classSide !== "instance") {
      for (const key of entry.staticAccessors.keys()) {
        keys.add(key);
      }
    }
    if (target.classSide !== "static") {
      for (const key of entry.instanceAccessors.keys()) {
        keys.add(key);
      }
    }
  }
  return keys;
}
function accessorKindsFor(
  target: AccessorTarget,
  key: string,
  context: AccessorContext
) {
  const get: t.Node[] = [];
  const set: t.Node[] = [];
  const merge = (kinds: AccessorKinds | undefined) => {
    if (!kinds) {
      return;
    }
    get.push(...kinds.get);
    set.push(...kinds.set);
  };
  const mergeMap = (
    map: Map<string, AccessorKinds> | undefined,
    propertyKey: string
  ) => {
    if (!map) {
      return;
    }
    merge(map.get(propertyKey));
    if (propertyKey !== WILDCARD_ACCESSOR_KEY) {
      merge(map.get(WILDCARD_ACCESSOR_KEY));
    }
  };
  if (target.binding) {
    mergeMap(context.accessors.get(target.binding), key);
  }
  for (const objectNode of target.objectNodes ?? []) {
    mergeMap(context.accessors.get(objectNode), key);
  }
  const entry = target.classNode
    ? context.classes.get(target.classNode)
    : undefined;
  if (entry) {
    if (target.classSide !== "instance") {
      merge(entry.staticAccessors.get(key));
    }
    if (target.classSide !== "static") {
      merge(entry.instanceAccessors.get(key));
    }
  }
  return get.length === 0 && set.length === 0 ? null : { get, set };
}
const resolveAliasBinding: (
  binding: Binding | null | undefined,
  seen?: Set<Binding>
) => Binding | null = (binding, seen = new Set()) => {
  if (!binding || seen.has(binding)) {
    return binding ?? null;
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
};
function addAccessor(
  accessors: AccessorMap,
  owner: AccessorOwner | null,
  key: string | null,
  kind: "get" | "set",
  node: t.Node
) {
  if (!owner) {
    return;
  }
  const normalizedKey = key ?? WILDCARD_ACCESSOR_KEY;
  let entry = accessors.get(owner);
  if (!entry) {
    entry = new Map();
    accessors.set(owner, entry);
  }
  let kinds = entry.get(normalizedKey);
  if (!kinds) {
    kinds = { get: [], set: [] };
    entry.set(normalizedKey, kinds);
  }
  kinds[kind].push(node);
}
function staticCalleeName(callee: t.Node | null | undefined) {
  if (
    (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee)) ||
    callee.computed
  ) {
    return null;
  }
  return t.isIdentifier(callee.property) ? callee.property.name : null;
}
function staticKeyValue(node: t.Node | null | undefined) {
  return t.isStringLiteral(node) ? node.value : null;
}
function recordClassMembers(path: NodePath<t.Class>, classes: ClassMap) {
  const members: ClassMembers = {
    constructorNode: null,
    staticAccessors: new Map(),
    instanceAccessors: new Map(),
    staticMembers: new Map(),
    instanceMembers: new Map(),
  };
  for (const member of path.node.body.body) {
    if (t.isClassMethod(member)) {
      if (member.kind === "constructor" && !member.static) {
        members.constructorNode = member;
        continue;
      }
      const key = staticClassKey(member);
      if (key == null) {
        continue;
      }
      if (member.kind === "get" || member.kind === "set") {
        addKind(
          member.static ? members.staticAccessors : members.instanceAccessors,
          key,
          member.kind,
          member
        );
      } else {
        pushClassMember(
          member.static ? members.staticMembers : members.instanceMembers,
          key,
          member
        );
      }
    } else if (t.isClassProperty(member)) {
      const key = staticClassKey(member);
      if (key == null || !member.value) {
        continue;
      }
      pushClassMember(
        member.static ? members.staticMembers : members.instanceMembers,
        key,
        member.value
      );
    }
  }
  classes.set(path.node, members);
}
function pushClassMember(
  members: Map<string, t.Node[]>,
  key: string,
  node: t.Node
) {
  const existing = members.get(key);
  if (existing) {
    existing.push(node);
  } else {
    members.set(key, [node]);
  }
}
function staticClassKey(member: t.ClassMethod | t.ClassProperty) {
  if (!member.computed && t.isIdentifier(member.key)) {
    return member.key.name;
  }
  if (t.isStringLiteral(member.key)) {
    return member.key.value;
  }
  if (t.isNumericLiteral(member.key)) {
    return String(member.key.value);
  }
  return null;
}
function addKind(
  map: AccessorKindsMap,
  key: string,
  kind: "get" | "set",
  node: t.Node
) {
  let kinds = map.get(key);
  if (!kinds) {
    kinds = { get: [], set: [] };
    map.set(key, kinds);
  }
  kinds[kind].push(node);
}
function enclosingClassNode(path: NodePath) {
  let current = path.parentPath;
  while (current) {
    if (current.isClassDeclaration() || current.isClassExpression()) {
      return current.node;
    }
    current = current.parentPath;
  }
  return null;
}
function enclosingClassOfScope(scope: Scope) {
  let current: NodePath | null = scope.path;
  while (current) {
    if (current.isClassDeclaration() || current.isClassExpression()) {
      return current.node;
    }
    current = current.parentPath;
  }
  return null;
}
const thisClassSide: (scope: Scope) => ClassSide | "both" = (scope) => {
  let current: NodePath | null = scope.path;
  while (current) {
    if (current.isClassMethod()) {
      return current.node.static ? "static" : "instance";
    }
    if (current.isClassProperty()) {
      return current.node.static ? "static" : "instance";
    }
    if (current.isClassDeclaration() || current.isClassExpression()) {
      return "both";
    }
    current = current.parentPath;
  }
  return "both";
};
function resolveClassNode(binding: Binding | null | undefined) {
  const resolved = resolveAliasBinding(binding);
  const { path } = resolved ?? {};
  if (!path) {
    return null;
  }
  if (path.isClassDeclaration() || path.isClassExpression()) {
    return path.node;
  }
  if (path.isVariableDeclarator() && t.isClassExpression(path.node.init)) {
    return path.node.init;
  }
  return null;
}
function resolveClassCallee(callee: t.Node, scope: Scope) {
  if (t.isClassExpression(callee)) {
    return callee;
  }
  if (t.isIdentifier(callee)) {
    return resolveClassNode(scope.getBinding(callee.name));
  }
  return null;
}
function resolveNewClass(node: t.Node | null | undefined, scope: Scope) {
  if (!node || !t.isNewExpression(node)) {
    return null;
  }
  return resolveClassCallee(node.callee, scope);
}
function resolveInstanceClass(binding: Binding | null | undefined) {
  const resolved = resolveAliasBinding(binding);
  const { path } = resolved ?? {};
  if (
    !resolved ||
    !path?.isVariableDeclarator() ||
    resolved.constantViolations.length > 0
  ) {
    return null;
  }
  return resolveNewClass(path.node.init, path.scope);
}
function collectObjectExpressions(
  node: t.Node | null | undefined,
  scope: Scope,
  out: t.ObjectExpression[],
  seen: Set<Binding>,
  depth: number
) {
  if (!node || depth > 16) {
    return;
  }
  if (t.isConditionalExpression(node)) {
    collectObjectExpressions(node.consequent, scope, out, seen, depth + 1);
    collectObjectExpressions(node.alternate, scope, out, seen, depth + 1);
    return;
  }
  if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
    for (const target of resolveCallTargets(node.callee, scope)) {
      collectReturnedObjects(target, scope, out, seen, depth + 1);
    }
    return;
  }
  if (t.isIdentifier(node)) {
    const binding = scope.getBinding(node.name);
    if (!binding || seen.has(binding)) {
      return;
    }
    seen.add(binding);
    const bindingPath = binding.path;
    if (bindingPath.isVariableDeclarator() && bindingPath.node.init) {
      collectObjectExpressions(
        bindingPath.node.init,
        bindingPath.scope,
        out,
        seen,
        depth + 1
      );
    }
    for (const violation of binding.constantViolations) {
      if (violation.isAssignmentExpression()) {
        collectObjectExpressions(
          violation.node.right,
          violation.scope,
          out,
          seen,
          depth + 1
        );
      }
    }
    return;
  }
  let next: t.Node | null | undefined = null;
  if (t.isParenthesizedExpression(node)) {
    next = node.expression;
  } else if (t.isAssignmentExpression(node)) {
    next = node.right;
  } else if (t.isSequenceExpression(node)) {
    next = node.expressions.at(-1);
  }
  if (t.isObjectExpression(node)) {
    out.push(node);
  } else if (next) {
    collectObjectExpressions(next, scope, out, seen, depth + 1);
  }
}
function collectReturnedObjects(
  fnNode: t.Node,
  scope: Scope,
  out: t.ObjectExpression[],
  seen: Set<Binding>,
  depth: number
) {
  const body = "body" in fnNode ? fnNode.body : null;
  if (!body || Array.isArray(body)) {
    return;
  }
  if (!t.isBlockStatement(body)) {
    if (t.isExpression(body)) {
      collectObjectExpressions(body, scope, out, seen, depth + 1);
    }
    return;
  }
  const stack: t.Node[] = [...body.body];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || t.isFunction(current) || t.isClass(current)) {
      continue;
    }
    if (t.isReturnStatement(current)) {
      if (current.argument) {
        collectObjectExpressions(current.argument, scope, out, seen, depth + 1);
      }
      continue;
    }
    for (const key of t.VISITOR_KEYS[current.type] ?? []) {
      const value = Reflect.get(current, key);
      for (const entry of Array.isArray(value) ? value : [value]) {
        if (t.isNode(entry)) stack.push(entry);
      }
    }
  }
}
function bindingObjectNodes(binding: Binding | null | undefined) {
  if (!binding) {
    return [];
  }
  const out: t.ObjectExpression[] = [];
  const seen = new Set<Binding>([binding]);
  const bindingPath = binding.path;
  if (bindingPath.isVariableDeclarator() && bindingPath.node.init) {
    collectObjectExpressions(
      bindingPath.node.init,
      bindingPath.scope,
      out,
      seen,
      0
    );
  }
  for (const violation of binding.constantViolations) {
    if (violation.isAssignmentExpression()) {
      collectObjectExpressions(
        violation.node.right,
        violation.scope,
        out,
        seen,
        0
      );
    }
  }
  return out;
}
const resolveAccessorTarget: (
  node: t.Node | null | undefined,
  scope: Scope
) => AccessorTarget | null = (node, scope) => {
  if (!node) {
    return null;
  }
  if (t.isObjectExpression(node)) {
    return {
      binding: null,
      classNode: null,
      classSide: "both",
      objectNodes: [node],
    };
  }
  if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
    const out: t.ObjectExpression[] = [];
    collectObjectExpressions(node, scope, out, new Set(), 0);
    if (out.length > 0) {
      return {
        binding: null,
        classNode: null,
        classSide: "both",
        objectNodes: out,
      };
    }
  }
  if (t.isIdentifier(node)) {
    const binding = resolveAliasBinding(scope.getBinding(node.name));
    if (!binding) {
      return null;
    }
    const objectNodes = bindingObjectNodes(binding);
    const staticClass = resolveClassNode(binding);
    if (staticClass) {
      return {
        binding,
        classNode: staticClass,
        classSide: "static",
        objectNodes,
      };
    }
    const instanceClass = resolveInstanceClass(binding);
    if (instanceClass) {
      return {
        binding,
        classNode: instanceClass,
        classSide: "instance",
        objectNodes,
      };
    }
    return { binding, classNode: null, classSide: "static", objectNodes };
  }
  if (t.isThisExpression(node)) {
    const classNode = enclosingClassOfScope(scope);
    if (!classNode) {
      return null;
    }
    return { binding: null, classNode, classSide: thisClassSide(scope) };
  }
  if (t.isNewExpression(node)) {
    const classNode = resolveClassCallee(node.callee, scope);
    if (classNode) {
      return { binding: null, classNode, classSide: "instance" };
    }
  }
  return null;
};
function resolveCallTargets(
  callee: t.Node | null | undefined,
  scope: Scope,
  classes?: ClassMap
) {
  if (isFunctionValue(callee) || t.isObjectMethod(callee)) {
    return [callee];
  }
  if (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) {
    return resolveMemberTargets(callee, scope, classes);
  }
  if (!t.isIdentifier(callee)) {
    return [];
  }
  return resolveIdentifierTargets(callee, scope, classes);
}
const resolveIdentifierTargets: (
  identifier: t.Identifier,
  scope: Scope,
  classes?: ClassMap,
  seen?: Set<Binding>
) => t.Node[] = (identifier, scope, classes, seen = new Set()) => {
  const binding = scope.getBinding(identifier.name);
  if (!binding || seen.has(binding)) {
    return [];
  }
  seen.add(binding);
  const targets: t.Node[] = [];
  const bindingPath = binding.path;
  if (bindingPath.isFunctionDeclaration()) {
    targets.push(bindingPath.node);
  } else if (
    isFunctionValue(bindingPath.node) ||
    t.isObjectMethod(bindingPath.node)
  ) {
    targets.push(bindingPath.node);
  } else if (bindingPath.isVariableDeclarator()) {
    targets.push(
      ...resolveValueTargets(
        bindingPath.node.init,
        bindingPath.scope,
        classes,
        seen
      )
    );
  }
  for (const violation of binding.constantViolations) {
    if (!violation.isAssignmentExpression()) {
      continue;
    }
    targets.push(
      ...resolveValueTargets(
        violation.node.right,
        violation.scope,
        classes,
        seen
      )
    );
  }
  return targets;
};
const resolveValueTargets: (
  node: t.Node | null | undefined,
  scope: Scope,
  classes?: ClassMap,
  seen?: Set<Binding>
) => t.Node[] = (node, scope, classes, seen = new Set()) => {
  if (!node) {
    return [];
  }
  if (
    isFunctionValue(node) ||
    t.isObjectMethod(node) ||
    t.isClassMethod(node)
  ) {
    return [node];
  }
  if (t.isIdentifier(node)) {
    return resolveIdentifierTargets(node, scope, classes, seen);
  }
  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    return resolveMemberTargets(node, scope, classes, seen);
  }
  return [];
};
function isFunctionValue(node: t.Node | null | undefined) {
  return t.isFunctionExpression(node) || t.isArrowFunctionExpression(node);
}
function isUnresolvedCallee(callee: t.Node, scope: Scope) {
  if (t.isIdentifier(callee)) {
    return Boolean(scope.getBinding(callee.name));
  }
  if (
    (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee)) ||
    !t.isIdentifier(callee.object)
  ) {
    return true;
  }
  return Boolean(scope.getBinding(callee.object.name));
}
function pushClassTargets(
  targets: t.Node[],
  members: t.Node[] | undefined,
  scope: Scope,
  classes: ClassMap | undefined,
  seen: Set<Binding>
) {
  for (const member of members ?? []) {
    targets.push(...resolveValueTargets(member, scope, classes, seen));
  }
}
const resolveMemberTargets: (
  member: t.MemberExpression | t.OptionalMemberExpression,
  scope: Scope,
  classes?: ClassMap,
  seen?: Set<Binding>
) => t.Node[] = (member, scope, classes, seen = new Set()) => {
  const property = staticMemberKey(member);
  if (property == null) {
    return [];
  }
  const targets: t.Node[] = [];
  if (t.isIdentifier(member.object)) {
    const binding = resolveAliasBinding(scope.getBinding(member.object.name));
    if (binding?.path.isVariableDeclarator()) {
      const { init } = binding.path.node;
      if (t.isObjectExpression(init)) {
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
            targets.push(
              ...resolveValueTargets(entry.value, scope, classes, seen)
            );
          }
        }
      }
    }
    if (classes) {
      const staticClass = resolveClassNode(binding);
      if (staticClass) {
        pushClassTargets(
          targets,
          classes.get(staticClass)?.staticMembers.get(property),
          scope,
          classes,
          seen
        );
      }
      const instanceClass = resolveInstanceClass(binding);
      if (instanceClass) {
        pushClassTargets(
          targets,
          classes.get(instanceClass)?.instanceMembers.get(property),
          scope,
          classes,
          seen
        );
      }
    }
  } else if (t.isNewExpression(member.object) && classes) {
    const classNode = resolveClassCallee(member.object.callee, scope);
    if (classNode) {
      pushClassTargets(
        targets,
        classes.get(classNode)?.instanceMembers.get(property),
        scope,
        classes,
        seen
      );
    }
  } else if (t.isThisExpression(member.object) && classes) {
    const classNode = enclosingClassOfScope(scope);
    const members = classNode ? classes.get(classNode) : undefined;
    if (members) {
      const side = thisClassSide(scope);
      if (side !== "instance") {
        pushClassTargets(
          targets,
          members.staticMembers.get(property),
          scope,
          classes,
          seen
        );
      }
      if (side !== "static") {
        pushClassTargets(
          targets,
          members.instanceMembers.get(property),
          scope,
          classes,
          seen
        );
      }
    }
  }
  return targets;
};
function staticMemberKey(
  member: t.MemberExpression | t.OptionalMemberExpression
) {
  if (!member.computed && t.isIdentifier(member.property)) {
    return member.property.name;
  }
  if (member.computed && t.isStringLiteral(member.property)) {
    return member.property.value;
  }
  return null;
}
function staticPropertyKey(property: t.ObjectMethod | t.ObjectProperty) {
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
export function rangeContainsUnobservableWrite(
  unobservableWrites: readonly (number | null | undefined)[],
  candidate: CandidateRange
) {
  if (unobservableWrites.length === 0) {
    return false;
  }
  const { start, end } = candidate;
  // 范围或写入位置未知时不能证明“不相交”，必须按覆盖处理（fail-closed）。
  if (
    typeof start !== "number" ||
    !Number.isInteger(start) ||
    start < 0 ||
    typeof end !== "number" ||
    !Number.isInteger(end) ||
    end < start
  ) {
    return true;
  }
  return unobservableWrites.some((position) => {
    if (
      typeof position !== "number" ||
      !Number.isInteger(position) ||
      position < 0
    ) {
      return true;
    }
    return position >= start && position < end;
  });
}
