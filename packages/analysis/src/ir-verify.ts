import { NODE_FIELDS } from "@babel/types";

import type { CallOp } from "./call-op.js";
import { EFFECT_CATEGORIES } from "./eff.js";
import type { EffectCategory } from "./eff.js";
import type {
  IRAttributeValue,
  IRDiagnostic,
  IRReadonlyAttributes,
  IROp,
  IRSegment,
  IRValue,
  ModuleIR,
  RegionKind,
} from "./ir-core.js";
import {
  LAYOUT_BY_NAME,
  REF_OPS,
  TERMINATORS,
  UNLOWERED,
  familyOf,
  structuralKeys,
} from "./ir-ops.js";
import type {
  CoverageRecord,
  LayoutField,
  LayoutFieldKind,
  OpLayout,
} from "./ir-ops.js";

/** v1 结构诊断码；稳定字符串，测试锁定集合与排序。 */
export const VERIFIER_CODES = Object.freeze([
  "ir/op-name",
  "ir/form",
  "ir/callee-kind",
  "ir/receiver",
  "ir/arg-paths",
  "ir/effects",
  "ir/resolution",
  "ir/targets",
  "ir/reason",
  "ir/source-order",
  "ir/attribute-node",
  "ir/missing-span",
] as const);

/** v1 调用 op 诊断码。 */
export type CallVerifierCode = (typeof VERIFIER_CODES)[number];

const FORMS: ReadonlySet<string> = new Set([
  "call",
  "new",
  "optional-call",
  "tagged-template",
]);
const OP_NAMES: ReadonlySet<string> = new Set([
  "js.call",
  "js.tagged_template",
]);
const CALLEE_KINDS: ReadonlySet<string> = new Set([
  "identifier",
  "member",
  "optional-member",
  "super",
  "expression",
  "tagged",
]);
const RESOLUTIONS: ReadonlySet<string> = new Set([
  "direct",
  "iife",
  "method",
  "dynamic",
  "unresolved",
  "none",
]);
const RESOLVED: ReadonlySet<string> = new Set(["direct", "iife", "method"]);
const DYNAMIC_REASONS: ReadonlySet<string> = new Set([
  "optional-chaining",
  "computed-property",
]);
const EFFECT_ORDER: ReadonlyMap<EffectCategory, number> = new Map(
  EFFECT_CATEGORIES.map((category, index) => [category, index])
);

/** v1 verifier 选项。 */
export interface VerifyOpOptions {
  readonly requireResolution?: boolean;
  readonly partial?: boolean;
}

/** 调用 op 诊断。 */
export interface CallDiagnostic extends IRDiagnostic {
  readonly code: CallVerifierCode;
}

