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

import { positiveInteger } from "@cj/core/shared/budgets.js";
import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";

import type { AbstractInterpretationResult } from "./abstract-interpretation.js";
import type { FunctionCFG } from "./cfg.js";
import {
  applyConstantLeft,
  applyNullish,
  applyTruthiness,
  asMap,
  bindingTerm,
  compareContradictions,
  compareDeductions,
  constantMatchesType,
  constantMatchesTypeof,
  constantString,
  contradiction,
  DEFAULT_BOUND_STRICTNESS,
  describeConstraint,
  ensureStrictness,
  equalityKey,
  isSupportedConstraint,
  JS_TYPEOF,
  proposeDeductions,
  relationalPair,
  sortedPaths,
  sortedStateEntries,
  sortedValueEntries,
  tagTruthiness,
  withinBounds,
} from "./constraint-helpers.js";
import type {
  BoundStrictness,
  BoundStrictnessMap,
} from "./constraint-helpers.js";
import type {
  CollectedConstraint,
  ConstraintCollectionContext,
  ConstraintCollectionResult,
  ConstraintContradiction,
  ConstraintDeduction,
  ConstraintFact,
  ConstraintSolveOptions,
  ConstraintSolveResult,
  ConstraintWithoutId,
  FactMap,
  NumericBound,
  PushConstraint,
} from "./constraint-types.js";
import { compareText, orderedCfgs } from "./cpg-graph.js";
import type { AbstractValue } from "./lattice.js";
import { constantOf, stableScalar, termKey } from "./symbolic-shared.js";
import type { SymbolicValue } from "./symbolic-shared.js";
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
  let inputIncomplete = false;
  let symbolicIncomplete = false;

  for (const cfg of cfgs) {
    const result = symbolicResults.get(cfg.id);

    if (result && (result.complete !== true || result.truncated === true)) {
      // 不完整的符号执行只给出部分路径；其约束仍可用于路径内矛盾检测，
      // 但收集结果不能声明 complete。
      symbolicIncomplete = true;
    }

    for (const path of sortedPaths(result?.paths ?? [])) {
      for (const raw of path.constraints) {
        // 未支持的约束也必须保留下来交给求解器计为 opaque，
        // 静默丢弃会让 complete 误报为 true。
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
    inputIncomplete = collectAbstractFacts(
      cfgs,
      asMap(context.abstractResults),
      push
    );
  }

  if (!truncated && !inputIncomplete) {
    const typeResults = context.typeResults ?? null;

    if (typeResults != null && typeResults.complete !== true) {
      // An incomplete type layer can carry facts derived from partial upstream
      // evidence; do not turn them into global may-facts.
      inputIncomplete = true;
    } else {
      collectTypeFacts(typeResults, push);
    }
  }

  if (symbolicIncomplete) {
    inputIncomplete = true;
  }

  if (truncated) {
    limitations.add("constraints-budget");
  }

  if (inputIncomplete) {
    limitations.add("constraints-input-incomplete");
  }

  const result: ConstraintCollectionResult = {
    constraints,
    truncated,
    complete: !truncated && !inputIncomplete,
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

/**
 * 求解约束系统。
 *
 * 外部调用方若同时拿到 `collectConstraints()` 的结果，必须传入
 * `collectionTruncated: !collected.complete`；否则求解器无法得知约束收集
 * 曾触顶或上游输入不完整，会错误地报告 `complete: true`。
 *
 * 当 `collectionTruncated === true` 时，缺失观察可能让“所有已收集观察一致”
 * 为假，因此不生成任何全局推论（`deductions` 为空），只保留原始观察统计、
 * 路径内矛盾与 limitations。仅达到 `maxDeductions` 输出上限时保留已可靠
 * 建立的推论子集，并标记 `truncated` 与 `constraints-deduction-budget`。
 */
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
  const boundStrictness: BoundStrictnessMap = new WeakMap<
    ConstraintFact,
    BoundStrictness
  >();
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
        : null,
      boundStrictness
    );

    if (verdict === "opaque") {
      opaque++;
    }
  }

  const deductions: ConstraintDeduction[] = [];
  let truncated = false;

  // 收集不完整时缺失的观察可能推翻任何“全部一致”的全局推论；
  // 失败关闭：保留已收集事实的矛盾与统计，但不生成全局 deductions。
  if (!collectionTruncated) {
    for (const key of [...globalFacts.keys()].sort(compareText)) {
      const fact = globalFacts.get(key);

      if (!fact) {
        continue;
      }

      for (const deduction of proposeDeductions(fact, boundStrictness)) {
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
  let incomplete = false;

  for (const cfg of cfgs) {
    const result = abstractResults.get(cfg.id);
    const seen = new Set<string>();

    if (result && (result.complete !== true || result.converged !== true)) {
      // Partial / unconverged abstract states are not may-facts. Keep an
      // explicit unknown observation for every observed binding so the solver
      // cannot mistake an earlier complete observation for "all agree".
      incomplete = true;

      for (const bindingKey of observedBindingKeys(result.states)) {
        const constraint = unknownAbstractConstraint(cfg.id, bindingKey, seen);

        if (constraint && !push(constraint)) {
          return incomplete;
        }
      }

      continue;
    }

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
            return incomplete;
          }
        }
      }
    }
  }

  return incomplete;
}

