/**
 * CJIR v2 → AST 的 lifting。
 *
 * 结构递归：Region 直接映射回语句或表达式；trivia 原样挂回节点。
 * 结构错误由 verifier 负责，lift 只在遇到未知 op 时抛出。
 *
 * @module insights/ir-lift
 */

import * as t from "@babel/types";

import type {
  IRAttributeValue,
  IROp,
  IRRegion,
  IRValue,
  ModuleIR,
} from "./ir-core.js";
import { cloneTrivia } from "./ir-lower.js";
import { LAYOUT_BY_NAME, UNLOWERED } from "./ir-ops.js";

type FieldKind =
  | "value"
  | "ref"
  | "stmt_or_expr"
  | "stmt_or_ref"
  | "stmt"
  | "stmts"
  | "expr"
  | "exprs";

interface IRField {
  readonly field: string;
  readonly kind: FieldKind;
  readonly variadic?: boolean;
}

interface IROpLayout {
  readonly name: string;
  readonly type: string;
  readonly role?: string;
  readonly attrs: readonly string[];
  readonly fields: readonly IRField[];
}

/** lift 过程中逐字段写入的候选值。 */
type MutableNodeValue =
  | IRAttributeValue
  | t.Node
  | readonly t.Node[]
  | readonly MutableNodeValue[];

/** 正在构造的 Babel 节点。 */
interface MutableNode {
  type: string;
  [key: string]: MutableNodeValue;
}

type LiftedIRValue = t.Node | readonly t.Node[] | null;

/**
 * 把一个 `ModuleIR` 提升为 Program 节点。
 *
 */
export function liftModule(module: ModuleIR) {
  if (!module?.root) {
    throw new TypeError("liftModule() expects a ModuleIR with a root op");
  }

  const program = liftOp(module.root);

  if (!t.isNode(program) || !t.isProgram(program)) {
    throw new TypeError("liftModule() root did not lower to a Program");
  }

  return program;
}

/**
 * 提升单个 op。
 *
 */
export function liftOp(op: IROp) {
  if (op.name === UNLOWERED) {
    const origin: unknown = cloneTrivia(op.origin);

    if (t.isNode(origin)) {
      return origin;
    }

    return Array.isArray(origin) ? origin.filter(t.isNode) : null;
  }

  if (op.name === "jsir.none") {
    return null;
  }

  // SAFETY: ir-ops registers every op name with the layout shape consumed below.
  const layout = LAYOUT_BY_NAME.get(op.name) as IROpLayout | undefined;

  if (!layout) {
    throw new Error(`unknown op ${op.name}`);
  }

  if (layout.name === "jsir.meta_property") {
    return finish(
      op,
      t.metaProperty(
        identifierNode(Reflect.get(op.attributes, "meta")),
        identifierNode(Reflect.get(op.attributes, "property"))
      )
    );
  }

  // SAFETY: the layout type is a Babel node discriminator registered by ir-ops.
  const node: MutableNode = { type: layout.type };

  for (const field of layout.attrs) {
    if (Object.hasOwn(op.attributes, field)) {
      node[field] = cloneTrivia(Reflect.get(op.attributes, field));
    }
  }

  for (const field of layout.fields) {
    applyField(node, op, field);
  }

  // SAFETY: applyField() materializes all fields required by this Babel op.
  return finish(op, node);
}

/**
 * 把一个字段写回节点。
 *
 */
function applyField(node: MutableNode, op: IROp, field: IRField) {
  const segment = op.segments[field.field];

  if (field.kind === "value" || field.kind === "ref") {
    if (field.variadic) {
      node[field.field] = (Array.isArray(segment) ? segment : [])
        .filter(isIRValue)
        .map(liftValue);

      return;
    }

    node[field.field] = isIRValue(segment) ? liftValue(segment) : null;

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
      : isIRValue(segment)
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
 */
function finish(op: IROp, node: MutableNode | t.Node) {
  for (const key of Object.keys(op.trivia)) {
    Reflect.set(node, key, cloneTrivia(Reflect.get(op.trivia, key)));
  }

  // SAFETY: applyField() materializes every field required by the op's Babel node.
  return node as t.Node;
}

/**
 * 提升一个 Value。
 *
 */
function liftValue(value: IRValue | null | undefined) {
  return value ? liftOp(value.def) : null;
}

/**
 * 提升 stmt Region。
 *
 */
function liftStatement(region: IRRegion | null | undefined) {
  const statement = (region?.block?.ops ?? []).find(isStatementOp);

  return statement ? liftOp(statement) : null;
}

/**
 * 提升 stmts Region；只提升语句级 op，表达式 op 由 use-def 链到达。
 *
 */
function liftStatements(region: IRRegion | null | undefined) {
  const statements: LiftedIRValue[] = [];

  for (const op of (region?.block?.ops ?? []).filter(isStatementOp)) {
    statements.push(liftOp(op));
  }

  return statements;
}

/**
 * 判断一个 op 是否是语句级 op。
 *
 */
function isStatementOp(op: IROp) {
  if (op.name === UNLOWERED) {
    return op.result !== true;
  }

  // SAFETY: ir-ops registers layouts with an optional role marker.
  const layout = LAYOUT_BY_NAME.get(op.name) as IROpLayout | undefined;

  return layout?.role === "stmt";
}

/**
 * 读取 expr Region 的终结符值。
 *
 */
function liftRegionValue(region: IRRegion | null | undefined) {
  const terminator = lastOp(region);

  if (terminator?.name !== "jsir.expr_region_end") {
    throw new Error(`expr region ${region?.field ?? "?"} has no terminator`);
  }

  const value = terminator.segments.value;

  return isIRValue(value) ? liftValue(value) : null;
}

/**
 * 读取 exprs Region 的终结符值列表。
 *
 */
function liftRegionValues(region: IRRegion | null | undefined) {
  const terminator = lastOp(region);

  if (terminator?.name !== "jsir.exprs_region_end") {
    throw new Error(`exprs region ${region?.field ?? "?"} has no terminator`);
  }

  const values = terminator.segments.values;

  const lifted: LiftedIRValue[] = [];

  for (const value of (Array.isArray(values) ? values : []).filter(isIRValue)) {
    const node = liftValue(value);

    if (node) {
      lifted.push(node);
    }
  }

  return lifted;
}

/**
 * 取 Region 的终结符。
 *
 */
function lastOp(region: IRRegion | null | undefined) {
  const ops = region?.block?.ops ?? [];

  return ops.at(-1) ?? null;
}

/**
 * 构造只含名字的 Identifier。
 *
 */
function identifierNode(name: IRAttributeValue) {
  return t.identifier(typeof name === "string" ? name : "");
}

function isIRValue(value: unknown): value is IRValue {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof Reflect.get(value, "def") === "object"
  );
}
