import * as t from "@babel/types";
import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";

import {
  cloneState,
  collectPatternIdentifiers,
  createBottomState,
  degradeAllBindings,
  isBottomState,
  joinStates,
  lookupRaw,
  nodeContext,
} from "./abstract-state.js";
import type { AbstractState } from "./abstract-state.js";
import {
  abstractBinary,
  evalNode,
  isDefinitelyNonNullish,
  isDefinitelyNullish,
  numberRange,
  refineIdentifier,
  refinementOperandIsPure,
} from "./abstract-value.js";
import type { RefineContext } from "./abstract-value.js";
import { invalidateCapturedAndGlobals } from "./call-boundary.js";
import { isCallNode, targetNameOf } from "./call-shape.js";
import type { CFGEdge, CFGNode, FunctionCFG } from "./cfg.js";
import {
  UNKNOWN,
  constantValue,
  intervalValue,
  abstractTruthiness,
  constantOf,
  intersectRange,
  mayRunUserCodeOnCoercion,
} from "./lattice.js";
import type { AbstractValue } from "./lattice.js";
import { isClassNode, isFunctionNode } from "./op-ast.js";
import type { BindingTable } from "./op-symbol.js";

interface AbstractEvalOptions {
  readonly resolveKey?: (identifier: t.Identifier) => string | null;
  readonly capturedKeys?: ReadonlySet<string> | null;
  readonly keyFor?: (name: string) => string;
}

type StateTransfer = (
  node: t.Node | null | undefined,
  state: AbstractState,
  options?: AbstractEvalOptions
) => AbstractState;

function safeInterval(min: number, max: number) {
  return Number.isNaN(min) || Number.isNaN(max)
    ? UNKNOWN
    : intervalValue(min, max);
}

function normalizeStored(value: AbstractValue) {
  return value.kind === "bottom" ? UNKNOWN : value;
}

function capture(options?: AbstractEvalOptions) {
  return { capturedKeys: options?.capturedKeys ?? undefined };
}
function dynamicCalleeOf(node: t.Node | null | undefined) {
  if (!node) return null;
  if (t.isSequenceExpression(node))
    return dynamicCalleeOf(node.expressions.at(-1));
  if (t.isParenthesizedExpression(node))
    return dynamicCalleeOf(node.expression);
  const name = targetNameOf(node);
  if (!name) return null;
  if (name.endsWith(".eval")) return "eval";
  if (name.endsWith(".Function")) return "Function";
  return name;
}
function writeKey(
  target: t.Identifier | string,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  const name = typeof target === "string" ? target : target.name;
  const resolved =
    typeof target === "string"
      ? options?.keyFor?.(name)
      : options?.resolveKey?.(target);
  if (resolved != null) {
    return resolved;
  }
  const globalKey = `global:${name}`;
  return state.has(globalKey) ? globalKey : name;
}

/**
 * 按求值顺序应用表达式里的状态副作用：赋值 / 更新 / 调用边界失效。
 * 遇到条件执行时对两分支状态做 join。
 */
