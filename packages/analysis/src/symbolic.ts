import * as t from "@babel/types";
import { positiveInteger } from "@cj/core/shared/budgets.js";

import type { FunctionCFG, CFGNode } from "./cfg.js";
import { provenanceOf } from "./provenance.js";
import type { AnalysisProvenance, AnalysisState } from "./provenance.js";
import { collectClosureWriteKeys } from "./references.js";
import { evaluateSymbolic } from "./symbolic-evaluate.js";
import { isFeasible } from "./symbolic-feasibility.js";
import type { PathConstraint } from "./symbolic-feasibility.js";
import {
  bindingKeyOf,
  constantValue,
  describeSymbolic,
  ensureContext,
  freshSymbol,
  invalidateAllState,
  isSafeSymbolicObject,
  knownTruthiness,
  noteCoercionEffect,
  recordImplicitEffect,
  recordObservation,
  seedSymbolicState,
  symbolicFingerprint,
  symbolicPathValue,
  symbolicPathValues,
  unknownValue,
} from "./symbolic-shared.js";
import type {
  SymbolicContext,
  SymbolicObservation,
  SymbolicPathLike,
  SymbolicSeed,
  SymbolicValue,
} from "./symbolic-shared.js";

export type { SymbolicSeed } from "./symbolic-shared.js";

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
 */

export { evaluateSymbolic, isFeasible };

/** 单次符号执行的预算。 */
export interface SymbolicBudgets {
  readonly maxPaths?: number;
  readonly maxSteps?: number;
  readonly maxLoopIterations?: number;
}

/** 符号执行选项。 */
export interface SymbolicOptions {
  readonly budgets?: SymbolicBudgets;
  readonly includeObservations?: boolean;
  readonly seed?: SymbolicSeed | null;
  readonly capturedKeys?: readonly string[];
  readonly sourceHash?: string | null;
}

/** 路径分支。 */
export interface SymbolicBranch {
  readonly nodeId: number;
  readonly taken: "true" | "false";
}

type ConstraintKind =
  | "truthy"
  | "falsy"
  | "eq"
  | "neq"
  | "looseEq"
  | "looseNeq"
  | "lt"
  | "lte"
  | "gt"
  | "gte"
  | "typeof";

type SymbolicTermination =
  | "exit"
  | "return"
  | "throw"
  | "loop-bound"
  | "step-bound"
  | "path-bound"
  | "dead-end";

type SymbolicFeasibility = "feasible" | "infeasible" | "unknown";

/** 单条有界符号路径。 */
export interface SymbolicPath {
  readonly id: string;
  readonly nodes: number[];
  readonly constraints: PathConstraint[];
  readonly branches: SymbolicBranch[];
  readonly feasibility: SymbolicFeasibility;
  readonly termination: SymbolicTermination;
  readonly returnValue: SymbolicValue | null;
  readonly observations: SymbolicObservation[];
  readonly truncated: boolean;
}

/** 被静态证明或预算剪枝的分支。 */
export interface SymbolicPrunedBranch {
  readonly nodeId: number;
  readonly pathId: string;
  readonly visit: number | undefined;
  readonly taken: "true" | "false";
  readonly reason: "constant-test" | "infeasible-constraint";
  readonly constraints: PathConstraint[];
}

/** 符号执行结果。 */
export interface SymbolicResult {
  readonly cfg: FunctionCFG;
  readonly paths: SymbolicPath[];
  readonly prunedBranches: SymbolicPrunedBranch[];
  readonly infeasiblePaths: number;
  readonly truncated: boolean;
  readonly explorations: number;
  readonly limitations: string[];
  readonly complete: boolean;
  readonly state: AnalysisState;
  readonly sourceHash: string | null;
  readonly provenance: AnalysisProvenance;
}

interface RunState {
  id: string;
  nodeId: number;
  state: Map<string, SymbolicValue>;
  constraints: PathConstraint[];
  visits: Map<number, number>;
  returnValue: SymbolicValue | null;
  pending: {
    readonly kind: "return" | "throw";
    readonly returnValue: SymbolicValue | null;
  } | null;
  observations: SymbolicObservation[];
  branches: SymbolicBranch[];
  nodes: number[];
}

