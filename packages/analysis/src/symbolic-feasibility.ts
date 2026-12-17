import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";

import {
  constantOf,
  isConstraintTerm,
  isStringConstant,
  isTypeofOperator,
  stableScalar,
  termKey,
} from "./symbolic-shared.js";
import type { SymbolicValue } from "./symbolic-shared.js";

/** 一组路径约束的合取可行性判定结果。 */
export type FeasibilityVerdict = "sat" | "unsat" | "unknown";

type RelationKind = "lt" | "lte" | "gt" | "gte";

type ConstraintKind =
  | "truthy"
  | "falsy"
  | "eq"
  | "neq"
  | "looseEq"
  | "looseNeq"
  | RelationKind
  | "typeof";

/** 单条路径约束。 */
export interface PathConstraint {
  readonly id?: string;
  readonly nodeId?: number;
  readonly kind: ConstraintKind;
  readonly left: SymbolicValue;
  readonly right?: SymbolicValue;
  readonly text?: string;
}

interface NumericBound {
  readonly side: "lo" | "hi";
  readonly value: number;
  readonly strict: boolean;
}

interface NumericRange {
  lo: NumericBound | null;
  hi: NumericBound | null;
}

interface FeasibilityFacts {
  readonly eq: Map<string, PrimitiveConstant>;
  readonly neq: Map<string, Set<string>>;
  readonly intervals: Map<string, NumericRange>;
  readonly truth: Map<string, boolean>;
  readonly types: Map<string, Set<string>>;
  readonly notTypes: Map<string, Set<string>>;
}

/**
 * 路径约束的合取可行性判定（MECE：只回答“这组约束是否明显矛盾”）。
 *
 * 只有在存在**明确矛盾**时才返回 `unsat`：常量谓词恒假、同项被 eq 到两个
 * 不同常量、同项 eq 与 neq 冲突、同符号区间为空、同项 truthy 与 falsy 冲突、
 * typeof 冲突。不可判定的算子 / 调用返回 `unknown`；绝不把矛盾报成 `sat`。
 *
 */
export function isFeasible(constraints: readonly PathConstraint[]) {
  if (!Array.isArray(constraints) || constraints.length === 0) {
    return "unknown";
  }

  for (const constraint of constraints) {
    if (!validConstraintEntry(constraint)) {
      return "unknown";
    }
  }

  const facts: FeasibilityFacts = {
    eq: new Map<string, PrimitiveConstant>(),
    neq: new Map<string, Set<string>>(),
    intervals: new Map<string, NumericRange>(),
    truth: new Map<string, boolean>(),
    types: new Map<string, Set<string>>(),
    notTypes: new Map<string, Set<string>>(),
  };

  let opaque = false;

  for (const constraint of constraints) {
    const verdict = checkConstraint(constraint, facts);

    if (verdict === "unsat") {
      return "unsat";
    }

    if (verdict === "unknown") {
      opaque = true;
    }
  }

  return opaque ? "unknown" : "sat";
}

type RelationalOperator = (
  left: PrimitiveConstant,
  right: PrimitiveConstant
) => boolean;

const RELATIONS: Readonly<Record<RelationKind, RelationalOperator>> =
  Object.freeze({
    // SAFETY: ECMAScript relational operators coerce both operands at runtime.
    lt: (left, right) => (left as number) < (right as number),
    // SAFETY: ECMAScript relational operators coerce both operands at runtime.
    lte: (left, right) => (left as number) <= (right as number),
    // SAFETY: ECMAScript relational operators coerce both operands at runtime.
    gt: (left, right) => (left as number) > (right as number),
    // SAFETY: ECMAScript relational operators coerce both operands at runtime.
    gte: (left, right) => (left as number) >= (right as number),
  });

const TYPEOF_STRINGS: ReadonlySet<string> = new Set([
  "undefined",
  "boolean",
  "number",
  "bigint",
  "string",
  "symbol",
  "function",
  "object",
]);

