import { positiveInteger } from "@cj/core/shared/budgets.js";
import {
  applyUnaryOperator,
  isPrimitiveConstant,
} from "@cj/core/shared/constant-eval.js";
import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";
/**
 * CJIR v2 的 op 级、流敏感、条件数据流引擎。
 *
 * 程序点状态是 `Map<bindingKey, AbstractValue>`；值状态按 op id 记录。
 * 条件被证明为常量时只沿可行边传播；循环靠 `join` 与有限格高度收敛。
 *
 * @module insights/ir-dataflow
 */

import { bindingKeyFor } from "./abstract-state.js";
import { abstractBinary } from "./abstract-value.js";
import { buildProgramCFG } from "./cfg.js";
import { buildOpCFG } from "./ir-cfg.js";
import type { OpCFG } from "./ir-cfg.js";
import type { IROp, IRRegion, IRSegment, ModuleIR } from "./ir-core.js";
import {
  UNKNOWN,
  abstractTruthiness,
  constantOf,
  constantValue,
  joinValues,
  mayRunUserCodeOnCoercion,
  valuesEqual,
} from "./lattice.js";
import type { AbstractValue } from "./lattice.js";
import type { BindingTable } from "./op-symbol.js";
import { collectClosureWriteKeys } from "./reference-closure.js";

const DEFAULT_MAX_VISITS = 20_000;

/** Program NodePath，即 `buildProgramCFG()` 接受的入参类型。 */
type ProgramPath = NonNullable<Parameters<typeof buildProgramCFG>[0]>;

/** 没有可计算的捕获写入时复用的空集合。 */
const NO_CAPTURED_KEYS: ReadonlySet<string> = new Set();

type AbstractState = Map<string, AbstractValue>;
type AbstractValues = Map<number, AbstractValue>;
type Truthiness = "true" | "false" | "unknown";

interface TransferResult {
  readonly value: AbstractValue;
  readonly state: AbstractState;
  readonly truthiness: Truthiness;
}

interface DataflowResult {
  readonly cfg: OpCFG;
  readonly states: Map<string, AbstractState>;
  readonly values: AbstractValues;
  readonly converged: boolean;
  readonly visits: number;
}

type TransferHandler = (
  op: IROp,
  state: AbstractState,
  module: ModuleIR,
  values: AbstractValues,
  capturedKeys?: ReadonlySet<string>,
  compoundTargets?: ReadonlySet<number>
) => TransferResult;

/**
 * 在 `ModuleIR` 上运行数据流。
 *
 */
export function runDataflow(
  module: ModuleIR,
  options: { readonly maxVisits?: number } = {}
) {
  const cfg = buildOpCFG(module);
  // 调用是不透明边界：被嵌套函数写入的外层绑定在调用后可能改变。先算
  // 一次这些 key，任何调用 op 之后把它们（以及未绑定全局）降级为
  // unknown，与抽象解释的调用边界保持一致。
  const capturedKeys = capturedWriteKeys(module);
  const boundaries = scanAssignmentBoundaries(module);
  const maxVisits = positiveInteger(options.maxVisits, DEFAULT_MAX_VISITS);
  const states = new Map<string, AbstractState>();
  const values = new Map<number, AbstractValue>();
  const loopCache = new Map<number, IROp[]>();
  const queue: string[] = [];
  const queued = new Set<string>();

  const enqueue = (point: string) => {
    if (!queued.has(point)) {
      queued.add(point);
      queue.push(point);
    }
  };

  if (cfg.entry !== "exit") {
    states.set(cfg.entry, new Map());
    enqueue(cfg.entry);
  }

  let visits = 0;

  while (queue.length > 0 && visits < maxVisits) {
    const point = queue.shift();

    if (point === undefined) {
      break;
    }

    queued.delete(point);

    const op = cfg.opByPoint.get(point);

    if (!op) {
      continue;
    }

    visits += 1;

    const state = states.get(point) ?? new Map();
    const result = transfer(
      op,
      state,
      module,
      values,
      capturedKeys,
      boundaries.compound
    );
    const truthiness = boundaries.nullish.has(op.id)
      ? nullishTruthiness(result.value)
      : result.truthiness;
    const sourceLoops = iterationAncestors(op, loopCache);

    if (op.results.length > 0) {
      values.set(op.id, result.value);
    }

    for (const edge of cfg.succ.get(point) ?? []) {
      if (edge.kind === "true" && truthiness === "false") {
        continue;
      }

      if (edge.kind === "false" && truthiness === "true") {
        continue;
      }

      const outgoing = leavingIterationBoundary(
        result.state,
        sourceLoops,
        cfg.opByPoint.get(edge.to),
        loopCache,
        values,
        capturedKeys
      );

      if (joinInto(states, edge.to, outgoing, values)) {
        enqueue(edge.to);
      }
    }
  }

  return {
    cfg,
    states,
    values,
    converged: queue.length === 0,
    visits,
  } satisfies DataflowResult;
}

