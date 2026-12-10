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

import { abstractBinary } from "./abstract-value.js";
import { buildOpCFG } from "./ir-cfg.js";
import type { OpCFG } from "./ir-cfg.js";
import type { IROp, IRRegion, IRSegment, ModuleIR } from "./ir-core.js";
import {
  UNKNOWN,
  abstractTruthiness,
  constantOf,
  constantValue,
  joinValues,
  valuesEqual,
} from "./lattice.js";
import type { AbstractValue } from "./lattice.js";

const DEFAULT_MAX_VISITS = 20_000;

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
  values: AbstractValues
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
  const maxVisits = options.maxVisits ?? DEFAULT_MAX_VISITS;
  const states = new Map<string, AbstractState>();
  const values = new Map<number, AbstractValue>();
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
    const result = transfer(op, state, module, values);

    if (op.results.length > 0) {
      values.set(op.id, result.value);
    }

    for (const edge of cfg.succ.get(point) ?? []) {
      if (edge.kind === "true" && result.truthiness === "false") {
        continue;
      }

      if (edge.kind === "false" && result.truthiness === "true") {
        continue;
      }

      if (joinInto(states, edge.to, result.state, values)) {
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
      next.set(key, value);
      changed = true;

      continue;
    }

    const joined = joinStateValues(next.get(key), value);

    const currentValue = next.get(key) ?? UNKNOWN;

    if (!valuesEqual(joined, currentValue)) {
      next.set(key, joined);
      changed = true;
    }
  }

  if (changed) {
    states.set(point, next);
  }

  return changed;
}

/**
 * 汇合两个抽象值；不同常量直接退化为 unknown，避免循环里的区间无限增长。
 *
 * @param {object | undefined} left
 * @param {object | undefined} right
 * @returns {object}
 */
function joinStateValues(
  left: AbstractValue | undefined,
  right: AbstractValue | undefined
) {
  if (left?.kind === "constant" && right?.kind === "constant") {
    return Object.is(left.value, right.value) ? left : UNKNOWN;
  }

  return joinValues(left ?? UNKNOWN, right ?? UNKNOWN);
}

/**
 * 单个 op 的转移函数。
 *
 * @param {object} op
 * @param {Map} state
 * @param {object} module
 * @param {Map<number, object>} values
 * @returns {{ value: object, state: Map, truthiness: string }}
 */
