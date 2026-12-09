/**
 * AST → CJIR v2 的 lowering。
 *
 * 单一通用遍历器：节点类型到 op 的映射全部来自 `ir-ops.js` 的布局表。
 * 未覆盖的节点包装为 `jsir.unlowered`，保证每一阶段往返都成立。
 *
 * @module insights/ir-lower
 */

import { VISITOR_KEYS } from "@babel/types";

import {
  addOp,
  createModule,
  createOp,
  createRegion,
  registerOp,
} from "./ir-core.js";
import { UNLOWERED, coverageRecords, familyOf, layoutFor } from "./ir-ops.js";

/**
 * 把 Program 的 NodePath 降级为 `ModuleIR`。
 *
 * 调用方必须先完成一次 `@babel/traverse` 以建立作用域；本函数不调用
 * `scope.crawl()`，也不发起独立遍历。
 *
 * @param {object} programPath Babel Program 的 NodePath
 * @param {{ table: object, sourceHash?: string, astVersion?: number }} options
 * @returns {object} ModuleIR
 */
export function lowerProgram(programPath, options = {}) {
  const node = programPath?.node;

  if (!node || node.type !== "Program") {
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

  module.dynamicScope = containsDynamicScope(node);

  const context = { module, dynamic: module.dynamicScope };
  const root = buildOp(context, layoutFor("Program", "root"), programPath);

  module.root = root;

  return module;
}

/**
 * 按布局构造一个 op；字段顺序即操作数顺序与 Region 顺序。
 *
 * @param {object} context
 * @param {object} layout
 * @param {object} path
 * @returns {object}
 */
function buildOp(context, layout, path) {
  const node = path.node;
  const op = createOp(context.module, {
    name: layout.name,
    block: context.block ?? null,
    attributes: attributesOf(node, layout),
    span: spanOf(node),
    trivia: triviaOf(node, layout),
    result: layout.produces,
    origin: node,
  });

  op.segments = {};

  for (const field of layout.fields) {
    op.segments[field.field] = fillField(context, op, path, field);
  }

  op.operands = flattenSegments(op.segments, layout.fields);

  return registerOp(context.module, op);
}

/**
 * 读取 op 的结构属性。
 *
 * @param {object} node
 * @param {object} layout
 * @returns {object}
 */
function attributesOf(node, layout) {
  if (layout.name === "jsir.meta_property") {
    return {
      meta: node.meta?.name ?? null,
      property: node.property?.name ?? null,
    };
  }

  const attributes = {};

  for (const field of layout.attrs) {
    if (node[field] !== undefined) {
      attributes[field] = cloneTrivia(node[field]);
    }
  }

  if (node.type === "Identifier" && layout.produces) {
    attributes.binding = null;
    attributes.scope = "none";
  }

  return attributes;
}

/**
 * 填充一个字段，返回 Value、Value[] 或 null。
 *
 * @param {object} context
 * @param {object} op
 * @param {object} path
 * @param {object} field
 * @returns {object | object[] | null}
 */
function fillField(context, op, path, field) {
  if (field.kind === "value" || field.kind === "ref") {
    const role = field.role ?? field.kind;

    if (field.variadic) {
      return childrenOf(path, field.field).map((child) =>
        lowerElement(context, child, role)
      );
    }

    const child = childOf(path, field.field);

    return child ? lowerExpression(context, child, role) : null;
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

  const region = createRegion(context.module, op, field.field, field.kind);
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
      span: spanOf(child.node),
      result: false,
    });
  } else if (child) {
    const values = childrenOf(path, field.field).map((entry) =>
      lowerExpression(context, entry, role)
    );

    addOp(context.module, {
      name: "jsir.exprs_region_end",
      block: region.block,
      operands: values,
      segments: { values },
      span: spanOf(path.node),
      result: false,
    });
  }

  context.block = saved;

  return null;
}

/**
 * 填充 `stmt_or_expr` / `stmt_or_ref` 字段：按子节点类型选择 Region 或操作数。
 *
 * @param {object} context
 * @param {object} op
 * @param {object} path
 * @param {object} field
 * @returns {object | null}
 */
function fillHybridField(context, op, path, field) {
  const child = childOf(path, field.field);

  if (!child) {
    return null;
  }

  if (field.kind === "stmt_or_ref") {
    if (child.node.type === "VariableDeclaration") {
      fillStatementRegion(context, op, field.field, child);

      return null;
    }

    return lowerExpression(context, child, "ref");
  }

  if (isStatementOnly(child.node.type)) {
    fillStatementRegion(context, op, field.field, child);

    return null;
  }

  fillExprRegion(context, op, field.field, child);

  return null;
}

/**
 * 创建一个 stmt Region 并降级其中的语句。
 *
 * @param {object} context
 * @param {object} op
 * @param {string} field
 * @param {object} child
 */
function fillStatementRegion(context, op, field, child) {
  const region = createRegion(context.module, op, field, "stmt");
  const saved = context.block;

  context.block = region.block;
  lowerStatement(context, child);
  context.block = saved;
}

/**
 * 创建一个 expr Region 并写入终结符。
 *
 * @param {object} context
 * @param {object} op
 * @param {string} field
 * @param {object} child
 */
