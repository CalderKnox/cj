/**
 * 有界 concolic 模糊测试战役（campaign）：以符号路径为起点，生成**确定性**
 * 的输入语料、边界变异与预测覆盖，供动态执行器消费。
 *
 * 它不执行输入、不创建 VM：`cases[*].predictedBranches` 来自
 * `symbolic-concolic.js` 的符号模型；动态侧运行后用真实覆盖回填，再由
 * `trace.js` / `dynamic.js` 与静态结论交叉验证。
 */

import { boundaryValues } from "@cj/core/shared/boundary-values.js";
import type { DynamicValue } from "@cj/core/shared/boundary-values.js";
import { positiveInteger } from "@cj/core/shared/budgets.js";

import { createProbePlan } from "./probe-plan.js";

const DEFAULT_MAX_CASES = 64;

interface FuzzPredictionBranch {
  readonly nodeId: number;
  readonly taken: "true" | "false";
}

interface FuzzSeed {
  readonly cfgId: number;
  readonly functionName?: string | null;
  readonly pathId: string;
  readonly args?: readonly DynamicValue[];
  readonly globals?: Readonly<Record<string, DynamicValue>>;
  readonly partial?: boolean;
  readonly prediction?: {
    readonly available?: boolean;
    readonly branches?: readonly FuzzPredictionBranch[] | null;
    readonly feasiblePaths?: number;
    readonly complete?: boolean;
    readonly truncated?: boolean;
    readonly limitations?: readonly string[];
  };
}

interface FuzzPlan {
  readonly seeds?: readonly FuzzSeed[];
  readonly limitations?: readonly string[];
  readonly complete?: boolean;
}

type ProbePlanContext = NonNullable<Parameters<typeof createProbePlan>[0]>;

interface FuzzCampaignContext extends ProbePlanContext {
  readonly probePlan?: FuzzPlan | null;
  readonly maxCases?: number;
}

interface FuzzMutation {
  readonly args: DynamicValue[];
  readonly globals: Record<string, DynamicValue>;
  readonly kind: string;
  readonly partial?: boolean;
}

/** 稳定的 campaign 策略名。 */
export const FUZZ_STRATEGY = "concolic-path-campaign";

/**
 * 生成 concolic 模糊测试战役。
 *
 */
export function createFuzzCampaign(context: FuzzCampaignContext = {}) {
  const maxCases = positiveInteger(context.maxCases, DEFAULT_MAX_CASES);
  // SAFETY: ProbePlan exposes the seed / completion subset consumed by the
  // bounded fuzz campaign; probe-only fields are intentionally ignored here.
  const plan = (context.probePlan ??
    createProbePlan({
      programCFG: context.programCFG,
      ir: context.ir,
      symbolicResults: context.symbolicResults,
      abstractResults: context.abstractResults,
      callgraph: context.callgraph,
      findings: context.findings,
      maxSeeds: context.maxSeeds,
    })) as FuzzPlan;
  const cases: {
    id: string;
    cfgId: number;
    targetName: string | null;
    pathId: string;
    args: DynamicValue[];
    globals: Record<string, DynamicValue>;
    mutation: string;
    predictedBranches: FuzzPredictionBranch[];
    predictedFeasiblePaths: number;
    partial: boolean;
  }[] = [];
  const directions = new Set<string>();
  const paths = new Set<string>();
  const predictionLimitations = new Set<string>();
  let predictionsComplete = true;
  let truncated = false;

  for (const seed of plan.seeds ?? []) {
    const mutations = mutateSeed(seed);
    const prediction = seed.prediction ?? null;
    const predictionPartial =
      prediction != null &&
      (prediction.available === false ||
        prediction.complete === false ||
        prediction.truncated === true);
    const observedLimitations = new Set<string>();

    if (predictionPartial) {
      predictionsComplete = false;
    }

    if (prediction) {
      if (prediction.available === false) {
        observedLimitations.add("fuzz-prediction-unavailable");
      }

      if (prediction.complete === false) {
        observedLimitations.add("fuzz-prediction-incomplete");
      }

      if (prediction.truncated === true) {
        observedLimitations.add("fuzz-prediction-truncated");
      }

      for (const limitation of prediction.limitations ?? []) {
        if (typeof limitation === "string") {
          observedLimitations.add(limitation);
        }
      }
    }

    for (const limitation of observedLimitations) {
      predictionLimitations.add(limitation);
    }

    if (observedLimitations.size > 0) {
      predictionsComplete = false;
    }

    for (const mutation of mutations) {
      if (cases.length >= maxCases) {
        truncated = true;
        break;
      }

      const predictedBranches = seed.prediction?.branches ?? [];

      for (const branch of predictedBranches) {
        directions.add(`${seed.cfgId}:${branch.nodeId}:${branch.taken}`);
      }

      paths.add(`${seed.cfgId}:${seed.pathId}`);
      cases.push({
        id: `case/${cases.length}`,
        cfgId: seed.cfgId,
        targetName: seed.functionName ?? null,
        pathId: seed.pathId,
        args: [...mutation.args],
        globals: { ...mutation.globals },
        mutation: mutation.kind,
        predictedBranches: predictedBranches.map((branch) => ({
          nodeId: branch.nodeId,
          taken: branch.taken,
        })),
        predictedFeasiblePaths: seed.prediction?.feasiblePaths ?? 0,
        partial:
          seed.partial === true ||
          mutation.partial === true ||
          predictionPartial,
      });
    }

    if (truncated) {
      break;
    }
  }

  const limitations = [...(plan.limitations ?? []), ...predictionLimitations];

  if (truncated) {
    limitations.push("fuzz-case-budget");
  }

  return {
    schemaVersion: 1,
    engine: "cj-fuzz-campaign",
    strategy: FUZZ_STRATEGY,
    cases,
    coverage: {
      seeds: plan.seeds?.length ?? 0,
      paths: paths.size,
      branchDirections: directions.size,
      uniqueDirections: [...directions].sort(),
    },
    budgets: { maxCases, maxSeeds: plan.seeds?.length ?? 0 },
    truncated,
    complete: !truncated && plan.complete === true && predictionsComplete,
    limitations: [...new Set(limitations)].sort(),
  };
}

/**
 * 对 seed 做确定性边界变异。
 *
 */
function mutateSeed(seed: FuzzSeed) {
  const base = {
    args: [...(seed.args ?? [])],
    globals: { ...seed.globals },
    kind: "seed",
    partial: seed.partial === true,
  };
  const mutations: FuzzMutation[] = [base];

  for (const [index, value] of base.args.entries()) {
    for (const replacement of boundaryValues(value)) {
      const args = [...base.args];
      args[index] = replacement;
      mutations.push({
        args,
        globals: { ...base.globals },
        kind: "arg-boundary",
      });
    }
  }

  for (const name of Object.keys(base.globals).sort()) {
    for (const replacement of boundaryValues(base.globals[name])) {
      mutations.push({
        args: [...base.args],
        globals: { ...base.globals, [name]: replacement },
        kind: "global-boundary",
      });
    }
  }

  return mutations;
}
