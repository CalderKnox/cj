/**
 * 约束求解的共享辅助与推论一致性检查（从 constraints.ts 拆出以保持单文件上限）。
 */

import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";

import type {
  CollectedConstraint,
  ConstraintContradiction,
  ConstraintDeduction,
  ConstraintFact,
  ConstraintKind,
  ConstraintLike,
  NumericBound,
} from "./constraint-types.js";
import { compareText } from "./cpg-graph.js";
import type { AbstractValue } from "./lattice.js";
import {
  constantOf,
  describeSymbolic,
  isConstraintTerm,
  stableScalar,
} from "./symbolic-shared.js";
import type {
  SymbolicConstant,
  SymbolicSymbol,
  SymbolicValue,
} from "./symbolic-shared.js";
import type { SymbolicResult } from "./symbolic.js";

/** 区间界的开闭严格性。 */
export interface BoundStrictness {
  lower: boolean;
  upper: boolean;
}

/** 事实到区间界严格性的弱映射。 */
export type BoundStrictnessMap = WeakMap<ConstraintFact, BoundStrictness>;

/** 默认闭区间严格性。 */
export const DEFAULT_BOUND_STRICTNESS: BoundStrictness = Object.freeze({
  lower: false,
  upper: false,
});

/** 类型到 truthiness 的分类表。 */
export const TYPE_TRUTHINESS: Readonly<
  Record<string, "truthy" | "falsy" | "ambiguous">
> = Object.freeze({
  object: "truthy",
  array: "truthy",
  function: "truthy",
  class: "truthy",
  regexp: "truthy",
  promise: "truthy",
  symbol: "truthy",
  null: "falsy",
  undefined: "falsy",
});

/** 对象类 typeof 标签集合。 */
export const OBJECT_LIKE_TAGS: ReadonlySet<string> = new Set([
  "object",
  "array",
  "class",
  "regexp",
  "promise",
]);
/** JS typeof 结果集合。 */
export const JS_TYPEOF: ReadonlySet<string> = new Set([
  "undefined",
  "boolean",
  "number",
  "bigint",
  "string",
  "symbol",
  "function",
  "object",
]);

/** 在所有跨类别观察一致时从事实推导 proven 结论。 */
export function proposeDeductions(
  fact: ConstraintFact,
  boundStrictness: BoundStrictnessMap
) {
  const deductions: ConstraintDeduction[] = [];

  // 至少一个程序点上值是 unknown，或该事实发生过矛盾：不能把“唯一记录到的
  // 常量”当成“所有观察一致”。
  if (fact.unknownObservations > 0 || fact.contradicted) {
    return deductions;
  }

  const term = describeSymbolic(fact.term);
  const bindingKey = fact.bindingKey;
  const strictness = boundStrictness.get(fact) ?? DEFAULT_BOUND_STRICTNESS;

  if (fact.mayConstants.size === 1 && fact.ranges.length === 0) {
    const entry = fact.mayConstants.values().next().value;

    if (!entry) {
      return deductions;
    }

    if (!valueConsistentWithFact(fact, entry.value, strictness)) {
      return deductions;
    }

    deductions.push({
      term,
      bindingKey,
      kind: "value",
      value: entry.value,
      evidence: [...new Set([...entry.evidence, ...fact.evidence])].sort(
        compareText
      ),
      confidence: "medium",
    });

    // 唯一常量同时给出精确类型；已有 may 类型集合时不再重复推导。
    if (fact.types.size === 0) {
      const type = typeOfConstant(entry.value);

      if (type) {
        deductions.push({
          term,
          bindingKey,
          kind: "type",
          value: type,
          evidence: [...entry.evidence].sort(compareText),
          confidence: "medium",
        });
      }
    }
  }

  if (fact.types.size === 1) {
    const type = fact.types.values().next().value;

    if (type && typeConsistentWithFact(fact, type)) {
      deductions.push({
        term,
        bindingKey,
        kind: "type",
        value: type,
        evidence: [...fact.evidence].sort(compareText),
        confidence: "medium",
      });
    }
  }

  if (fact.ranges.length === 1) {
    const entry = fact.ranges[0];

    if (entry && rangeConsistentWithFact(fact, entry)) {
      deductions.push({
        term,
        bindingKey,
        kind: "range",
        value: { min: entry.min, max: entry.max },
        evidence: [entry.constraintId],
        confidence: "medium",
      });
    }
  }

  const truthiness = combinedTruthiness(fact);

  if (
    truthiness &&
    truthinessConsistentWithFact(fact, truthiness, strictness)
  ) {
    deductions.push({
      term,
      bindingKey,
      kind: "truthiness",
      value: truthiness,
      evidence: [...fact.evidence].sort(compareText),
      confidence: "medium",
    });
  }

  return deductions;
}

