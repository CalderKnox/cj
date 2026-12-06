import { describe, expect, it } from "vitest";

import { createRestoreEvidence } from "../../src/insights/restore-evidence.js";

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
    expect(evidence.report).toBeUndefined();
    expect(evidence.model).toBeUndefined();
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

  it("is deterministic", () => {
    expect(JSON.stringify(createRestoreEvidence(CODE))).toBe(
      JSON.stringify(createRestoreEvidence(CODE))
    );
  });
});
