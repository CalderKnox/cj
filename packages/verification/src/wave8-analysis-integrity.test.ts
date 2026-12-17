import { parseExpression } from "@babel/parser";
import { runAbstractInterpretation } from "@cj/analysis/abstract-interpretation.js";
import { buildCallGraph } from "@cj/analysis/callgraph.js";
import { cpgBackwardSlice } from "@cj/analysis/cpg-query.js";
import { verifyCPG } from "@cj/analysis/cpg-verify.js";
import { buildCPG } from "@cj/analysis/cpg.js";
import { crossValidateBranches } from "@cj/analysis/cross-validate.js";
import { buildDataFlow } from "@cj/analysis/dataflow.js";
import { crossValidateDynamic, sourceHash } from "@cj/analysis/dynamic.js";
import { createFuzzCampaign } from "@cj/analysis/fuzz.js";
import { judgeInsights } from "@cj/analysis/insight-judgement.js";
import { createProbePlan } from "@cj/analysis/probe-plan.js";
import { createRestoreEvidence } from "@cj/analysis/restore-evidence.js";
import { isFeasible } from "@cj/analysis/symbolic-feasibility.js";
import {
  evaluateSymbolic,
  executeSymbolically,
} from "@cj/analysis/symbolic.js";
import { reachableIds } from "@cj/analysis/taint-findings.js";
import { inferTypes } from "@cj/analysis/type-system.js";
import { describe, expect, it } from "vitest";

import { requireValue } from "./analysis/fixtures.js";
import { buildFixture, findFunction } from "./analysis/helpers.js";

function entryFunction(code: string, name = "f") {
  const fixture = buildFixture(code);
  const cfg = requireValue(
    findFunction(fixture.functions, name),
    `${name} CFG`
  );

  return { fixture, cfg };
}

function reachableCfg(
  reachable?: ReadonlySet<number> | readonly number[] | string
) {
  // SAFETY: reachableIds() only reads nodes and the optional reachable field.
  return {
    nodes: [{ id: 1 }, { id: 2 }],
    ...(reachable === undefined ? {} : { reachable }),
  } as never;
}

function minimalAbstract(
  complete: boolean | string | undefined,
  branchFeasibility: ReadonlyMap<number, string> | string = new Map<
    number,
    string
  >()
) {
  // SAFETY: deliberately malformed abstract results exercise runtime validation.
  return {
    complete,
    branchFeasibility,
    limitations: [],
    states: new Map(),
  } as never;
}

function judgementContext(reportComplete: boolean) {
  // SAFETY: judgeInsights() only reads completeness flags from these fields.
  return {
    report: { complete: reportComplete },
    cfa: { complete: true },
    types: { complete: true },
    solved: { complete: true },
    probePlan: { complete: true },
    patterns: { complete: true },
    fuzz: { complete: true },
  } as never;
}

function contradictoryInsight() {
  // SAFETY: judgeInsights() only reads verdict/severity/contradictory here.
  return {
    code: "layer-disagreement",
    severity: "info",
    verdict: "inconclusive",
    confidence: "low",
    contradictory: true,
    evidence: [],
    location: {},
    subject: {},
    title: "contradiction",
    explanation: "contradiction",
  } as never;
}

