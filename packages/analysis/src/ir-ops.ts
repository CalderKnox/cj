/**
 * CJIR v2 的 op 表：布局、Region 种类、角色映射与节点覆盖。
 *
 * 表是唯一权威：lowering 与 lifting 都只读这张表，不按节点类型写分支。
 *
 * @module insights/ir-ops
 */

import { NODE_FIELDS } from "@babel/types";

/** 透传 op 的名称。 */
export const UNLOWERED = "jsir.unlowered";

/** 区域终结符。 */
export const TERMINATORS: ReadonlySet<string> = new Set([
  "jsir.expr_region_end",
  "jsir.exprs_region_end",
]);

/** Layout 的顶层角色。 */
export type LayoutRole = "root" | "stmt" | "value" | "ref" | "terminator";

/** 查询布局时接受的角色。 */
export type LayoutLookupRole =
  | "value"
  | "ref"
  | "stmt"
  | "root"
  | "label"
  | "key"
  | "property";

/** 节点族。 */
export type NodeFamily =
  | "core"
  | "jsx"
  | "typescript"
  | "flow"
  | "experimental"
  | "auxiliary";

/** Region / field 的布局种类。 */
export type LayoutFieldKind =
  | "value"
  | "ref"
  | "stmt"
  | "stmts"
  | "expr"
  | "exprs"
  | "stmt_or_expr"
  | "stmt_or_ref";

/** 字段角色提示。 */
export type LayoutFieldRole = "label" | "key" | "property" | "ref";

/** 单个字段的布局描述。 */
export interface LayoutField {
  readonly field: string;
  readonly kind: LayoutFieldKind;
  readonly optional?: boolean;
  readonly variadic?: boolean;
  readonly role?: LayoutFieldRole;
}

interface LayoutFieldOptions {
  readonly optional?: boolean;
  readonly variadic?: boolean;
  readonly role?: LayoutFieldRole;
}

/** 一条 op 布局。 */
export interface OpLayout {
  readonly name: string;
  readonly type: string;
  readonly role: LayoutRole;
  readonly attrs: readonly string[];
  readonly fields: readonly LayoutField[];
  readonly produces: boolean;
  readonly special: string | null;
}

interface OpLayoutSpec {
  readonly attrs?: readonly string[];
  readonly fields?: readonly LayoutField[];
  readonly produces?: boolean;
  readonly special?: string;
}

type RoleMap = Readonly<Partial<Record<LayoutRole, string>>>;

/** 单个 AST 类型的节点覆盖记录。 */
export interface CoverageRecord {
  readonly nodeType: string;
  readonly status: "lowered" | "passthrough";
  readonly family: NodeFamily;
  readonly reason: string | null;
}

function layout(
  name: string,
  type: string,
  role: LayoutRole,
  spec: OpLayoutSpec = {}
) {
  return {
    name,
    type,
    role,
    attrs: spec.attrs ?? [],
    fields: spec.fields ?? [],
    produces: spec.produces ?? (role === "value" || role === "ref"),
    special: spec.special ?? null,
  } satisfies OpLayout;
}

const value = (field: string, options: LayoutFieldOptions = {}) => {
  return { field, kind: "value", ...options } satisfies LayoutField;
};

const ref = (field: string, options: LayoutFieldOptions = {}) => {
  return { field, kind: "ref", ...options } satisfies LayoutField;
};

const region = (
  field: string,
  kind: LayoutFieldKind,
  options: LayoutFieldOptions = {}
) => {
  return { field, kind, ...options } satisfies LayoutField;
};

