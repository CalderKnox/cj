import {
  analyzeProgram,
  crossValidateDynamic,
  normalizeDynamicObservations,
} from "@cj/analysis";
import { sourceHash } from "@cj/analysis/dynamic.js";
import type { DynamicObservationInput } from "@cj/analysis/dynamic.js";
import { describe, expect, it } from "vitest";

import { buildFixture } from "./helpers.js";

function dynamicOf(report: ReturnType<typeof analyzeProgram>) {
  const dynamic = report.dynamic;

  if (!dynamic || dynamic.observations === null) {
    throw new Error("missing dynamic report");
  }

  return dynamic;
}

function lineOf(source: string, needle: string) {
  const index = source.split("\n").findIndex((line) => line.includes(needle));

  if (index === -1) {
    throw new Error(`missing line: ${needle}`);
  }

  return index + 1;
}

/** 绑定到被分析源码的完整观察。 */
function observe(
  source: string,
  observations: Partial<DynamicObservationInput> = {}
) {
  return { sourceHash: sourceHash(source), complete: true, ...observations };
}

const BRANCH_FIXTURE = `function f(x) {
  if (x) { return 1; }
  return 2;
}`;

describe(normalizeDynamicObservations, () => {
  it("normalizes boolean/string branch outcomes and stable ordering", () => {
    const normalized = normalizeDynamicObservations(
      {
        sourceHash: "abc",
        complete: true,
        branches: [
          { line: 3, taken: true },
          { line: 2, taken: "false" },
        ],
      },
      {},
      { sourceHash: "abc" }
    );

    expect(normalized.branches).toEqual([
      { nodeId: null, line: 2, column: null, taken: "false" },
      { nodeId: null, line: 3, column: null, taken: "true" },
    ]);
    expect(normalized.complete).toBe(true);
  });

  it("fails closed for malformed observations, missing provenance and truncation", () => {
    const malformed = normalizeDynamicObservations(
      {
        sourceHash: "abc",
        complete: true,
        branches: [{ taken: true }, { line: 1, taken: "maybe" }, "nope"],
      },
      {},
      { sourceHash: "abc" }
    );

    expect(malformed.branches).toHaveLength(0);
    expect(malformed.complete).toBe(false);
    expect(malformed.errors).toHaveLength(3);

    const unbound = normalizeDynamicObservations({
      complete: true,
      branches: [],
    });

    expect(unbound.complete).toBe(false);
    expect(unbound.limitations).toContain("dynamic-unbound");

    const truncated = normalizeDynamicObservations(
      {
        sourceHash: "abc",
        complete: true,
        branches: [
          { line: 1, taken: true },
          { line: 2, taken: false },
        ],
      },
      { maxDynamicEvents: 1 },
      { sourceHash: "abc" }
    );

    expect(truncated.branches).toHaveLength(1);
    expect(truncated.truncated).toBe(true);
    expect(truncated.complete).toBe(false);
    expect(truncated.limitations).toContain("max-dynamic-events");
  });

  it("does not count duplicate observations against the event budget", () => {
    const normalized = normalizeDynamicObservations(
      {
        sourceHash: "abc",
        complete: true,
        branches: [
          { line: 1, taken: true },
          { line: 1, taken: true },
          { line: 1, taken: true },
        ],
      },
      { maxDynamicEvents: 1 },
      { sourceHash: "abc" }
    );

    expect(normalized.branches).toHaveLength(1);
    expect(normalized.truncated).toBe(false);
    expect(normalized.complete).toBe(true);
  });

  it("ignores invalid event budgets and falls back to the default", () => {
    for (const maxDynamicEvents of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      const normalized = normalizeDynamicObservations(
        {
          sourceHash: "abc",
          complete: true,
          branches: [
            { line: 1, taken: true },
            { line: 2, taken: false },
          ],
        },
        { maxDynamicEvents },
        { sourceHash: "abc" }
      );

      expect(normalized.branches).toHaveLength(2);
      expect(normalized.truncated).toBe(false);
      expect(normalized.complete).toBe(true);
    }
  });

  it("fails closed when branches or taint are not arrays", () => {
    const observation: DynamicObservationInput = JSON.parse(
      '{"sourceHash":"abc","complete":true,"branches":"nope","taint":42}'
    );
    const normalized = normalizeDynamicObservations(
      observation,
      {},
      { sourceHash: "abc" }
    );

    expect(normalized.branches).toHaveLength(0);
    expect(normalized.taint).toHaveLength(0);
    expect(normalized.complete).toBe(false);
    expect(normalized.errors.map((error) => error.code)).toEqual([
      "invalid-branch",
      "invalid-taint",
    ]);
  });
});

