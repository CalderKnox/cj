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
interface CampaignCase {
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
}

type SeedPrediction = NonNullable<FuzzSeed["prediction"]>;

/** 有界 concolic 模糊测试战役：确定性语料、边界变异与预测覆盖。 */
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
  const cases: CampaignCase[] = [];
  const directions = new Set<string>();
  const paths = new Set<string>();
  const predictionLimitations = new Set<string>();
  let predictionsComplete = true;
  let truncated = false;
  let planMalformed =
    context.probePlan != null &&
    (typeof context.probePlan !== "object" || Array.isArray(context.probePlan));
  const planLimits = readPlanLimitations(plan);
  const plannedSeeds = readPlannedSeeds(plan);

  if (planLimits.malformed || plannedSeeds.malformed) {
    planMalformed = true;
  }

  for (const seed of plannedSeeds.seeds) {
    if (!seed || typeof seed !== "object" || Array.isArray(seed)) {
      planMalformed = true;
      continue;
    }

    if (invalidSeedIdentity(seed)) {
      planMalformed = true;
      continue;
    }

    const mutations = mutateSeed(seed);
    const parsed = parseSeedPrediction(seed.prediction);

    if (parsed.malformed) {
      planMalformed = true;
      predictionsComplete = false;
    }

    const observation = predictionState(parsed.prediction);

    if (observation.malformed || parsed.malformed) {
      planMalformed = true;
    }

    if (observation.partial || parsed.malformed) {
      predictionsComplete = false;
    }

    for (const limitation of observation.observedLimitations) {
      predictionLimitations.add(limitation);
    }

    if (observation.observedLimitations.size > 0) {
      predictionsComplete = false;
    }

    truncated = appendSeedCases({
      cases,
      directions,
      paths,
      maxCases,
      seed,
      mutations,
      prediction: parsed.prediction,
      predictedBranches: observation.predictedBranches,
      predictionPartial: observation.partial || parsed.malformed,
    });

    if (truncated) {
      break;
    }
  }

  const limitations = [...planLimits.limitations, ...predictionLimitations];

  if (planMalformed) {
    limitations.push("fuzz-plan-malformed");
  }

  if (truncated) {
    limitations.push("fuzz-case-budget");
  }

  return {
    schemaVersion: 1,
    engine: "cj-fuzz-campaign",
    strategy: FUZZ_STRATEGY,
    cases,
    coverage: {
      seeds: plannedSeeds.seeds.length,
      paths: paths.size,
      branchDirections: directions.size,
      uniqueDirections: [...directions].sort(),
    },
    budgets: { maxCases, maxSeeds: plannedSeeds.seeds.length },
    truncated,
    complete:
      !truncated &&
      !planMalformed &&
      plan.complete === true &&
      planLimits.limitations.length === 0 &&
      predictionsComplete,
    limitations: [...new Set(limitations)].sort(),
  };
}

function readPlanLimitations(plan: FuzzPlan) {
  const rawLimitations: unknown = plan.limitations;
  const limitations: string[] = [];
  let malformed = false;

  if (Array.isArray(rawLimitations)) {
    for (const limitation of rawLimitations) {
      if (typeof limitation === "string") {
        limitations.push(limitation);
      } else {
        malformed = true;
      }
    }
  } else if (rawLimitations !== undefined) {
    malformed = true;
  }

  return { limitations, malformed };
}