/** 全部布局；顺序仅影响可读性，查表按名称。 */
export const LAYOUTS: readonly OpLayout[] = Object.freeze([
  layout("jsir.program", "Program", "root", {
    attrs: ["sourceType"],
    fields: [region("body", "stmts"), region("directives", "stmts")],
    produces: false,
  }),
  layout("jsir.block_statement", "BlockStatement", "stmt", {
    fields: [region("directives", "stmts"), region("body", "stmts")],
    produces: false,
  }),
  layout("jsir.directive", "Directive", "stmt", {
    fields: [value("value")],
    produces: false,
  }),
  layout("jsir.directive_literal", "DirectiveLiteral", "value", {
    attrs: ["value"],
  }),
  layout("jsir.expression_statement", "ExpressionStatement", "stmt", {
    fields: [value("expression")],
    produces: false,
  }),
  layout("jsir.empty_statement", "EmptyStatement", "stmt", {
    produces: false,
  }),
  layout("jsir.debugger_statement", "DebuggerStatement", "stmt", {
    produces: false,
  }),
  layout("jsir.return_statement", "ReturnStatement", "stmt", {
    fields: [value("argument", { optional: true })],
    produces: false,
  }),
  layout("jsir.throw_statement", "ThrowStatement", "stmt", {
    fields: [value("argument")],
    produces: false,
  }),
  layout("jsir.with_statement", "WithStatement", "stmt", {
    fields: [value("object"), region("body", "stmt")],
    produces: false,
  }),
  layout("jsir.labeled_statement", "LabeledStatement", "stmt", {
    fields: [value("label", { role: "label" }), region("body", "stmt")],
    produces: false,
  }),
  layout("jsir.break_statement", "BreakStatement", "stmt", {
    fields: [value("label", { optional: true, role: "label" })],
    produces: false,
  }),
  layout("jsir.continue_statement", "ContinueStatement", "stmt", {
    fields: [value("label", { optional: true, role: "label" })],
    produces: false,
  }),
  layout("jsir.identifier", "Identifier", "value", { attrs: ["name"] }),
  layout("jsir.identifier_ref", "Identifier", "ref", { attrs: ["name"] }),
  layout("jsir.this_expression", "ThisExpression", "value"),
  layout("jsir.super", "Super", "value"),
  layout("jsir.null_literal", "NullLiteral", "value"),
  layout("jsir.string_literal", "StringLiteral", "value", {
    attrs: ["value"],
  }),
  layout("jsir.numeric_literal", "NumericLiteral", "value", {
    attrs: ["value"],
  }),
  layout("jsir.boolean_literal", "BooleanLiteral", "value", {
    attrs: ["value"],
  }),
  layout("jsir.big_int_literal", "BigIntLiteral", "value", {
    attrs: ["value"],
  }),
  layout("jsir.reg_exp_literal", "RegExpLiteral", "value", {
    attrs: ["pattern", "flags"],
  }),
  layout("jsir.template_literal", "TemplateLiteral", "value", {
    fields: [
      value("quasis", { variadic: true }),
      value("expressions", { variadic: true }),
    ],
  }),
  layout("jsir.template_element", "TemplateElement", "value", {
    attrs: ["value", "tail"],
  }),
  layout("jsir.parenthesized_expression", "ParenthesizedExpression", "value", {
    fields: [value("expression")],
  }),
  layout(
    "jsir.parenthesized_expression_ref",
    "ParenthesizedExpression",
    "ref",
    {
      fields: [ref("expression")],
    }
  ),
  layout("jsir.member_expression", "MemberExpression", "value", {
    attrs: ["computed"],
    fields: [value("object"), value("property", { role: "property" })],
  }),
  layout("jsir.member_expression_ref", "MemberExpression", "ref", {
    attrs: ["computed"],
    fields: [value("object"), value("property", { role: "property" })],
  }),
  layout(
    "jsir.optional_member_expression",
    "OptionalMemberExpression",
    "value",
    {
      attrs: ["computed", "optional"],
      fields: [value("object"), value("property", { role: "property" })],
    }
  ),
  layout("jsir.meta_property", "MetaProperty", "value", {
    attrs: ["meta", "property"],
  }),
  layout("jsir.private_name", "PrivateName", "value", {
    fields: [value("id", { role: "key" })],
  }),
  layout("jsir.unary_expression", "UnaryExpression", "value", {
    attrs: ["operator", "prefix"],
    fields: [value("argument")],
  }),
  layout("jsir.update_expression", "UpdateExpression", "value", {
    attrs: ["operator", "prefix"],
    fields: [ref("argument")],
  }),
  layout("jsir.binary_expression", "BinaryExpression", "value", {
    attrs: ["operator"],
    fields: [value("left"), value("right")],
  }),
  layout("jsir.assignment_expression", "AssignmentExpression", "value", {
    attrs: ["operator"],
    fields: [ref("left"), value("right")],
  }),
  layout("jsir.logical_expression", "LogicalExpression", "value", {
    attrs: ["operator"],
    fields: [value("left"), region("right", "expr")],
  }),
  layout("jsir.conditional_expression", "ConditionalExpression", "value", {
    fields: [
      value("test"),
      region("consequent", "expr"),
      region("alternate", "expr"),
    ],
  }),
  layout("jsir.sequence_expression", "SequenceExpression", "value", {
    fields: [value("expressions", { variadic: true })],
  }),
  layout("jsir.call_expression", "CallExpression", "value", {
    fields: [value("callee"), value("arguments", { variadic: true })],
  }),
  layout("jsir.optional_call_expression", "OptionalCallExpression", "value", {
    attrs: ["optional"],
    fields: [value("callee"), value("arguments", { variadic: true })],
  }),
  layout("jsir.new_expression", "NewExpression", "value", {
    fields: [value("callee"), value("arguments", { variadic: true })],
  }),
  layout("jsir.import_expression", "ImportExpression", "value", {
    fields: [value("source"), value("options", { optional: true })],
  }),
  layout(
    "jsir.tagged_template_expression",
    "TaggedTemplateExpression",
    "value",
    {
      fields: [value("tag"), value("quasi")],
    }
  ),
  layout("jsir.spread_element", "SpreadElement", "value", {
    fields: [value("argument")],
  }),
  layout("jsir.rest_element_ref", "RestElement", "ref", {
    fields: [ref("argument")],
  }),
  layout("jsir.none", "Object", "value"),
  layout("jsir.coercion_boundary", "CoercionBoundary", "value", {
    fields: [value("value")],
    produces: false,
  }),
  layout("jsir.array_expression", "ArrayExpression", "value", {
    fields: [value("elements", { variadic: true })],
  }),
  layout("jsir.array_pattern_ref", "ArrayPattern", "ref", {
    fields: [ref("elements", { variadic: true })],
  }),
  layout("jsir.assignment_pattern_ref", "AssignmentPattern", "ref", {
    fields: [ref("left"), value("right")],
  }),
  layout("jsir.await_expression", "AwaitExpression", "value", {
    fields: [value("argument")],
  }),
  layout("jsir.yield_expression", "YieldExpression", "value", {
    attrs: ["delegate"],
    fields: [value("argument", { optional: true })],
  }),
  layout("jsir.catch_clause", "CatchClause", "stmt", {
    fields: [ref("param", { optional: true }), region("body", "stmt")],
    produces: false,
  }),
  layout("jsir.if_statement", "IfStatement", "stmt", {
    fields: [
      value("test"),
      region("consequent", "stmt"),
      region("alternate", "stmt", { optional: true }),
    ],
    produces: false,
  }),
  layout("jsir.while_statement", "WhileStatement", "stmt", {
    fields: [region("test", "expr"), region("body", "stmt")],
    produces: false,
  }),
  layout("jsir.do_while_statement", "DoWhileStatement", "stmt", {
    fields: [region("body", "stmt"), region("test", "expr")],
    produces: false,
  }),
  layout("jsir.for_statement", "ForStatement", "stmt", {
    fields: [
      region("init", "stmt_or_expr", { optional: true }),
      region("test", "expr", { optional: true }),
      region("update", "expr", { optional: true }),
      region("body", "stmt"),
    ],
    produces: false,
  }),
  layout("jsir.for_in_statement", "ForInStatement", "stmt", {
    fields: [
      region("left", "stmt_or_ref"),
      value("right"),
      region("body", "stmt"),
    ],
    produces: false,
  }),
  layout("jsir.for_of_statement", "ForOfStatement", "stmt", {
    attrs: ["await"],
    fields: [
      region("left", "stmt_or_ref"),
      value("right"),
      region("body", "stmt"),
    ],
    produces: false,
  }),
  layout("jsir.switch_statement", "SwitchStatement", "stmt", {
    fields: [value("discriminant"), region("cases", "stmts")],
    produces: false,
  }),
  layout("jsir.switch_case", "SwitchCase", "stmt", {
    fields: [
      region("test", "expr", { optional: true }),
      region("consequent", "stmts"),
    ],
    produces: false,
  }),
  layout("jsir.try_statement", "TryStatement", "stmt", {
    fields: [
      region("block", "stmt"),
      region("handler", "stmt", { optional: true }),
      region("finalizer", "stmt", { optional: true }),
    ],
    produces: false,
  }),
  layout("jsir.variable_declaration", "VariableDeclaration", "stmt", {
    attrs: ["kind"],
    fields: [region("declarations", "exprs")],
    produces: false,
  }),
  layout("jsir.variable_declarator", "VariableDeclarator", "value", {
    fields: [ref("id"), value("init", { optional: true })],
  }),
  layout("jsir.function_declaration", "FunctionDeclaration", "stmt", {
    attrs: ["generator", "async"],
    fields: [
      ref("id", { optional: true }),
      region("params", "exprs", { role: "ref" }),
      region("body", "stmt"),
    ],
    produces: false,
  }),
  layout("jsir.function_expression", "FunctionExpression", "value", {
    attrs: ["generator", "async"],
    fields: [
      ref("id", { optional: true }),
      region("params", "exprs", { role: "ref" }),
      region("body", "stmt"),
    ],
  }),
  layout("jsir.arrow_function_expression", "ArrowFunctionExpression", "value", {
    attrs: ["generator", "async", "expression"],
    fields: [
      region("params", "exprs", { role: "ref" }),
      region("body", "stmt_or_expr"),
    ],
  }),
  layout("jsir.object_expression", "ObjectExpression", "value", {
    fields: [region("properties", "exprs")],
  }),
  layout("jsir.object_property", "ObjectProperty", "value", {
    attrs: ["computed", "shorthand"],
    fields: [value("key", { role: "property" }), value("value")],
  }),
  layout("jsir.object_property_ref", "ObjectProperty", "ref", {
    attrs: ["computed", "shorthand"],
    fields: [value("key", { role: "property" }), ref("value")],
  }),
  layout("jsir.object_method", "ObjectMethod", "value", {
    attrs: ["computed", "kind", "generator", "async"],
    fields: [
      value("key", { role: "property" }),
      region("params", "exprs", { role: "ref" }),
      region("body", "stmt"),
    ],
  }),
  layout("jsir.object_pattern_ref", "ObjectPattern", "ref", {
    fields: [region("properties", "exprs", { role: "ref" })],
  }),
  layout("jsir.class_body", "ClassBody", "stmt", {
    fields: [region("body", "stmts")],
    produces: false,
  }),
  layout("jsir.class_declaration", "ClassDeclaration", "stmt", {
    fields: [
      ref("id", { optional: true }),
      value("superClass", { optional: true }),
      region("body", "stmt"),
    ],
    produces: false,
  }),
  layout("jsir.class_expression", "ClassExpression", "value", {
    fields: [
      ref("id", { optional: true }),
      value("superClass", { optional: true }),
      region("body", "stmt"),
    ],
  }),
  layout("jsir.class_method", "ClassMethod", "stmt", {
    attrs: ["computed", "kind", "static", "generator", "async"],
    fields: [
      value("key", { role: "property" }),
      region("params", "exprs", { role: "ref" }),
      region("body", "stmt"),
    ],
    produces: false,
  }),
  layout("jsir.class_private_method", "ClassPrivateMethod", "stmt", {
    attrs: ["computed", "kind", "static", "generator", "async"],
    fields: [
      value("key"),
      region("params", "exprs", { role: "ref" }),
      region("body", "stmt"),
    ],
    produces: false,
  }),
  layout("jsir.class_property", "ClassProperty", "stmt", {
    attrs: ["computed", "static"],
    fields: [
      value("key", { role: "property" }),
      region("value", "expr", { optional: true }),
    ],
    produces: false,
  }),
  layout("jsir.class_private_property", "ClassPrivateProperty", "stmt", {
    attrs: ["static"],
    fields: [value("key"), region("value", "expr", { optional: true })],
    produces: false,
  }),
  layout("jsir.static_block", "StaticBlock", "stmt", {
    fields: [region("body", "stmts")],
    produces: false,
  }),
  layout("jsir.import_declaration", "ImportDeclaration", "stmt", {
    attrs: ["importKind"],
    fields: [
      region("specifiers", "stmts"),
      value("source"),
      region("attributes", "exprs"),
    ],
    produces: false,
  }),
  layout("jsir.import_specifier", "ImportSpecifier", "stmt", {
    attrs: ["importKind"],
    fields: [value("imported", { role: "key" }), ref("local")],
    produces: false,
  }),
  layout("jsir.import_default_specifier", "ImportDefaultSpecifier", "stmt", {
    fields: [ref("local")],
    produces: false,
  }),
  layout(
    "jsir.import_namespace_specifier",
    "ImportNamespaceSpecifier",
    "stmt",
    {
      fields: [ref("local")],
      produces: false,
    }
  ),
  layout("jsir.import_attribute", "ImportAttribute", "value", {
    fields: [value("key"), value("value")],
  }),
  layout("jsir.export_named_declaration", "ExportNamedDeclaration", "stmt", {
    attrs: ["exportKind"],
    fields: [
      region("declaration", "stmt_or_expr", { optional: true }),
      region("specifiers", "stmts"),
      value("source", { optional: true }),
      region("attributes", "exprs"),
    ],
    produces: false,
  }),
  layout(
    "jsir.export_default_declaration",
    "ExportDefaultDeclaration",
    "stmt",
    {
      attrs: ["exportKind"],
      fields: [region("declaration", "stmt_or_expr")],
      produces: false,
    }
  ),
  layout("jsir.export_all_declaration", "ExportAllDeclaration", "stmt", {
    attrs: ["exportKind"],
    fields: [value("source"), region("attributes", "exprs")],
    produces: false,
  }),
  layout("jsir.export_specifier", "ExportSpecifier", "stmt", {
    attrs: ["exportKind"],
    fields: [value("local"), value("exported", { role: "key" })],
    produces: false,
  }),
  layout("jsir.export_default_specifier", "ExportDefaultSpecifier", "stmt", {
    fields: [value("exported")],
    produces: false,
  }),
  layout(
    "jsir.export_namespace_specifier",
    "ExportNamespaceSpecifier",
    "stmt",
    {
      fields: [value("exported")],
      produces: false,
    }
  ),
  layout("jsir.expr_region_end", "Object", "terminator", {
    fields: [value("value")],
    produces: false,
  }),
  layout("jsir.exprs_region_end", "Object", "terminator", {
    fields: [value("values", { variadic: true })],
    produces: false,
  }),
  layout(UNLOWERED, "Object", "value", {
    attrs: ["node_type", "family", "reason"],
  }),
]);