describe("dynamic cross-validation", () => {
  it("confirms a branch that the abstract domain proves constant", () => {
    const source = "var flag = true;\nif (flag) { x = 1; } else { x = 2; }";

    const report = analyzeProgram(source, {
      dynamic: observe(source, { branches: [{ line: 2, taken: true }] }),
    });

    expect(report.dynamic).not.toBeNull();
    expect(dynamicOf(report).confirmed).toBe(1);
    expect(dynamicOf(report).contradicted).toBe(0);
    expect(dynamicOf(report).complete).toBe(true);
    expect(dynamicOf(report).observations.branches).toBe(1);
  });

  it("reports a contradiction when runtime takes a statically infeasible branch", () => {
    const source = "if (false) { reachable(); }";

    const report = analyzeProgram(source, {
      dynamic: observe(source, { branches: [{ line: 1, taken: true }] }),
    });

    expect(dynamicOf(report).contradicted).toBe(1);
    expect(dynamicOf(report).complete).toBe(false);
    expect(dynamicOf(report).limitations).toContain("dynamic-contradiction");
    expect(
      report.findings.some(
        (finding) => finding.code === "dynamic-contradiction"
      )
    ).toBe(true);
  });

  it("does not treat a path-local symbolic prune as a global contradiction", () => {
    const source = `function f(x) {
  if (x < 0) {} else {}
  if (x > 5) { return 1; }
  return 2;
}`;

    const report = analyzeProgram(source, {
      dynamic: observe(source, { branches: [{ line: 3, taken: true }] }),
    });

    // x = 10 时该方向完全可行；infeasible-constraint 只是在 x < 0 路径上
    // 不可满足，不能升级成静态证明。
    expect(dynamicOf(report).contradicted).toBe(0);
  });

  it("does not treat an unobserved static proof as a contradiction", () => {
    const source = "if (false) { unreachable(); }";

    const report = analyzeProgram(source, {
      dynamic: observe(source, { branches: [{ line: 1, taken: false }] }),
    });

    expect(dynamicOf(report).contradicted).toBe(0);
    expect(dynamicOf(report).confirmed).toBe(1);
    expect(dynamicOf(report).complete).toBe(true);
  });

  it("fails closed for unmatched and ambiguous observations", () => {
    const unmatched = analyzeProgram(BRANCH_FIXTURE, {
      dynamic: observe(BRANCH_FIXTURE, {
        branches: [{ line: 999, taken: true }],
      }),
    });

    expect(dynamicOf(unmatched).unmatched).toBe(1);
    expect(dynamicOf(unmatched).complete).toBe(false);
    expect(dynamicOf(unmatched).limitations).toContain(
      "dynamic-unmatched-branch"
    );

    const ambiguousSource = "if (a) {} else if (b) {}";

    const ambiguous = analyzeProgram(ambiguousSource, {
      dynamic: observe(ambiguousSource, {
        branches: [{ line: 1, taken: true }],
      }),
    });

    expect(dynamicOf(ambiguous).ambiguous).toBeGreaterThan(0);
    expect(dynamicOf(ambiguous).complete).toBe(false);
    expect(dynamicOf(ambiguous).limitations).toContain(
      "dynamic-branch-ambiguous"
    );
  });

  it("corroborates static taint findings and reports dynamic-only flows", () => {
    const source = "function f() { eval(document.cookie); }";
    const sinkLine = lineOf(source, "eval");

    const report = analyzeProgram(source, {
      dynamic: observe(source, {
        taint: [
          { sink: { name: "eval", line: sinkLine } },
          { sink: { name: "innerHTML", line: 900 } },
        ],
      }),
    });

    expect(dynamicOf(report).taint.corroborated).toBe(1);
    expect(dynamicOf(report).taint.dynamicOnly).toBe(1);
    expect(dynamicOf(report).limitations).toContain(
      "dynamic-taint-unexplained"
    );
    expect(dynamicOf(report).complete).toBe(false);
    expect(report.complete).toBe(false);
    expect(
      report.findings.some(
        (finding) => finding.code === "dynamic-taint-unexplained"
      )
    ).toBe(true);
  });

  it("matches concolic branch decisions against runtime observations", () => {
    const testLine = lineOf(BRANCH_FIXTURE, "if (x)");

    const matching = analyzeProgram(BRANCH_FIXTURE, {
      dynamic: observe(BRANCH_FIXTURE, {
        branches: [{ line: testLine, taken: true }],
        inputs: { functions: { f: [true] } },
      }),
    });

    expect(dynamicOf(matching).concolic.matched).toBe(1);
    expect(dynamicOf(matching).concolic.disagreements).toBe(0);
    expect(dynamicOf(matching).complete).toBe(true);

    const mismatching = analyzeProgram(BRANCH_FIXTURE, {
      dynamic: observe(BRANCH_FIXTURE, {
        branches: [{ line: testLine, taken: true }],
        inputs: { functions: { f: [false] } },
      }),
    });

    expect(dynamicOf(mismatching).concolic.disagreements).toBe(1);
    expect(dynamicOf(mismatching).complete).toBe(false);
    expect(
      mismatching.findings.some(
        (finding) => finding.code === "concolic-disagreement"
      )
    ).toBe(true);
  });

  it("seeds program globals for concolic evaluation", () => {
    const source = "if (globalFlag) { result = 1; } else { result = 2; }";

    const report = analyzeProgram(source, {
      dynamic: observe(source, {
        branches: [{ line: 1, taken: true }],
        inputs: { globals: { globalFlag: true } },
      }),
    });

    expect(dynamicOf(report).concolic.matched).toBe(1);
    expect(dynamicOf(report).concolic.disagreements).toBe(0);
  });

  it("does not accept incomplete concolic paths as concrete evidence", () => {
    const source = [
      "function f(x) {",
      "  const y = helper();",
      "  if (x) { return y; }",
      "  return 0;",
      "}",
    ].join("\n");
    const testLine = lineOf(source, "if (x)");

    const report = analyzeProgram(source, {
      dynamic: observe(source, {
        branches: [{ line: testLine, taken: true }],
        inputs: { functions: { f: [true] } },
      }),
    });
    const dynamic = dynamicOf(report);

    expect(dynamic.concolic.incomplete).toBeGreaterThanOrEqual(1);
    expect(dynamic.concolic.matched).toBe(0);
    expect(dynamic.limitations).toContain("concolic-incomplete");
    expect(dynamic.complete).toBe(false);
  });

  it("rejects stale evidence and evidence with no events", () => {
    const stale = analyzeProgram(BRANCH_FIXTURE, {
      dynamic: {
        sourceHash: "deadbeefdeadbeef",
        complete: true,
        branches: [{ line: 2, taken: true }],
      },
    });

    expect(dynamicOf(stale).complete).toBe(false);
    expect(dynamicOf(stale).observations.errors[0]?.code).toBe("dynamic-stale");

    const empty = analyzeProgram(BRANCH_FIXTURE, {
      dynamic: observe(BRANCH_FIXTURE, {}),
    });

    expect(dynamicOf(empty).complete).toBe(false);
    expect(dynamicOf(empty).limitations).toContain("dynamic-no-events");
  });

  it("is deterministic and absent unless observations are provided", () => {
    const plain = analyzeProgram(BRANCH_FIXTURE);

    expect(plain.dynamic).toBeNull();
    expect(plain.analyses).not.toContain("dynamic");

    const options = {
      dynamic: observe(BRANCH_FIXTURE, {
        branches: [{ line: 2, taken: true }],
      }),
    };

    const first = JSON.stringify(analyzeProgram(BRANCH_FIXTURE, options));
    const second = JSON.stringify(analyzeProgram(BRANCH_FIXTURE, options));

    expect(first).toBe(second);
  });
});

