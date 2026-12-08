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

import { compareText, orderedCfgs } from "./cpg-graph.js";
import {
  constantOf,
  describeSymbolic,
  isConstraintTerm,
  stableScalar,
  termKey,
} from "./symbolic-shared.js";

const DEFAULT_MAX_CONSTRAINTS = 5_000;
const DEFAULT_MAX_DEDUCTIONS = 1_000;

const RELATIONAL_KINDS = new Set(["lt", "lte", "gt", "gte"]);
const EQUALITY_KINDS = new Set(["eq", "neq"]);
const LOOSE_KINDS = new Set(["looseEq", "looseNeq"]);
const JS_TYPEOF = new Set([
  "undefined",
  "boolean",
  "number",
  "bigint",
  "string",
  "symbol",
  "function",
  "object",
]);

/**
 * 从符号路径、抽象状态与类型结果收集约束。
 *
 * @param {{
 *   programCFG?: object,
 *   abstractResults?: Map<number, object>,
 *   symbolicResults?: Map<number, object>,
 *   typeResults?: object | null,
 *   maxConstraints?: number,
 * }} [context]
 * @returns {{ constraints: object[], truncated: boolean, limitations: string[], stats: object }}
 */
export function collectConstraints(context = {}) {
  const maxConstraints = positiveInteger(
    context.maxConstraints,
    DEFAULT_MAX_CONSTRAINTS
  );
  const constraints = [];
  const limitations = new Set();
  const cfgs = orderedCfgs(context.programCFG);
  let truncated = false;
  let counter = 0;

  const push = (constraint) => {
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
      for (const raw of path.constraints ?? []) {
        if (!isSupportedConstraint(raw)) {
          continue;
        }

        const added = push({
          source: "symbolic",
          definite: true,
          cfgId: cfg.id,
          pathId: path.id,
          nodeId: Number.isInteger(raw.nodeId) ? raw.nodeId : null,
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
    collectTypeFacts(context.typeResults, push);
  }

  if (truncated) {
    limitations.add("constraints-budget");
  }

  return {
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
}

/**
 * 求解约束系统。
 *
 * `deductions` 只来自抽象解释 / 类型这些 may 事实，且只在所有观察一致时
 * 给出；符号路径上的事实只在各自路径内检测矛盾，不会被误当成全局常量。
 *
 * @param {object[]} constraints `collectConstraints()` 的结果
 * @param {{ maxDeductions?: number, collectionTruncated?: boolean }} [options]
 *   `collectionTruncated` 表示约束**收集**阶段已触顶：求解器只看得到部分
 *   证据，因此不能声明 `complete`。调用方必须透传 `collectConstraints()`
 *   的 `truncated`；否则“求解成功”会被误读成“证据完整”。
 * @returns {object}
 */
export function solveConstraints(constraints, options = {}) {
  if (!Array.isArray(constraints)) {
    throw new TypeError("solveConstraints() expects a constraint array");
  }

  const maxDeductions = positiveInteger(
    options.maxDeductions,
    DEFAULT_MAX_DEDUCTIONS
  );
  const collectionTruncated = options.collectionTruncated === true;
  const globalFacts = new Map();
  const pathFacts = new Map();
  const contradictions = [];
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
        ? `${constraint.cfgId}:${constraint.pathId}`
        : null
    );

    if (verdict === "opaque") {
      opaque++;
    }
  }

  const deductions = [];
  let truncated = false;

  for (const key of [...globalFacts.keys()].sort(compareText)) {
    for (const deduction of proposeDeductions(globalFacts.get(key))) {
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

  const limitations = new Set();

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

  return {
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
}

/**
 * @param {Map<string, Map<string, object>>} pathFacts
 * @param {object} constraint
 * @returns {Map<string, object>}
 */
function factsForPath(pathFacts, constraint) {
  const key = `${constraint.cfgId}:${constraint.pathId}`;
  let facts = pathFacts.get(key);

  if (!facts) {
    facts = new Map();
    pathFacts.set(key, facts);
  }

  return facts;
}

/**
 * @param {object[]} cfgs
 * @param {Map<number, object>} abstractResults
 * @param {(constraint: object) => boolean} push
 */
function collectAbstractFacts(cfgs, abstractResults, push) {
  for (const cfg of cfgs) {
    const result = abstractResults.get(cfg.id);
    const seen = new Set();

    for (const [nodeId, states] of sortedStateEntries(result?.states)) {
      for (const phase of ["before", "after"]) {
        const state = states?.[phase];

        if (!(state instanceof Map)) {
          continue;
        }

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

/**
 * @param {number} cfgId
 * @param {number} nodeId
 * @param {string} bindingKey
 * @param {object} value
 * @param {Set<string>} seen
 * @returns {object | null}
 */
function abstractConstraint(cfgId, nodeId, bindingKey, value, seen) {
  const term = bindingTerm(bindingKey);
  const base = {
    source: "abstract",
    definite: false,
    cfgId,
    pathId: null,
    nodeId,
    left: term,
  };

  switch (value?.kind) {
    case "constant": {
      const key = `${cfgId}|${bindingKey}|constant|${stableScalar(value.value)}`;

      if (seen.has(key)) {
        return null;
      }

      seen.add(key);

      return {
        ...base,
        kind: "eq",
        right: { kind: "constant", value: value.value },
        text: `${bindingKey} == ${stableScalar(value.value)}`,
      };
    }

    case "interval": {
      const key = `${cfgId}|${bindingKey}|interval|${value.min}|${value.max}`;

      if (seen.has(key)) {
        return null;
      }

      seen.add(key);

      return {
        ...base,
        kind: "range",
        min: value.min,
        max: value.max,
        text: `${bindingKey} in [${value.min}, ${value.max}]`,
      };
    }

    case "truthy":
    case "falsy": {
      const key = `${cfgId}|${bindingKey}|${value.kind}`;

      if (seen.has(key)) {
        return null;
      }

      seen.add(key);

      return {
        ...base,
        kind: value.kind,
        text: `${bindingKey} is ${value.kind}`,
      };
    }

    case "nullish": {
      const key = `${cfgId}|${bindingKey}|nullish`;

      if (seen.has(key)) {
        return null;
      }

      seen.add(key);

      return {
        ...base,
        kind: "nullish",
        text: `${bindingKey} is null or undefined`,
      };
    }

    case "string": {
      const key = `${cfgId}|${bindingKey}|string`;

      if (seen.has(key)) {
        return null;
      }

      seen.add(key);

      return {
        ...base,
        kind: "type",
        right: { kind: "constant", value: "string" },
        text: `typeof ${bindingKey} === "string"`,
      };
    }

    case "object": {
      const key = `${cfgId}|${bindingKey}|object|${value.objectKind}`;

      if (seen.has(key)) {
        return null;
      }

      seen.add(key);

      return {
        ...base,
        kind: "type",
        right: { kind: "constant", value: value.objectKind ?? "object" },
        text: `${bindingKey} is a ${value.objectKind ?? "object"}`,
      };
    }

    default: {
      // unknown / bottom 观测必须进入求解器：静默丢弃会让“唯一记录到的
      // 常量”看起来像“所有观察一致”，从而产出 proven-value 误报。
      const key = `${cfgId}|${bindingKey}|unknown`;

      if (seen.has(key)) {
        return null;
      }

      seen.add(key);

      return {
        ...base,
        kind: "unknown",
        text: `${bindingKey} is unknown`,
      };
    }
  }
}

/**
 * @param {object | null | undefined} typeResults
 * @param {(constraint: object) => boolean} push
 */
function collectTypeFacts(typeResults, push) {
  for (const fn of typeResults?.functions ?? []) {
    for (const binding of fn.bindings ?? []) {
      if (binding.types?.length !== 1 || binding.types[0] === "unknown") {
        continue;
      }

      const type = binding.types[0];

      if (
        !push({
          source: "type",
          definite: false,
          cfgId: fn.cfgId,
          pathId: null,
          nodeId: null,
          kind: "type",
          left: bindingTerm(binding.key),
          right: { kind: "constant", value: type },
          text: `typeof ${binding.key} === "${type}"`,
        })
      ) {
        return;
      }
    }
  }
}

/**
 * @param {object} constraint
 * @param {Map<string, object>} facts
 * @param {object[]} contradictions
 * @param {string | null} scope
 * @returns {"ok" | "opaque" | "contradiction"}
 */
function applyConstraint(constraint, facts, contradictions, scope) {
  if (!isSupportedConstraint(constraint)) {
    return "opaque";
  }

  if (constraint.kind === "range") {
    return applyRange(constraint, facts);
  }

  const left = constraint.left;
  const key = termKey(left);

  if (key === "?") {
    return "opaque";
  }

  const fact = ensureFact(facts, key, left);

  if (constraint.kind === "unknown") {
    fact.unknownObservations = (fact.unknownObservations ?? 0) + 1;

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

/**
 * @param {object} constraint
 * @param {object} fact
 * @param {object[]} contradictions
 * @param {string | null} scope
 * @returns {"ok" | "contradiction"}
 */
function applyTruthiness(constraint, fact, contradictions, scope) {
  const bucket = constraint.definite ? fact.truthiness : fact.mayTruthiness;

  if (constraint.definite && bucket.size > 0 && !bucket.has(constraint.kind)) {
    contradictions.push(
      contradiction(
        "constraint-truthiness-conflict",
        constraint.left,
        "truthiness",
        [constraint.kind],
        [...fact.evidence, constraint.id],
        scope
      )
    );

    return "contradiction";
  }

  bucket.add(constraint.kind);
  fact.evidence.add(constraint.id);

  return "ok";
}

/**
 * @param {object} constraint
 * @param {object} fact
 * @param {string} type
 * @param {object[]} contradictions
 * @param {string | null} scope
 * @returns {"ok" | "contradiction"}
 */
function addType(constraint, fact, type, contradictions, scope) {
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

/**
 * @param {object} constraint
 * @param {object} fact
 * @param {object[]} contradictions
 * @param {string | null} scope
 * @returns {"ok" | "contradiction" | "opaque"}
 */
function applyEquality(constraint, fact, contradictions, scope) {
  const right = constantOf(constraint.right);

  if (!right.ok) {
    return "opaque";
  }

  const stable = stableScalar(right.value);

  if (constraint.kind === "neq") {
    if (constraint.definite) {
      fact.impossible.set(stable, constraint.id);

      if (fact.constants.has(stable)) {
        contradictions.push(
          contradiction(
            "constraint-equality-conflict",
            constraint.left,
            "value",
            [right.value],
            [...fact.constants.get(stable).evidence, constraint.id],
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
            ...bucket.values().flatMap((entry) => entry.evidence),
            constraint.id,
          ],
          scope
        )
      );

      return "contradiction";
    }

    if (fact.impossible.has(stable)) {
      contradictions.push(
        contradiction(
          "constraint-equality-conflict",
          constraint.left,
          "value",
          [right.value],
          [fact.impossible.get(stable), constraint.id],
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

/**
 * @param {object} constraint
 * @param {Map<string, object>} facts
 * @param {object[]} contradictions
 * @param {string | null} scope
 * @returns {"ok" | "contradiction" | "opaque"}
 */
function applyRelational(constraint, facts, contradictions, scope) {
  const pair = relationalPair(constraint);

  if (!pair) {
    return "opaque";
  }

  const key = termKey(pair.term);

  if (key === "?") {
    return "opaque";
  }

  const fact = ensureFact(facts, key, pair.term);
  const bound = { value: pair.value, constraintId: constraint.id };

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

/**
 * @param {object} constraint
 * @param {object} fact
 * @param {object[]} contradictions
 * @param {string | null} scope
 * @returns {"ok" | "contradiction" | "opaque"}
 */
function applyLoose(constraint, fact, contradictions, scope) {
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

/**
 * @param {object} constraint
 * @param {Map<string, object>} facts
 * @returns {"ok" | "opaque"}
 */
function applyRange(constraint, facts) {
  const term = constraint.left;
  const key = termKey(term);

  if (key === "?") {
    return "opaque";
  }

  const fact = ensureFact(facts, key, term);

  fact.ranges.push({
    min: constraint.min,
    max: constraint.max,
    constraintId: constraint.id,
  });
  fact.evidence.add(constraint.id);

  return "ok";
}

/**
 * @param {Map<string, object>} facts
 * @param {string} key
 * @param {object} term
 * @returns {object}
 */
function ensureFact(facts, key, term) {
  let fact = facts.get(key);

  if (!fact) {
    fact = {
      term,
      bindingKey: term?.bindingKey ?? null,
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

/**
 * @param {object} fact
 * @returns {object[]}
 */
function proposeDeductions(fact) {
  const deductions = [];

  // 至少一个程序点上值是 unknown：不能把“唯一记录到的常量”当成
  // “所有观察一致”。
  if ((fact.unknownObservations ?? 0) > 0) {
    return deductions;
  }

  const term = describeSymbolic(fact.term);
  const bindingKey = fact.bindingKey;
  const range = fact.ranges.length === 1 ? fact.ranges[0] : null;

  if (fact.mayConstants.size === 1 && range == null) {
    const [entry] = fact.mayConstants.values();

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
    deductions.push({
      term,
      bindingKey,
      kind: "type",
      value: [...fact.types][0],
      evidence: [...fact.evidence].sort(compareText),
      confidence: "medium",
    });
  }

  if (fact.ranges.length === 1) {
    deductions.push({
      term,
      bindingKey,
      kind: "range",
      value: { min: fact.ranges[0].min, max: fact.ranges[0].max },
      evidence: [fact.ranges[0].constraintId],
      confidence: "medium",
    });
  }

  const truthiness =
    fact.truthiness.size === 1
      ? [...fact.truthiness][0]
      : fact.mayTruthiness.size === 1
        ? [...fact.mayTruthiness][0]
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

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function typeOfConstant(value) {
  if (value === null) {
    return "null";
  }

  if (value === undefined) {
    return "undefined";
  }

  const type = typeof value;

  return JS_TYPEOF.has(type) ? type : null;
}

/**
 * @param {string} code
 * @param {object} term
 * @param {string} kind
 * @param {unknown[]} values
 * @param {string[]} evidence
 * @param {string | null} scope
 * @returns {object}
 */
function contradiction(code, term, kind, values, evidence, scope) {
  return {
    code,
    term: describeSymbolic(term),
    bindingKey: term?.bindingKey ?? null,
    kind,
    values,
    scope,
    evidence: [...new Set(evidence)].sort(compareText),
    message: `constraint contradiction (${code}) on ${describeSymbolic(term)}`,
  };
}

/**
 * @param {object} constraint
 * @returns {{ term: object, operator: string, value: number } | null}
 */
function relationalPair(constraint) {
  const left = constantOf(constraint.left);
  const right = constantOf(constraint.right);

  if (left.ok && !right.ok && typeof left.value === "number") {
    return {
      term: constraint.right,
      operator: flipOperator(constraint.kind),
      value: left.value,
    };
  }

  if (right.ok && !left.ok && typeof right.value === "number") {
    return {
      term: constraint.left,
      operator: constraint.kind,
      value: right.value,
    };
  }

  return null;
}

/**
 * @param {string} operator
 * @returns {string}
 */
function flipOperator(operator) {
  const flipped = { lt: "gt", lte: "gte", gt: "lt", gte: "lte" };

  return flipped[operator] ?? operator;
}

/**
 * @param {object} current
 * @param {object} candidate
 * @param {boolean} strict
 * @returns {object}
 */
function tighterUpper(current, candidate, strict) {
  if (candidate.value < current.value) {
    return candidate;
  }

  if (candidate.value === current.value && strict) {
    return candidate;
  }

  return current;
}

/**
 * @param {object} current
 * @param {object} candidate
 * @param {boolean} strict
 * @returns {object}
 */
function tighterLower(current, candidate, strict) {
  if (candidate.value > current.value) {
    return candidate;
  }

  if (candidate.value === current.value && strict) {
    return candidate;
  }

  return current;
}

/**
 * @param {number} value
 * @param {object | null} lower
 * @param {object | null} upper
 * @returns {boolean}
 */
function withinBounds(value, lower, upper) {
  if (lower && value < lower.value) {
    return false;
  }

  if (upper && value > upper.value) {
    return false;
  }

  return true;
}

/**
 * @param {object} constraint
 * @returns {boolean}
 */
function isSupportedConstraint(constraint) {
  if (!constraint || typeof constraint.kind !== "string") {
    return false;
  }

  if (constraint.kind === "range") {
    return (
      Number.isFinite(constraint.min) &&
      Number.isFinite(constraint.max) &&
      isConstraintTerm(constraint.left)
    );
  }

  return isConstraintTerm(constraint.left);
}

/**
 * @param {object | null | undefined} value
 * @returns {string | null}
 */
function constantString(value) {
  const constant = constantOf(value);

  return constant.ok && typeof constant.value === "string"
    ? constant.value
    : null;
}

/**
 * @param {object | null | undefined} constraint
 * @returns {string}
 */
function describeConstraint(constraint) {
  const left = describeSymbolic(constraint?.left);

  if (constraint?.kind === "truthy" || constraint?.kind === "falsy") {
    return `${left} is ${constraint.kind}`;
  }

  return `${left} ${constraint?.kind ?? "?"} ${describeSymbolic(constraint?.right)}`;
}

/**
 * @param {string} bindingKey
 * @returns {{ kind: "symbol", id: string, name: string, bindingKey: string }}
 */
function bindingTerm(bindingKey) {
  return {
    kind: "symbol",
    id: `b:${bindingKey}`,
    name: bindingKey,
    bindingKey,
  };
}

/**
 * @param {object[]} paths
 * @returns {object[]}
 */
function sortedPaths(paths) {
  return [...paths].sort((left, right) => {
    const leftIndex = Number(String(left.id).replace(/^p/, ""));
    const rightIndex = Number(String(right.id).replace(/^p/, ""));

    if (Number.isFinite(leftIndex) && Number.isFinite(rightIndex)) {
      return leftIndex - rightIndex;
    }

    return compareText(String(left.id), String(right.id));
  });
}

/**
 * @param {Map<number, object> | Iterable | null | undefined} states
 * @returns {Array<[number, object]>}
 */
function sortedStateEntries(states) {
  if (!(states instanceof Map)) {
    return [];
  }

  return [...states.entries()].sort((left, right) => left[0] - right[0]);
}

/**
 * @param {Map<string, object>} state
 * @returns {Array<[string, object]>}
 */
function sortedValueEntries(state) {
  return [...state.entries()]
    .filter(([key]) => typeof key === "string")
    .sort((left, right) => compareText(left[0], right[0]));
}

/**
 * @param {unknown} value
 * @returns {Map<number, object>}
 */
function asMap(value) {
  return value instanceof Map ? value : new Map();
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * @param {object} left
 * @param {object} right
 * @returns {number}
 */
function compareContradictions(left, right) {
  return (
    compareText(left.scope ?? "", right.scope ?? "") ||
    compareText(left.term, right.term) ||
    compareText(left.code, right.code) ||
    compareText(String(left.values), String(right.values))
  );
}

/**
 * @param {object} left
 * @param {object} right
 * @returns {number}
 */
function compareDeductions(left, right) {
  return (
    compareText(left.term, right.term) ||
    compareText(left.kind, right.kind) ||
    compareText(String(left.value), String(right.value))
  );
}