/**
 * 把一个状态汇入目标程序点。
 *
 * @param {Map<string, Map>} states
 * @param {string} point
 * @param {Map} incoming
 * @param {Map<number, object>} values
 * @returns {boolean} 是否发生变化
 */
function joinInto(
  states: Map<string, AbstractState>,
  point: string,
  incoming: AbstractState,
  _values: AbstractValues
) {
  const current = states.get(point);

  if (!current) {
    states.set(point, new Map(incoming));

    return true;
  }

  let changed = false;
  const next = new Map(current);

  for (const [key, value] of incoming) {
    if (!next.has(key)) {
      // 缺失的键等同于未知：一条前驱未定义/未经过该绑定，汇合后不能
      // 直接采用另一条前驱的常量。
      next.set(key, UNKNOWN);
      changed = true;

      continue;
    }

    const currentValue = next.get(key) ?? UNKNOWN;
    const joined = joinStateValues(currentValue, value);

    if (!valuesEqual(joined, currentValue)) {
      next.set(key, joined);
      changed = true;
    }
  }

  for (const key of current.keys()) {
    if (!incoming.has(key) && next.get(key)?.kind !== "unknown") {
      next.set(key, UNKNOWN);
      changed = true;
    }
  }

  if (changed) {
    states.set(point, next);
  }

  return changed;
}

/** 汇合两个抽象值；不同常量直接退化为 unknown，避免循环里的区间无限增长。 */
function joinStateValues(
  left: AbstractValue | undefined,
  right: AbstractValue | undefined
) {
  if (left?.kind === "constant" && right?.kind === "constant") {
    return Object.is(left.value, right.value) ? left : UNKNOWN;
  }
  return joinValues(left ?? UNKNOWN, right ?? UNKNOWN);
}

/** 单个 op 的转移函数。 */
function transfer(
  op: IROp,
  state: AbstractState,
  module: ModuleIR,
  values: AbstractValues,
  capturedKeys: ReadonlySet<string>,
  compoundTargets: ReadonlySet<number>
) {
  const handler = handlerFor(op.name);

  if (handler) {
    return handler(op, state, module, values, capturedKeys, compoundTargets);
  }

  return {
    value: UNKNOWN,
    state,
    truthiness: "unknown",
  } satisfies TransferResult;
}

function literalValueOf(op: IROp) {
  const value = Reflect.get(op.attributes, "value");
  if (isPrimitiveConstant(value)) {
    return value;
  }
  throw new TypeError(`literal op ${op.name} has a non-primitive value`);
}

const TRANSFERS = {
  "jsir.numeric_literal": literal(literalValueOf),
  "jsir.string_literal": literal(literalValueOf),
  "jsir.boolean_literal": literal(literalValueOf),
  "jsir.big_int_literal": literal(literalValueOf),
  "jsir.directive_literal": literal(literalValueOf),
  "jsir.null_literal": literal(() => null),
  "jsir.none": (_op, state) => ({
    value: UNKNOWN,
    state: new Map(state),
    truthiness: "unknown",
  }),
  "jsir.identifier": identifierTransfer,
  "jsir.identifier_ref": identifierTransfer,
  "jsir.binary_expression": binaryTransfer,
  "jsir.unary_expression": unaryTransfer,
  "jsir.update_expression": updateTransfer,
  "jsir.assignment_expression": assignmentTransfer,
  "jsir.variable_declarator": declaratorTransfer,
  "jsir.call_expression": callBoundaryTransfer,
  "jsir.optional_call_expression": callBoundaryTransfer,
  "jsir.new_expression": callBoundaryTransfer,
  "jsir.tagged_template_expression": callBoundaryTransfer,
  "jsir.member_expression": callBoundaryTransfer,
  "jsir.member_expression_ref": (
    op,
    state,
    _module,
    _values,
    keys,
    targets
  ) => ({
    value: UNKNOWN,
    state: targets?.has(op.id) ? boundaryState(state, keys) : state,
    truthiness: "unknown",
  }),
  "jsir.optional_member_expression": callBoundaryTransfer,
  "jsir.spread_element": callBoundaryTransfer,
  "jsir.await_expression": callBoundaryTransfer,
  "jsir.yield_expression": callBoundaryTransfer,
  "jsir.import_expression": callBoundaryTransfer,
  "jsir.template_literal": templateTransfer,
  "jsir.coercion_boundary": coercionBoundaryTransfer,
  "jsir.object_pattern_ref": callBoundaryTransfer,
  "jsir.array_pattern_ref": callBoundaryTransfer,
  "jsir.assignment_pattern_ref": callBoundaryTransfer,
  "jsir.rest_element_ref": callBoundaryTransfer,
  "jsir.object_property": computedKeyTransfer,
  "jsir.object_property_ref": computedKeyTransfer,
  "jsir.object_method": computedKeyTransfer,
  "jsir.class_method": computedKeyTransfer,
  "jsir.class_property": computedKeyTransfer,
  "jsir.class_body": classBodyTransfer,
  "jsir.for_in_statement": iterationBoundaryTransfer,
  "jsir.for_of_statement": iterationBoundaryTransfer,
  "jsir.expr_region_end": (op, state, _module, values) => {
    const value = operandValue(op.segments.value, values);

    return {
      value,
      state: new Map(state),
      truthiness: abstractTruthiness(value),
    };
  },
  "jsir.if_statement": (op, state, _m, values) => ({
    value: UNKNOWN,
    state: new Map(state),
    truthiness: abstractTruthiness(operandValue(op.segments.test, values)),
  }),
  "jsir.while_statement": loopTransfer("test"),
  "jsir.do_while_statement": loopTransfer("test"),
  "jsir.for_statement": loopTransfer("test"),
  "jsir.logical_expression": logicalTransfer,
  "jsir.conditional_expression": (op, state, _m, values) => ({
    value: UNKNOWN,
    state: new Map(state),
    truthiness: abstractTruthiness(operandValue(op.segments.test, values)),
  }),
} satisfies Readonly<Record<string, TransferHandler>>;

