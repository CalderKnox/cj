import type { NodePath, Binding, Scope } from "@babel/traverse";
import * as t from "@babel/types";

import {
  collectReflectionAliases,
  reflectionCallTargets,
} from "../class/reflection-aliases.js";
import type { ReflectionAliases } from "../class/reflection-aliases.js";
import { memberName, propertyKeyName, staticKeyName } from "./ast.js";
import type { AsyncFunctionNode } from "./chain.js";
import { ASYNC_AWAIT_CHECKS } from "./constants.js";
import {
  collectGlobalObjectAliases,
  isGlobalObjectExpression,
} from "./global-aliases.js";
import type { AliasSet } from "./global-aliases.js";

const CHECK = ASYNC_AWAIT_CHECKS;

/**
 * 只允许函数值以「直接调用」出现。
 *
 * 这是 async 转换的核心形态守卫：async 函数不可构造、没有 `prototype`，
 * 且 `Function.prototype.toString` 前缀不同。所有可能观察这些差异的引用
 * 都拒绝，而不是依赖运行时兜底。
 *
 */
export function validateUsage(functionPath: NodePath<AsyncFunctionNode>) {
  const hasUnsafeParam = functionPath.node.params.some(
    (param) =>
      !t.isIdentifier(param) &&
      !(t.isRestElement(param) && t.isIdentifier(param.argument))
  );

  if (hasUnsafeParam) {
    return { check: CHECK.supportedBody, code: "unsupported-parameters" };
  }

  const references = collectFunctionReferences(functionPath);

  if (references.error) {
    return references.error;
  }

  if (references.mutable) {
    return { check: CHECK.identityEscape, code: "mutable-binding" };
  }

  for (const reference of references.paths) {
    const error = classifyReference(reference);

    if (error) {
      return error;
    }
  }

  return validateGlobalExposure(functionPath);
}

/** Top-level script declarations also exist as observable global properties. */
function exposedGlobalBinding(functionPath: NodePath<AsyncFunctionNode>) {
  const program = functionPath.findParent((path) => path.isProgram());

  if (!program?.isProgram() || program.node.sourceType !== "script") {
    return null;
  }

  let binding: Binding | null | undefined = null;

  if (functionPath.isFunctionDeclaration()) {
    const id = functionPath.node.id;

    if (id) {
      binding = functionPath.scope.getBinding(id.name);
    }
  } else {
    const parent = functionPath.parentPath;

    if (
      parent?.isVariableDeclarator() &&
      parent.node.init === functionPath.node &&
      t.isIdentifier(parent.node.id)
    ) {
      binding = parent.scope.getBinding(parent.node.id.name);
    }
  }

  if (!binding || !binding.scope?.path?.isProgram?.()) {
    return null;
  }

  if (binding.kind !== "var" && binding.kind !== "hoisted") {
    return null;
  }

  return { name: binding.identifier.name };
}

function memberExposesGlobal(
  node: t.MemberExpression | t.OptionalMemberExpression,
  scope: Scope,
  globals: AliasSet,
  targetName: string,
  path: NodePath
) {
  const globalObject = isGlobalObjectExpression(node.object, scope, globals);
  const topLevelThis = t.isThisExpression(node.object) && isTopLevelThis(path);

  if (!globalObject && !topLevelThis) {
    return false;
  }

  const name = memberName(node);

  if (name === null) {
    return node.computed;
  }

  return name === targetName;
}

function isTopLevelThis(path: NodePath) {
  let current = path.parentPath;

  while (current) {
    if (current.isProgram()) {
      return true;
    }

    if (current.isFunction() && !current.isArrowFunctionExpression()) {
      return false;
    }

    current = current.parentPath;
  }

  return false;
}

function objectPatternExposesGlobal(
  pattern: t.ObjectPattern,
  targetName: string
) {
  for (const property of pattern.properties) {
    if (!t.isObjectProperty(property)) {
      continue;
    }

    const key = propertyKeyName(property);

    if (key === targetName || (key === null && property.computed)) {
      return true;
    }
  }

  return false;
}

