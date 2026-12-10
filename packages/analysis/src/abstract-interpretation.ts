import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { evaluateConstant } from "@cj/core/shared/constant-eval.js";

import {
  augmentGraph,
  feasibilityOf,
  hasRefinementEdges,
  transferRefinement,
} from "./abstract-refine.js";
import {
  bindingKeyFor,
  cloneState,
  collectPatternIdentifiers,
  createBottomState,
  createEntryState,
  exportState,
  isBottomState,
  joinStates,
  nodeContext,
  sameState,
  widenState,
} from "./abstract-state.js";
import type { AbstractState } from "./abstract-state.js";
import { abstractBinary, evalNode, numberRange } from "./abstract-value.js";
import { invalidateCapturedAndGlobals } from "./call-boundary.js";
import { abstractUnresolvedOf } from "./call-op.js";
import { isCallNode } from "./call-shape.js";
import type { CFGNode, FunctionCFG } from "./cfg.js";
import {
  UNKNOWN,
  intervalValue,
  joinValues,
  solveMonotone,
} from "./lattice.js";
import type { AbstractValue } from "./lattice.js";
import { isClassNode, isFunctionNode } from "./op-ast.js";
import type { BindingTable } from "./op-symbol.js";
import { createBindingTable, collectClosureWriteKeys } from "./references.js";
import type {
  createBindingTable as CreateBindingTable,
  ReferenceCall,
} from "./references.js";

type BindingTableLike = ReturnType<typeof CreateBindingTable>;
type Feasibility = "true" | "false" | "both" | "infeasible";

interface AbstractRunOptions {
  readonly table?: BindingTableLike;
  readonly references?: object | null;
  readonly maxIterations?: number;
  readonly widenAfter?: number;
  readonly capturedKeys?: ReadonlySet<string>;
}

interface AbstractFinding {
  readonly code: "constant-branch" | "infeasible-branch";
  readonly nodeId: number;
  readonly line: number | null;
  readonly truthiness: "true" | "false";
  readonly confidence: "high" | "medium";
  readonly message: string;
}

interface AbstractLimitation {
  readonly code: string;
  readonly message: string;
  readonly count?: number;
  readonly unresolved?: number;
  readonly total?: number;
  readonly maxIterations?: number;
}

/** 抽象解释的完整运行结果。 */
export interface AbstractInterpretationResult {
  readonly cfg: FunctionCFG;
  readonly states: Map<number, { before: AbstractState; after: AbstractState }>;
  readonly branchFeasibility: Map<number, Feasibility>;
  readonly findings: AbstractFinding[];
  readonly limitations: AbstractLimitation[];
  readonly complete: boolean;
  readonly converged: boolean;
  readonly iterations: number;
}

/**
 * 抽象解释：回答“每个绑定在程序点上可能取哪些抽象值”，以及
 * “某个测试在抽象状态下是否一定为真 / 假”。
 *
 * MECE 边界：不展开过程间摘要、不做 source→sink 污点、不枚举具体路径。
 * 状态是 `Map<bindingKey, AbstractValue>`；内部可达性标记由
 * `abstract-state.ts` 维护，对外返回的状态只保留绑定 key。
 *
 * 所有输出由 CFG 遍历顺序决定，可直接写入审计并被哈希。
 */

/**
 * 求表达式在给定抽象状态下的抽象值。绝不抛异常，不支持的形式返回 unknown。
 *
 * @param {import("@babel/types").Node | null} node
 * @param {Map<string, object>} state
 * @param {{ resolveKey?: (identifier: import("@babel/types").Identifier) => string | null }} [options]
 * @returns {object} AbstractValue
 */
export function evaluateAbstract(
  node: t.Node | null,
  state: AbstractState,
  options: {
    readonly resolveKey?: (identifier: t.Identifier) => string | null;
  } = {}
) {
  try {
    return evalNode(node, state, options);
  } catch {
    return UNKNOWN;
  }
}

