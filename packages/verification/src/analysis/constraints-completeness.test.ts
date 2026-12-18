import { runAbstractInterpretation } from "@cj/analysis/abstract-interpretation.js";
import type { AbstractInterpretationResult } from "@cj/analysis/abstract-interpretation.js";
import type { AbstractState } from "@cj/analysis/abstract-state.js";
import {
  collectConstraints,
  solveConstraints,
} from "@cj/analysis/constraints.js";
import type { CollectedConstraint } from "@cj/analysis/constraints.js";
import { INSIGHT_SCHEMA_VERSION, investigate } from "@cj/analysis/insight.js";
import { UNKNOWN, constantValue } from "@cj/analysis/lattice.js";
import type { AbstractValue } from "@cj/analysis/lattice.js";
import type {
  SymbolicConstant,
  SymbolicSymbol,
} from "@cj/analysis/symbolic-shared.js";
import { executeSymbolically } from "@cj/analysis/symbolic.js";
import { describe, expect, it } from "vitest";

import { buildFixture } from "./helpers.js";

function analyze(code: string) {
  const fixture = buildFixture(code);
  const abstractResults = new Map<
    number,
    ReturnType<typeof runAbstractInterpretation>
  >();
  const symbolicResults = new Map<
    number,
    ReturnType<typeof executeSymbolically>
  >();

  for (const cfg of fixture.functions) {
    const references = fixture.referencesFor(cfg);

    abstractResults.set(
      cfg.id,
      runAbstractInterpretation(cfg, {
        references,
        table: references.table,
      })
    );
    symbolicResults.set(cfg.id, executeSymbolically(cfg));
  }

  return { fixture, abstractResults, symbolicResults };
}

function constant(value: SymbolicConstant["value"]) {
  return { kind: "constant", value } satisfies SymbolicConstant;
}

function symbol(name: string) {
  return {
    kind: "symbol",
    id: `s:${name}`,
    name,
    bindingKey: name,
  } satisfies SymbolicSymbol;
}

function globalConstraint(
  overrides: Pick<CollectedConstraint, "id" | "kind" | "left"> &
    Partial<CollectedConstraint>
) {
  const constraint: CollectedConstraint = {
    source: "abstract",
    definite: false,
    cfgId: 0,
    pathId: null,
    nodeId: null,
    text: "",
    ...overrides,
  };

  return constraint;
}

function symbolicConstraint(
  overrides: Pick<CollectedConstraint, "id" | "kind" | "left"> &
    Partial<CollectedConstraint>
) {
  const constraint: CollectedConstraint = {
    source: "symbolic",
    definite: true,
    cfgId: 0,
    pathId: "p0",
    nodeId: 1,
    text: "",
    ...overrides,
  };

  return constraint;
}

