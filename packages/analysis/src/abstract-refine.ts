import type * as t from "@babel/types";
import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";

import {
  cloneState,
  createBottomState,
  isBottomState,
  lookupRaw,
  nodeContext,
} from "./abstract-state.js";
import type { AbstractState } from "./abstract-state.js";
import { evalNode } from "./abstract-value.js";
import type { CFGEdge, CFGNode, FunctionCFG } from "./cfg.js";
import {
  TRUTHY,
  FALSY,
  constantValue,
  abstractTruthiness,
  constantOf,
  intersectRange,
} from "./lattice.js";
import type { AbstractValue } from "./lattice.js";
import type { BindingTable } from "./op-symbol.js";

interface Refinement {
  readonly testId: number;
  readonly polarity: boolean;
  readonly targetId: number;
}

interface AugmentedGraph {
  readonly successors: Map<
    number,
    { readonly to: number; readonly kind: string }[]
  >;
  readonly predecessors: Map<
    number,
    { readonly from: number; readonly kind: string }[]
  >;
  readonly synthetic: Map<number, Refinement>;
  readonly nodeIds: number[];
}

type RefinementContext = ReturnType<typeof nodeContext>;

/**
 * 分支层：把测试的真假精化为后继状态，并记录可行性。
 *
 * 可行性裁剪通过 CFG 增广图实现：每条可精化边插入一个合成节点，合成节点
 * 在不可行时输出 bottom 状态，从而让该分支仍被分析（可达性可报告），
 * 但不会污染其它路径。
 */

const COMPARISON_OPERATORS = new Set(["<", "<=", ">", ">=", "===", "!=="]);

const MIRRORED_OPERATORS = {
  "<": ">",
  "<=": ">=",
  ">": "<",
  ">=": "<=",
  "===": "===",
  "!==": "!==",
} satisfies Readonly<Record<string, string>>;

/** 在 CFG 的可精化边上插入合成节点，供分支可行性裁剪使用。 */
export function augmentGraph(cfg: FunctionCFG) {
  let nextSynthetic =
    cfg.nodes.reduce((max, node) => Math.max(max, node.id), -1) + 1;

  const synthetic = new Map<number, Refinement>();
  const successors = new Map<
    number,
    { readonly to: number; readonly kind: string }[]
  >();
  const predecessors = new Map<
    number,
    { readonly from: number; readonly kind: string }[]
  >();

  for (const node of cfg.nodes) {
    successors.set(node.id, []);
    predecessors.set(node.id, []);
  }

  for (const edge of cfg.edges) {
    const node = cfg.nodeById.get(edge.from);

    if (isRefinableEdge(node, edge)) {
      const id = nextSynthetic++;
      synthetic.set(id, {
        testId: edge.from,
        polarity: edge.kind !== "false",
        targetId: edge.to,
      });
      pushAdjacency(successors, edge.from, { to: id, kind: edge.kind });
      predecessors.set(id, [{ from: edge.from, kind: edge.kind }]);
      successors.set(id, [{ to: edge.to, kind: edge.kind }]);
      pushAdjacency(predecessors, edge.to, { from: id, kind: edge.kind });
    } else {
      pushAdjacency(successors, edge.from, { to: edge.to, kind: edge.kind });
      pushAdjacency(predecessors, edge.to, {
        from: edge.from,
        kind: edge.kind,
      });
    }
  }

  const nodeIds = [...cfg.nodes.map((node) => node.id), ...synthetic.keys()];

  return {
    successors,
    predecessors,
    synthetic,
    nodeIds,
  } satisfies AugmentedGraph;
}

function pushAdjacency<T>(map: Map<number, T[]>, key: number, value: T) {
  const list = map.get(key);

  if (!list) {
    throw new TypeError(`missing adjacency bucket ${key}`);
  }

  list.push(value);
}

/** 测试节点的 true / false 边是否可按真值语义精化（switch case 除外）。 */
export function isRefinableEdge(
  node: CFGNode | null | undefined,
  edge: CFGEdge
) {
  if (!node || node.kind !== "test") {
    return false;
  }

  // switch 的 case 值不是 boolean 谓词：`case 0:` 的 0 是 falsy，但匹配语义
  // 是 `discriminant === 0`。按 truthiness 精化会错误剪掉 case 体。
  if (isSwitchCaseTest(node)) {
    return false;
  }

  return edge.kind === "true" || edge.kind === "false";
}

function isSwitchCaseTest(node: CFGNode) {
  return node.path?.parentPath?.isSwitchCase?.() === true;
}