function handlerFor(name: string) {
  // SAFETY: TRANSFERS is a string-keyed table of uniformly typed handlers.
  return Reflect.get(TRANSFERS, name) as TransferHandler | undefined;
}

/** 读取标识符 / 引用目标绑定值；赋值引用的旧值在 RHS 求值前已记录。 */
function identifierTransfer(op: IROp, state: AbstractState, module: ModuleIR) {
  const value = module.dynamicScope
    ? UNKNOWN
    : (state.get(bindingAttributeOf(op) ?? "") ?? UNKNOWN);
  return {
    value,
    state: new Map(state),
    truthiness: abstractTruthiness(value),
  } satisfies TransferResult;
}

function boundaryState(
  state: AbstractState,
  capturedKeys?: ReadonlySet<string>
) {
  return invalidateCallBoundary(state, capturedKeys ?? NO_CAPTURED_KEYS);
}

function conditionalBoundary(
  state: AbstractState,
  mayInvoke: boolean,
  capturedKeys?: ReadonlySet<string>
) {
  return mayInvoke ? boundaryState(state, capturedKeys) : new Map(state);
}

/** 逻辑短路：按运算符把左值真值或空值映射到边剪枝与绕过时的结果值。 */
function logicalTransfer(
  op: IROp,
  state: AbstractState,
  _module: ModuleIR,
  values: AbstractValues
) {
  const left = operandValue(op.segments.left, values);
  const next = new Map(state);
  const operator = operatorOf(op);

  if (operator === "&&") {
    const truthiness = abstractTruthiness(left);

    return {
      value: truthiness === "false" ? left : UNKNOWN,
      state: next,
      truthiness,
    } satisfies TransferResult;
  }

  if (operator === "||") {
    const truthiness = abstractTruthiness(left);

    return {
      value: truthiness === "true" ? left : UNKNOWN,
      state: next,
      truthiness,
    } satisfies TransferResult;
  }

  if (operator === "??") {
    const nullishness = abstractNullishness(left);

    if (nullishness === "non-nullish") {
      return {
        value: left,
        state: next,
        truthiness: "true",
      } satisfies TransferResult;
    }

    return {
      value: UNKNOWN,
      state: next,
      truthiness: nullishness === "nullish" ? "false" : "unknown",
    } satisfies TransferResult;
  }

  return {
    value: UNKNOWN,
    state: next,
    truthiness: "unknown",
  } satisfies TransferResult;
}

/** 空值合并三态：只有可证 null/undefined 或可证非空才剪枝。 */
function abstractNullishness(value: AbstractValue) {
  switch (value.kind) {
    case "nullish": {
      return "nullish";
    }

    case "constant": {
      return value.value === null || value.value === undefined
        ? "nullish"
        : "non-nullish";
    }

    case "truthy":
    case "object":
    case "interval":
    case "string": {
      return "non-nullish";
    }

    default: {
      return "unknown";
    }
  }
}

/** `??=` 边按空值而非真值剪枝。 */
function nullishTruthiness(value: AbstractValue) {
  const nullish = abstractNullishness(value);
  if (nullish === "unknown") return "unknown";
  return nullish === "nullish" ? "false" : "true";
}

