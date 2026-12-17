/**
 * CJIR v2 → AST 的 lifting。
 *
 * 结构递归：Region 直接映射回语句或表达式；trivia 原样挂回节点。
 * 结构错误由 verifier 负责，lift 遇到未知 op、畸形形状或环时抛出。
 *
 * @module insights/ir-lift
 */

import * as t from "@babel/types";

import type {
  IRAttributeValue,
  IROp,
  IRRegion,
  IRSegment,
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
  readonly optional?: boolean;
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

interface LiftContext {
  readonly active: Set<IROp>;
  depth: number;
}

const MAX_LIFT_DEPTH = 4096;
const MAX_TRIVIA_DEPTH = 64;

const SAFE_TRIVIA_KEYS: ReadonlySet<string> = new Set([
  "leadingComments",
  "trailingComments",
  "innerComments",
  "extra",
  "loc",
  "start",
  "end",
  "range",
  "interpreter",
]);

const BOOLEAN_ATTRIBUTES: ReadonlySet<string> = new Set([
  "computed",
  "optional",
  "prefix",
  "delegate",
  "await",
  "generator",
  "async",
  "expression",
  "shorthand",
  "static",
  "tail",
]);

const REQUIRED_ATTRIBUTES = new Map<string, readonly string[]>([
  ["jsir.identifier", ["name"]],
  ["jsir.identifier_ref", ["name"]],
  ["jsir.string_literal", ["value"]],
  ["jsir.numeric_literal", ["value"]],
  ["jsir.boolean_literal", ["value"]],
  ["jsir.big_int_literal", ["value"]],
  ["jsir.directive_literal", ["value"]],
  ["jsir.template_element", ["value"]],
  ["jsir.reg_exp_literal", ["pattern", "flags"]],
  ["jsir.meta_property", ["meta", "property"]],
  ["jsir.unary_expression", ["operator"]],
  ["jsir.update_expression", ["operator"]],
  ["jsir.binary_expression", ["operator"]],
  ["jsir.logical_expression", ["operator"]],
  ["jsir.assignment_expression", ["operator"]],
  ["jsir.variable_declaration", ["kind"]],
  ["jsir.program", ["sourceType"]],
  [UNLOWERED, ["node_type", "family", "reason"]],
]);

/**
 * 把一个 `ModuleIR` 提升为 Program 节点。
 *
 */
export function liftModule(module: ModuleIR) {
  if (
    module === null ||
    typeof module !== "object" ||
    module.root === null ||
    typeof module.root !== "object" ||
    Array.isArray(module.root)
  ) {
    throw new TypeError("liftModule() expects a ModuleIR with a root op");
  }

  const context: LiftContext = { active: new Set<IROp>(), depth: 0 };
  const program = liftOpWithContext(module.root, context);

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
  const context: LiftContext = { active: new Set<IROp>(), depth: 0 };

  return liftOpWithContext(op, context);
}

function liftOpWithContext(op: IROp, context: LiftContext) {
  if (
    op === null ||
    typeof op !== "object" ||
    Array.isArray(op) ||
    typeof op.name !== "string" ||
    op.name.length === 0
  ) {
    throw new TypeError("liftOp() expects an IROp with a name");
  }

  if (context.active.has(op)) {
    throw new Error(`liftOp() detected a cyclic op graph at ${op.name}`);
  }

  if (context.depth >= MAX_LIFT_DEPTH) {
    throw new RangeError("liftOp() op nesting depth exceeded");
  }

  context.active.add(op);
  context.depth++;

  try {
    return liftOpInner(op, context);
  } finally {
    context.active.delete(op);
    context.depth--;
  }
}

function liftOpInner(op: IROp, context: LiftContext) {
  if (op.name === "jsir.none") {
    return null;
  }

  const layout = LAYOUT_BY_NAME.get(op.name);

  if (!layout) {
    throw new Error(`unknown op ${op.name}`);
  }

  validateOpContainers(op);

  if (op.name === UNLOWERED) {
    validateAttributes(op, layout);

    const origin: unknown = op.origin;

    if (!t.isNode(origin)) {
      throw new TypeError("unlowered op origin must be a Babel node");
    }

    const cloned: unknown = cloneTrivia(origin);

    if (!t.isNode(cloned)) {
      throw new TypeError("unlowered op origin could not be cloned");
    }

    return cloned;
  }

  validateAttributes(op, layout);

  if (layout.name === "jsir.meta_property") {
    return finish(
      op,
      t.metaProperty(
        identifierNode(requiredStringAttribute(op, "meta")),
        identifierNode(requiredStringAttribute(op, "property"))
      ),
      layout
    );
  }

  // SAFETY: the layout type is a Babel node discriminator registered by ir-ops.
  const node: MutableNode = { type: layout.type };

  for (const field of layout.attrs) {
    const value: IRAttributeValue = Reflect.get(op.attributes, field);

    node[field] = cloneTrivia(value);
  }

  for (const field of layout.fields) {
    applyField(node, op, field, layout, context);
  }

  // SAFETY: applyField() materializes all fields required by this Babel op.
  return finish(op, node, layout);
}

function validateOpContainers(op: IROp) {
  for (const [label, value] of [
    ["attributes", op.attributes],
    ["segments", op.segments],
    ["regions", op.regions],
    ["trivia", op.trivia],
  ] as const) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new TypeError(`op ${op.name} ${label} must be an object`);
    }
  }

  if (!Array.isArray(op.operands) || !Array.isArray(op.results)) {
    throw new TypeError(`op ${op.name} operands/results must be arrays`);
  }

  if (
    op.block === null
      ? false
      : typeof op.block !== "object" || Array.isArray(op.block)
  ) {
    throw new TypeError(`op ${op.name} block must be an object or null`);
  }
}

