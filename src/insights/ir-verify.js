import { EFFECT_CATEGORIES } from "./eff.js";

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