/**
 * 在单张函数 CFG 上运行前向抽象解释。
 *
 * @param {object} cfg FunctionCFG
 * @param {{
 *   table?: ReturnType<typeof createBindingTable>,
 *   references?: object | null,
 *   maxIterations?: number,
 *   widenAfter?: number,
 * }} [options]
 * @returns {{
 *   cfg: object,
 *   states: Map<number, { before: Map<string, object>, after: Map<string, object> }>,
 *   branchFeasibility: Map<number, "true" | "false" | "both" | "infeasible">,
 *   findings: object[],
 *   limitations: object[],
 *   complete: boolean,
 *   converged: boolean,
 *   iterations: number,
 * }}
 */
export function runAbstractInterpretation(
  cfg: FunctionCFG,
  options: AbstractRunOptions = {}
) {
  if (!cfg?.nodes || !cfg.nodeById) {
    throw new TypeError("runAbstractInterpretation() expects a FunctionCFG");
  }

  const table = options.table ?? createBindingTable();
  // SAFETY: createBindingTable() and caller-supplied tables implement the shared BindingTable contract.
  const bindingTable = table as BindingTable;
  const references = options.references;
  const widenAfter = options.widenAfter ?? 3;
  const augmented = augmentGraph(cfg);

  const maxIterations =
    options.maxIterations ?? augmented.nodeIds.length * 20 + 100;

  const visits = new Map<number, number>();
  // 调用是不透明边界：被闭包写入的外层绑定在调用后可能改变。先算出这些
  // key，任何 Call/New/TaggedTemplate 之后把它们（以及未绑定全局）降级为
  // unknown，避免在调用前证明的常量被错误地沿用到调用后。
  const capturedKeys = new Set(options.capturedKeys ?? []);

  for (const key of collectClosureWriteKeys(cfg, (path, name) =>
    bindingKeyFor(path, name, bindingTable)
  )) {
    capturedKeys.add(key);
  }

  const runOptions = { ...options, capturedKeys };

  const transfer = (id: number, state: AbstractState) => {
    const count = (visits.get(id) ?? 0) + 1;
    visits.set(id, count);

    const refinement = augmented.synthetic.get(id);

    if (refinement) {
      return transferRefinement(
        refinement,
        state,
        cfg,
        bindingTable,
        runOptions
      );
    }

    if (id === cfg.entry) {
      return createEntryState();
    }

    if (isBottomState(state)) {
      return state;
    }

    const node = cfg.nodeById.get(id);

    if (!node) {
      return state;
    }

    const widened = count > widenAfter ? widenState(state) : state;

    return transferNode(node, widened, bindingTable, runOptions);
  };

  const solved = solveMonotone({
    nodeIds: augmented.nodeIds,
    successors: augmented.successors,
    predecessors: augmented.predecessors,
    entryState: createBottomState(),
    transfer,
    join: joinStates,
    equal: sameState,
    maxIterations,
  });

  const branchFeasibility = new Map<number, Feasibility>();

  for (const node of cfg.nodes) {
    if (!hasRefinementEdges(node, cfg)) {
      continue;
    }

    const before = solved.inStates.get(node.id) ?? createBottomState();
    branchFeasibility.set(
      node.id,
      feasibilityOf(node, before, bindingTable, runOptions)
    );
  }

  const hazards = detectHazards(cfg);
  const impreciseScope =
    hazards.dynamicCode || hazards.evalCalls > 0 || hazards.withStatements > 0;
  const findings: AbstractFinding[] = [];

  for (const node of cfg.nodes) {
    if (node.kind !== "test") {
      continue;
    }

    const truthiness = branchFeasibility.get(node.id);

    if (truthiness !== "true" && truthiness !== "false") {
      continue;
    }

    const literal = evaluateConstant(node.node).ok;

    if (!literal && impreciseScope) {
      continue;
    }

    findings.push({
      code: literal ? "constant-branch" : "infeasible-branch",
      nodeId: node.id,
      line: node.loc?.start?.line ?? null,
      truthiness,
      confidence: literal ? "high" : "medium",
      message: literal
        ? `literal test is always ${truthiness}; the other branch is unreachable`
        : `test is always ${truthiness} under the abstract state; the other branch is unreachable`,
    });
  }

  const limitations: AbstractLimitation[] = [];
  let complete = true;

  if (hazards.evalCalls > 0) {
    complete = false;
    limitations.push({
      code: "direct-eval",
      message: `${hazards.evalCalls} direct eval site(s) block precise analysis`,
      count: hazards.evalCalls,
    });
  }

  if (hazards.dynamicCode && hazards.evalCalls === 0) {
    complete = false;
    limitations.push({
      code: "dynamic-code",
      message: "eval / Function dynamic code blocks precise branch feasibility",
    });
  }

  if (hazards.withStatements > 0) {
    complete = false;
    limitations.push({
      code: "with-statement",
      message: `${hazards.withStatements} with statement(s) block precise analysis`,
      count: hazards.withStatements,
    });
  }

  if (hazards.tryStatements > 0) {
    complete = false;
    limitations.push({
      code: "implicit-throw",
      message: `${hazards.tryStatements} try statement(s) make exception sites imprecise`,
      count: hazards.tryStatements,
    });
  }

  const calls = countCalls(references);

  if (calls.total > 0 && calls.unresolved * 2 > calls.total) {
    complete = false;
    limitations.push({
      code: "unresolved-calls",
      message: `${calls.unresolved} of ${calls.total} call site(s) have unresolved callees`,
      unresolved: calls.unresolved,
      total: calls.total,
    });
  }

  if (!solved.converged) {
    complete = false;
    limitations.push({
      code: "budget-exhausted",
      message: `fixed point not reached within ${maxIterations} iterations`,
      maxIterations,
    });
  }

  const states = new Map<
    number,
    { before: AbstractState; after: AbstractState }
  >();

  for (const node of cfg.nodes) {
    states.set(node.id, {
      before: exportState(solved.inStates.get(node.id)),
      after: exportState(solved.outStates.get(node.id)),
    });
  }

  return {
    cfg,
    states,
    branchFeasibility,
    findings,
    limitations,
    complete,
    converged: solved.converged,
    iterations: solved.iterations,
  };
}

