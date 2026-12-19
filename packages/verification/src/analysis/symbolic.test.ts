import type {
  SymbolicConstant,
  SymbolicContext,
  SymbolicSymbol,
  SymbolicValue,
} from "@cj/analysis/symbolic-shared.js";
import {
  evaluateSymbolic,
  executeSymbolically,
  isFeasible,
} from "@cj/analysis/symbolic.js";
import type { SymbolicResult } from "@cj/analysis/symbolic.js";
import { describe, expect, it } from "vitest";

import { buildFixture, findFunction, firstNodeOfKind } from "./helpers.js";

const defined = <T>(value: T | null | undefined) => {
  if (value == null) {
    throw new Error("expected a defined value");
  }

  return value;
};

function symbol(id = "s0", name = "x") {
  return {
    kind: "symbol",
    id,
    name,
    bindingKey: `${name}#b0`,
  } satisfies SymbolicSymbol;
}

function constant(value: SymbolicConstant["value"]) {
  return { kind: "constant", value } satisfies SymbolicConstant;
}

function snapshot(result: SymbolicResult) {
  return {
    paths: result.paths,
    prunedBranches: result.prunedBranches,
    infeasiblePaths: result.infeasiblePaths,
    truncated: result.truncated,
    explorations: result.explorations,
    limitations: result.limitations,
    complete: result.complete,
  };
}

