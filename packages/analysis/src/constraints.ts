/**
 * 基于约束的分析内核：把分析问题写成约束系统，再用有界传播求解，输出
 * 可解释的推论（deduction）与矛盾（contradiction）。
 *
 * 约束来源：
 * - 符号执行：每条路径上的分支约束；这些约束**只在所属路径内**成立，
 *   因此按 `cfgId + pathId` 分组检测矛盾，不跨路径合并成全局事实；
 * - 抽象解释：绑定在程序点上的抽象值（常量 / 区间 / truthiness / nullish
 *   / 对象种类）；这是 may 事实，只用于全局推论；
 * - 类型与作用系统：确定的绑定类型，同样按 may 事实处理。
 *
 * 求解边界：
 * - 只对可识别的项（常量、绑定符号、纯算子表达式）建立域；
 * - 不实现 SMT；未支持的约束计入 `opaque` 并令 `complete=false`；
 * - 有界：约束、推论、矛盾都有预算；超限即 `truncated=true`。
 *
 * 本模块是洞察基础设施，不是新的 MECE 分析层；它消费已有层的结果，
 * 不重新实现数据流、抽象解释或符号执行。
 */

import type { AbstractInterpretationResult } from "./abstract-interpretation.js";
import type { FunctionCFG } from "./cfg.js";
import type {
  CollectedConstraint,
  ConstraintKind,
  ConstraintCollectionContext,
  ConstraintCollectionResult,
  ConstraintContradiction,
  ConstraintDeduction,
  ConstraintFact,
  ConstraintLike,
  ConstraintSolveOptions,
  ConstraintSolveResult,
  ConstraintWithoutId,
  FactMap,
  NumericBound,
  PushConstraint,
} from "./constraint-types.js";
import { compareText, orderedCfgs } from "./cpg-graph.js";
import type { AbstractValue } from "./lattice.js";
import {
  constantOf,
  describeSymbolic,
  isConstraintTerm,
  stableScalar,
  termKey,
} from "./symbolic-shared.js";
import type { SymbolicSymbol, SymbolicValue } from "./symbolic-shared.js";
import type { SymbolicResult } from "./symbolic.js";
import type { TypeSystemResult } from "./type-system.js";

export type {
  CollectedConstraint,
  ConstraintCollectionContext,
  ConstraintCollectionResult,
  ConstraintCollectionStats,
  ConstraintContradiction,
  ConstraintDeduction,
  ConstraintSolveOptions,
  ConstraintSolveResult,
  ConstraintSolveStats,
} from "./constraint-types.js";

const DEFAULT_MAX_CONSTRAINTS = 5_000;
const DEFAULT_MAX_DEDUCTIONS = 1_000;
const RELATIONAL_KINDS: ReadonlySet<string> = new Set([
  "lt",
  "lte",
  "gt",
  "gte",
]);
const EQUALITY_KINDS: ReadonlySet<string> = new Set(["eq", "neq"]);
const LOOSE_KINDS: ReadonlySet<string> = new Set(["looseEq", "looseNeq"]);
const JS_TYPEOF: ReadonlySet<string> = new Set([
  "undefined",
  "boolean",
  "number",
  "bigint",
  "string",
  "symbol",
  "function",
  "object",
]);

/** 从符号路径、抽象状态与类型结果收集约束。 */
export function collectConstraints(context: ConstraintCollectionContext = {}) {
  const maxConstraints = positiveInteger(
    context.maxConstraints,
    DEFAULT_MAX_CONSTRAINTS
  );
  const constraints: CollectedConstraint[] = [];
  const limitations = new Set<string>();
  // SAFETY: orderedCfgs() only returns entries from a buildProgramCFG result.
  const cfgs = orderedCfgs(context.programCFG) as FunctionCFG[];
  let truncated = false;
  let counter = 0;
  const push: PushConstraint = (constraint) => {
    if (constraints.length >= maxConstraints) {
      truncated = true;
      return false;
    }

    constraints.push({ ...constraint, id: `c${counter++}` });

    return true;
  };
  const symbolicResults = asMap(context.symbolicResults);

  for (const cfg of cfgs) {
    const result = symbolicResults.get(cfg.id);

    for (const path of sortedPaths(result?.paths ?? [])) {
      for (const raw of path.constraints) {
        if (!isSupportedConstraint(raw)) {
          continue;
        }

        const added = push({
          source: "symbolic",
          definite: true,
          cfgId: cfg.id,
          pathId: path.id,
          nodeId: Number.isInteger(raw.nodeId) ? (raw.nodeId ?? null) : null,
          kind: raw.kind,
          left: raw.left,
          right: raw.right ?? null,
          text: String(raw.text ?? describeConstraint(raw)),
        });

        if (!added) {
          break;
        }
      }

      if (truncated) {
        break;
      }
    }

    if (truncated) {
      break;
    }
  }

  if (!truncated) {
    collectAbstractFacts(cfgs, asMap(context.abstractResults), push);
  }

  if (!truncated) {
    collectTypeFacts(context.typeResults ?? null, push);
  }

  if (truncated) {
    limitations.add("constraints-budget");
  }

  const result: ConstraintCollectionResult = {
    constraints,
    truncated,
    complete: !truncated,
    limitations: [...limitations].sort(compareText),
    stats: {
      total: constraints.length,
      symbolic: constraints.filter((entry) => entry.source === "symbolic")
        .length,
      abstract: constraints.filter((entry) => entry.source === "abstract")
        .length,
      type: constraints.filter((entry) => entry.source === "type").length,
    },
  };

  return result;
}

