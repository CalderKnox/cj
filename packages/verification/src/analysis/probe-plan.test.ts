import { buildCallGraph } from "@cj/analysis/callgraph.js";
import { buildProgramIR } from "@cj/analysis/ir.js";
import { createProbePlan } from "@cj/analysis/probe-plan.js";
import type { ProbePlanContext } from "@cj/analysis/probe-plan.js";
import { executeSymbolically } from "@cj/analysis/symbolic.js";
import { describe, expect, it } from "vitest";

import { buildFixture } from "./helpers.js";

const defined = <T>(value: T | null | undefined) => {
  if (value == null) {
    throw new Error("expected a defined value");
  }

  return value;
};

function plan(code: string, extra: Partial<ProbePlanContext> = {}) {
  const fixture = buildFixture(code);
  const ir = buildProgramIR(fixture);
  const callgraph = buildCallGraph(fixture, { ir });
  const symbolicResults = new Map<
    number,
    ReturnType<typeof executeSymbolically>
  >();

  for (const cfg of fixture.functions) {
    symbolicResults.set(cfg.id, executeSymbolically(cfg));
  }

  return {
    fixture,
    ir,
    probePlan: createProbePlan({
      programCFG: fixture,
      ir,
      callgraph,
      symbolicResults,
      ...extra,
    }),
  };
}

