import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";
import {
  GLOBAL_MEMBER_WILDCARD,
  isPrototypeTainted,
} from "@cj/core/utils/globals.js";
import { functionPathOfBinding } from "@cj/core/utils/scope.js";

import {
  evaluateConstant,
  applyBinaryOperator,
} from "../expression/evaluator.js";
import { flattenSequenceExpression } from "../expression/sequence.js";
import { isInitializedBeforeRead } from "../inline/binding-initialization.js";
import {
  containsStatesWrite,
  evalStateExpression,
  rewriteExpression,
  rewriteStatement,
  usesArguments,
} from "./array-state-values.js";
import {
  hasGlobalObjectMemberReference,
  resolveGuardedConstantArray,
} from "./entry-vector.js";
import {
  isReassignedConstBinding,
  isScriptGlobalVarBinding,
} from "./state-usage.js";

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

interface ArrayDispatcherTaint {
  prototypeTainted?: ReadonlySet<string>;
  hasDirectEval?: boolean;
  hasDynamicCode?: boolean;
  hasWith?: boolean;
  memberWrites?: ReadonlySet<string> | null;
}

interface CaseGroup {
  labels: (t.Expression | null | undefined)[];
  start: number;
}

interface ArrayDispatcherContext {
  statesName: string;
  exitValue: number;
  entryVector: number[];
  flat: t.Statement[];
  groups: CaseGroup[];
  statementBudget: number;
}

interface ChecksumSide {
  calleeName: string;
  statesName: string;
}

type StepAction = "break" | "return" | "next" | "terminal" | "end";

interface SequenceResult {
  statements: t.Statement[];
  vector: number[];
  action: StepAction;
}

interface PathResult {
  statements: t.Statement[];
}

