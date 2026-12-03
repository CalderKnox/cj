import * as t from "@babel/types";

import { generate } from "../../../utils/babel.js";
import { isGlobalObjectAliasRisk } from "../../../utils/globals.js";
import {
  isBindingInitializedBeforeUse,
  statementParentOf,
} from "../inline/binding-initialization.js";
import { getConstantArgumentNodes } from "../inline/constant-arguments.js";
import { safeLiteralTableForBinding } from "../reference/table-analysis.js";
import { findReplayAnchor } from "./decoder-anchor.js";
import { isAtMostOnceWithin } from "./decoder-dependencies.js";
import { MAX_REPLAY_NODES } from "./decoder-safety-constants.js";
import { isSandboxSafeFunction } from "./decoder-safety.js";
import { resolveDecoderFunction } from "./resolve-decoder.js";

/**
 * 确定性前导重放规划（仅供 `--sandbox`）。
 *
 * 目标：字符串表先被自保护前导旋转 / 改写，随后解码调用才读取它。静态打包
 * 表格会得到错误结果，因此在沙箱中按源码顺序重放：“声明 → 前导语句 → 调用”。
 *
 * 选择规则（v1，fail-closed）：
 * - 调用必须位于 Program 顶层，或位于一个可证明只被顶层无条件调用一次的
 *   函数里；
 * - 前导只接受：IIFE 表达式语句、简单赋值、`if (<identifier>) <simple assign>`；
 * - 依赖只接受 Program 顶层的函数声明 / 函数表达式 / 标识符别名 / 字面量数据
 *   （数组 / 对象必须通过只读常量表契约；原始值可以只在前导里被改写）；
 * - 所有被包含函数都通过沙箱安全门禁（允许 `arguments`、允许写自身绑定；
 *   数据表的写入只允许发生在前导语句里）；
 * - 任一不满足即返回 null，AST 不变。
 */

const SKIP = Symbol("skip");

/**
 * @param {import("@babel/traverse").NodePath} callPath
 * @param {{ tainted: Set<string>, prototypeTainted: Set<string>, hasDirectEval: boolean, hasWith?: boolean }} taint
 * @param {Set<string> | undefined} memberWrites
 * @param {(() => object | null) | undefined} getAnalysis
 * @param {number} maxSourceLength
 * @returns {{ callPath: object, source: string } | null}
 */
export function analyzeReplayCall(
  callPath,
  taint,
  memberWrites,
  getAnalysis,
  maxSourceLength
) {
  if (!callPath?.node || taint.hasDirectEval || taint.hasWith) {
    return null;
  }

  // 重放只执行一次调用；调用点必须至多执行一次（不在循环 / 条件 / try 内）。
  if (!isAtMostOnceWithin(callPath)) {
    return null;
  }

  const programPath = callPath.scope.getProgramParent().path;

  if (programPath.node.sourceType === "module") {
    return null;
  }

  const anchor = anchorStatement(callPath, { memberWrites });

  if (!anchor || anchor.statement.parentPath !== programPath) {
    return null;
  }

  if (hasAbruptBefore(programPath, anchor.statement.node)) {
    return null;
  }

  const resolved = resolveDecoderFunction(
    callPath.get("callee"),
    getAnalysis,
    0,
    {
      allowSelfMutation: true,
    }
  );

  if (
    !resolved?.binding?.path?.isFunctionDeclaration() ||
    !resolved.binding.identifier?.name
  ) {
    return null;
  }

  const argumentNodes = getConstantArgumentNodes(
    callPath,
    resolved.params,
    getAnalysis,
    (argumentPath) => isGlobalObjectAliasRisk(argumentPath, memberWrites)
  );

  if (!argumentNodes) {
    return null;
  }

  const prelude = selectPrelude(programPath, anchor.statement);

  if (!prelude) {
    return null;
  }

  const deadline =
    prelude.entries.length > 0
      ? prelude.entries[0].statementPath
      : anchor.statement;
  const deadlineIndex = programPath.node.body.indexOf(deadline.node);

  if (deadlineIndex < 0) {
    return null;
  }

  const dependencies = collectDependencies(
    resolved.functionPath,
    prelude,
    programPath,
    memberWrites,
    deadlineIndex,
    callPath
  );

  if (!dependencies) {
    return null;
  }

  const allowed = dependencies.bindings;
  const writable = dependencies.writable;
  const readOnly = dependencies.readOnly;

  for (const functionPath of dependencies.functions) {
    if (
      !isSandboxSafeFunction(functionPath, taint, allowed, {
        writableBindings: writable,
        readOnlyBindings: readOnly,
        allowArguments: true,
        maxNodes: MAX_REPLAY_NODES,
      })
    ) {
      return null;
    }
  }

  if (!gatePrelude(prelude, dependencies)) {
    return null;
  }

  const source = buildReplaySource(
    resolved,
    argumentNodes,
    dependencies,
    prelude
  );

  if (!source || source.length > maxSourceLength) {
    return null;
  }

  return { callPath, source };
}