function validateAttributes(op: IROp, layout: IROpLayout) {
  const attrs = op.attributes;
  const allowed = new Set<string>(layout.attrs);
  const identifierLayout =
    layout.type === "Identifier" &&
    (layout.role === "value" || layout.role === "ref");

  if (identifierLayout) {
    allowed.add("binding");
    allowed.add("scope");
  }

  const required = REQUIRED_ATTRIBUTES.get(layout.name) ?? [];

  for (const attr of layout.attrs) {
    if (!Object.hasOwn(attrs, attr)) {
      if (required.includes(attr)) {
        throw new TypeError(`op ${layout.name} missing attribute ${attr}`);
      }

      continue;
    }

    const value: IRAttributeValue = Reflect.get(attrs, attr);

    validateAttribute(layout, attr, value);
  }

  for (const key of Object.keys(attrs)) {
    if (!allowed.has(key)) {
      throw new TypeError(`op ${layout.name} has unexpected attribute ${key}`);
    }

    if (key === "binding" || key === "scope") {
      const value: IRAttributeValue = Reflect.get(attrs, key);

      validateIdentifierMeta(key, value);
    }
  }
}

function validateAttribute(
  layout: IROpLayout,
  attr: string,
  value: IRAttributeValue
) {
  if (BOOLEAN_ATTRIBUTES.has(attr)) {
    if (typeof value !== "boolean") {
      throw new TypeError(`op ${layout.name}.${attr} must be a boolean`);
    }

    return;
  }

  if (attr === "value") {
    validateValueAttribute(layout, value);

    return;
  }

  if (attr === "sourceType") {
    if (value !== "script" && value !== "module") {
      throw new TypeError(`op ${layout.name}.sourceType is invalid`);
    }

    return;
  }

  if (attr === "flags") {
    requireString(value, `${layout.name}.${attr}`, true);

    return;
  }

  requireString(value, `${layout.name}.${attr}`, false);
}

function validateValueAttribute(layout: IROpLayout, value: IRAttributeValue) {
  switch (layout.name) {
    case "jsir.string_literal":
    case "jsir.directive_literal": {
      requireString(value, `${layout.name}.value`, true);

      return;
    }

    case "jsir.big_int_literal": {
      if (typeof value !== "string" && typeof value !== "bigint") {
        throw new TypeError(`${layout.name}.value must be a bigint or string`);
      }

      return;
    }

    case "jsir.numeric_literal": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new TypeError(`${layout.name}.value must be a finite number`);
      }

      return;
    }

    case "jsir.boolean_literal": {
      if (typeof value !== "boolean") {
        throw new TypeError(`${layout.name}.value must be a boolean`);
      }

      return;
    }

    case "jsir.template_element": {
      validateTemplateElementValue(value);

      return;
    }

    default: {
      requireString(value, `${layout.name}.value`, true);
    }
  }
}

