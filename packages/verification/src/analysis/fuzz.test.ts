import { createFuzzCampaign } from "@cj/analysis/fuzz.js";
import { buildProgramIR } from "@cj/analysis/ir.js";
import { executeSymbolically } from "@cj/analysis/symbolic.js";
import { describe, expect, it } from "vitest";

import { buildFixture } from "./helpers.js";

/** 运行一次 fuzz campaign，脚本内的每个函数都单独做符号执行。 */
function campaign(code: string, options: { maxCases?: number } = {}) {
  const fixture = buildFixture(code);
  const ir = buildProgramIR(fixture);
  const symbolicResults = new Map<
    number,
    ReturnType<typeof executeSymbolically>
  >();

  for (const cfg of fixture.functions) {
    symbolicResults.set(cfg.id, executeSymbolically(cfg));
  }

  return createFuzzCampaign({
    programCFG: fixture,
    ir,
    symbolicResults,
    ...options,
  });
}

describe(createFuzzCampaign, () => {
  it("builds a deterministic path-targeted corpus", () => {
    const result = campaign(`
      function f(x) {
        if (x === 5) { return 1; }
        return 2;
      }
    `);

    expect(result.strategy).toBe("concolic-path-campaign");
    expect(result.cases.length).toBeGreaterThan(0);
    expect(result.coverage.paths).toBeGreaterThan(0);
    expect(result.coverage.branchDirections).toBeGreaterThan(0);
    expect(result.coverage.uniqueDirections).toEqual(["1:5:true"]);
    expect(
      result.cases.every((entry) => entry.predictedBranches.length > 0)
    ).toBe(true);
    expect(result.cases.every((entry) => Array.isArray(entry.args))).toBe(true);
  });

  it("deduplicates and sorts branch directions deterministically", () => {
    const result = createFuzzCampaign({
      probePlan: {
        complete: true,
        seeds: [
          {
            cfgId: 1,
            pathId: "p0",
            args: [5],
            prediction: {
              available: true,
              branches: [
                { nodeId: 5, taken: "true" },
                { nodeId: 5, taken: "false" },
              ],
              feasiblePaths: 1,
              complete: true,
            },
          },
          {
            cfgId: 0,
            pathId: "p0",
            args: [1],
            prediction: {
              available: true,
              branches: [{ nodeId: 5, taken: "true" }],
              feasiblePaths: 1,
              complete: true,
            },
          },
        ],
      },
    });

    expect(result.coverage.branchDirections).toBe(3);
    expect(result.coverage.uniqueDirections).toEqual([
      "0:5:true",
      "1:5:false",
      "1:5:true",
    ]);
  });

  it("derives boundary mutations for numeric seeds", () => {
    const result = campaign(`
      function f(x) {
        if (x === 5) { return 1; }
        return 2;
      }
    `);
    const mutated = result.cases.filter(
      (entry) => entry.mutation === "arg-boundary"
    );

    expect(mutated.length).toBeGreaterThan(0);
    expect(
      mutated.some((entry) => entry.args[0] === 6 || entry.args[0] === 4)
    ).toBe(true);
  });

  it("honours the case budget", () => {
    const result = campaign(
      "function f(x) { if (x === 5) { return 1; } return 2; }",
      { maxCases: 1 }
    );

    expect(result.cases).toHaveLength(1);
    expect(result.truncated).toBe(true);
    expect(result.limitations).toContain("fuzz-case-budget");
  });

  it("downgrades complete and partial when supplied predictions are incomplete", () => {
    const incomplete = createFuzzCampaign({
      probePlan: {
        complete: true,
        seeds: [
          {
            cfgId: 0,
            pathId: "p0",
            args: [1],
            prediction: {
              available: true,
              branches: [],
              feasiblePaths: 1,
              complete: false,
            },
          },
        ],
      },
    });
    const truncated = createFuzzCampaign({
      probePlan: {
        complete: true,
        seeds: [
          {
            cfgId: 0,
            pathId: "p0",
            args: [1],
            prediction: {
              available: true,
              branches: [],
              feasiblePaths: 1,
              complete: true,
              truncated: true,
            },
          },
        ],
      },
    });
    const complete = createFuzzCampaign({
      probePlan: {
        complete: true,
        seeds: [
          {
            cfgId: 0,
            pathId: "p0",
            args: [1],
            prediction: {
              available: true,
              branches: [],
              feasiblePaths: 1,
              complete: true,
              truncated: false,
            },
          },
        ],
      },
    });

    expect(incomplete.complete).toBe(false);
    expect(incomplete.limitations).toContain("fuzz-prediction-incomplete");
    expect(incomplete.cases.every((entry) => entry.partial)).toBe(true);
    expect(truncated.complete).toBe(false);
    expect(truncated.limitations).toContain("fuzz-prediction-truncated");
    expect(truncated.cases.every((entry) => entry.partial)).toBe(true);
    expect(complete.complete).toBe(true);
    expect(complete.cases.every((entry) => !entry.partial)).toBe(true);
  });

  it("downgrades when symbolic results behind the plan are incomplete", () => {
    const result = campaign(`
      function f(x) {
        const y = helper();
        if (x === 5) { return y; }
        return 0;
      }
    `);

    expect(result.complete).toBe(false);
    expect(result.limitations).toContain("probe-symbolic-incomplete");
    expect(result.limitations).toContain("fuzz-prediction-incomplete");
    expect(result.cases.some((entry) => entry.partial)).toBe(true);
  });

  it("is deterministic", () => {
    const code = "function f(x) { if (x === 5) { return 1; } return 2; }";

    expect(JSON.stringify(campaign(code))).toBe(JSON.stringify(campaign(code)));
  });
});