/** op 名到布局。 */
export const LAYOUT_BY_NAME: ReadonlyMap<string, OpLayout> = new Map(
  LAYOUTS.map((entry) => [entry.name, entry])
);

const typeLayouts = new Map<string, RoleMap>();

for (const entry of LAYOUTS) {
  if (entry.role === "terminator" || entry.name === UNLOWERED) {
    continue;
  }

  const previous = typeLayouts.get(entry.type) ?? {};
  const byRole: Partial<Record<LayoutRole, string>> = { ...previous };

  byRole[entry.role] = entry.name;
  typeLayouts.set(entry.type, byRole);
}

/** 节点类型到角色 op 名。 */
export const TYPE_LAYOUTS: ReadonlyMap<string, RoleMap> = typeLayouts;

/** 引用 op 的名称集合。 */
export const REF_OPS: ReadonlySet<string> = new Set(
  LAYOUTS.filter((entry) => entry.role === "ref").map((entry) => entry.name)
);

const JSX = /^JSX/;
const TYPESCRIPT = /^(TS|Declare)/;
const FLOW_SUFFIX = /TypeAnnotation$/;
const FLOW_OBJECT = /^ObjectType/;
const FLOW_ENUM = /^Enum[A-Za-z]*$/;
const FLOW_NAMES: ReadonlySet<string> = new Set([
  "ClassImplements",
  "DeclaredPredicate",
  "ExistsTypeAnnotation",
  "FunctionTypeParam",
  "IndexedAccessType",
  "InferredPredicate",
  "InterfaceDeclaration",
  "InterfaceExtends",
  "OpaqueType",
  "OptionalIndexedAccessType",
  "QualifiedTypeIdentifier",
  "StructBody",
  "StructDeclaration",
  "TypeAlias",
  "TypeCastExpression",
  "TypeParameter",
  "TypeParameterDeclaration",
  "TypeParameterInstantiation",
  "Variance",
]);
const EXPERIMENTAL: ReadonlySet<string> = new Set([
  "ArgumentPlaceholder",
  "BindExpression",
  "ClassAccessorProperty",
  "Decorator",
  "DoExpression",
  "ModuleExpression",
  "Placeholder",
  "TopicReference",
  "V8IntrinsicIdentifier",
  "VoidPattern",
]);
const AUXILIARY: ReadonlySet<string> = new Set([
  "File",
  "Import",
  "InterpreterDirective",
]);