describe(isFeasible, () => {
  it("returns unknown for empty conjunctions and sat for consistent constraints", () => {
    expect(isFeasible([])).toBe("unknown");
    expect(
      isFeasible([{ kind: "eq", left: symbol(), right: constant(1) }])
    ).toBe("sat");
    expect(
      isFeasible([{ kind: "gt", left: symbol(), right: constant(5) }])
    ).toBe("sat");
  });

  it("proves eq/neq and eq/eq contradictions on the same term", () => {
    expect(
      isFeasible([
        { kind: "eq", left: symbol(), right: constant(1) },
        { kind: "eq", left: symbol(), right: constant(2) },
      ])
    ).toBe("unsat");
    expect(
      isFeasible([
        { kind: "eq", left: symbol(), right: constant(1) },
        { kind: "neq", left: symbol(), right: constant(1) },
      ])
    ).toBe("unsat");
    expect(
      isFeasible([
        { kind: "eq", left: symbol(), right: constant(1) },
        { kind: "neq", left: symbol(), right: constant(2) },
      ])
    ).toBe("sat");
  });

  it("proves contradictory intervals, truthiness and typeof constraints", () => {
    expect(
      isFeasible([
        { kind: "gt", left: symbol(), right: constant(5) },
        { kind: "lt", left: symbol(), right: constant(3) },
      ])
    ).toBe("unsat");
    expect(
      isFeasible([{ kind: "lt", left: symbol(), right: constant("5") }])
    ).toBe("unknown");
    expect(
      isFeasible([
        { kind: "truthy", left: symbol() },
        { kind: "falsy", left: symbol() },
      ])
    ).toBe("unsat");
    expect(
      isFeasible([
        { kind: "typeof", left: symbol(), right: constant("string") },
        { kind: "typeof", left: symbol(), right: constant("number") },
      ])
    ).toBe("unsat");
    expect(
      isFeasible([
        { kind: "typeof", left: symbol(), right: constant("number") },
        { kind: "eq", left: symbol(), right: constant("text") },
      ])
    ).toBe("unsat");
    expect(
      isFeasible([
        { kind: "eq", left: symbol(), right: constant(0) },
        { kind: "truthy", left: symbol() },
      ])
    ).toBe("unsat");
  });

  it("stays unknown for opaque calls and operators", () => {
    expect(
      isFeasible([
        { kind: "truthy", left: { kind: "unknown", reason: "call" } },
      ])
    ).toBe("unknown");
    expect(
      isFeasible([
        {
          kind: "eq",
          left: { kind: "unknown", reason: "call" },
          right: constant(1),
        },
      ])
    ).toBe("unknown");
    expect(
      isFeasible([
        {
          kind: "eq",
          left: { kind: "operator", operator: "f", args: [symbol()] },
          right: constant(1),
        },
      ])
    ).toBe("unknown");
  });

  it("never equates distinct opaque subexpressions and respects NaN semantics", () => {
    const opaque = { kind: "unknown", reason: "call" } satisfies SymbolicValue;

    const left = {
      kind: "operator",
      operator: "+",
      args: [opaque, constant(1)],
    } satisfies SymbolicValue;

    const right = {
      kind: "operator",
      operator: "+",
      args: [opaque, constant(1)],
    } satisfies SymbolicValue;

    expect(isFeasible([{ kind: "neq", left, right }])).toBe("unknown");
    expect(isFeasible([{ kind: "neq", left: symbol(), right: symbol() }])).toBe(
      "unknown"
    );
    expect(isFeasible([{ kind: "lt", left: symbol(), right: symbol() }])).toBe(
      "unknown"
    );
    expect(
      isFeasible([
        { kind: "eq", left: constant(Number.NaN), right: constant(Number.NaN) },
      ])
    ).toBe("unsat");
    expect(
      isFeasible([{ kind: "eq", left: constant(-0), right: constant(0) }])
    ).toBe("sat");
  });

  it("does not resolve loose equality into strict facts", () => {
    expect(
      isFeasible([{ kind: "looseEq", left: constant(1), right: constant("1") }])
    ).toBe("sat");
    expect(
      isFeasible([
        { kind: "looseEq", left: symbol(), right: constant(1) },
        { kind: "looseEq", left: symbol(), right: constant("1") },
      ])
    ).toBe("unknown");
  });

  it("respects NaN and -0 equality / relational semantics", () => {
    expect(
      isFeasible([{ kind: "eq", left: symbol(), right: constant(Number.NaN) }])
    ).toBe("unsat");
    expect(
      isFeasible([{ kind: "neq", left: symbol(), right: constant(Number.NaN) }])
    ).toBe("sat");
    expect(
      isFeasible([{ kind: "lt", left: symbol(), right: constant(Number.NaN) }])
    ).toBe("unsat");
    expect(
      isFeasible([{ kind: "gte", left: constant(Number.NaN), right: symbol() }])
    ).toBe("unsat");
    expect(
      isFeasible([
        { kind: "neq", left: symbol(), right: constant(0) },
        { kind: "eq", left: symbol(), right: constant(-0) },
      ])
    ).toBe("unsat");
    expect(
      isFeasible([
        { kind: "eq", left: symbol(), right: constant(-0) },
        { kind: "neq", left: symbol(), right: constant(0) },
      ])
    ).toBe("unsat");
    expect(
      isFeasible([
        { kind: "eq", left: symbol(), right: constant(undefined) },
        { kind: "neq", left: symbol(), right: constant(undefined) },
      ])
    ).toBe("unsat");
    expect(
      isFeasible([
        { kind: "eq", left: symbol(), right: constant(undefined) },
        { kind: "neq", left: symbol(), right: constant(1) },
      ])
    ).toBe("sat");
  });
});

