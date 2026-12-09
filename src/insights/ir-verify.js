import { NODE_FIELDS } from "@babel/types";

import { EFFECT_CATEGORIES } from "./eff.js";
import {
  LAYOUT_BY_NAME,
  REF_OPS,
  UNLOWERED,
  familyOf,
  structuralKeys,
} from "./ir-ops.js";

/** 结构诊断码；稳定字符串，测试锁定集合与排序。 */
export const VERIFIER_CODES = Object.freeze(
  "ir/op-name ir/form ir/callee-kind ir/receiver ir/arg-paths ir/effects ir/resolution ir/targets ir/reason ir/source-order ir/attribute-node ir/missing-span".split(
    " "
  )
);

const FORMS = new Set(["call", "new", "optional-call", "tagged-template"]);
const OP_NAMES = new Set(["js.call", "js.tagged_template"]);
const CALLEE_KINDS = new Set([
  "identifier",
  "member",
  "optional-member",
  "super",
  "expression",
  "tagged",
]);
const RESOLUTIONS = new Set([
  "direct",
  "iife",
  "method",
  "dynamic",
  "unresolved",
  "none",
]);
const RESOLVED = new Set(["direct", "iife", "method"]);
const DYNAMIC_REASONS = new Set(["optional-chaining", "computed-property"]);
const EFFECT_SET = new Set(EFFECT_CATEGORIES);
const EFFECT_ORDER = new Map(
  EFFECT_CATEGORIES.map((category, index) => [category, index])
);

/** 校验单个 op 的结构不变量；只返回诊断，不抛异常、不修复。 */
export function verifyOp(op, options = {}) {
  const diagnostics = [];
  const add = (code, message) =>
    diagnostics.push({ opId: op.id ?? -1, code, message });
  const node = op.node;
  const form =
    node?.type === "NewExpression"
      ? "new"
      : node?.type === "OptionalCallExpression" || node?.optional === true
        ? "optional-call"
        : node?.type === "TaggedTemplateExpression"
          ? "tagged-template"
          : "call";
  const member =
    op.calleeKind === "member" || op.calleeKind === "optional-member";
  const paths = op.argumentPaths ?? [];
  const kinds = op.argumentKinds ?? [];
  const targets = op.targets ?? [];

  if (!OP_NAMES.has(op.opName))
    add("ir/op-name", `unknown opName ${op.opName}`);
  if (!FORMS.has(op.form) || op.form !== form) {
    add("ir/form", `form ${op.form} does not match ${form}`);
  }
  if (!CALLEE_KINDS.has(op.calleeKind)) {
    add("ir/callee-kind", `unknown calleeKind ${op.calleeKind}`);
  }
  if (!member && op.receiverPath != null) {
    add("ir/receiver", "non-member call must not carry receiverPath");
  }
  if (
    paths.length !== kinds.length ||
    paths.length !== (node?.arguments?.length ?? paths.length)
  ) {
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
    if (!DYNAMIC_REASONS.has(op.reason)) {
      add("ir/reason", `dynamic reason ${op.reason} is not registered`);
    }
  } else if (op.resolution === "unresolved") {
    if (typeof op.reason !== "string" || op.reason.length === 0) {
      add("ir/reason", "unresolved call must carry a reason");
    }
  } else if (op.reason != null) {
    add("ir/reason", "resolved/none call must not carry a reason");
  }
  if (!(op.span?.start && op.span?.end)) {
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
/** 校验一组 op；`partial` 为 true（预算截断）时跳过 sourceOrder 连续性。 */
export function verifyOps(ops, options = {}) {
  const diagnostics = [];
  for (const op of ops) diagnostics.push(...verifyOp(op, options));
  if (!options.partial) diagnostics.push(...verifySourceOrder(ops));
  return diagnostics.sort(
    (left, right) =>
      left.opId - right.opId || left.code.localeCompare(right.code)
  );
}

function validEffects(effects) {
  if (
    !Array.isArray(effects) ||
    effects.length === 0 ||
    !effects.includes("call") ||
    effects.includes("none") ||
    new Set(effects).size !== effects.length
  ) {
    return false;
  }

  return effects.every(
    (effect, index) =>
      EFFECT_SET.has(effect) &&
      (index === 0 ||
        EFFECT_ORDER.get(effect) > EFFECT_ORDER.get(effects[index - 1]))
  );
}

function verifySourceOrder(ops) {
  const byCfg = new Map();

  for (const op of ops) {
    const list = byCfg.get(`${op.cfgId}:${op.opName}`) ?? [];
    list.push(op);
    byCfg.set(`${op.cfgId}:${op.opName}`, list);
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

    if (orders.every((value, index) => value === index)) return [];

    return [
      {
        opId: Math.min(...list.map((op) => op.id ?? -1)),
        code: "ir/source-order",
        message: `cfg ${cfgId} sourceOrder must be 0..n-1`,
      },
    ];
  });
}

function hasAstNode(attributes) {
  return Object.values(attributes ?? {}).some(
    (value) =>
      value && typeof value === "object" && typeof value.type === "string"
  );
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
]);