/** 字面量转移。 */
function literal(read: (op: IROp) => PrimitiveConstant) {
  const handler: TransferHandler = (op, state) => {
    const value = constantValue(read(op));
    return {
      value,
      state: new Map(state),
      truthiness: abstractTruthiness(value),
    };
  };

  return handler;
}

/** 二元表达式的常量折叠。 */
function binaryTransfer(
  op: IROp,
  state: AbstractState,
  _module: ModuleIR,
  values: AbstractValues,
  capturedKeys?: ReadonlySet<string>
) {
  const left = operandValue(op.segments.left, values);
  const right = operandValue(op.segments.right, values);
  const operator = operatorOf(op);
  const value = abstractBinary(operator, left, right);
  const mayInvoke =
    operator === "instanceof"
      ? mayRunUserCodeOnCoercion(right)
      : operator !== "===" &&
        operator !== "!==" &&
        (mayRunUserCodeOnCoercion(left) || mayRunUserCodeOnCoercion(right));

  return {
    value,
    state: conditionalBoundary(state, mayInvoke, capturedKeys),
    truthiness: abstractTruthiness(value),
  } satisfies TransferResult;
}

/** 一元表达式：只处理可安全计算的常量，并覆盖 delete / ToNumber 边界。 */
function unaryTransfer(
  op: IROp,
  state: AbstractState,
  _module: ModuleIR,
  values: AbstractValues,
  capturedKeys?: ReadonlySet<string>
) {
  const operator = operatorOf(op);
  const argument = operandValue(op.segments.argument, values);
  const constant = constantOf(argument);
  let value = UNKNOWN;

  if (constant.ok) {
    try {
      value = constantValue(applyUnaryOperator(operator, constant.value));
    } catch {
      value = UNKNOWN;
    }
  }

  const mayInvoke =
    operator === "delete" ||
    ((operator === "+" || operator === "-" || operator === "~") &&
      mayRunUserCodeOnCoercion(argument));

  return {
    value,
    state: conditionalBoundary(state, mayInvoke, capturedKeys),
    truthiness: abstractTruthiness(value),
  } satisfies TransferResult;
}

/** 自增 / 自减：写入未知，并覆盖旧值强制转换与非标识符目标写入。 */
function updateTransfer(
  op: IROp,
  state: AbstractState,
  _module: ModuleIR,
  values: AbstractValues,
  capturedKeys?: ReadonlySet<string>
) {
  const target = assignmentTargetOf(op.segments.argument);
  const previous = operandValue(op.segments.argument, values);
  const next = new Map(state);

  if (target.kind === "identifier") {
    next.set(target.key, UNKNOWN);
  } else if (target.kind === "pattern") {
    for (const key of target.keys) {
      next.set(key, UNKNOWN);
    }
  }

  const mayInvoke =
    target.kind !== "identifier" || mayRunUserCodeOnCoercion(previous);

  return {
    value: UNKNOWN,
    state: mayInvoke ? boundaryState(next, capturedKeys) : next,
    truthiness: "unknown",
  } satisfies TransferResult;
}

function isLogicalAssignment(operator: string) {
  return operator === "&&=" || operator === "||=" || operator === "??=";
}

/** 赋值：写入绑定；解构 / 成员写入与复合赋值执行用户代码边界。 */
function assignmentTransfer(
  op: IROp,
  state: AbstractState,
  _module: ModuleIR,
  values: AbstractValues,
  capturedKeys?: ReadonlySet<string>
) {
  const right = operandValue(op.segments.right, values);
  const operator = operatorOf(op);
  const target = assignmentTargetOf(op.segments.left);

  if (target.kind === "identifier") {
    const logical = isLogicalAssignment(operator);
    let value = right;
    let mayInvoke = false;

    if (operator !== "=" && !logical) {
      const previous = operandValue(op.segments.left, values);
      value = abstractBinary(operator.slice(0, -1), previous, right);
      mayInvoke =
        mayRunUserCodeOnCoercion(previous) || mayRunUserCodeOnCoercion(right);
    }

    const next = new Map(conditionalBoundary(state, mayInvoke, capturedKeys));
    next.set(target.key, value);
    return {
      value: logical ? UNKNOWN : value,
      state: next,
      truthiness: logical ? "unknown" : abstractTruthiness(value),
    } satisfies TransferResult;
  }

  const next = new Map(conditionalBoundary(state, true, capturedKeys));
  if (target.kind === "pattern") {
    for (const key of target.keys) {
      next.set(key, UNKNOWN);
    }
  }

  const value = operator === "=" ? right : UNKNOWN;
  return {
    value,
    state: next,
    truthiness: abstractTruthiness(value),
  } satisfies TransferResult;
}

