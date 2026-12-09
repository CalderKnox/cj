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
import {
  UNKNOWN,
  abstractTruthiness,
  constantOf,
  constantValue,
  joinValues,
  valuesEqual,
} from "./lattice.js";

const DEFAULT_MAX_VISITS = 20_000;

/**
 * 在 `ModuleIR` 上运行数据流。
 *
 * @param {object} module
 * @param {{ maxVisits?: number }} [options]
 * @returns {{ cfg: object, states: Map<string, Map>,
 *   values: Map<number, object>, converged: boolean, visits: number }}
 */
export function runDataflow(module, options = {}) {
  const cfg = buildOpCFG(module);
  const maxVisits = options.maxVisits ?? DEFAULT_MAX_VISITS;
  const states = new Map();
  const values = new Map();
  const queue = [];
  const queued = new Set();

  const enqueue = (point) => {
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
  };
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
function joinInto(states, point, incoming, _values) {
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

    if (!valuesEqual(joined, next.get(key))) {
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
function joinStateValues(left, right) {
  if (left?.kind === "constant" && right?.kind === "constant") {
    return Object.is(left.value, right.value) ? left : UNKNOWN;
  }

  return joinValues(left, right);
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
function transfer(op, state, module, values) {
  const handler = TRANSFERS[op.name];

  if (handler) {
    return handler(op, state, module, values);
  }

  return { value: UNKNOWN, state, truthiness: "unknown" };
}

const TRANSFERS = {
  "jsir.numeric_literal": literal((op) => op.attributes.value),
  "jsir.string_literal": literal((op) => op.attributes.value),
  "jsir.boolean_literal": literal((op) => op.attributes.value),
  "jsir.big_int_literal": literal((op) => op.attributes.value),
  "jsir.directive_literal": literal((op) => op.attributes.value),
  "jsir.null_literal": literal(() => null),
  "jsir.none": (_op, state) => ({
    value: UNKNOWN,
    state: new Map(state),
    truthiness: "unknown",
  }),
  "jsir.identifier": (op, state, module) => {
    const value = module.dynamicScope
      ? UNKNOWN
      : (state.get(op.attributes.binding) ?? UNKNOWN);
    const next = new Map(state);

    return { value, state: next, truthiness: abstractTruthiness(value) };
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
};

/**
 * 字面量转移。
 *
 * @param {(op: object) => unknown} read
 * @returns {(op: object, state: Map) => object}
 */
function literal(read) {
  return (op, state) => {
    const value = constantValue(read(op));

    return {
      value,
      state: new Map(state),
      truthiness: abstractTruthiness(value),
    };
  };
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
function binaryTransfer(op, state, _module, values) {
  const value = abstractBinary(
    op.attributes.operator,
    operandValue(op.segments.left, values),
    operandValue(op.segments.right, values)
  );

  return {
    value,
    state: new Map(state),
    truthiness: abstractTruthiness(value),
  };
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
function unaryTransfer(op, state, _module, values) {
  const argument = operandValue(op.segments.argument, values);
  const constant = constantOf(argument);
  let value = UNKNOWN;

  if (constant.ok) {
    try {
      value = constantValue(applyUnary(op.attributes.operator, constant.value));
    } catch {
      value = UNKNOWN;
    }
  }

  return {
    value,
    state: new Map(state),
    truthiness: abstractTruthiness(value),
  };
}

/**
 * 应用一元运算符。
 *
 * @param {string} operator
 * @param {unknown} value
 * @returns {unknown}
 */
const UNARY = {
  "!": (value) => !value,
  "-": (value) => -value,
  "+": (value) => +value,
  "~": (value) => ~value,
  typeof: (value) => typeof value,
  void: () => {},
};

/**
 * 应用一元运算符。
 *
 * @param {string} operator
 * @param {unknown} value
 * @returns {unknown}
 */
function applyUnary(operator, value) {
  const apply = UNARY[operator];

  if (!apply) {
    throw new Error(`unsupported unary operator ${operator}`);
  }

  return apply(value);
}

/**
 * 自增 / 自减：写入未知。
 *
 * @param {object} op
 * @param {Map} state
 * @returns {object}
 */
function updateTransfer(op, state) {
  const key = bindingOf(op.segments.argument);
  const next = new Map(state);

  if (key) {
    next.set(key, UNKNOWN);
  }

  return { value: UNKNOWN, state: next, truthiness: "unknown" };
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
function assignmentTransfer(op, state, _module, values) {
  const right = operandValue(op.segments.right, values);
  const key = bindingOf(op.segments.left);
  const next = new Map(state);

  if (key) {
    const value =
      op.attributes.operator === "="
        ? right
        : abstractBinary(
            op.attributes.operator.slice(0, -1),
            state.get(key) ?? UNKNOWN,
            right
          );

    next.set(key, value);

    return { value, state: next, truthiness: abstractTruthiness(value) };
  }

  return { value: right, state: next, truthiness: abstractTruthiness(right) };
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
function declaratorTransfer(op, state, _module, values) {
  const key = bindingOf(op.segments.id);
  const value = op.segments.init
    ? operandValue(op.segments.init, values)
    : constantValue(undefined);
  const next = new Map(state);

  if (key) {
    next.set(key, value);
  }

  return { value, state: next, truthiness: abstractTruthiness(value) };
}

/**
 * 循环条件 Region 的真值。
 *
 * @param {string} field
 * @returns {(op: object, state: Map, module: object, values: Map) => object}
 */
function loopTransfer(field) {
  return (op, state, _module, values) => {
    const value = regionValue(op.regions[field], values);

    return {
      value: UNKNOWN,
      state: new Map(state),
      truthiness: abstractTruthiness(value),
    };
  };
}

/**
 * 读取 Region 终结符的值状态。
 *
 * @param {object | undefined} region
 * @param {Map<number, object>} values
 * @returns {object}
 */
function regionValue(region, values) {
  const terminator = region?.block.ops.at(-1);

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
function operandValue(value, values) {
  return value ? (values.get(value.def.id) ?? UNKNOWN) : UNKNOWN;
}

/**
 * 读取引用 op 的绑定键。
 *
 * @param {object | null | undefined} value
 * @returns {string | null}
 */
function bindingOf(value) {
  return value?.def?.attributes?.binding ?? null;
}