function validateTemplateElementValue(value: IRAttributeValue) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("jsir.template_element.value must be an object");
  }

  for (const key of Object.keys(value)) {
    if (key !== "raw" && key !== "cooked") {
      throw new TypeError(`jsir.template_element.value has unknown key ${key}`);
    }
  }

  const raw: unknown = Reflect.get(value, "raw");
  const cooked: unknown = Reflect.get(value, "cooked");

  if (typeof raw !== "string") {
    throw new TypeError("jsir.template_element.value.raw must be a string");
  }

  if (cooked !== null && typeof cooked !== "string") {
    throw new TypeError(
      "jsir.template_element.value.cooked must be a string or null"
    );
  }
}

function validateIdentifierMeta(key: string, value: IRAttributeValue) {
  if (key === "binding") {
    if (value !== null && typeof value !== "string") {
      throw new TypeError("identifier.binding must be a string or null");
    }

    return;
  }

  if (value !== "none" && value !== "lexical" && value !== "dynamic") {
    throw new TypeError("identifier.scope is invalid");
  }
}

function requireString(
  value: IRAttributeValue,
  label: string,
  allowEmpty: boolean
) {
  if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
    throw new TypeError(
      `${label} must be a ${allowEmpty ? "" : "non-empty "}string`
    );
  }

  return value;
}

function requiredStringAttribute(op: IROp, attr: string) {
  const value: IRAttributeValue = Reflect.get(op.attributes, attr);

  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`op ${op.name} attribute ${attr} must be a string`);
  }

  return value;
}

/**
 * 把一个字段写回节点。
 *
 */
function applyField(
  node: MutableNode,
  op: IROp,
  field: IRField,
  layout: IROpLayout,
  context: LiftContext
) {
  const label = `${layout.name}.${field.field}`;
  const segment = op.segments[field.field];

  if (field.kind === "value" || field.kind === "ref") {
    applyValueField(node, field, label, segment, context);

    return;
  }

  if (field.kind === "stmt_or_expr") {
    const region = op.regions[field.field];

    if (segment !== null && segment !== undefined) {
      throw new TypeError(`op ${label} must not carry both region and segment`);
    }

    if (region === null || region === undefined) {
      if (field.optional) {
        node[field.field] = null;

        return;
      }

      throw new TypeError(`op ${label} missing required region`);
    }

    const checked = requireRegion(region, ["stmt", "expr"], label);

    node[field.field] =
      checked.kind === "stmt"
        ? liftStatement(checked, context, label)
        : liftRegionValue(checked, context, label);

    return;
  }

  if (field.kind === "stmt_or_ref") {
    const region = op.regions[field.field];
    const hasRegion = region !== null && region !== undefined;
    const hasSegment = segment !== null && segment !== undefined;

    if (hasRegion && hasSegment) {
      throw new TypeError(`op ${label} must not carry both region and segment`);
    }

    if (hasRegion) {
      const checked = requireRegion(region, ["stmt"], label);

      node[field.field] = liftStatement(checked, context, label);

      return;
    }

    if (hasSegment) {
      node[field.field] = liftValue(requireIRValue(segment, label), context);

      return;
    }

    if (field.optional) {
      node[field.field] = null;

      return;
    }

    throw new TypeError(`op ${label} missing required field`);
  }

  const region = op.regions[field.field];

  if (field.kind === "stmts") {
    if (region === null || region === undefined) {
      if (field.optional) {
        node[field.field] = [];

        return;
      }

      throw new TypeError(`op ${label} missing required region`);
    }

    node[field.field] = liftStatements(
      requireRegion(region, ["stmts"], label),
      context,
      label
    );

    return;
  }

  if (region === null || region === undefined) {
    if (field.optional) {
      node[field.field] = field.kind === "exprs" ? [] : null;

      return;
    }

    throw new TypeError(`op ${label} missing required region`);
  }

  if (field.kind === "stmt") {
    node[field.field] = liftStatement(
      requireRegion(region, ["stmt"], label),
      context,
      label
    );

    return;
  }

  if (field.kind === "expr") {
    node[field.field] = liftRegionValue(
      requireRegion(region, ["expr"], label),
      context,
      label
    );

    return;
  }

  node[field.field] = liftRegionValues(
    requireRegion(region, ["exprs"], label),
    context,
    label
  );
}

