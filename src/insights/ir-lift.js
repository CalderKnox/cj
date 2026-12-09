/**
 * CJIR v2 → AST 的 lifting。
 *
 * 结构递归：Region 直接映射回语句或表达式；trivia 原样挂回节点。
 * 结构错误由 verifier 负责，lift 只在遇到未知 op 时抛出。
 *
 * @module insights/ir-lift
 */

import { cloneTrivia } from "./ir-lower.js";
import { LAYOUT_BY_NAME, UNLOWERED } from "./ir-ops.js";

/**
 * 把一个 `ModuleIR` 提升为 Program 节点。
 *
 * @param {object} module
 * @returns {object} Babel Program 节点
 */
export function liftModule(module) {
  if (!module?.root) {
    throw new TypeError("liftModule() expects a ModuleIR with a root op");
  }

  return liftOp(module.root);
}

/**
 * 提升单个 op。
 *
 * @param {object} op
 * @returns {object} Babel 节点
 */
export function liftOp(op) {
  if (op.name === UNLOWERED) {
    return cloneTrivia(op.origin);
  }

  if (op.name === "jsir.none") {
    return null;
  }

  const layout = LAYOUT_BY_NAME.get(op.name);

  if (!layout) {
    throw new Error(`unknown op ${op.name}`);
  }

  if (layout.name === "jsir.meta_property") {
    return finish(op, {
      type: "MetaProperty",
      meta: identifierNode(op.attributes.meta),
      property: identifierNode(op.attributes.property),
    });
  }

  const node = { type: layout.type };

  for (const field of layout.attrs) {
    if (Object.hasOwn(op.attributes, field)) {
      node[field] = cloneTrivia(op.attributes[field]);
    }
  }

  for (const field of layout.fields) {
    applyField(node, op, field);
  }

  return finish(op, node);
}

/**
 * 把一个字段写回节点。
 *
 * @param {object} node
 * @param {object} op
 * @param {object} field
 */
function applyField(node, op, field) {
  const segment = op.segments[field.field];

  if (field.kind === "value" || field.kind === "ref") {
    if (field.variadic) {
      node[field.field] = (segment ?? []).map(liftValue);

      return;
    }

    node[field.field] = segment ? liftValue(segment) : null;

    return;
  }

  if (field.kind === "stmt_or_expr") {
    const region = op.regions[field.field];

    node[field.field] = region
      ? region.kind === "stmt"
        ? liftStatement(region)
        : liftRegionValue(region)
      : null;

    return;
  }

  if (field.kind === "stmt_or_ref") {
    const region = op.regions[field.field];

    node[field.field] = region
      ? liftStatement(region)
      : segment
        ? liftValue(segment)
        : null;

    return;
  }

  if (field.kind === "stmt") {
    node[field.field] = liftStatement(op.regions[field.field]);

    return;
  }

  if (field.kind === "stmts") {
    node[field.field] = liftStatements(op.regions[field.field]);

    return;
  }

  if (field.kind === "expr") {
    const region = op.regions[field.field];

    node[field.field] = region ? liftRegionValue(region) : null;

    return;
  }

  node[field.field] = liftRegionValues(op.regions[field.field]);
}

/**
 * 把 trivia 挂回节点。
 *
 * @param {object} op
 * @param {object} node
 * @returns {object}
 */
function finish(op, node) {
  for (const key of Object.keys(op.trivia)) {
    node[key] = cloneTrivia(op.trivia[key]);
  }

  return node;
}

/**
 * 提升一个 Value。
 *
 * @param {object} value
 * @returns {object}
 */
function liftValue(value) {
  return value ? liftOp(value.def) : null;
}

/**
 * 提升 stmt Region。
 *
 * @param {object | undefined} region
 * @returns {object | null}
 */
function liftStatement(region) {
  const statement = (region?.block.ops ?? []).find(isStatementOp);

  return statement ? liftOp(statement) : null;
}

/**
 * 提升 stmts Region；只提升语句级 op，表达式 op 由 use-def 链到达。
 *
 * @param {object | undefined} region
 * @returns {object[]}
 */
function liftStatements(region) {
  return (region?.block.ops ?? []).filter(isStatementOp).map(liftOp);
}

/**
 * 判断一个 op 是否是语句级 op。
 *
 * @param {object} op
 * @returns {boolean}
 */
function isStatementOp(op) {
  if (op.name === UNLOWERED) {
    return op.result !== true;
  }

  return LAYOUT_BY_NAME.get(op.name)?.role === "stmt";
}

/**
 * 读取 expr Region 的终结符值。
 *
 * @param {object | undefined} region
 * @returns {object | null}
 */
function liftRegionValue(region) {
  const terminator = lastOp(region);

  if (terminator?.name !== "jsir.expr_region_end") {
    throw new Error(`expr region ${region?.field ?? "?"} has no terminator`);
  }

  return terminator.segments.value
    ? liftValue(terminator.segments.value)
    : null;
}

/**
 * 读取 exprs Region 的终结符值列表。
 *
 * @param {object | undefined} region
 * @returns {object[]}
 */
function liftRegionValues(region) {
  const terminator = lastOp(region);

  if (terminator?.name !== "jsir.exprs_region_end") {
    throw new Error(`exprs region ${region?.field ?? "?"} has no terminator`);
  }

  return (terminator.segments.values ?? []).map(liftValue);
}

/**
 * 取 Region 的终结符。
 *
 * @param {object | undefined} region
 * @returns {object | null}
 */
function lastOp(region) {
  const ops = region?.block.ops ?? [];

  return ops.length > 0 ? ops.at(-1) : null;
}

/**
 * 构造只含名字的 Identifier。
 *
 * @param {string | null} name
 * @returns {object}
 */
function identifierNode(name) {
  return { type: "Identifier", name: name ?? "" };
}
