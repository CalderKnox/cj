import * as t from "@babel/types";

import { collectClosureWriteKeys } from "./references.js";
import { evaluateSymbolic, knownTruthiness } from "./symbolic-evaluate.js";
import { isFeasible } from "./symbolic-feasibility.js";
import {
  bindingKeyOf,
  constantValue,
  describeSymbolic,
  ensureContext,
  freshSymbol,
  recordObservation,
  stableSymbol,
} from "./symbolic-shared.js";

/**
 * 有界符号执行（公共入口）。
 *
 * MECE 定位：本模块只回答“在符号约束下哪些控制流路径可行，以及每条路径上
 * 流动的符号值是什么”。它**不**做 source→sink 污点、全程序数据流或过程间
 * 摘要：调用一律视为未知（`reason: "call"`），只记录可观测的调用 / 写入 / 抛出。
 *
 * 设计约束：
 * - 只读：不修改 AST，不执行输入；
 * - 有界：路径数、步数、循环展开都有预算，超预算标记 `truncated`；
 * - 确定性：符号 id、路径 id、约束 id 与探索顺序全部由确定性 DFS 决定；
 * - fail-closed：不可判定的约束返回 `unknown`，调用会令 `complete` 降级。
 *
 * 实现拆分：可行性判定在 `symbolic-feasibility.js`，表达式求值在
 * `symbolic-evaluate.js`，共享原语在 `symbolic-shared.js`。
 *
 * @typedef {import("./symbolic-shared.js").SymbolicValue} SymbolicValue
 *
 * @typedef {{
 *   id: string,
 *   nodeId: number,
 *   kind: "truthy" | "falsy" | "eq" | "neq" | "looseEq" | "looseNeq" | "lt" | "lte" | "gt" | "gte" | "typeof",
 *   left: SymbolicValue,
 *   right?: SymbolicValue,
 *   text?: string,
 * }} Constraint
 *
 * @typedef {{
 *   id: string,
 *   nodes: number[],
 *   constraints: Constraint[],
 *   feasibility: "feasible" | "infeasible" | "unknown",
 *   termination: "exit" | "return" | "throw" | "loop-bound" | "step-bound" | "path-bound" | "dead-end",
 *   returnValue: SymbolicValue | null,
 *   observations: Array<{ kind: "call" | "write" | "throw", nodeId: number, target: string | null }>,
 *   truncated: boolean,
 * }} SymbolicPath
 */

export { evaluateSymbolic, isFeasible };

const COMPARISON_KINDS = Object.freeze({
  "===": { true: "eq", false: "neq" },
  "==": { true: "looseEq", false: "looseNeq" },
  "!==": { true: "neq", false: "eq" },
  "!=": { true: "looseNeq", false: "looseEq" },
  "<": { true: "lt", false: "gte" },
  "<=": { true: "lte", false: "gt" },
  ">": { true: "gt", false: "lte" },
  ">=": { true: "gte", false: "lt" },
});

const KIND_TEXT = Object.freeze({
  eq: "===",
  neq: "!==",
  looseEq: "==",
  looseNeq: "!=",
  lt: "<",
  lte: "<=",
  gt: ">",
  gte: ">=",
});

/**
 * 在函数级 CFG 上做有界符号执行。
 *
 * 从 `cfg.entry` 开始确定性 DFS：测试节点若可判定真值则只走一支并记录被剪枝
 * 分支；否则分叉并加入 truthy / falsy（或等价的比较）约束，矛盾分支终止为
 * 不可行。循环按 `maxLoopIterations` 截断，路径与步数预算超限时按路径 id
 * 升序确定性截断。
 *
 * @param {object} cfg `cfg.js` 的 `FunctionCFG`。
 * @param {{ budgets?: { maxPaths?: number, maxSteps?: number, maxLoopIterations?: number }, includeObservations?: boolean }} [options]
 * @returns {{
 *   cfg: object,
 *   paths: SymbolicPath[],
 *   prunedBranches: Array<{ nodeId: number, pathId: string, visit: number, taken: "true" | "false", reason: "constant-test" | "infeasible-constraint", constraints: Constraint[] }>,
 *   infeasiblePaths: number,
 *   truncated: boolean,
 *   explorations: number,
 *   limitations: string[],
 *   complete: boolean,
 * }}
 */