/** 合并确定与可能 truthiness 集合，唯一时返回。 */
export function combinedTruthiness(fact: ConstraintFact) {
  const values = new Set<string>([...fact.truthiness, ...fact.mayTruthiness]);

  if (values.size !== 1) {
    return null;
  }

  return values.values().next().value ?? null;
}

/** 常量值是否与事实的全部观察与区间界一致。 */
export function valueConsistentWithFact(
  fact: ConstraintFact,
  value: SymbolicConstant["value"],
  strictness: BoundStrictness
) {
  if (fact.nullish) {
    return false;
  }

  if (fact.lower != null || fact.upper != null) {
    if (typeof value !== "number") {
      return false;
    }
  }

  for (const type of fact.types) {
    if (!constantMatchesType(value, type)) {
      return false;
    }
  }

  for (const tag of fact.typeofs) {
    if (!constantMatchesTypeof(value, tag)) {
      return false;
    }
  }

  const truthiness = value ? "truthy" : "falsy";

  for (const observation of fact.truthiness) {
    if (observation !== truthiness) {
      return false;
    }
  }

  for (const observation of fact.mayTruthiness) {
    if (observation !== truthiness) {
      return false;
    }
  }

  for (const entry of fact.constants.values()) {
    if (equalityKey(entry.value) !== equalityKey(value)) {
      return false;
    }
  }

  if (fact.impossible.has(equalityKey(value))) {
    return false;
  }

  return (
    typeof value !== "number" ||
    withinBounds(
      value,
      fact.lower,
      fact.upper,
      strictness.lower,
      strictness.upper
    )
  );
}

/** 类型是否与事实的全部观察与区间界一致。 */
export function typeConsistentWithFact(fact: ConstraintFact, type: string) {
  if (fact.nullish) {
    return false;
  }

  if (fact.ranges.length > 0 && type !== "number") {
    return false;
  }

  if ((fact.lower != null || fact.upper != null) && type !== "number") {
    return false;
  }

  for (const entry of [
    ...fact.constants.values(),
    ...fact.mayConstants.values(),
  ]) {
    if (!constantMatchesType(entry.value, type)) {
      return false;
    }
  }

  for (const tag of fact.typeofs) {
    if (!typeofTagCompatible(type, tag)) {
      return false;
    }
  }

  const classification = TYPE_TRUTHINESS[type] ?? "ambiguous";

  if (classification !== "ambiguous") {
    for (const observation of [...fact.truthiness, ...fact.mayTruthiness]) {
      if (observation !== classification) {
        return false;
      }
    }
  }

  return true;
}