/** 求解约束系统。 */
export function solveConstraints(
  constraints: readonly CollectedConstraint[],
  options: ConstraintSolveOptions = {}
) {
  const maxDeductions = positiveInteger(
    options.maxDeductions,
    DEFAULT_MAX_DEDUCTIONS
  );
  const collectionTruncated = options.collectionTruncated === true;
  const globalFacts: FactMap = new Map();
  const pathFacts = new Map<string, FactMap>();
  const contradictions: ConstraintContradiction[] = [];
  let opaque = 0;

  for (const constraint of constraints) {
    const target =
      constraint.source === "symbolic"
        ? factsForPath(pathFacts, constraint)
        : globalFacts;
    const verdict = applyConstraint(
      constraint,
      target,
      contradictions,
      constraint.source === "symbolic"
        ? `${constraint.cfgId}:${constraint.pathId ?? ""}`
        : null
    );

    if (verdict === "opaque") {
      opaque++;
    }
  }

  const deductions: ConstraintDeduction[] = [];
  let truncated = false;

  for (const key of [...globalFacts.keys()].sort(compareText)) {
    const fact = globalFacts.get(key);

    if (!fact) {
      continue;
    }

    for (const deduction of proposeDeductions(fact)) {
      if (deductions.length >= maxDeductions) {
        truncated = true;
        break;
      }

      deductions.push(deduction);
    }

    if (truncated) {
      break;
    }
  }

  const limitations = new Set<string>();

  if (opaque > 0) {
    limitations.add("constraints-opaque");
  }

  if (truncated) {
    limitations.add("constraints-deduction-budget");
  }

  if (collectionTruncated) {
    limitations.add("constraints-collection-incomplete");
  }

  contradictions.sort(compareContradictions);
  deductions.sort(compareDeductions);

  const result: ConstraintSolveResult = {
    schemaVersion: 1,
    engine: "cj-constraints",
    deductions,
    contradictions,
    stats: {
      constraints: constraints.length,
      globalTerms: globalFacts.size,
      pathScopes: pathFacts.size,
      deductions: deductions.length,
      contradictions: contradictions.length,
      opaque,
      collectionComplete: !collectionTruncated,
    },
    complete:
      !truncated &&
      !collectionTruncated &&
      opaque === 0 &&
      contradictions.length === 0,
    truncated: truncated || collectionTruncated,
    collectionTruncated,
    limitations: [...limitations].sort(compareText),
  };

  return result;
}

function factsForPath(
  pathFacts: Map<string, FactMap>,
  constraint: CollectedConstraint
) {
  const key = `${constraint.cfgId}:${constraint.pathId ?? ""}`;
  let facts = pathFacts.get(key);

  if (!facts) {
    facts = new Map();
    pathFacts.set(key, facts);
  }

  return facts;
}

function collectAbstractFacts(
  cfgs: readonly FunctionCFG[],
  abstractResults: ReadonlyMap<number, AbstractInterpretationResult>,
  push: PushConstraint
) {
  for (const cfg of cfgs) {
    const result = abstractResults.get(cfg.id);
    const seen = new Set<string>();

    for (const [nodeId, states] of sortedStateEntries(result?.states)) {
      for (const phase of ["before", "after"] as const) {
        const state = states[phase];

        for (const [bindingKey, value] of sortedValueEntries(state)) {
          const constraint = abstractConstraint(
            cfg.id,
            nodeId,
            bindingKey,
            value,
            seen
          );

          if (constraint && !push(constraint)) {
            return;
          }
        }
      }
    }
  }
}