/** 校验单个调用 op 的结构不变量；只返回诊断，不抛异常、不修复。 */
export function verifyOp(op: CallOp, options: VerifyOpOptions = {}) {
  const diagnostics: CallDiagnostic[] = [];
  const add = (code: CallVerifierCode, message: string) =>
    diagnostics.push({ opId: op.id ?? -1, code, message });
  const node = op.node;
  const form =
    node?.type === "NewExpression"
      ? "new"
      : node?.type === "OptionalCallExpression" || op.optional === true
        ? "optional-call"
        : node?.type === "TaggedTemplateExpression"
          ? "tagged-template"
          : "call";
  const member =
    op.calleeKind === "member" || op.calleeKind === "optional-member";
  const paths = op.argumentPaths ?? [];
  const kinds = op.argumentKinds ?? [];
  const targets = op.targets ?? [];
  const rawArguments: unknown = node ? Reflect.get(node, "arguments") : null;
  const argumentCount = Array.isArray(rawArguments)
    ? rawArguments.length
    : paths.length;

  if (!OP_NAMES.has(op.opName)) {
    add("ir/op-name", `unknown opName ${op.opName}`);
  }
  if (!FORMS.has(op.form) || op.form !== form) {
    add("ir/form", `form ${op.form} does not match ${form}`);
  }
  if (!CALLEE_KINDS.has(op.calleeKind)) {
    add("ir/callee-kind", `unknown calleeKind ${op.calleeKind}`);
  }
  if (!member && op.receiverPath != null) {
    add("ir/receiver", "non-member call must not carry receiverPath");
  }
  if (paths.length !== kinds.length || paths.length !== argumentCount) {
    add("ir/arg-paths", "argument paths and kinds must match node arguments");
  }
  if (!validEffects(op.effects)) {
    add("ir/effects", "effects must be ordered, unique, call-inclusive");
  }
  if (!RESOLUTIONS.has(op.resolution)) {
    add("ir/resolution", `unknown resolution ${op.resolution}`);
  } else if (options.requireResolution && op.resolution === "none") {
    add("ir/resolution", "resolution is required when a context is provided");
  }
  if (RESOLVED.has(op.resolution)) {
    if (targets.length === 0) {
      add("ir/targets", "resolved call must have at least one target");
    }
  } else if (targets.length !== 0) {
    add("ir/targets", "dynamic/unresolved/none call must have no targets");
  }
  if (targets.some((target) => !/^fn\d+$/.test(String(target)))) {
    add("ir/targets", "target ids must be fn<N>");
  }
  if (op.resolution === "dynamic") {
    if (typeof op.reason !== "string" || !DYNAMIC_REASONS.has(op.reason)) {
      add("ir/reason", `dynamic reason ${op.reason} is not registered`);
    }
  } else if (op.resolution === "unresolved") {
    if (typeof op.reason !== "string" || op.reason.length === 0) {
      add("ir/reason", "unresolved call must carry a reason");
    }
  } else if (op.reason != null) {
    add("ir/reason", "resolved/none call must not carry a reason");
  }

  const spanStart = op.span ? Reflect.get(op.span, "start") : null;
  const spanEnd = op.span ? Reflect.get(op.span, "end") : null;

  if (!(spanStart && spanEnd)) {
    add("ir/missing-span", "op must carry a source span");
  }
  if (!Number.isInteger(op.sourceOrder) || op.sourceOrder < 0) {
    add("ir/source-order", "sourceOrder must be a non-negative integer");
  }
  if (hasAstNode(op.attributes)) {
    add("ir/attribute-node", "attributes must not contain AST nodes");
  }

  return diagnostics;
}

/** 校验一组调用 op；`partial` 为 true 时跳过 sourceOrder 连续性。 */
export function verifyOps(
  ops: readonly CallOp[],
  options: VerifyOpOptions = {}
) {
  const diagnostics: CallDiagnostic[] = [];

  for (const op of ops) {
    diagnostics.push(...verifyOp(op, options));
  }
  if (!options.partial) {
    diagnostics.push(...verifySourceOrder(ops));
  }

  return diagnostics.sort(
    (left, right) =>
      left.opId - right.opId || left.code.localeCompare(right.code)
  );
}

function validEffects(effects: readonly string[]) {
  if (
    effects.length === 0 ||
    !effects.includes("call") ||
    effects.includes("none") ||
    new Set(effects).size !== effects.length
  ) {
    return false;
  }

  return effects.every((effect, index) => {
    if (!isEffectCategory(effect)) {
      return false;
    }

    if (index === 0) {
      return true;
    }

    const previous = effects[index - 1];

    return (
      previous != null &&
      isEffectCategory(previous) &&
      (EFFECT_ORDER.get(effect) ?? -1) > (EFFECT_ORDER.get(previous) ?? -1)
    );
  });
}

function isEffectCategory(value: string): value is EffectCategory {
  for (const category of EFFECT_CATEGORIES) {
    if (category === value) {
      return true;
    }
  }

  return false;
}

function verifySourceOrder(ops: readonly CallOp[]) {
  const byCfg = new Map<string, CallOp[]>();

  for (const op of ops) {
    const key = `${op.cfgId}:${op.opName}`;
    const list = byCfg.get(key) ?? [];

    list.push(op);
    byCfg.set(key, list);
  }

  return [...byCfg].flatMap(([cfgId, list]) => {
    if (
      list.some((op) => !Number.isInteger(op.sourceOrder) || op.sourceOrder < 0)
    ) {
      return [];
    }

    const orders = list
      .map((op) => op.sourceOrder)
      .sort((left, right) => left - right);

    if (orders.every((value, index) => value === index)) {
      return [];
    }

    const result: CallDiagnostic = {
      opId: Math.min(...list.map((op) => op.id ?? -1)),
      code: "ir/source-order",
      message: `cfg ${cfgId} sourceOrder must be 0..n-1`,
    };

    return [result];
  });
}