// ---------------------------------------------------------------------------
// CFG 节点传输函数
// ---------------------------------------------------------------------------

type RefinementContext = ReturnType<typeof nodeContext>;

function transferNode(
  node: CFGNode,
  state: AbstractState,
  table: BindingTable,
  options: AbstractRunOptions
) {
  switch (node.kind) {
    case "declaration": {
      return transferDeclaration(node, state, table, options);
    }

    case "statement":
    case "update":
    case "test": {
      return transferStatement(node, state, table, options);
    }

    case "iteration": {
      return transferIteration(node, state, table, options);
    }

    case "catch": {
      return transferCatch(node, state, table, options);
    }

    default: {
      return state;
    }
  }
}

function transferDeclaration(
  node: CFGNode,
  state: AbstractState,
  table: BindingTable,
  options: AbstractRunOptions
) {
  let out = cloneState(state);
  const { path } = node;

  if (!path || !t.isVariableDeclaration(node.node)) {
    return out;
  }

  const context = nodeContext(node, table, options);

  // SAFETY: the VariableDeclaration guard above establishes the matching NodePath shape.
  const declarationPath = path as NodePath<t.VariableDeclaration>;

  for (const declaratorPath of declarationPath.get("declarations")) {
    const declarator = declaratorPath.node;

    if (!declarator.init) {
      // 未初始化声明在建模中视为 unknown（保持既有抽象约定）。`var x;` 的
      // 重新声明不覆盖已有值：`var x = 1; var x;` 仍是 1。
      for (const name of collectPatternIdentifiers(declarator.id)) {
        const key = bindingKeyFor(path, name, table);

        if (node.node.kind === "var" && out.has(key)) {
          continue;
        }

        out.set(key, UNKNOWN);
      }

      continue;
    }

    // 初始化器可能含赋值 / 调用副作用，必须先应用再求值。
    out = applyExpressionEffects(declarator.init, out, context);
    const value = evalNode(declarator.init, out, context);

    if (t.isIdentifier(declarator.id)) {
      out.set(
        bindingKeyFor(path, declarator.id.name, table),
        normalizeValue(value)
      );
    } else {
      for (const name of collectPatternIdentifiers(declarator.id)) {
        out.set(bindingKeyFor(path, name, table), UNKNOWN);
      }
    }
  }

  return out;
}