function abstractConstraint(
  cfgId: number,
  nodeId: number,
  bindingKey: string,
  value: AbstractValue,
  seen: Set<string>
) {
  const term = bindingTerm(bindingKey);
  const base = {
    source: "abstract" as const,
    definite: false,
    cfgId,
    pathId: null,
    nodeId,
    left: term,
  };

  if (value.kind === "constant") {
    const key = `${cfgId}|${bindingKey}|constant|${stableScalar(value.value)}`;

    if (seen.has(key)) {
      return null;
    }

    seen.add(key);

    const result: ConstraintWithoutId = {
      ...base,
      kind: "eq",
      right: { kind: "constant", value: value.value },
      text: `${bindingKey} == ${stableScalar(value.value)}`,
    };

    return result;
  }

  if (value.kind === "interval") {
    const key = `${cfgId}|${bindingKey}|interval|${value.min}|${value.max}`;

    if (seen.has(key)) {
      return null;
    }

    seen.add(key);

    const result: ConstraintWithoutId = {
      ...base,
      kind: "range",
      min: value.min,
      max: value.max,
      text: `${bindingKey} in [${value.min}, ${value.max}]`,
    };

    return result;
  }

  if (value.kind === "truthy" || value.kind === "falsy") {
    const key = `${cfgId}|${bindingKey}|${value.kind}`;

    if (seen.has(key)) {
      return null;
    }

    seen.add(key);

    const result: ConstraintWithoutId = {
      ...base,
      kind: value.kind,
      text: `${bindingKey} is ${value.kind}`,
    };

    return result;
  }

  if (value.kind === "nullish") {
    const key = `${cfgId}|${bindingKey}|nullish`;

    if (seen.has(key)) {
      return null;
    }

    seen.add(key);

    const result: ConstraintWithoutId = {
      ...base,
      kind: "nullish",
      text: `${bindingKey} is null or undefined`,
    };

    return result;
  }

  if (value.kind === "string") {
    const key = `${cfgId}|${bindingKey}|string`;

    if (seen.has(key)) {
      return null;
    }

    seen.add(key);

    const result: ConstraintWithoutId = {
      ...base,
      kind: "type",
      right: { kind: "constant", value: "string" },
      text: `typeof ${bindingKey} === "string"`,
    };

    return result;
  }

  if (value.kind === "object") {
    const key = `${cfgId}|${bindingKey}|object|${value.objectKind}`;

    if (seen.has(key)) {
      return null;
    }

    seen.add(key);

    const result: ConstraintWithoutId = {
      ...base,
      kind: "type",
      right: { kind: "constant", value: value.objectKind ?? "object" },
      text: `${bindingKey} is a ${value.objectKind ?? "object"}`,
    };

    return result;
  }

  // unknown / bottom 观测必须进入求解器：静默丢弃会让“唯一记录到的
  // 常量”看起来像“所有观察一致”，从而产出 proven-value 误报。
  const key = `${cfgId}|${bindingKey}|unknown`;

  if (seen.has(key)) {
    return null;
  }

  seen.add(key);

  const result: ConstraintWithoutId = {
    ...base,
    kind: "unknown",
    text: `${bindingKey} is unknown`,
  };

  return result;
}

function collectTypeFacts(
  typeResults: TypeSystemResult | null,
  push: PushConstraint
) {
  for (const fn of typeResults?.functions ?? []) {
    for (const binding of fn.bindings) {
      const type = binding.types[0];

      if (binding.types.length !== 1 || type == null || type === "unknown") {
        continue;
      }

      const constraint: ConstraintWithoutId = {
        source: "type",
        definite: false,
        cfgId: fn.cfgId,
        pathId: null,
        nodeId: null,
        kind: "type",
        left: bindingTerm(binding.key),
        right: { kind: "constant", value: type },
        text: `typeof ${binding.key} === "${type}"`,
      };

      if (!push(constraint)) {
        return;
      }
    }
  }
}