function applyValueField(
  node: MutableNode,
  field: IRField,
  label: string,
  segment: IRSegment | undefined,
  context: LiftContext
) {
  if (field.variadic) {
    if (!Array.isArray(segment)) {
      throw new TypeError(`op ${label} must be a value array`);
    }

    node[field.field] = segment.map((entry) =>
      liftValue(requireIRValue(entry, label), context)
    );

    return;
  }

  if (segment === null || segment === undefined) {
    if (field.optional) {
      node[field.field] = null;

      return;
    }

    throw new TypeError(`op ${label} missing required field`);
  }

  node[field.field] = liftValue(requireIRValue(segment, label), context);
}

function requireRegion(
  region: IRRegion,
  kinds: readonly string[],
  label: string
) {
  if (region === null || typeof region !== "object" || Array.isArray(region)) {
    throw new TypeError(`op ${label} region must be an object`);
  }

  const kind: unknown = Reflect.get(region, "kind");

  if (typeof kind !== "string" || !kinds.includes(kind)) {
    throw new TypeError(
      `op ${label} region has unexpected kind ${String(kind)}`
    );
  }

  const block: unknown = Reflect.get(region, "block");

  if (
    block === null ||
    block === undefined ||
    typeof block !== "object" ||
    Array.isArray(block)
  ) {
    throw new TypeError(`op ${label} region needs a block`);
  }

  const ops: unknown = Reflect.get(block, "ops");

  if (!Array.isArray(ops)) {
    throw new TypeError(`op ${label} region block needs ops`);
  }

  return region;
}

function regionOps(region: IRRegion, label: string) {
  const block = region.block;

  if (
    block === null ||
    block === undefined ||
    typeof block !== "object" ||
    !Array.isArray(block.ops)
  ) {
    throw new TypeError(`op ${label} region block needs ops`);
  }

  for (const child of block.ops) {
    validateBlockOp(child, label);
  }

  return block.ops;
}

function validateBlockOp(child: IROp, label: string) {
  if (
    child === null ||
    typeof child !== "object" ||
    Array.isArray(child) ||
    typeof child.name !== "string" ||
    child.name.length === 0
  ) {
    throw new TypeError(`op ${label} region contains a malformed child`);
  }

  if (child.name === "jsir.none") {
    return;
  }

  const layout = LAYOUT_BY_NAME.get(child.name);

  if (!layout) {
    throw new Error(`unknown op ${child.name}`);
  }

  validateOpContainers(child);
  validateAttributes(child, layout);
}

/**
 * 把 trivia 挂回节点。
 *
 */
function finish(op: IROp, node: MutableNode | t.Node, layout: IROpLayout) {
  const trivia = op.trivia;

  if (trivia === null || typeof trivia !== "object" || Array.isArray(trivia)) {
    throw new TypeError(`op ${op.name} trivia must be an object`);
  }

  for (const key of Object.keys(trivia)) {
    const value: IRAttributeValue = Reflect.get(trivia, key);

    if (!isAllowedTriviaKey(layout, key, value)) {
      throw new TypeError(`disallowed trivia key ${key}`);
    }

    validateTriviaValue(key, value);

    Object.defineProperty(node, key, {
      value: cloneTrivia(value),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  // SAFETY: applyField() materializes every field required by the op's Babel node.
  return node as t.Node;
}

function isAllowedTriviaKey(
  layout: IROpLayout,
  key: string,
  value: IRAttributeValue
) {
  if (SAFE_TRIVIA_KEYS.has(key)) {
    return true;
  }

  if (key === "method") {
    return typeof value === "boolean";
  }

  if (key === "id") {
    return value === null || value === undefined;
  }

  const structural = new Set<string>([
    ...layout.attrs,
    ...layout.fields.map((field) => field.field),
  ]);

  if (structural.has(key)) {
    return false;
  }

  const fields: unknown = Reflect.get(t.NODE_FIELDS, layout.type);

  if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
    return false;
  }

  return Object.hasOwn(fields, key);
}

function validateTriviaValue(key: string, value: IRAttributeValue) {
  if (value === null || value === undefined) {
    return;
  }

  if (key === "start" || key === "end") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new TypeError(`trivia.${key} must be a finite number`);
    }

    return;
  }

  if (key === "range") {
    if (
      !Array.isArray(value) ||
      value.length !== 2 ||
      value.some(
        (entry) => typeof entry !== "number" || !Number.isFinite(entry)
      )
    ) {
      throw new TypeError("trivia.range must contain two finite numbers");
    }

    return;
  }

  if (
    key === "leadingComments" ||
    key === "trailingComments" ||
    key === "innerComments"
  ) {
    validateCommentList(key, value);

    return;
  }

  if (key === "interpreter") {
    validateInterpreter(value);

    return;
  }

  if (key === "loc") {
    validateLocation(value);

    return;
  }

  validateDataValue(value, `trivia.${key}`, new Set<IRAttributeValue>(), 0);
}

