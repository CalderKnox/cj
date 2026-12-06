import { describe, expect, it } from "vitest";

import { sourceHash } from "../../src/insights/dynamic.js";
import { rebuildBundle } from "../../src/restore/rebuild.js";

const CODE = `
  function pick(flag) {
    var unused = 1;
    if (flag) { return 1; }
    return 2;
  }
`;

const TAINTED = `
  function run() {
    var raw = document.cookie;
    eval(raw);
  }
`;

describe("rebuildBundle analysis integration", () => {
  it("does not run analysis by default", () => {
    const result = rebuildBundle(CODE);

    expect(result.audit.status).toBe("verified");
    expect(result.audit.analysis).toBeUndefined();
  });

  it("attaches a compact analysis summary and preserves output", () => {
    const baseline = rebuildBundle(CODE);
    const analyzed = rebuildBundle(CODE, { analysis: true });

    expect(analyzed.code).toBe(baseline.code);
    expect(analyzed.audit.status).toBe("verified");
    expect(analyzed.audit.analysis).toMatchObject({
      schemaVersion: 1,
      engine: "cj-analysis",
    });
    expect(analyzed.audit.analysis.complete).toBeTypeOf("boolean");
    expect(analyzed.audit.analysis.functions).toBeGreaterThan(0);
  });

  it("accepts analysis options and reports taint findings", () => {
    const result = rebuildBundle(TAINTED, {
      analysis: {
        analyses: ["taint"],
        budgets: { maxPaths: 8, maxSteps: 200 },
      },
    });

    const baseline = rebuildBundle(TAINTED);
    expect(result.code).toBe(baseline.code);
    expect(result.code).toContain("eval(raw)");
    expect(result.audit.analysis.analyses).toEqual(["taint"]);
    expect(result.audit.analysis.taint.findings).toBeGreaterThan(0);
    expect(result.audit.analysis.complete).toBe(false);
  });

  it("rejects invalid analysis option types", () => {
    expect(() => rebuildBundle(CODE, { analysis: "yes" })).toThrow(/analysis/);
    expect(() =>
      rebuildBundle(CODE, { analysis: { analyses: ["not-a-layer"] } })
    ).toThrow(/unknown analysis/);
  });

  it("does not run insight evidence by default", () => {
    const result = rebuildBundle(CODE);

    expect(result.audit.insight).toBeUndefined();
  });

  it("attaches read-only insight evidence without changing output", () => {
    const baseline = rebuildBundle(CODE);
    const analyzed = rebuildBundle(CODE, { insight: true });

    expect(analyzed.code).toBe(baseline.code);
    expect(analyzed.audit.status).toBe("verified");
    expect(analyzed.audit.insight).toMatchObject({
      schemaVersion: 1,
      engine: "cj-restore-evidence",
    });
    expect(analyzed.audit.insight.counts.insights).toBeGreaterThanOrEqual(0);
    expect(analyzed.audit.insight.candidates).toBeTypeOf("object");
  });

  it("rejects invalid insight option types", () => {
    expect(() => rebuildBundle(CODE, { insight: "yes" })).toThrow(/insight/);
  });

  it("passes an injected runtime trace into audit.insight", () => {
    const result = rebuildBundle(CODE, {
      insight: true,
      trace: {
        complete: true,
        sourceHash: sourceHash(CODE),
        calls: [],
        values: [],
        taint: [],
      },
    });

    expect(result.audit.insight.trace).toBeTruthy();
    expect(result.audit.insight.trace.complete).toBe(true);
  });
});