describe("constraint collection completeness (WP05)", () => {
  it("accepts reliable value, type and range deductions with complete collection", () => {
    const solved = solveConstraints([
      globalConstraint({
        id: "c0",
        kind: "eq",
        left: symbol("x"),
        right: constant(7),
      }),
      globalConstraint({
        id: "c1",
        kind: "type",
        left: symbol("y"),
        right: constant("string"),
      }),
      globalConstraint({
        id: "c2",
        kind: "range",
        left: symbol("z"),
        min: 0,
        max: 10,
      }),
    ]);

    expect(solved.complete).toBe(true);
    expect(solved.truncated).toBe(false);
    expect(solved.collectionTruncated).toBe(false);
    expect(solved.deductions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "value", value: 7 }),
        expect.objectContaining({ kind: "type", value: "number" }),
        expect.objectContaining({ kind: "type", value: "string" }),
        expect.objectContaining({
          kind: "range",
          value: { min: 0, max: 10 },
        }),
      ])
    );

    const report = investigate("const x=1");

    expect(report.schemaVersion).toBe(INSIGHT_SCHEMA_VERSION);
    expect(report.deductions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "value", value: 1 }),
        expect.objectContaining({ kind: "type", value: "number" }),
      ])
    );
    expect(report.insights.some((entry) => entry.code === "proven-value")).toBe(
      true
    );
    expect(report.insights.some((entry) => entry.code === "proven-type")).toBe(
      true
    );
  });

  it("refuses every global deduction when collection is truncated while retaining evidence", () => {
    const constraints = [
      symbolicConstraint({
        id: "c0",
        kind: "eq",
        left: symbol("pathX"),
        right: constant(1),
      }),
      symbolicConstraint({
        id: "c1",
        kind: "eq",
        left: symbol("pathX"),
        right: constant(2),
      }),
      globalConstraint({
        id: "c2",
        kind: "eq",
        left: symbol("y"),
        right: constant(42),
      }),
    ];
    const solved = solveConstraints(constraints, {
      collectionTruncated: true,
    });

    expect(solved.schemaVersion).toBe(1);
    expect(solved.engine).toBe("cj-constraints");
    expect(solved.deductions).toEqual([]);
    expect(solved.stats.deductions).toBe(0);
    expect(solved.stats.constraints).toBe(3);
    expect(solved.stats.globalTerms).toBe(1);
    expect(solved.stats.pathScopes).toBe(1);
    expect(solved.contradictions).toHaveLength(1);
    expect(solved.contradictions[0]?.code).toBe("constraint-value-conflict");
    expect(solved.collectionTruncated).toBe(true);
    expect(solved.truncated).toBe(true);
    expect(solved.complete).toBe(false);
    expect(solved.limitations).toContain("constraints-collection-incomplete");
    expect(solved.limitations).not.toContain("constraints-deduction-budget");
  });

  it("refuses global deductions when truncation drops later unknown observations", () => {
    const fixture = buildFixture("function f() { let x = 1; return x; }");
    const cfg = fixture.program;
    const before: AbstractState = new Map<string | symbol, AbstractValue>();
    const constantState: AbstractState = new Map<
      string | symbol,
      AbstractValue
    >([["x", constantValue(1)]]);
    const unknownState: AbstractState = new Map<string | symbol, AbstractValue>(
      [["x", UNKNOWN]]
    );
    const states = new Map([
      [
        cfg.entry,
        {
          before,
          after: constantState,
        },
      ],
      [
        cfg.entry + 1,
        {
          before: constantState,
          after: unknownState,
        },
      ],
    ]);
    const abstractResult = {
      cfg,
      states,
      branchFeasibility: new Map(),
      findings: [],
      limitations: [],
      iterations: 1,
      complete: true,
      converged: true,
    } satisfies AbstractInterpretationResult;
    const abstractResults = new Map([[cfg.id, abstractResult]]);

    const full = collectConstraints({
      programCFG: fixture,
      abstractResults,
    });

    expect(full.complete).toBe(true);
    expect(full.truncated).toBe(false);
    expect(full.constraints.some((entry) => entry.kind === "unknown")).toBe(
      true
    );

    const fullSolved = solveConstraints(full.constraints, {
      collectionTruncated: !full.complete,
    });

    expect(fullSolved.deductions).toEqual([]);

    const truncated = collectConstraints({
      programCFG: fixture,
      abstractResults,
      maxConstraints: 1,
    });

    expect(truncated.truncated).toBe(true);
    expect(truncated.complete).toBe(false);
    expect(truncated.constraints).toHaveLength(1);
    expect(truncated.constraints[0]?.kind).toBe("eq");
    expect(truncated.limitations).toContain("constraints-budget");

    const truncatedSolved = solveConstraints(truncated.constraints, {
      collectionTruncated: !truncated.complete,
    });

    expect(truncatedSolved.deductions).toEqual([]);
    expect(truncatedSolved.stats.deductions).toBe(0);
    expect(truncatedSolved.collectionTruncated).toBe(true);
    expect(truncatedSolved.complete).toBe(false);
    expect(truncatedSolved.limitations).toContain(
      "constraints-collection-incomplete"
    );
  });

  it("keeps a reliable deduction subset and discloses output-cap-only truncation", () => {
    const constraints = [
      globalConstraint({
        id: "c0",
        kind: "eq",
        left: symbol("x"),
        right: constant(1),
      }),
      globalConstraint({
        id: "c1",
        kind: "eq",
        left: symbol("y"),
        right: constant(2),
      }),
    ];
    const capped = solveConstraints(constraints, { maxDeductions: 2 });

    expect(capped.deductions).toHaveLength(2);
    expect(capped.deductions.every((entry) => entry.bindingKey === "x")).toBe(
      true
    );
    expect(capped.stats.deductions).toBe(2);
    expect(capped.stats.collectionComplete).toBe(true);
    expect(capped.collectionTruncated).toBe(false);
    expect(capped.truncated).toBe(true);
    expect(capped.complete).toBe(false);
    expect(capped.limitations).toContain("constraints-deduction-budget");
    expect(capped.limitations).not.toContain(
      "constraints-collection-incomplete"
    );

    const exact = solveConstraints(constraints, { maxDeductions: 4 });

    expect(exact.deductions).toHaveLength(4);
    expect(exact.truncated).toBe(false);
    expect(exact.complete).toBe(true);

    const report = investigate("const x=1", {
      insight: { maxDeductions: 1 },
    });

    expect(report.schemaVersion).toBe(INSIGHT_SCHEMA_VERSION);
    expect(report.model.constraints.collectionComplete).toBe(true);
    expect(report.model.constraints.deductions).toBe(1);
    expect(report.deductions).toHaveLength(1);
    expect(report.deductions[0]).toMatchObject({
      kind: "value",
      value: 1,
    });
    expect(report.limitations).toContain("constraints-deduction-budget");
    expect(report.limitations).not.toContain(
      "constraints-collection-incomplete"
    );
    expect(report.complete).toBe(false);
    expect(report.judgement.complete).toBe(false);
    expect(report.judgement.assessment).toBe("degraded");
    expect(
      report.insights.some(
        (entry) => entry.code === "proven-value" && entry.verdict === "probable"
      )
    ).toBe(true);
  });

  it("refuses the let x=1;x=2 value=2 deduction at maxConstraints: 1 in solver and report", () => {
    const { fixture, abstractResults, symbolicResults } =
      analyze("let x=1;x=2");
    const collected = collectConstraints({
      programCFG: fixture,
      abstractResults,
      symbolicResults,
      maxConstraints: 1,
    });

    expect(collected.truncated).toBe(true);
    expect(collected.complete).toBe(false);
    expect(collected.limitations).toContain("constraints-budget");

    const solved = solveConstraints(collected.constraints, {
      collectionTruncated: !collected.complete,
    });

    expect(solved.schemaVersion).toBe(1);
    expect(solved.deductions).toEqual([]);
    expect(solved.stats.deductions).toBe(0);
    expect(solved.stats.collectionComplete).toBe(false);
    expect(solved.collectionTruncated).toBe(true);
    expect(solved.complete).toBe(false);
    expect(solved.limitations).toContain("constraints-collection-incomplete");

    const fullCollected = collectConstraints({
      programCFG: fixture,
      abstractResults,
      symbolicResults,
    });
    const fullSolved = solveConstraints(fullCollected.constraints, {
      collectionTruncated: !fullCollected.complete,
    });

    expect(fullCollected.complete).toBe(true);
    expect(fullSolved.deductions.some((entry) => entry.kind === "value")).toBe(
      false
    );
    expect(
      fullSolved.deductions.some(
        (entry) => entry.kind === "value" && entry.value === 2
      )
    ).toBe(false);

    const fullReport = investigate("let x=1;x=2");

    expect(fullReport.deductions.some((entry) => entry.kind === "value")).toBe(
      false
    );
    expect(
      fullReport.deductions.some(
        (entry) => entry.kind === "type" && entry.value === "number"
      )
    ).toBe(true);

    const report = investigate("let x=1;x=2", {
      insight: { maxConstraints: 1 },
    });

    expect(report.schemaVersion).toBe(INSIGHT_SCHEMA_VERSION);
    expect(report.engine).toBe("cj-insight");
    expect(report.deductions).toEqual([]);
    expect(report.model.constraints.deductions).toBe(0);
    expect(report.model.constraints.collectionComplete).toBe(false);
    expect(
      report.insights.filter((entry) => entry.code.startsWith("proven-"))
    ).toEqual([]);
    expect(
      report.insights.some((entry) => entry.code === "constraint-budget")
    ).toBe(true);
    expect(report.limitations).toContain("constraints-budget");
    expect(report.limitations).toContain("constraints-collection-incomplete");
    expect(report.complete).toBe(false);
    expect(report.judgement.reasons).toContain("constraint-solving-incomplete");
  });

  it("refuses global deductions when upstream inputs are incomplete", () => {
    const result = investigate("function f() { const a = 1; return a; }", {
      dynamic: {
        sourceHash: "0000000000000000",
        complete: true,
        inputs: { globals: { flag: true } },
      },
    });

    expect(result.schemaVersion).toBe(INSIGHT_SCHEMA_VERSION);
    expect(result.deductions).toEqual([]);
    expect(result.model.constraints.deductions).toBe(0);
    expect(result.model.constraints.collectionComplete).toBe(false);
    expect(result.limitations).toContain("constraints-input-incomplete");
    expect(result.limitations).toContain("constraints-collection-incomplete");
    expect(
      result.insights.some((entry) => entry.code.startsWith("proven-"))
    ).toBe(false);
  });
});
