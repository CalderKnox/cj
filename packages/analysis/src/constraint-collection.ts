import type { AbstractInterpretationResult } from "./abstract-interpretation.js";
import type { FunctionCFG } from "./cfg.js";
import {
  bindingTerm,
  sortedStateEntries,
  sortedValueEntries,
} from "./constraint-helpers.js";
import type {
  ConstraintWithoutId,
  PushConstraint,
} from "./constraint-types.js";
import { compareText } from "./cpg-graph.js";
import type { AbstractValue } from "./lattice.js";
import { stableScalar } from "./symbolic-shared.js";
import type { TypeSystemResult } from "./type-system.js";

/** 从抽象解释结果收集 may-fact 约束；不完整或未收敛输入按失败关闭补记 unknown。 */
export function collectAbstractFacts(
  cfgs: readonly FunctionCFG[],
  abstractResults: ReadonlyMap<number, AbstractInterpretationResult>,
  push: PushConstraint
) {
  let incomplete = false;

  for (const cfg of cfgs) {
    const result = abstractResults.get(cfg.id);
    const seen = new Set<string>();

    if (
      result &&
      (result.complete !== true ||
        result.converged !== true ||
        hasLimitations(result.limitations))
    ) {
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

/** 从类型系统结果收集确定的类型事实约束。 */
export function collectTypeFacts(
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

/** 上游层声明了 limitation 时，即使 complete 字段缺失/为真也不能当作完整。 */
export function hasLimitations(
  value: readonly (string | { readonly code?: string })[] | null | undefined
) {
  return value != null && (!Array.isArray(value) || value.length > 0);
}