describe("executeSymbolically: pruning and forking", () => {
  it("prunes the true branch of if (false) and reports it", () => {
    const fixture = buildFixture("if (false) { sink(); }");
    const test = defined(firstNodeOfKind(fixture.program, "test"));
    const result = executeSymbolically(fixture.program);

    expect(result.paths).toHaveLength(1);
    expect(defined(result.paths[0]).termination).toBe("exit");
    expect(result.prunedBranches).toHaveLength(1);
    expect(result.prunedBranches[0]).toMatchObject({
      nodeId: test.id,
      taken: "true",
      reason: "constant-test",
    });
    expect(defined(result.paths[0]).observations).toHaveLength(0);
    expect(result.complete).toBe(true);
  });

  it("forks an if (x) into truthy and falsy paths with observations", () => {
    const fixture = buildFixture("if (x) { sink(); }");
    const result = executeSymbolically(fixture.program);

    expect(result.paths).toHaveLength(2);
    expect(result.prunedBranches).toHaveLength(0);
    expect(result.infeasiblePaths).toBe(0);

    const truthy = defined(
      result.paths.find((path) =>
        path.constraints.some((c) => c.kind === "truthy")
      )
    );

    const falsy = defined(
      result.paths.find((path) =>
        path.constraints.some((c) => c.kind === "falsy")
      )
    );

    expect(truthy).toBeDefined();
    expect(falsy).toBeDefined();
    expect(truthy.feasibility).toBe("feasible");
    expect(falsy.feasibility).toBe("feasible");

    expect(
      truthy.observations.some((o) => o.kind === "call" && o.target === "sink")
    ).toBe(true);
    expect(falsy.observations.some((o) => o.kind === "call")).toBe(false);
    expect(result.complete).toBe(false);
    expect(result.limitations).toContain("unresolved-call");
  });

  it("marks a contradictory inner assumption infeasible", () => {
    const fixture = buildFixture(
      "function f(x) { if (x === 1) { if (x === 2) { sink(); } } }"
    );

    const fn = defined(findFunction(fixture.functions, "f"));
    const result = executeSymbolically(fn);

    expect(result.infeasiblePaths).toBeGreaterThanOrEqual(1);
    expect(
      result.prunedBranches.some((p) => p.reason === "infeasible-constraint")
    ).toBe(true);
    expect(
      result.paths.every((path) => path.feasibility !== "infeasible")
    ).toBe(true);
    // 外层 true + 内层 false，及外层 false 两条可行路径；sink 分支不可达。
    expect(result.paths).toHaveLength(2);
    expect(
      result.paths.every(
        (path) => !path.observations.some((o) => o.target === "sink")
      )
    ).toBe(true);
  });

  it("keeps the all-false relational path that NaN can take", () => {
    const fixture = buildFixture(
      [
        "function f(x) {",
        "  if (x < 0) { return 1; }",
        "  if (x > 0) { return 2; }",
        "  if (x <= 0) { return 3; }",
        "  return 4;",
        "}",
      ].join("\n")
    );

    const fn = findFunction(fixture.functions, "f");
    const result = executeSymbolically(fn);
    const nanPath = result.paths.find(
      (path) =>
        path.returnValue?.kind === "constant" && path.returnValue.value === 4
    );

    expect(nanPath).toBeDefined();
    expect(result.infeasiblePaths).toBe(0);
  });

  it("still prunes genuinely contradictory relational intervals", () => {
    const fixture = buildFixture(
      "function f(x) { if (x > 5) { if (x < 3) { return 1; } } return 2; }"
    );

    const fn = findFunction(fixture.functions, "f");
    const result = executeSymbolically(fn);

    expect(result.infeasiblePaths).toBeGreaterThanOrEqual(1);
    expect(
      result.prunedBranches.some((p) => p.reason === "infeasible-constraint")
    ).toBe(true);
  });
});