function observedBindingKeys(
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
  const keys = new Set<string>();

  for (const [, entries] of sortedStateEntries(states)) {
    for (const phase of ["before", "after"] as const) {
      for (const [key] of sortedValueEntries(entries[phase])) {
        keys.add(key);
      }
    }
  }

  return [...keys].sort(compareText);
}

function unknownAbstractConstraint(
  cfgId: number,
  bindingKey: string,
  seen: Set<string>
) {
  const key = `${cfgId}|${bindingKey}|unknown`;

  if (seen.has(key)) {
    return null;
  }

  seen.add(key);

  const term = bindingTerm(bindingKey);
  const result: ConstraintWithoutId = {
    source: "abstract",
    definite: false,
    cfgId,
    pathId: null,
    nodeId: null,
    kind: "unknown",
    left: term,
    text: `${bindingKey} is unknown`,
  };

  return result;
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
  scope: string | null,
  boundStrictness: BoundStrictnessMap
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

  if (RELATIONAL_KINDS.has(constraint.kind)) {
    return applyRelational(
      constraint,
      facts,
      contradictions,
      scope,
      boundStrictness
    );
  }

  if (EQUALITY_KINDS.has(constraint.kind)) {
    return applyEquality(
      constraint,
      facts,
      contradictions,
      scope,
      boundStrictness
    );
  }

  const left = constraint.left;
  const key = termKey(left);

  if (key === "?") {
    return "opaque";
  }

  const constantLeft = constantOf(left);

  if (constantLeft.ok) {
    const verdict = applyConstantLeft(
      constraint,
      constantLeft.value,
      contradictions,
      scope
    );

    if (verdict !== null) {
      return verdict;
    }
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
    return applyNullish(constraint, fact, contradictions, scope);
  }

  if (LOOSE_KINDS.has(constraint.kind)) {
    return applyLoose(constraint, fact, contradictions, scope);
  }

  return "opaque";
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

    const implied = tagTruthiness(type);

    if (
      implied != null &&
      fact.truthiness.size > 0 &&
      !fact.truthiness.has(implied)
    ) {
      contradictions.push(
        contradiction(
          "constraint-truthiness-conflict",
          constraint.left,
          "truthiness",
          [implied, ...fact.truthiness],
          [...fact.evidence, constraint.id],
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
  facts: FactMap,
  contradictions: ConstraintContradiction[],
  scope: string | null,
  boundStrictness: BoundStrictnessMap
) {
  const leftConstant = constantOf(constraint.left);
  const rightConstant = constantOf(constraint.right);

  if (leftConstant.ok && rightConstant.ok) {
    const equal = leftConstant.value === rightConstant.value;
    const conflict = constraint.kind === "neq" ? equal : !equal;

    if (conflict) {
      contradictions.push(
        contradiction(
          constraint.kind === "neq"
            ? "constraint-equality-conflict"
            : "constraint-value-conflict",
          constraint.left,
          "value",
          [leftConstant.value, rightConstant.value],
          [constraint.id],
          scope
        )
      );

      return "contradiction";
    }

    return "ok";
  }

  if (rightConstant.ok) {
    return applyTermEquality(
      constraint,
      facts,
      constraint.left,
      rightConstant.value,
      contradictions,
      scope,
      boundStrictness
    );
  }

  if (leftConstant.ok && constraint.right) {
    return applyTermEquality(
      constraint,
      facts,
      constraint.right,
      leftConstant.value,
      contradictions,
      scope,
      boundStrictness
    );
  }

  return "opaque";
}

function applyTermEquality(
  constraint: CollectedConstraint,
  facts: FactMap,
  term: SymbolicValue,
  value: PrimitiveConstant,
  contradictions: ConstraintContradiction[],
  scope: string | null,
  boundStrictness: BoundStrictnessMap
) {
  const key = termKey(term);

  if (key === "?") {
    return "opaque";
  }

  const fact = ensureFact(facts, key, term);
  const stable = equalityKey(value);

  if (constraint.kind === "neq") {
    if (constraint.definite) {
      if (typeof value === "number" && Number.isNaN(value)) {
        fact.evidence.add(constraint.id);

        return "ok";
      }

      fact.impossible.set(stable, constraint.id);
      const constant = fact.constants.get(stable);

      if (constant) {
        contradictions.push(
          contradiction(
            "constraint-equality-conflict",
            term,
            "value",
            [value],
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
    if (typeof value === "number" && Number.isNaN(value)) {
      contradictions.push(
        contradiction(
          "constraint-value-conflict",
          term,
          "value",
          [value],
          [constraint.id],
          scope
        )
      );

      return "contradiction";
    }

    if (bucket.size > 0 && !bucket.has(stable)) {
      contradictions.push(
        contradiction(
          "constraint-value-conflict",
          term,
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
          term,
          "value",
          [value],
          [impossible, constraint.id],
          scope
        )
      );

      return "contradiction";
    }

    for (const tag of fact.typeofs) {
      if (!constantMatchesTypeof(value, tag)) {
        contradictions.push(
          contradiction(
            "constraint-type-value-conflict",
            term,
            "type",
            [value, tag],
            [...fact.typeEvidence, constraint.id],
            scope
          )
        );

        return "contradiction";
      }
    }

    for (const type of fact.types) {
      if (!constantMatchesType(value, type)) {
        contradictions.push(
          contradiction(
            "constraint-type-value-conflict",
            term,
            "type",
            [value, type],
            [...fact.evidence, constraint.id],
            scope
          )
        );

        return "contradiction";
      }
    }

    if (fact.nullish && value !== null && value !== undefined) {
      contradictions.push(
        contradiction(
          "constraint-nullish-conflict",
          term,
          "nullish",
          [value],
          [...fact.evidence, constraint.id],
          scope
        )
      );

      return "contradiction";
    }

    const truthiness = value ? "truthy" : "falsy";

    if (fact.truthiness.size > 0 && !fact.truthiness.has(truthiness)) {
      contradictions.push(
        contradiction(
          "constraint-value-conflict",
          term,
          "value",
          [value],
          [...fact.evidence, constraint.id],
          scope
        )
      );

      return "contradiction";
    }

    const strictness = boundStrictness.get(fact) ?? DEFAULT_BOUND_STRICTNESS;

    if (
      typeof value === "number" &&
      !withinBounds(
        value,
        fact.lower,
        fact.upper,
        strictness.lower,
        strictness.upper
      )
    ) {
      contradictions.push(
        contradiction(
          "constraint-range-value-conflict",
          term,
          "range",
          [value],
          [
            ...(fact.lower ? [fact.lower.constraintId] : []),
            ...(fact.upper ? [fact.upper.constraintId] : []),
            constraint.id,
          ],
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
    bucket.set(stable, { value, evidence: [constraint.id] });
  }

  fact.evidence.add(constraint.id);

  return "ok";
}

function applyRelational(
  constraint: CollectedConstraint,
  facts: FactMap,
  contradictions: ConstraintContradiction[],
  scope: string | null,
  boundStrictness: BoundStrictnessMap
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
  const strictness = ensureStrictness(boundStrictness, fact);

  if (pair.operator === "lt" || pair.operator === "lte") {
    const strict = pair.operator === "lt";

    if (
      fact.upper == null ||
      pair.value < fact.upper.value ||
      (pair.value === fact.upper.value && strict && !strictness.upper)
    ) {
      fact.upper = bound;
      strictness.upper = strict;
    }
  } else {
    const strict = pair.operator === "gt";

    if (
      fact.lower == null ||
      pair.value > fact.lower.value ||
      (pair.value === fact.lower.value && strict && !strictness.lower)
    ) {
      fact.lower = bound;
      strictness.lower = strict;
    }
  }

  fact.evidence.add(constraint.id);

  if (fact.lower && fact.upper) {
    if (
      fact.lower.value > fact.upper.value ||
      (fact.lower.value === fact.upper.value &&
        (strictness.lower || strictness.upper))
    ) {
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
  }

  for (const entry of fact.constants.values()) {
    if (
      typeof entry.value === "number" &&
      !withinBounds(
        entry.value,
        fact.lower,
        fact.upper,
        strictness.lower,
        strictness.upper
      )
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