function hasAstNode(attributes: IRReadonlyAttributes) {
  return Object.values(attributes).some((value) => containsAstNode(value));
}

function containsAstNode(
  value: IRAttributeValue | null | undefined,
  seen = new Set<object>()
) {
  if (value === null || value === undefined || typeof value !== "object") {
    return false;
  }

  if (seen.has(value)) {
    return false;
  }

  seen.add(value);

  if (typeof Reflect.get(value, "type") === "string") {
    return true;
  }

  for (const key of Object.keys(value)) {
    const child: IRAttributeValue = Reflect.get(value, key);

    if (containsAstNode(child, seen)) {
      return true;
    }
  }

  return false;
}

/** v2 诊断码；稳定字符串，测试锁定集合与排序。 */
export const VERIFIER_CODES_V2 = Object.freeze([
  "ir/unknown-op",
  "ir/operand-count",
  "ir/operand-dangling",
  "ir/region-kind",
  "ir/region-blocks",
  "ir/region-missing",
  "ir/region-exclusive",
  "ir/attribute-node",
  "ir/trivia-overlap",
  "ir/ref-context",
  "ir/key-computed",
  "ir/value-def",
  "ir/missing-span",
  "ir/coverage-missing",
  "ir/coverage-duplicate",
  "ir/coverage-reason",
  "ir/coverage-unknown-type",
  "ir/unlowered-covered",
  "ir/binding-form",
  "ir/dynamic-scope-binding",
] as const);

/** v2 诊断码联合。 */
export type ModuleVerifierCode = (typeof VERIFIER_CODES_V2)[number];

/** v2 模块诊断。 */
export interface ModuleDiagnostic extends IRDiagnostic {
  readonly code: ModuleVerifierCode;
}

const REGION_KINDS: ReadonlySet<LayoutFieldKind> = new Set([
  "stmt",
  "stmts",
  "expr",
  "exprs",
  "stmt_or_expr",
  "stmt_or_ref",
]);
const BINDING_FORM = /^(b\d+|global:.+)$/;
const STATIC_KEY_OPS: ReadonlySet<string> = new Set([
  "jsir.identifier",
  "jsir.string_literal",
  "jsir.numeric_literal",
  "jsir.big_int_literal",
  "jsir.private_name",
]);
const NON_COMPUTED_KEY_OPS: ReadonlySet<string> = new Set([
  "jsir.private_name",
  "jsir.none",
]);

/** 校验一个 v2 `ModuleIR`；只返回诊断，不抛异常、不修复。 */
export function verifyModule(module: ModuleIR | null | undefined) {
  const diagnostics: ModuleDiagnostic[] = [];
  const ops = module?.ops ?? [];
  const opIds = new Set(ops.map((op) => op.id));
  const coverages = coverageIndex(module, diagnostics);
  const valueIds = new Set<number>();
  const validValues = new Map<number, IRValue>();

  for (const op of ops) {
    for (const value of op.results) {
      if (!validValues.has(value.id)) {
        validValues.set(value.id, value);
      }
    }
  }

  for (const op of ops) {
    if (!module) {
      continue;
    }

    verifyOpV2(op, module, opIds, validValues, diagnostics);
    verifyCoverageOfOp(op, coverages, diagnostics);
    verifyValueIds(op, valueIds, diagnostics);
  }

  verifyCoverageSet(coverages, diagnostics);

  return diagnostics.sort(
    (left, right) =>
      left.opId - right.opId || left.code.localeCompare(right.code)
  );
}

