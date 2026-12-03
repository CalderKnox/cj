import * as t from "@babel/types";

import { isPrototypeTainted } from "../../../utils/globals.js";
import { resolveConstantArray } from "../expression/constant-array.js";
import {
  evaluateConstant,
  applyBinaryOperator,
} from "../expression/evaluator.js";
import { flattenSequenceExpression } from "../expression/sequence.js";
import {
  containsStatesWrite,
  evalStateExpression,
  rewriteExpression,
  rewriteStatement,
  usesArguments,
} from "./array-state-values.js";

/**
 * 数组成员状态机（checksum dispatcher）还原。
 *
 * 目标形态：
 *
 *     function main(states) {
 *       while (sum(states) !== EXIT) {
 *         switch (sum(states)) {
 *           case 6: states[0] += states[1]; break;
 *           case 7: if (flag) { states[2] += 1; break } states[2] -= 1; break;
 *           case 8: return result;
 *         }
 *       }
 *     }
 *     main([1, 2, 3]);
 *
 * 与 `switch-dispatcher.js`（标量状态变量）不同，这里的“状态”是一个数字
 * 向量，判别式是它的纯求和；每次转移是一批 `states[i] op= <数值>` 更新。
 *
 * 还原方式：
 * - 入口向量必须可静态解析（字面量 / `slice` 常量池展开）且唯一；
 * - 用**具体**数值向量模拟转移，用**符号**分支保留依赖外部值的 if；
 * - 收敛/分叉都展开为顺序语句与 `if`，不保留状态机外壳；
 * - 任何无法证明的形态（非线性下标、向量逃逸、未知写入、环、预算超限、
 *   case 内声明/循环/continue 等）都整体放弃，保持原结构。
 */

const MAX_DISPATCHES = 1024;
const MAX_STATEMENTS = 16_384;
const MAX_DEPTH = 64;

/**
 * @param {import("@babel/traverse").NodePath} loopPath
 * @param {{ prototypeTainted?: Set<string>, hasDirectEval?: boolean }} [taint]
 * @returns {import("@babel/types").Statement[] | null}
 */
export function analyzeArrayDispatcher(loopPath, taint = {}) {
  const context = createContext(loopPath, taint);

  if (!context) {
    return null;
  }

  const result = runPath(context, context.entryVector, 0);

  if (!result || result.statements.length === 0) {
    return null;
  }

  return result.statements;
}

function createContext(loopPath, taint) {
  if (!loopPath.isWhileStatement()) {
    return null;
  }

  if (
    taint.hasDirectEval ||
    isPrototypeTainted(taint, "slice") ||
    loopPath.findParent((path) => path.isWithStatement())
  ) {
    return null;
  }

  const loop = loopPath.node;
  const test = loop.test;

  if (!t.isBinaryExpression(test) || !isExitOperator(test.operator)) {
    return null;
  }

  const left = readChecksumSide(test.left);
  const checksum = left ?? readChecksumSide(test.right);
  const exitNode = left ? test.right : test.left;

  if (!checksum) {
    return null;
  }

  const exitResult = evaluateConstant(exitNode);

  if (!exitResult.ok || typeof exitResult.value !== "number") {
    return null;
  }

  const sumBinding = loopPath.scope.getBinding(checksum.calleeName);

  if (!sumBinding || !sumBinding.constant) {
    return null;
  }

  const sumPath = functionPathOfBinding(sumBinding);

  if (!isArraySumFunction(sumPath)) {
    return null;
  }

  const switchNode = readSwitch(loop.body);

  if (!switchNode) {
    return null;
  }

  if (
    !isSameChecksum(switchNode.discriminant, checksum) ||
    switchNode.cases.some((caseNode) => caseNode.test == null)
  ) {
    return null;
  }

  const statesName = checksum.statesName;
  const statesBinding = loopPath.scope.getBinding(statesName);

  if (!statesBinding || !statesBinding.constant) {
    return null;
  }

  if (
    !statesBinding.referencePaths.every((reference) =>
      isInside(reference.node, loop)
    )
  ) {
    return null;
  }

  const functionPath = loopPath.getFunctionParent();

  if (
    !functionPath ||
    functionPath.node.async ||
    functionPath.node.generator ||
    usesArguments(functionPath.node) ||
    !isOnlyStatement(functionPath.node.body, loop)
  ) {
    return null;
  }

  if (!isArraySumFunction(sumPath)) {
    return null;
  }

  const entryVector = resolveEntryVector(
    functionPath,
    statesName,
    statesBinding
  );

  if (!entryVector) {
    return null;
  }

  const groups = collectGroups(switchNode);

  if (!groups) {
    return null;
  }

  return {
    statesName,
    exitValue: exitResult.value,
    entryVector,
    flat: groups.flat,
    groups: groups.groups,
    statementBudget: MAX_STATEMENTS,
  };
}