describe("executeSymbolically: symbolic values", () => {
  it("folds constant return values", () => {
    const fixture = buildFixture("function f() { return 1 + 2; }");
    const result = executeSymbolically(findFunction(fixture.functions, "f"));

    const path = defined(
      result.paths.find((candidate) => candidate.termination === "return")
    );

    expect(path).toBeDefined();
    expect(path.returnValue).toEqual({ kind: "constant", value: 3 });
  });

  it("keeps symbolic operands in return values", () => {
    const fixture = buildFixture("function f(x) { return x + 1; }");
    const result = executeSymbolically(findFunction(fixture.functions, "f"));

    const path = defined(
      result.paths.find((candidate) => candidate.termination === "return")
    );

    const returnValue = defined(path.returnValue);

    if (returnValue.kind !== "operator") {
      throw new Error("expected an operator return value");
    }

    expect(returnValue.kind).toBe("operator");
    expect(returnValue.operator).toBe("+");
    expect(returnValue.args[0]?.kind).toBe("symbol");
    expect(returnValue.args[1]).toEqual({ kind: "constant", value: 1 });
  });

  it("allocates a fresh symbol id on reassignment", () => {
    const fixture = buildFixture("x = 1; x = 2;");

    const statements = fixture.program.nodes.filter(
      (node) => node.kind === "statement"
    );

    const state = new Map<string, SymbolicValue>();
    const context: Partial<SymbolicContext> = {};

    const first = evaluateSymbolic(
      defined(defined(statements[0]).path).get("expression"),
      state,
      context
    );

    const second = evaluateSymbolic(
      defined(defined(statements[1]).path).get("expression"),
      state,
      context
    );

    expect(first.kind).toBe("symbol");
    expect(second.kind).toBe("symbol");

    if (first.kind !== "symbol" || second.kind !== "symbol") {
      throw new Error("expected symbolic values");
    }

    expect(first.id).not.toBe(second.id);
    expect(state.get("global:x")).toBe(second);
  });

  it("records a call observation and returns an unknown call value", () => {
    const fixture = buildFixture("f(1);");

    const statement = defined(
      fixture.program.nodes.find((node) => node.kind === "statement")
    );

    const context: Partial<SymbolicContext> = { observations: [] };

    const value = evaluateSymbolic(
      defined(statement.path).get("expression"),
      new Map(),
      context
    );

    expect(value).toMatchObject({ kind: "unknown", reason: "call" });
    expect(context.sawCall).toBe(true);
    expect(context.observations).toEqual([
      { kind: "call", nodeId: -1, target: "f" },
    ]);
  });

  it("records write observations for assignments", () => {
    const fixture = buildFixture("x = 1;");

    const statement = defined(
      fixture.program.nodes.find((node) => node.kind === "statement")
    );

    const context: Partial<SymbolicContext> = { observations: [] };
    evaluateSymbolic(
      defined(statement.path).get("expression"),
      new Map(),
      context
    );

    expect(context.observations).toEqual([
      { kind: "write", nodeId: -1, target: "global:x" },
    ]);
  });
});