export const applyExpressionEffects: StateTransfer = (node, state, options) => {
  if (!node) {
    return state;
  }
  if (isClassNode(node)) {
    return applyClassEffects(node, state, options);
  }
  if (isFunctionNode(node)) {
    // 对象方法字面量在创建时会求值计算键；方法体本身不执行。
    if (node.type === "ObjectMethod" && node.computed) {
      const prior = state;
      const next = applyExpressionEffects(node.key, state, options);

      return afterCoercion(node.key, prior, next, options);
    }

    return state;
  }
  if (isCallNode(node)) {
    let next = applyExpressionEffects(node.callee, state, options);
    const calleeState = next;
    for (const argument of node.arguments ?? []) {
      next = applyExpressionEffects(argument, next, options);
    }
    const after = invalidateCapturedAndGlobals(next, capture(options));
    const dynamic = dynamicCalleeOf(node.callee);
    const result =
      node.type === "OptionalCallExpression"
        ? joinStates(calleeState, after)
        : after;

    return dynamic === "eval" || dynamic === "Function"
      ? degradeAllBindings(result)
      : result;
  }
  switch (node.type) {
    case "WithStatement": {
      return degradeAllBindings(state);
    }
    case "AssignmentExpression": {
      return applyAssignmentEffects(node, state, options);
    }
    case "UpdateExpression": {
      return applyUpdateEffects(node, state, options);
    }
    case "BinaryExpression": {
      return applyBinaryEffects(node, state, options);
    }
    case "TemplateLiteral": {
      return applyTemplateEffects(node, state, options);
    }
    case "ObjectExpression": {
      return applyObjectEffects(node, state, options);
    }
    case "LogicalExpression": {
      return applyLogicalEffects(node, state, options);
    }
    case "ConditionalExpression": {
      return applyConditionalEffects(node, state, options);
    }
    case "TaggedTemplateExpression": {
      let next = applyExpressionEffects(node.tag, state, options);
      next = applyExpressionEffects(node.quasi, next, options);
      return invalidateCapturedAndGlobals(next, capture(options));
    }
    case "MemberExpression":
    case "OptionalMemberExpression": {
      let next = applyExpressionEffects(node.object, state, options);
      const objectState = next;
      if (node.computed) {
        next = applyExpressionEffects(node.property, next, options);
      }
      const after = invalidateCapturedAndGlobals(next, capture(options));
      return node.type === "OptionalMemberExpression"
        ? joinStates(objectState, after)
        : after;
    }
    case "UnaryExpression": {
      const prior = state;
      const next = applyExpressionEffects(node.argument, state, options);
      if (node.operator === "delete") {
        return invalidateCapturedAndGlobals(next, capture(options));
      }
      return (node.operator === "+" ||
        node.operator === "-" ||
        node.operator === "~") &&
        mayRunCoercion(node.argument, prior, options)
        ? invalidateCapturedAndGlobals(next, capture(options))
        : next;
    }
    case "AwaitExpression":
    case "YieldExpression": {
      // await / yield 会让出执行权：thenable getter、生成器消费者或异步
      // 回调都可能改写被闭包捕获的绑定或全局。
      const next = applyExpressionEffects(node.argument, state, options);
      return invalidateCapturedAndGlobals(next, capture(options));
    }
    case "SpreadElement": {
      // 展开数组/对象会调用迭代器或属性 getter。
      const next = applyExpressionEffects(node.argument, state, options);
      return invalidateCapturedAndGlobals(next, capture(options));
    }
    case "Identifier":
    case "ThisExpression":
    case "MetaProperty": {
      return state;
    }
    default: {
      let next = state;
      for (const key of t.VISITOR_KEYS[node.type] ?? []) {
        const child = Reflect.get(node, key);
        if (Array.isArray(child)) {
          for (const item of child) {
            if (t.isNode(item)) {
              next = applyExpressionEffects(item, next, options);
            }
          }
        } else if (t.isNode(child)) {
          next = applyExpressionEffects(child, next, options);
        }
      }
      return next;
    }
  }
};

function applyBinaryEffects(
  node: t.BinaryExpression,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  const leftMayCoerce = mayRunCoercion(node.left, state, options);
  let next = applyExpressionEffects(node.left, state, options);
  const rightMayCoerce = mayRunCoercion(node.right, next, options);
  next = applyExpressionEffects(node.right, next, options);
  if (node.operator === "===" || node.operator === "!==") {
    return next;
  }
  return leftMayCoerce || rightMayCoerce
    ? invalidateCapturedAndGlobals(next, capture(options))
    : next;
}

function afterCoercion(
  node: t.Node | null | undefined,
  prior: AbstractState,
  next: AbstractState,
  options?: AbstractEvalOptions
) {
  return mayRunCoercion(node, prior, options)
    ? invalidateCapturedAndGlobals(next, capture(options))
    : next;
}