function isExitOperator(operator) {
  return operator === "!==" || operator === "!=";
}

function readChecksumSide(node) {
  if (!t.isCallExpression(node) || !t.isIdentifier(node.callee)) {
    return null;
  }

  if (node.arguments.length !== 1 || !t.isIdentifier(node.arguments[0])) {
    return null;
  }

  return {
    calleeName: node.callee.name,
    statesName: node.arguments[0].name,
  };
}

function functionPathOfBinding(binding) {
  if (binding.path.isFunctionDeclaration()) {
    return binding.path;
  }

  if (binding.path.isVariableDeclarator()) {
    const initPath = binding.path.get("init");

    if (
      initPath.isFunctionExpression() ||
      initPath.isArrowFunctionExpression()
    ) {
      return initPath;
    }
  }

  return null;
}

function readSwitch(body) {
  if (t.isSwitchStatement(body)) {
    return body;
  }

  if (
    t.isBlockStatement(body) &&
    body.body.length === 1 &&
    t.isSwitchStatement(body.body[0])
  ) {
    return body.body[0];
  }

  return null;
}

function isSameChecksum(node, checksum) {
  return (
    t.isCallExpression(node) &&
    t.isIdentifier(node.callee, { name: checksum.calleeName }) &&
    node.arguments.length === 1 &&
    t.isIdentifier(node.arguments[0], { name: checksum.statesName })
  );
}

function isInside(node, ancestor) {
  return (
    Boolean(node) && node.start >= ancestor.start && node.end <= ancestor.end
  );
}

function isOnlyStatement(body, loop) {
  return (
    t.isBlockStatement(body) && body.body.length === 1 && body.body[0] === loop
  );
}

/**
 * 入口向量：参数由唯一调用点传入，或局部变量以常量数组初始化。
 */
function resolveEntryVector(functionPath, statesName, binding) {
  if (binding.kind !== "param") {
    if (!binding.path.isVariableDeclarator()) {
      return null;
    }

    return numberVector(resolveConstantArray(binding.path.get("init")));
  }

  const index = functionPath.node.params.findIndex((param) =>
    t.isIdentifier(param, { name: statesName })
  );

  if (index < 0) {
    return null;
  }

  const callPath = findUniqueCall(functionPath);

  if (!callPath) {
    return null;
  }

  const argumentPath = callPath.get("arguments")[index];

  if (!argumentPath?.node || argumentPath.isSpreadElement()) {
    return null;
  }

  return numberVector(resolveConstantArray(argumentPath));
}

function findUniqueCall(functionPath) {
  const name = functionName(functionPath);

  if (!name) {
    return null;
  }

  const binding =
    functionPath.scope.getBinding(name) ??
    functionPath.parentPath?.scope.getBinding(name);

  if (!binding || !binding.constant) {
    return null;
  }

  const references = binding.referencePaths;

  if (references.length !== 1) {
    return null;
  }

  const [reference] = references;
  const parent = reference.parentPath;

  if (
    !parent?.isCallExpression() ||
    parent.node.callee !== reference.node ||
    parent.node.arguments.some((argument) => t.isSpreadElement(argument))
  ) {
    return null;
  }

  return parent;
}

function functionName(functionPath) {
  const { node } = functionPath;

  if (t.isFunctionDeclaration(node)) {
    return node.id?.name ?? null;
  }

  if (functionPath.parentPath?.isVariableDeclarator()) {
    const { id } = functionPath.parentPath.node;

    return t.isIdentifier(id) ? id.name : null;
  }

  return null;
}

function numberVector(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return null;
  }

  return values.every((value) => typeof value === "number") ? values : null;
}

