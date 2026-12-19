/**
 * AST → CJIR v2 的 lowering。
 *
 * 单一通用遍历器：节点类型到 op 的映射全部来自 `ir-ops.ts` 的布局表。
 * 未覆盖的节点包装为 `jsir.unlowered`，保证每一阶段往返都成立。
 *
 * @module insights/ir-lower
 */

import type { Binding } from "@babel/traverse";
import * as t from "@babel/types";

import {
  addOp,
  createModule,
  createOp,
  createRegion,
  registerOp,
} from "./ir-core.js";
import type {
  IRBlock,
  IRAttributeValue,
  IRAttributes,
  IRSegment,
  IRValue,
  ModuleIR,
} from "./ir-core.js";
import { UNLOWERED, coverageRecords, familyOf, layoutFor } from "./ir-ops.js";
import type { LayoutField, LayoutLookupRole, OpLayout } from "./ir-ops.js";
import { staticKeyOf } from "./op-ast.js";
import type { BindingTable } from "./op-symbol.js";

interface LowerPath {
  readonly node: t.Node | null;
  readonly scope: {
    readonly getBinding: (name: string) => Binding | null | undefined;
  };
}

interface LowerProgramOptions {
  readonly table?: BindingTable;
  readonly sourceHash?: string;
  readonly astVersion?: number;
}

type LowerElement = (
  context: LowerContext,
  path: LowerPath | null,
  role: LayoutLookupRole
) => IRValue | null;

type LowerExpression = (
  context: LowerContext,
  path: LowerPath | null | undefined,
  role: LayoutLookupRole
) => IRValue | null;

interface LowerContext {
  readonly module: ModuleIR;
  readonly table: BindingTable;
  readonly dynamic: boolean;
  block: IRBlock | null;
}

/** CJIR 中可持久化的 source span。 */
export interface IRSourceSpan {
  readonly start: number | null;
  readonly end: number | null;
  readonly line: number;
  readonly column: number;
}

/**
 * 把 Program 的 NodePath 降级为 `ModuleIR`。
 *
 * 调用方必须先完成一次 `@babel/traverse` 以建立作用域；本函数不调用
 * `scope.crawl()`，也不发起独立遍历。
 */
export function lowerProgram(
  programPath: LowerPath | null | undefined,
  options: LowerProgramOptions = {}
) {
  const node = programPath?.node;

  if (!node || !t.isProgram(node)) {
    throw new TypeError("lowerProgram() expects a Program NodePath");
  }

  if (!options.table) {
    throw new TypeError("lowerProgram() requires a binding table");
  }

  const module = createModule({
    table: options.table,
    sourceHash: options.sourceHash,
    astVersion: options.astVersion,
    coverage: coverageRecords(),
    origin: programPath,
  });
  const dynamic = containsDynamicScope(node);

  module.dynamicScope = dynamic;
  const context: LowerContext = {
    module,
    table: options.table,
    dynamic,
    block: null,
  };
  const layout = layoutFor("Program", "root");

  if (!layout) {
    throw new Error("CJIR op table is missing the Program root layout");
  }

  const root = buildOp(context, layout, programPath);

  module.root = root;

  return module;
}

/** 按布局构造一个 op；字段顺序即操作数顺序与 Region 顺序。 */
function buildOp(context: LowerContext, layout: OpLayout, path: LowerPath) {
  const node = path.node;

  if (!node) {
    throw new TypeError("buildOp() expects a path with a concrete node");
  }

  const op = createOp(context.module, {
    name: layout.name,
    block: context.block,
    attributes: attributesOf(node, layout),
    span: spanOf(node),
    trivia: triviaOf(node, layout),
    result: layout.produces,
    origin: node,
  });

  op.segments = {};

  for (const field of loweringFields(layout, node)) {
    op.segments[field.field] = fillField(context, op, path, field);
  }

  op.operands = flattenSegments(op.segments, layout.fields);

  return registerOp(context.module, op);
}

