import traverseModule from "@babel/traverse";
import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

import { collectGlobalObjectAliases } from "../transformer/async/global-aliases.js";
import { classifyGlobalReflectionRead } from "../transformer/async/usage.js";
import {
  collectReflectionAliases,
  reflectionCallTargets,
} from "../transformer/class/reflection-aliases.js";

const traverse = traverseModule;
const GLOBAL_OBJECT_NAMES = new Set(["globalThis", "window", "self", "global"]);

/** Resolve an assignment violation targeting the given binding. */
export const violationAssignmentForBinding: (
  violation: NodePath,
  binding: Binding
) => NodePath<t.AssignmentExpression> | null = (violation, binding) => {
  if (!violation.isAssignmentExpression()) {
    return null;
  }
  const name = binding.identifier?.name;
  if (
    !name ||
    !Object.hasOwn(t.getBindingIdentifiers(violation.node.left), name)
  ) {
    return null;
  }
  return violation;
};

/** Resolve the value expression path introduced by an assignment / loop violation. */
export const violationValuePath: (
  violation: NodePath,
  binding: Binding
) => NodePath | null = (violation, binding) => {
  if (violation.isAssignmentExpression()) {
    const assignment = violationAssignmentForBinding(violation, binding);
    return assignment ? assignment.get("right") : null;
  }
  if (violation.isForOfStatement() || violation.isForInStatement()) {
    return violation.get("right");
  }
  return null;
};

function unwrapExpression(node: t.Node | null | undefined = null) {
  let current = node;
  while (current && t.isParenthesizedExpression(current)) {
    current = current.expression ?? null;
  }
  return current;
}

interface GlobalAliasLookup {
  scope: Scope;
  isTopLevelThis: () => boolean;
}

function isTopLevelThisPath(path: NodePath) {
  let current = path.getFunctionParent();
  while (current && current.isArrowFunctionExpression()) {
    current = current.parentPath?.getFunctionParent() ?? null;
  }
  return current == null;
}

function isTopLevelThisScope(scope: Scope) {
  let current: NodePath | null = scope.path;
  while (current) {
    if (current.isFunction() && !current.isArrowFunctionExpression()) {
      return false;
    }
    current = current.parentPath;
  }
  return true;
}

function lookupForPath(path: NodePath) {
  return { scope: path.scope, isTopLevelThis: () => isTopLevelThisPath(path) };
}

function lookupForScope(scope: Scope) {
  return {
    scope,
    isTopLevelThis: () => isTopLevelThisScope(scope),
  };
}

interface AliasValue {
  node: t.Node | null;
  path: NodePath;
  wildcardRoot?: t.Expression;
}

function staticPatternKey(property: t.ObjectProperty) {
  const { key } = property;
  if (!property.computed && t.isIdentifier(key)) {
    return key.name;
  }
  if (t.isStringLiteral(key)) {
    return key.value;
  }
  if (t.isNumericLiteral(key)) {
    return String(key.value);
  }
  if (t.isTemplateLiteral(key) && key.expressions.length === 0) {
    return key.quasis[0]?.value.cooked ?? key.quasis[0]?.value.raw ?? null;
  }
  return null;
}

function collectPatternAliasValues(
  pattern: t.Node,
  name: string,
  source: t.Expression | null,
  root: t.Expression,
  path: NodePath,
  values: AliasValue[]
) {
  if (t.isIdentifier(pattern)) {
    if (pattern.name === name) {
      values.push(
        source
          ? { node: source, path }
          : { node: null, path, wildcardRoot: root }
      );
    }
    return;
  }
  if (t.isAssignmentPattern(pattern)) {
    collectPatternAliasValues(pattern.left, name, source, root, path, values);
    // A missing destructured property falls back to the default expression.
    collectPatternAliasValues(
      pattern.left,
      name,
      pattern.right,
      pattern.right,
      path,
      values
    );
    return;
  }
  if (t.isRestElement(pattern)) {
    collectPatternAliasValues(pattern.argument, name, null, root, path, values);
    return;
  }
  if (t.isObjectPattern(pattern)) {
    for (const property of pattern.properties) {
      if (t.isRestElement(property)) {
        collectPatternAliasValues(
          property.argument,
          name,
          null,
          root,
          path,
          values
        );
        continue;
      }
      if (!t.isObjectProperty(property)) {
        continue;
      }
      const key = staticPatternKey(property);
      const member =
        source && key !== null
          ? t.memberExpression(source, t.stringLiteral(key), true)
          : null;
      collectPatternAliasValues(
        property.value,
        name,
        member,
        root,
        path,
        values
      );
    }
    return;
  }
  if (t.isArrayPattern(pattern)) {
    pattern.elements.forEach((element, index) => {
      if (!element) {
        return;
      }
      if (t.isRestElement(element)) {
        collectPatternAliasValues(
          element.argument,
          name,
          null,
          root,
          path,
          values
        );
        return;
      }
      const member = source
        ? t.memberExpression(source, t.stringLiteral(String(index)), true)
        : null;
      collectPatternAliasValues(element, name, member, root, path, values);
    });
  }
}