function validateLocation(value: IRAttributeValue) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("trivia.loc must be an object");
  }

  for (const endpoint of ["start", "end"]) {
    const point: unknown = Reflect.get(value, endpoint);

    if (
      point === null ||
      point === undefined ||
      typeof point !== "object" ||
      Array.isArray(point)
    ) {
      throw new TypeError(`trivia.loc.${endpoint} must be an object`);
    }

    const line: unknown = Reflect.get(point, "line");
    const column: unknown = Reflect.get(point, "column");
    const index: unknown = Reflect.get(point, "index");

    if (
      typeof line !== "number" ||
      !Number.isFinite(line) ||
      typeof column !== "number" ||
      !Number.isFinite(column)
    ) {
      throw new TypeError(`trivia.loc.${endpoint} coordinates are invalid`);
    }

    if (
      index !== null &&
      index !== undefined &&
      (typeof index !== "number" || !Number.isFinite(index))
    ) {
      throw new TypeError(`trivia.loc.${endpoint}.index is invalid`);
    }
  }

  for (const key of ["filename", "identifierName"]) {
    const field: unknown = Reflect.get(value, key);

    if (field !== null && field !== undefined && typeof field !== "string") {
      throw new TypeError(`trivia.loc.${key} must be a string or null`);
    }
  }
}

function validateCommentList(key: string, value: IRAttributeValue) {
  if (!Array.isArray(value)) {
    throw new TypeError(`trivia.${key} must be an array`);
  }

  for (const entry of value) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new TypeError(`trivia.${key} contains a malformed comment`);
    }

    const type: unknown = Reflect.get(entry, "type");
    const text: unknown = Reflect.get(entry, "value");

    if (
      (type !== "CommentLine" && type !== "CommentBlock") ||
      typeof text !== "string"
    ) {
      throw new TypeError(`trivia.${key} contains a malformed comment`);
    }

    validateDataValue(entry, `trivia.${key}`, new Set<IRAttributeValue>(), 0);
  }
}

function validateInterpreter(value: IRAttributeValue) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("trivia.interpreter must be an object");
  }

  const type: unknown = Reflect.get(value, "type");
  const text: unknown = Reflect.get(value, "value");

  if (type !== "InterpreterDirective" || typeof text !== "string") {
    throw new TypeError("trivia.interpreter is malformed");
  }

  validateDataValue(
    value,
    "trivia.interpreter",
    new Set<IRAttributeValue>(),
    0
  );
}

function validateDataValue(
  value: IRAttributeValue,
  label: string,
  stack: Set<IRAttributeValue>,
  depth: number
) {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return;
  }

  if (typeof value !== "object") {
    throw new TypeError(`${label} contains an unsupported value`);
  }

  if (depth >= MAX_TRIVIA_DEPTH) {
    throw new RangeError(`${label} depth exceeded`);
  }

  if (stack.has(value)) {
    throw new TypeError(`${label} contains a cycle`);
  }

  stack.add(value);

  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        const entry: IRAttributeValue = Reflect.get(value, index);

        validateDataValue(entry, label, stack, depth + 1);
      }

      return;
    }

    for (const key of Object.keys(value)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        throw new TypeError(`${label} contains a forbidden key ${key}`);
      }

      const child: IRAttributeValue = Reflect.get(value, key);

      validateDataValue(child, label, stack, depth + 1);
    }
  } finally {
    stack.delete(value);
  }
}

