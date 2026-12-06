/**
 * 有界 concolic 模糊测试战役（campaign）：以符号路径为起点，生成**确定性**
 * 的输入语料、边界变异与预测覆盖，供动态执行器消费。
 *
 * 它不执行输入、不创建 VM：`cases[*].predictedBranches` 来自
 * `symbolic-concolic.js` 的符号模型；动态侧运行后用真实覆盖回填，再由
 * `trace.js` / `dynamic.js` 与静态结论交叉验证。
 */

import { createProbePlan } from "./probe-plan.js";

const DEFAULT_MAX_CASES = 64;

/** 稳定的 campaign 策略名。 */
export const FUZZ_STRATEGY = "concolic-path-campaign";

/**
 * 生成 concolic 模糊测试战役。
 *
 * @param {{
 *   programCFG?: object,
 *   ir?: object | null,
 *   symbolicResults?: Map<number, object>,
 *   probePlan?: object | null,
 *   abstractResults?: Map<number, object>,
 *   callgraph?: object | null,
 *   findings?: object[],
 *   maxCases?: number,
 *   maxSeeds?: number,
 * }} [context]
 * @returns {object}
 */
export function createFuzzCampaign(context = {}) {
  const maxCases = positiveInteger(context.maxCases, DEFAULT_MAX_CASES);
  const plan =
    context.probePlan ??
    createProbePlan({
      programCFG: context.programCFG,
      ir: context.ir,
      symbolicResults: context.symbolicResults,
      abstractResults: context.abstractResults,
      callgraph: context.callgraph,
      findings: context.findings,
      maxSeeds: context.maxSeeds,
    });
  const cases = [];
  const directions = new Set();
  const paths = new Set();
  let truncated = false;

  for (const seed of plan.seeds ?? []) {
    const mutations = mutateSeed(seed);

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
        partial: seed.partial === true || mutation.partial === true,
      });
    }

    if (truncated) {
      break;
    }
  }

  const limitations = [...(plan.limitations ?? [])];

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
    complete: !truncated && plan.complete === true,
    limitations: [...new Set(limitations)].sort(),
  };
}

/**
 * 对 seed 做确定性边界变异。
 *
 * @param {object} seed
 * @returns {object[]}
 */
function mutateSeed(seed) {
  const base = {
    args: [...(seed.args ?? [])],
    globals: { ...seed.globals },
    kind: "seed",
    partial: seed.partial === true,
  };
  const mutations = [base];

  for (const [index, value] of base.args.entries()) {
    for (const replacement of boundariesOf(value)) {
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
    for (const replacement of boundariesOf(base.globals[name])) {
      mutations.push({
        args: [...base.args],
        globals: { ...base.globals, [name]: replacement },
        kind: "global-boundary",
      });
    }
  }

  return mutations;
}

/**
 * @param {unknown} value
 * @returns {unknown[]}
 */
function boundariesOf(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return [...new Set([0, 1, -1, value - 1, value + 1])].filter(
      (candidate) => candidate !== value
    );
  }

  if (typeof value === "boolean") {
    return [!value];
  }

  if (typeof value === "string") {
    return [...new Set(["", "a", `${value}a`])].filter(
      (candidate) => candidate !== value
    );
  }

  if (value === null || value === undefined) {
    return value === null ? [0, ""] : [null];
  }

  return [];
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