function applyConstraint(
  constraint: CollectedConstraint,
  facts: FactMap,
  contradictions: ConstraintContradiction[],
  scope: string | null
) {
  if (!isSupportedConstraint(constraint)) {
    return "opaque";
  }

  if (constraint.kind === "range") {
    return applyRange(constraint, facts);
  }

  if (!constraint.left) {
    return "opaque";
  }

  const left = constraint.left;
  const key = termKey(left);

  if (key === "?") {
    return "opaque";
  }

  const fact = ensureFact(facts, key, left);

  if (constraint.kind === "unknown") {
    fact.unknownObservations += 1;

    return "ok";
  }

  if (constraint.kind === "truthy" || constraint.kind === "falsy") {
    return applyTruthiness(constraint, fact, contradictions, scope);
  }

  if (constraint.kind === "typeof") {
    const type = constantString(constraint.right);

    return type == null
      ? "opaque"
      : addType(constraint, fact, type, contradictions, scope);
  }

  if (constraint.kind === "type") {
    const type = constantString(constraint.right);

    if (type == null) {
      return "opaque";
    }

    if (constraint.definite && JS_TYPEOF.has(type)) {
      return addType(constraint, fact, type, contradictions, scope);
    }

    fact.types.add(type);
    fact.evidence.add(constraint.id);

    return "ok";
  }

  if (constraint.kind === "nullish") {
    fact.nullish = true;
    fact.evidence.add(constraint.id);

    return "ok";
  }

  if (EQUALITY_KINDS.has(constraint.kind)) {
    return applyEquality(constraint, fact, contradictions, scope);
  }

  if (RELATIONAL_KINDS.has(constraint.kind)) {
    return applyRelational(constraint, facts, contradictions, scope);
  }

  if (LOOSE_KINDS.has(constraint.kind)) {
    return applyLoose(constraint, fact, contradictions, scope);
  }

  return "opaque";
}

function applyTruthiness(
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

  bucket.add(kind);
  fact.evidence.add(constraint.id);

  return "ok";
}

function addType(
  constraint: CollectedConstraint,
  fact: ConstraintFact,
  type: string,
  contradictions: ConstraintContradiction[],
  scope: string | null
) {
  if (constraint.definite) {
    if (fact.typeofs.size > 0 && !fact.typeofs.has(type)) {
      contradictions.push(
        contradiction(
          "constraint-type-conflict",
          constraint.left,
          "typeof",
          [type, ...fact.typeofs],
          [...fact.typeEvidence, constraint.id],
          scope
        )
      );

      return "contradiction";
    }

    fact.typeofs.add(type);
    fact.typeEvidence.push(constraint.id);

    for (const entry of fact.constants.values()) {
      if (typeof entry.value !== type) {
        contradictions.push(
          contradiction(
            "constraint-type-value-conflict",
            constraint.left,
            "type",
            [type, typeof entry.value],
            [...entry.evidence, constraint.id],
            scope
          )
        );

        return "contradiction";
      }
    }
  } else {
    fact.types.add(type);
  }

  fact.evidence.add(constraint.id);

  return "ok";
}

function applyEquality(
  constraint: CollectedConstraint,
  fact: ConstraintFact,
  contradictions: ConstraintContradiction[],
  scope: string | null
) {
  const right = constantOf(constraint.right);

  if (!right.ok) {
    return "opaque";
  }

  const stable = stableScalar(right.value);

  if (constraint.kind === "neq") {
    if (constraint.definite) {
      fact.impossible.set(stable, constraint.id);
      const constant = fact.constants.get(stable);

      if (constant) {
        contradictions.push(
          contradiction(
            "constraint-equality-conflict",
            constraint.left,
            "value",
            [right.value],
            [...constant.evidence, constraint.id],
            scope
          )
        );

        return "contradiction";
      }
    }

    fact.evidence.add(constraint.id);

    return "ok";
  }

  const bucket = constraint.definite ? fact.constants : fact.mayConstants;

  if (constraint.definite) {
    if (bucket.size > 0 && !bucket.has(stable)) {
      contradictions.push(
        contradiction(
          "constraint-value-conflict",
          constraint.left,
          "value",
          [...bucket.values()].map((entry) => entry.value),
          [
            ...[...bucket.values()].flatMap((entry) => entry.evidence),
            constraint.id,
          ],
          scope
        )
      );

      return "contradiction";
    }

    const impossible = fact.impossible.get(stable);

    if (impossible) {
      contradictions.push(
        contradiction(
          "constraint-equality-conflict",
          constraint.left,
          "value",
          [right.value],
          [impossible, constraint.id],
          scope
        )
      );

      return "contradiction";
    }
  }

  const existing = bucket.get(stable);

  if (existing) {
    existing.evidence.push(constraint.id);
  } else {
    bucket.set(stable, { value: right.value, evidence: [constraint.id] });
  }

  fact.evidence.add(constraint.id);

  return "ok";
}