function transferStatement(
  node: CFGNode,
  state: AbstractState,
  table: BindingTable,
  options: AbstractRunOptions
) {
  const context = nodeContext(node, table, options);

  return applyExpressionEffects(node.node, cloneState(state), context);
}

function transferIteration(
  node: CFGNode,
  state: AbstractState,
  table: BindingTable,
  options: AbstractRunOptions
) {
  const out = cloneState(state);
  const statement = node.node;

  if (!statement) {
    return out;
  }

  if (!t.isForInStatement(statement) && !t.isForOfStatement(statement)) {
    return out;
  }

  const context = nodeContext(node, table, options);

  if (t.isVariableDeclaration(statement.left)) {
    for (const declarator of statement.left.declarations) {
      for (const name of collectPatternIdentifiers(declarator.id)) {
        out.set(context.keyFor(name), UNKNOWN);
      }
    }
  } else {
    for (const name of collectPatternIdentifiers(statement.left)) {
      out.set(context.keyFor(name), UNKNOWN);
    }
  }

  return applyExpressionEffects(statement.right, out, context);
}

function transferCatch(
  node: CFGNode,
  state: AbstractState,
  table: BindingTable,
  options: AbstractRunOptions
) {
  const out = cloneState(state);
  const handler = node.node;

  // catch 可能在任何一条 try 语句之后进入；静态上不知道具体抛点，因此
  // 所有已有绑定都降级为 unknown（过近似），避免用不可达的 try 前状态。
  for (const key of out.keys()) {
    if (typeof key === "string") {
      out.set(key, UNKNOWN);
    }
  }

  if (!t.isCatchClause(handler) || !handler.param) {
    return out;
  }

  const context = nodeContext(node, table, options);

  for (const name of collectPatternIdentifiers(handler.param)) {
    out.set(context.keyFor(name), UNKNOWN);
  }

  return out;
}

function normalizeValue(value: AbstractValue) {
  return value?.kind === "bottom" ? UNKNOWN : value;
}

// ---------------------------------------------------------------------------
// 表达式副作用（赋值 / 更新 / 调用）
// ---------------------------------------------------------------------------

function applyExpressionEffects(
  node: t.Node | null | undefined,
  state: AbstractState,
  context: RefinementContext
): AbstractState {
  if (!node) {
    return state;
  }

  if (isFunctionNode(node) || isClassNode(node)) {
    return state;
  }

  if (isCallNode(node)) {
    let next = applyExpressionEffects(node.callee, state, context);

    for (const argument of node.arguments ?? []) {
      next = applyExpressionEffects(argument, next, context);
    }

    return invalidateCapturedAndGlobals(next, {
      capturedKeys: context.capturedKeys ?? undefined,
    });
  }

  switch (node.type) {
    case "AssignmentExpression": {
      return applyAssignmentEffects(node, state, context);
    }

    case "UpdateExpression": {
      return applyUpdateEffects(node, state, context);
    }

    case "LogicalExpression": {
      // 右侧可能不执行：对左右两种状态取 join（弱更新），不能把右侧的强
      // 赋值无条件写入 `c && (x = 5)`。
      const leftState = applyExpressionEffects(
        node.left,
        cloneState(state),
        context
      );

      const rightState = applyExpressionEffects(
        node.right,
        cloneState(leftState),
        context
      );

      return joinStates(leftState, rightState);
    }

    case "ConditionalExpression": {
      const testState = applyExpressionEffects(
        node.test,
        cloneState(state),
        context
      );

      const consequent = applyExpressionEffects(
        node.consequent,
        cloneState(testState),
        context
      );

      const alternate = applyExpressionEffects(
        node.alternate,
        cloneState(testState),
        context
      );

      return joinStates(consequent, alternate);
    }

    case "TaggedTemplateExpression": {
      let next = applyExpressionEffects(node.tag, state, context);
      next = applyExpressionEffects(node.quasi, next, context);

      return invalidateCapturedAndGlobals(next, {
        capturedKeys: context.capturedKeys ?? undefined,
      });
    }

    default: {
      let next = state;

      for (const key of t.VISITOR_KEYS[node.type] ?? []) {
        const child = Reflect.get(node, key);

        if (Array.isArray(child)) {
          for (const item of child) {
            if (t.isNode(item)) {
              next = applyExpressionEffects(item, next, context);
            }
          }
        } else if (t.isNode(child)) {
          next = applyExpressionEffects(child, next, context);
        }
      }

      return next;
    }
  }
}