function validateGlobalExposure(functionPath: NodePath<AsyncFunctionNode>) {
  const exposure = exposedGlobalBinding(functionPath);

  if (!exposure) {
    return null;
  }

  const program = functionPath.findParent((path) => path.isProgram());

  if (!program?.isProgram()) {
    return null;
  }

  const globals = collectGlobalObjectAliases(program);
  const reflectionAliases = collectReflectionAliases(program);
  let exposed = false;

  program.traverse({
    MemberExpression(path) {
      if (
        !exposed &&
        memberExposesGlobal(path.node, path.scope, globals, exposure.name, path)
      ) {
        exposed = true;
      }
    },
    OptionalMemberExpression(path) {
      if (
        !exposed &&
        memberExposesGlobal(path.node, path.scope, globals, exposure.name, path)
      ) {
        exposed = true;
      }
    },
    ObjectPattern(path) {
      if (exposed) {
        return;
      }

      const source = objectPatternSource(path);

      if (
        source &&
        isGlobalObjectExpression(source, path.scope, globals) &&
        objectPatternExposesGlobal(path.node, exposure.name)
      ) {
        exposed = true;
      }
    },
    CallExpression(path) {
      if (exposed) {
        return;
      }

      const read = classifyGlobalReflectionRead(
        path,
        path.scope,
        globals,
        reflectionAliases
      );

      if (read && (read.key === null || read.key === exposure.name)) {
        exposed = true;
      }
    },
    OptionalCallExpression(path) {
      if (exposed) {
        return;
      }

      const read = classifyGlobalReflectionRead(
        path,
        path.scope,
        globals,
        reflectionAliases
      );

      if (read && (read.key === null || read.key === exposure.name)) {
        exposed = true;
      }
    },
  });

  return exposed
    ? { check: CHECK.identityEscape, code: "identity-escape" }
    : null;
}

/** 仅针对可执行动态代码入口（eval / Function），避免抢占 microtask 拒绝码。 */
export function dynamicCodeReason(
  programPath: NodePath<t.Program>,
  globals: AliasSet
) {
  let found = false;

  programPath.traverse({
    ReferencedIdentifier(path) {
      if (found) {
        return;
      }

      const { name } = path.node;

      if (
        (name === "eval" || name === "Function") &&
        !path.scope.getBinding(name)
      ) {
        found = true;
      }
    },
    "MemberExpression|OptionalMemberExpression"(path) {
      if (found) {
        return;
      }

      const { node } = path;

      if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
        return;
      }

      const name = memberName(node);

      if (
        (name === "eval" || name === "Function") &&
        isGlobalObjectExpression(node.object, path.scope, globals)
      ) {
        found = true;
      }
    },
  });

  return found ? "dynamic-code" : null;
}

const GLOBAL_READ_METHODS = new Set([
  "get",
  "getOwnPropertyDescriptor",
  "getOwnPropertyDescriptors",
]);
const CALL_WRAPPER_NAMES = new Set(["call", "apply", "bind"]);

/** 识别读取全局对象属性 / 描述符的静态反射调用（含别名与 call/apply）。 */
export function classifyGlobalReflectionRead(
  callPath: NodePath<t.CallExpression | t.OptionalCallExpression>,
  scope: Scope,
  globals: AliasSet,
  reflectionAliases: ReflectionAliases
) {
  const calleePath = callPath.get("callee");
  const targets = reflectionCallTargets(calleePath, reflectionAliases);
  const readTargets = targets.filter(
    ({ object, property }) =>
      (object === "Object" || object === "Reflect") &&
      property !== null &&
      GLOBAL_READ_METHODS.has(property)
  );

  if (readTargets.length === 0) {
    return null;
  }

  const calleeNode = calleePath.node;
  const accessor =
    (t.isMemberExpression(calleeNode) ||
      t.isOptionalMemberExpression(calleeNode)) &&
    memberName(calleeNode) !== null &&
    CALL_WRAPPER_NAMES.has(memberName(calleeNode) ?? "")
      ? memberName(calleeNode)
      : null;

  if (accessor === "bind") {
    return { key: null };
  }

  const args = callPath.node.arguments;
  let targetNode: t.Node | null | undefined;
  let keyNode: t.Node | null | undefined;

  if (accessor === "apply") {
    const list = t.isArrayExpression(args[1]) ? args[1].elements : null;

    if (
      !list ||
      list.some((element) => !element || t.isSpreadElement(element))
    ) {
      return { key: null };
    }

    targetNode = list[0];
    keyNode = list[1];
  } else {
    const offset = accessor === "call" ? 1 : 0;

    targetNode = args[offset];
    keyNode = args[offset + 1];

    if (
      (targetNode && t.isSpreadElement(targetNode)) ||
      (keyNode && t.isSpreadElement(keyNode))
    ) {
      return { key: null };
    }
  }

  if (!targetNode) {
    return null;
  }

  if (!isGlobalObjectExpression(targetNode, scope, globals)) {
    return null;
  }

  if (
    readTargets.some(({ property }) => property === "getOwnPropertyDescriptors")
  ) {
    return { key: null };
  }

  if (!keyNode) {
    return { key: null };
  }

  return { key: staticKeyName(keyNode) };
}

