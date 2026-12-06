import { describe, expect, it } from "vitest";

import { createFuzzCampaign } from "../../src/insights/fuzz.js";
import { buildProgramIR } from "../../src/insights/ir.js";
import { executeSymbolically } from "../../src/insights/symbolic.js";
import { buildFixture } from "./helpers.js";

function campaign(code, options = {}) {
  const fixture = buildFixture(code);
  const ir = buildProgramIR(fixture);
  const symbolicResults = new Map();

  for (const cfg of fixture.functions) {
    symbolicResults.set(
      cfg.id,
      executeSymbolically(cfg, { references: ir.referencesById.get(cfg.id) })
    );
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
    expect(result.coverage.branchDirections).toBeGreaterThanOrEqual(0);
    expect(result.cases.every((entry) => Array.isArray(entry.args))).toBe(true);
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

  it("is deterministic", () => {
    const code = "function f(x) { if (x === 5) { return 1; } return 2; }";

    expect(JSON.stringify(campaign(code))).toBe(JSON.stringify(campaign(code)));
  });
});