function applyAssignmentEffects(
  node: t.AssignmentExpression,
  state: AbstractState,
  context: RefinementContext
) {
  const next = applyExpressionEffects(node.right, state, context);
  const value = evalNode(node.right, next, context);
  const { left } = node;

  if (t.isIdentifier(left)) {
    const key = context.keyFor(left.name);
    const out = cloneState(next);

    if (node.operator === "=") {
      out.set(key, normalizeValue(value));

      return out;
    }

    const previous = lookupPrevious(next, key);

    const computed = abstractBinary(
      node.operator.slice(0, -1),
      previous,
      value
    );

    out.set(key, joinValues(previous, computed));

    return out;
  }

  if (t.isPattern(left)) {
    const out = cloneState(next);

    for (const name of collectPatternIdentifiers(left)) {
      out.set(context.keyFor(name), UNKNOWN);
    }

    return out;
  }

  return applyExpressionEffects(left, next, context);
}

function lookupPrevious(state: AbstractState, key: string) {
  return state.get(key) ?? UNKNOWN;
}

function applyUpdateEffects(
  node: t.UpdateExpression,
  state: AbstractState,
  context: RefinementContext
) {
  if (t.isIdentifier(node.argument)) {
    const key = context.keyFor(node.argument.name);
    const out = cloneState(state);
    out.set(key, updateBindingValue(lookupPrevious(state, key), node.operator));

    return out;
  }

  return applyExpressionEffects(node.argument, state, context);
}

function updateBindingValue(value: AbstractValue, operator: string) {
  const range = numberRange(value);

  if (!range) {
    return UNKNOWN;
  }

  const delta = operator === "++" ? 1 : -1;

  // 保守：更新后的值与更新前的值一起 join，避免声称过窄的常量。
  return joinValues(intervalValue(range.min + delta, range.max + delta), value);
}

// ---------------------------------------------------------------------------
// 限制条件检测
// ---------------------------------------------------------------------------

function detectHazards(cfg: FunctionCFG) {
  let evalCalls = 0;
  let withStatements = 0;
  let tryStatements = 0;
  let dynamicCode = false;
  const root = cfg.path?.node;

  if (!root) {
    return { evalCalls, withStatements, tryStatements, dynamicCode };
  }

  walk(root, true);

  return { evalCalls, withStatements, tryStatements, dynamicCode };

  function walk(node: t.Node | null | undefined, isRoot: boolean): void {
    if (!node || typeof node.type !== "string") {
      return;
    }

    if (!isRoot && (isFunctionNode(node) || isClassNode(node))) {
      return;
    }

    if (
      (node.type === "Identifier" &&
        (node.name === "eval" || node.name === "Function")) ||
      (node.type === "MemberExpression" &&
        !node.computed &&
        node.property?.type === "Identifier" &&
        (node.property.name === "eval" || node.property.name === "Function")) ||
      (node.type === "MemberExpression" &&
        node.computed &&
        node.property?.type === "StringLiteral" &&
        (node.property.value === "eval" || node.property.value === "Function"))
    ) {
      dynamicCode = true;
    }

    if (
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      node.callee.name === "eval"
    ) {
      evalCalls++;
    }

    if (node.type === "WithStatement") {
      withStatements++;
    }

    if (node.type === "TryStatement") {
      tryStatements++;
    }

    for (const key of t.VISITOR_KEYS[node.type] ?? []) {
      const child = Reflect.get(node, key);

      if (Array.isArray(child)) {
        for (const item of child) {
          walk(item, false);
        }
      } else if (child) {
        walk(child, false);
      }
    }
  }
}

function countCalls(
  references: { readonly calls?: readonly ReferenceCall[] } | null | undefined
) {
  const calls = references?.calls ?? [];
  let unresolved = 0;

  for (const call of calls) {
    if (abstractUnresolvedOf(call)) {
      unresolved++;
    }
  }

  return { total: calls.length, unresolved };
}