/** 建立覆盖索引，并报告重复与未知类型。 */
function coverageIndex(
  module: ModuleIR | null | undefined,
  diagnostics: ModuleDiagnostic[]
) {
  const coverages = new Map<string, CoverageRecord>();

  for (const record of module?.coverage ?? []) {
    if (!Object.hasOwn(NODE_FIELDS, record.nodeType)) {
      diagnostics.push(
        diagnostic(
          -1,
          "ir/coverage-unknown-type",
          `unknown node type ${record.nodeType}`
        )
      );

      continue;
    }

    if (coverages.has(record.nodeType)) {
      diagnostics.push(
        diagnostic(
          -1,
          "ir/coverage-duplicate",
          `duplicate coverage ${record.nodeType}`
        )
      );

      continue;
    }

    coverages.set(record.nodeType, record);
  }

  return coverages;
}

/** 覆盖集合必须覆盖全部节点类型，排除项必须有原因。 */
function verifyCoverageSet(
  coverages: ReadonlyMap<string, CoverageRecord>,
  diagnostics: ModuleDiagnostic[]
) {
  for (const type of Object.keys(NODE_FIELDS)) {
    if (!coverages.has(type)) {
      diagnostics.push(
        diagnostic(-1, "ir/coverage-missing", `missing coverage ${type}`)
      );

      continue;
    }

    const record = coverages.get(type);

    if (record?.status === "passthrough" && !record.reason) {
      diagnostics.push(
        diagnostic(
          -1,
          "ir/coverage-reason",
          `passthrough ${type} needs a reason`
        )
      );
    }
  }
}

/** 校验单个 op 的结构、Region 与引用角色。 */
function verifyOpV2(
  op: IROp,
  module: ModuleIR,
  opIds: ReadonlySet<number>,
  validValues: ReadonlyMap<number, IRValue>,
  diagnostics: ModuleDiagnostic[]
) {
  const layout = LAYOUT_BY_NAME.get(op.name);

  if (!layout) {
    diagnostics.push(
      diagnostic(op.id, "ir/unknown-op", `unknown op ${op.name}`)
    );

    return;
  }

  const spanStart = op.span ? Reflect.get(op.span, "start") : null;
  const spanEnd = op.span ? Reflect.get(op.span, "end") : null;

  if (spanStart == null || spanEnd == null) {
    diagnostics.push(diagnostic(op.id, "ir/missing-span", "op needs a span"));
  }

  if (hasAstNode(op.attributes)) {
    diagnostics.push(
      diagnostic(
        op.id,
        "ir/attribute-node",
        "attributes must not contain AST nodes"
      )
    );
  }

  checkTrivia(op, layout, diagnostics);
  checkBinding(op, module, layout, diagnostics);
  checkOperands(op, layout, diagnostics);
  checkOperandList(op, layout, diagnostics);
  checkRegions(op, layout, diagnostics);
  checkRegionExclusive(op, layout, diagnostics);
  checkKeyComputed(op, layout, diagnostics);

  for (const value of op.operands) {
    const valid = validValues.get(value.id);

    if (
      !value.def ||
      !opIds.has(value.def.id) ||
      !valid ||
      valid.def !== value.def
    ) {
      diagnostics.push(
        diagnostic(
          op.id,
          "ir/operand-dangling",
          "operand definition is missing"
        )
      );
    }
  }
}

/** trivia 不得与结构键相交，也不得包含核心族节点。 */
function checkTrivia(
  op: IROp,
  layout: OpLayout,
  diagnostics: ModuleDiagnostic[]
) {
  const structural = structuralKeys(layout);

  for (const key of Object.keys(op.trivia)) {
    if (structural.has(key)) {
      diagnostics.push(
        diagnostic(
          op.id,
          "ir/trivia-overlap",
          `trivia key ${key} is structural`
        )
      );
    }
  }

  for (const value of Object.values(op.trivia)) {
    if (containsCoreNode(value)) {
      diagnostics.push(
        diagnostic(
          op.id,
          "ir/trivia-overlap",
          "trivia contains a core AST node"
        )
      );
    }
  }
}

type ContainsCoreNode = (
  value: import("./ir-core.js").IRAttributeValue | null | undefined
) => boolean;