/** 分析候选 checksum dispatcher，成功时返回结构化语句，否则返回 null。 */
export function analyzeArrayDispatcher(
  loopPath: NodePath,
  taint: ArrayDispatcherTaint = {}
) {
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

function createContext(loopPath: NodePath, taint: ArrayDispatcherTaint) {
  if (!loopPath.isWhileStatement()) {
    return null;
  }

  if (
    taint.hasDirectEval ||
    taint.hasDynamicCode ||
    taint.hasWith ||
    (taint.prototypeTainted
      ? isPrototypeTainted(
          { prototypeTainted: taint.prototypeTainted },
          "slice"
        )
      : false) ||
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

  // 校验和函数必须已初始化且未被改写；脚本全局 var 绑定可被
  // `globalThis.sum = ...` 绕过 binding 常量性，丢弃调用会改变语义。
  // 顶层函数声明（hoisted）在同脚本中不可重绑定，仅在存在全局成员写时拒绝。
  const scriptGlobalSum = isScriptGlobalVarBinding(sumBinding);
  const scriptGlobalSumWritten =
    scriptGlobalSum &&
    Boolean(
      taint.memberWrites?.has(checksum.calleeName) ||
      taint.memberWrites?.has(GLOBAL_MEMBER_WILDCARD)
    );

  if (
    !sumBinding ||
    !sumBinding.constant ||
    (scriptGlobalSum &&
      (sumBinding.kind !== "hoisted" || scriptGlobalSumWritten)) ||
    isReassignedConstBinding(sumBinding) ||
    !isInitializedBeforeRead(sumBinding, loopPath)
  ) {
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

  if (hasCaseDeclarations(switchNode)) {
    return null;
  }

  const statesName = checksum.statesName;
  const statesBinding = loopPath.scope.getBinding(statesName);

  if (!statesBinding || !statesBinding.constant) {
    return null;
  }

  if (isScriptGlobalVarBinding(statesBinding)) {
    return null;
  }

  // 非参数入口数组来自外层绑定，必须在循环执行前完成初始化。
  if (!isInitializedBeforeRead(statesBinding, loopPath)) {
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
    statesBinding,
    loopPath,
    taint
  );

  if (!entryVector) {
    return null;
  }

  const groups = collectGroups(switchNode);

  if (!groups) {
    return null;
  }

  const context: ArrayDispatcherContext = {
    statesName,
    exitValue: exitResult.value,
    entryVector,
    flat: groups.flat,
    groups: groups.groups,
    statementBudget: MAX_STATEMENTS,
  };

  return context;
}

function isExitOperator(operator: string) {
  return operator === "!==" || operator === "!=";
}

function readChecksumSide(node: t.Node) {
  if (!t.isCallExpression(node) || !t.isIdentifier(node.callee)) {
    return null;
  }

  const [argument] = node.arguments;

  if (node.arguments.length !== 1 || !argument || !t.isIdentifier(argument)) {
    return null;
  }

  return {
    calleeName: node.callee.name,
    statesName: argument.name,
  };
}

function readSwitch(body: t.Statement) {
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

/**
 * case 内的任何声明（包括未执行分支/不可达分支中的 var、函数、类、let/const）
 * 都会因 hoisting、TDZ 或函数作用域绑定存在性影响整个函数；仅扫描模拟路径
 * 会漏掉被丢弃分支里的声明，因此必须对全部 case 语句做语法级拒绝。
 */
function hasCaseDeclarations(switchNode: t.SwitchStatement) {
  let found = false;

  const visit: (node: t.Node | null | undefined) => void = (node) => {
    if (found || !node || typeof node.type !== "string") {
      return;
    }

    if (
      t.isVariableDeclaration(node) ||
      t.isFunctionDeclaration(node) ||
      t.isClassDeclaration(node)
    ) {
      found = true;

      return;
    }

    if (t.isFunction(node) || t.isClass(node)) {
      return;
    }

    for (const key of t.VISITOR_KEYS[node.type] ?? []) {
      const child = Reflect.get(node, key);

      if (Array.isArray(child)) {
        for (const item of child) {
          if (isNode(item)) {
            visit(item);
          }
        }

        continue;
      }

      if (isNode(child)) {
        visit(child);
      }
    }
  };

  for (const caseNode of switchNode.cases) {
    for (const statement of caseNode.consequent) {
      visit(statement);

      if (found) {
        return true;
      }
    }
  }

  return false;
}

function isNode(value: unknown): value is t.Node {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof Reflect.get(value, "type") === "string"
  );
}

function isSameChecksum(node: t.Expression, checksum: ChecksumSide) {
  if (
    !t.isCallExpression(node) ||
    !t.isIdentifier(node.callee, { name: checksum.calleeName })
  ) {
    return false;
  }

  const [argument] = node.arguments;

  return (
    node.arguments.length === 1 &&
    t.isIdentifier(argument, { name: checksum.statesName })
  );
}

function isInside(node: t.Node | null | undefined, ancestor: t.WhileStatement) {
  if (!node) {
    return false;
  }

  const start = node.start;
  const end = node.end;
  const ancestorStart = ancestor.start;
  const ancestorEnd = ancestor.end;

  return (
    typeof start === "number" &&
    typeof end === "number" &&
    typeof ancestorStart === "number" &&
    typeof ancestorEnd === "number" &&
    start >= ancestorStart &&
    end <= ancestorEnd
  );
}

function isOnlyStatement(body: t.Node, loop: t.WhileStatement) {
  return (
    t.isBlockStatement(body) && body.body.length === 1 && body.body[0] === loop
  );
}

/**
 * 入口向量：参数由唯一调用点传入，且实参解析出常量数组。
 *
 * 非参数状态数组在多次调用 / 共享向量实例时会被复用；单次模拟假设每次进入
 * 循环都从同一初始向量开始，因此这里只接受由唯一调用点构造的新数组参数。
 */
function resolveEntryVector(
  functionPath: NodePath<t.Function>,
  statesName: string,
  binding: Binding,
  loopPath: NodePath,
  taint: ArrayDispatcherTaint
) {
  if (binding.kind !== "param") {
    return null;
  }

  const indexes: number[] = [];

  functionPath.node.params.forEach((param, index) => {
    if (t.isIdentifier(param, { name: statesName })) {
      indexes.push(index);
    }
  });

  // 重复参数名时绑定名与运行时实参位置不一致（最后一项生效）。
  if (indexes.length !== 1) {
    return null;
  }

  const index = indexes[0];

  if (index === undefined) {
    return null;
  }

  const parameter = functionPath.node.params[index];

  if (
    !t.isIdentifier(parameter, { name: statesName }) ||
    binding.identifier !== parameter
  ) {
    return null;
  }

  const callPath = findUniqueCall(functionPath, taint.memberWrites);

  if (!callPath) {
    return null;
  }

  const argumentPath = callPath.get("arguments")[index];

  if (!argumentPath?.node || argumentPath.isSpreadElement()) {
    return null;
  }

  return numberVector(
    resolveGuardedConstantArray(argumentPath, {
      memberWrites: taint.memberWrites,
      readPath: loopPath,
    })
  );
}

function findUniqueCall(
  functionPath: NodePath<t.Function>,
  memberWrites: ReadonlySet<string> | null | undefined
) {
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

  if (isScriptGlobalVarBinding(binding)) {
    // 脚本全局函数同时是全局对象属性：`globalThis.run(...)` 等别名调用
    // 不会出现在 binding.referencePaths 中，单调用点假设因此失效。
    const written = Boolean(
      memberWrites &&
      (memberWrites.has(name) || memberWrites.has(GLOBAL_MEMBER_WILDCARD))
    );

    if (binding.kind !== "hoisted" || written) {
      return null;
    }

    const programPath = functionPath.findParent((candidate) =>
      candidate.isProgram()
    );

    if (
      !programPath?.isProgram() ||
      hasGlobalObjectMemberReference(programPath, name)
    ) {
      return null;
    }
  }

  const references = binding.referencePaths;

  if (references.length !== 1) {
    return null;
  }

  const [reference] = references;

  if (!reference) {
    return null;
  }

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

function functionName(functionPath: NodePath<t.Function>) {
  const { node } = functionPath;

  if (t.isFunctionDeclaration(node)) {
    return node.id?.name ?? null;
  }

  const parent = functionPath.parentPath;

  if (parent?.isVariableDeclarator()) {
    const { id } = parent.node;

    return t.isIdentifier(id) ? id.name : null;
  }

  return null;
}

function numberVector(values: ReturnType<typeof resolveGuardedConstantArray>) {
  if (!values || values.length === 0) {
    return null;
  }

  const numbers: number[] = [];

  for (const value of values) {
    if (typeof value !== "number") {
      return null;
    }

    numbers.push(value);
  }

  return numbers;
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
function isArraySumFunction(sumPath: NodePath | null) {
  if (!sumPath?.node || !sumPath.isFunction()) {
    return false;
  }

  const { node } = sumPath;

  if (node.async || node.generator || node.params.length !== 1) {
    return false;
  }

  const [param] = node.params;

  if (!param || !t.isIdentifier(param)) {
    return false;
  }

  const body = node.body;

  if (!t.isBlockStatement(body)) {
    return false;
  }

  const statements = body.body;
  let forNode: t.ForStatement | null = null;
  let returnNode: t.ReturnStatement | null = null;
  const zeroNames = new Set<string>();

  for (const statement of statements) {
    if (t.isVariableDeclaration(statement)) {
      if (forNode || returnNode) {
        return false;
      }

      for (const declarator of statement.declarations) {
        if (!isZeroDeclarator(declarator) || !t.isIdentifier(declarator.id)) {
          return false;
        }

        if (declarator.id.name === param.name) {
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

function isZeroDeclarator(declarator: t.VariableDeclarator) {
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
function isSumLoop(
  forNode: t.ForStatement,
  arrayName: string,
  zeroNames: Set<string>
) {
  const { init } = forNode;

  if (!t.isVariableDeclaration(init)) {
    return null;
  }

  const names = new Set(zeroNames);

  for (const declarator of init.declarations) {
    if (
      !isZeroDeclarator(declarator) ||
      !t.isIdentifier(declarator.id) ||
      declarator.id.name === arrayName
    ) {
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

function isLengthMember(node: t.Node | null | undefined, arrayName: string) {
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

function isIncrement(node: t.Node | null | undefined, loopVar: string) {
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

function isArrayElement(node: t.Node, arrayName: string, loopVar: string) {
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
function collectGroups(switchNode: t.SwitchStatement) {
  const flat: t.Statement[] = [];
  const groups: CaseGroup[] = [];
  let labels: (t.Expression | null | undefined)[] = [];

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

const runPath: (
  context: ArrayDispatcherContext,
  vector: number[],
  depth: number
) => PathResult | null = (context, vector, depth) => {
  if (depth > MAX_DEPTH) {
    return null;
  }

  const statements: t.Statement[] = [];
  const seen = new Set<string>();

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
};

function findGroupStart(
  context: ArrayDispatcherContext,
  sum: number,
  vector: number[]
) {
  for (const group of context.groups) {
    for (const label of group.labels) {
      if (!label) {
        continue;
      }

      const value = evalStateExpression(label, vector, context.statesName);

      if (!value.ok) {
        // Switch compares case tests in source order. Skipping a test whose
        // value cannot be proven would drop its evaluation (and side effects)
        // or pick a later case that the original program never reaches.
        return null;
      }

      if (value.value === sum) {
        return group.start;
      }
    }
  }

  return null;
}

const runSequence: (
  context: ArrayDispatcherContext,
  position: number,
  vector: number[],
  depth: number
) => SequenceResult | null = (context, position, vector, depth) => {
  if (depth > MAX_DEPTH) {
    return null;
  }

  const statements: t.Statement[] = [];

  for (let index = position; index < context.flat.length; index++) {
    const node = context.flat[index];

    if (!node) {
      continue;
    }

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
};

const runIf: (
  context: ArrayDispatcherContext,
  node: t.IfStatement,
  index: number,
  vector: number[],
  depth: number
) => SequenceResult | null = (context, node, index, vector, depth) => {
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

  // A symbolic condition is emitted as-is; writing to the state vector there
  // would be both unmodeled and rewritten into an invalid read replacement.
  if (containsStatesWrite(node.test, context.statesName)) {
    return null;
  }

  const condition = rewriteExpression(node.test, vector, context.statesName);

  if (!condition) {
    return null;
  }

  const rest = context.flat.slice(index + 1);
  const branches: t.Statement[][] = [];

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
      result.action === "return" || result.action === "terminal"
        ? { statements: [] }
        : runPath(context, result.vector, depth + 1);

    if (!tail) {
      return null;
    }

    branches.push([...result.statements, ...tail.statements]);
  }

  const consequent = branches[0] ?? [];
  const alternate = branches[1] ?? [];

  if (
    consequent.length > context.statementBudget ||
    alternate.length > context.statementBudget
  ) {
    return null;
  }

  return {
    statements: [
      t.ifStatement(
        condition,
        t.blockStatement(consequent),
        alternate.length > 0 ? t.blockStatement(alternate) : null
      ),
    ],
    vector,
    action: "terminal",
  };
};

function addContinuation(
  context: ArrayDispatcherContext,
  list: t.Statement[],
  index: number
) {
  return {
    ...context,
    flat: [...list, ...context.flat.slice(index + 1)],
  };
}

function statementList(node: t.Node | null | undefined) {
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
function runStatement(node: t.Statement, vector: number[], statesName: string) {
  if (t.isEmptyStatement(node)) {
    const result: SequenceResult = { statements: [], vector, action: "next" };

    return result;
  }

  if (t.isExpressionStatement(node)) {
    return runExpressionStatement(node, vector, statesName);
  }

  // 声明 / 嵌套循环 / switch / try / continue / label / debugger 等
  // 不在还原白名单内：整体放弃，绝不发射原始节点。
  return null;
}

function runExpressionStatement(
  node: t.ExpressionStatement,
  vector: number[],
  statesName: string
) {
  const expressions = flattenSequenceExpression(node.expression);
  const statements: t.ExpressionStatement[] = [];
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

  const result: SequenceResult = {
    statements,
    vector: current,
    action: "next",
  };

  return result;
}

function applyStateUpdate(
  expression: t.Expression,
  vector: number[],
  statesName: string
) {
  if (t.isAssignmentExpression(expression)) {
    const index = stateIndex(expression.left, vector, statesName);

    if (index == null) {
      return null;
    }

    const value = evalStateExpression(expression.right, vector, statesName);

    if (!value.ok || typeof value.value !== "number") {
      return null;
    }

    const current = vector[index];

    if (current === undefined) {
      return null;
    }

    const next = applyAssignment(expression.operator, current, value.value);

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

    const current = vector[index];

    if (current === undefined) {
      return null;
    }

    const delta = expression.operator === "++" ? 1 : -1;

    return setVector(vector, index, current + delta);
  }

  return null;
}

function applyAssignment(operator: string, current: number, value: number) {
  if (operator === "=") {
    return value;
  }

  const binary = operator.slice(0, -1);

  return safeNumeric(() => applyBinaryOperator(binary, current, value));
}

function safeNumeric(fn: () => PrimitiveConstant) {
  try {
    const value = fn();

    return typeof value === "number" && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function setVector(vector: number[], index: number, value: number) {
  const next = [...vector];
  next[index] = value;

  return next;
}

function stateIndex(node: t.Node, vector: number[], statesName: string) {
  if (
    !t.isMemberExpression(node) ||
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

function sumVector(vector: number[]) {
  let sum = 0;

  for (const value of vector) {
    sum += value;
  }

  return sum;
}