/** 节点是否至少有一条可精化出边。 */
export function hasRefinementEdges(node: CFGNode, cfg: FunctionCFG) {
  return (cfg.successors.get(node.id) ?? []).some((edge) =>
    isRefinableEdge(node, edge)
  );
}

/** 依据测试结果计算合成节点的后继状态；不可行时返回 bottom。 */
export function transferRefinement(
  refinement: Refinement,
  state: AbstractState,
  cfg: FunctionCFG,
  table: BindingTable,
  options?: Parameters<typeof nodeContext>[2]
) {
  if (isBottomState(state)) {
    return state;
  }

  const testNode = cfg.nodeById.get(refinement.testId);

  if (!testNode?.node) {
    return state;
  }

  const context = nodeContext(testNode, table, options);
  const value = evalNode(testNode.node, state, context);

  if (value.kind === "bottom") {
    return createBottomState();
  }

  const truth = abstractTruthiness(value);

  if (
    truth !== "unknown" &&
    truth !== (refinement.polarity ? "true" : "false")
  ) {
    return createBottomState();
  }

  return refineState(testNode.node, refinement.polarity, state, value, context);
}

function refineState(
  expression: t.Node | null | undefined,
  polarity: boolean,
  state: AbstractState,
  value: AbstractValue,
  context: RefinementContext
): AbstractState {
  if (!expression) {
    return state;
  }

  if (expression.type === "ParenthesizedExpression") {
    return refineState(expression.expression, polarity, state, value, context);
  }

  if (expression.type === "UnaryExpression" && expression.operator === "!") {
    const inner = evalNode(expression.argument, state, context);

    return refineState(expression.argument, !polarity, state, inner, context);
  }

  if (expression.type === "Identifier") {
    return refineIdentifier(expression, polarity, state, value, context);
  }

  if (expression.type === "LogicalExpression") {
    return refineLogical(expression, polarity, state, context);
  }

  if (expression.type === "BinaryExpression") {
    return refineComparison(expression, polarity, state, context);
  }

  return state;
}

function refineIdentifier(
  identifier: t.Identifier,
  polarity: boolean,
  state: AbstractState,
  value: AbstractValue,
  context: RefinementContext
) {
  const key = context.resolveKey(identifier);

  if (key == null || key.startsWith("global:")) {
    return state;
  }

  const refined = polarity ? truthyValue(value) : falsyValue(value);

  if (refined === value) {
    return state;
  }

  const out = cloneState(state);
  out.set(key, refined);

  return out;
}

function truthyValue(value: AbstractValue) {
  switch (value?.kind) {
    case "constant":
    case "truthy":
    case "object": {
      return value;
    }

    case "interval": {
      if (value.min > 0 || value.max < 0) {
        return value;
      }
      return TRUTHY;
    }

    case "string": {
      return value.prefix.length > 0 ? value : TRUTHY;
    }

    default: {
      return TRUTHY;
    }
  }
}

function falsyValue(value: AbstractValue) {
  switch (value?.kind) {
    case "constant":
    case "falsy":
    case "nullish": {
      return value;
    }

    case "interval": {
      if (value.min > 0 || value.max < 0) {
        return value;
      }
      return FALSY;
    }

    case "string": {
      return value.prefix.length > 0 ? value : FALSY;
    }

    default: {
      return FALSY;
    }
  }
}

function refineLogical(
  expression: t.LogicalExpression,
  polarity: boolean,
  state: AbstractState,
  context: RefinementContext
) {
  if (expression.operator === "&&" && polarity) {
    const leftValue = evalNode(expression.left, state, context);

    const afterLeft = refineState(
      expression.left,
      true,
      state,
      leftValue,
      context
    );

    if (isBottomState(afterLeft)) {
      return afterLeft;
    }

    const rightValue = evalNode(expression.right, afterLeft, context);

    return refineState(expression.right, true, afterLeft, rightValue, context);
  }

  if (expression.operator === "||" && !polarity) {
    const leftValue = evalNode(expression.left, state, context);

    const afterLeft = refineState(
      expression.left,
      false,
      state,
      leftValue,
      context
    );

    if (isBottomState(afterLeft)) {
      return afterLeft;
    }

    const rightValue = evalNode(expression.right, afterLeft, context);

    return refineState(expression.right, false, afterLeft, rightValue, context);
  }

  return state;
}