/**
 * 校验求和函数形态：
 *
 *     function f(a) {
 *       var s = 0;                  // 可选 / 也可在 for 初始化里
 *       for (var i = 0; i < a.length; i++) s += a[i];
 *       return s;
 *     }
 */
function isArraySumFunction(sumPath) {
  if (!sumPath?.node || !sumPath.isFunction()) {
    return false;
  }

  const { node } = sumPath;

  if (node.async || node.generator || node.params.length !== 1) {
    return false;
  }

  const [param] = node.params;

  if (!t.isIdentifier(param)) {
    return false;
  }

  const body = node.body;

  if (!t.isBlockStatement(body)) {
    return false;
  }

  const statements = body.body;
  let forNode = null;
  let returnNode = null;
  const zeroNames = new Set();

  for (const statement of statements) {
    if (t.isVariableDeclaration(statement)) {
      if (forNode || returnNode) {
        return false;
      }

      for (const declarator of statement.declarations) {
        if (!isZeroDeclarator(declarator)) {
          return false;
        }

        zeroNames.add(declarator.id.name);
      }

      continue;
    }

    if (t.isForStatement(statement) && !forNode) {
      forNode = statement;
      continue;
    }

    if (t.isReturnStatement(statement) && !returnNode) {
      returnNode = statement;
      continue;
    }

    return false;
  }

  if (!forNode || !returnNode || statements.at(-1) !== returnNode) {
    return false;
  }

  const accumulator = isSumLoop(forNode, param.name, zeroNames);

  return (
    accumulator !== null &&
    t.isIdentifier(returnNode.argument, { name: accumulator })
  );
}

function isZeroDeclarator(declarator) {
  if (!t.isIdentifier(declarator.id)) {
    return false;
  }

  const value = evaluateConstant(declarator.init);

  return value.ok && value.value === 0;
}

/**
 * 只识别如下循环形态，返回累加变量名：
 *
 *     for (var sum = 0, i = 0; i < array.length; i++) {
 *       sum += array[i];
 *     }
 */
function isSumLoop(forNode, arrayName, zeroNames) {
  const { init } = forNode;

  if (!t.isVariableDeclaration(init)) {
    return null;
  }

  const names = new Set(zeroNames);

  for (const declarator of init.declarations) {
    if (!isZeroDeclarator(declarator)) {
      return null;
    }

    names.add(declarator.id.name);
  }

  const { test, update, body } = forNode;

  if (
    !t.isBinaryExpression(test, { operator: "<" }) ||
    !t.isIdentifier(test.left) ||
    !names.has(test.left.name) ||
    !isLengthMember(test.right, arrayName)
  ) {
    return null;
  }

  const indexName = test.left.name;

  if (!isIncrement(update, indexName)) {
    return null;
  }

  if (
    !t.isBlockStatement(body) ||
    body.body.length !== 1 ||
    !t.isExpressionStatement(body.body[0])
  ) {
    return null;
  }

  const { expression } = body.body[0];

  if (
    !t.isAssignmentExpression(expression, { operator: "+=" }) ||
    !t.isIdentifier(expression.left) ||
    expression.left.name === indexName ||
    !names.has(expression.left.name) ||
    !isArrayElement(expression.right, arrayName, indexName)
  ) {
    return null;
  }

  return expression.left.name;
}

function isLengthMember(node, arrayName) {
  if (
    !t.isMemberExpression(node) ||
    !t.isIdentifier(node.object, { name: arrayName })
  ) {
    return false;
  }

  if (!node.computed) {
    return t.isIdentifier(node.property, { name: "length" });
  }

  return t.isStringLiteral(node.property, { value: "length" });
}

function isIncrement(node, loopVar) {
  if (t.isUpdateExpression(node)) {
    return (
      node.operator === "++" && t.isIdentifier(node.argument, { name: loopVar })
    );
  }

  if (t.isAssignmentExpression(node, { operator: "+=" })) {
    const value = evaluateConstant(node.right);

    return (
      t.isIdentifier(node.left, { name: loopVar }) &&
      value.ok &&
      value.value === 1
    );
  }

  return false;
}

function isArrayElement(node, arrayName, loopVar) {
  return (
    t.isMemberExpression(node) &&
    node.computed &&
    t.isIdentifier(node.object, { name: arrayName }) &&
    t.isIdentifier(node.property, { name: loopVar })
  );
}