function applyTemplateEffects(
  node: t.TemplateLiteral,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  let next = state;
  for (const expression of node.expressions) {
    const prior = next;
    next = afterCoercion(
      expression,
      prior,
      applyExpressionEffects(expression, next, options),
      options
    );
  }
  return next;
}

function applyObjectEffects(
  node: t.ObjectExpression,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  let next = state;
  for (const property of node.properties) {
    if (t.isSpreadElement(property)) {
      next = applyExpressionEffects(property, next, options);
      continue;
    }
    if (property.computed) {
      const prior = next;
      next = afterCoercion(
        property.key,
        prior,
        applyExpressionEffects(property.key, next, options),
        options
      );
    }
    if (t.isObjectProperty(property)) {
      next = applyExpressionEffects(property.value, next, options);
    }
  }
  return next;
}

const PRIMITIVE_AST_TYPES =
  /^(?:String|Numeric|Boolean|Null|BigInt)Literal$|^(?:TemplateLiteral|UnaryExpression|UpdateExpression|BinaryExpression)$/;

function isDefinitelyPrimitive(
  node: t.Node | null | undefined,
  state: AbstractState,
  options?: AbstractEvalOptions,
  allowState = true
): boolean {
  if (!node) return false;
  if (PRIMITIVE_AST_TYPES.test(node.type)) return true;
  if (node.type === "ParenthesizedExpression") {
    return isDefinitelyPrimitive(node.expression, state, options, allowState);
  }
  if (node.type === "ConditionalExpression") {
    return (
      isDefinitelyPrimitive(node.consequent, state, options, false) &&
      isDefinitelyPrimitive(node.alternate, state, options, false)
    );
  }
  if (node.type === "LogicalExpression") {
    return (
      isDefinitelyPrimitive(node.left, state, options, false) &&
      isDefinitelyPrimitive(node.right, state, options, false)
    );
  }
  if (node.type === "SequenceExpression") {
    return isDefinitelyPrimitive(
      node.expressions.at(-1),
      state,
      options,
      false
    );
  }
  if (node.type !== "Identifier" || !allowState) return false;
  const value = evalNode(node, state, options);
  return (
    value.kind === "constant" ||
    value.kind === "interval" ||
    value.kind === "string" ||
    value.kind === "nullish" ||
    value.kind === "falsy"
  );
}

function mayRunCoercion(
  node: t.Node | null | undefined,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  return !isDefinitelyPrimitive(node, state, options);
}

function applyClassEffects(
  node: t.ClassDeclaration | t.ClassExpression,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  if (classHasDecorators(node)) {
    // 装饰器求值顺序随提案 / 浏览器而异；失败关闭，所有已有绑定降级。
    return degradeAllBindings(state);
  }

  let next = state;

  if (node.superClass) {
    next = applyExpressionEffects(node.superClass, next, options);
    // `extends` 会读取父类的 prototype（Proxy / getter 可运行用户代码）。
    if (!isDefinitelyNullish(evalNode(node.superClass, state, options))) {
      next = invalidateCapturedAndGlobals(next, capture(options));
    }
  }

  // 类定义先求值所有计算属性键（静态与实例成员都包括在内）。
  for (const element of node.body.body) {
    const key = classElementKey(element);

    if (key) {
      const prior = next;
      next = applyExpressionEffects(key, next, options);

      if (mayRunCoercion(key, prior, options)) {
        next = invalidateCapturedAndGlobals(next, capture(options));
      }
    }
  }

  // 再按声明顺序执行静态字段初始化器与静态块；实例字段初始化器只在
  // 构造实例时运行，方法体也只在调用时运行，均不能在这里执行。
  for (const element of node.body.body) {
    if (element.type === "StaticBlock") {
      for (const statement of element.body) {
        next = applyStaticStatement(statement, next, options);
      }

      continue;
    }

    const initializer = classStaticInitializer(element);

    if (initializer) {
      next = applyExpressionEffects(initializer, next, options);
    }
  }

  return next;
}