/** `let x = init` 的声明：写入初值；解构声明读取 getter / 迭代器并写入未知。 */
function declaratorTransfer(
  op: IROp,
  state: AbstractState,
  _module: ModuleIR,
  values: AbstractValues,
  capturedKeys?: ReadonlySet<string>
) {
  const target = assignmentTargetOf(op.segments.id);
  const declaration = declarationOfDeclarator(op);
  const isVar = declaration?.attributes.kind === "var";
  const keepsExisting =
    op.segments.init == null &&
    isVar &&
    target.kind === "identifier" &&
    state.has(target.key);
  const value = op.segments.init
    ? operandValue(op.segments.init, values)
    : isLoopBindingDeclarator(op)
      ? UNKNOWN
      : keepsExisting && target.kind === "identifier"
        ? (state.get(target.key) ?? UNKNOWN)
        : constantValue(undefined);

  if (target.kind === "identifier") {
    const next = new Map(state);

    if (!keepsExisting) {
      next.set(target.key, value);
    }

    return {
      value,
      state: next,
      truthiness: abstractTruthiness(value),
    } satisfies TransferResult;
  }

  const next = new Map(conditionalBoundary(state, true, capturedKeys));

  if (target.kind === "pattern") {
    for (const key of target.keys) {
      next.set(key, UNKNOWN);
    }
  }

  return {
    value: target.kind === "pattern" ? UNKNOWN : value,
    state: next,
    truthiness: "unknown",
  } satisfies TransferResult;
}

/** 读取 declarator 所在的 VariableDeclaration（若存在）。 */
function declarationOfDeclarator(op: IROp) {
  const declarations = op.block?.region;
  const declaration = declarations?.parent;
  if (declarations?.field !== "declarations") return null;
  return declaration?.name === "jsir.variable_declaration" ? declaration : null;
}

/** `for-in` / `for-of` 左值声明每次迭代由迭代器赋值，不能当作 undefined。 */
function isLoopBindingDeclarator(op: IROp) {
  const declaration = declarationOfDeclarator(op);
  if (!declaration) return false;
  const left = declaration.block?.region;
  const loop = left?.parent;
  return (
    left?.field === "left" &&
    (loop?.name === "jsir.for_in_statement" ||
      loop?.name === "jsir.for_of_statement")
  );
}

/** for-in / for-of 迭代可能运行迭代器或 Proxy 钩子，并使左值目标未知。 */
function iterationBoundaryTransfer(
  op: IROp,
  state: AbstractState,
  _module: ModuleIR,
  values: AbstractValues,
  capturedKeys?: ReadonlySet<string>
) {
  const target = assignmentTargetOf(op.segments.left);
  const mayInvoke =
    target.kind === "member" ||
    (target.kind === "unknown" && definitionOf(op.segments.left) != null) ||
    !segmentIsDefinitelyPrimitive(op.segments.right, state, values);
  let next = conditionalBoundary(state, mayInvoke, capturedKeys);
  const keys =
    target.kind === "identifier"
      ? [target.key]
      : target.kind === "pattern"
        ? [...target.keys]
        : [];

  for (const key of keys) {
    if (next === state) {
      next = new Map(state);
    }

    next.set(key, UNKNOWN);
  }

  return {
    value: UNKNOWN,
    state: next,
    truthiness: "unknown",
  } satisfies TransferResult;
}

/** 模板插值的 ToString 可能调用对象用户代码。 */
function templateTransfer(
  op: IROp,
  state: AbstractState,
  _module: ModuleIR,
  values: AbstractValues,
  capturedKeys?: ReadonlySet<string>
) {
  const expressions = Array.isArray(op.segments.expressions)
    ? op.segments.expressions
    : [];
  const mayInvoke = expressions.some((entry) =>
    mayRunUserCodeOnCoercion(operandValue(entry, values))
  );

  return {
    value: UNKNOWN,
    state: conditionalBoundary(state, mayInvoke, capturedKeys),
    truthiness: "unknown",
  } satisfies TransferResult;
}

/** 计算键 / 模板插值的强制转换可能调用对象用户代码。 */
function coercionBoundaryTransfer(
  op: IROp,
  state: AbstractState,
  _module: ModuleIR,
  values: AbstractValues,
  capturedKeys?: ReadonlySet<string>
) {
  const mayInvoke = !segmentIsDefinitelyPrimitive(
    op.segments.value,
    state,
    values
  );

  return {
    value: UNKNOWN,
    state: conditionalBoundary(state, mayInvoke, capturedKeys),
    truthiness: "unknown",
  } satisfies TransferResult;
}