function applyRelational(
  constraint: CollectedConstraint,
  facts: FactMap,
  contradictions: ConstraintContradiction[],
  scope: string | null
) {
  const pair = relationalPair(constraint);

  if (!pair) {
    return "opaque";
  }

  const key = termKey(pair.term);

  if (key === "?") {
    return "opaque";
  }

  const fact = ensureFact(facts, key, pair.term);
  const bound: NumericBound = {
    value: pair.value,
    constraintId: constraint.id,
  };

  if (pair.operator === "lt" || pair.operator === "lte") {
    fact.upper =
      fact.upper == null
        ? bound
        : tighterUpper(fact.upper, bound, pair.operator === "lt");
  } else {
    fact.lower =
      fact.lower == null
        ? bound
        : tighterLower(fact.lower, bound, pair.operator === "gt");
  }

  fact.evidence.add(constraint.id);

  if (fact.lower && fact.upper && fact.lower.value > fact.upper.value) {
    contradictions.push(
      contradiction(
        "constraint-range-conflict",
        pair.term,
        "range",
        [fact.lower.value, fact.upper.value],
        [fact.lower.constraintId, fact.upper.constraintId],
        scope
      )
    );

    return "contradiction";
  }

  for (const entry of fact.constants.values()) {
    if (
      typeof entry.value === "number" &&
      !withinBounds(entry.value, fact.lower, fact.upper)
    ) {
      contradictions.push(
        contradiction(
          "constraint-range-value-conflict",
          pair.term,
          "range",
          [entry.value],
          [...entry.evidence, constraint.id],
          scope
        )
      );

      return "contradiction";
    }
  }

  return "ok";
}

function applyLoose(
  constraint: CollectedConstraint,
  fact: ConstraintFact,
  contradictions: ConstraintContradiction[],
  scope: string | null
) {
  const left = constantOf(constraint.left);
  const right = constantOf(constraint.right);

  if (!left.ok || !right.ok) {
    return "opaque";
  }

  const equal = left.value == right.value;
  const conflict = constraint.kind === "looseNeq" ? equal : !equal;

  if (conflict) {
    contradictions.push(
      contradiction(
        "constraint-loose-equality-conflict",
        constraint.left,
        "value",
        [left.value, right.value],
        [constraint.id],
        scope
      )
    );

    return "contradiction";
  }

  fact.evidence.add(constraint.id);

  return "ok";
}

function applyRange(constraint: CollectedConstraint, facts: FactMap) {
  const min = constraint.min;
  const max = constraint.max;

  if (min == null || max == null) {
    return "opaque";
  }

  const term = constraint.left;
  const key = termKey(term);

  if (key === "?") {
    return "opaque";
  }

  const fact = ensureFact(facts, key, term);

  fact.ranges.push({ min, max, constraintId: constraint.id });
  fact.evidence.add(constraint.id);

  return "ok";
}

function ensureFact(facts: FactMap, key: string, term: SymbolicValue) {
  let fact = facts.get(key);

  if (!fact) {
    fact = {
      term,
      bindingKey: term.kind === "symbol" ? term.bindingKey : null,
      constants: new Map(),
      mayConstants: new Map(),
      impossible: new Map(),
      types: new Set(),
      typeofs: new Set(),
      typeEvidence: [],
      truthiness: new Set(),
      mayTruthiness: new Set(),
      ranges: [],
      unknownObservations: 0,
      nullish: false,
      lower: null,
      upper: null,
      evidence: new Set(),
    };
    facts.set(key, fact);
  }

  return fact;
}