type ApplyStaticStatement = (
  statement: t.Statement,
  state: AbstractState,
  options?: AbstractEvalOptions
) => AbstractState;

const applyStaticStatement: ApplyStaticStatement = (
  statement,
  state,
  options
) => {
  if (t.isBlockStatement(statement)) {
    let next = state;
    for (const child of statement.body) {
      next = applyStaticStatement(child, next, options);
    }
    return next;
  }
  if (t.isExpressionStatement(statement)) {
    return applyExpressionEffects(statement.expression, state, options);
  }
  if (t.isFunctionDeclaration(statement) || t.isEmptyStatement(statement)) {
    return state;
  }
  if (t.isClassDeclaration(statement)) {
    return applyExpressionEffects(statement, state, options);
  }
  if (t.isVariableDeclaration(statement)) {
    let next = state;
    for (const declaration of statement.declarations) {
      if (declaration.init) {
        next = applyExpressionEffects(declaration.init, next, options);
      }
      if (!t.isIdentifier(declaration.id)) {
        next = applyPatternEffects(declaration.id, next, options);
      }
    }
    return next;
  }
  if (!t.isIfStatement(statement)) {
    return degradeAllBindings(state);
  }
  const testState = applyExpressionEffects(statement.test, state, options);
  const truth = abstractTruthiness(evalNode(statement.test, state, options));
  if (truth === "true") {
    return applyStaticStatement(statement.consequent, testState, options);
  }
  if (truth === "false") {
    return statement.alternate
      ? applyStaticStatement(statement.alternate, testState, options)
      : testState;
  }
  const consequent = applyStaticStatement(
    statement.consequent,
    cloneState(testState),
    options
  );
  const alternate = statement.alternate
    ? applyStaticStatement(statement.alternate, cloneState(testState), options)
    : testState;
  return joinStates(consequent, alternate);
};

function classDecorators(node: t.ClassDeclaration | t.ClassExpression) {
  const decorators = Reflect.get(node, "decorators");

  if (!Array.isArray(decorators)) {
    return [];
  }

  return decorators.filter(
    (entry): entry is t.Decorator => t.isNode(entry) && t.isDecorator(entry)
  );
}

function classHasDecorators(node: t.ClassDeclaration | t.ClassExpression) {
  if (classDecorators(node).length > 0) {
    return true;
  }

  return node.body.body.some((element) => {
    const decorators = Reflect.get(element, "decorators");

    return Array.isArray(decorators) && decorators.length > 0;
  });
}

function classElementKey(element: t.ClassBody["body"][number]) {
  if (
    t.isClassMethod(element) ||
    t.isClassProperty(element) ||
    t.isClassAccessorProperty(element)
  ) {
    return element.computed ? element.key : null;
  }

  return null;
}

function classStaticInitializer(element: t.ClassBody["body"][number]) {
  if (
    t.isClassProperty(element) ||
    t.isClassPrivateProperty(element) ||
    t.isClassAccessorProperty(element)
  ) {
    return element.static ? (element.value ?? null) : null;
  }

  return null;
}

/** 应用解构模式中计算键与默认值表达式的副作用。 */
export function applyPatternEffects(
  pattern: t.Node | null | undefined,
  state: AbstractState,
  options?: AbstractEvalOptions
): AbstractState {
  if (!pattern) {
    return state;
  }

  switch (pattern.type) {
    case "Identifier": {
      return state;
    }

    case "AssignmentPattern": {
      if (!pattern.right) {
        return applyPatternEffects(pattern.left, state, options);
      }

      const next = applyExpressionEffects(pattern.right, state, options);
      const joined = next === state ? state : joinStates(state, next);

      return applyPatternEffects(pattern.left, joined, options);
    }

    case "RestElement": {
      return applyPatternEffects(pattern.argument, state, options);
    }

    case "ArrayPattern": {
      let next = state;

      for (const element of pattern.elements) {
        next = applyPatternEffects(element, next, options);
      }

      return next;
    }

    case "ObjectPattern": {
      let next = state;

      for (const property of pattern.properties) {
        if (property.type === "RestElement") {
          next = applyPatternEffects(property.argument, next, options);
          continue;
        }

        if (property.computed) {
          const prior = next;
          next = applyExpressionEffects(property.key, next, options);
          next = afterCoercion(property.key, prior, next, options);
        }

        next = applyPatternEffects(property.value, next, options);
      }

      return next;
    }

    default: {
      return state;
    }
  }
}