describe("crossValidateDynamic direct API", () => {
  it("accepts raw observations and returns a serializable report", () => {
    const report = crossValidateDynamic({
      functions: [],
      observations: { branches: [{ line: 1, taken: true }] },
    });

    expect(report.complete).toBe(false);
    expect(report.unmatched).toBe(1);
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  });

  it("keeps complete only for internally consistent normalized observations", () => {
    const normalized = normalizeDynamicObservations(
      { sourceHash: "hash-a", complete: true, branches: [], taint: [] },
      {},
      { sourceHash: "hash-a" }
    );
    const valid = crossValidateDynamic({
      sourceHash: "hash-a",
      observations: normalized,
    });

    expect(valid.complete).toBe(true);

    const forgedTruncated = crossValidateDynamic({
      sourceHash: "hash-a",
      observations: { ...normalized, truncated: true },
    });

    expect(forgedTruncated.complete).toBe(false);
    expect(forgedTruncated.state).toBe("degraded");

    const forgedLimitations = crossValidateDynamic({
      sourceHash: "hash-a",
      observations: { ...normalized, limitations: ["dynamic-unbound"] },
    });

    expect(forgedLimitations.complete).toBe(false);
    expect(forgedLimitations.limitations).toContain("dynamic-unbound");

    const forgedUnbound = crossValidateDynamic({
      sourceHash: "hash-a",
      observations: { ...normalized, unbound: true },
    });

    expect(forgedUnbound.complete).toBe(false);
  });

  it("flags malformed abstract branch verdicts instead of inventing contradictions", () => {
    const source = "function f(x) { if (x) { return 1; } return 2; }";
    const fixture = buildFixture(source);
    const cfg = fixture.functions.find((entry) => entry.name === "f");

    if (!cfg) {
      throw new Error("missing f cfg");
    }

    const testNode = cfg.nodes.find((node) => node.kind === "test");

    if (!testNode) {
      throw new Error("missing test node");
    }

    const hash = sourceHash(source);
    const observations = {
      sourceHash: hash,
      complete: true,
      branches: [{ nodeId: testNode.id, taken: true as const }],
    };
    // SAFETY: the crafted map intentionally bypasses the typed option contract
    // to exercise runtime validation of malformed branch verdicts.
    const valid = crossValidateDynamic({
      functions: fixture.functions,
      abstractResults: new Map([
        [
          cfg.id,
          {
            branchFeasibility: new Map([[testNode.id, "both"]]),
            complete: true,
          },
        ],
      ]) as never,
      sourceHash: hash,
      observations,
    });

    expect(valid.complete).toBe(true);
    expect(valid.contradicted).toBe(0);

    // SAFETY: crafted malformed verdict map for runtime rejection coverage.
    const malformed = crossValidateDynamic({
      functions: fixture.functions,
      abstractResults: new Map([
        [
          cfg.id,
          {
            branchFeasibility: new Map([[testNode.id, "bogus"]]),
            complete: true,
          },
        ],
      ]) as never,
      sourceHash: hash,
      observations,
    });

    expect(malformed.complete).toBe(false);
    expect(malformed.limitations).toContain("dynamic-malformed");
    expect(malformed.contradicted).toBe(0);
    expect(
      malformed.findings.some(
        (finding) => finding.code === "dynamic-contradiction"
      )
    ).toBe(false);
  });
});