function isFlow(type: string) {
  return (
    FLOW_SUFFIX.test(type) ||
    FLOW_OBJECT.test(type) ||
    FLOW_ENUM.test(type) ||
    FLOW_NAMES.has(type)
  );
}

/** 返回节点类型所属的族。 */
export function familyOf(type: string) {
  if (JSX.test(type)) {
    return "jsx" satisfies NodeFamily;
  }

  if (TYPESCRIPT.test(type)) {
    return "typescript" satisfies NodeFamily;
  }

  if (isFlow(type)) {
    return "flow" satisfies NodeFamily;
  }

  if (EXPERIMENTAL.has(type)) {
    return "experimental" satisfies NodeFamily;
  }

  if (AUXILIARY.has(type)) {
    return "auxiliary" satisfies NodeFamily;
  }

  return "core" satisfies NodeFamily;
}

/** 返回某个节点类型在某个角色下的布局；没有时返回 null。 */
export function layoutFor(type: string, role: LayoutLookupRole) {
  const byRole = TYPE_LAYOUTS.get(type);

  if (!byRole) {
    return null;
  }

  const normalized: LayoutRole =
    role === "label" || role === "key" || role === "property" ? "value" : role;
  const name = byRole[normalized] ?? null;

  return name ? (LAYOUT_BY_NAME.get(name) ?? null) : null;
}

/** 节点覆盖记录；每个 `NODE_FIELDS` 类型恰好一条，按类型名排序。 */
export function coverageRecords() {
  const records: CoverageRecord[] = [];

  for (const type of Object.keys(NODE_FIELDS).sort()) {
    const family = familyOf(type);
    const entry = TYPE_LAYOUTS.get(type);
    const reason =
      family === "core"
        ? entry
          ? null
          : familyOf(type) === "auxiliary"
            ? "family/auxiliary"
            : "family/pending"
        : `family/${family}`;

    records.push({
      nodeType: type,
      status: entry ? "lowered" : "passthrough",
      family,
      reason,
    });
  }

  return records;
}

/** 布局声明的结构键集合（属性 + 字段）。 */
export function structuralKeys(entry: OpLayout) {
  return new Set([...entry.attrs, ...entry.fields.map((field) => field.field)]);
}

/** 把变更后的节点映射到 op 名称。 */
export function opNameFor(type: string, role: LayoutLookupRole) {
  return layoutFor(type, role)?.name ?? UNLOWERED;
}