/**
 * 把 switch 的 case 列表展平：
 * - 相邻的空 case 标签合并到下一段语句（fallthrough 标签）；
 * - `groups` 记录每组标签与在扁平语句表中的起点；
 * - 有语句的 case 结束后，后续标签开启新组；若该组语句执行完没有
 *   break / return，会自然落入下一组（由解释器按扁平位置继续）。
 */
function collectGroups(switchNode) {
  const flat = [];
  const groups = [];
  let labels = [];

  for (const caseNode of switchNode.cases) {
    labels.push(caseNode.test);

    if (caseNode.consequent.length === 0) {
      continue;
    }

    groups.push({ labels, start: flat.length });
    flat.push(...caseNode.consequent);
    labels = [];
  }

  return labels.length === 0 ? { flat, groups } : null;
}

function runPath(context, vector, depth) {
  if (depth > MAX_DEPTH) {
    return null;
  }

  const statements = [];
  const seen = new Set();

  for (let dispatch = 0; dispatch < MAX_DISPATCHES; dispatch++) {
    const sum = sumVector(vector);

    if (sum === context.exitValue) {
      return { statements };
    }

    const key = `${sum}:${vector.join(",")}`;

    if (seen.has(key)) {
      return null;
    }

    seen.add(key);

    const start = findGroupStart(context, sum, vector);

    if (start == null) {
      return null;
    }

    const result = runSequence(context, start, vector, depth + 1);

    if (!result) {
      return null;
    }

    statements.push(...result.statements);

    if (statements.length > context.statementBudget) {
      return null;
    }

    if (result.action !== "break") {
      return { statements };
    }

    vector = result.vector;
  }

  return null;
}

function findGroupStart(context, sum, vector) {
  for (const group of context.groups) {
    for (const label of group.labels) {
      const value = evalStateExpression(label, vector, context.statesName);

      if (value.ok && value.value === sum) {
        return group.start;
      }
    }
  }

  return null;
}

function runSequence(context, position, vector, depth) {
  if (depth > MAX_DEPTH) {
    return null;
  }

  const statements = [];

  for (let index = position; index < context.flat.length; index++) {
    const node = context.flat[index];

    if (t.isBreakStatement(node)) {
      if (node.label) {
        return null;
      }

      return { statements, vector, action: "break" };
    }

    if (t.isReturnStatement(node) || t.isThrowStatement(node)) {
      const rewritten = rewriteStatement(node, vector, context.statesName);

      if (!rewritten) {
        return null;
      }

      statements.push(rewritten);

      return { statements, vector, action: "return" };
    }

    if (t.isIfStatement(node)) {
      const branch = runIf(context, node, index, vector, depth + 1);

      if (!branch) {
        return null;
      }

      statements.push(...branch.statements);

      if (branch.action === "end") {
        vector = branch.vector;
        continue;
      }

      return { statements, vector: branch.vector, action: branch.action };
    }

    const step = runStatement(node, vector, context.statesName);

    if (!step) {
      return null;
    }

    statements.push(...step.statements);

    if (
      step.statements.length > 0 &&
      statements.length > context.statementBudget
    ) {
      return null;
    }

    vector = step.vector;

    if (step.action === "return") {
      return { statements, vector, action: "return" };
    }
  }

  return { statements, vector, action: "break" };
}

function runIf(context, node, index, vector, depth) {
  const evaluated = evalStateExpression(node.test, vector, context.statesName);

  if (evaluated.ok) {
    const chosen = evaluated.value ? node.consequent : node.alternate;
    const list = statementList(chosen);

    if (!list) {
      return null;
    }

    const result = runSequence(
      addContinuation(context, list, index),
      0,
      vector,
      depth
    );

    return result ? { ...result, action: result.action } : null;
  }

  const condition = rewriteExpression(node.test, vector, context.statesName);

  if (!condition) {
    return null;
  }

  const rest = context.flat.slice(index + 1);
  const branches = [];

  for (const branchNode of [node.consequent, node.alternate]) {
    const list = branchNode ? statementList(branchNode) : [];

    if (!list) {
      return null;
    }

    const branchVector = [...vector];
    const result = runSequence(
      { ...context, flat: [...list, ...rest] },
      0,
      branchVector,
      depth + 1
    );

    if (!result) {
      return null;
    }

    const tail =
      result.action === "return"
        ? { statements: [] }
        : runPath(context, result.vector, depth + 1);

    if (!tail) {
      return null;
    }

    branches.push([...result.statements, ...tail.statements]);
  }

  if (
    branches[0].length > context.statementBudget ||
    branches[1].length > context.statementBudget
  ) {
    return null;
  }

  return {
    statements: [
      t.ifStatement(
        condition,
        t.blockStatement(branches[0]),
        branches[1].length > 0 ? t.blockStatement(branches[1]) : null
      ),
    ],
    vector,
    action: "terminal",
  };
}

