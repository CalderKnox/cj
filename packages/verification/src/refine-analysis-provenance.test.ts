import { runAbstractInterpretation } from "@cj/analysis/abstract-interpretation.js";
import {
  collectConstraints,
  solveConstraints,
} from "@cj/analysis/constraints.js";
import type { CollectedConstraint } from "@cj/analysis/constraints.js";
import { buildCPG } from "@cj/analysis/cpg.js";
import {
  crossValidateDynamic,
  normalizeDynamicObservations,
} from "@cj/analysis/dynamic.js";
import {
  analysisState,
  mergeProvenance,
  provenanceOf,
  runProvenance,
} from "@cj/analysis/provenance.js";
import type { ConcolicResult } from "@cj/analysis/symbolic-concolic.js";
import { executeSymbolically } from "@cj/analysis/symbolic.js";
import { describe, expect, it } from "vitest";

import { buildFixture, findFunction } from "./analysis/helpers.js";

function boundProvenance(
  sourceHash: string | null,
  overrides: Parameters<typeof provenanceOf>[0] = {}
) {
  return provenanceOf({
    sourceHash,
    binding: "bound",
    complete: true,
    ...overrides,
  });
}

function symbol(name: string) {
  return {
    kind: "symbol",
    id: `s:${name}`,
    name,
    bindingKey: name,
  } as const;
}

function constraint(
  overrides: Pick<CollectedConstraint, "id" | "kind" | "left"> &
    Partial<CollectedConstraint>
) {
  return {
    source: "abstract",
    definite: false,
    cfgId: 0,
    pathId: null,
    nodeId: null,
    text: "",
    ...overrides,
  } satisfies CollectedConstraint;
}

function abstractResultsOf(code: string) {
  const fixture = buildFixture(code);
  const abstractResults = new Map<
    number,
    ReturnType<typeof runAbstractInterpretation>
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
  }

  return { fixture, abstractResults };
}

describe("provenance source-hash binding", () => {
  it("rejects empty hashes and bound states without a hash", () => {
    const empty = provenanceOf({
      sourceHash: "",
      binding: "bound",
      complete: true,
    });

    expect(empty.sourceHash).toBeNull();
    expect(empty.binding).toBe("unbound");
    expect(empty.state).toBe("degraded");

    expect(
      analysisState({ sourceHash: "hash-a", complete: true, bound: false })
    ).toBe("degraded");
    expect(
      analysisState({
        sourceHash: "hash-a",
        complete: true,
        binding: "bound",
      })
    ).toBe("complete");
    expect(
      analysisState({ sourceHash: "", complete: true, binding: "bound" })
    ).toBe("degraded");
  });

  it("merges matching bound hashes but refuses conflicting or hashless layers", () => {
    const first = boundProvenance("hash-a");
    const second = boundProvenance("hash-a");

    expect(first.state).toBe("complete");

    const merged = mergeProvenance([first, second]);

    expect(merged.binding).toBe("bound");
    expect(merged.sourceHash).toBe("hash-a");
    expect(merged.state).toBe("complete");

    const conflicting = mergeProvenance([
      boundProvenance("hash-a"),
      boundProvenance("hash-b"),
    ]);

    expect(conflicting.binding).toBe("unbound");
    expect(conflicting.sourceHash).toBeNull();
    expect(conflicting.state).toBe("degraded");
    expect(conflicting.limitations).toContain("source-hash-mismatch");

    const explicitMismatch = mergeProvenance([boundProvenance("hash-a")], {
      sourceHash: "hash-b",
    });

    expect(explicitMismatch.binding).toBe("unbound");
    expect(explicitMismatch.sourceHash).toBe("hash-b");
    expect(explicitMismatch.state).toBe("degraded");
    expect(explicitMismatch.limitations).toContain("source-hash-mismatch");

    const hashless = mergeProvenance([
      {
        sourceHash: null,
        binding: "bound",
        truncated: false,
        conflicts: [],
        limitations: [],
        state: "complete",
      },
    ]);

    expect(hashless.binding).toBe("unbound");
    expect(hashless.state).toBe("degraded");
    expect(hashless.limitations).toContain("source-hash-mismatch");
  });

  it("ignores stale hashes from unbound layers and refuses an empty merge", () => {
    const unboundStale = provenanceOf({
      sourceHash: "stale-hash",
      binding: "unbound",
      complete: false,
    });
    const merged = mergeProvenance([boundProvenance("hash-a"), unboundStale]);

    expect(merged.sourceHash).toBe("hash-a");
    expect(merged.binding).toBe("unbound");
    expect(merged.limitations).not.toContain("source-hash-mismatch");

    const onlyStale = mergeProvenance([unboundStale]);

    expect(onlyStale.sourceHash).toBeNull();
    expect(onlyStale.binding).toBe("unbound");

    const empty = mergeProvenance([]);

    expect(empty.state).toBe("degraded");
    expect(empty.binding).toBe("not-applicable");
  });

  it("honors explicit bound:false and detects run-level hash mismatches", () => {
    const unboundRun = runProvenance(
      {},
      { sourceHash: "hash-a", complete: true, bound: false }
    );

    expect(unboundRun.binding).toBe("unbound");
    expect(unboundRun.state).toBe("degraded");

    const completeRun = runProvenance(
      { cpg: boundProvenance("hash-a") },
      { sourceHash: "hash-a", complete: true }
    );

    expect(completeRun.binding).toBe("bound");
    expect(completeRun.sourceHash).toBe("hash-a");
    expect(completeRun.state).toBe("complete");

    const mismatchedRun = runProvenance(
      { cpg: boundProvenance("hash-a") },
      { sourceHash: "hash-b", complete: true }
    );

    expect(mismatchedRun.binding).toBe("unbound");
    expect(mismatchedRun.sourceHash).toBe("hash-b");
    expect(mismatchedRun.state).toBe("degraded");
    expect(mismatchedRun.limitations).toContain("source-hash-mismatch");
  });
});