/** 调用所在的顶层语句；嵌套调用要求唯一顶层调用链。 */
function anchorStatement(callPath, context) {
  return findReplayAnchor(callPath, context);
}

function hasAbruptBefore(programPath, anchor) {
  for (const statement of programPath.node.body) {
    if (statement === anchor) {
      return false;
    }

    if (
      t.isReturnStatement(statement) ||
      t.isThrowStatement(statement) ||
      t.isBreakStatement(statement) ||
      t.isContinueStatement(statement)
    ) {
      return true;
    }
  }

  return false;
}

function selectPrelude(programPath, anchor) {
  const anchorNode = anchor?.node ?? anchor;
  const entries = [];

  for (const statementPath of programPath.get("body")) {
    if (statementPath.node === anchorNode) {
      break;
    }

    const classified = classifyStatement(statementPath);

    if (classified === SKIP) {
      continue;
    }

    if (!classified) {
      return null;
    }

    entries.push(...(Array.isArray(classified) ? classified : [classified]));
  }

  return { entries };
}

function classifyStatement(statementPath) {
  const { node } = statementPath;

  if (t.isEmptyStatement(node)) {
    return SKIP;
  }

  if (t.isFunctionDeclaration(node)) {
    return SKIP;
  }

  if (t.isVariableDeclaration(node)) {
    return isInertDeclaration(node) ? SKIP : null;
  }

  if (t.isExpressionStatement(node)) {
    return classifyExpressionStatement(statementPath);
  }

  if (t.isIfStatement(node)) {
    return classifyIf(statementPath);
  }

  return null;
}

function isInertDeclaration(node) {
  return node.declarations.every(
    (declarator) => !declarator.init || isInertInitializer(declarator.init)
  );
}

/** 无副作用、无调用的初始化器：跳过顶层声明时不会丢失可观察行为。 */
function isInertInitializer(node) {
  if (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node) ||
    t.isBigIntLiteral(node) ||
    t.isFunctionExpression(node) ||
    t.isArrowFunctionExpression(node) ||
    t.isIdentifier(node)
  ) {
    return true;
  }

  if (t.isArrayExpression(node)) {
    return node.elements.every(
      (element) =>
        !element || (!t.isSpreadElement(element) && isInertInitializer(element))
    );
  }

  if (t.isObjectExpression(node)) {
    return node.properties.every((property) => {
      if (
        !t.isObjectProperty(property) ||
        property.computed ||
        property.method ||
        property.shorthand
      ) {
        return false;
      }

      const key = t.isIdentifier(property.key)
        ? property.key.name
        : t.isStringLiteral(property.key)
          ? property.key.value
          : t.isNumericLiteral(property.key)
            ? String(property.key.value)
            : null;

      return (
        key !== null &&
        key !== "__proto__" &&
        isInertInitializer(property.value)
      );
    });
  }

  return false;
}

function classifyExpressionStatement(statementPath) {
  const expressionPath = statementPath.get("expression");

  if (expressionPath.isSequenceExpression()) {
    const entries = [];

    for (const elementPath of expressionPath.get("expressions")) {
      const entry = classifyExpression(elementPath, statementPath);

      if (!entry) {
        return null;
      }

      entries.push(...(Array.isArray(entry) ? entry : [entry]));
    }

    return entries;
  }

  return classifyExpression(expressionPath, statementPath);
}