function forOfAliasValues(
  violation: NodePath<t.ForOfStatement>,
  name: string,
  values: AliasValue[]
) {
  const right = unwrapExpression(violation.node.right);
  if (!right) {
    return;
  }
  const elements = t.isArrayExpression(right) ? right.elements : [right];
  const left = violation.node.left;
  for (const element of elements) {
    if (!element || !t.isExpression(element)) {
      continue;
    }
    if (t.isIdentifier(left)) {
      if (left.name === name) {
        values.push({ node: element, path: violation });
      }
    } else if (!t.isVariableDeclaration(left)) {
      collectPatternAliasValues(
        left,
        name,
        element,
        element,
        violation,
        values
      );
    }
  }
}

function violationAliasValues(
  violation: NodePath,
  binding: Binding,
  name: string
) {
  const values: AliasValue[] = [];
  if (violation.isForOfStatement()) {
    forOfAliasValues(violation, name, values);
    return values;
  }
  const assignment = violationAssignmentForBinding(violation, binding);
  if (!assignment?.node.right) {
    return values;
  }
  const { left, right } = assignment.node;
  if (t.isIdentifier(left)) {
    if (left.name === name) {
      values.push({ node: right, path: assignment });
    }
  } else {
    collectPatternAliasValues(left, name, right, right, assignment, values);
  }
  return values;
}

function bindingAliasValues(binding: Binding) {
  const values: AliasValue[] = [];
  const name = binding.identifier?.name;
  const { path } = binding;
  if (!name) {
    return values;
  }
  if (path.isVariableDeclarator() && path.node.init) {
    const { id, init } = path.node;
    if (t.isIdentifier(id)) {
      if (id.name === name) {
        values.push({ node: init, path });
      }
    } else {
      collectPatternAliasValues(id, name, init, init, path, values);
    }
  }
  for (const violation of binding.constantViolations) {
    values.push(...violationAliasValues(violation, binding, name));
  }
  return values;
}

function isGlobalRootedExpression(
  node: t.Node | null | undefined,
  lookup: GlobalAliasLookup,
  seen: Set<Binding>
): boolean {
  const value = unwrapExpression(node);
  if (!value) {
    return false;
  }
  if (t.isIdentifier(value)) {
    if (
      GLOBAL_OBJECT_NAMES.has(value.name) &&
      !lookup.scope.getBinding(value.name)
    ) {
      return true;
    }
    const binding = lookup.scope.getBinding(value.name);
    if (!binding || seen.has(binding)) {
      return false;
    }
    seen.add(binding);
    return bindingRootedInGlobal(binding, seen);
  }
  if (t.isThisExpression(value)) {
    return lookup.isTopLevelThis();
  }
  if (t.isMemberExpression(value) || t.isOptionalMemberExpression(value)) {
    return isGlobalRootedExpression(value.object, lookup, new Set(seen));
  }
  if (t.isLogicalExpression(value)) {
    return (
      isGlobalRootedExpression(value.left, lookup, new Set(seen)) ||
      isGlobalRootedExpression(value.right, lookup, new Set(seen))
    );
  }
  if (t.isConditionalExpression(value)) {
    return (
      isGlobalRootedExpression(value.consequent, lookup, new Set(seen)) ||
      isGlobalRootedExpression(value.alternate, lookup, new Set(seen))
    );
  }
  if (t.isSequenceExpression(value)) {
    return isGlobalRootedExpression(value.expressions.at(-1), lookup, seen);
  }
  if (t.isAssignmentExpression(value)) {
    return isGlobalRootedExpression(value.right, lookup, seen);
  }
  return false;
}

function bindingRootedInGlobal(binding: Binding, seen: Set<Binding>) {
  for (const value of bindingAliasValues(binding)) {
    const root = value.node ?? value.wildcardRoot;
    if (
      root &&
      isGlobalRootedExpression(root, lookupForPath(value.path), new Set(seen))
    ) {
      return true;
    }
  }
  return false;
}