describe("run provenance fail-closed aggregation", () => {
  it("requires both caller completeness and complete merged layers", () => {
    const degradedLayer = boundProvenance("hash-a", {
      limitations: ["layer-gap"],
    });

    expect(degradedLayer.state).toBe("degraded");

    const degradedRun = runProvenance(
      { cpg: degradedLayer },
      {
        sourceHash: "hash-a",
        complete: true,
        limitations: ["caller-note"],
      }
    );

    expect(degradedRun.state).toBe("degraded");
    expect(degradedRun.limitations).toEqual(["caller-note", "layer-gap"]);
    expect(degradedRun.layers.cpg).toBe(degradedLayer);

    const callerIncomplete = runProvenance(
      { cpg: boundProvenance("hash-a") },
      { sourceHash: "hash-a", complete: false }
    );

    expect(callerIncomplete.state).toBe("degraded");

    const noLayers = runProvenance(
      {},
      { sourceHash: "hash-a", binding: "bound", complete: true }
    );

    expect(noLayers.state).toBe("degraded");
  });

  it("preserves contradictory conflicts across layers and caller input", () => {
    const contradictory = boundProvenance("hash-a", {
      conflicts: ["layer-conflict"],
    });

    expect(contradictory.state).toBe("contradictory");

    const run = runProvenance(
      { cpg: contradictory },
      {
        sourceHash: "hash-a",
        complete: true,
        conflicts: ["caller-conflict"],
      }
    );

    expect(run.state).toBe("contradictory");
    expect(run.conflicts).toEqual(["caller-conflict", "layer-conflict"]);
  });
});

describe("unbound dynamic evidence cannot drive semantic conclusions", () => {
  it("normalizes empty observation hashes to unbound null provenance", () => {
    const empty = normalizeDynamicObservations(
      { sourceHash: "", complete: true },
      {},
      { sourceHash: "" }
    );

    expect(empty.sourceHash).toBeNull();
    expect(empty.provenance.sourceHash).toBeNull();
    expect(empty.unbound).toBe(true);
    expect(empty.state).toBe("degraded");

    const bound = normalizeDynamicObservations(
      { sourceHash: "hash-a", complete: true },
      {},
      { sourceHash: "hash-a" }
    );

    expect(bound.sourceHash).toBe("hash-a");
    expect(bound.unbound).toBe(false);
    expect(bound.state).toBe("complete");
  });

  it("skips taint corroboration and dynamic-only findings when observations are unbound", () => {
    const staticFindings = [
      { sink: { name: "eval", loc: { start: { line: 1 } } } },
      { sink: { name: "write", loc: { start: { line: 2 } } } },
    ];
    const observations = {
      sourceHash: "stale-hash",
      complete: true,
      taint: [
        { sink: { name: "eval", line: 1 } },
        { sink: { name: "innerHTML", line: 9 } },
      ],
    };

    const stale = crossValidateDynamic({
      sourceHash: "hash-a",
      taintFindings: staticFindings,
      observations,
    });

    expect(stale.taint.corroborated).toBe(0);
    expect(stale.taint.dynamicOnly).toBe(0);
    expect(stale.taint.unobservedStatic).toBe(2);
    expect(stale.taint.findings).toEqual([]);
    expect(stale.limitations).toContain("dynamic-unbound");
    expect(stale.limitations).not.toContain("dynamic-taint-unexplained");
    expect(
      stale.findings.some((entry) => entry.code === "dynamic-taint-unexplained")
    ).toBe(false);

    const bound = crossValidateDynamic({
      sourceHash: "hash-a",
      taintFindings: staticFindings.slice(0, 1),
      observations: { ...observations, sourceHash: "hash-a" },
    });

    expect(bound.taint.corroborated).toBe(1);
    expect(bound.taint.dynamicOnly).toBe(1);
    expect(bound.limitations).toContain("dynamic-taint-unexplained");
    expect(
      bound.findings.some((entry) => entry.code === "dynamic-taint-unexplained")
    ).toBe(true);
  });

  it("skips concolic comparison against unbound observed branches", () => {
    const fixture = buildFixture(
      "function f(x) { if (x) { return 1; } return 2; }"
    );
    const cfg = findFunction(fixture.functions, "f");

    if (!cfg) {
      throw new Error("fixture has no f");
    }

    const testNode = cfg.nodes.find((node) => node.kind === "test");

    if (!testNode) {
      throw new Error("fixture has no test node");
    }

    const concolic: ConcolicResult = {
      available: true,
      inputs: { args: [true], globals: {} },
      paths: [],
      feasiblePaths: 1,
      branches: [{ nodeId: testNode.id, taken: "false" }],
      nodes: [],
      complete: true,
      truncated: false,
      limitations: [],
    };
    const concolicResults = new Map([[cfg.id, concolic]]);
    const observations = {
      sourceHash: "stale-hash",
      complete: true,
      branches: [{ nodeId: testNode.id, taken: "true" }],
    };

    const stale = crossValidateDynamic({
      functions: [cfg],
      sourceHash: "hash-a",
      observations,
      concolicResults,
    });

    expect(stale.concolic.matched).toBe(0);
    expect(stale.concolic.disagreements).toBe(0);
    expect(
      stale.findings.some((entry) => entry.code === "concolic-disagreement")
    ).toBe(false);

    const bound = crossValidateDynamic({
      functions: [cfg],
      sourceHash: "hash-a",
      observations: { ...observations, sourceHash: "hash-a" },
      concolicResults,
    });

    expect(bound.concolic.matched).toBe(1);
    expect(bound.concolic.disagreements).toBe(1);
    expect(
      bound.findings.some((entry) => entry.code === "concolic-disagreement")
    ).toBe(true);
  });
});