describe(createProbePlan, () => {
  it("creates branch probes with static expectations", () => {
    const { probePlan } = plan(`
      function f(a) {
        if (a) { return 1; }
        return 2;
      }
    `);
    const branch = defined(
      probePlan.probes.find((entry) => entry.kind === "branch")
    );

    expect(branch).toBeTruthy();
    expect(branch.question).toContain("test");
    expect(branch.observation).toBe("taken");
    expect(branch.priority).toBe("high");
  });

  it("uses a constant test as a one-way expectation", () => {
    const { probePlan } = plan(`
      function f() {
        if (false) { return 1; }
        return 2;
      }
    `);
    const branch = defined(
      probePlan.probes.find((entry) => entry.kind === "branch")
    );

    expect(branch.expectation).toBe("false");
    expect(branch.priority).toBe("medium");
  });

  it("creates probes for unresolved calls and report findings", () => {
    const { probePlan } = plan(
      `
        function f() {
          mystery();
          return 1;
        }
      `,
      {
        findings: [
          {
            code: "tainted-flow",
            cfgId: 0,
            nodeId: 2,
            sink: { name: "eval", nodeId: 2 },
          },
          {
            code: "possibly-dead-definition",
            cfgId: 1,
            nodeId: 3,
          },
        ],
      }
    );

    expect(probePlan.probes.some((entry) => entry.kind === "call")).toBe(true);
    expect(probePlan.probes.some((entry) => entry.kind === "sink")).toBe(true);
    expect(probePlan.probes.some((entry) => entry.kind === "definition")).toBe(
      true
    );
  });

  it("derives concrete seeds and a concolic prediction", () => {
    const { probePlan } = plan(`
      function f(x) {
        if (x === 5) { return 1; }
        return 2;
      }
    `);
    const seed = defined(
      probePlan.seeds.find((entry) => entry.args?.[0] === 5)
    );

    expect(seed).toBeTruthy();
    expect(seed.globals).toEqual({});
    expect(seed.prediction.available).toBe(true);
    expect(seed.prediction.limitations).toBeInstanceOf(Array);
  });

  it("produces a deterministic fuzz plan", () => {
    const { probePlan } = plan("function f(a) { return a ? 1 : 2; }");

    expect(probePlan.fuzz.strategy).toBe("deterministic-boundary-corpus");
    expect(probePlan.fuzz.corpus.length).toBeGreaterThan(0);
    expect(probePlan.fuzz.cases).toBe(
      probePlan.seeds.length + probePlan.fuzz.corpus.length
    );
    expect(probePlan.fuzz.targets).toHaveLength(probePlan.probes.length);
  });

  it("fails closed when the probe budget is exhausted", () => {
    const { probePlan } = plan(
      `
        function f(a) {
          if (a) { return 1; }
          if (a) { return 2; }
          return 3;
        }
      `,
      { maxProbes: 1 }
    );

    expect(probePlan.truncated).toBe(true);
    expect(probePlan.limitations).toContain("probe-budget");
    expect(probePlan.complete).toBe(false);
  });

  it("reports missing symbolic evidence", () => {
    const fixture = buildFixture("function f(a) { return a ? 1 : 2; }");
    const probePlan = createProbePlan({ programCFG: fixture });

    expect(probePlan.limitations).toContain("probe-symbolic-missing");
    expect(probePlan.complete).toBe(false);
  });

  it("fails closed when supplied symbolic results are incomplete or truncated", () => {
    const fixture = buildFixture("function f(a) { return a ? 1 : 2; }");
    const ir = buildProgramIR(fixture);
    const incomplete = new Map<
      number,
      ReturnType<typeof executeSymbolically>
    >();
    const truncated = new Map<number, ReturnType<typeof executeSymbolically>>();

    for (const cfg of fixture.functions) {
      const result = executeSymbolically(cfg);

      incomplete.set(cfg.id, {
        ...result,
        complete: false,
        limitations: ["max-paths"],
      });
      truncated.set(cfg.id, {
        ...result,
        complete: false,
        truncated: true,
        limitations: ["max-paths"],
      });
    }

    const incompletePlan = createProbePlan({
      programCFG: fixture,
      ir,
      symbolicResults: incomplete,
    });
    const truncatedPlan = createProbePlan({
      programCFG: fixture,
      ir,
      symbolicResults: truncated,
    });

    expect(incompletePlan.complete).toBe(false);
    expect(incompletePlan.limitations).toContain("probe-symbolic-incomplete");
    expect(incompletePlan.limitations).toContain("max-paths");
    expect(truncatedPlan.complete).toBe(false);
    expect(truncatedPlan.limitations).toContain("probe-symbolic-truncated");
  });

  it("marks seeds partial when the concolic prediction is incomplete", () => {
    const fixture = buildFixture(`
      function f(x) {
        const y = helper();
        if (x === 5) { return y; }
        return 0;
      }
    `);
    const ir = buildProgramIR(fixture);
    const symbolicResults = new Map<
      number,
      ReturnType<typeof executeSymbolically>
    >();

    for (const cfg of fixture.functions) {
      const result = executeSymbolically(cfg);
      // Keep the symbolic layer complete so only the seed prediction is incomplete.
      symbolicResults.set(cfg.id, {
        ...result,
        complete: true,
        truncated: false,
        limitations: [],
      });
    }

    const probePlan = createProbePlan({
      programCFG: fixture,
      ir,
      symbolicResults,
    });
    const seed = defined(
      probePlan.seeds.find((entry) => entry.args?.[0] === 5)
    );

    expect(seed.prediction.complete).toBe(false);
    expect(seed.partial).toBe(true);
    expect(probePlan.complete).toBe(false);
    expect(probePlan.limitations).toContain("probe-prediction-incomplete");
  });

  it("is deterministic", () => {
    const { fixture, ir, probePlan } = plan(`
      function f(x) { if (x === 5) { return 1; } return 2; }
    `);

    const callgraph = buildCallGraph(fixture, { ir });
    const symbolicResults = new Map<
      number,
      ReturnType<typeof executeSymbolically>
    >();

    for (const cfg of fixture.functions) {
      symbolicResults.set(cfg.id, executeSymbolically(cfg));
    }

    const again = createProbePlan({
      programCFG: fixture,
      ir,
      callgraph,
      symbolicResults,
    });

    expect(JSON.stringify(again)).toBe(JSON.stringify(probePlan));
  });

  it("keeps positional slots aligned after a destructured parameter", () => {
    const { probePlan } = plan(`
      function f({ a, b }, c) {
        if (c === 42) { return 1; }
        return 2;
      }
    `);
    const seed = defined(
      probePlan.seeds.find((entry) => entry.args?.[1] === 42)
    );

    expect(seed.args).toEqual([null, 42]);
    expect(seed.args[2]).toBeUndefined();
  });

  it("refuses to bind destructured parameter names to scalar argument slots", () => {
    const { probePlan } = plan(`
      function f({ a, b }) {
        if (a === 5) { return 1; }
        return 2;
      }
    `);

    expect(
      probePlan.seeds.some(
        (entry) => entry.args.length === 1 && entry.args[0] === 5
      )
    ).toBe(false);
  });
});