interface ChildPath {
  readonly nodeId: number;
  readonly constraints?: PathConstraint[];
  readonly taken?: "true" | "false";
}

interface RunOutcome {
  continuations: ChildPath[];
  pruned: SymbolicPrunedBranch[];
  infeasible: number;
  termination: SymbolicTermination | null;
  returnValue: SymbolicValue | null;
}

interface SymbolicRunContext extends SymbolicContext {
  seed: SymbolicSeed | null;
}

interface TracePath extends SymbolicPathLike {
  readonly parentPath?: TracePath | null;
  readonly key?: string | number | null;
}

const COMPARISON_KINDS: Readonly<
  Record<
    string,
    { readonly true: ConstraintKind; readonly false: ConstraintKind }
  >
> = Object.freeze({
  "===": { true: "eq", false: "neq" },
  "==": { true: "looseEq", false: "looseNeq" },
  "!==": { true: "neq", false: "eq" },
  "!=": { true: "looseNeq", false: "looseEq" },
  "<": { true: "lt", false: "gte" },
  "<=": { true: "lte", false: "gt" },
  ">": { true: "gt", false: "lte" },
  ">=": { true: "gte", false: "lt" },
});

const KIND_TEXT: Readonly<Record<string, string>> = Object.freeze({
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
 */
export function executeSymbolically(
  cfg: FunctionCFG | null | undefined,
  options: SymbolicOptions = {}
) {
  if (!cfg || !cfg.nodeById || typeof cfg.entry !== "number") {
    throw new TypeError("executeSymbolically() expects a FunctionCFG");
  }
  const budgetInput = options.budgets ?? {};
  const budgets: Required<SymbolicBudgets> = {
    maxPaths: positiveInteger(budgetInput.maxPaths, 64),
    maxSteps: positiveInteger(budgetInput.maxSteps, 5000),
    maxLoopIterations: positiveInteger(budgetInput.maxLoopIterations, 3),
  };
  const ctx: SymbolicRunContext = {
    ...ensureContext({}),
    seed: options.seed ?? null,
  };
  ctx.includeObservations = options.includeObservations !== false;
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
  const limitations = new Set<string>();
  const paths: SymbolicPath[] = [];
  const prunedBranches: SymbolicPrunedBranch[] = [];
  const seen = new Set<string>();
  let infeasiblePaths = 0;
  let finished = 0;
  let steps = 0;
  let truncated = false;
  let nextPathId = 0;
  const stack: RunState[] = [createRunState(cfg, ctx, `p${nextPathId++}`)];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      continue;
    }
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
      // 缺失节点说明 CFG / 建模有缺口，不能静默丢弃该路径。
      paths.push(toPath(current, "dead-end", null, true));
      finished++;
      truncated = true;
      limitations.add("missing-node");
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
      const child = children[0];
      if (!child) {
        continue;
      }
      current.nodeId = child.nodeId;
      if (child.constraints) {
        current.constraints = child.constraints;
      }
      if (child.taken) {
        current.branches = current.branches.concat({
          nodeId: node.id,
          taken: child.taken,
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
      const next = prepared[index];
      if (next) {
        stack.push(next);
      }
    }
  }
  if (ctx.sawCall) {
    limitations.add("unresolved-call");
  }
  if (ctx.sawImplicitEffect) {
    limitations.add("implicit-effect");
  }
  const hasTry = cfg.nodes.some(
    (node) =>
      node.kind === "try" || node.kind === "catch" || node.kind === "finally"
  );
  if (hasTry) {
    limitations.add("implicit-throw");
  }
  if (ctx.sawCall && ctx.capturedKeys.size > 0) {
    limitations.add("call-may-mutate-captured");
  }
  paths.sort((a, b) => pathOrdinal(a.id) - pathOrdinal(b.id));
  const indeterminate = paths.some((path) => path.feasibility === "unknown");
  if (indeterminate) {
    limitations.add("indeterminate-path");
  }
  const limitationsList = [...limitations].sort();
  const complete =
    !truncated &&
    !ctx.sawCall &&
    !ctx.sawImplicitEffect &&
    !hasTry &&
    !indeterminate;
  const sourceHash =
    typeof options.sourceHash === "string" && options.sourceHash.length > 0
      ? options.sourceHash
      : null;
  const provenance = provenanceOf({
    sourceHash,
    binding: sourceHash == null ? "not-applicable" : "bound",
    complete,
    truncated,
    limitations: limitationsList,
  });
  const result: SymbolicResult = {
    cfg,
    paths,
    prunedBranches,
    infeasiblePaths,
    truncated,
    explorations: steps,
    limitations: limitationsList,
    complete,
    state: provenance.state,
    sourceHash,
    provenance,
  };
  return result;
}

function expandNode(
  node: CFGNode,
  current: RunState,
  cfg: FunctionCFG,
  ctx: SymbolicRunContext
) {
  const outcome: RunOutcome = {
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
    case "finally":
    case "break":
    case "continue": {
      outcome.continuations = all();
      return outcome;
    }
    case "catch": {
      invalidateAllState(current.state, ctx);
      current.pending = null;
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
      const returnValue = evaluateReturn(node, current.state, ctx);
      const nonExit = edges.filter(
        (edge) => cfg.nodeById.get(edge.to)?.kind !== "exit"
      );
      if (nonExit.length > 0) {
        current.pending = { kind: "return", returnValue };
        outcome.continuations = nonExit.map((edge) => ({ nodeId: edge.to }));
        return outcome;
      }
      outcome.termination = "return";
      outcome.returnValue = returnValue;
      return outcome;
    }
    case "throw": {
      evaluateThrow(node, current.state, ctx);
      const nonExit = edges.filter(
        (edge) => cfg.nodeById.get(edge.to)?.kind !== "exit"
      );
      if (nonExit.length > 0) {
        const targets = nonExit.map((edge) => cfg.nodeById.get(edge.to)?.kind);
        current.pending = targets.includes("catch")
          ? null
          : { kind: "throw", returnValue: null };
        outcome.continuations = nonExit.map((edge) => ({
          nodeId: edge.to,
        }));
        return outcome;
      }
      outcome.termination = "throw";
      return outcome;
    }
    case "exit": {
      if (current.pending?.kind === "return") {
        outcome.termination = "return";
        outcome.returnValue = current.pending.returnValue;
      } else if (current.pending?.kind === "throw") {
        outcome.termination = "throw";
      } else {
        outcome.termination = "exit";
      }
      return outcome;
    }
    default: {
      outcome.continuations = all();
      return outcome;
    }
  }
}

function expandTest(
  node: CFGNode,
  current: RunState,
  cfg: FunctionCFG,
  ctx: SymbolicRunContext,
  outcome: RunOutcome
) {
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
    for (const _edge of prunedEdges) {
      outcome.pruned.push({
        nodeId: node.id,
        pathId: current.id,
        visit: current.visits.get(node.id),
        taken: truth === "true" ? "false" : "true",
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
  for (const direction of ["true", "false"] as const) {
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

function bindDeclaration(
  node: CFGNode,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicRunContext
) {
  if (!t.isVariableDeclaration(node.node)) {
    return;
  }
  const declarations = pathValues(toTracePath(node.path), "declarations");
  for (const declarator of declarations) {
    const init = pathValue(declarator, "init");
    const target = pathValue(declarator, "id");
    if (!init?.node) {
      // `var x;` 保留已有值；尚未绑定的 var 输入 undefined。
      if (node.node.kind === "var") {
        if (target?.node && t.isIdentifier(target.node)) {
          const key = bindingKeyOf(target, target.node.name, ctx);
          if (!state.has(key)) {
            state.set(key, constantValue(undefined));
          }
        }
      } else {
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
function bindPattern(
  patternPath: TracePath | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicRunContext,
  value: SymbolicValue | null = null
) {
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
    bindAssignmentPattern(patternPath, state, ctx, value);
    return;
  }
  if (t.isRestElement(pattern)) {
    bindPattern(pathValue(patternPath, "argument"), state, ctx, null);
    return;
  }
  if (t.isArrayPattern(pattern)) {
    bindArrayPattern(patternPath, state, ctx, value);
    return;
  }
  if (t.isObjectPattern(pattern)) {
    bindObjectPattern(patternPath, state, ctx, value);
  }
}

function bindAssignmentPattern(
  patternPath: TracePath,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicRunContext,
  current: SymbolicValue | null
) {
  const definitelyUndefined =
    current?.kind === "constant" && current.value === undefined;
  const definitelyDefined =
    current?.kind === "constant" && current.value !== undefined;
  // 默认值只在值为 undefined 时执行；当值不是确定的非 undefined 常量时，
  // 默认表达式可能执行（may-run），必须求值以记录调用 / 写入副作用。
  const right = pathValue(patternPath, "right");
  const fallback =
    !definitelyDefined && right?.node
      ? evaluateSymbolic(right, state, ctx)
      : null;
  if (!definitelyUndefined) {
    bindPattern(pathValue(patternPath, "left"), state, ctx, current);
    return;
  }
  bindPattern(pathValue(patternPath, "left"), state, ctx, fallback);
}

function bindArrayPattern(
  patternPath: TracePath,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicRunContext,
  value: SymbolicValue | null
) {
  recordImplicitEffect(state, ctx);
  const properties = isSafeSymbolicObject(value) ? value.properties : null;
  const elements = pathValues(patternPath, "elements");
  elements.forEach((element, index) => {
    if (!element?.node) {
      return;
    }
    const elementValue = properties?.[String(index)] ?? null;
    bindPattern(element, state, ctx, elementValue);
  });
}

function bindObjectPattern(
  patternPath: TracePath,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicRunContext,
  value: SymbolicValue | null
) {
  const properties = isSafeSymbolicObject(value) ? value.properties : null;
  if (!properties) {
    recordImplicitEffect(state, ctx);
  }
  for (const propertyPath of pathValues(patternPath, "properties")) {
    const property = propertyPath.node;
    if (!property) {
      continue;
    }
    if (t.isRestElement(property)) {
      bindPattern(pathValue(propertyPath, "argument"), state, ctx, null);
    } else if (t.isObjectProperty(property)) {
      bindObjectProperty(propertyPath, property, state, ctx, properties);
    }
  }
}

function bindObjectProperty(
  propertyPath: TracePath,
  property: t.ObjectProperty,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicRunContext,
  properties: Readonly<Record<string, SymbolicValue>> | null
) {
  if (property.computed) {
    const keyValue = evaluateSymbolic(
      pathValue(propertyPath, "key") ?? property.key,
      state,
      ctx
    );
    noteCoercionEffect(keyValue, state, ctx);
  }
  const name = staticPropertyKey(property);
  if (properties && (name == null || !Object.hasOwn(properties, name))) {
    recordImplicitEffect(state, ctx);
  }
  bindPattern(
    pathValue(propertyPath, "value"),
    state,
    ctx,
    name != null && properties && Object.hasOwn(properties, name)
      ? (properties[name] ?? null)
      : null
  );
}

function staticPropertyKey(property: t.ObjectProperty | null) {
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

function bindFunctionDeclaration(
  node: CFGNode,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicRunContext
) {
  if (!t.isFunctionDeclaration(node.node) || !node.node.id) {
    return;
  }
  const key = bindingKeyOf(
    pathValue(toTracePath(node.path), "id"),
    node.node.id.name,
    ctx
  );
  state.set(key, { kind: "object", objectKind: "function" });
}

function executeStatement(
  node: CFGNode,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicRunContext
) {
  if (t.isWithStatement(node.node)) {
    const objectPath = pathValue(toTracePath(node.path), "object");
    if (objectPath?.node) {
      evaluateSymbolic(objectPath, state, ctx);
    }
    recordImplicitEffect(state, ctx, true);
    return unknownValue("with");
  }
  if (t.isExpressionStatement(node.node)) {
    const expression = pathValue(toTracePath(node.path), "expression");
    return evaluateSymbolic(expression ?? node.node.expression, state, ctx);
  }
  if (t.isClassDeclaration(node.node) && node.node.id) {
    const key = bindingKeyOf(
      pathValue(toTracePath(node.path), "id"),
      node.node.id.name,
      ctx
    );
    state.set(key, { kind: "object", objectKind: "class" });
  }
  return evaluateAt(node, state, ctx);
}

function bindIteration(
  node: CFGNode,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicRunContext
) {
  const path = toTracePath(node.path);
  if (path) {
    const right = pathValue(path, "right");
    if (right?.node) {
      evaluateSymbolic(right, state, ctx);
    }
    recordImplicitEffect(state, ctx);
    bindIterationTarget(pathValue(path, "left"), state, ctx);
  }
}

function bindIterationTarget(
  left: TracePath | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicRunContext
) {
  if (left?.node && t.isVariableDeclaration(left.node)) {
    // `for (const x of xs)` 每次迭代都重新绑定声明变量；共享稳定符号会让
    // 后续迭代复用上一轮的路径约束并误剪可行分支。
    for (const declarator of pathValues(left, "declarations")) {
      bindPattern(pathValue(declarator, "id"), state, ctx, null);
    }

    return;
  }

  bindPattern(left, state, ctx);
}

function evaluateAt(
  node: CFGNode,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicRunContext
) {
  if (node.path) {
    return evaluateSymbolic(node.path, state, ctx);
  }
  return node.node
    ? evaluateSymbolic(node.node, state, ctx)
    : ({ kind: "unknown", reason: "missing-node" } satisfies SymbolicValue);
}

function evaluateReturn(
  node: CFGNode,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicRunContext
) {
  if (!t.isReturnStatement(node.node)) {
    return evaluateAt(node, state, ctx);
  }
  const argument = pathValue(toTracePath(node.path), "argument");
  return argument?.node
    ? evaluateSymbolic(argument, state, ctx)
    : constantValue(undefined);
}

function evaluateThrow(
  node: CFGNode,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicRunContext
) {
  const argument = pathValue(toTracePath(node.path), "argument");
  if (argument?.node) {
    evaluateSymbolic(argument, state, ctx);
  }
  recordObservation(ctx, { kind: "throw", nodeId: ctx.nodeId, target: null });
}

function createRunState(cfg: FunctionCFG, ctx: SymbolicRunContext, id: string) {
  const result: RunState = {
    id,
    nodeId: cfg.entry,
    state: seedSymbolicState(cfg, ctx, evaluateSymbolic),
    constraints: [],
    visits: new Map(),
    returnValue: null,
    pending: null,
    observations: [],
    branches: [],
    nodes: [],
  };
  return result;
}

function cloneRunState(state: RunState) {
  const result: RunState = {
    ...state,
    state: new Map(state.state),
    visits: new Map(state.visits),
    observations: [...state.observations],
    branches: [...state.branches],
  };
  return result;
}

function toPath(
  state: RunState,
  termination: SymbolicTermination,
  returnValue: SymbolicValue | null,
  truncated: boolean
) {
  const feasibility =
    state.constraints.length === 0 ? "sat" : isFeasible(state.constraints);
  const result: SymbolicPath = {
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
  return result;
}

function branchConstraint(
  nodeId: number,
  direction: "true" | "false",
  value: SymbolicValue,
  ctx: SymbolicRunContext
) {
  const positive = direction === "true";
  if (value.kind === "operator") {
    const mapping = COMPARISON_KINDS[value.operator];
    if (mapping && value.args.length === 2) {
      const [left, right] = value.args;
      if (!left || !right) {
        return makeConstraint(
          nodeId,
          positive ? "truthy" : "falsy",
          value,
          undefined,
          ctx
        );
      }
      const kind = positive ? mapping.true : mapping.false;
      if (isEqualityKind(kind)) {
        if (isTypeofString(left, right)) {
          return makeConstraint(nodeId, "typeof", left.args[0], right, ctx);
        }
        if (isTypeofString(right, left)) {
          return makeConstraint(nodeId, "typeof", right.args[0], left, ctx);
        }
      }
      if (!positive && isRelationalKind(mapping.true)) {
        // 关系比较的否定不能改写为反向关系：JS 中任何与 NaN 的关系比较都
        // 为 false，`!(x < 5)` 在 x 为 NaN 时成立，但 `x >= 5` 不成立。
        // 保留为“比较项为 falsy”的不透明约束，避免误剪 NaN 路径。
        return makeConstraint(nodeId, "falsy", value, undefined, ctx);
      }
      return makeConstraint(nodeId, kind, left, right, ctx);
    }
    if (value.operator === "!" && value.args.length === 1) {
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

function makeConstraint(
  nodeId: number,
  kind: ConstraintKind,
  left: SymbolicValue | undefined,
  right: SymbolicValue | undefined,
  ctx: SymbolicRunContext
) {
  if (!left) {
    return {
      id: `c${ctx.constraintCount++}`,
      nodeId,
      kind,
      left: { kind: "unknown", reason: "constraint-missing-left" },
      text: "unknown",
    } satisfies PathConstraint;
  }
  const constraint: PathConstraint = {
    id: `c${ctx.constraintCount++}`,
    nodeId,
    kind,
    left,
    ...(right ? { right } : {}),
  };
  const text = describeConstraint(constraint);
  return { ...constraint, text };
}

function describeConstraint(constraint: PathConstraint) {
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
  return `${left} ${KIND_TEXT[constraint.kind] ?? String(constraint.kind)} ${right}`;
}

type IsTypeofString = (
  value: SymbolicValue | undefined,
  expected: SymbolicValue | undefined
) => value is import("./symbolic-shared.js").SymbolicOperator;

// SAFETY: the predicate body checks every condition represented by IsTypeofString.
const isTypeofString = ((value, expected) =>
  Boolean(
    value?.kind === "operator" &&
    value.operator === "typeof" &&
    value.args.length === 1 &&
    isStringConstant(expected)
  )) as IsTypeofString;

function isSwitchTest(path: SymbolicPathLike | null) {
  const tracePath = toTracePath(path);
  if (!tracePath) {
    return false;
  }
  const parent = toTracePath(tracePath.parentPath ?? null);
  if (!parent?.node) {
    return false;
  }
  if (t.isSwitchStatement(parent.node) && tracePath.key === "discriminant") {
    return true;
  }
  return t.isSwitchCase(parent.node) && tracePath.key === "test";
}

function isStringConstant(value: SymbolicValue | undefined) {
  return Boolean(
    value && value.kind === "constant" && typeof value.value === "string"
  );
}

function isRelationalKind(kind: ConstraintKind) {
  return kind === "lt" || kind === "lte" || kind === "gt" || kind === "gte";
}

function isEqualityKind(kind: ConstraintKind) {
  return kind === "eq" || kind === "looseEq";
}

function constraintKey(constraint: PathConstraint) {
  return [
    constraint.nodeId ?? "",
    constraint.kind,
    symbolicFingerprint(constraint.left),
    symbolicFingerprint(constraint.right),
  ].join("|");
}

function dedupeConstraints(constraints: readonly PathConstraint[]) {
  const keys = new Set<string>();
  for (const constraint of constraints) {
    keys.add(constraintKey(constraint));
  }
  return [...keys].sort().join(";");
}

/** 绑定状态指纹：同一节点 + 同一约束但不同取值不能被去重。 */
function stateFingerprint(state: ReadonlyMap<string, SymbolicValue>) {
  const entries = [...state.entries()]
    .map(
      ([key, value]) => `${JSON.stringify(key)}=${symbolicFingerprint(value)}`
    )
    .sort();
  return entries.join("&");
}

function pathOrdinal(id: string) {
  const match = /^p(\d+)$/.exec(id);
  return match?.[1] ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

type ToTracePath = (path: SymbolicPathLike | null) => TracePath | null;

const toTracePath: ToTracePath = (path) => {
  if (!path) {
    return null;
  }
  // SAFETY: TracePath adds only optional NodePath metadata to SymbolicPathLike.
  return path as TracePath;
};

const pathValue = (path: TracePath | null, field: string) =>
  toTracePath(symbolicPathValue(path, field));

const pathValues = (path: TracePath | null, field: string) =>
  symbolicPathValues(path, field)
    .map((entry) => toTracePath(entry))
    .filter((entry): entry is TracePath => entry !== null);