export function executeSymbolically(cfg, options = {}) {
  if (!cfg || !cfg.nodeById || typeof cfg.entry !== "number") {
    throw new TypeError("executeSymbolically() expects a FunctionCFG");
  }

  const budgets = {
    maxPaths: 64,
    maxSteps: 5000,
    maxLoopIterations: 3,
    ...options.budgets,
  };

  const ctx = ensureContext({});
  ctx.includeObservations = options.includeObservations !== false;
  ctx.seed = options.seed ?? null;

  for (const key of options.capturedKeys ?? []) {
    ctx.capturedKeys.add(key);
  }

  // 调用会打断“闭包写入的外层绑定保持原值”的假设。在探索前一次性算出这些
  // key（使用与求值相同的绑定表，保证 key 一致），调用点据此刷新状态。
  for (const key of collectClosureWriteKeys(cfg, (path, name) =>
    bindingKeyOf(path, name, ctx)
  )) {
    ctx.capturedKeys.add(key);
  }

  const limitations = new Set();
  const paths = [];
  const prunedBranches = [];
  const seen = new Set();
  let infeasiblePaths = 0;
  let finished = 0;
  let steps = 0;
  let truncated = false;
  let nextPathId = 0;

  const stack = [createRunState(cfg, ctx, `p${nextPathId++}`)];

  while (stack.length > 0) {
    const current = stack.pop();

    if (finished >= budgets.maxPaths) {
      const pending = [current, ...stack].sort(
        (a, b) => pathOrdinal(a.id) - pathOrdinal(b.id)
      );

      for (const state of pending) {
        paths.push(toPath(state, "path-bound", null, true));
      }

      truncated = true;
      limitations.add("max-paths");
      break;
    }

    steps++;

    if (steps > budgets.maxSteps) {
      paths.push(toPath(current, "step-bound", null, true));

      for (const pending of stack) {
        paths.push(toPath(pending, "step-bound", null, true));
      }

      stack.length = 0;
      truncated = true;
      limitations.add("max-steps");
      break;
    }

    const node = cfg.nodeById.get(current.nodeId);

    if (!node) {
      continue;
    }

    const visits = (current.visits.get(node.id) ?? 0) + 1;

    if (visits > budgets.maxLoopIterations) {
      paths.push(toPath(current, "loop-bound", null, true));
      finished++;
      truncated = true;
      limitations.add("loop-bound");
      continue;
    }

    // 去重键必须包含绑定状态：约束相同但变量取值不同的路径不能合并。
    const dedupeKey = `${node.id}#${visits}|${dedupeConstraints(current.constraints)}|${stateFingerprint(
      current.state
    )}`;

    if (seen.has(dedupeKey)) {
      continue;
    }

    seen.add(dedupeKey);

    current.nodes = current.nodes.concat(node.id);
    current.visits.set(node.id, visits);
    ctx.nodeId = node.id;
    ctx.observations = current.observations;

    const outcome = expandNode(node, current, cfg, ctx);

    for (const pruned of outcome.pruned) {
      prunedBranches.push(pruned);
    }

    infeasiblePaths += outcome.infeasible;

    if (outcome.termination) {
      current.returnValue = outcome.returnValue ?? null;
      paths.push(
        toPath(current, outcome.termination, current.returnValue, false)
      );
      finished++;
      continue;
    }

    const children = outcome.continuations;

    if (children.length === 0) {
      // 非终止节点没有后继说明 CFG 或建模有缺口（例如未接线的 break 目标）。
      // 不能静默丢弃这条路径。
      paths.push(toPath(current, "dead-end", null, true));
      finished++;
      truncated = true;
      limitations.add("dead-end");
      continue;
    }

    if (children.length === 1) {
      current.nodeId = children[0].nodeId;

      if (children[0].constraints) {
        current.constraints = children[0].constraints;
      }

      if (children[0].taken) {
        current.branches = current.branches.concat({
          nodeId: node.id,
          taken: children[0].taken,
        });
      }

      stack.push(current);
      continue;
    }

    const prepared = children.map((child, index) => {
      const next = cloneRunState(current);
      next.nodeId = child.nodeId;

      if (child.constraints) {
        next.constraints = child.constraints;
      }

      if (child.taken) {
        next.branches = next.branches.concat({
          nodeId: node.id,
          taken: child.taken,
        });
      }

      next.id = index === 0 ? current.id : `p${nextPathId++}`;

      return next;
    });

    for (let index = prepared.length - 1; index >= 0; index--) {
      stack.push(prepared[index]);
    }
  }

  if (ctx.sawCall) {
    limitations.add("unresolved-call");
  }

  if (ctx.sawCall && ctx.capturedKeys.size > 0) {
    limitations.add("call-may-mutate-captured");
  }

  paths.sort((a, b) => pathOrdinal(a.id) - pathOrdinal(b.id));

  return {
    cfg,
    paths,
    prunedBranches,
    infeasiblePaths,
    truncated,
    explorations: steps,
    limitations: [...limitations].sort(),
    complete: !truncated && !ctx.sawCall,
  };
}

