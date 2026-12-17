import { createRestoreEvidence } from "@cj/analysis/restore-evidence.js";
import { describe, expect, it } from "vitest";

const CODE = `
  function recursive() { return recursive(); }
  function orphan() { return 1; }
  function run() {
    var raw = document.cookie;
    eval(raw);
  }
  recursive();
  if (false) { run(); }
`;

describe(createRestoreEvidence, () => {
  it("projects compact, JSON-safe evidence for restore", () => {
    const evidence = createRestoreEvidence(CODE);

    expect(evidence.engine).toBe("cj-restore-evidence");
    expect(evidence.version).toBe(1);
    expect(evidence.counts.insights).toBeGreaterThan(0);
    expect(evidence.counts.probes).toBeGreaterThan(0);
    expect(evidence.judgement.assessment).toMatch(
      /sound-within-bounds|degraded|contradictory/
    );
    expect(Array.isArray(evidence.insights)).toBe(true);
    expect(evidence.candidates).toEqual(
      expect.objectContaining({
        deadBindings: expect.any(Array),
        unreachableFunctions: expect.any(Array),
        recursiveCycles: expect.any(Array),
        nonCallableCalls: expect.any(Array),
        contradictions: expect.any(Array),
        patterns: expect.any(Array),
      })
    );
    expect(evidence.fuzz?.strategy).toBe("concolic-path-campaign");
    // `report` / `model` are intentionally absent from the projected evidence;
    // read them reflectively so their absence can be asserted.
    expect(Reflect.get(evidence, "report")).toBeUndefined();
    expect(Reflect.get(evidence, "model")).toBeUndefined();
    expect(JSON.stringify(evidence)).not.toContain('"mlir"');
  });

  it("bounds insights, probes and seeds", () => {
    const evidence = createRestoreEvidence(CODE, {
      maxInsights: 2,
      maxProbes: 1,
      maxSeeds: 1,
    });

    expect(evidence.insights.length).toBeLessThanOrEqual(2);
    expect(evidence.probes.length).toBeLessThanOrEqual(1);
    expect(evidence.seeds.length).toBeLessThanOrEqual(1);
  });

  it("fails closed the nested judgement when restore slicing truncates", () => {
    const code = "function f() { const a = 1; return a; }";
    const full = createRestoreEvidence(code, { cpg: false });
    const sliced = createRestoreEvidence(code, {
      cpg: false,
      maxInsights: 1,
    });

    expect(full.truncated.insights).toBe(false);
    expect(full.judgement.reasons).not.toContain("restore-evidence-truncated");
    expect(sliced.counts.insights).toBeGreaterThan(1);
    expect(sliced.complete).toBe(false);
    expect(sliced.judgement.complete).toBe(false);
    expect(sliced.judgement.assessment).toBe("degraded");
    expect(sliced.judgement.reasons).toContain("restore-evidence-truncated");
    expect(sliced.truncated.insights).toBe(true);
    expect(sliced.limitations).toContain("restore-evidence-truncated");
  });

  it("does not mark evidence truncated when the slice budget is exact", () => {
    const code = "function f() { const a = 1; return a; }";
    const full = createRestoreEvidence(code, { cpg: false });
    const exact = createRestoreEvidence(code, {
      cpg: false,
      maxInsights: full.counts.insights,
    });

    expect(exact.truncated).toEqual({
      insights: false,
      probes: false,
      seeds: false,
    });
    expect(exact.complete).toBe(full.complete);
    expect(exact.judgement.complete).toBe(full.judgement.complete);
    expect(exact.judgement.reasons).not.toContain("restore-evidence-truncated");
  });

  it("surfaces constraint collection truncation to the audit", () => {
    const evidence = createRestoreEvidence(
      "function f(x){if(x===1)return 2;return 3;}",
      { insight: { maxConstraints: 1 } }
    );

    expect(evidence.complete).toBe(false);
    expect(evidence.judgement.complete).toBe(false);
    expect(evidence.judgement.reasons).toContain(
      "constraint-solving-incomplete"
    );
    expect(evidence.limitations).toContain("constraints-budget");
    expect(evidence.limitations).toContain("constraints-collection-incomplete");
  });

  it("does not mark stale dynamic evidence complete in the audit", () => {
    const code = "function f() { return flag; }";
    const evidence = createRestoreEvidence(code, {
      dynamic: {
        sourceHash: "0000000000000000",
        complete: true,
        inputs: { globals: { flag: true } },
      },
    });

    expect(evidence.complete).toBe(false);
    expect(evidence.limitations).toContain("types-dynamic-stale");
    expect(evidence.limitations).toContain("types-dynamic-evidence-incomplete");
  });

  it("is deterministic", () => {
    expect(JSON.stringify(createRestoreEvidence(CODE))).toBe(
      JSON.stringify(createRestoreEvidence(CODE))
    );
  });
});
