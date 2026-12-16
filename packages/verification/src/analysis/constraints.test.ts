import { runAbstractInterpretation } from "@cj/analysis/abstract-interpretation.js";
import type { AbstractInterpretationResult } from "@cj/analysis/abstract-interpretation.js";
import type { AbstractState } from "@cj/analysis/abstract-state.js";
import {
  collectConstraints,
  solveConstraints,
} from "@cj/analysis/constraints.js";
import type { CollectedConstraint } from "@cj/analysis/constraints.js";
import { constantValue } from "@cj/analysis/lattice.js";
import type { AbstractValue } from "@cj/analysis/lattice.js";
import type {
  SymbolicConstant,
  SymbolicSymbol,
} from "@cj/analysis/symbolic-shared.js";
import { executeSymbolically } from "@cj/analysis/symbolic.js";
import { describe, expect, it } from "vitest";

import { buildFixture } from "./helpers.js";

const defined = <T>(value: T | null | undefined) => {
  if (value == null) {
    throw new Error("expected a defined value");
  }

  return value;
};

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

describe(collectConstraints, () => {
  it("collects symbolic and abstract constraints from real analyses", () => {
    const { fixture, abstractResults, symbolicResults } = analyze(`
      function f(a) {
        const b = 1;
        if (a) { return b; }
        return b + 1;
      }
    `);
    const collected = collectConstraints({
      programCFG: fixture,
      abstractResults,
      symbolicResults,
    });

    expect(collected.constraints.length).toBeGreaterThan(0);
    expect(collected.stats.symbolic).toBeGreaterThan(0);
    expect(collected.stats.abstract).toBeGreaterThan(0);
    expect(collected.truncated).toBe(false);
  });

  it("stops at the constraint budget", () => {
    const { fixture, abstractResults, symbolicResults } = analyze(`
      function f(a) { if (a) { return 1; } return 2; }
    `);
    const collected = collectConstraints({
      programCFG: fixture,
      abstractResults,
      symbolicResults,
      maxConstraints: 1,
    });

    expect(collected.constraints).toHaveLength(1);
    expect(collected.truncated).toBe(true);
    expect(collected.complete).toBe(false);
    expect(collected.limitations).toContain("constraints-budget");
  });

  it("treats an exactly-at-budget collection as complete", () => {
    const { fixture, abstractResults, symbolicResults } = analyze(`
      function f(a) { if (a) { return 1; } return 2; }
    `);
    const unbounded = collectConstraints({
      programCFG: fixture,
      abstractResults,
      symbolicResults,
    });
    const bounded = collectConstraints({
      programCFG: fixture,
      abstractResults,
      symbolicResults,
      maxConstraints: unbounded.constraints.length,
    });

    expect(bounded.constraints).toHaveLength(unbounded.constraints.length);
    expect(bounded.truncated).toBe(false);
    expect(bounded.complete).toBe(true);
  });
});