function addContinuation(context, list, index) {
  return {
    ...context,
    flat: [...list, ...context.flat.slice(index + 1)],
  };
}

function statementList(node) {
  if (!node) {
    return [];
  }

  if (t.isBlockStatement(node)) {
    return node.body;
  }

  return t.isStatement(node) ? [node] : null;
}

/**
 * 执行一条普通语句：状态更新不发射，其余语句替换掉具体状态读取后发射。
 */
function runStatement(node, vector, statesName) {
  if (t.isEmptyStatement(node)) {
    return { statements: [], vector, action: "next" };
  }

  if (t.isExpressionStatement(node)) {
    return runExpressionStatement(node, vector, statesName);
  }

  // 声明 / 嵌套循环 / switch / try / continue / label / debugger 等
  // 不在还原白名单内：整体放弃，绝不发射原始节点。
  return null;
}

function runExpressionStatement(node, vector, statesName) {
  const expressions = flattenSequenceExpression(node.expression);
  const statements = [];
  let current = vector;

  for (const expression of expressions) {
    const update = applyStateUpdate(expression, current, statesName);

    if (update) {
      current = update;
      continue;
    }

    if (containsStatesWrite(expression, statesName)) {
      return null;
    }

    const rewritten = rewriteExpression(expression, current, statesName);

    if (!rewritten) {
      return null;
    }

    statements.push(t.expressionStatement(rewritten));
  }

  return { statements, vector: current, action: "next" };
}

function applyStateUpdate(expression, vector, statesName) {
  if (t.isAssignmentExpression(expression)) {
    const index = stateIndex(expression.left, vector, statesName);

    if (index == null) {
      return null;
    }

    const value = evalStateExpression(expression.right, vector, statesName);

    if (!value.ok || typeof value.value !== "number") {
      return null;
    }

    const next = applyAssignment(
      expression.operator,
      vector[index],
      value.value
    );

    if (next == null) {
      return null;
    }

    return setVector(vector, index, next);
  }

  if (t.isUpdateExpression(expression)) {
    const index = stateIndex(expression.argument, vector, statesName);

    if (index == null) {
      return null;
    }

    const delta = expression.operator === "++" ? 1 : -1;

    return setVector(vector, index, vector[index] + delta);
  }

  return null;
}

function applyAssignment(operator, current, value) {
  if (operator === "=") {
    return value;
  }

  const binary = operator.slice(0, -1);

  if (binary === "**" || binary === ">>>") {
    return safeNumeric(() => applyBinaryOperator(binary, current, value));
  }

  return safeNumeric(() => applyBinaryOperator(binary, current, value));
}

function safeNumeric(fn) {
  try {
    const value = fn();

    return typeof value === "number" && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function setVector(vector, index, value) {
  const next = [...vector];
  next[index] = value;

  return next;
}

function stateIndex(node, vector, statesName) {
  if (
    !t.isMemberExpression(node) ||
    node.optional ||
    !t.isIdentifier(node.object, { name: statesName })
  ) {
    return null;
  }

  if (!node.computed) {
    return null;
  }

  const index = evalStateExpression(node.property, vector, statesName);

  if (
    !index.ok ||
    typeof index.value !== "number" ||
    !Number.isInteger(index.value) ||
    index.value < 0 ||
    index.value >= vector.length
  ) {
    return null;
  }

  return index.value;
}

function sumVector(vector) {
  let sum = 0;

  for (const value of vector) {
    sum += value;
  }

  return sum;
}