function expandNode(node, current, cfg, ctx) {
  const outcome = {
    continuations: [],
    pruned: [],
    infeasible: 0,
    termination: null,
    returnValue: null,
  };

  const edges = cfg.successors.get(node.id) ?? [];
  const all = () => edges.map((edge) => ({ nodeId: edge.to }));

  switch (node.kind) {
    case "entry":
    case "merge":
    case "case":
    case "try":
    case "catch":
    case "finally":
    case "break":
    case "continue": {
      outcome.continuations = all();

      return outcome;
    }

    case "function-declaration": {
      bindFunctionDeclaration(node, current.state, ctx);
      outcome.continuations = all();

      return outcome;
    }

    case "declaration": {
      bindDeclaration(node, current.state, ctx);
      outcome.continuations = all();

      return outcome;
    }

    case "statement": {
      executeStatement(node, current.state, ctx);
      outcome.continuations = all();

      return outcome;
    }

    case "iteration": {
      bindIteration(node, current.state, ctx);
      outcome.continuations = all();

      return outcome;
    }

    case "update": {
      evaluateAt(node, current.state, ctx);
      outcome.continuations = all();

      return outcome;
    }

    case "test": {
      return expandTest(node, current, cfg, ctx, outcome);
    }

    case "return": {
      outcome.termination = "return";
      outcome.returnValue = evaluateReturn(node, current.state, ctx);

      return outcome;
    }

    case "throw": {
      evaluateThrow(node, current.state, ctx);
      outcome.termination = "throw";

      return outcome;
    }

    case "exit": {
      outcome.termination = "exit";

      return outcome;
    }

    default: {
      outcome.continuations = all();

      return outcome;
    }
  }
}

function expandTest(node, current, cfg, ctx, outcome) {
  const value = node.path
    ? evaluateSymbolic(node.path, current.state, ctx)
    : evaluateAt(node, current.state, ctx);

  const edges = cfg.successors.get(node.id) ?? [];
  const trueEdges = edges.filter((edge) => edge.kind === "true");
  const falseEdges = edges.filter((edge) => edge.kind === "false");

  // switch 判别式 / case 测试不具备 if 的 truthiness 语义：保守探索全部后继。
  if (
    trueEdges.length === 0 ||
    falseEdges.length === 0 ||
    isSwitchTest(node.path)
  ) {
    outcome.continuations = edges.map((edge) => ({ nodeId: edge.to }));

    return outcome;
  }

  const truth = knownTruthiness(value);

  if (truth !== "unknown") {
    const takenEdges = truth === "true" ? trueEdges : falseEdges;
    const prunedEdges = truth === "true" ? falseEdges : trueEdges;

    for (const edge of prunedEdges) {
      outcome.pruned.push({
        nodeId: node.id,
        pathId: current.id,
        visit: current.visits.get(node.id),
        taken: edge.kind,
        reason: "constant-test",
        constraints: [...current.constraints],
      });
    }

    outcome.continuations = takenEdges.map((edge) => ({
      nodeId: edge.to,
      taken: truth,
    }));

    return outcome;
  }

  for (const direction of ["true", "false"]) {
    const branchEdges = direction === "true" ? trueEdges : falseEdges;

    const nextConstraints = current.constraints.concat(
      branchConstraint(node.id, direction, value, ctx)
    );

    if (isFeasible(nextConstraints) === "unsat") {
      outcome.infeasible += 1;
      outcome.pruned.push({
        nodeId: node.id,
        pathId: current.id,
        visit: current.visits.get(node.id),
        taken: direction,
        reason: "infeasible-constraint",
        constraints: [...nextConstraints],
      });
      continue;
    }

    for (const edge of branchEdges) {
      outcome.continuations.push({
        nodeId: edge.to,
        constraints: nextConstraints,
        taken: direction,
      });
    }
  }

  return outcome;
}