/** 运行期求值顺序与布局字段顺序不一致时的字段顺序。 */
function loweringFields(layout: OpLayout, node: t.Node | null) {
  if (
    layout.name === "jsir.variable_declarator" &&
    t.isVariableDeclarator(node)
  ) {
    return reorderFields(layout.fields, ["init", "id"]);
  }

  if (
    layout.name === "jsir.assignment_pattern_ref" &&
    t.isAssignmentPattern(node) &&
    isDestructuringTarget(node.left)
  ) {
    return reorderFields(layout.fields, ["right", "left"]);
  }

  if (
    layout.name === "jsir.assignment_expression" &&
    t.isAssignmentExpression(node) &&
    isDestructuringTarget(node.left)
  ) {
    return reorderFields(layout.fields, ["right", "left"]);
  }

  if (
    layout.name === "jsir.for_in_statement" ||
    layout.name === "jsir.for_of_statement"
  ) {
    return reorderFields(layout.fields, ["right", "left"]);
  }

  return layout.fields;
}

/** 把指定字段提前，其余字段保持相对顺序。 */
function reorderFields(
  fields: readonly LayoutField[],
  leading: readonly string[]
) {
  const ordered: LayoutField[] = [];

  for (const name of leading) {
    const field = fields.find((entry) => entry.field === name);

    if (field) {
      ordered.push(field);
    }
  }

  for (const field of fields) {
    if (!leading.includes(field.field)) {
      ordered.push(field);
    }
  }

  return ordered;
}

/** 解构赋值目标（对象 / 数组模式）先求值右侧。 */
function isDestructuringTarget(node: t.Node | null | undefined): boolean {
  if (!node) {
    return false;
  }

  if (t.isParenthesizedExpression(node)) {
    return isDestructuringTarget(node.expression);
  }

  return t.isObjectPattern(node) || t.isArrayPattern(node);
}

/** 读取 op 的结构属性。 */
function attributesOf(node: t.Node, layout: OpLayout) {
  if (layout.name === "jsir.meta_property" && t.isMetaProperty(node)) {
    return {
      meta: node.meta.name,
      property: node.property.name,
    };
  }

  const attributes: IRAttributes = {};

  for (const field of layout.attrs) {
    const value: IRAttributeValue = Reflect.get(node, field);

    if (value !== undefined) {
      attributes[field] = cloneTrivia(value);
    }
  }

  if (t.isIdentifier(node) && layout.produces) {
    attributes.binding = null;
    attributes.scope = "none";
  }

  return attributes;
}

/** 判断节点是否声明了计算属性键。 */
function isComputed(path: LowerPath) {
  return Boolean(path.node && Reflect.get(path.node, "computed") === true);
}

/** 填充一个字段，返回 Value、Value[] 或 null。 */
function fillField(
  context: LowerContext,
  op: ReturnType<typeof createOp>,
  path: LowerPath,
  field: LayoutField
) {
  if (field.kind === "value" || field.kind === "ref") {
    const role =
      field.role === "property" && isComputed(path)
        ? "value"
        : (field.role ?? field.kind);

    if (field.variadic) {
      return childrenOf(path, field.field).map((child) => {
        const lowered = lowerElement(context, child, role);

        emitCoercionBoundary(context, op, path, field, child, lowered);

        return lowered;
      });
    }

    const child = childOf(path, field.field);
    const lowered = child ? lowerExpression(context, child, role) : null;

    if (child) {
      emitCoercionBoundary(context, op, path, field, child, lowered);
    }

    return lowered;
  }

  if (field.kind === "stmt_or_expr" || field.kind === "stmt_or_ref") {
    return fillHybridField(context, op, path, field);
  }

  const child = childOf(path, field.field);

  if (!child && field.optional) {
    return null;
  }

  if (field.kind === "stmt") {
    const region = createRegion(context.module, op, field.field, "stmt");
    const saved = context.block;

    context.block = region.block;

    if (child) {
      lowerStatement(context, child);
    }

    context.block = saved;

    return null;
  }

  if (field.kind === "stmts") {
    const region = createRegion(context.module, op, field.field, "stmts");
    const saved = context.block;

    context.block = region.block;
    lowerStatements(context, childrenOf(path, field.field));
    context.block = saved;

    return null;
  }

  const regionKind = field.kind === "expr" ? "expr" : "exprs";
  const region = createRegion(context.module, op, field.field, regionKind);
  const saved = context.block;
  const role = field.role ?? "value";

  context.block = region.block;

  if (field.kind === "expr") {
    const result = child ? lowerExpression(context, child, "value") : null;

    addOp(context.module, {
      name: "jsir.expr_region_end",
      block: region.block,
      operands: result ? [result] : [],
      segments: { value: result },
      span: spanOf(child?.node),
      result: false,
    });
  } else {
    const values = childrenOf(path, field.field).map((entry) =>
      lowerExpression(context, entry, role)
    );
    const operands = values.filter(isIRValue);

    addOp(context.module, {
      name: "jsir.exprs_region_end",
      block: region.block,
      operands,
      segments: { values: operands },
      span: spanOf(path.node),
      result: false,
    });
  }

  context.block = saved;

  return null;
}