function classifyExpression(expressionPath, statementPath) {
  const { node } = expressionPath;

  if (t.isCallExpression(node) && !node.optional) {
    const calleePath = expressionPath.get("callee");

    if (
      calleePath.isFunctionExpression() ||
      calleePath.isArrowFunctionExpression()
    ) {
      return {
        kind: "function",
        functionPath: calleePath,
        callPath: expressionPath,
        statementPath,
      };
    }

    return null;
  }

  if (t.isAssignmentExpression(node, { operator: "=" })) {
    const assignment = simpleAssignmentPath(expressionPath);

    return assignment
      ? { kind: "assignment", ...assignment, statementPath }
      : null;
  }

  if (t.isLogicalExpression(node, { operator: "&&" })) {
    const leftPath = expressionPath.get("left");
    const rightPath = expressionPath.get("right");

    if (!leftPath.isIdentifier() || !rightPath.isAssignmentExpression()) {
      return null;
    }

    const assignment = simpleAssignmentPath(rightPath);

    return assignment
      ? { kind: "if", testPath: leftPath, ...assignment, statementPath }
      : null;
  }

  return null;
}

/** `target = value` 且两者都是简单标识符。 */
function simpleAssignmentPath(expressionPath) {
  const { node } = expressionPath;

  if (
    !t.isAssignmentExpression(node, { operator: "=" }) ||
    !t.isIdentifier(node.left) ||
    !t.isIdentifier(node.right)
  ) {
    return null;
  }

  return {
    targetPath: expressionPath.get("left"),
    valuePath: expressionPath.get("right"),
  };
}

function classifyIf(statementPath) {
  const testPath = statementPath.get("test");

  if (!testPath.isIdentifier()) {
    return null;
  }

  const consequent = statementPath.get("consequent");

  if (statementPath.node.alternate) {
    return null;
  }

  if (consequent.isBlockStatement()) {
    const body = consequent.get("body");

    if (body.length !== 1) {
      return null;
    }

    const assignment = simpleAssignment(body[0]);

    return assignment
      ? { kind: "if", testPath, ...assignment, statementPath }
      : null;
  }

  if (!consequent.isExpressionStatement()) {
    return null;
  }

  const assignment = simpleAssignment(consequent);

  return assignment
    ? { kind: "if", testPath, ...assignment, statementPath }
    : null;
}

/** `target = value` 且两者都是简单标识符。 */
function simpleAssignment(statementPath) {
  if (!statementPath.isExpressionStatement()) {
    return null;
  }

  const { expression } = statementPath.node;

  if (
    !t.isAssignmentExpression(expression, { operator: "=" }) ||
    !t.isIdentifier(expression.left) ||
    !t.isIdentifier(expression.right)
  ) {
    return null;
  }

  return {
    targetPath: statementPath.get("expression.left"),
    valuePath: statementPath.get("expression.right"),
  };
}