describe("wave 8 analysis fail-closed integrity", () => {
  it("1. never treats an empty or malformed reachable set as all nodes", () => {
    expect(reachableIds(reachableCfg()).size).toBe(2);
    expect(reachableIds(reachableCfg(new Set<number>())).size).toBe(0);
    expect(reachableIds(reachableCfg([])).size).toBe(0);
    expect(reachableIds(reachableCfg("bad")).size).toBe(0);
    // SAFETY: explicitly undefined reachable property exercises malformed guard.
    expect(
      reachableIds({ nodes: [{ id: 1 }], reachable: undefined } as never).size
    ).toBe(0);
  });

  it("2. dataflow complete fails closed on every recorded limitation", () => {
    const field = entryFunction("function f(o) { o.x = 1; return o; }");
    const report = buildDataFlow(field.cfg, {
      references: field.fixture.referencesFor(field.cfg),
    });

    expect(report.complete).toBe(false);
    expect(report.limitations.length).toBeGreaterThan(0);

    const clean = entryFunction("function f(a) { let b = a; return b; }");
    const cleanReport = buildDataFlow(clean.cfg, {
      references: clean.fixture.referencesFor(clean.cfg),
    });

    expect(cleanReport.limitations).toEqual([]);
    expect(cleanReport.complete).toBe(true);
  });

  it("3. CPG lossy CDG and callgraph limitations make completeness false", () => {
    const fixture = buildFixture(
      "function f(x) { try { return x; } catch (e) { return e; } }"
    );
    const cpg = buildCPG(fixture);

    expect(cpg.cdgComplete).toBe(false);
    expect(cpg.complete).toBe(false);
    expect(cpg.limitations).toContain("cpg-cdg-exception-approximate");

    const conflicting = {
      ...buildCallGraph(fixture),
      complete: true,
      limitations: ["call-budget"],
    };
    const bounded = buildCPG(fixture, { callgraph: conflicting });

    expect(bounded.callComplete).toBe(false);
    expect(bounded.complete).toBe(false);
    expect(bounded.limitations).toContain("call-budget");
  });

  it("4. symbolic and abstract interpretation mark missing CFG nodes", () => {
    const { cfg } = entryFunction(
      "function f(a) { if (a) { return 1; } return 2; }"
    );
    const byId = new Map(
      [...cfg.nodeById].filter(([nodeId]) => nodeId !== cfg.entry)
    );
    // SAFETY: same FunctionCFG contract with the entry node deliberately removed.
    const broken = { ...cfg, nodeById: byId } as typeof cfg;
    const symbolic = executeSymbolically(broken);

    expect(symbolic.complete).toBe(false);
    expect(symbolic.truncated).toBe(true);
    expect(symbolic.limitations).toContain("missing-node");
    expect(symbolic.paths).toHaveLength(1);

    const abstract = runAbstractInterpretation(broken);

    expect(abstract.complete).toBe(false);
    expect(
      abstract.limitations.some((entry) => entry.code === "missing-node")
    ).toBe(true);
  });

  it("5. type system requires an explicit true abstract completeness flag", () => {
    const fixture = buildFixture("function f() { return 1; }");
    const valid = new Map(
      fixture.functions.map((cfg) => [cfg.id, minimalAbstract(true)])
    );
    const completeTypes = inferTypes({
      programCFG: fixture,
      abstractResults: valid,
    });

    expect(completeTypes.complete).toBe(true);

    for (const bad of [undefined, "true", false]) {
      const results = new Map(
        fixture.functions.map((cfg) => [cfg.id, minimalAbstract(bad)])
      );
      const types = inferTypes({
        programCFG: fixture,
        abstractResults: results,
      });

      expect(types.complete).toBe(false);
      expect(types.limitations).toContain("types-abstract-incomplete");
    }
  });

  it("6. probe plan rejects malformed symbolic results and incomplete abstract ones", () => {
    const fixture = buildFixture("function f(a) { return a ? 1 : 2; }");
    const symbolicResults = new Map(
      fixture.functions.map((cfg) => [cfg.id, executeSymbolically(cfg)])
    );
    const abstractComplete = new Map(
      fixture.functions.map((cfg) => [
        cfg.id,
        { branchFeasibility: new Map(), complete: true },
      ])
    );
    const valid = createProbePlan({
      programCFG: fixture,
      symbolicResults,
      abstractResults: abstractComplete,
    });

    expect(valid.complete).toBe(true);

    // SAFETY: deliberately malformed symbolic result exercises runtime validation.
    const malformedSymbolicEntry = {} as never;
    const malformedSymbolic = createProbePlan({
      programCFG: fixture,
      symbolicResults: new Map([[fixture.program.id, malformedSymbolicEntry]]),
    });

    expect(malformedSymbolic.complete).toBe(false);
    expect(malformedSymbolic.limitations).toContain("probe-symbolic-malformed");

    const incompleteAbstract = createProbePlan({
      programCFG: fixture,
      symbolicResults,
      abstractResults: new Map(
        fixture.functions.map((cfg) => [
          cfg.id,
          { branchFeasibility: new Map(), complete: false },
        ])
      ),
    });

    expect(incompleteAbstract.complete).toBe(false);
    expect(incompleteAbstract.limitations).toContain(
      "probe-abstract-incomplete"
    );

    // SAFETY: deliberately non-Map branchFeasibility exercises runtime validation.
    const malformedAbstractEntry = {
      branchFeasibility: "not-a-map",
      complete: true,
    } as never;
    const malformedAbstract = createProbePlan({
      programCFG: fixture,
      symbolicResults,
      abstractResults: new Map(
        fixture.functions.map((cfg) => [cfg.id, malformedAbstractEntry])
      ),
    });

    expect(malformedAbstract.complete).toBe(false);
    expect(malformedAbstract.limitations).toContain("probe-abstract-malformed");
  });

  it("7. cross validation rejects malformed CFGs, results and strict completeness", () => {
    const cfg = { id: 1, kind: "function", name: "f" };
    // SAFETY: deliberately malformed CFG entries exercise runtime validation.
    const malformedFunctions = [{}, true, []] as never;
    const malformedCfg = crossValidateBranches(
      malformedFunctions,
      new Map(),
      new Map()
    );

    expect(malformedCfg.complete).toBe(false);
    expect(malformedCfg.limitations).toContain("cross-validation-malformed");

    // SAFETY: deliberately malformed layer results exercise runtime validation.
    const malformedLayer = new Map([
      [
        1,
        {
          branchFeasibility: new Map([[10, "bogus"]]),
          complete: "true",
        },
      ],
    ]) as never;
    const malformedResult = crossValidateBranches(
      [cfg],
      malformedLayer,
      new Map([
        [
          1,
          {
            prunedBranches: [{ nodeId: 10, taken: "false" }],
            complete: true,
          },
        ],
      ])
    );

    expect(malformedResult.complete).toBe(false);
    expect(malformedResult.limitations).toContain("cross-validation-malformed");

    const strictComplete = crossValidateBranches(
      [cfg],
      new Map([[1, minimalAbstract(undefined)]]),
      new Map([
        [
          1,
          {
            prunedBranches: [{ nodeId: 10, taken: "false" }],
            complete: true,
          },
        ],
      ])
    );

    expect(strictComplete.complete).toBe(false);
    expect(strictComplete.limitations).toContain("cross-validation-malformed");
  });

  it("8. fuzz campaign validates seed identities and finite feasible path counts", () => {
    // SAFETY: deliberately malformed plan seeds exercise runtime validation.
    const missingIdPlan = {
      complete: true,
      limitations: [],
      seeds: [
        {
          pathId: "p0",
          args: [1],
          prediction: {
            available: true,
            branches: [],
            feasiblePaths: 1,
            complete: true,
          },
        },
      ],
    } as never;
    const missingId = createFuzzCampaign({ probePlan: missingIdPlan });

    expect(missingId.complete).toBe(false);
    expect(missingId.limitations).toContain("fuzz-plan-malformed");
    expect(missingId.cases).toEqual([]);

    // SAFETY: deliberately non-finite count exercises runtime validation.
    const badCountPlan = {
      complete: true,
      limitations: [],
      seeds: [
        {
          cfgId: 0,
          pathId: "p0",
          args: [1],
          prediction: {
            available: true,
            branches: [],
            feasiblePaths: Number.POSITIVE_INFINITY,
            complete: true,
          },
        },
      ],
    } as never;
    const badCount = createFuzzCampaign({ probePlan: badCountPlan });

    expect(badCount.complete).toBe(false);
    expect(badCount.limitations).toContain("fuzz-plan-malformed");
    expect(
      badCount.cases.every(
        (entry) =>
          Number.isFinite(entry.predictedFeasiblePaths) &&
          entry.predictedFeasiblePaths >= 0
      )
    ).toBe(true);
  });

  it("9. dynamic cross-validation tolerates and flags malformed abstract maps", () => {
    const source = "function f(x) { if (x) { return 1; } return 2; }";
    const fixture = buildFixture(source);
    const cfg = requireValue(findFunction(fixture.functions, "f"), "f");
    const test = requireValue(
      cfg.nodes.find((node) => node.kind === "test"),
      "test node"
    );
    const start = test.node?.loc?.start;
    // SAFETY: deliberately malformed abstract result exercises runtime validation.
    const abstractResults = new Map([
      [cfg.id, { branchFeasibility: {} }],
    ]) as never;
    const report = crossValidateDynamic({
      functions: fixture.functions,
      abstractResults,
      observations: {
        sourceHash: sourceHash(source),
        complete: true,
        branches: [
          { line: start?.line ?? 1, column: start?.column ?? 0, taken: true },
        ],
      },
    });

    expect(report.complete).toBe(false);
    expect(report.limitations).toContain("dynamic-malformed");
  });

  it("10. symbolic object literals define __proto__ as an own data property", () => {
    const computed = evaluateSymbolic(
      parseExpression('({ ["__proto__"]: 1 })'),
      new Map(),
      {}
    );
    const shorthand = evaluateSymbolic(
      parseExpression("({ __proto__ })"),
      new Map(),
      {}
    );

    for (const value of [computed, shorthand]) {
      if (value.kind !== "object" || !value.properties) {
        throw new Error("expected object properties");
      }

      expect(Object.hasOwn(value.properties, "__proto__")).toBe(true);
      expect(Object.getPrototypeOf(value.properties)).toBe(Object.prototype);
    }

    const properties = computed.kind === "object" ? computed.properties : null;

    if (!properties) {
      throw new Error("missing computed properties");
    }

    expect(Reflect.get(properties, "__proto__")).toMatchObject({
      kind: "constant",
      value: 1,
    });
  });

  it("11. CPG verifier rejects exotic instances with no enumerable keys", () => {
    class Exotic {
      hidden = 1;
    }

    const plain = verifyCPG({
      nodes: [{ id: "n0", type: "Binding", meta: { ok: true } }],
      edges: [],
    });

    expect(plain.complete).toBe(true);

    for (const exotic of [
      new Date(),
      /x/u,
      new URL("https://example.test/"),
      new Exotic(),
    ]) {
      // SAFETY: deliberately non-JSON payload exercises verifier rejection.
      const meta = exotic as never;
      const verdict = verifyCPG({
        nodes: [{ id: "n0", type: "Binding", meta }],
        edges: [],
      });

      expect(verdict.complete).toBe(false);
      expect(
        verdict.diagnostics.some((entry) => entry.code === "cpg/serializable")
      ).toBe(true);
    }
  });

  it("12. feasibility returns unknown for malformed or empty constraint sets", () => {
    expect(isFeasible([])).toBe("unknown");
    // SAFETY: deliberately malformed feasibility inputs exercise runtime validation.
    expect(isFeasible(null as never)).toBe("unknown");
    // SAFETY: deliberately malformed feasibility inputs exercise runtime validation.
    expect(isFeasible("bad" as never)).toBe("unknown");
    // SAFETY: deliberately malformed feasibility inputs exercise runtime validation.
    expect(isFeasible([null as never])).toBe("unknown");
    expect(
      isFeasible([
        // SAFETY: deliberately incomplete constraint entry exercises validation.
        { kind: "truthy", left: {} as never },
      ])
    ).toBe("unknown");
    expect(
      isFeasible([{ kind: "truthy", left: { kind: "constant", value: 1 } }])
    ).toBe("sat");
  });

  it("13. slices distinguish malformed start types from unknown start ids", () => {
    const graph = {
      nodes: [{ id: "n0", type: "CfgNode" }],
      edges: [],
      complete: true,
      limitations: [],
    };
    const valid = cpgBackwardSlice(graph, "n0");

    expect(valid.complete).toBe(true);

    const unknown = cpgBackwardSlice(graph, "missing");

    expect(unknown.complete).toBe(false);
    expect(unknown.limitations).toContain("cpg-slice-start-unknown");
    expect(unknown.limitations).not.toContain("cpg-slice-malformed");

    // SAFETY: deliberately malformed start type exercises runtime validation.
    const malformedStarts = 42 as never;
    const malformed = cpgBackwardSlice(graph, malformedStarts);

    expect(malformed.complete).toBe(false);
    expect(malformed.limitations).toContain("cpg-slice-malformed");
    expect(malformed.limitations).not.toContain("cpg-slice-start-unknown");
  });

  it("14. degraded and contradictory judgements never report low risk", () => {
    const sound = judgeInsights([], judgementContext(true));

    expect(sound.assessment).toBe("sound-within-bounds");
    expect(sound.risk).toBe("low");

    const degraded = judgeInsights([], judgementContext(false));

    expect(degraded.assessment).toBe("degraded");
    expect(degraded.risk).toBe("medium");

    const contradictory = judgeInsights(
      [contradictoryInsight()],
      judgementContext(true)
    );

    expect(contradictory.assessment).toBe("contradictory");
    expect(contradictory.risk).toBe("medium");

    const evidence = createRestoreEvidence("function f(){ return flag; }", {
      cpg: false,
    });

    if (evidence.assessment !== "sound-within-bounds") {
      expect(evidence.risk).not.toBe("low");
      expect(evidence.judgement.risk).toBe(evidence.risk);
    }
  });
});