function refineComparison(
  expression: t.BinaryExpression,
  polarity: boolean,
  state: AbstractState,
  context: RefinementContext
) {
  const { operator } = expression;

  if (!COMPARISON_OPERATORS.has(operator)) {
    return state;
  }

  const leftValue = evalNode(expression.left, state, context);
  const rightValue = evalNode(expression.right, state, context);
  const leftConstant = constantOf(leftValue);
  const rightConstant = constantOf(rightValue);

  let identifier: t.Identifier | null = null;
  let constant: PrimitiveConstant;
  let effective: string = operator;

  if (expression.left.type === "Identifier" && rightConstant.ok) {
    identifier = expression.left;
    constant = rightConstant.value;
  } else if (expression.right.type === "Identifier" && leftConstant.ok) {
    identifier = expression.right;
    constant = leftConstant.value;
    // SAFETY: mirroring preserves the original comparison operator string.
    effective =
      (Reflect.get(MIRRORED_OPERATORS, operator) as string | undefined) ??
      operator;
  } else {
    return state;
  }

  const key = context.resolveKey(identifier);

  if (key == null || key.startsWith("global:")) {
    return state;
  }

  const current = lookupRaw(state, key);

  if (effective === "===" || effective === "!==") {
    return refineEquality(key, effective, polarity, constant, current, state);
  }

  if (typeof constant !== "number" || !isNumericAbstract(current)) {
    return state;
  }

  const bounds = numericBounds(effective, polarity, constant);

  if (!bounds) {
    return state;
  }

  const narrowed = intersectRange(current, bounds.min, bounds.max);

  if (narrowed == null) {
    return createBottomState();
  }

  const out = cloneState(state);
  out.set(key, narrowed);

  return out;
}

function isNumericAbstract(value: AbstractValue | null | undefined) {
  return (
    value?.kind === "interval" ||
    value?.kind === "unknown" ||
    (value?.kind === "constant" && typeof value.value === "number")
  );
}

function numericBounds(operator: string, polarity: boolean, constant: number) {
  if (typeof constant !== "number" || Number.isNaN(constant)) {
    return null;
  }

  switch (operator) {
    case ">":
    case ">=": {
      return polarity
        ? { min: constant, max: Infinity }
        : { min: -Infinity, max: constant };
    }

    case "<":
    case "<=": {
      return polarity
        ? { min: -Infinity, max: constant }
        : { min: constant, max: Infinity };
    }

    default: {
      return null;
    }
  }
}

function refineEquality(
  key: string,
  operator: string,
  polarity: boolean,
  constant: PrimitiveConstant,
  current: AbstractValue,
  state: AbstractState
) {
  const positive = operator === "===" ? polarity : !polarity;

  if (!positive) {
    return state;
  }

  if (!constantCanInhabit(current, constant)) {
    return createBottomState();
  }

  if (typeof constant === "number" && current.kind === "interval") {
    if (constant < current.min || constant > current.max) {
      return createBottomState();
    }
  }

  if (
    typeof constant === "string" &&
    current.kind === "string" &&
    !constant.startsWith(current.prefix)
  ) {
    return createBottomState();
  }

  if (current.kind === "constant" && !(current.value === constant)) {
    return createBottomState();
  }

  const out = cloneState(state);
  out.set(key, constantValue(constant));

  return out;
}

/**
 * `x === constant` 只在常量能落在 `current` 的抽象值域内时才可精化。
 * `object` 不可能等于任何原始常量，`truthy`/`falsy`/`nullish` 各自排除
 * 不相容的 truthiness / nullability。NaN 使 `x === NaN` 永假。
 */
function constantCanInhabit(
  current: AbstractValue | undefined,
  constant: PrimitiveConstant
) {
  if (!current) {
    return true;
  }

  if (typeof constant === "number" && Number.isNaN(constant)) {
    return false;
  }

  switch (current.kind) {
    case "bottom":
    case "unknown": {
      return true;
    }

    case "constant": {
      return current.value === constant;
    }

    case "interval": {
      return (
        typeof constant === "number" &&
        constant >= current.min &&
        constant <= current.max
      );
    }

    case "string": {
      return (
        typeof constant === "string" && constant.startsWith(current.prefix)
      );
    }

    case "truthy": {
      return Boolean(constant) === true;
    }

    case "falsy": {
      return Boolean(constant) === false;
    }

    case "nullish": {
      return constant === null || constant === undefined;
    }

    case "object": {
      return false;
    }

    default: {
      return true;
    }
  }
}

/** 判断节点在当前状态下的可行性：infeasible / true / false / both。 */
export function feasibilityOf(
  node: CFGNode,
  state: AbstractState,
  table: BindingTable,
  options?: Parameters<typeof nodeContext>[2]
) {
  if (isBottomState(state)) {
    return "infeasible";
  }

  const context = nodeContext(node, table, options);
  const value = evalNode(node.node, state, context);

  if (value.kind === "bottom") {
    return "infeasible";
  }

  const truth = abstractTruthiness(value);

  return truth === "unknown" ? "both" : truth;
}