function collectDependencies(
  candidatePath,
  prelude,
  programPath,
  memberWrites,
  deadlineIndex,
  callPath
) {
  const bindings = new Set();
  const writable = new Set();
  const readOnly = new Set();
  const functions = [];
  const declarations = [];
  const functionPaths = [];
  const seen = new Set();
  const rootScopes = new Set([programPath.scope]);
  const nameOwners = new Map();
  let failed = false;

  const fail = () => {
    failed = true;
  };

  const addFunction = (path) => {
    if (failed || seen.has(path.node)) {
      return;
    }

    seen.add(path.node);
    functions.push(path);
    functionPaths.push(path);

    for (let scope = path.scope; scope; scope = scope.parent) {
      rootScopes.add(scope);
    }

    path.traverse({
      ReferencedIdentifier(referencePath) {
        if (failed) {
          return;
        }

        const binding = referencePath.scope.getBinding(referencePath.node.name);

        if (!binding || isInsideScope(binding.scope, path.scope)) {
          return;
        }

        addBinding(binding);
      },
    });
  };

  const addBinding = (binding) => {
    if (failed || !binding) {
      return;
    }

    if (bindings.has(binding)) {
      return;
    }

    if (!rootScopes.has(binding.scope)) {
      fail();
      return;
    }

    const name = binding.identifier?.name;

    if (!name) {
      fail();
      return;
    }

    const owner = nameOwners.get(name);

    if (owner && owner !== binding) {
      fail();
      return;
    }

    nameOwners.set(name, binding);

    if (isExternalMemberWritten(name, memberWrites)) {
      fail();
      return;
    }

    if (binding.path.isFunctionDeclaration()) {
      bindings.add(binding);
      writable.add(binding);
      declarations.push({ kind: "function", name, path: binding.path });
      addFunction(binding.path);

      return;
    }

    // 非函数依赖必须在调用点（同一函数）或最早前导使用点之前初始化。
    const sameFunction = isBindingInitializedBeforeUse(binding, callPath);
    const programDeadline =
      binding.scope === programPath.scope &&
      isInitializedBeforeDeadline(binding, programPath, deadlineIndex);

    if (!sameFunction && !programDeadline) {
      fail();
      return;
    }

    if (
      !binding.path.isVariableDeclarator() ||
      !t.isIdentifier(binding.path.node.id)
    ) {
      fail();
      return;
    }

    const initPath = binding.path.get("init");

    if (!initPath?.node) {
      fail();
      return;
    }

    if (
      initPath.isFunctionExpression() ||
      initPath.isArrowFunctionExpression()
    ) {
      bindings.add(binding);
      writable.add(binding);
      declarations.push({
        kind: "data",
        name,
        declarationKind: binding.path.node.kind ?? "var",
        initPath,
      });
      addFunction(initPath);

      return;
    }

    if (initPath.isIdentifier()) {
      const target = initPath.scope.getBinding(initPath.node.name);

      if (!target) {
        fail();
        return;
      }

      bindings.add(binding);
      declarations.push({
        kind: "alias",
        name,
        declarationKind: binding.path.node.kind ?? "const",
        initPath,
      });
      addBinding(target);

      return;
    }

    if (!isLiteralData(initPath.node)) {
      fail();
      return;
    }

    if (initPath.isArrayExpression() || initPath.isObjectExpression()) {
      if (!safeLiteralTableForBinding(binding)) {
        fail();
        return;
      }

      bindings.add(binding);
      readOnly.add(binding);
      declarations.push({
        kind: "data",
        name,
        declarationKind: binding.path.node.kind ?? "var",
        initPath,
      });

      return;
    }

    const violations = binding.constantViolations ?? [];

    if (
      !violations.every((violation) => preludeContains(prelude, violation.node))
    ) {
      fail();
      return;
    }

    bindings.add(binding);

    if (violations.length > 0) {
      writable.add(binding);
    } else {
      readOnly.add(binding);
    }

    declarations.push({
      kind: "data",
      name,
      declarationKind: binding.path.node.kind ?? "var",
      initPath,
    });
  };

  addFunction(candidatePath);
  addBinding(candidatePath.scope.getBinding(candidateName(candidatePath)));

  for (const entry of prelude.entries) {
    if (entry.kind === "function") {
      addFunction(entry.functionPath);

      // IIFE 的实参若引用包外绑定，也必须进入依赖闭包（例如表 provider）。
      for (const argumentPath of entry.callPath.get("arguments")) {
        if (argumentPath.isIdentifier()) {
          addBinding(argumentPath.scope.getBinding(argumentPath.node.name));
        } else if (!isLiteralData(argumentPath.node)) {
          fail();
          break;
        }
      }
    }

    if (entry.kind === "assignment" || entry.kind === "if") {
      addBinding(entry.targetPath.scope.getBinding(entry.targetPath.node.name));
      addBinding(entry.valuePath.scope.getBinding(entry.valuePath.node.name));
    }

    if (entry.kind === "if") {
      addBinding(entry.testPath.scope.getBinding(entry.testPath.node.name));
    }
  }

  if (failed) {
    return null;
  }

  return {
    bindings,
    writable,
    readOnly,
    functions,
    functionPaths,
    declarations,
  };
}

function candidateName(functionPath) {
  return functionPath.node.id?.name ?? null;
}

function isInsideScope(scope, ancestor) {
  for (let current = scope; current; current = current.parent) {
    if (current === ancestor) {
      return true;
    }
  }

  return false;
}

/**
 * 非函数依赖必须在最早使用点（第一条前导语句或锚点）之前初始化。
 * 否则原程序会读到 undefined / 抛 TDZ，而重放源码会提前初始化。
 */