/** 检查 trivia 值里是否含核心族节点。 */
const containsCoreNode: ContainsCoreNode = (value) => {
  if (Array.isArray(value)) {
    return value.some((entry) => containsCoreNode(entry));
  }

  if (!value || typeof value !== "object") {
    return false;
  }

  const type: unknown = Reflect.get(value, "type");

  if (typeof type !== "string") {
    return Object.values(value).some((child) => containsCoreNode(child));
  }

  if (!NODE_FIELDS[type]) {
    return false;
  }

  return familyOf(type) === "core";
};

/** 校验绑定属性与动态作用域标记。 */
function checkBinding(
  op: IROp,
  module: ModuleIR,
  layout: OpLayout,
  diagnostics: ModuleDiagnostic[]
) {
  const binding = op.attributes.binding;

  if (binding != null && !BINDING_FORM.test(String(binding))) {
    diagnostics.push(
      diagnostic(op.id, "ir/binding-form", `invalid binding ${String(binding)}`)
    );
  }

  if (
    module.dynamicScope === true &&
    layout.type === "Identifier" &&
    (layout.role === "value" || layout.role === "ref") &&
    op.attributes.binding != null &&
    op.attributes.scope !== "dynamic"
  ) {
    diagnostics.push(
      diagnostic(
        op.id,
        "ir/dynamic-scope-binding",
        "identifier in a dynamic scope needs scope:dynamic"
      )
    );
  }
}

/** 校验字段的操作数数量、引用角色与 Region。 */
function checkOperands(
  op: IROp,
  layout: OpLayout,
  diagnostics: ModuleDiagnostic[]
) {
  let expected = 0;

  for (const field of layout.fields) {
    const segment = op.segments[field.field];

    if (field.kind === "stmt_or_ref") {
      if (isIRValue(segment)) {
        expected += 1;
        checkRefSegments(op, field, [segment], diagnostics);
      }

      continue;
    }

    if (REGION_KINDS.has(field.kind)) {
      continue;
    }

    if (field.variadic) {
      if (!Array.isArray(segment)) {
        diagnostics.push(
          diagnostic(op.id, "ir/operand-count", `${field.field} must be a list`)
        );

        continue;
      }

      expected += segment.length;
      checkRefSegments(op, field, segment, diagnostics);

      continue;
    }

    if (segment == null) {
      if (!field.optional) {
        diagnostics.push(
          diagnostic(op.id, "ir/operand-count", `${field.field} is required`)
        );
      }

      continue;
    }

    if (!isIRValue(segment)) {
      diagnostics.push(
        diagnostic(
          op.id,
          "ir/operand-count",
          `${field.field} must be a single value`
        )
      );

      continue;
    }

    expected += 1;
    checkRefSegments(op, field, [segment], diagnostics);
  }

  if (expected !== op.operands.length) {
    diagnostics.push(
      diagnostic(
        op.id,
        "ir/operand-count",
        "operand list does not match fields"
      )
    );
  }
}

/** 操作数列表必须与布局字段段展开顺序一致。 */
function checkOperandList(
  op: IROp,
  layout: OpLayout,
  diagnostics: ModuleDiagnostic[]
) {
  const expected: IRValue[] = [];

  for (const field of layout.fields) {
    if (REGION_KINDS.has(field.kind)) {
      continue;
    }

    const segment = op.segments[field.field];

    if (field.variadic) {
      if (Array.isArray(segment)) {
        expected.push(...segment.filter(isIRValue));
      }

      continue;
    }

    if (isIRValue(segment)) {
      expected.push(segment);
    }
  }

  const matches =
    expected.length === op.operands.length &&
    expected.every((value, index) => {
      const actual = op.operands[index];

      return (
        actual != null && actual.id === value.id && actual.def === value.def
      );
    });

  if (!matches) {
    diagnostics.push(
      diagnostic(
        op.id,
        "ir/operand-count",
        "operand list does not match segments"
      )
    );
  }
}

/** 引用位置只接受引用 op 或透传 op。 */
function checkRefSegments(
  op: IROp,
  field: LayoutField,
  values: readonly (IRValue | null)[],
  diagnostics: ModuleDiagnostic[]
) {
  if (field.kind !== "ref" && field.kind !== "stmt_or_ref") {
    return;
  }

  for (const value of values) {
    const name = value?.def.name;

    if (
      name &&
      !REF_OPS.has(name) &&
      name !== UNLOWERED &&
      name !== "jsir.none"
    ) {
      diagnostics.push(
        diagnostic(
          op.id,
          "ir/ref-context",
          `${field.field} needs a reference op`
        )
      );
    }
  }
}