function proposeDeductions(fact: ConstraintFact) {
  const deductions: ConstraintDeduction[] = [];

  // 至少一个程序点上值是 unknown：不能把“唯一记录到的常量”当成
  // “所有观察一致”。
  if (fact.unknownObservations > 0) {
    return deductions;
  }

  const term = describeSymbolic(fact.term);
  const bindingKey = fact.bindingKey;
  const range = fact.ranges.length === 1 ? fact.ranges[0] : null;

  if (fact.mayConstants.size === 1 && range == null) {
    const entry = fact.mayConstants.values().next().value;

    if (!entry) {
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

    if (type) {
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

    if (entry) {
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

  const truthiness =
    fact.truthiness.size === 1
      ? fact.truthiness.values().next().value
      : fact.mayTruthiness.size === 1
        ? fact.mayTruthiness.values().next().value
        : null;

  if (truthiness) {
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

function typeOfConstant<Value>(value: Value) {
  if (value === null) {
    return "null";
  }

  if (value === undefined) {
    return "undefined";
  }

  const type = typeof value;

  return JS_TYPEOF.has(type) ? type : null;
}

function contradiction<Value>(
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

function relationalPair(constraint: CollectedConstraint) {
  const left = constantOf(constraint.left);
  const right = constantOf(constraint.right);

  if (
    left.ok &&
    !right.ok &&
    typeof left.value === "number" &&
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

function flipOperator(operator: ConstraintKind) {
  const flipped: Readonly<Partial<Record<ConstraintKind, ConstraintKind>>> = {
    lt: "gt",
    lte: "gte",
    gt: "lt",
    gte: "lte",
  };

  return flipped[operator] ?? operator;
}

function tighterUpper(
  current: NumericBound,
  candidate: NumericBound,
  strict: boolean
) {
  if (candidate.value < current.value) {
    return candidate;
  }

  if (candidate.value === current.value && strict) {
    return candidate;
  }

  return current;
}

function tighterLower(
  current: NumericBound,
  candidate: NumericBound,
  strict: boolean
) {
  if (candidate.value > current.value) {
    return candidate;
  }

  if (candidate.value === current.value && strict) {
    return candidate;
  }

  return current;
}

function withinBounds(
  value: number,
  lower: NumericBound | null,
  upper: NumericBound | null
) {
  if (lower && value < lower.value) {
    return false;
  }

  if (upper && value > upper.value) {
    return false;
  }

  return true;
}

// oxlint-disable-next-line landmines/no-explicit-return-types -- TypeScript requires a predicate signature
function isSupportedConstraint(
  constraint: ConstraintLike | null | undefined
): constraint is ConstraintLike & {
  readonly kind: ConstraintKind;
  readonly left: SymbolicValue;
} {
  if (!constraint || typeof constraint.kind !== "string") {
    return false;
  }

  if (constraint.kind === "range") {
    return (
      Number.isFinite(constraint.min) &&
      Number.isFinite(constraint.max) &&
      Boolean(constraint.left && isConstraintTerm(constraint.left))
    );
  }

  return Boolean(
    constraint.kind in CONSTRAINT_KIND_SET &&
    constraint.left &&
    isConstraintTerm(constraint.left)
  );
}

const CONSTRAINT_KIND_SET: Readonly<Record<ConstraintKind, true>> = {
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

function constantString(value: SymbolicValue | null | undefined) {
  const constant = constantOf(value);

  return constant.ok && typeof constant.value === "string"
    ? constant.value
    : null;
}

function describeConstraint(constraint: ConstraintLike) {
  const left = describeSymbolic(constraint.left ?? null);

  if (constraint.kind === "truthy" || constraint.kind === "falsy") {
    return `${left} is ${constraint.kind}`;
  }

  return `${left} ${constraint.kind ?? "?"} ${describeSymbolic(constraint.right ?? null)}`;
}

function bindingTerm(bindingKey: string) {
  const result: SymbolicSymbol = {
    kind: "symbol",
    id: `b:${bindingKey}`,
    name: bindingKey,
    bindingKey,
  };

  return result;
}

function sortedPaths(paths: SymbolicResult["paths"]) {
  return [...paths].sort((left, right) => {
    const leftIndex = Number(String(left.id).replace(/^p/, ""));
    const rightIndex = Number(String(right.id).replace(/^p/, ""));

    if (Number.isFinite(leftIndex) && Number.isFinite(rightIndex)) {
      return leftIndex - rightIndex;
    }

    return compareText(String(left.id), String(right.id));
  });
}

function sortedStateEntries(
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

function sortedValueEntries(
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

function asMap<Entry>(value: ReadonlyMap<number, Entry> | null | undefined) {
  return value instanceof Map ? value : new Map<number, Entry>();
}

function positiveInteger(value: number | undefined, fallback: number) {
  return Number.isInteger(value) && (value ?? 0) > 0 ? Number(value) : fallback;
}

function compareContradictions(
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

function compareDeductions(
  left: ConstraintDeduction,
  right: ConstraintDeduction
) {
  return (
    compareText(left.term, right.term) ||
    compareText(left.kind, right.kind) ||
    compareText(String(left.value), String(right.value))
  );
}