function bindDeclaration(node, state, ctx) {
  if (!t.isVariableDeclaration(node.node) || !node.path?.get) {
    return;
  }

  for (const declarator of node.path.get("declarations")) {
    const init = declarator.get("init");
    const target = declarator.get("id");

    if (!init?.node) {
      // `var x;` 保留已有值（提升）；`let x;` / `const` 初始化为 undefined。
      if (node.node.kind !== "var") {
        bindPattern(target, state, ctx, constantValue(undefined));
      }

      continue;
    }

    const value = evaluateSymbolic(init, state, ctx);
    bindPattern(target, state, ctx, value);
  }
}

/**
 * 把声明 / 解构模式绑定到状态。
 *
 * `value` 为初始化器的符号值时尽量保留精度（`var x = 1;` 让 `x` 就是常量 1，
 * 而不是一个新符号）；默认值只在值可能是 `undefined` 时求值。
 */
function bindPattern(patternPath, state, ctx, value = null) {
  if (!patternPath?.node) {
    return;
  }

  const pattern = patternPath.node;

  if (t.isIdentifier(pattern)) {
    const key = bindingKeyOf(patternPath, pattern.name, ctx);
    state.set(key, value ?? freshSymbol(pattern.name, key, ctx));

    return;
  }

  if (t.isAssignmentPattern(pattern)) {
    const current = value == null ? null : value;

    const definitelyUndefined =
      current?.kind === "constant" && current.value === undefined;

    const definitelyDefined =
      current?.kind === "constant" && current.value !== undefined;

    // 默认值只在值为 undefined 时执行；当值不是确定的非 undefined 常量时，
    // 默认表达式可能执行（may-run），必须求值以记录调用 / 写入副作用。
    const right = patternPath.get("right");

    const fallback =
      !definitelyDefined && right?.node
        ? evaluateSymbolic(right, state, ctx)
        : null;

    if (!definitelyUndefined) {
      bindPattern(patternPath.get("left"), state, ctx, current);

      return;
    }

    bindPattern(patternPath.get("left"), state, ctx, fallback);

    return;
  }

  if (t.isRestElement(pattern)) {
    bindPattern(patternPath.get("argument"), state, ctx, null);

    return;
  }

  if (t.isArrayPattern(pattern)) {
    const properties = value?.kind === "object" ? value.properties : null;
    const elements = patternPath.get("elements") ?? [];
    elements.forEach((element, index) => {
      if (!element?.node) {
        return;
      }

      const elementValue = properties?.[String(index)] ?? null;
      bindPattern(element, state, ctx, elementValue);
    });

    return;
  }

  if (t.isObjectPattern(pattern)) {
    const properties = value?.kind === "object" ? value.properties : null;

    for (const property of patternPath.get("properties")) {
      if (property.isRestElement()) {
        bindPattern(property.get("argument"), state, ctx, null);
      } else {
        if (property.node.computed) {
          evaluateSymbolic(property.get("key"), state, ctx);
        }

        const name = staticPropertyKey(property.node);
        bindPattern(
          property.get("value"),
          state,
          ctx,
          name == null ? null : (properties?.[name] ?? null)
        );
      }
    }
  }
}

