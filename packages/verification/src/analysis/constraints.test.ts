import { runAbstractInterpretation } from "@cj/analysis/abstract-interpretation.js";
import {
  collectConstraints,
  solveConstraints,
} from "@cj/analysis/constraints.js";
import type { CollectedConstraint } from "@cj/analysis/constraints.js";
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

/**
 * @param {string} code
 */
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

/**
 * @param {number} value
 */
function constant(value: SymbolicConstant["value"]) {
  return { kind: "constant", value } satisfies SymbolicConstant;
}

/**
 * @param {string} name
 */
function symbol(name: string) {
  return {
    kind: "symbol",
    id: `s:${name}`,
    name,
    bindingKey: name,
  } satisfies SymbolicSymbol;
}

/**
 * @param {object} overrides
 */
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
});