function isInitializedBeforeDeadline(binding, programPath, deadlineIndex) {
  const declaration = statementParentOf(binding.path);

  if (!declaration || declaration.parentPath !== programPath) {
    return false;
  }

  const index = programPath.node.body.indexOf(declaration.node);

  return index >= 0 && index < deadlineIndex;
}

function isExternalMemberWritten(name, memberWrites) {
  return (
    (memberWrites?.has(name) ?? false) || (memberWrites?.has("*") ?? false)
  );
}

function preludeContains(prelude, node) {
  return prelude.entries.some(
    (entry) =>
      typeof entry.statementPath.node.start === "number" &&
      node.start >= entry.statementPath.node.start &&
      node.end <= entry.statementPath.node.end
  );
}

function isLiteralData(node) {
  if (!node) {
    return false;
  }

  if (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node) ||
    t.isBigIntLiteral(node)
  ) {
    return true;
  }

  if (t.isTemplateLiteral(node)) {
    return node.expressions.every(isLiteralData);
  }

  if (t.isUnaryExpression(node)) {
    return isLiteralData(node.argument);
  }

  if (t.isArrayExpression(node)) {
    return node.elements.every(
      (element) =>
        element && !t.isSpreadElement(element) && isLiteralData(element)
    );
  }

  if (t.isObjectExpression(node)) {
    return node.properties.every((property) => {
      if (
        !t.isObjectProperty(property) ||
        property.computed ||
        property.method
      ) {
        return false;
      }

      const key = t.isIdentifier(property.key)
        ? property.key.name
        : t.isStringLiteral(property.key)
          ? property.key.value
          : t.isNumericLiteral(property.key)
            ? String(property.key.value)
            : null;

      return (
        key !== null && key !== "__proto__" && isLiteralData(property.value)
      );
    });
  }

  return false;
}

function gatePrelude(prelude, dependencies) {
  for (const entry of prelude.entries) {
    if (entry.kind === "assignment" || entry.kind === "if") {
      const target = entry.targetPath.scope.getBinding(
        entry.targetPath.node.name
      );
      const value = entry.valuePath.scope.getBinding(entry.valuePath.node.name);

      if (
        !target ||
        !value ||
        !dependencies.bindings.has(target) ||
        !dependencies.bindings.has(value) ||
        !dependencies.writable.has(target)
      ) {
        return false;
      }

      if (
        entry.kind === "if" &&
        !dependencies.bindings.has(
          entry.testPath.scope.getBinding(entry.testPath.node.name)
        )
      ) {
        return false;
      }
    }
  }

  return true;
}

function buildReplaySource(resolved, argumentNodes, dependencies, prelude) {
  const parts = ['"use strict";'];
  const seen = new Set();

  for (const declaration of dependencies.declarations) {
    if (seen.has(declaration.name)) {
      continue;
    }

    seen.add(declaration.name);

    if (declaration.kind === "function") {
      parts.push(generate(declaration.path.node));
    } else if (declaration.kind === "alias") {
      parts.push(
        `${declaration.declarationKind} ${declaration.name} = ${generate(declaration.initPath.node)};`
      );
    } else {
      parts.push(
        `${declaration.declarationKind} ${declaration.name} = ${generate(declaration.initPath.node)};`
      );
    }
  }

  for (const entry of prelude.entries) {
    if (entry.kind === "function") {
      const callee = generate(entry.functionPath.node);
      const args = entry.callPath.node.arguments
        .map((argument) => generate(argument))
        .join(", ");

      parts.push(`(${callee})(${args});`);
      continue;
    }

    if (entry.kind === "assignment") {
      parts.push(
        `${generate(entry.targetPath.node)} = ${generate(entry.valuePath.node)};`
      );
      continue;
    }

    if (entry.kind === "if") {
      parts.push(
        `if (${generate(entry.testPath.node)}) ${generate(entry.targetPath.node)} = ${generate(entry.valuePath.node)};`
      );
    }
  }

  const args = argumentNodes.map((node) => generate(node)).join(", ");
  const name = resolved.binding.identifier.name;

  parts.push(`${name}(${args});`);

  return parts.join("\n");
}