/** 计算键的 ToPropertyKey 可能调用对象用户代码。 */
function computedKeyTransfer(
  op: IROp,
  state: AbstractState,
  _module: ModuleIR,
  values: AbstractValues,
  capturedKeys?: ReadonlySet<string>
) {
  const mayInvoke =
    op.attributes.computed === true &&
    !segmentIsDefinitelyPrimitive(op.segments.key, state, values);

  return {
    value: UNKNOWN,
    state: conditionalBoundary(state, mayInvoke, capturedKeys),
    truthiness: "unknown",
  } satisfies TransferResult;
}

const CLASS_BODY_ELEMENTS: ReadonlySet<string> = new Set([
  "jsir.class_method",
  "jsir.class_private_method",
  "jsir.class_property",
  "jsir.class_private_property",
  "jsir.static_block",
]);

const PRIMITIVE_LITERAL_OPS: ReadonlySet<string> = new Set([
  "jsir.string_literal",
  "jsir.numeric_literal",
  "jsir.boolean_literal",
  "jsir.null_literal",
  "jsir.big_int_literal",
  "jsir.directive_literal",
]);

/** 类定义在进入体前可能读取父类 prototype，并执行计算键强制转换。 */
function classBodyTransfer(
  op: IROp,
  state: AbstractState,
  _module: ModuleIR,
  values: AbstractValues,
  capturedKeys?: ReadonlySet<string>
) {
  const superClass = op.block?.region?.parent?.segments.superClass;
  const superValue = superClass ? operandValue(superClass, values) : null;
  let mayInvoke =
    superClass != null &&
    !(
      superValue?.kind === "nullish" ||
      (superValue?.kind === "constant" &&
        (superValue.value === null || superValue.value === undefined))
    );

  if (!mayInvoke) {
    for (const element of op.regions.body?.block?.ops ?? []) {
      if (
        CLASS_BODY_ELEMENTS.has(element.name) &&
        element.attributes.computed === true &&
        !segmentIsDefinitelyPrimitive(element.segments.key, state, values)
      ) {
        mayInvoke = true;
        break;
      }
    }
  }

  return {
    value: UNKNOWN,
    state: conditionalBoundary(state, mayInvoke, capturedKeys),
    truthiness: "unknown",
  } satisfies TransferResult;
}

/** 类元素 op 自身被访问时的兜底（计算键强制转换）。 */
function segmentIsDefinitelyPrimitive(
  segment: IRSegment | undefined,
  state: AbstractState,
  values: AbstractValues
) {
  const def = definitionOf(segment);

  if (!def) {
    return false;
  }

  const id = Reflect.get(def, "id");

  if (typeof id === "number" && values.has(id)) {
    return !mayRunUserCodeOnCoercion(values.get(id));
  }

  const name = Reflect.get(def, "name");

  if (typeof name === "string" && PRIMITIVE_LITERAL_OPS.has(name)) {
    return true;
  }

  if (name === "jsir.identifier" || name === "jsir.identifier_ref") {
    const binding = bindingKeyOfDefinition(def);

    return binding != null && !mayRunUserCodeOnCoercion(state.get(binding));
  }

  if (name === "jsir.template_literal") {
    const segments = Reflect.get(def, "segments");
    const expressions =
      segments && typeof segments === "object"
        ? Reflect.get(segments, "expressions")
        : null;

    return Array.isArray(expressions) && expressions.length === 0;
  }

  if (name === "jsir.parenthesized_expression") {
    const segments = Reflect.get(def, "segments");
    const inner =
      segments && typeof segments === "object"
        ? Reflect.get(segments, "expression")
        : undefined;

    return segmentIsDefinitelyPrimitive(inner, state, values);
  }

  return false;
}

type AssignmentTarget =
  | { readonly kind: "identifier"; readonly key: string }
  | { readonly kind: "pattern"; readonly keys: ReadonlySet<string> }
  | { readonly kind: "member" }
  | { readonly kind: "unknown" };

const PATTERN_REF_OPS: ReadonlySet<string> = new Set([
  "jsir.object_pattern_ref",
  "jsir.array_pattern_ref",
  "jsir.assignment_pattern_ref",
  "jsir.rest_element_ref",
]);

function assignmentTargetOf(segment: IRSegment | undefined): AssignmentTarget {
  const def = definitionOf(segment);

  if (!def) {
    return { kind: "unknown" };
  }

  const name = Reflect.get(def, "name");

  if (name === "jsir.parenthesized_expression_ref") {
    const segments = Reflect.get(def, "segments");
    const inner =
      segments && typeof segments === "object"
        ? Reflect.get(segments, "expression")
        : undefined;

    return assignmentTargetOf(inner);
  }

  if (name === "jsir.identifier_ref") {
    const key = bindingKeyOfDefinition(def);

    return key == null ? { kind: "unknown" } : { kind: "identifier", key };
  }

  if (name === "jsir.member_expression_ref") {
    return { kind: "member" };
  }

  if (typeof name === "string" && PATTERN_REF_OPS.has(name)) {
    return { kind: "pattern", keys: collectPatternKeys(def) };
  }

  return { kind: "unknown" };
}

