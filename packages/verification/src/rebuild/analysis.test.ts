import { sourceHash } from "@cj/analysis/dynamic.js";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import { describe, expect, it } from "vitest";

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

const required: <T>(value: T | undefined | null, label: string) => T = (
  value,
  label
) => {
  if (value === undefined || value === null) {
    throw new Error(`missing ${label}`);
  }

  return value;
};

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

    const analysis = required(analyzed.audit.analysis, "analysis");

    expect(analysis).toMatchObject({
      schemaVersion: 1,
      engine: "cj-analysis",
    });
    expect(analysis.complete).toBeTypeOf("boolean");

    if (!("functions" in analysis)) {
      throw new Error("analysis summary has no functions");
    }

    expect(analysis.functions).toBeGreaterThan(0);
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

    const analysis = required(result.audit.analysis, "analysis");

    if (!("analyses" in analysis)) {
      throw new Error("analysis summary has no analyses");
    }

    expect(analysis.analyses).toEqual(["taint"]);

    if (!analysis.taint) {
      throw new Error("analysis summary has no taint findings");
    }

    expect(analysis.taint.findings).toBeGreaterThan(0);
    expect(analysis.complete).toBe(false);
  });

  it("rejects invalid analysis option types", () => {
    // SAFETY: this test intentionally passes an invalid runtime option.
    expect(() => rebuildBundle(CODE, { analysis: "yes" as never })).toThrow(
      /analysis/
    );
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

    const insight = required(analyzed.audit.insight, "insight");

    expect(insight).toMatchObject({
      schemaVersion: 1,
      engine: "cj-restore-evidence",
    });

    if (!("counts" in insight)) {
      throw new Error("insight evidence has no counts");
    }

    expect(insight.counts.insights).toBeGreaterThanOrEqual(0);
    expect(insight.candidates).toBeTypeOf("object");
  });

  it("rejects invalid insight option types", () => {
    // SAFETY: this test intentionally passes an invalid runtime option.
    expect(() => rebuildBundle(CODE, { insight: "yes" as never })).toThrow(
      /insight/
    );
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

    const insight = required(result.audit.insight, "insight");

    if (!("trace" in insight)) {
      throw new Error("insight evidence has no trace");
    }

    expect(insight.trace).toBeTruthy();

    if (!insight.trace) {
      throw new Error("insight evidence has no trace");
    }

    expect(insight.trace.complete).toBe(true);
  });
});