const REGION_KINDS = new Set([
  "stmt",
  "stmts",
  "expr",
  "exprs",
  "stmt_or_expr",
  "stmt_or_ref",
]);
const BINDING_FORM = /^(b\d+|global:.+)$/;

/**
 * 校验一个 v2 `ModuleIR`；只返回诊断，不抛异常、不修复。
 *
 * @param {object} module
 * @returns {{ opId: number, code: string, message: string }[]}
 */
export function verifyModule(module) {
  const diagnostics = [];
  const ops = module?.ops ?? [];
  const opIds = new Set(ops.map((op) => op.id));
  const coverages = coverageIndex(module, diagnostics);
  const valueIds = new Set();

  for (const op of ops) {
    verifyOpV2(op, module, opIds, diagnostics);
    verifyCoverageOfOp(op, coverages, diagnostics);
    verifyValueIds(op, valueIds, diagnostics);
  }

  verifyCoverageSet(coverages, diagnostics);

  return diagnostics.sort(
    (left, right) =>
      left.opId - right.opId || left.code.localeCompare(right.code)
  );
}

/**
 * 建立覆盖索引，并报告重复与未知类型。
 *
 * @param {object} module
 * @param {object[]} diagnostics
 * @returns {Map<string, object>}
 */
function coverageIndex(module, diagnostics) {
  const coverages = new Map();

  for (const record of module?.coverage ?? []) {
    if (!NODE_FIELDS[record.nodeType]) {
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

/**
 * 覆盖集合必须覆盖全部节点类型，排除项必须有原因。
 *
 * @param {Map<string, object>} coverages
 * @param {object[]} diagnostics
 */
function verifyCoverageSet(coverages, diagnostics) {
  for (const type of Object.keys(NODE_FIELDS)) {
    if (!coverages.has(type)) {
      diagnostics.push(
        diagnostic(-1, "ir/coverage-missing", `missing coverage ${type}`)
      );

      continue;
    }

    const record = coverages.get(type);

    if (record.status === "passthrough" && !record.reason) {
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

/**
 * 校验单个 op 的结构、Region 与引用角色。
 *
 * @param {object} op
 * @param {object} module
 * @param {Set<number>} opIds
 * @param {object[]} diagnostics
 */
function verifyOpV2(op, module, opIds, diagnostics) {
  const layout = LAYOUT_BY_NAME.get(op.name);

  if (!layout) {
    diagnostics.push(
      diagnostic(op.id, "ir/unknown-op", `unknown op ${op.name}`)
    );

    return;
  }

  if (op.span == null || op.span.start == null || op.span.end == null) {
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
  checkRegions(op, layout, diagnostics);

  for (const value of op.operands ?? []) {
    if (!value?.def || !opIds.has(value.def.id)) {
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

/**
 * trivia 不得与结构键相交，也不得包含核心族节点。
 *
 * @param {object} op
 * @param {object} layout
 * @param {object[]} diagnostics
 */
function checkTrivia(op, layout, diagnostics) {
  const structural = structuralKeys(layout);

  for (const key of Object.keys(op.trivia ?? {})) {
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

  for (const value of Object.values(op.trivia ?? {})) {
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

/**
 * 检查 trivia 值里是否含核心族节点。
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function containsCoreNode(value) {
  if (Array.isArray(value)) {
    return value.some(containsCoreNode);
  }

  if (!value || typeof value !== "object") {
    return false;
  }

  if (typeof value.type === "string" && !NODE_FIELDS[value.type]) {
    return false;
  }

  if (typeof value.type === "string") {
    return familyOf(value.type) === "core";
  }

  return Object.values(value).some(containsCoreNode);
}

/**
 * 校验绑定属性与动态作用域标记。
 *
 * @param {object} op
 * @param {object} module
 * @param {object} layout
 * @param {object[]} diagnostics
 */
function checkBinding(op, module, layout, diagnostics) {
  const binding = op.attributes?.binding;

  if (binding != null && !BINDING_FORM.test(String(binding))) {
    diagnostics.push(
      diagnostic(op.id, "ir/binding-form", `invalid binding ${binding}`)
    );
  }

  if (
    module.dynamicScope === true &&
    layout.type === "Identifier" &&
    (layout.role === "value" || layout.role === "ref") &&
    op.attributes?.scope !== "dynamic"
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

/**
 * 校验字段的操作数数量、引用角色与 Region。
 *
 * @param {object} op
 * @param {object} layout
 * @param {object[]} diagnostics
 */
function checkOperands(op, layout, diagnostics) {
  let expected = 0;

  for (const field of layout.fields) {
    const segment = op.segments?.[field.field];

    if (field.kind === "stmt_or_ref") {
      if (segment) {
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

    expected += 1;
    checkRefSegments(op, field, [segment], diagnostics);
  }

  if (expected !== (op.operands?.length ?? 0)) {
    diagnostics.push(
      diagnostic(
        op.id,
        "ir/operand-count",
        "operand list does not match fields"
      )
    );
  }
}

/**
 * 引用位置只接受引用 op 或透传 op。
 *
 * @param {object} op
 * @param {object} field
 * @param {object[]} values
 * @param {object[]} diagnostics
 */
function checkRefSegments(op, field, values, diagnostics) {
  if (field.kind !== "ref") {
    return;
  }

  for (const value of values) {
    const name = value?.def?.name;

    if (!REF_OPS.has(name) && name !== UNLOWERED && name !== "jsir.none") {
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

/**
 * 校验 Region 的存在、种类与终结符。
 *
 * @param {object} op
 * @param {object} layout
 * @param {object[]} diagnostics
 */
function checkRegions(op, layout, diagnostics) {
  for (const field of layout.fields) {
    if (!REGION_KINDS.has(field.kind)) {
      continue;
    }

    const region = op.regions?.[field.field];

    if (!region) {
      if (field.kind === "stmt_or_ref" && op.segments?.[field.field]) {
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

    if (!regionKindAllowed(field.kind, region.kind)) {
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

    checkTerminator(op, region, region.kind, diagnostics);
  }
}

/**
 * 判断实际 Region 种类是否匹配字段声明。
 *
 * @param {string} declared
 * @param {string} actual
 * @returns {boolean}
 */
function regionKindAllowed(declared, actual) {
  if (declared === "stmt_or_expr") {
    return actual === "stmt" || actual === "expr";
  }

  if (declared === "stmt_or_ref") {
    return actual === "stmt";
  }

  return declared === actual;
}

/**
 * expr / exprs Region 必须以对应终结符结尾；语句 Region 不得含终结符。
 *
 * @param {object} op
 * @param {object} region
 * @param {string} kind
 * @param {object[]} diagnostics
 */
function checkTerminator(op, region, kind, diagnostics) {
  const ops = region.block.ops;
  const last = ops.at(-1);
  const expected =
    kind === "expr"
      ? "jsir.expr_region_end"
      : kind === "exprs"
        ? "jsir.exprs_region_end"
        : null;

  if (expected == null) {
    if (last && last.name === "jsir.expr_region_end") {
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

/**
 * 未覆盖 op 必须带已知原因；已声明覆盖的类型不得透传。
 *
 * @param {object} op
 * @param {Map<string, object>} coverages
 * @param {object[]} diagnostics
 */
function verifyCoverageOfOp(op, coverages, diagnostics) {
  if (op.name !== UNLOWERED) {
    return;
  }

  const type = op.attributes?.node_type;
  const reason = op.attributes?.reason;

  if (!type) {
    diagnostics.push(
      diagnostic(op.id, "ir/coverage-reason", "unlowered op needs node_type")
    );

    return;
  }

  if (!reason) {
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

/**
 * Value 必须单赋值。
 *
 * @param {object} op
 * @param {Set<number>} valueIds
 * @param {object[]} diagnostics
 */
function verifyValueIds(op, valueIds, diagnostics) {
  for (const value of op.results ?? []) {
    if (valueIds.has(value.id)) {
      diagnostics.push(
        diagnostic(op.id, "ir/value-def", `value ${value.id} is defined twice`)
      );

      continue;
    }

    valueIds.add(value.id);
  }
}

/**
 * 构造一条诊断。
 *
 * @param {number} opId
 * @param {string} code
 * @param {string} message
 * @returns {{ opId: number, code: string, message: string }}
 */
function diagnostic(opId, code, message) {
  return { opId, code, message };
}