/** 数值区间是否与事实的全部观察一致。 */
export function rangeConsistentWithFact(
  fact: ConstraintFact,
  entry: { readonly min: number; readonly max: number }
) {
  if (fact.nullish) {
    return false;
  }

  if (entry.min > entry.max) {
    return false;
  }

  if (entry.min === entry.max && fact.impossible.has(equalityKey(entry.min))) {
    return false;
  }

  if (
    fact.truthiness.size > 0 ||
    fact.mayTruthiness.size > 0 ||
    fact.lower != null ||
    fact.upper != null
  ) {
    return false;
  }

  for (const type of fact.types) {
    if (type !== "number") {
      return false;
    }
  }

  for (const tag of fact.typeofs) {
    if (tag !== "number") {
      return false;
    }
  }

  for (const constant of [
    ...fact.constants.values(),
    ...fact.mayConstants.values(),
  ]) {
    if (
      typeof constant.value !== "number" ||
      Number.isNaN(constant.value) ||
      constant.value < entry.min ||
      constant.value > entry.max
    ) {
      return false;
    }
  }

  return true;
}

/** truthiness 是否与事实的常量 / 区间 / 类型观察一致。 */
export function truthinessConsistentWithFact(
  fact: ConstraintFact,
  truthiness: string,
  strictness: BoundStrictness = DEFAULT_BOUND_STRICTNESS
) {
  if (fact.nullish && truthiness === "truthy") {
    return false;
  }

  if (fact.lower != null || fact.upper != null) {
    const impliesTruthy =
      (fact.lower != null &&
        (fact.lower.value > 0 ||
          (fact.lower.value === 0 && strictness.lower))) ||
      (fact.upper != null &&
        (fact.upper.value < 0 || (fact.upper.value === 0 && strictness.upper)));
    const impliesFalsy =
      fact.lower != null &&
      fact.upper != null &&
      fact.lower.value === 0 &&
      fact.upper.value === 0 &&
      !strictness.lower &&
      !strictness.upper;

    if (
      (truthiness === "truthy" && !impliesTruthy) ||
      (truthiness === "falsy" && !impliesFalsy)
    ) {
      return false;
    }
  }

  for (const entry of [
    ...fact.constants.values(),
    ...fact.mayConstants.values(),
  ]) {
    if ((entry.value ? "truthy" : "falsy") !== truthiness) {
      return false;
    }
  }

  for (const range of fact.ranges) {
    if (truthiness === "truthy") {
      if (!(range.min > 0 || range.max < 0)) {
        return false;
      }
    } else if (!(range.min === 0 && range.max === 0)) {
      return false;
    }
  }

  for (const type of fact.types) {
    const classification = TYPE_TRUTHINESS[type] ?? "ambiguous";

    if (classification !== "ambiguous" && classification !== truthiness) {
      return false;
    }
  }

  for (const tag of fact.typeofs) {
    const classification = TYPE_TRUTHINESS[tag] ?? "ambiguous";

    if (classification !== "ambiguous" && classification !== truthiness) {
      return false;
    }
  }

  return true;
}

/** 常量是否匹配目标抽象类型。 */
export function constantMatchesType(
  value: SymbolicConstant["value"],
  type: string
) {
  if (type === "unknown") {
    return true;
  }

  if (value === null) {
    return type === "null";
  }

  if (value === undefined) {
    return type === "undefined";
  }

  return type === typeof value;
}

/** 常量是否匹配 typeof 标签（含对象类标签）。 */
export function constantMatchesTypeof(
  value: SymbolicConstant["value"],
  tag: string
) {
  if (value === null) {
    return tag === "object";
  }

  const actual = typeof value;

  return tag === actual || (actual === "object" && OBJECT_LIKE_TAGS.has(tag));
}

/** 抽象类型是否与 typeof 标签相容。 */
export function typeofTagCompatible(type: string, tag: string) {
  if (type === "unknown") {
    return true;
  }

  if (type === "null") {
    return tag === "object";
  }

  if (type === "function" || type === "class") {
    return tag === "function";
  }

  if (OBJECT_LIKE_TAGS.has(type)) {
    return tag === "object";
  }

  return tag === type;
}

/** 常量值对应的 typeof 字符串或 null。 */
export function typeOfConstant<Value>(value: Value) {
  if (value === null) {
    return "null";
  }

  if (value === undefined) {
    return "undefined";
  }

  const type = typeof value;

  return JS_TYPEOF.has(type) ? type : null;
}