function wildcardIsGlobalReceiver(value: AliasValue, seen: Set<Binding>) {
  return Boolean(
    value.wildcardRoot &&
    isGlobalRootedExpression(
      value.wildcardRoot,
      lookupForPath(value.path),
      new Set(seen)
    )
  );
}

function isGlobalObjectExpression(
  node: t.Node | null | undefined,
  lookup: GlobalAliasLookup,
  seen: Set<Binding>
): boolean {
  const value = unwrapExpression(node);
  if (!value) {
    return false;
  }
  if (t.isIdentifier(value)) {
    if (
      GLOBAL_OBJECT_NAMES.has(value.name) &&
      !lookup.scope.getBinding(value.name)
    ) {
      return true;
    }
    const binding = lookup.scope.getBinding(value.name);
    if (!binding || seen.has(binding)) {
      return false;
    }
    seen.add(binding);
    return bindingAliasesGlobalObject(binding, seen);
  }
  if (t.isThisExpression(value)) {
    return lookup.isTopLevelThis();
  }
  if (t.isLogicalExpression(value)) {
    return (
      isGlobalObjectExpression(value.left, lookup, new Set(seen)) ||
      isGlobalObjectExpression(value.right, lookup, new Set(seen))
    );
  }
  if (t.isConditionalExpression(value)) {
    return (
      isGlobalObjectExpression(value.consequent, lookup, new Set(seen)) ||
      isGlobalObjectExpression(value.alternate, lookup, new Set(seen))
    );
  }
  if (t.isSequenceExpression(value)) {
    return isGlobalObjectExpression(value.expressions.at(-1), lookup, seen);
  }
  if (t.isAssignmentExpression(value)) {
    return isGlobalObjectExpression(value.right, lookup, seen);
  }
  if (t.isMemberExpression(value) || t.isOptionalMemberExpression(value)) {
    const property = staticMemberName(value);
    return (
      property !== null &&
      GLOBAL_OBJECT_NAMES.has(property) &&
      isGlobalObjectExpression(value.object, lookup, new Set(seen))
    );
  }
  return false;
}

function bindingAliasesGlobalObject(binding: Binding, seen: Set<Binding>) {
  for (const value of bindingAliasValues(binding)) {
    const root = value.node ?? value.wildcardRoot;
    if (
      root &&
      isGlobalObjectExpression(root, lookupForPath(value.path), new Set(seen))
    ) {
      return true;
    }
  }
  return false;
}

/** Whether an expression refers to the host global object. */
export function isGlobalObject(node: t.Node, path: NodePath) {
  return isGlobalObjectExpression(node, lookupForPath(path), new Set());
}

/** Whether a call argument is a global-object target or a member of one. */
export function isGlobalTarget(
  node: t.Node | null | undefined,
  path: NodePath
) {
  return Boolean(
    node &&
    !t.isSpreadElement(node) &&
    (isGlobalObject(node, path) || isGlobalMemberTarget(node, path))
  );
}

/** Whether a member expression writes through the global object. */
export function isGlobalMemberTarget(node: t.Node, path: NodePath) {
  if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
    return false;
  }
  let root: t.Node = node.object;
  while (t.isMemberExpression(root) || t.isOptionalMemberExpression(root)) {
    root = root.object;
  }
  return isGlobalObject(root, path);
}

/** Static property name of a member expression, if statically known. */
export function staticMemberName(node: t.Node | null | undefined) {
  if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
    return null;
  }
  if (!node.computed && t.isIdentifier(node.property)) {
    return node.property.name;
  }
  if (node.computed && t.isStringLiteral(node.property)) {
    return node.property.value;
  }
  if (
    node.computed &&
    t.isTemplateLiteral(node.property) &&
    node.property.expressions.length === 0
  ) {
    return node.property.quasis[0]?.value?.cooked ?? null;
  }
  return null;
}