/**
 * 提升一个 Value。
 *
 */
function liftValue(value: IRValue, context: LiftContext) {
  return liftOpWithContext(value.def, context);
}

/**
 * 提升 stmt Region。
 *
 */
function liftStatement(region: IRRegion, context: LiftContext, label: string) {
  const ops = regionOps(region, label);
  const statements = ops.filter(isStatementOp);

  if (statements.length !== 1) {
    throw new TypeError(
      `stmt region ${label} must contain exactly one statement`
    );
  }

  const [statement] = statements;

  if (!statement) {
    throw new TypeError(`stmt region ${label} has no statement`);
  }

  const lifted = liftOpWithContext(statement, context);

  if (!t.isNode(lifted)) {
    throw new TypeError(`stmt region ${label} did not lift to a node`);
  }

  return lifted;
}

/**
 * 提升 stmts Region；只提升语句级 op，表达式 op 由 use-def 链到达。
 *
 */
function liftStatements(region: IRRegion, context: LiftContext, label: string) {
  const statements: t.Node[] = [];

  for (const op of regionOps(region, label).filter(isStatementOp)) {
    const lifted = liftOpWithContext(op, context);

    if (!t.isNode(lifted)) {
      throw new TypeError(`stmts region ${label} did not lift to a node`);
    }

    statements.push(lifted);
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
function liftRegionValue(
  region: IRRegion,
  context: LiftContext,
  label: string
) {
  const terminator = lastOp(region, label);

  if (terminator?.name !== "jsir.expr_region_end") {
    throw new Error(`expr region ${label} has no terminator`);
  }

  validateTerminator(terminator);

  const value = requireIRValue(terminator.segments.value, label);

  return liftValue(value, context);
}

/**
 * 读取 exprs Region 的终结符值列表。
 *
 */
function liftRegionValues(
  region: IRRegion,
  context: LiftContext,
  label: string
) {
  const terminator = lastOp(region, label);

  if (terminator?.name !== "jsir.exprs_region_end") {
    throw new Error(`exprs region ${label} has no terminator`);
  }

  validateTerminator(terminator);

  const values = terminator.segments.values;

  if (!Array.isArray(values)) {
    throw new TypeError(
      `exprs region ${label} terminator values must be an array`
    );
  }

  const lifted: t.Node[] = [];

  for (const value of values) {
    const node = liftValue(requireIRValue(value, label), context);

    if (!t.isNode(node)) {
      throw new TypeError(`exprs region ${label} did not lift to a node`);
    }

    lifted.push(node);
  }

  return lifted;
}

function validateTerminator(terminator: IROp) {
  validateOpContainers(terminator);

  const layout =
    terminator.name === "jsir.expr_region_end" ||
    terminator.name === "jsir.exprs_region_end"
      ? LAYOUT_BY_NAME.get(terminator.name)
      : undefined;

  if (!layout) {
    throw new Error(`unknown terminator op ${terminator.name}`);
  }

  validateAttributes(terminator, layout);
}

/**
 * 取 Region 的终结符。
 *
 */
function lastOp(region: IRRegion, label: string) {
  const ops = regionOps(region, label);

  return ops.at(-1) ?? null;
}

/**
 * 构造只含名字的 Identifier。
 *
 */
function identifierNode(name: string) {
  return t.identifier(name);
}

function requireIRValue(segment: IRSegment | undefined, label: string) {
  if (!isIRValue(segment)) {
    throw new TypeError(`malformed IR value for ${label}`);
  }

  return segment;
}

function isIRValue(segment: IRSegment | undefined): segment is IRValue {
  if (
    segment === null ||
    segment === undefined ||
    typeof segment !== "object" ||
    Array.isArray(segment)
  ) {
    return false;
  }

  const id: unknown = Reflect.get(segment, "id");
  const def: unknown = Reflect.get(segment, "def");

  if (typeof id !== "number" || !Number.isSafeInteger(id)) {
    return false;
  }

  if (def === null || typeof def !== "object" || Array.isArray(def)) {
    return false;
  }

  const name: unknown = Reflect.get(def, "name");

  return typeof name === "string" && name.length > 0;
}