/** 构造带稳定排序证据的矛盾记录。 */
export function contradiction<Value>(
  code: string,
  term: SymbolicValue,
  kind: string,
  values: readonly Value[],
  evidence: readonly string[],
  scope: string | null
) {
  const result: ConstraintContradiction = {
    code,
    term: describeSymbolic(term),
    bindingKey: term.kind === "symbol" ? term.bindingKey : null,
    kind,
    values,
    scope,
    evidence: [...new Set(evidence)].sort(compareText),
    message: `constraint contradiction (${code}) on ${describeSymbolic(term)}`,
  };

  return result;
}

/** 把关系约束归一化为“符号相对数值常量”的定向对。 */
export function relationalPair(constraint: CollectedConstraint) {
  const left = constantOf(constraint.left);
  const right = constantOf(constraint.right);

  if (
    left.ok &&
    !right.ok &&
    typeof left.value === "number" &&
    !Number.isNaN(left.value) &&
    constraint.right
  ) {
    return {
      term: constraint.right,
      operator: flipOperator(constraint.kind),
      value: left.value,
    };
  }

  if (
    right.ok &&
    !left.ok &&
    typeof right.value === "number" &&
    !Number.isNaN(right.value) &&
    constraint.left
  ) {
    return {
      term: constraint.left,
      operator: constraint.kind,
      value: right.value,
    };
  }

  return null;
}

/** 翻转关系操作符方向。 */
export function flipOperator(operator: ConstraintKind) {
  const flipped: Readonly<Partial<Record<ConstraintKind, ConstraintKind>>> = {
    lt: "gt",
    lte: "gte",
    gt: "lt",
    gte: "lte",
  };

  return flipped[operator] ?? operator;
}

/** 生成相等的标量键，并将 -0 归一为 0。 */
export function equalityKey(value: SymbolicConstant["value"]) {
  const normalized =
    typeof value === "number" && Object.is(value, -0) ? 0 : value;

  return stableScalar(normalized);
}

/** 取得或初始化事实的区间严格性记录。 */
export function ensureStrictness(
  boundStrictness: BoundStrictnessMap,
  fact: ConstraintFact
) {
  let strictness = boundStrictness.get(fact);

  if (!strictness) {
    strictness = { lower: false, upper: false };
    boundStrictness.set(fact, strictness);
  }

  return strictness;
}

/** 数值是否位于给定（可开可闭）上下界内。 */
export function withinBounds(
  value: number,
  lower: NumericBound | null,
  upper: NumericBound | null,
  lowerStrict: boolean,
  upperStrict: boolean
) {
  if (Number.isNaN(value)) {
    return lower == null && upper == null;
  }

  if (
    lower &&
    (value < lower.value || (value === lower.value && lowerStrict))
  ) {
    return false;
  }

  if (
    upper &&
    (value > upper.value || (value === upper.value && upperStrict))
  ) {
    return false;
  }

  return true;
}

// oxlint-disable-next-line landmines/no-explicit-return-types -- TypeScript requires a predicate signature
/** 判断约束形状是否受支持并窄化为可求解形态。 */
export function isSupportedConstraint(
  constraint: ConstraintLike | null | undefined
): constraint is ConstraintLike & {
  readonly kind: ConstraintKind;
  readonly left: SymbolicValue;
} {
  if (!constraint || typeof constraint.kind !== "string") {
    return false;
  }

  if (constraint.kind === "range") {
    const min = constraint.min;
    const max = constraint.max;

    return (
      typeof min === "number" &&
      typeof max === "number" &&
      Number.isFinite(min) &&
      Number.isFinite(max) &&
      min <= max &&
      Boolean(constraint.left && isConstraintTerm(constraint.left))
    );
  }

  return Boolean(
    constraint.kind in CONSTRAINT_KIND_SET &&
    constraint.left &&
    isConstraintTerm(constraint.left)
  );
}

