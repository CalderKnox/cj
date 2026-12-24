import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";
import { isGlobalObjectAliasRisk } from "@cj/core/utils/globals.js";
import { isNonWritableGlobalBinding } from "@cj/core/utils/scope.js";

import {
  isBindingInitializedBeforeUse,
  statementParentOf,
} from "../inline/binding-initialization.js";
import { getConstantArgumentNodes } from "../inline/constant-arguments.js";
import { safeLiteralTableForBinding } from "../reference/table-analysis.js";
import { hasUnsafeGlobalComputedWrite } from "./closed-expression-safety.js";
import { findReplayAnchor } from "./decoder-anchor.js";
import {
  buildReplaySource,
  containerBindingOf,
  expandProtectedBindings,
  hasMethodFlag,
  hasObservableMemberReference,
  hasPersistentBindingState,
  isInsidePath,
  isOptionalCallNode,
  isProtectedMemberTarget,
} from "./decoder-prelude-helpers.js";
import type {
  IfEntry,
  PreludeEntry,
  ReplayAnalysisGetter,
  ReplayAnchor,
  ReplayDeclaration,
  ReplayDependencies,
  ReplayPrelude,
} from "./decoder-prelude-types.js";
import { MAX_REPLAY_NODES } from "./decoder-safety-constants.js";
import type { DecoderTaint } from "./decoder-safety-constants.js";
import { isSandboxSafeFunction } from "./decoder-safety.js";
import type { ResolvedSandboxFunction } from "./decoder-source.js";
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
 * - 循环内调用额外要求：参数恒定，且循环区域（调用自身除外）不写任何依赖
 *   或全局；重放源连续调用多次并要求 `Object.is` 全部一致；
 * - 任一不满足即返回 null，AST 不变。
 */

/** 可重放候选：锚定的解码调用与确定性重放源码。 */
export interface ReplayCandidate {
  callPath: NodePath<t.CallExpression>;
  source: string;
}

/**
 * @param callPath - 候选解码调用路径
 * @param taint - 全局污染证据
 * @param memberWrites - 全局成员写集合
 * @param getAnalysis - 惰性混合分析获取器
 * @param maxSourceLength - 重放源长度上限
 */