function transfer(
  op: IROp,
  state: AbstractState,
  module: ModuleIR,
  values: AbstractValues
) {
  const handler = handlerFor(op.name);

  if (handler) {
    return handler(op, state, module, values);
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
  "jsir.identifier": (op, state, module) => {
    const value = module.dynamicScope
      ? UNKNOWN
      : (state.get(bindingAttributeOf(op) ?? "") ?? UNKNOWN);
    const next = new Map(state);

    return {
      value,
      state: next,
      truthiness: abstractTruthiness(value),
    } satisfies TransferResult;
  },
  "jsir.identifier_ref": (_op, state) => ({
    value: UNKNOWN,
    state: new Map(state),
    truthiness: "unknown",
  }),
  "jsir.binary_expression": binaryTransfer,
  "jsir.unary_expression": unaryTransfer,
  "jsir.update_expression": updateTransfer,
  "jsir.assignment_expression": assignmentTransfer,
  "jsir.variable_declarator": declaratorTransfer,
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
  "jsir.logical_expression": (op, state, _m, values) => ({
    value: UNKNOWN,
    state: new Map(state),
    truthiness: abstractTruthiness(operandValue(op.segments.left, values)),
  }),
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

/**
 * 字面量转移。
 *
 * @param {(op: object) => unknown} read
 * @returns {(op: object, state: Map) => object}
 */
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

/**
 * 二元表达式的常量折叠。
 *
 * @param {object} op
 * @param {Map} state
 * @param {object} module
 * @param {Map<number, object>} values
 * @returns {object}
 */
function binaryTransfer(
  op: IROp,
  state: AbstractState,
  _module: ModuleIR,
  values: AbstractValues
) {
  const value = abstractBinary(
    operatorOf(op),
    operandValue(op.segments.left, values),
    operandValue(op.segments.right, values)
  );

  return {
    value,
    state: new Map(state),
    truthiness: abstractTruthiness(value),
  } satisfies TransferResult;
}

/**
 * 一元表达式：只处理可安全计算的常量。
 *
 * @param {object} op
 * @param {Map} state
 * @param {object} module
 * @param {Map<number, object>} values
 * @returns {object}
 */
function unaryTransfer(
  op: IROp,
  state: AbstractState,
  _module: ModuleIR,
  values: AbstractValues
) {
  const argument = operandValue(op.segments.argument, values);
  const constant = constantOf(argument);
  let value = UNKNOWN;

  if (constant.ok) {
    try {
      value = constantValue(applyUnaryOperator(operatorOf(op), constant.value));
    } catch {
      value = UNKNOWN;
    }
  }

  return {
    value,
    state: new Map(state),
    truthiness: abstractTruthiness(value),
  } satisfies TransferResult;
}

/**
 * 应用一元运算符。
 *
 * @param {string} operator
 * @param {unknown} value
 * @returns {unknown}
 */
/**
 * 自增 / 自减：写入未知。
 *
 * @param {object} op
 * @param {Map} state
 * @returns {object}
 */
function updateTransfer(
  op: IROp,
  state: AbstractState,
  _module: ModuleIR,
  _values: AbstractValues
) {
  const key = bindingOf(op.segments.argument);
  const next = new Map(state);

  if (key) {
    next.set(key, UNKNOWN);
  }

  return {
    value: UNKNOWN,
    state: next,
    truthiness: "unknown",
  } satisfies TransferResult;
}

/**
 * 赋值：把右值写入目标绑定。
 *
 * @param {object} op
 * @param {Map} state
 * @param {object} module
 * @param {Map<number, object>} values
 * @returns {object}
 */
function assignmentTransfer(
  op: IROp,
  state: AbstractState,
  _module: ModuleIR,
  values: AbstractValues
) {
  const right = operandValue(op.segments.right, values);
  const key = bindingOf(op.segments.left);
  const next = new Map(state);

  if (key) {
    const value =
      operatorOf(op) === "="
        ? right
        : abstractBinary(
            operatorOf(op).slice(0, -1),
            state.get(key) ?? UNKNOWN,
            right
          );

    next.set(key, value);

    return {
      value,
      state: next,
      truthiness: abstractTruthiness(value),
    } satisfies TransferResult;
  }

  return {
    value: right,
    state: next,
    truthiness: abstractTruthiness(right),
  } satisfies TransferResult;
}

/**
 * `let x = init` 的声明：写入初值。
 *
 * @param {object} op
 * @param {Map} state
 * @param {object} module
 * @param {Map<number, object>} values
 * @returns {object}
 */
function declaratorTransfer(
  op: IROp,
  state: AbstractState,
  _module: ModuleIR,
  values: AbstractValues
) {
  const key = bindingOf(op.segments.id);
  const value = op.segments.init
    ? operandValue(op.segments.init, values)
    : constantValue(undefined);
  const next = new Map(state);

  if (key) {
    next.set(key, value);
  }

  return {
    value,
    state: next,
    truthiness: abstractTruthiness(value),
  } satisfies TransferResult;
}

/**
 * 循环条件 Region 的真值。
 *
 * @param {string} field
 * @returns {(op: object, state: Map, module: object, values: Map) => object}
 */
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

/**
 * 读取 Region 终结符的值状态。
 *
 * @param {object | undefined} region
 * @param {Map<number, object>} values
 * @returns {object}
 */
function regionValue(region: IRRegion | undefined, values: AbstractValues) {
  const terminator = region?.block?.ops.at(-1);

  if (terminator?.name !== "jsir.expr_region_end") {
    return UNKNOWN;
  }

  return operandValue(terminator.segments.value, values);
}

/**
 * 读取操作数的值状态。
 *
 * @param {object | null | undefined} value
 * @param {Map<number, object>} values
 * @returns {object}
 */
function operandValue(value: IRSegment | undefined, values: AbstractValues) {
  if (!value || typeof value !== "object") {
    return UNKNOWN;
  }

  const definition = Reflect.get(value, "def");

  if (!definition || typeof definition !== "object") {
    return UNKNOWN;
  }

  const id = Reflect.get(definition, "id");

  return typeof id === "number" ? (values.get(id) ?? UNKNOWN) : UNKNOWN;
}

/**
 * 读取引用 op 的绑定键。
 *
 * @param {object | null | undefined} value
 * @returns {string | null}
 */
function bindingOf(value: IRSegment | undefined) {
  if (!value || typeof value !== "object") {
    return null;
  }

  const definition = Reflect.get(value, "def");

  if (!definition || typeof definition !== "object") {
    return null;
  }

  const attributes = Reflect.get(definition, "attributes");

  if (!attributes || typeof attributes !== "object") {
    return null;
  }

  const binding = Reflect.get(attributes, "binding");

  return typeof binding === "string" ? binding : null;
}

function operatorOf(op: IROp) {
  const operator = op.attributes.operator;

  return typeof operator === "string" ? operator : "";
}

function bindingAttributeOf(op: IROp) {
  const binding = op.attributes.binding;

  return typeof binding === "string" ? binding : null;
}