describe(solveConstraints, () => {
  it("detects contradictory constants within one path", () => {
    const solved = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "eq",
        left: symbol("x"),
        right: constant(1),
      }),
      symbolicConstraint({
        id: "c1",
        kind: "eq",
        left: symbol("x"),
        right: constant(2),
      }),
    ]);

    expect(solved.contradictions).toHaveLength(1);
    expect(defined(solved.contradictions[0]).code).toBe(
      "constraint-value-conflict"
    );
    expect(solved.complete).toBe(false);
  });

  it("does not merge facts across different symbolic paths", () => {
    const solved = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "eq",
        left: symbol("x"),
        right: constant(1),
      }),
      symbolicConstraint({
        id: "c1",
        pathId: "p1",
        kind: "eq",
        left: symbol("x"),
        right: constant(2),
      }),
    ]);

    expect(solved.contradictions).toEqual([]);
    expect(solved.deductions).toEqual([]);
  });

  it("detects truthiness and typeof conflicts", () => {
    const truthiness = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "truthy",
        left: symbol("x"),
      }),
      symbolicConstraint({
        id: "c1",
        kind: "falsy",
        left: symbol("x"),
      }),
    ]);
    const types = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "typeof",
        left: symbol("y"),
        right: constant("number"),
      }),
      symbolicConstraint({
        id: "c1",
        kind: "typeof",
        left: symbol("y"),
        right: constant("string"),
      }),
    ]);

    expect(defined(truthiness.contradictions[0]).code).toBe(
      "constraint-truthiness-conflict"
    );
    expect(defined(types.contradictions[0]).code).toBe(
      "constraint-type-conflict"
    );
  });

  it("detects incompatible relational bounds", () => {
    const solved = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "lt",
        left: symbol("n"),
        right: constant(1),
      }),
      symbolicConstraint({
        id: "c1",
        kind: "gt",
        left: symbol("n"),
        right: constant(5),
      }),
    ]);

    expect(defined(solved.contradictions[0]).code).toBe(
      "constraint-range-conflict"
    );
    expect(defined(solved.contradictions[0]).values).toEqual([5, 1]);
  });

  it("derives may deductions from abstract facts", () => {
    const { fixture, abstractResults } = analyze(`
      function f() {
        const answer = 42;
        return answer;
      }
    `);
    const collected = collectConstraints({
      programCFG: fixture,
      abstractResults,
    });
    const solved = solveConstraints(collected.constraints);

    expect(
      solved.deductions.some(
        (entry) => entry.kind === "value" && entry.value === 42
      )
    ).toBe(true);
    expect(
      solved.deductions.some(
        (entry) => entry.kind === "type" && entry.value === "number"
      )
    ).toBe(true);
  });

  it("does not derive a value when another program point is unknown", () => {
    const { fixture, abstractResults } = analyze(`
      function f(c) {
        let x;
        if (c) { x = 1; }
        return x;
      }
    `);
    const solved = solveConstraints(
      collectConstraints({ programCFG: fixture, abstractResults }).constraints
    );

    expect(
      solved.deductions.some(
        (entry) => entry.kind === "value" && entry.value === 1
      )
    ).toBe(false);
  });

  it("prefers the range over an earlier stale constant", () => {
    const { fixture, abstractResults } = analyze(`
      function f() {
        let x = 0;
        x++;
        return x;
      }
    `);
    const solved = solveConstraints(
      collectConstraints({ programCFG: fixture, abstractResults }).constraints
    );

    expect(
      solved.deductions.some(
        (entry) => entry.kind === "value" && entry.value === 0
      )
    ).toBe(false);
  });

  it("rejects contradictory cross-category deductions against strict bounds", () => {
    const valueVsBound = solveConstraints([
      symbolicConstraint({
        id: "c0",
        source: "type",
        definite: false,
        kind: "eq",
        left: symbol("n"),
        right: constant("text"),
      }),
      symbolicConstraint({
        id: "c1",
        source: "type",
        kind: "gt",
        left: symbol("n"),
        right: constant(5),
      }),
    ]);

    expect(
      valueVsBound.deductions.some((entry) => entry.kind === "value")
    ).toBe(false);

    const typeVsBound = solveConstraints([
      symbolicConstraint({
        id: "c0",
        source: "type",
        definite: false,
        kind: "type",
        left: symbol("n"),
        right: constant("string"),
      }),
      symbolicConstraint({
        id: "c1",
        source: "type",
        kind: "gt",
        left: symbol("n"),
        right: constant(5),
      }),
    ]);

    expect(
      typeVsBound.deductions.some(
        (entry) => entry.kind === "type" && entry.value === "string"
      )
    ).toBe(false);

    const truthinessVsBound = solveConstraints([
      symbolicConstraint({
        id: "c0",
        source: "type",
        definite: false,
        kind: "falsy",
        left: symbol("n"),
      }),
      symbolicConstraint({
        id: "c1",
        source: "type",
        kind: "lt",
        left: symbol("n"),
        right: constant(0),
      }),
    ]);

    expect(
      truthinessVsBound.deductions.some((entry) => entry.kind === "truthiness")
    ).toBe(false);

    const agreeingTruthy = solveConstraints([
      symbolicConstraint({
        id: "c0",
        source: "type",
        definite: false,
        kind: "truthy",
        left: symbol("n"),
      }),
      symbolicConstraint({
        id: "c1",
        source: "type",
        kind: "gt",
        left: symbol("n"),
        right: constant(0),
      }),
    ]);

    expect(
      agreeingTruthy.deductions.some(
        (entry) => entry.kind === "truthiness" && entry.value === "truthy"
      )
    ).toBe(true);
  });

  it("treats NaN relational bounds and inverted ranges as opaque", () => {
    const nanBound = solveConstraints([
      symbolicConstraint({
        id: "c0",
        source: "type",
        kind: "lt",
        left: symbol("n"),
        right: constant(Number.NaN),
      }),
    ]);

    expect(nanBound.stats.opaque).toBe(1);
    expect(nanBound.complete).toBe(false);

    const invertedRange = solveConstraints([
      symbolicConstraint({
        id: "c0",
        source: "abstract",
        definite: false,
        kind: "range",
        left: symbol("r"),
        min: 5,
        max: 1,
      }),
    ]);

    expect(invertedRange.stats.opaque).toBe(1);
    expect(invertedRange.complete).toBe(false);
    expect(
      invertedRange.deductions.some((entry) => entry.kind === "range")
    ).toBe(false);
  });

  it("marks unsupported constraints opaque instead of dropping them", () => {
    const solved = solveConstraints([
      {
        id: "c0",
        source: "symbolic",
        definite: true,
        cfgId: 0,
        pathId: "p0",
        nodeId: null,
        kind: "truthy",
        left: { kind: "operator", operator: "call", args: [] },
        text: "",
      },
    ]);

    expect(solved.complete).toBe(false);
    expect(solved.stats.opaque).toBe(1);
    expect(solved.limitations).toContain("constraints-opaque");
  });

  it("fails closed when collection was truncated", () => {
    const solved = solveConstraints(
      [
        symbolicConstraint({
          id: "c0",
          kind: "eq",
          left: symbol("x"),
          right: constant(1),
        }),
      ],
      { collectionTruncated: true }
    );

    expect(solved.complete).toBe(false);
    expect(solved.collectionTruncated).toBe(true);
    expect(solved.truncated).toBe(true);
    expect(solved.stats.collectionComplete).toBe(false);
    expect(solved.limitations).toContain("constraints-collection-incomplete");
  });

  it("stays complete when collection was complete", () => {
    const solved = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "eq",
        left: symbol("x"),
        right: constant(1),
      }),
    ]);

    expect(solved.complete).toBe(true);
    expect(solved.collectionTruncated).toBe(false);
    expect(solved.stats.collectionComplete).toBe(true);
  });

  it("is deterministic", () => {
    const { fixture, abstractResults, symbolicResults } = analyze(`
      function f(a) { if (a) { return 1; } return 2; }
    `);
    const collected = collectConstraints({
      programCFG: fixture,
      abstractResults,
      symbolicResults,
    });

    expect(JSON.stringify(solveConstraints(collected.constraints))).toBe(
      JSON.stringify(solveConstraints(collected.constraints))
    );
  });

  it("records unsupported symbolic constraints as opaque instead of dropping them", () => {
    const { fixture, symbolicResults } = analyze(`
      function f(a) { if (a.x) { return 1; } return 2; }
    `);
    const collected = collectConstraints({
      programCFG: fixture,
      symbolicResults,
    });
    const solved = solveConstraints(collected.constraints);

    expect(collected.constraints.some((entry) => entry.kind === "truthy")).toBe(
      true
    );
    expect(solved.stats.opaque).toBeGreaterThan(0);
    expect(solved.complete).toBe(false);
    expect(solved.limitations).toContain("constraints-opaque");
  });

  it("fails closed when the symbolic result is incomplete or truncated", () => {
    const fixture = buildFixture(`
      function f(a) { if (a) { return 1; } return 2; }
    `);
    const cfg = defined(fixture.functions.find((entry) => entry.name === "f"));
    const partial = {
      ...executeSymbolically(cfg),
      complete: false,
      truncated: true,
    };
    const collected = collectConstraints({
      programCFG: fixture,
      symbolicResults: new Map([[cfg.id, partial]]),
    });

    expect(collected.truncated).toBe(false);
    expect(collected.complete).toBe(false);
    expect(collected.limitations).toContain("constraints-input-incomplete");

    const solved = solveConstraints(collected.constraints, {
      collectionTruncated: !collected.complete,
    });

    expect(solved.complete).toBe(false);
    expect(solved.stats.collectionComplete).toBe(false);
  });

  it("does not derive deductions from incomplete or unconverged abstract results", () => {
    const fixture = buildFixture(`
      function f() { const answer = 42; return answer; }
    `);
    const cfg = fixture.program;
    const state: AbstractState = new Map<string | symbol, AbstractValue>();
    state.set("answer", constantValue(42));
    const states = new Map([
      [
        cfg.entry,
        {
          before: new Map<string | symbol, AbstractValue>(),
          after: state,
        },
      ],
    ]);
    const base = {
      cfg,
      states,
      branchFeasibility: new Map(),
      findings: [],
      limitations: [],
      iterations: 1,
    };
    const complete = {
      ...base,
      complete: true,
      converged: true,
    } satisfies AbstractInterpretationResult;

    const completeCollected = collectConstraints({
      programCFG: fixture,
      abstractResults: new Map([[cfg.id, complete]]),
    });
    const completeSolved = solveConstraints(completeCollected.constraints);

    expect(completeCollected.complete).toBe(true);
    expect(
      completeSolved.deductions.some(
        (entry) => entry.kind === "value" && entry.value === 42
      )
    ).toBe(true);

    const partialResults = [
      { ...base, complete: false, converged: true },
      { ...base, complete: true, converged: false },
    ] satisfies AbstractInterpretationResult[];

    for (const result of partialResults) {
      const collected = collectConstraints({
        programCFG: fixture,
        abstractResults: new Map([[cfg.id, result]]),
      });
      const solved = solveConstraints(collected.constraints);

      expect(collected.complete).toBe(false);
      expect(collected.limitations).toContain("constraints-input-incomplete");
      expect(
        collected.constraints.some((entry) => entry.kind === "unknown")
      ).toBe(true);
      expect(
        solved.deductions.some(
          (entry) => entry.kind === "value" && entry.value === 42
        )
      ).toBe(false);
    }
  });

  it("only derives deductions when all cross-category observations agree", () => {
    const { fixture, abstractResults, symbolicResults } = analyze(`
      function f(y) {
        let x = 1;
        x = "pre" + y;
        return x;
      }
    `);
    const solved = solveConstraints(
      collectConstraints({
        programCFG: fixture,
        abstractResults,
        symbolicResults,
      }).constraints
    );

    expect(
      solved.deductions.some(
        (entry) => entry.kind === "value" && entry.value === 1
      )
    ).toBe(false);
    expect(
      solved.deductions.some(
        (entry) => entry.kind === "type" && entry.value === "string"
      )
    ).toBe(false);

    const ranged = analyze(`
      function f() {
        let x = 0;
        x++;
        return x;
      }
    `);
    const rangedSolved = solveConstraints(
      collectConstraints({
        programCFG: ranged.fixture,
        abstractResults: ranged.abstractResults,
      }).constraints
    );

    expect(
      rangedSolved.deductions.some(
        (entry) => entry.kind === "value" && entry.value === 0
      )
    ).toBe(false);
    expect(
      rangedSolved.deductions.some((entry) => entry.kind === "range")
    ).toBe(false);
  });

  it("tracks strict relational bounds and checks equalities against them", () => {
    const strictConflict = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "lt",
        left: symbol("n"),
        right: constant(5),
      }),
      symbolicConstraint({
        id: "c1",
        kind: "gt",
        left: symbol("n"),
        right: constant(5),
      }),
    ]);

    expect(defined(strictConflict.contradictions[0]).code).toBe(
      "constraint-range-conflict"
    );

    const inclusive = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "lte",
        left: symbol("n"),
        right: constant(5),
      }),
      symbolicConstraint({
        id: "c1",
        kind: "gte",
        left: symbol("n"),
        right: constant(5),
      }),
    ]);

    expect(inclusive.contradictions).toEqual([]);

    const boundThenValue = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "gt",
        left: symbol("n"),
        right: constant(5),
      }),
      symbolicConstraint({
        id: "c1",
        kind: "eq",
        left: symbol("n"),
        right: constant(5),
      }),
    ]);

    expect(defined(boundThenValue.contradictions[0]).code).toBe(
      "constraint-range-value-conflict"
    );

    const valueThenBound = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "eq",
        left: symbol("n"),
        right: constant(5),
      }),
      symbolicConstraint({
        id: "c1",
        kind: "lt",
        left: symbol("n"),
        right: constant(5),
      }),
    ]);

    expect(defined(valueThenBound.contradictions[0]).code).toBe(
      "constraint-range-value-conflict"
    );

    const negativeZero = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "eq",
        left: symbol("n"),
        right: constant(0),
      }),
      symbolicConstraint({
        id: "c1",
        kind: "eq",
        left: symbol("n"),
        right: constant(-0),
      }),
    ]);

    expect(negativeZero.contradictions).toEqual([]);

    const signedConflict = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "eq",
        left: symbol("n"),
        right: constant(0),
      }),
      symbolicConstraint({
        id: "c1",
        kind: "neq",
        left: symbol("n"),
        right: constant(-0),
      }),
    ]);

    expect(defined(signedConflict.contradictions[0]).code).toBe(
      "constraint-equality-conflict"
    );

    const truthinessValue = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "truthy",
        left: symbol("n"),
      }),
      symbolicConstraint({
        id: "c1",
        kind: "eq",
        left: symbol("n"),
        right: constant(0),
      }),
    ]);

    expect(truthinessValue.contradictions).toHaveLength(1);
  });
});