export function analyzeReplayCall(
  callPath: NodePath<t.CallExpression>,
  taint: DecoderTaint,
  memberWrites: Set<string> | undefined,
  getAnalysis: ReplayAnalysisGetter,
  maxSourceLength: number
) {
  if (
    !callPath?.node ||
    taint.hasDirectEval ||
    taint.hasDynamicCode ||
    taint.hasWith
  ) {
    return null;
  }

  // 重放默认只执行一次调用，因此要求调用点至多执行一次；唯一例外是
  // 循环内调用：参数恒定且循环区域内不写任何依赖时，每次迭代返回同值，
  // 重放源会连续调用多次并要求 Object.is 一致。
  const repeat = analyzeRepeatContext(callPath);

  if (repeat.kind === "reject") {
    return null;
  }

  const programScopePath = callPath.scope.getProgramParent().path;

  if (!programScopePath.isProgram()) {
    return null;
  }

  const programPath = programScopePath;

  if (programPath.node.sourceType === "module") {
    return null;
  }

  if (hasUnsafeGlobalComputedWrite(programPath)) {
    return null;
  }

  const anchor = anchorStatement(callPath, {
    memberWrites,
    allowInitialLoop: repeat.kind === "loop",
  });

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

  if (!resolved) {
    return null;
  }

  const decoderBinding = resolved.binding;
  const decoderName = decoderBinding?.identifier?.name;

  if (
    !decoderBinding ||
    !decoderBinding.path?.isFunctionDeclaration() ||
    !decoderName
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

  const firstEntry = prelude.entries[0];
  const deadline = firstEntry ? firstEntry.statementPath : anchor.statement;
  const deadlineNode = deadline.node;

  if (!deadlineNode || !t.isStatement(deadlineNode)) {
    return null;
  }

  const deadlineIndex = programPath.node.body.indexOf(deadlineNode);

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

  if (
    repeat.kind === "loop" &&
    rejectsLoopInvariance(repeat.paths, callPath, dependencies, resolved)
  ) {
    return null;
  }

  // 成员写（如 `dec.n = ...`）不仅让重复调用随次数漂移，也会在单次
  // 折叠后丢失对函数 / 依赖对象的可观察状态；REPEAT_CHECKS 只是采样，
  // 无法证明稳定，因此单次与循环重放都整体拒绝。
  const persistentMember = hasPersistentMemberState(resolved, dependencies);

  if (
    hasPersistentBindingState(resolved, dependencies, prelude) ||
    (persistentMember &&
      (repeat.kind === "loop" ||
        hasObservableMemberReference(resolved, programPath)))
  ) {
    return null;
  }

  const source = buildReplaySource(
    decoderName,
    argumentNodes,
    dependencies,
    prelude,
    repeat.kind === "loop"
  );

  if (!source || source.length > maxSourceLength) {
    return null;
  }

  const candidate: ReplayCandidate = { callPath, source };

  return candidate;
}

/** 调用所在的顶层语句；嵌套调用要求唯一顶层调用链。 */
const anchorStatement: (
  callPath: NodePath,
  context: { memberWrites?: Set<string>; allowInitialLoop: boolean }
) => ReplayAnchor | null = (callPath, context) =>
  findReplayAnchor(callPath, context);

function hasAbruptBefore(programPath: NodePath<t.Program>, anchor: t.Node) {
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

function selectPrelude(programPath: NodePath<t.Program>, anchor: NodePath) {
  const anchorNode = anchor?.node ?? anchor;
  const entries: PreludeEntry[] = [];

  for (const statementPath of programPath.get("body")) {
    if (statementPath.node === anchorNode) {
      break;
    }

    const classified = classifyStatement(statementPath);

    if (!classified) {
      return null;
    }

    entries.push(...classified);
  }

  return { entries };
}

const classifyStatement: (
  statementPath: NodePath<t.Statement>
) => PreludeEntry[] | null = (statementPath) => {
  // 空白语句 / 函数声明 / 惰性声明不贡献前导项。
  if (statementPath.isEmptyStatement()) {
    return [];
  }

  if (statementPath.isFunctionDeclaration()) {
    return [];
  }

  if (statementPath.isVariableDeclaration()) {
    return isInertDeclaration(statementPath.node) ? [] : null;
  }

  if (statementPath.isExpressionStatement()) {
    return classifyExpressionStatement(statementPath);
  }

  if (statementPath.isIfStatement()) {
    const entry = classifyIf(statementPath);

    return entry ? [entry] : null;
  }

  return null;
};

function isInertDeclaration(node: t.VariableDeclaration) {
  return node.declarations.every(
    (declarator) => !declarator.init || isInertInitializer(declarator.init)
  );
}

/** 无副作用、无调用的初始化器：跳过顶层声明时不会丢失可观察行为。 */
const isInertInitializer: (node: t.Node) => boolean = (node) => {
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
        hasMethodFlag(property) ||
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
};

const classifyExpressionStatement: (
  statementPath: NodePath<t.ExpressionStatement>
) => PreludeEntry[] | null = (statementPath) => {
  const expressionPath = statementPath.get("expression");

  if (expressionPath.isSequenceExpression()) {
    const entries: PreludeEntry[] = [];

    for (const elementPath of expressionPath.get("expressions")) {
      const entry = classifyExpression(elementPath, statementPath);

      if (!entry) {
        return null;
      }

      entries.push(entry);
    }

    return entries;
  }

  const entry = classifyExpression(expressionPath, statementPath);

  return entry ? [entry] : null;
};

const classifyExpression: (
  expressionPath: NodePath<t.Expression>,
  statementPath: NodePath
) => PreludeEntry | null = (expressionPath, statementPath) => {
  const { node } = expressionPath;

  if (expressionPath.isCallExpression() && !isOptionalCallNode(node)) {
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

  if (expressionPath.isAssignmentExpression({ operator: "=" })) {
    const assignment = simpleAssignmentPath(expressionPath);

    return assignment
      ? { kind: "assignment", ...assignment, statementPath }
      : null;
  }

  if (expressionPath.isLogicalExpression({ operator: "&&" })) {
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
};

/** `target = value` 且两者都是简单标识符。 */
function simpleAssignmentPath(
  expressionPath: NodePath<t.AssignmentExpression>
) {
  if (!expressionPath.isAssignmentExpression({ operator: "=" })) {
    return null;
  }

  const targetPath = expressionPath.get("left");
  const valuePath = expressionPath.get("right");

  if (!targetPath.isIdentifier() || !valuePath.isIdentifier()) {
    return null;
  }

  return { targetPath, valuePath };
}

const classifyIf: (statementPath: NodePath<t.IfStatement>) => IfEntry | null = (
  statementPath
) => {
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

    const [first] = body;

    if (!first) {
      return null;
    }

    const assignment = simpleAssignment(first);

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
};

/** `target = value` 且两者都是简单标识符。 */
function simpleAssignment(statementPath: NodePath) {
  if (!statementPath.isExpressionStatement()) {
    return null;
  }

  const expressionPath = statementPath.get("expression");

  if (!expressionPath.isAssignmentExpression({ operator: "=" })) {
    return null;
  }

  const targetPath = expressionPath.get("left");
  const valuePath = expressionPath.get("right");

  if (!targetPath.isIdentifier() || !valuePath.isIdentifier()) {
    return null;
  }

  return { targetPath, valuePath };
}

const MAX_REPLAY_DEPENDENCIES = 64;
const MAX_REPLAY_FUNCTIONS = 64;

function collectDependencies(
  candidatePath: NodePath<t.Function>,
  prelude: ReplayPrelude,
  programPath: NodePath<t.Program>,
  memberWrites: Set<string> | undefined,
  deadlineIndex: number,
  callPath: NodePath<t.CallExpression>
) {
  const bindings = new Set<Binding>();
  const writable = new Set<Binding>();
  const readOnly = new Set<Binding>();
  const functions: NodePath<t.Function>[] = [];
  const declarations: ReplayDeclaration[] = [];
  const functionPaths: NodePath<t.Function>[] = [];
  const seen = new Set<t.Node>();
  const rootScopes = new Set<Scope>([programPath.scope]);
  const nameOwners = new Map<string, Binding>();
  let failed = false;

  const fail = () => {
    failed = true;
  };

  const addFunction = (path: NodePath<t.Function>) => {
    if (failed || seen.has(path.node)) {
      return;
    }

    if (functions.length >= MAX_REPLAY_FUNCTIONS) {
      fail();
      return;
    }

    seen.add(path.node);
    functions.push(path);
    functionPaths.push(path);

    for (
      let scope: Scope | null | undefined = path.scope;
      scope;
      scope = scope.parent
    ) {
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

  const addBinding = (binding: Binding | null | undefined) => {
    if (failed || !binding) {
      return;
    }

    if (bindings.has(binding)) {
      return;
    }

    if (bindings.size >= MAX_REPLAY_DEPENDENCIES) {
      fail();
      return;
    }

    if (!rootScopes.has(binding.scope)) {
      fail();
      return;
    }

    const name = binding.identifier?.name;

    if (!name || isNonWritableGlobalBinding(binding)) {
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

    const bindingPath = binding.path;

    if (bindingPath.isFunctionDeclaration()) {
      bindings.add(binding);
      writable.add(binding);
      declarations.push({ kind: "function", name, path: bindingPath });
      addFunction(bindingPath);

      return;
    }

    // 非函数依赖必须在调用点（同一函数）或最早前导使用点之前初始化。
    // 程序作用域依赖只要存在前导语句，就必须声明在首条前导之前：重放源码
    // 会把所有依赖声明提到前导之前，若原程序在前导之后才初始化，前导中的
    // 赋值会在重放里覆盖初始化值（或反过来）。同一声明内的前置 declarator
    // （前导为空）仍由 isBindingInitializedBeforeUse 允许。
    const programScoped = binding.scope === programPath.scope;
    const programDeadline =
      programScoped &&
      isInitializedBeforeDeadline(binding, programPath, deadlineIndex);
    const sameFunction =
      isBindingInitializedBeforeUse(binding, callPath) &&
      (!programScoped || prelude.entries.length === 0 || programDeadline);

    if (!sameFunction && !programDeadline) {
      fail();
      return;
    }

    if (
      !bindingPath.isVariableDeclarator() ||
      !t.isIdentifier(bindingPath.node.id)
    ) {
      fail();
      return;
    }

    const initPath = bindingPath.get("init");

    if (!initPath.node) {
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
        declarationKind: declaredKind(bindingPath),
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
      addBinding(target);
      declarations.push({
        kind: "alias",
        name,
        declarationKind: declaredKind(bindingPath),
        initPath,
      });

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
        declarationKind: declaredKind(bindingPath),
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
      declarationKind: declaredKind(bindingPath),
      initPath,
    });
  };

  addFunction(candidatePath);

  const candidate = candidateName(candidatePath);

  if (candidate) {
    addBinding(candidatePath.scope.getBinding(candidate));
  }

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

/**
 * `VariableDeclarator` 没有 `kind`；保留原有 `node.kind ?? "var"` 的运行时行为，
 * 即对声明符节点恒回退到 `"var"`。
 */
function declaredKind(path: NodePath<t.VariableDeclarator>) {
  const parent = path.parentPath?.node;

  if (parent && t.isVariableDeclaration(parent)) {
    return parent.kind;
  }

  return "var";
}

function candidateName(functionPath: NodePath<t.Function>) {
  const { node } = functionPath;

  return t.isFunctionDeclaration(node) || t.isFunctionExpression(node)
    ? (node.id?.name ?? null)
    : null;
}

function isInsideScope(scope: Scope | null | undefined, ancestor: Scope) {
  for (
    let current: Scope | null | undefined = scope ?? null;
    current;
    current = current.parent
  ) {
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
function isInitializedBeforeDeadline(
  binding: Binding,
  programPath: NodePath<t.Program>,
  deadlineIndex: number
) {
  const declaration = statementParentOf(binding.path);

  if (!declaration || declaration.parentPath !== programPath) {
    return false;
  }

  const index = programPath.node.body.indexOf(declaration.node);

  return index >= 0 && index < deadlineIndex;
}

function isExternalMemberWritten(
  name: string,
  memberWrites: Set<string> | undefined
) {
  return (
    (memberWrites?.has(name) ?? false) || (memberWrites?.has("*") ?? false)
  );
}

function preludeContains(prelude: ReplayPrelude, node: t.Node) {
  return prelude.entries.some((entry) => {
    const entryStart = entry.statementPath.node.start;
    const entryEnd = entry.statementPath.node.end;
    const nodeStart = node.start;
    const nodeEnd = node.end;

    return (
      typeof entryStart === "number" &&
      typeof entryEnd === "number" &&
      typeof nodeStart === "number" &&
      typeof nodeEnd === "number" &&
      nodeStart >= entryStart &&
      nodeEnd <= entryEnd
    );
  });
}

const isLiteralData: (node: t.Node | null | undefined) => boolean = (node) => {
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
        hasMethodFlag(property)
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
};

function gatePrelude(prelude: ReplayPrelude, dependencies: ReplayDependencies) {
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

      if (entry.kind === "if") {
        const testBinding = entry.testPath.scope.getBinding(
          entry.testPath.node.name
        );

        if (!testBinding || !dependencies.bindings.has(testBinding)) {
          return false;
        }
      }
    }
  }

  return true;
}

/**
 * 调用点的重复执行上下文。
 *
 * - `once`：至多执行一次（与原行为一致）；
 * - `loop`：位于循环内，需要额外的逐迭代不变性证明；
 * - `reject`：位于条件 / try / 逻辑 / 嵌套函数等位置，保持原有拒绝策略。
 */
function analyzeRepeatContext(callPath: NodePath<t.CallExpression>) {
  const container = callPath.getFunctionParent();
  let current: NodePath | null = callPath;
  const loopPaths: NodePath[] = [];

  while (current && current !== container) {
    if (isLoopStatement(current)) {
      loopPaths.push(current);
    } else if (isReplayBarrier(current)) {
      return { kind: "reject" as const };
    }

    current = current.parentPath;
  }

  return loopPaths.length > 0
    ? { kind: "loop" as const, paths: loopPaths }
    : { kind: "once" as const };
}

function isLoopStatement(path: NodePath) {
  return (
    path.isForStatement() ||
    path.isWhileStatement() ||
    path.isDoWhileStatement() ||
    path.isForInStatement() ||
    path.isForOfStatement()
  );
}

function isReplayBarrier(path: NodePath) {
  return (
    path.isIfStatement() ||
    path.isSwitchStatement() ||
    path.isTryStatement() ||
    path.isConditionalExpression() ||
    path.isLogicalExpression() ||
    path.isOptionalCallExpression() ||
    path.isOptionalMemberExpression() ||
    path.isWithStatement() ||
    path.isFunction() ||
    path.isClass()
  );
}

/**
 * 循环内调用是否仍能逐迭代返回同一个值。
 *
 * 参数已由调用方证明为常量；这里证明**每一层**包含该调用的循环区域
 * （调用自身子树之外）都不会改写任何解码器依赖或全局。成员写入可能是
 * 依赖别名（`const t = dep; t[0] = 1`），无法廉价证明，整体拒绝。
 */
function rejectsLoopInvariance(
  loopPaths: NodePath[],
  callPath: NodePath<t.CallExpression>,
  dependencies: ReplayDependencies,
  resolved: ResolvedSandboxFunction
) {
  const protectedBindings = new Set(dependencies.bindings);

  if (resolved.binding) {
    protectedBindings.add(resolved.binding);
  }

  const containerBinding = containerBindingOf(resolved);

  if (containerBinding) {
    protectedBindings.add(containerBinding);
  }

  let unsafe = false;

  const checkTarget = (targetPath: NodePath | null | undefined) => {
    if (unsafe || !targetPath?.node) {
      return;
    }

    if (targetPath.isIdentifier()) {
      const { node } = targetPath;

      if (node.name === "arguments") {
        unsafe = true;
        return;
      }

      const binding = targetPath.scope.getBinding(node.name);

      // 未绑定标识符是全局写入；任何依赖绑定都可能在循环外被解码器读取。
      if (!binding || protectedBindings.has(binding)) {
        unsafe = true;
      }

      return;
    }

    if (
      targetPath.isMemberExpression() ||
      targetPath.isOptionalMemberExpression()
    ) {
      unsafe = true;
      return;
    }

    if (targetPath.isArrayPattern()) {
      for (const element of targetPath.get("elements")) {
        // SAFETY: array-pattern elements are binding targets or holes.
        checkTarget(element as NodePath | null);
      }

      return;
    }

    if (targetPath.isObjectPattern()) {
      for (const property of targetPath.get("properties")) {
        checkTarget(
          property.isRestElement()
            ? property.get("argument")
            : property.get("value")
        );
      }

      return;
    }

    if (targetPath.isAssignmentPattern()) {
      checkTarget(targetPath.get("left"));
      return;
    }

    if (targetPath.isRestElement()) {
      checkTarget(targetPath.get("argument"));
      return;
    }

    unsafe = true;
  };

  for (const loopPath of loopPaths) {
    loopPath.traverse({
      // 循环内其它调用可能在调用点之外改写依赖（例如 helper 透过闭包修改
      // 嵌套表）。无法廉价证明其纯度时，整体放弃循环重放。
      CallExpression(path) {
        if (!isInsidePath(path, callPath)) {
          unsafe = true;
        }
      },
      OptionalCallExpression(path) {
        if (!isInsidePath(path, callPath)) {
          unsafe = true;
        }
      },
      NewExpression(path) {
        if (!isInsidePath(path, callPath)) {
          unsafe = true;
        }
      },
      TaggedTemplateExpression(path) {
        if (!isInsidePath(path, callPath)) {
          unsafe = true;
        }
      },
      ImportExpression(path) {
        if (!isInsidePath(path, callPath)) {
          unsafe = true;
        }
      },
      AssignmentExpression(path) {
        if (!isInsidePath(path, callPath)) {
          checkTarget(path.get("left"));
        }
      },
      UpdateExpression(path) {
        if (!isInsidePath(path, callPath)) {
          checkTarget(path.get("argument"));
        }
      },
      UnaryExpression(path) {
        if (path.node.operator === "delete" && !isInsidePath(path, callPath)) {
          checkTarget(path.get("argument"));
        }
      },
      ForInStatement(path) {
        if (
          !t.isVariableDeclaration(path.node.left) &&
          !isInsidePath(path, callPath)
        ) {
          checkTarget(path.get("left"));
        }
      },
      ForOfStatement(path) {
        if (
          !t.isVariableDeclaration(path.node.left) &&
          !isInsidePath(path, callPath)
        ) {
          checkTarget(path.get("left"));
        }
      },
    });

    if (unsafe) {
      return true;
    }
  }

  return false;
}

/**
 * 解码器 / 依赖函数是否通过成员写保留跨调用状态（例如 `dec.n++`）。
 * 裸标识符自赋值（`dec = function...` 的惰性记忆化）不在此列：它只在
 * 首次调用稳定下来，重复采样可以覆盖；成员写则可能在第 N 次才漂移。
 */
function hasPersistentMemberState(
  resolved: ResolvedSandboxFunction,
  dependencies: ReplayDependencies
) {
  const protectedBindings = new Set(dependencies.bindings);

  if (resolved.binding) {
    protectedBindings.add(resolved.binding);
  }

  const containerBinding = containerBindingOf(resolved);

  if (containerBinding) {
    protectedBindings.add(containerBinding);
  }

  const programPath = resolved.functionPath.scope.getProgramParent().path;
  const aliases = programPath.isProgram()
    ? expandProtectedBindings(programPath, protectedBindings)
    : protectedBindings;

  for (const binding of aliases) {
    protectedBindings.add(binding);
  }

  const check = (functionPath: NodePath<t.Function>) => {
    let found = false;

    functionPath.traverse({
      AssignmentExpression(path) {
        if (isProtectedMemberTarget(path.get("left"), protectedBindings)) {
          found = true;
        }
      },
      UpdateExpression(path) {
        if (isProtectedMemberTarget(path.get("argument"), protectedBindings)) {
          found = true;
        }
      },
      UnaryExpression(path) {
        if (
          path.node.operator === "delete" &&
          isProtectedMemberTarget(path.get("argument"), protectedBindings)
        ) {
          found = true;
        }
      },
      ForInStatement(path) {
        if (isProtectedMemberTarget(path.get("left"), protectedBindings)) {
          found = true;
        }
      },
      ForOfStatement(path) {
        if (isProtectedMemberTarget(path.get("left"), protectedBindings)) {
          found = true;
        }
      },
    });

    return found;
  };

  if (check(resolved.functionPath)) {
    return true;
  }

  for (const functionPath of dependencies.functions) {
    if (check(functionPath)) {
      return true;
    }
  }

  return false;
}