function isModuleReference(
  node: t.Node | null | undefined,
  scope: Scope,
  seen: Set<Binding>
): boolean {
  const value = unwrapExpression(node);
  if (!value) {
    return false;
  }
  if (t.isIdentifier(value)) {
    if (value.name === "module") {
      return true;
    }
    const binding = scope.getBinding(value.name);
    if (!binding || seen.has(binding)) {
      return false;
    }
    seen.add(binding);
    return bindingAliasValues(binding).some((alias) => {
      const target = alias.node ?? alias.wildcardRoot;
      return Boolean(
        target && isModuleReference(target, alias.path.scope, new Set(seen))
      );
    });
  }
  if (t.isLogicalExpression(value)) {
    return (
      isModuleReference(value.left, scope, new Set(seen)) ||
      isModuleReference(value.right, scope, new Set(seen))
    );
  }
  if (t.isConditionalExpression(value)) {
    return (
      isModuleReference(value.consequent, scope, new Set(seen)) ||
      isModuleReference(value.alternate, scope, new Set(seen))
    );
  }
  if (t.isSequenceExpression(value)) {
    return isModuleReference(value.expressions.at(-1), scope, seen);
  }
  if (t.isAssignmentExpression(value)) {
    return isModuleReference(value.right, scope, seen);
  }
  return false;
}

function isModuleExports(
  node: t.Node | null | undefined,
  scope: Scope,
  seen: Set<Binding>
) {
  return (
    (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) &&
    staticMemberName(node) === "exports" &&
    isModuleReference(node.object, scope, new Set(seen))
  );
}

/** Whether an expression refers to the CommonJS exports object. */
export function isCjsExportTarget(
  node: t.Node | null | undefined,
  scope: Scope,
  seen = new Set<Binding>()
) {
  return isCjsExportExpression(node, scope, seen);
}

const isCjsExportExpression: (
  node: t.Node | null | undefined,
  scope: Scope,
  seen?: Set<Binding>
) => boolean = (node, scope, seen = new Set()) => {
  if (!node) {
    return false;
  }
  if (t.isIdentifier(node)) {
    if (node.name === "exports") {
      return true;
    }
    if (node.name === "module") {
      return false;
    }
    const binding = scope.getBinding(node.name);
    if (!binding || seen.has(binding)) {
      return false;
    }
    seen.add(binding);
    for (const value of bindingAliasValues(binding)) {
      if (
        value.node
          ? isCjsExportExpression(value.node, value.path.scope, new Set(seen))
          : value.wildcardRoot &&
            isCjsExportExpression(
              value.wildcardRoot,
              value.path.scope,
              new Set(seen)
            )
      ) {
        return true;
      }
    }
    return false;
  }
  if (isModuleExports(node, scope, seen)) {
    return true;
  }
  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    return isCjsExportExpression(node.object, scope, seen);
  }
  if (t.isConditionalExpression(node)) {
    return (
      isCjsExportExpression(node.consequent, scope, seen) ||
      isCjsExportExpression(node.alternate, scope, seen)
    );
  }
  if (t.isLogicalExpression(node)) {
    return (
      isCjsExportExpression(node.left, scope, seen) ||
      isCjsExportExpression(node.right, scope, seen)
    );
  }
  if (t.isAssignmentExpression(node)) {
    return isCjsExportExpression(node.right, scope, seen);
  }
  if (t.isSequenceExpression(node)) {
    return isCjsExportExpression(node.expressions.at(-1), scope, seen);
  }
  return false;
};

function bindingAliasesReceiver(
  binding: Binding,
  name: string,
  seen: Set<Binding>
) {
  for (const value of bindingAliasValues(binding)) {
    if (
      value.node
        ? isGlobalReceiverExpression(
            value.node,
            lookupForPath(value.path),
            name,
            new Set(seen)
          )
        : wildcardIsGlobalReceiver(value, seen)
    ) {
      return true;
    }
  }
  return false;
}

function isGlobalReceiverExpression(
  node: t.Node | null | undefined,
  lookup: GlobalAliasLookup,
  name: string,
  seen: Set<Binding>
): boolean {
  const value = unwrapExpression(node);
  if (!value) {
    return false;
  }
  if (t.isIdentifier(value)) {
    if (value.name === name && !lookup.scope.getBinding(name)) {
      return true;
    }
    const binding = lookup.scope.getBinding(value.name);
    if (!binding || seen.has(binding)) {
      return false;
    }
    seen.add(binding);
    return bindingAliasesReceiver(binding, name, seen);
  }
  if (t.isMemberExpression(value) || t.isOptionalMemberExpression(value)) {
    return (
      staticMemberName(value) === name &&
      isGlobalObjectExpression(value.object, lookup, new Set())
    );
  }
  if (t.isLogicalExpression(value)) {
    return (
      isGlobalReceiverExpression(value.left, lookup, name, new Set(seen)) ||
      isGlobalReceiverExpression(value.right, lookup, name, new Set(seen))
    );
  }
  if (t.isConditionalExpression(value)) {
    return (
      isGlobalReceiverExpression(
        value.consequent,
        lookup,
        name,
        new Set(seen)
      ) ||
      isGlobalReceiverExpression(value.alternate, lookup, name, new Set(seen))
    );
  }
  if (t.isSequenceExpression(value)) {
    return isGlobalReceiverExpression(
      value.expressions.at(-1),
      lookup,
      name,
      seen
    );
  }
  if (t.isAssignmentExpression(value)) {
    return isGlobalReceiverExpression(value.right, lookup, name, seen);
  }
  return false;
}