/** 受支持的约束类别集合。 */
export const CONSTRAINT_KIND_SET: Readonly<Record<ConstraintKind, true>> = {
  range: true,
  unknown: true,
  type: true,
  truthy: true,
  falsy: true,
  nullish: true,
  eq: true,
  neq: true,
  looseEq: true,
  looseNeq: true,
  lt: true,
  lte: true,
  gt: true,
  gte: true,
  typeof: true,
};

/** 提取字符串常量值或 null。 */
export function constantString(value: SymbolicValue | null | undefined) {
  const constant = constantOf(value);

  return constant.ok && typeof constant.value === "string"
    ? constant.value
    : null;
}

/** 生成约束的稳定可读描述。 */
export function describeConstraint(constraint: ConstraintLike) {
  const left = describeSymbolic(constraint.left ?? null);

  if (constraint.kind === "truthy" || constraint.kind === "falsy") {
    return `${left} is ${constraint.kind}`;
  }

  return `${left} ${constraint.kind ?? "?"} ${describeSymbolic(constraint.right ?? null)}`;
}

/** 为绑定键构造符号项。 */
export function bindingTerm(bindingKey: string) {
  const result: SymbolicSymbol = {
    kind: "symbol",
    id: `b:${bindingKey}`,
    name: bindingKey,
    bindingKey,
  };

  return result;
}

/** 常量作为左项的 truthy/falsy/typeof/type/nullish 校验。 */
export function applyConstantLeft(
  constraint: CollectedConstraint,
  value: PrimitiveConstant,
  contradictions: ConstraintContradiction[],
  scope: string | null
) {
  if (constraint.kind === "truthy" || constraint.kind === "falsy") {
    const expected = constraint.kind === "truthy";

    if (Boolean(value) === expected) {
      return "ok";
    }

    contradictions.push(
      contradiction(
        "constraint-truthiness-conflict",
        constraint.left,
        "truthiness",
        [constraint.kind],
        [constraint.id],
        scope
      )
    );

    return "contradiction";
  }

  if (constraint.kind === "nullish") {
    if (value === null || value === undefined) {
      return "ok";
    }

    contradictions.push(
      contradiction(
        "constraint-nullish-conflict",
        constraint.left,
        "nullish",
        [value],
        [constraint.id],
        scope
      )
    );

    return "contradiction";
  }

  if (constraint.kind !== "typeof" && constraint.kind !== "type") {
    return null;
  }

  const type = constantString(constraint.right);

  if (type == null) {
    return "opaque";
  }

  const matches =
    constraint.kind === "typeof"
      ? typeof value === type
      : constantMatchesType(value, type);

  if (matches) {
    return "ok";
  }

  contradictions.push(
    contradiction(
      constraint.kind === "typeof"
        ? "constraint-type-conflict"
        : "constraint-type-value-conflict",
      constraint.left,
      constraint.kind === "typeof" ? "typeof" : "type",
      [type, typeof value],
      [constraint.id],
      scope
    )
  );

  return "contradiction";
}

/** 应用 nullish 约束并与已有确定常量检查冲突。 */
export function applyNullish(
  constraint: CollectedConstraint,
  fact: ConstraintFact,
  contradictions: ConstraintContradiction[],
  scope: string | null
) {
  for (const entry of fact.constants.values()) {
    if (entry.value !== null && entry.value !== undefined) {
      contradictions.push(
        contradiction(
          "constraint-nullish-conflict",
          constraint.left,
          "nullish",
          [entry.value],
          [...entry.evidence, constraint.id],
          scope
        )
      );

      return "contradiction";
    }
  }

  fact.nullish = true;
  fact.evidence.add(constraint.id);

  return "ok";
}

/** typeof 标签可确定的 truthiness；object 因 null 而保守返回 null。 */
export function tagTruthiness(tag: string) {
  if (tag === "undefined") {
    return "falsy";
  }

  return tag === "function" || tag === "symbol" ? "truthy" : null;
}