/**
 * 填充 `stmt_or_expr` / `stmt_or_ref` 字段：按子节点类型选择 Region 或操作数。
 */
function fillHybridField(
  context: LowerContext,
  op: ReturnType<typeof createOp>,
  path: LowerPath,
  field: LayoutField
) {
  const child = childOf(path, field.field);

  if (!child) {
    return null;
  }

  if (field.kind === "stmt_or_ref") {
    if (t.isVariableDeclaration(child.node)) {
      fillStatementRegion(context, op, field.field, child);

      return null;
    }

    return lowerExpression(context, child, "ref");
  }

  if (!child.node) {
    return null;
  }

  if (isStatementOnly(child.node.type)) {
    fillStatementRegion(context, op, field.field, child);

    return null;
  }

  fillExprRegion(context, op, field.field, child);

  return null;
}

/** 创建一个 stmt Region 并降级其中的语句。 */
function fillStatementRegion(
  context: LowerContext,
  op: ReturnType<typeof createOp>,
  field: string,
  child: LowerPath
) {
  const region = createRegion(context.module, op, field, "stmt");
  const saved = context.block;

  context.block = region.block;
  lowerStatement(context, child);
  context.block = saved;
}

/** 创建一个 expr Region 并写入终结符。 */
function fillExprRegion(
  context: LowerContext,
  op: ReturnType<typeof createOp>,
  field: string,
  child: LowerPath
) {
  const region = createRegion(context.module, op, field, "expr");
  const saved = context.block;

  context.block = region.block;

  const result = lowerExpression(context, child, "value");

  addOp(context.module, {
    name: "jsir.expr_region_end",
    block: region.block,
    operands: result ? [result] : [],
    segments: { value: result },
    span: spanOf(child.node),
    result: false,
  });

  context.block = saved;
}

/** 计算键与模板插值的 ToPropertyKey / ToString 强制转换边界。 */
function emitCoercionBoundary(
  context: LowerContext,
  op: ReturnType<typeof createOp>,
  path: LowerPath,
  field: LayoutField,
  child: LowerPath,
  value: IRValue | null
) {
  if (!value || !needsCoercionBoundary(op.name, path, field)) {
    return;
  }

  addOp(context.module, {
    name: "jsir.coercion_boundary",
    block: context.block,
    operands: [value],
    segments: { value },
    span: spanOf(child.node),
    result: false,
  });
}

/** 判断字段求值后是否需要紧邻的强制转换边界。 */
function needsCoercionBoundary(
  parentName: string,
  path: LowerPath,
  field: LayoutField
) {
  if (parentName === "jsir.template_literal" && field.field === "expressions") {
    return !isTaggedTemplateQuasi(path);
  }

  return (
    isComputed(path) && (field.field === "key" || field.role === "property")
  );
}

/** 标签模板的替换值不做字符串强制转换。 */
function isTaggedTemplateQuasi(path: LowerPath) {
  const parentPath: unknown = Reflect.get(path, "parentPath");

  if (!parentPath || typeof parentPath !== "object") {
    return false;
  }

  const parentNode: unknown = Reflect.get(parentPath, "node");

  if (!t.isNode(parentNode)) {
    return false;
  }

  return (
    t.isTaggedTemplateExpression(parentNode) && parentNode.quasi === path.node
  );
}

/** 判断节点类型是否只有语句角色。 */
function isStatementOnly(type: string) {
  return Boolean(layoutFor(type, "stmt")) && !layoutFor(type, "value");
}

/** 降级数组元素；空位生成 `jsir.none`。 */
const lowerElement: LowerElement = (context, path, role) => {
  if (!path?.node) {
    const none = addOp(context.module, {
      name: "jsir.none",
      block: context.block,
      span: { start: 0, end: 0, line: 0, column: 0 },
      result: true,
    });

    return none.results[0] ?? null;
  }

  return lowerExpression(context, path, role);
};