function fillExprRegion(context, op, field, child) {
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

/**
 * 判断节点类型是否只有语句角色。
 *
 * @param {string} type
 * @returns {boolean}
 */
function isStatementOnly(type) {
  return Boolean(layoutFor(type, "stmt")) && !layoutFor(type, "value");
}

/**
 * 降级数组元素；空位生成 `jsir.none`。
 *
 * @param {object} context
 * @param {object | null} path
 * @param {string} role
 * @returns {object | null}
 */
function lowerElement(context, path, role) {
  if (!path?.node) {
    return addOp(context.module, {
      name: "jsir.none",
      block: context.block,
      span: { start: 0, end: 0, line: 0, column: 0 },
      result: true,
    }).results[0];
  }

  return lowerExpression(context, path, role);
}

/**
 * 降级一条语句。
 *
 * @param {object} context
 * @param {object} path
 */
function lowerStatement(context, path) {
  const layout = layoutFor(path.node.type, "stmt");

  if (layout) {
    buildOp(context, layout, path);

    return;
  }

  addOp(context.module, {
    name: UNLOWERED,
    block: context.block,
    attributes: unloweredAttributes(path.node),
    span: spanOf(path.node),
    origin: path.node,
    result: false,
  });
}

/**
 * 降级一个表达式；返回它的 Value。
 *
 * @param {object} context
 * @param {object} path
 * @param {string} role
 * @returns {object | null}
 */
function lowerExpression(context, path, role) {
  const node = path?.node;
  const layout = node ? layoutFor(node.type, role) : null;

  if (!layout) {
    if (!node) {
      return null;
    }

    return addOp(context.module, {
      name: UNLOWERED,
      block: context.block,
      attributes: unloweredAttributes(node),
      span: spanOf(node),
      origin: node,
      result: true,
    }).results[0];
  }

  const op = buildOp(context, layout, path);

  if (node.type === "Identifier" && layout.produces) {
    if (role === "value" || role === "ref") {
      op.attributes.binding = bindingKeyOf(context, path);
      op.attributes.scope = context.dynamic ? "dynamic" : "lexical";
    } else {
      op.attributes.binding = null;
      op.attributes.scope = "none";
    }
  }

  return op.results[0] ?? null;
}

/**
 * 批量降级语句列表。
 *
 * @param {object} context
 * @param {object[]} paths
 */
function lowerStatements(context, paths) {
  for (const path of paths) {
    lowerStatement(context, path);
  }
}

/**
 * 读取子节点路径；字段缺失或为空时返回 null。
 *
 * @param {object} path
 * @param {string} field
 * @returns {object | null}
 */
function childOf(path, field) {
  return path.node[field] == null ? null : path.get(field);
}

/**
 * 读取子节点路径数组。
 *
 * @param {object} path
 * @param {string} field
 * @returns {object[]}
 */
function childrenOf(path, field) {
  if (!Array.isArray(path.node[field])) {
    return [];
  }

  return path.get(field);
}

/**
 * 未覆盖节点的属性：节点类型、族与原因。
 *
 * @param {object} node
 * @returns {object}
 */
function unloweredAttributes(node) {
  const family = familyOf(node.type);
  const reason = family === "core" ? "family/pending" : `family/${family}`;

  return { node_type: node.type, family, reason };
}

/**
 * 以现有 binding table 解析标识符的绑定键。
 *
 * @param {object} context
 * @param {object} path
 * @returns {string}
 */
function bindingKeyOf(context, path) {
  const binding = path.scope.getBinding(path.node.name) ?? null;

  return context.module.table.keyOf(binding, path.node.name);
}

/**
 * 收集 trivia：结构字段之外的自身属性，原样复制。
 *
 * @param {object} node
 * @param {object} layout
 * @returns {object}
 */
function triviaOf(node, layout) {
  const structural = new Set([
    "type",
    ...layout.attrs,
    ...layout.fields.map((field) => field.field),
  ]);
  const trivia = {};

  for (const key of Object.keys(node)) {
    if (structural.has(key) || key === "__clone") {
      continue;
    }

    trivia[key] = cloneTrivia(node[key]);
  }

  return trivia;
}

/**
 * 深拷贝 trivia 值。
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function cloneTrivia(value) {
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

/**
 * 计算 span。
 *
 * @param {object} node
 * @returns {{ start: number | null, end: number | null, line: number, column: number }}
 */
function spanOf(node) {
  if (!node) {
    return { start: 0, end: 0, line: 0, column: 0 };
  }

  const start = node.loc?.start;

  return {
    start: node.start ?? null,
    end: node.end ?? null,
    line: start?.line ?? 0,
    column: start?.column ?? 0,
  };
}

/**
 * 把字段段展开为操作数数组。
 *
 * @param {object} segments
 * @param {object[]} fields
 * @returns {object[]}
 */
function flattenSegments(segments, fields) {
  const operands = [];

  for (const field of fields) {
    const segment = segments[field.field];

    if (Array.isArray(segment)) {
      operands.push(...segment);
    } else if (segment) {
      operands.push(segment);
    }
  }

  return operands;
}

/**
 * 判断程序是否包含 `with` 或直接 `eval`（保守地标记全部标识符）。
 *
 * @param {object} program
 * @returns {boolean}
 */
export function containsDynamicScope(program) {
  const stack = [program];

  while (stack.length > 0) {
    const node = stack.pop();

    if (!node || typeof node !== "object") {
      continue;
    }

    if (node.type === "WithStatement") {
      return true;
    }

    if (
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      node.callee.name === "eval"
    ) {
      return true;
    }

    for (const key of VISITOR_KEYS[node.type] ?? []) {
      const child = node[key];

      if (Array.isArray(child)) {
        stack.push(...child);
      } else if (child && typeof child === "object") {
        stack.push(child);
      }
    }
  }

  return false;
}