function applyAssignmentEffects(
  node: t.AssignmentExpression,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  const { left, operator } = node;
  if (t.isIdentifier(left)) {
    const key = writeKey(left, state, options);
    const previous = state.get(key) ?? UNKNOWN;
    const next = applyExpressionEffects(node.right, state, options);
    const out = cloneState(next);
    const value = evalNode(node.right, state, options);
    if (operator === "=") {
      out.set(key, normalizeStored(value));
      return out;
    }
    if (isLogicalAssignment(operator)) {
      return applyLogicalAssignmentEffects(
        operator,
        key,
        previous,
        value,
        state,
        next
      );
    }
    const computed =
      previous.kind === "bottom" || value.kind === "bottom"
        ? UNKNOWN
        : abstractBinary(operator.slice(0, -1), previous, value);
    out.set(key, normalizeStored(computed));

    if (mayRunUserCodeOnCoercion(previous) || mayRunUserCodeOnCoercion(value)) {
      const invalidated = invalidateCapturedAndGlobals(out, capture(options));
      invalidated.set(key, normalizeStored(computed));
      return invalidated;
    }

    return out;
  }
  if (t.isPattern(left)) {
    const next = applyExpressionEffects(node.right, state, options);
    const withPattern = applyPatternEffects(left, next, options);
    // 解构会读取属性 / 调用迭代器，可能触发 getter / proxy 副作用。
    const out = cloneState(
      invalidateCapturedAndGlobals(withPattern, capture(options))
    );
    for (const name of collectPatternIdentifiers(left)) {
      out.set(writeKey(name, out, options), UNKNOWN);
    }
    return out;
  }
  let next = applyExpressionEffects(left, state, options);
  next = applyExpressionEffects(node.right, next, options);
  return invalidateCapturedAndGlobals(next, capture(options));
}
function isLogicalAssignment(operator: string) {
  return operator === "&&=" || operator === "||=" || operator === "??=";
}

function applyLogicalAssignmentEffects(
  operator: string,
  key: string,
  previous: AbstractValue,
  value: AbstractValue,
  state: AbstractState,
  next: AbstractState
) {
  let executesRight: "yes" | "no" | "maybe";
  if (operator === "&&=" || operator === "||=") {
    const truth = abstractTruthiness(previous);
    const skip = operator === "&&=" ? "false" : "true";
    const take = operator === "&&=" ? "true" : "false";
    executesRight = truth === skip ? "no" : truth === take ? "yes" : "maybe";
  } else {
    executesRight = isDefinitelyNullish(previous)
      ? "yes"
      : isDefinitelyNonNullish(previous)
        ? "no"
        : "maybe";
  }
  if (executesRight === "no") {
    return state;
  }
  const assigned = cloneState(next);
  assigned.set(key, normalizeStored(value));
  return executesRight === "yes" ? assigned : joinStates(state, assigned);
}