describe("empty source hashes on layer results", () => {
  it("treats an empty symbolic source hash as unbound, not bound", () => {
    const fixture = buildFixture("function f() { return 1; }");
    const empty = executeSymbolically(fixture.program, { sourceHash: "" });

    expect(empty.sourceHash).toBeNull();
    expect(empty.provenance.sourceHash).toBeNull();
    expect(empty.provenance.binding).toBe("not-applicable");

    const bound = executeSymbolically(fixture.program, {
      sourceHash: "hash-a",
    });

    expect(bound.sourceHash).toBe("hash-a");
    expect(bound.provenance.binding).toBe("bound");
  });

  it("treats an empty CPG source hash as not-applicable", () => {
    const fixture = buildFixture("function f() { return 1; }");
    const empty = buildCPG(fixture, { sourceHash: "" });

    expect(empty.sourceHash).toBeNull();
    expect(empty.provenance.sourceHash).toBeNull();
    expect(empty.provenance.binding).toBe("not-applicable");
  });
});

describe("constraint ranges with infinite interval bounds", () => {
  it("accepts ±Infinity interval endpoints without marking them opaque", () => {
    const solved = solveConstraints([
      constraint({
        id: "c0",
        kind: "range",
        left: symbol("r"),
        min: -Infinity,
        max: 5,
      }),
    ]);

    expect(solved.stats.opaque).toBe(0);
    expect(solved.complete).toBe(true);
    expect(solved.state).toBe("complete");
    expect(solved.deductions).toContainEqual(
      expect.objectContaining({
        kind: "range",
        value: { min: -Infinity, max: 5 },
      })
    );

    const { fixture, abstractResults } = abstractResultsOf(`
      function f(c) {
        let x = 0;
        if (c) { x = 1 / 0; }
        return x;
      }
    `);
    const collected = collectConstraints({
      programCFG: fixture,
      abstractResults,
    });
    const derived = solveConstraints(collected.constraints);

    expect(collected.limitations).not.toContain("constraints-opaque");
    expect(derived.stats.opaque).toBe(0);
    expect(derived.complete).toBe(true);
    expect(derived.deductions.some((entry) => entry.kind === "range")).toBe(
      true
    );
  });

  it("still rejects NaN bounds and inverted ranges as opaque", () => {
    for (const [min, max] of [
      [Number.NaN, 5],
      [5, 1],
    ]) {
      const solved = solveConstraints([
        constraint({
          id: "c0",
          kind: "range",
          left: symbol("r"),
          min,
          max,
        }),
      ]);

      expect(solved.stats.opaque, `${String(min)}..${String(max)}`).toBe(1);
      expect(solved.complete).toBe(false);
      expect(solved.state).toBe("degraded");
      expect(solved.deductions).toEqual([]);
    }
  });
});