/** Whether an expression is an unshadowed or aliased global object receiver. */
export const isGlobalReceiver: (
  node: t.Node | null | undefined,
  scope: Scope,
  name: string,
  seen?: Set<Binding>
) => boolean = (node, scope, name, seen = new Set()) =>
  isGlobalReceiverExpression(node, lookupForScope(scope), name, new Set(seen));

/** 结果形状与 async 反射读取分类保持一致。 */
export interface ContractReflectionRead {
  key: string | null;
}

/** 分类读取全局对象属性的静态 / 动态反射调用。 */
export type ReflectionReadClassifier = (
  path: NodePath<t.CallExpression | t.OptionalCallExpression>
) => ContractReflectionRead | null;

/** 解析调用可能命中的 Object / Reflect 方法（含别名与解构别名）。 */
export interface ContractExportCallTarget {
  readonly object: "Object" | "Reflect";
  readonly property: string | null;
}

/** 为整棵 AST 收集反射方法别名并返回导出调用目标分类器。 */
export function createExportCallClassifier(ast: t.File) {
  let programPath: NodePath<t.Program> | null = null;
  traverse(ast, {
    Program(path) {
      programPath = path;
      path.stop();
    },
  });
  const aliases = collectReflectionAliases(programPath);
  const classify: (
    path: NodePath<t.CallExpression | t.OptionalCallExpression>
  ) => readonly ContractExportCallTarget[] = (path) =>
    reflectionCallTargets(path.get("callee"), aliases);

  return classify;
}

/** 为整棵 AST 收集别名表并返回反射读取分类器。 */
export function createReflectionReadClassifier(ast: t.File) {
  let programPath: NodePath<t.Program> | null = null;
  traverse(ast, {
    Program(path) {
      programPath = path;
      path.stop();
    },
  });
  const globals = collectGlobalObjectAliases(programPath);
  const reflectionAliases = collectReflectionAliases(programPath);
  return (path: NodePath<t.CallExpression | t.OptionalCallExpression>) =>
    classifyGlobalReflectionRead(path, path.scope, globals, reflectionAliases);
}

/** 输出是否仍包含未绑定的目标引用（含赋值 / 循环目标）。 */
export function hasDanglingReference(ast: t.File, name: string) {
  let dangling = false;
  const markIfDangling = (path: NodePath) => {
    if (dangling || path.scope.getBinding(name)) {
      return;
    }
    dangling = true;
    path.stop();
  };
  const checkTarget = (path: NodePath, target: t.Node | null | undefined) => {
    if (!target || t.isVariableDeclaration(target)) {
      return;
    }
    for (const identifier of targetIdentifiers(target)) {
      if (identifier.name === name) {
        markIfDangling(path);
        return;
      }
    }
  };
  traverse(ast, {
    ReferencedIdentifier(path) {
      if (path.node.name === name) {
        markIfDangling(path);
      }
    },
    AssignmentExpression(path) {
      checkTarget(path, path.node.left);
    },
    ForInStatement(path) {
      checkTarget(path, path.node.left);
    },
    ForOfStatement(path) {
      checkTarget(path, path.node.left);
    },
  });
  return dangling;
}

function targetIdentifiers(node: t.Node, out: t.Identifier[] = []) {
  if (t.isIdentifier(node)) {
    out.push(node);
    return out;
  }
  if (t.isAssignmentPattern(node)) {
    return targetIdentifiers(node.left, out);
  }
  if (t.isRestElement(node)) {
    return targetIdentifiers(node.argument, out);
  }
  if (t.isArrayPattern(node)) {
    for (const element of node.elements) {
      if (element) targetIdentifiers(element, out);
    }
    return out;
  }
  if (t.isObjectPattern(node)) {
    for (const property of node.properties) {
      if (t.isRestElement(property)) {
        targetIdentifiers(property.argument, out);
      } else if (t.isObjectProperty(property)) {
        targetIdentifiers(property.value, out);
      }
    }
  }
  return out;
}