/** 降级一条语句。 */
function lowerStatement(context: LowerContext, path: LowerPath) {
  const node = path.node;

  if (!node) {
    return;
  }

  const layout = layoutFor(node.type, "stmt");

  if (layout) {
    buildOp(context, layout, path);

    return;
  }

  addOp(context.module, {
    name: UNLOWERED,
    block: context.block,
    attributes: unloweredAttributes(node),
    span: spanOf(node),
    origin: node,
    result: false,
  });
}

/** 降级一个表达式；返回它的 Value。 */
const lowerExpression: LowerExpression = (context, path, role) => {
  const node = path?.node;
  const layout = node ? layoutFor(node.type, role) : null;

  if (!layout) {
    if (!node) {
      return null;
    }

    const lowered = addOp(context.module, {
      name: UNLOWERED,
      block: context.block,
      attributes: unloweredAttributes(node),
      span: spanOf(node),
      origin: node,
      result: true,
    });

    return lowered.results[0] ?? null;
  }

  if (!path) {
    return null;
  }

  const op = buildOp(context, layout, path);
  const identifier = t.isIdentifier(node);

  if (identifier && layout.produces) {
    if (role === "value" || role === "ref") {
      op.attributes.binding = bindingKeyOf(context, path);
      op.attributes.scope = context.dynamic ? "dynamic" : "lexical";
    } else {
      op.attributes.binding = null;
      op.attributes.scope = "none";
    }
  }

  return op.results[0] ?? null;
};

/** 批量降级语句列表。 */
function lowerStatements(context: LowerContext, paths: readonly LowerPath[]) {
  for (const path of paths) {
    lowerStatement(context, path);
  }
}

/** 读取子节点路径；字段缺失或为空时返回 null。 */
function getPathValue(path: LowerPath, field: string) {
  const getter: unknown = Reflect.get(path, "get");

  if (typeof getter !== "function") {
    return null;
  }

  // SAFETY: the runtime getter is NodePath#get after the function check above.
  const getPath = getter as (
    this: LowerPath,
    field: string
  ) => LowerPath | LowerPath[] | null;
  const value = getPath.call(path, field);

  if (Array.isArray(value)) {
    const paths: LowerPath[] = [];

    for (const child of value) {
      const pathChild = asLowerPath(child);

      if (pathChild) {
        paths.push(pathChild);
      }
    }

    return paths;
  }

  return value && typeof value === "object" ? asLowerPath(value) : null;
}

function asLowerPath<Value extends object>(value: Value) {
  const node: unknown = Reflect.get(value, "node");
  const scope: unknown = Reflect.get(value, "scope");
  const getBinding =
    scope && typeof scope === "object"
      ? Reflect.get(scope, "getBinding")
      : null;

  if ((node !== null && !t.isNode(node)) || typeof getBinding !== "function") {
    return null;
  }

  // SAFETY: NodePath#get() only returns NodePath objects with node and scope.
  return value as LowerPath;
}

function childOf(path: LowerPath, field: string) {
  if (!path.node) {
    return null;
  }

  const value: unknown = Reflect.get(path.node, field);

  if (value == null) {
    return null;
  }

  const child = getPathValue(path, field);

  return Array.isArray(child) ? null : child;
}

/** 读取子节点路径数组。 */
function childrenOf(path: LowerPath, field: string) {
  if (!path.node) {
    return [];
  }

  const value: unknown = Reflect.get(path.node, field);

  if (!Array.isArray(value)) {
    return [];
  }

  const children = getPathValue(path, field);

  return Array.isArray(children) ? [...children] : [];
}

/** 未覆盖节点的属性：节点类型、族与原因。 */
function unloweredAttributes(node: t.Node) {
  const family = familyOf(node.type);
  const reason = family === "core" ? "family/pending" : `family/${family}`;

  return { node_type: node.type, family, reason };
}

/** 以现有 binding table 解析标识符的绑定键。 */
function bindingKeyOf(context: LowerContext, path: LowerPath) {
  if (!t.isIdentifier(path.node)) {
    throw new TypeError("bindingKeyOf() expects an Identifier path");
  }

  const binding = path.scope.getBinding(path.node.name) ?? null;

  return context.table.keyOf(binding, path.node.name);
}