/** 校验 Region 的存在、种类与终结符。 */
function checkRegions(
  op: IROp,
  layout: OpLayout,
  diagnostics: ModuleDiagnostic[]
) {
  const declared = new Set(
    layout.fields
      .filter((field) => REGION_KINDS.has(field.kind))
      .map((field) => field.field)
  );

  for (const key of Object.keys(op.regions)) {
    if (op.regions[key] && !declared.has(key)) {
      diagnostics.push(
        diagnostic(
          op.id,
          "ir/region-kind",
          `${key} is not a declared region field`
        )
      );
    }
  }

  for (const field of layout.fields) {
    if (!REGION_KINDS.has(field.kind)) {
      continue;
    }

    const region = op.regions[field.field];

    if (!region) {
      if (field.kind === "stmt_or_ref" && isIRValue(op.segments[field.field])) {
        continue;
      }

      if (!field.optional) {
        diagnostics.push(
          diagnostic(
            op.id,
            "ir/region-missing",
            `${field.field} region is required`
          )
        );
      }

      continue;
    }

    if (
      !regionKindAllowed(field.kind, region.kind) ||
      region.parent !== op ||
      region.field !== field.field
    ) {
      diagnostics.push(
        diagnostic(
          op.id,
          "ir/region-kind",
          `${field.field} region kind mismatch`
        )
      );
    }

    if (region.block == null) {
      diagnostics.push(
        diagnostic(
          op.id,
          "ir/region-blocks",
          `${field.field} region has no block`
        )
      );

      continue;
    }

    if (
      region.block.region !== region ||
      region.block.ops.some((entry) => entry.block !== region.block)
    ) {
      diagnostics.push(
        diagnostic(
          op.id,
          "ir/region-blocks",
          `${field.field} region block has foreign ops`
        )
      );
    }

    if (field.role === "ref" && region.kind === "exprs") {
      checkRegionRefValues(op, field, region, diagnostics);
    }

    checkTerminator(op, region, region.kind, diagnostics);
  }
}

/** Role=ref 的 exprs Region 终结符只接受引用 op。 */
function checkRegionRefValues(
  op: IROp,
  field: LayoutField,
  region: NonNullable<IROp["regions"][string]>,
  diagnostics: ModuleDiagnostic[]
) {
  const terminator = region.block?.ops.at(-1);
  const values = terminator?.segments.values;

  if (terminator?.name !== "jsir.exprs_region_end" || !Array.isArray(values)) {
    return;
  }

  for (const value of values) {
    const name = isIRValue(value) ? value.def.name : null;

    if (
      name &&
      !REF_OPS.has(name) &&
      name !== UNLOWERED &&
      name !== "jsir.none"
    ) {
      diagnostics.push(
        diagnostic(
          op.id,
          "ir/ref-context",
          `${field.field} needs reference ops`
        )
      );
    }
  }
}

/** 互斥的 Region / 操作数两选一字段不得同时出现两种形态。 */
function checkRegionExclusive(
  op: IROp,
  layout: OpLayout,
  diagnostics: ModuleDiagnostic[]
) {
  for (const field of layout.fields) {
    if (!REGION_KINDS.has(field.kind)) {
      continue;
    }

    if (op.regions[field.field] && op.segments[field.field] != null) {
      diagnostics.push(
        diagnostic(
          op.id,
          "ir/region-exclusive",
          `${field.field} cannot be both a region and an operand`
        )
      );
    }
  }
}