function collectPatternKeys(def: IROp) {
  const keys = new Set<string>();

  collectPatternKeysFromOp(def, keys, new Set());

  return keys;
}

function collectPatternKeysFromSegment(
  segment: IRSegment | undefined,
  keys: Set<string>,
  seen: Set<object | number>
) {
  if (Array.isArray(segment)) {
    for (const entry of segment) {
      collectPatternKeysFromSegment(entry, keys, seen);
    }

    return;
  }

  collectPatternKeysFromOp(definitionOf(segment), keys, seen);
}

function collectPatternKeysFromOp(
  def: IROp | null,
  keys: Set<string>,
  seen: Set<object | number>
) {
  if (!def) {
    return;
  }

  if (seen.has(def)) {
    return;
  }

  seen.add(def);
  const name = def.name;

  if (name === "jsir.identifier_ref") {
    const key = bindingKeyOfDefinition(def);

    if (key != null) {
      keys.add(key);
    }

    return;
  }

  const segments: unknown = def.segments;

  if (segments && typeof segments === "object") {
    const field = patternChildField(name);

    if (field) {
      const child: IRSegment | undefined = Reflect.get(segments, field);

      collectPatternKeysFromSegment(child, keys, seen);
    }
  }

  if (name === "jsir.object_pattern_ref") {
    const properties = def.regions.properties;
    const ops = properties?.block?.ops ?? [];

    for (const op of ops) {
      if (
        op.name === "jsir.object_property_ref" ||
        op.name === "jsir.rest_element_ref"
      ) {
        collectPatternKeysFromOp(op, keys, seen);
      }
    }
  }
}

function patternChildField(name: string) {
  switch (name) {
    case "jsir.parenthesized_expression_ref": {
      return "expression";
    }

    case "jsir.rest_element_ref": {
      return "argument";
    }

    case "jsir.assignment_pattern_ref": {
      return "left";
    }

    case "jsir.object_property_ref": {
      return "value";
    }

    case "jsir.array_pattern_ref": {
      return "elements";
    }

    default: {
      return null;
    }
  }
}

function definitionOf(segment: IRSegment | undefined) {
  if (!segment || typeof segment !== "object" || Array.isArray(segment)) {
    return null;
  }
  const def: unknown = Reflect.get(segment, "def");
  // SAFETY: IRValue.def is always an IROp by ModuleIR construction.
  return def && typeof def === "object" ? (def as IROp) : null;
}

function scanAssignmentBoundaries(module: ModuleIR) {
  const compound = new Set<number>();
  const nullish = new Set<number>();
  for (const op of module.ops) {
    if (op.name !== "jsir.assignment_expression") continue;
    const operator = operatorOf(op);
    if (operator === "=") continue;
    const left = definitionOf(op.segments.left);
    if (operator === "??=" && left) nullish.add(left.id);
    let def = left;
    while (def) {
      if (def.name === "jsir.member_expression_ref") {
        compound.add(def.id);
        break;
      }
      if (def.name !== "jsir.parenthesized_expression_ref") break;
      const segments = def.segments;
      def =
        segments && typeof segments === "object"
          ? definitionOf(Reflect.get(segments, "expression"))
          : null;
    }
  }
  return { compound, nullish };
}

function bindingKeyOfDefinition(def: IROp) {
  const attributes: unknown = def.attributes;
  if (!attributes || typeof attributes !== "object") return null;
  const binding = Reflect.get(attributes, "binding");
  return typeof binding === "string" ? binding : null;
}

/**
 * 计算“可能被嵌套函数写入”的外层绑定 key。
 *
 * `module.origin` 是 lowering 时的 Program NodePath，`module.table` 是同一个
 * 绑定表；两者不可用时返回空集合，保持调用边界前的旧行为，不做猜测。
 */
function capturedWriteKeys(module: ModuleIR) {
  const origin = module.origin;
  const table = module.table;

  if (!isProgramPath(origin) || !isBindingTable(table)) {
    return NO_CAPTURED_KEYS;
  }

  const { program } = buildProgramCFG(origin);

  return collectClosureWriteKeys(program, (path, name) =>
    bindingKeyFor(path, name, table)
  );
}

/** 判断 `origin` 是否是可交给 `buildProgramCFG()` 的 Program NodePath。 */
function isProgramPath(value: unknown): value is ProgramPath {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  // SAFETY: only the Babel NodePath predicate is read; the guard narrows to
  // the exact parameter type accepted by buildProgramCFG().
  const candidate = value as { isProgram?: () => boolean };

  return typeof candidate.isProgram === "function" && candidate.isProgram();
}