/** 应用 truthiness 约束并检查已有常量/truthy 冲突。 */
export function applyTruthiness(
  constraint: CollectedConstraint,
  fact: ConstraintFact,
  contradictions: ConstraintContradiction[],
  scope: string | null
) {
  const kind = constraint.kind === "truthy" ? "truthy" : "falsy";
  const bucket = constraint.definite ? fact.truthiness : fact.mayTruthiness;

  if (constraint.definite && bucket.size > 0 && !bucket.has(kind)) {
    contradictions.push(
      contradiction(
        "constraint-truthiness-conflict",
        constraint.left,
        "truthiness",
        [kind],
        [...fact.evidence, constraint.id],
        scope
      )
    );

    return "contradiction";
  }

  if (constraint.definite) {
    for (const entry of fact.constants.values()) {
      if ((entry.value ? "truthy" : "falsy") !== kind) {
        contradictions.push(
          contradiction(
            "constraint-truthiness-conflict",
            constraint.left,
            "truthiness",
            [kind],
            [...entry.evidence, constraint.id],
            scope
          )
        );

        return "contradiction";
      }
    }

    for (const tag of fact.typeofs) {
      const implied = tagTruthiness(tag);

      if (implied != null && implied !== kind) {
        contradictions.push(
          contradiction(
            "constraint-truthiness-conflict",
            constraint.left,
            "truthiness",
            [kind, tag],
            [...fact.typeEvidence, constraint.id],
            scope
          )
        );

        return "contradiction";
      }
    }
  }

  bucket.add(kind);
  fact.evidence.add(constraint.id);

  return "ok";
}

/** 按路径编号（或字典序）稳定排序符号路径。 */
export function sortedPaths(paths: SymbolicResult["paths"]) {
  return [...paths].sort((left, right) => {
    const leftIndex = Number(String(left.id).replace(/^p/, ""));
    const rightIndex = Number(String(right.id).replace(/^p/, ""));

    if (Number.isFinite(leftIndex) && Number.isFinite(rightIndex)) {
      return leftIndex - rightIndex;
    }

    return compareText(String(left.id), String(right.id));
  });
}

/** 按节点 id 稳定排序状态条目。 */
export function sortedStateEntries(
  states:
    | ReadonlyMap<
        number,
        {
          before: import("./abstract-state.js").AbstractState;
          after: import("./abstract-state.js").AbstractState;
        }
      >
    | null
    | undefined
) {
  if (!(states instanceof Map)) {
    return [];
  }

  return [...states.entries()].sort((left, right) => left[0] - right[0]);
}

/** 过滤符号键并按字典序稳定排序状态值条目。 */
export function sortedValueEntries(
  state: ReadonlyMap<string | symbol, AbstractValue>
) {
  const result: [string, AbstractValue][] = [];

  for (const [key, value] of state) {
    if (typeof key === "string") {
      result.push([key, value]);
    }
  }

  return result.sort((left, right) => compareText(left[0], right[0]));
}

/** 保证返回 Map 实例。 */
export function asMap<Entry>(
  value: ReadonlyMap<number, Entry> | null | undefined
) {
  return value instanceof Map ? value : new Map<number, Entry>();
}

/** 矛盾的稳定比较器。 */
export function compareContradictions(
  left: ConstraintContradiction,
  right: ConstraintContradiction
) {
  return (
    compareText(left.scope ?? "", right.scope ?? "") ||
    compareText(left.term, right.term) ||
    compareText(left.code, right.code) ||
    compareText(String(left.values), String(right.values))
  );
}

/** 推论的稳定比较器。 */
export function compareDeductions(
  left: ConstraintDeduction,
  right: ConstraintDeduction
) {
  return (
    compareText(left.term, right.term) ||
    compareText(left.kind, right.kind) ||
    compareText(String(left.value), String(right.value))
  );
}