function readPlannedSeeds(plan: FuzzPlan) {
  const rawSeeds: unknown = plan.seeds;

  if (rawSeeds === undefined) {
    return { seeds: [], malformed: false };
  }

  if (!Array.isArray(rawSeeds)) {
    return { seeds: [], malformed: true };
  }

  const seeds: readonly FuzzSeed[] = rawSeeds;
  return { seeds, malformed: false };
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- seed predictions come from untrusted plan input
function parseSeedPrediction(rawPrediction: unknown) {
  const absent = rawPrediction === undefined || rawPrediction === null;
  const prediction: SeedPrediction | null =
    rawPrediction &&
    typeof rawPrediction === "object" &&
    !Array.isArray(rawPrediction)
      ? {
          available: Reflect.get(rawPrediction, "available"),
          complete: Reflect.get(rawPrediction, "complete"),
          truncated: Reflect.get(rawPrediction, "truncated"),
          feasiblePaths: Reflect.get(rawPrediction, "feasiblePaths"),
          limitations: Reflect.get(rawPrediction, "limitations"),
          branches: Reflect.get(rawPrediction, "branches"),
        }
      : null;

  return {
    prediction,
    malformed: !absent && prediction === null,
  };
}

function predictionState(prediction: SeedPrediction | null) {
  const observedLimitations = new Set<string>();
  let malformed = false;
  let predictedBranches: readonly FuzzPredictionBranch[] = [];
  let partial = false;

  if (!prediction) {
    return { observedLimitations, malformed, partial, predictedBranches };
  }

  const rawAvailable: unknown = prediction.available;
  const rawComplete: unknown = prediction.complete;
  const rawTruncated: unknown = prediction.truncated;

  if (
    typeof rawAvailable !== "boolean" ||
    typeof rawComplete !== "boolean" ||
    (rawTruncated !== undefined && typeof rawTruncated !== "boolean") ||
    !validFeasiblePathCount(prediction.feasiblePaths)
  ) {
    malformed = true;
  }

  const rawBranches: unknown = prediction.branches;
  const rawBranchList = Array.isArray(rawBranches) ? rawBranches : [];

  if (
    rawBranches != null &&
    (!Array.isArray(rawBranches) ||
      rawBranchList.some((branch) => !validPredictionBranch(branch)))
  ) {
    malformed = true;
  }

  predictedBranches = Array.isArray(rawBranches)
    ? rawBranches.filter((branch) => validPredictionBranch(branch))
    : [];
  partial =
    prediction.available === false ||
    prediction.complete === false ||
    prediction.truncated === true;

  if (prediction.available === false) {
    observedLimitations.add("fuzz-prediction-unavailable");
  }

  if (prediction.complete === false) {
    observedLimitations.add("fuzz-prediction-incomplete");
  }

  if (prediction.truncated === true) {
    observedLimitations.add("fuzz-prediction-truncated");
  }

  const rawLimitations: unknown = prediction.limitations;

  if (Array.isArray(rawLimitations)) {
    for (const limitation of rawLimitations) {
      if (typeof limitation === "string") {
        observedLimitations.add(limitation);
      } else {
        malformed = true;
      }
    }
  } else if (rawLimitations !== undefined) {
    malformed = true;
  }

  return {
    observedLimitations,
    malformed,
    partial: partial || malformed,
    predictedBranches,
  };
}

interface AppendSeedCasesInput {
  readonly cases: CampaignCase[];
  readonly directions: Set<string>;
  readonly paths: Set<string>;
  readonly maxCases: number;
  readonly seed: FuzzSeed;
  readonly mutations: readonly FuzzMutation[];
  readonly prediction: SeedPrediction | null;
  readonly predictedBranches: readonly FuzzPredictionBranch[];
  readonly predictionPartial: boolean;
}

function appendSeedCases(input: AppendSeedCasesInput) {
  const {
    cases,
    directions,
    paths,
    maxCases,
    seed,
    mutations,
    prediction,
    predictedBranches,
    predictionPartial,
  } = input;
  let truncated = false;

  for (const mutation of mutations) {
    if (cases.length >= maxCases) {
      truncated = true;
      break;
    }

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
      predictedFeasiblePaths: feasiblePathCount(prediction?.feasiblePaths),
      partial:
        seed.partial === true || mutation.partial === true || predictionPartial,
    });
  }

  return truncated;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- validates untrusted prediction branches
function validPredictionBranch(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const nodeId: unknown = Reflect.get(value, "nodeId");
  const taken: unknown = Reflect.get(value, "taken");

  return (
    typeof nodeId === "number" &&
    Number.isInteger(nodeId) &&
    nodeId >= 0 &&
    (taken === "true" || taken === "false")
  );
}

function invalidSeedIdentity(seed: FuzzSeed) {
  return (
    !Number.isInteger(seed.cfgId) ||
    seed.cfgId < 0 ||
    typeof seed.pathId !== "string" ||
    seed.pathId.length === 0 ||
    (seed.functionName !== undefined &&
      seed.functionName !== null &&
      typeof seed.functionName !== "string") ||
    (seed.args !== undefined && !Array.isArray(seed.args)) ||
    (seed.globals !== undefined &&
      (!seed.globals ||
        typeof seed.globals !== "object" ||
        Array.isArray(seed.globals)))
  );
}

function validFeasiblePathCount(value: number | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function feasiblePathCount(value: number | undefined) {
  return validFeasiblePathCount(value) && value !== undefined ? value : 0;
}

function copyGlobals(
  value: Readonly<Record<string, DynamicValue>> | null | undefined
) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  const result: Record<string, DynamicValue> = {};

  for (const key of Object.keys(value)) {
    Object.defineProperty(result, key, {
      value: Reflect.get(value, key),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  return result;
}

/**
 * 对 seed 做确定性边界变异。
 *
 */
function mutateSeed(seed: FuzzSeed) {
  const rawArgs: unknown = seed.args;
  const rawGlobals: unknown = seed.globals;
  const baseArgs: DynamicValue[] = Array.isArray(rawArgs) ? [...rawArgs] : [];
  const argsMalformed = rawArgs !== undefined && !Array.isArray(rawArgs);
  const globalsMalformed =
    rawGlobals !== undefined &&
    (!rawGlobals ||
      typeof rawGlobals !== "object" ||
      Array.isArray(rawGlobals));
  const base = {
    args: baseArgs,
    globals: copyGlobals(seed.globals),
    kind: "seed",
    partial: seed.partial === true || argsMalformed || globalsMalformed,
  };
  const mutations: FuzzMutation[] = [base];

  for (const [index, value] of base.args.entries()) {
    for (const replacement of boundaryValues(value)) {
      const args = [...base.args];
      args[index] = replacement;
      mutations.push({
        args,
        globals: copyGlobals(seed.globals),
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