/** 判断 `table` 是否实现了绑定键解析接口。 */
function isBindingTable(value: unknown): value is BindingTable {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  // SAFETY: binding tables are identified by their keyOf() method.
  const candidate = value as { keyOf?: unknown };

  return typeof candidate.keyOf === "function";
}

/**
 * 调用边界转移：`Call` / `New` / `OptionalCall` / `TaggedTemplate` 之后，
 * 可能被闭包写入的绑定与未绑定全局都不再可证明。
 */
function callBoundaryTransfer(
  _op: IROp,
  state: AbstractState,
  _module: ModuleIR,
  _values: AbstractValues,
  capturedKeys?: ReadonlySet<string>
) {
  return {
    value: UNKNOWN,
    state: invalidateCallBoundary(state, capturedKeys ?? NO_CAPTURED_KEYS),
    truthiness: "unknown",
  } satisfies TransferResult;
}

const ITERATION_OPS: ReadonlySet<string> = new Set([
  "jsir.for_in_statement",
  "jsir.for_of_statement",
]);

const FUNCTION_BOUNDARY_OPS: ReadonlySet<string> = new Set([
  "jsir.function_declaration",
  "jsir.function_expression",
  "jsir.arrow_function_expression",
  "jsir.object_method",
  "jsir.class_method",
  "jsir.class_private_method",
]);

/** 闭包内的 for-in / for-of 祖先（由内向外，不跨越函数边界）。 */
function iterationAncestors(op: IROp, cache: Map<number, IROp[]>) {
  const cached = cache.get(op.id);

  if (cached) {
    return cached;
  }

  const result: IROp[] = [];
  const seen = new Set<number>([op.id]);
  let block = op.block;

  while (block) {
    const region = block.region;
    const parent = region?.parent;

    if (
      !region ||
      !parent ||
      seen.has(parent.id) ||
      FUNCTION_BOUNDARY_OPS.has(parent.name)
    ) {
      break;
    }

    seen.add(parent.id);

    if (ITERATION_OPS.has(parent.name)) {
      result.push(parent);
    }

    block = parent.block;
  }

  cache.set(op.id, result);

  return result;
}

/** 离开 for-in / for-of 的边：迭代器 / Proxy 钩子可能运行用户代码。 */
function leavingIterationBoundary(
  state: AbstractState,
  sourceLoops: readonly IROp[],
  target: IROp | undefined,
  cache: Map<number, IROp[]>,
  values: AbstractValues,
  capturedKeys: ReadonlySet<string>
) {
  if (sourceLoops.length === 0) {
    return state;
  }

  const targetLoops = new Set(
    (target ? iterationAncestors(target, cache) : []).map((loop) => loop.id)
  );
  const exitsHooks = sourceLoops.some(
    (loop) =>
      !targetLoops.has(loop.id) &&
      !segmentIsDefinitelyPrimitive(loop.segments.right, state, values)
  );

  return exitsHooks ? invalidateCallBoundary(state, capturedKeys) : state;
}

/** 把捕获写入的绑定与未绑定全局降级为 unknown。 */
function invalidateCallBoundary(
  state: AbstractState,
  capturedKeys: ReadonlySet<string>
) {
  let next: AbstractState | null = null;
  for (const key of state.keys()) {
    if (!capturedKeys.has(key) && !key.startsWith("global:")) continue;
    if (!next) next = new Map(state);
    next.set(key, UNKNOWN);
  }
  return next ?? state;
}

/** 循环条件 Region 的真值。 */
function loopTransfer(field: string) {
  const handler: TransferHandler = (op, state, _module, values) => {
    const value = regionValue(op.regions[field], values);
    return {
      value: UNKNOWN,
      state: new Map(state),
      truthiness: abstractTruthiness(value),
    };
  };

  return handler;
}

/** 读取 Region 终结符的值状态。 */
function regionValue(region: IRRegion | undefined, values: AbstractValues) {
  const terminator = region?.block?.ops.at(-1);
  if (terminator?.name !== "jsir.expr_region_end") return UNKNOWN;
  return operandValue(terminator.segments.value, values);
}

/** 读取操作数的值状态。 */
function operandValue(value: IRSegment | undefined, values: AbstractValues) {
  if (!value || typeof value !== "object") return UNKNOWN;
  const definition = Reflect.get(value, "def");
  if (!definition || typeof definition !== "object") return UNKNOWN;
  const id = Reflect.get(definition, "id");
  return typeof id === "number" ? (values.get(id) ?? UNKNOWN) : UNKNOWN;
}

function operatorOf(op: IROp) {
  const operator = op.attributes.operator;
  return typeof operator === "string" ? operator : "";
}

function bindingAttributeOf(op: IROp) {
  const binding = op.attributes.binding;
  return typeof binding === "string" ? binding : null;
}