describe("executeSymbolically: budgets and determinism", () => {
  it("bounds infinite loops and reports truncation", () => {
    const fixture = buildFixture("while (true) {}");
    const result = executeSymbolically(fixture.program);

    expect(result.paths.some((path) => path.termination === "loop-bound")).toBe(
      true
    );
    expect(
      result.paths
        .filter((path) => path.termination === "loop-bound")
        .every((path) => path.truncated)
    ).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.limitations).toContain("loop-bound");
    expect(result.complete).toBe(false);
  });

  it("bounds symbolic loops as well", () => {
    const fixture = buildFixture("while (x) { sink(); }");
    const result = executeSymbolically(fixture.program);

    expect(result.paths.some((path) => path.termination === "loop-bound")).toBe(
      true
    );
    expect(result.truncated).toBe(true);
  });

  it("truncates deterministically when maxPaths is exceeded", () => {
    const fixture = buildFixture("if (a) { if (b) {} } if (c) {}");

    const result = executeSymbolically(fixture.program, {
      budgets: { maxPaths: 2 },
    });

    const completed = result.paths.filter(
      (path) => path.termination !== "path-bound"
    );

    expect(completed.length).toBeLessThanOrEqual(2);
    expect(result.truncated).toBe(true);
    expect(result.limitations).toContain("max-paths");
    expect(result.paths.some((path) => path.termination === "path-bound")).toBe(
      true
    );
  });

  it("truncates deterministically when maxSteps is exceeded", () => {
    const fixture = buildFixture("if (a) { sink(); }");

    const result = executeSymbolically(fixture.program, {
      budgets: { maxSteps: 1 },
    });

    expect(result.truncated).toBe(true);
    expect(result.limitations).toContain("max-steps");
    expect(result.paths.some((path) => path.termination === "step-bound")).toBe(
      true
    );
    expect(result.complete).toBe(false);
  });

  it("bounds loop revisits by maxLoopIterations", () => {
    const fixture = buildFixture("while (x) { sink(); }");

    const result = executeSymbolically(fixture.program, {
      budgets: { maxLoopIterations: 1 },
    });

    expect(result.truncated).toBe(true);
    expect(result.limitations).toContain("loop-bound");
    expect(result.paths.some((path) => path.termination === "loop-bound")).toBe(
      true
    );
    expect(result.complete).toBe(false);
  });

  it("returns identical results for two runs", () => {
    const fixture = buildFixture(
      "function f(x) { if (x === 1) { return 1; } if (x) { return 2; } return 3; }"
    );

    const fn = findFunction(fixture.functions, "f");

    const first = executeSymbolically(fn);
    const second = executeSymbolically(fn);

    expect(JSON.stringify(snapshot(second))).toBe(
      JSON.stringify(snapshot(first))
    );
  });

  it("can suppress observations", () => {
    const fixture = buildFixture("if (x) { sink(); }");

    const result = executeSymbolically(fixture.program, {
      includeObservations: false,
    });

    expect(result.paths.every((path) => path.observations.length === 0)).toBe(
      true
    );
    expect(result.complete).toBe(false);
  });

  it("keeps feasible paths that differ only by SSA symbol identity", () => {
    const fixture = buildFixture(
      [
        "function f(a, b) {",
        "  let x;",
        "  x = a;",
        "  if (x) { }",
        "  x = b;",
        "  if (x) { }",
        "  return 1;",
        "}",
      ].join("\n")
    );
    const fn = findFunction(fixture.functions, "f");
    const result = executeSymbolically(fn);
    const outcomes = new Set(
      result.paths.map((path) =>
        path.branches
          .map((branch) => `${branch.nodeId}:${branch.taken}`)
          .join("|")
      )
    );

    expect(result.truncated).toBe(false);
    expect(result.complete).toBe(true);
    expect(result.paths).toHaveLength(4);
    expect(outcomes.size).toBe(4);
  });

  it("falls back to bounded defaults for invalid symbolic budgets", () => {
    const fixture = buildFixture("while (true) {}");
    const baseline = executeSymbolically(fixture.program);
    const invalid = executeSymbolically(fixture.program, {
      budgets: {
        maxPaths: Number.NaN,
        maxSteps: Number.POSITIVE_INFINITY,
        maxLoopIterations: 0,
      },
    });

    expect(invalid.truncated).toBe(true);
    expect(invalid.limitations).toContain("loop-bound");
    expect(JSON.stringify(snapshot(invalid))).toBe(
      JSON.stringify(snapshot(baseline))
    );
  });

  it("rejects destructuring assignments as constant bindings", () => {
    const fixture = buildFixture(
      [
        "function f(o) {",
        "  var x = 1;",
        "  ({ value: x } = o);",
        "  if (x === 1) { return 1; }",
        "  return 2;",
        "}",
      ].join("\n")
    );
    const fn = defined(findFunction(fixture.functions, "f"));
    const result = executeSymbolically(fn);
    const test = defined(firstNodeOfKind(fn, "test"));

    expect(
      result.prunedBranches.some(
        (entry) => entry.nodeId === test.id && entry.reason === "constant-test"
      )
    ).toBe(false);
    expect(result.paths).toHaveLength(2);
  });

  it("rebinds declared for-of loop variables freshly on every iteration", () => {
    const fixture = buildFixture(`
      function f(arr) {
        let y = 0;
        for (const x of arr) {
          if (x === 5) { y = 1; }
        }
        return y;
      }
    `);
    const fn = defined(findFunction(fixture.functions, "f"));
    const result = executeSymbolically(fn);
    const test = defined(firstNodeOfKind(fn, "test"));
    const mixed = result.paths.some((path) => {
      const directions = new Set(
        path.branches
          .filter((branch) => branch.nodeId === test.id)
          .map((branch) => branch.taken)
      );

      return directions.has("true") && directions.has("false");
    });

    expect(mixed).toBe(true);
    expect(result.prunedBranches).toEqual([]);
  });

  it("still prunes a contradictory branch within one loop iteration", () => {
    const fixture = buildFixture(`
      function g(arr) {
        for (const x of arr) {
          if (x === 5) {
            if (x !== 5) { return 1; }
          }
        }
        return 2;
      }
    `);
    const fn = defined(findFunction(fixture.functions, "g"));
    const result = executeSymbolically(fn);
    const inner = defined(
      fn.nodes.find(
        (node) =>
          node.kind === "test" &&
          node.node?.type === "BinaryExpression" &&
          node.node.operator === "!=="
      )
    );

    expect(
      result.prunedBranches.some(
        (entry) =>
          entry.nodeId === inner.id &&
          entry.taken === "true" &&
          entry.reason === "infeasible-constraint"
      )
    ).toBe(true);
  });
});