function staticPropertyKey(property) {
  if (!property) {
    return null;
  }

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

function bindFunctionDeclaration(node, state, ctx) {
  if (!t.isFunctionDeclaration(node.node) || !node.node.id) {
    return;
  }

  const key = bindingKeyOf(
    node.path?.get?.("id") ?? null,
    node.node.id.name,
    ctx
  );

  state.set(key, { kind: "object", objectKind: "function" });
}

function executeStatement(node, state, ctx) {
  if (t.isExpressionStatement(node.node)) {
    const expression = node.path?.get?.("expression") ?? null;

    return evaluateSymbolic(expression ?? node.node.expression, state, ctx);
  }

  if (t.isClassDeclaration(node.node) && node.node.id) {
    const key = bindingKeyOf(
      node.path?.get?.("id") ?? null,
      node.node.id.name,
      ctx
    );

    state.set(key, { kind: "object", objectKind: "class" });
  }

  return evaluateAt(node, state, ctx);
}

function bindIteration(node, state, ctx) {
  const right = node.path?.get?.("right");

  if (right?.node) {
    evaluateSymbolic(right, state, ctx);
  }

  bindPattern(node.path?.get?.("left") ?? null, state, ctx);
}

function evaluateAt(node, state, ctx) {
  return node.path
    ? evaluateSymbolic(node.path, state, ctx)
    : evaluateSymbolic(node.node, state, ctx);
}

function evaluateReturn(node, state, ctx) {
  if (!t.isReturnStatement(node.node)) {
    return evaluateAt(node, state, ctx);
  }

  const argument = node.path?.get?.("argument") ?? null;

  return argument?.node
    ? evaluateSymbolic(argument, state, ctx)
    : constantValue(undefined);
}

function evaluateThrow(node, state, ctx) {
  const argument = node.path?.get?.("argument") ?? null;

  if (argument?.node) {
    evaluateSymbolic(argument, state, ctx);
  }

  recordObservation(ctx, { kind: "throw", nodeId: ctx.nodeId, target: null });
}

function createRunState(cfg, ctx, id) {
  return {
    id,
    nodeId: cfg.entry,
    state: seedState(cfg, ctx),
    constraints: [],
    visits: new Map(),
    returnValue: null,
    observations: [],
    branches: [],
    nodes: [],
  };
}

function cloneRunState(state) {
  return {
    ...state,
    state: new Map(state.state),
    visits: new Map(state.visits),
    observations: [...state.observations],
    branches: [...state.branches],
  };
}

function toPath(state, termination, returnValue, truncated) {
  const feasibility = isFeasible(state.constraints);

  return {
    id: state.id,
    nodes: [...state.nodes],
    constraints: [...state.constraints],
    branches: [...state.branches],
    feasibility:
      feasibility === "unsat"
        ? "infeasible"
        : feasibility === "unknown"
          ? "unknown"
          : "feasible",
    termination,
    returnValue: returnValue ?? null,
    observations: state.observations.map((observation) => ({ ...observation })),
    truncated,
  };
}

function seedState(cfg, ctx) {
  const state = new Map();

  if (cfg.kind !== "function" || !cfg.path?.get) {
    seedGlobals(cfg, state, ctx);

    return state;
  }

  const parameters = cfg.path.get("params") ?? [];
  const args = ctx.seed?.args ?? [];
  parameters.forEach((parameter, index) => {
    seedPattern(
      parameter,
      state,
      ctx,
      index < args.length ? constantValue(args[index]) : null
    );
  });
  seedGlobals(cfg, state, ctx);

  return state;
}

/** concolic：把运行时观察到的全局值写入入口状态（按名字解析绑定）。 */
function seedGlobals(cfg, state, ctx) {
  const globals = ctx.seed?.globals;

  if (!globals || typeof globals !== "object") {
    return;
  }

  for (const name of Object.keys(globals).sort()) {
    const binding = cfg.path?.scope?.getBinding?.(name) ?? null;

    // 只有程序级绑定或未绑定名字才代表“全局”。函数内同名局部 / 形参不能被
    // 全局输入覆盖，否则会把错误的常量灌进局部绑定。
    const isGlobal = binding
      ? cfg.kind === "program" || binding.scope?.path?.isProgram?.() === true
      : true;

    if (!isGlobal) {
      continue;
    }

    const key = binding
      ? bindingKeyOf(binding.path ?? cfg.path, name, ctx)
      : `global:${name}`;

    if (!state.has(key)) {
      state.set(key, constantValue(globals[name]));
    }
  }
}

function seedPattern(patternPath, state, ctx, value = null) {
  if (!patternPath?.node) {
    return;
  }

  const pattern = patternPath.node;

  if (t.isIdentifier(pattern)) {
    const key = bindingKeyOf(patternPath, pattern.name, ctx);
    state.set(key, value ?? stableSymbol(pattern.name, key, ctx));

    return;
  }

  if (t.isAssignmentPattern(pattern)) {
    let next = value;

    // 默认值在实参为 undefined（或未提供）时生效。
    if (
      next == null ||
      (next.kind === "constant" && next.value === undefined)
    ) {
      const right = patternPath.get("right");

      if (right?.node) {
        next = evaluateSymbolic(right, state, ctx);
      }
    }

    seedPattern(patternPath.get("left"), state, ctx, next);

    return;
  }

  if (t.isRestElement(pattern)) {
    seedPattern(patternPath.get("argument"), state, ctx, null);

    return;
  }

  if (t.isArrayPattern(pattern)) {
    for (const element of patternPath.get("elements")) {
      seedPattern(element, state, ctx, null);
    }

    return;
  }

  if (t.isObjectPattern(pattern)) {
    for (const property of patternPath.get("properties")) {
      if (property.isRestElement()) {
        seedPattern(property.get("argument"), state, ctx, null);
      } else {
        seedPattern(property.get("value"), state, ctx, null);
      }
    }
  }
}

function branchConstraint(nodeId, direction, value, ctx) {
  const positive = direction === "true";

  if (value.kind === "operator") {
    const mapping = COMPARISON_KINDS[value.operator];

    if (mapping && value.args?.length === 2) {
      const [left, right] = value.args;

      const isTypeofString = (a, b) =>
        a?.kind === "operator" &&
        a.operator === "typeof" &&
        a.args?.length === 1 &&
        isStringConstant(b);

      if (positive && isTypeofString(left, right)) {
        return makeConstraint(nodeId, "typeof", left.args[0], right, ctx);
      }

      if (positive && isTypeofString(right, left)) {
        return makeConstraint(nodeId, "typeof", right.args[0], left, ctx);
      }

      return makeConstraint(
        nodeId,
        positive ? mapping.true : mapping.false,
        left,
        right,
        ctx
      );
    }

    if (value.operator === "!" && value.args?.length === 1) {
      return makeConstraint(
        nodeId,
        positive ? "falsy" : "truthy",
        value.args[0],
        undefined,
        ctx
      );
    }
  }

  return makeConstraint(
    nodeId,
    positive ? "truthy" : "falsy",
    value,
    undefined,
    ctx
  );
}

function makeConstraint(nodeId, kind, left, right, ctx) {
  const constraint = { id: `c${ctx.constraintCount++}`, nodeId, kind, left };

  if (right) {
    constraint.right = right;
  }

  constraint.text = describeConstraint(constraint);

  return constraint;
}

function describeConstraint(constraint) {
  const left = describeSymbolic(constraint.left);
  const right = constraint.right ? describeSymbolic(constraint.right) : "";

  if (constraint.kind === "truthy") {
    return `${left} is truthy`;
  }

  if (constraint.kind === "falsy") {
    return `${left} is falsy`;
  }

  if (constraint.kind === "typeof") {
    return `typeof ${left} === ${right}`;
  }

  return `${left} ${KIND_TEXT[constraint.kind]} ${right}`;
}

function isSwitchTest(path) {
  const parent = path?.parentPath;

  if (!parent) {
    return false;
  }

  if (parent.isSwitchStatement?.() && path.key === "discriminant") {
    return true;
  }

  return Boolean(parent.isSwitchCase?.() && path.key === "test");
}

function isStringConstant(value) {
  return Boolean(
    value && value.kind === "constant" && typeof value.value === "string"
  );
}

function constraintKey(constraint) {
  const right = constraint.right ? describeSymbolic(constraint.right) : "";

  return `${constraint.kind}:${constraint.left ? describeSymbolic(constraint.left) : ""}:${right}`;
}

function dedupeConstraints(constraints) {
  const keys = new Set();

  for (const constraint of constraints) {
    keys.add(constraintKey(constraint));
  }

  return [...keys].sort().join(";");
}

/** 绑定状态指纹：同一节点 + 同一约束但不同取值不能被去重。 */
function stateFingerprint(state) {
  const entries = [...(state ?? new Map()).entries()]
    .map(([key, value]) => `${key}=${describeSymbolic(value)}`)
    .sort();

  return entries.join("&");
}

function pathOrdinal(id) {
  const match = /^p(\d+)$/.exec(id ?? "");

  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}