/** 取对象模式绑定的源表达式。 */
export function objectPatternSource(path: NodePath<t.ObjectPattern>) {
  let current: NodePath = path;

  while (current.parentPath) {
    const parent: NodePath | null = current.parentPath;

    if (parent.isVariableDeclarator() && parent.node.id === current.node) {
      return parent.node.init;
    }

    if (parent.isAssignmentExpression() && parent.node.left === current.node) {
      return parent.node.right;
    }

    if (
      !parent.isObjectPattern() &&
      !parent.isObjectProperty() &&
      !parent.isArrayPattern() &&
      !parent.isRestElement() &&
      !parent.isAssignmentPattern()
    ) {
      return null;
    }

    current = parent;
  }

  return null;
}

function collectFunctionReferences(functionPath: NodePath<AsyncFunctionNode>) {
  const paths: NodePath[] = [];
  const seen = new Set<t.Node>();
  let mutable = false;

  const addBinding = (binding: Binding | null | undefined) => {
    if (!binding) {
      return;
    }

    if (binding.constantViolations.length > 0) {
      mutable = true;
    }

    for (const reference of binding.referencePaths) {
      if (seen.has(reference.node)) {
        continue;
      }

      seen.add(reference.node);
      paths.push(reference);
    }
  };

  if (functionPath.isFunctionDeclaration()) {
    // Block-level function declarations participate in Annex B hoisting in
    // sloppy code (creating an outer var binding), while async function
    // declarations in blocks do not. Rewriting drops that observable outer
    // binding, so only Program / direct function-body declarations qualify.
    if (!isDirectDeclaration(functionPath)) {
      return {
        error: { check: CHECK.identityEscape, code: "identity-escape" },
      };
    }

    const id = functionPath.node.id;

    if (!id) {
      return {
        error: { check: CHECK.identityEscape, code: "identity-escape" },
      };
    }

    addBinding(functionPath.scope.getBinding(id.name));

    return { paths, mutable };
  }

  const id = functionPath.node.id;

  if (id) {
    addBinding(functionPath.scope.getBinding(id.name));
  }

  const parent = functionPath.parentPath;

  if (
    parent?.isVariableDeclarator() &&
    parent.node.init === functionPath.node &&
    t.isIdentifier(parent.node.id)
  ) {
    addBinding(parent.scope.getBinding(parent.node.id.name));

    return { paths, mutable };
  }

  if (isDirectlyInvoked(functionPath)) {
    return { paths, mutable };
  }

  return { error: { check: CHECK.identityEscape, code: "identity-escape" } };
}

/** Function declarations whose binding/hoisting shape survives `async`. */
function isDirectDeclaration(functionPath: NodePath<AsyncFunctionNode>) {
  const parent = functionPath.parentPath;

  if (!parent) {
    return false;
  }

  if (parent.isProgram()) {
    return true;
  }

  if (!parent.isBlockStatement()) {
    return false;
  }

  const host = parent.parentPath;

  if (!host || !host.isFunction()) {
    return false;
  }

  return host.node.body === parent.node;
}

/** 函数表达式是否是 IIFE（自身直接作为 callee）。 */
function isDirectlyInvoked(functionPath: NodePath): boolean {
  const parent = functionPath.parentPath;

  if (!parent) {
    return false;
  }

  if (
    (parent.isCallExpression() || parent.isOptionalCallExpression()) &&
    parent.node.callee === functionPath.node
  ) {
    return !parent.isOptionalCallExpression();
  }

  if (parent.isParenthesizedExpression()) {
    return isDirectlyInvoked(parent);
  }

  return false;
}

function classifyReference(reference: NodePath) {
  const parent = reference.parentPath;

  if (!parent) {
    return { check: CHECK.identityEscape, code: "identity-escape" };
  }

  if (
    (parent.isCallExpression() || parent.isOptionalCallExpression()) &&
    parent.node.callee === reference.node
  ) {
    return parent.isOptionalCallExpression()
      ? { check: CHECK.exceptionSemantics, code: "optional-chain" }
      : null;
  }

  if (parent.isNewExpression()) {
    return { check: CHECK.functionUsage, code: "constructibility" };
  }

  if (parent.isMemberExpression() && parent.node.object === reference.node) {
    const name = memberName(parent.node);

    if (name === "prototype" || name === "name" || name === "length") {
      return { check: CHECK.functionUsage, code: name };
    }

    if (name === "call" || name === "apply" || name === "bind") {
      return { check: CHECK.identityEscape, code: "call-apply-bind" };
    }

    return { check: CHECK.identityEscape, code: "identity-escape" };
  }

  if (
    parent.isBinaryExpression() &&
    parent.node.operator === "instanceof" &&
    parent.node.right === reference.node
  ) {
    return { check: CHECK.functionUsage, code: "prototype" };
  }

  if (
    parent.isAssignmentExpression() ||
    parent.isUpdateExpression() ||
    (parent.isUnaryExpression() && parent.node.operator === "delete")
  ) {
    return { check: CHECK.identityEscape, code: "identity-escape" };
  }

  return { check: CHECK.identityEscape, code: "identity-escape" };
}