/** 收集 trivia：结构字段之外的自身属性，原样复制。 */
function triviaOf(node: t.Node, layout: OpLayout) {
  const structural = new Set([
    "type",
    ...layout.attrs,
    ...layout.fields.map((field) => field.field),
  ]);
  const trivia: IRAttributes = {};

  for (const key of Object.keys(node)) {
    if (structural.has(key) || key === "__clone") {
      continue;
    }

    trivia[key] = cloneTrivia(Reflect.get(node, key));
  }

  return trivia;
}

/** 深拷贝 trivia 值。 */
export function cloneTrivia<Value>(value: Value) {
  if (Array.isArray(value)) {
    // 保留元素身份：Babel 会把同一条注释同时挂在前后节点上，
    // 生成器按对象身份去重；深拷贝会让它打印两次。
    return value.slice();
  }

  if (value && typeof value === "object") {
    return { ...value };
  }

  return value;
}

/** 计算 span。 */
function spanOf(node: t.Node | null | undefined) {
  if (!node) {
    const result: IRSourceSpan = { start: 0, end: 0, line: 0, column: 0 };

    return result;
  }

  const start = node.loc?.start;

  const result: IRSourceSpan = {
    start: node.start ?? null,
    end: node.end ?? null,
    line: start?.line ?? 0,
    column: start?.column ?? 0,
  };

  return result;
}

/** 把字段段展开为操作数数组。 */
function flattenSegments(
  segments: Readonly<Record<string, IRSegment>>,
  fields: readonly LayoutField[]
) {
  const operands: IRValue[] = [];

  for (const field of fields) {
    const segment = segments[field.field];

    if (Array.isArray(segment)) {
      operands.push(...segment.filter(isIRValue));
    } else if (isIRValue(segment)) {
      operands.push(segment);
    }
  }

  return operands;
}

function isIRValue(value: unknown): value is IRValue {
  if (!value || typeof value !== "object") {
    return false;
  }

  const id: unknown = Reflect.get(value, "id");
  const def: unknown = Reflect.get(value, "def");

  return typeof id === "number" && Boolean(def && typeof def === "object");
}

/** 判断程序是否包含 `with` 或 eval / Function 构造（保守地标记全部标识符）。 */
export function containsDynamicScope(program: t.Node) {
  const stack = [program];

  while (stack.length > 0) {
    const node = stack.pop();

    if (!node) {
      continue;
    }

    if (t.isWithStatement(node) || isDynamicInvocation(node)) {
      return true;
    }

    for (const key of t.VISITOR_KEYS[node.type] ?? []) {
      const child: unknown = Reflect.get(node, key);

      if (Array.isArray(child)) {
        for (const entry of child) {
          if (t.isNode(entry)) {
            stack.push(entry);
          }
        }
      } else if (t.isNode(child)) {
        stack.push(child);
      }
    }
  }

  return false;
}

/** 判断调用 / new 是否可能执行动态代码（直接、可选、间接 eval 与 Function 构造）。 */
function isDynamicInvocation(node: t.Node) {
  if (
    !t.isCallExpression(node) &&
    !t.isOptionalCallExpression(node) &&
    !t.isNewExpression(node)
  ) {
    return false;
  }

  return isDynamicCallee(node.callee);
}

function isDynamicCallee(callee: t.Node | null | undefined): boolean {
  if (!callee) {
    return false;
  }

  if (t.isIdentifier(callee)) {
    return callee.name === "eval" || callee.name === "Function";
  }

  if (t.isSequenceExpression(callee)) {
    return isDynamicCallee(callee.expressions.at(-1));
  }

  if (t.isParenthesizedExpression(callee)) {
    return isDynamicCallee(callee.expression);
  }

  if (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) {
    const property = staticKeyOf(callee.property, callee.computed, "reference");

    if (property === "eval" || property === "Function") {
      return true;
    }

    if (
      property === "call" ||
      property === "apply" ||
      property === "prototype"
    ) {
      return isDynamicCallee(callee.object);
    }

    if (property === "constructor") {
      return isDynamicCallee(callee.object) || isFunctionLike(callee.object);
    }
  }

  return false;
}

function isFunctionLike(node: t.Node | null | undefined) {
  return (
    t.isFunctionExpression(node) ||
    t.isArrowFunctionExpression(node) ||
    t.isClassExpression(node)
  );
}