function applyUpdateEffects(
  node: t.UpdateExpression,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  if (t.isIdentifier(node.argument)) {
    const key = writeKey(node.argument, state, options);
    const previous = state.get(key) ?? UNKNOWN;
    const out = cloneState(state);
    const updated = updateBindingValue(previous, node.operator);
    out.set(key, updated);

    if (mayRunUserCodeOnCoercion(previous)) {
      const invalidated = invalidateCapturedAndGlobals(out, capture(options));
      invalidated.set(key, updated);
      return invalidated;
    }

    return out;
  }
  const next = applyExpressionEffects(node.argument, state, options);
  return invalidateCapturedAndGlobals(next, capture(options));
}
function updateBindingValue(value: AbstractValue, operator: string) {
  const range = numberRange(value);
  if (!range || Number.isNaN(range.min) || Number.isNaN(range.max)) {
    return UNKNOWN;
  }
  const delta = operator === "++" ? 1 : -1;
  return safeInterval(range.min + delta, range.max + delta);
}

function applyLogicalEffects(
  node: t.LogicalExpression,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  const leftState = applyExpressionEffects(
    node.left,
    cloneState(state),
    options
  );
  const left = evalNode(node.left, state, options);
  const truth = abstractTruthiness(left);
  if (
    (node.operator === "&&" && truth === "false") ||
    (node.operator === "||" && truth === "true") ||
    (node.operator === "??" && isDefinitelyNonNullish(left))
  ) {
    return leftState;
  }
  const rightState = applyExpressionEffects(
    node.right,
    cloneState(leftState),
    options
  );
  if (node.operator === "&&") {
    return truth === "true" ? rightState : joinStates(leftState, rightState);
  }
  if (node.operator === "||") {
    return truth === "false" ? rightState : joinStates(leftState, rightState);
  }
  return isDefinitelyNullish(left)
    ? rightState
    : joinStates(leftState, rightState);
}

function applyConditionalEffects(
  node: t.ConditionalExpression,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  const testState = applyExpressionEffects(
    node.test,
    cloneState(state),
    options
  );
  const truth = abstractTruthiness(evalNode(node.test, state, options));
  if (truth === "true") {
    return applyExpressionEffects(
      node.consequent,
      cloneState(testState),
      options
    );
  }
  if (truth === "false") {
    return applyExpressionEffects(
      node.alternate,
      cloneState(testState),
      options
    );
  }
  const consequent = applyExpressionEffects(
    node.consequent,
    cloneState(testState),
    options
  );
  const alternate = applyExpressionEffects(
    node.alternate,
    cloneState(testState),
    options
  );
  return joinStates(consequent, alternate);
}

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

/** 分支层：测试真假精化为后继状态，并记录可行性。 */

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

  const afterState = applyExpressionEffects(testNode.node, state, context);

  return refineState(
    testNode.node,
    refinement.polarity,
    afterState,
    value,
    context
  );
}

/** 将测试表达式按极性精化为后继状态；矛盾返回 bottom。 */
export function refineState(
  expression: t.Node | null | undefined,
  polarity: boolean,
  state: AbstractState,
  value: AbstractValue,
  context: RefineContext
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

function refineLogical(
  expression: t.LogicalExpression,
  polarity: boolean,
  state: AbstractState,
  context: RefineContext
) {
  if (
    !refinementOperandIsPure(expression.left) ||
    !refinementOperandIsPure(expression.right)
  ) {
    return state;
  }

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
  context: RefineContext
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

  if (current.kind === "constant" && Number.isNaN(current.value)) {
    return polarity ? createBottomState() : state;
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
    if (current.kind === "constant" && current.value === constant) {
      return createBottomState();
    }
    if (
      typeof constant === "number" &&
      current.kind === "interval" &&
      current.min === current.max &&
      current.min === constant
    ) {
      return createBottomState();
    }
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

  if (current.kind === "constant") {
    // 已经等于常量（包括 -0 / 0 的符号歧义），保留原有符号信息。
    return state;
  }

  if (typeof constant === "number" && constant === 0) {
    // `x === 0` 同时匹配 +0 与 -0；用区间保留符号歧义，避免后续
    // `1 / x` 被错误折叠为 +Infinity。
    const nz = cloneState(state);
    nz.set(key, intervalValue(-0, 0));

    return nz;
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