function tagConflictsTruth(tag: string, expected: boolean) {
  if (expected) {
    return tag === "undefined";
  }

  return tag === "function" || tag === "symbol";
}

function rangeTruthiness(range: NumericRange) {
  const zeroAllowed = withinRange(range, 0);

  if (!zeroAllowed) {
    return "truthy";
  }

  if (
    range.lo &&
    range.hi &&
    range.lo.value === 0 &&
    range.hi.value === 0 &&
    !range.lo.strict &&
    !range.hi.strict
  ) {
    return "falsy";
  }

  return "unknown";
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- runtime constraint guard validates arbitrary payloads
function isPrimitiveConstantValue(value: unknown) {
  return (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "bigint" ||
    typeof value === "boolean" ||
    typeof value === "number"
  );
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- runtime constraint guard inspects untrusted symbolic values
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validSymbolicValue(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- runtime constraint guard inspects untrusted symbolic values
  value: unknown,
  seen = new Set<object>(),
  depth = 0
): boolean {
  if (!isPlainRecord(value) || depth > 64 || seen.has(value)) {
    return false;
  }

  seen.add(value);

  try {
    switch (value.kind) {
      case "constant": {
        return (
          Object.hasOwn(value, "value") && isPrimitiveConstantValue(value.value)
        );
      }

      case "symbol": {
        return (
          typeof value.id === "string" &&
          typeof value.name === "string" &&
          typeof value.bindingKey === "string"
        );
      }

      case "operator": {
        if (typeof value.operator !== "string") {
          return false;
        }

        const args = value.args;

        if (!Array.isArray(args)) {
          return false;
        }

        const quasis = value.quasis;

        if (
          quasis !== undefined &&
          (!Array.isArray(quasis) ||
            !quasis.every((quasi) => typeof quasi === "string"))
        ) {
          return false;
        }

        return args.every((arg) => validSymbolicValue(arg, seen, depth + 1));
      }

      case "object": {
        if (typeof value.objectKind !== "string") {
          return false;
        }

        const properties = value.properties;

        if (properties === undefined) {
          return true;
        }

        if (!isPlainRecord(properties)) {
          return false;
        }

        return Object.values(properties).every((property) =>
          validSymbolicValue(property, seen, depth + 1)
        );
      }

      case "unknown": {
        return typeof value.reason === "string";
      }

      default: {
        return false;
      }
    }
  } finally {
    seen.delete(value);
  }
}

function validConstraintEntry(constraint: PathConstraint) {
  if (
    !constraint ||
    typeof constraint !== "object" ||
    Array.isArray(constraint) ||
    typeof constraint.kind !== "string"
  ) {
    return false;
  }

  if (!validSymbolicValue(constraint.left)) {
    return false;
  }

  return constraint.right === undefined || validSymbolicValue(constraint.right);
}

function checkConstraint(constraint: PathConstraint, facts: FeasibilityFacts) {
  if (!constraint || !constraint.left) {
    return "unknown";
  }

  switch (constraint.kind) {
    case "truthy": {
      return checkTruthiness(constraint.left, true, facts);
    }

    case "falsy": {
      return checkTruthiness(constraint.left, false, facts);
    }

    case "eq": {
      return checkEquality(constraint.left, constraint.right, false, facts);
    }

    case "neq": {
      return checkEquality(constraint.left, constraint.right, true, facts);
    }

    case "looseEq": {
      return checkLooseEquality(constraint.left, constraint.right, false);
    }

    case "looseNeq": {
      return checkLooseEquality(constraint.left, constraint.right, true);
    }

    case "lt":
    case "lte":
    case "gt":
    case "gte": {
      return checkRelational(
        constraint.kind,
        constraint.left,
        constraint.right,
        facts
      );
    }

    case "typeof": {
      return checkTypeof(constraint.left, constraint.right, false, facts);
    }

    default: {
      return "unknown";
    }
  }
}

function checkTruthiness(
  value: SymbolicValue,
  expected: boolean,
  facts: FeasibilityFacts
) {
  const constant = constantOf(value);

  if (constant.ok) {
    return Boolean(constant.value) === expected ? "sat" : "unsat";
  }

  if (value.kind === "object") {
    return expected ? "sat" : "unsat";
  }

  if (value.kind === "operator" && value.operator === "typeof") {
    return expected ? "sat" : "unsat";
  }

  if (
    value.kind === "operator" &&
    value.operator === "!" &&
    value.args?.length === 1
  ) {
    const argument = value.args[0];

    if (argument) {
      return checkTruthiness(argument, !expected, facts);
    }
  }

  if (!isConstraintTerm(value)) {
    return "unknown";
  }

  const key = termKey(value);
  const range = facts.intervals.get(key);

  if (range) {
    const implied = rangeTruthiness(range);

    if (implied !== "unknown" && (implied === "truthy") !== expected) {
      return "unsat";
    }
  }

  for (const tag of facts.types.get(key) ?? []) {
    if (tagConflictsTruth(tag, expected)) {
      return "unsat";
    }
  }

  const previous = facts.truth.get(key);

  if (previous !== undefined && previous !== expected) {
    return "unsat";
  }

  facts.truth.set(key, expected);

  if (facts.eq.has(key) && Boolean(facts.eq.get(key)) !== expected) {
    return "unsat";
  }

  return "sat";
}

function checkEquality(
  left: SymbolicValue,
  right: SymbolicValue | undefined,
  negate: boolean,
  facts: FeasibilityFacts
) {
  if (!left || !right) {
    return "unknown";
  }

  const leftConstant = constantOf(left);
  const rightConstant = constantOf(right);

  if (leftConstant.ok && rightConstant.ok) {
    // 严格相等：NaN !== NaN，-0 === 0。Object.is 会把两种情况都判错。
    const equal = leftConstant.value === rightConstant.value;

    return equal === negate ? "unsat" : "sat";
  }

  if (isTypeofOperator(left) && isStringConstant(right)) {
    return checkTypeof(left, right, negate, facts);
  }

  if (isTypeofOperator(right) && isStringConstant(left)) {
    const typeofOperator = right;
    const stringOperand = left;

    return checkTypeof(typeofOperator, stringOperand, negate, facts);
  }

  if (leftConstant.ok !== rightConstant.ok) {
    const term = leftConstant.ok ? right : left;
    const value = leftConstant.ok ? leftConstant.value : rightConstant.value;

    return checkTermEquality(term, value, negate, facts);
  }

  // 同一项也不能推出 x === x / x !== x：x 可能是 NaN；统一返回 unknown。
  return "unknown";
}

/**
 * 宽松相等（`==` / `!=`）。只在两侧都是常量时精确判定；含有符号 / 算子时
 * 不做事实记录，因为 `==` 不是等价关系（x==1 与 x=="1" 可以同时成立）。
 */
function checkLooseEquality(
  left: SymbolicValue,
  right: SymbolicValue | undefined,
  negate: boolean
) {
  if (!left || !right) {
    return "unknown";
  }

  const leftConstant = constantOf(left);
  const rightConstant = constantOf(right);

  if (!leftConstant.ok || !rightConstant.ok) {
    return "unknown";
  }

  // eslint-disable-next-line eqeqeq
  const equal = leftConstant.value == rightConstant.value;

  return equal === negate ? "unsat" : "sat";
}

function equalityScalar(value: PrimitiveConstant) {
  if (typeof value === "number" && Object.is(value, -0)) {
    return "0";
  }

  return stableScalar(value);
}

function isNaNConstant(constant: ReturnType<typeof constantOf>) {
  return (
    constant.ok &&
    typeof constant.value === "number" &&
    Number.isNaN(constant.value)
  );
}

function checkTermEquality(
  term: SymbolicValue,
  value: PrimitiveConstant,
  negate: boolean,
  facts: FeasibilityFacts
) {
  if (!isConstraintTerm(term)) {
    return "unknown";
  }

  // NaN 严格不等于自身：`x === NaN` 恒假，`x !== NaN` 恒真。
  if (typeof value === "number" && Number.isNaN(value)) {
    return negate ? "sat" : "unsat";
  }

  const key = termKey(term);
  const scalar = equalityScalar(value);

  if (negate) {
    const equal = facts.eq.get(key);

    if (facts.eq.has(key) && equalityScalar(equal) === scalar) {
      return "unsat";
    }

    const set = facts.neq.get(key) ?? new Set();
    set.add(scalar);
    facts.neq.set(key, set);

    return "sat";
  }

  const stored = facts.eq.get(key);

  if (facts.eq.has(key) && equalityScalar(stored) !== scalar) {
    return "unsat";
  }

  if ((facts.neq.get(key) ?? new Set()).has(scalar)) {
    return "unsat";
  }

  facts.eq.set(key, value);

  return checkConstantFits(key, value, facts);
}

function checkConstantFits(
  key: string,
  value: PrimitiveConstant,
  facts: FeasibilityFacts
) {
  const expected = typeof value;
  const positives = facts.types.get(key);

  if (positives && positives.size > 0 && !positives.has(expected)) {
    return "unsat";
  }

  if ((facts.notTypes.get(key) ?? new Set()).has(expected)) {
    return "unsat";
  }

  const truth = facts.truth.get(key);

  if (truth !== undefined && Boolean(value) !== truth) {
    return "unsat";
  }

  const range = facts.intervals.get(key);

  if (range && typeof value === "number" && !withinRange(range, value)) {
    return "unsat";
  }

  return "sat";
}

function checkTypeof(
  left: SymbolicValue,
  right: SymbolicValue | undefined,
  negate: boolean,
  facts: FeasibilityFacts
) {
  if (!right) {
    return "unknown";
  }

  const expected = constantOf(right);

  if (!expected.ok || typeof expected.value !== "string") {
    return "unknown";
  }

  if (!TYPEOF_STRINGS.has(expected.value)) {
    return negate ? "sat" : "unsat";
  }

  const base =
    isTypeofOperator(left) && left.kind === "operator" ? left.args[0] : left;

  if (!base) {
    return "unknown";
  }
  const constant = constantOf(base);

  if (constant.ok) {
    const matches = typeof constant.value === expected.value;

    return matches === negate ? "unsat" : "sat";
  }

  if (!isConstraintTerm(base)) {
    return "unknown";
  }

  const key = termKey(base);

  if (negate) {
    if ((facts.types.get(key) ?? new Set()).has(expected.value)) {
      return "unsat";
    }

    if (facts.eq.has(key) && typeof facts.eq.get(key) === expected.value) {
      return "unsat";
    }

    const set = facts.notTypes.get(key) ?? new Set();
    set.add(expected.value);
    facts.notTypes.set(key, set);

    return "sat";
  }

  if ((facts.notTypes.get(key) ?? new Set()).has(expected.value)) {
    return "unsat";
  }

  if (facts.eq.has(key) && typeof facts.eq.get(key) !== expected.value) {
    return "unsat";
  }

  const truth = facts.truth.get(key);

  if (truth !== undefined && tagConflictsTruth(expected.value, truth)) {
    return "unsat";
  }

  const set = facts.types.get(key) ?? new Set();

  if (set.size > 0 && !set.has(expected.value)) {
    return "unsat";
  }

  set.add(expected.value);
  facts.types.set(key, set);

  return "sat";
}

function checkRelational(
  kind: RelationKind,
  left: SymbolicValue,
  right: SymbolicValue | undefined,
  facts: FeasibilityFacts
) {
  if (!left || !right) {
    return "unknown";
  }

  const leftConstant = constantOf(left);
  const rightConstant = constantOf(right);

  // 与 NaN 的任何关系比较都为 false（`x < NaN` 等恒假），因此不可能成立。
  if (isNaNConstant(leftConstant) || isNaNConstant(rightConstant)) {
    return "unsat";
  }

  if (leftConstant.ok && rightConstant.ok) {
    return RELATIONS[kind](leftConstant.value, rightConstant.value)
      ? "sat"
      : "unsat";
  }

  if (!leftConstant.ok && !rightConstant.ok) {
    // 同一项的关系比较也不能判定：分支的“else”并不等价于反向比较
    // （NaN 让 `!(x < y)` 与 `x >= y` 不再等价）。保守返回 unknown。
    return "unknown";
  }

  if (rightConstant.ok && isConstraintTerm(left)) {
    return applyBound(
      termKey(left),
      boundOf(kind, rightConstant.value, "left"),
      facts
    );
  }

  if (leftConstant.ok && isConstraintTerm(right)) {
    return applyBound(
      termKey(right),
      boundOf(kind, leftConstant.value, "right"),
      facts
    );
  }

  return "unknown";
}

function boundOf(
  kind: RelationKind,
  value: PrimitiveConstant,
  side: "left" | "right"
) {
  if (typeof value !== "number") {
    return null;
  }

  const strict = kind === "lt" || kind === "gt";

  const lower =
    side === "left"
      ? kind === "gt" || kind === "gte"
      : kind === "lt" || kind === "lte";

  return { side: lower ? "lo" : "hi", value, strict } satisfies NumericBound;
}

function applyBound(
  key: string,
  bound: NumericBound | null,
  facts: FeasibilityFacts
) {
  if (!bound) {
    return "unknown";
  }

  const range: NumericRange = facts.intervals.get(key) ?? {
    lo: null,
    hi: null,
  };
  const next: NumericBound = {
    side: bound.side,
    value: bound.value,
    strict: bound.strict,
  };

  if (
    (next.side === "lo" && next.strict && next.value === Infinity) ||
    (next.side === "hi" && next.strict && next.value === -Infinity)
  ) {
    return "unsat";
  }

  if (bound.side === "lo") {
    if (!range.lo || next.value > range.lo.value) {
      range.lo = next;
    } else if (next.value === range.lo.value) {
      range.lo = { ...range.lo, strict: range.lo.strict || next.strict };
    }
  } else if (!range.hi || next.value < range.hi.value) {
    range.hi = next;
  } else if (next.value === range.hi.value) {
    range.hi = { ...range.hi, strict: range.hi.strict || next.strict };
  }

  facts.intervals.set(key, range);

  if (range.lo && range.hi) {
    if (range.lo.value > range.hi.value) {
      return "unsat";
    }

    if (
      range.lo.value === range.hi.value &&
      (range.lo.strict || range.hi.strict)
    ) {
      return "unsat";
    }
  }

  const truth = facts.truth.get(key);

  if (truth !== undefined) {
    const implied = rangeTruthiness(range);

    if (implied !== "unknown" && (implied === "truthy") !== truth) {
      return "unsat";
    }
  }

  for (const tag of facts.types.get(key) ?? []) {
    if (truth !== undefined && tagConflictsTruth(tag, truth)) {
      return "unsat";
    }
  }

  const equalValue = facts.eq.get(key);

  if (
    facts.eq.has(key) &&
    typeof equalValue === "number" &&
    !withinRange(range, equalValue)
  ) {
    return "unsat";
  }

  return "sat";
}

function withinRange(range: NumericRange, value: number) {
  if (
    range.lo &&
    (value < range.lo.value || (value === range.lo.value && range.lo.strict))
  ) {
    return false;
  }

  if (
    range.hi &&
    (value > range.hi.value || (value === range.hi.value && range.hi.strict))
  ) {
    return false;
  }

  return true;
}