/** `computed` 标记必须与键 op 的种类一致。 */
function checkKeyComputed(
  op: IROp,
  layout: OpLayout,
  diagnostics: ModuleDiagnostic[]
) {
  if (!layout.attrs.includes("computed")) {
    return;
  }

  const field = layout.fields.find(
    (entry) =>
      entry.kind === "value" &&
      (entry.field === "key" || entry.field === "property")
  );
  const segment = field ? op.segments[field.field] : null;
  const name = isIRValue(segment) ? segment.def?.name : null;

  if (typeof name !== "string") {
    return;
  }

  const computed = op.attributes.computed === true;
  const keyLayout = LAYOUT_BY_NAME.get(name);
  const matches = computed
    ? keyLayout?.role === "value" && !NON_COMPUTED_KEY_OPS.has(name)
    : STATIC_KEY_OPS.has(name);

  if (!matches) {
    diagnostics.push(
      diagnostic(
        op.id,
        "ir/key-computed",
        `computed=${String(computed)} is inconsistent with key op ${name}`
      )
    );
  }
}

/** 判断实际 Region 种类是否匹配字段声明。 */
function regionKindAllowed(declared: LayoutFieldKind, actual: RegionKind) {
  if (declared === "stmt_or_expr") {
    return actual === "stmt" || actual === "expr";
  }

  if (declared === "stmt_or_ref") {
    return actual === "stmt";
  }

  return declared === actual;
}

/** expr / exprs Region 必须以对应终结符结尾；语句 Region 不得含终结符。 */
function checkTerminator(
  op: IROp,
  region: NonNullable<IROp["regions"][string]>,
  kind: RegionKind,
  diagnostics: ModuleDiagnostic[]
) {
  const ops = region.block?.ops ?? [];
  const last = ops.at(-1);
  const expected =
    kind === "expr"
      ? "jsir.expr_region_end"
      : kind === "exprs"
        ? "jsir.exprs_region_end"
        : null;

  if (expected == null) {
    if (ops.some((entry) => TERMINATORS.has(entry.name))) {
      diagnostics.push(
        diagnostic(
          op.id,
          "ir/region-kind",
          `${region.field} has an expression terminator`
        )
      );
    }

    return;
  }

  if (last?.name !== expected) {
    diagnostics.push(
      diagnostic(op.id, "ir/region-kind", `${region.field} needs ${expected}`)
    );
  }
}

/** 未覆盖 op 必须带已知原因；已声明覆盖的类型不得透传。 */
function verifyCoverageOfOp(
  op: IROp,
  coverages: ReadonlyMap<string, CoverageRecord>,
  diagnostics: ModuleDiagnostic[]
) {
  if (op.name !== UNLOWERED) {
    return;
  }

  const type = op.attributes.node_type;
  const reason = op.attributes.reason;

  if (!type) {
    diagnostics.push(
      diagnostic(op.id, "ir/coverage-reason", "unlowered op needs node_type")
    );

    return;
  }

  if (typeof type !== "string" || !Object.hasOwn(NODE_FIELDS, type)) {
    diagnostics.push(
      diagnostic(
        op.id,
        "ir/coverage-unknown-type",
        `unknown node type ${String(type)}`
      )
    );

    return;
  }

  if (typeof reason !== "string" || reason.length === 0) {
    diagnostics.push(
      diagnostic(
        op.id,
        "ir/coverage-reason",
        `unlowered ${type} needs a reason`
      )
    );

    return;
  }

  if (
    coverages.get(type)?.status === "lowered" &&
    !reason.startsWith("family/")
  ) {
    diagnostics.push(
      diagnostic(op.id, "ir/unlowered-covered", `${type} is declared lowered`)
    );
  }
}

/** Value 必须单赋值。 */
function verifyValueIds(
  op: IROp,
  valueIds: Set<number>,
  diagnostics: ModuleDiagnostic[]
) {
  for (const value of op.results) {
    if (valueIds.has(value.id)) {
      diagnostics.push(
        diagnostic(op.id, "ir/value-def", `value ${value.id} is defined twice`)
      );

      continue;
    }

    valueIds.add(value.id);
  }
}

function isIRValue(segment: IRSegment | undefined): segment is IRValue {
  return Boolean(segment && !Array.isArray(segment) && "def" in segment);
}

/** 构造一条诊断。 */
function diagnostic(opId: number, code: ModuleVerifierCode, message: string) {
  const result: ModuleDiagnostic = { opId, code, message };

  return result;
}
