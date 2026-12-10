import { DECISION_SCHEMA_VERSION } from "@cj/restore/model/decision.js";
import type { DecisionLog } from "@cj/restore/model/decision.js";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import { describe, expect, it } from "vitest";

const INPUT = "(function () { var unused; return 1; })();";
const OTHER_INPUT = "(function () { return 2; })();";

type RebuildResult = ReturnType<typeof rebuildBundle>;
type RebuildOptions = NonNullable<Parameters<typeof rebuildBundle>[1]>;

function adjudicationOf(result: RebuildResult) {
  const adjudication = result.audit.adjudication;

  if (adjudication === undefined) {
    throw new Error("expected an adjudication audit");
  }

  return adjudication;
}

function decisionLogOf(result: RebuildResult) {
  // SAFETY: rebuildBundle attaches the in-memory decision log as a
  // non-enumerable `decisionLog` property that the public type omits.
  const { decisionLog } = result as RebuildResult & {
    readonly decisionLog?: DecisionLog;
  };

  if (decisionLog === undefined) {
    throw new Error("expected a decision log");
  }

  return decisionLog;
}

function invalidOptions(adjudication: "everything" | true) {
  // SAFETY: the adversarial fixture intentionally passes invalid adjudication
  // values to exercise rebuildBundle's runtime validation.
  return {
    adjudication: adjudication as RebuildOptions["adjudication"],
  } satisfies RebuildOptions;
}

function lengthOfEntries(result: RebuildResult) {
  const log = decisionLogOf(result);

  return Math.min(log.entries.length, log.maxDecisions);
}

describe("rebuildBundle · adjudication modes", () => {
  it("defaults to summary and does not serialize the decisions array", () => {
    const result = rebuildBundle(INPUT);
    const adjudication = adjudicationOf(result);

    expect(adjudication).toBeTypeOf("object");
    expect(adjudication.schemaVersion).toBe(DECISION_SCHEMA_VERSION);
    expect(adjudication.summary).toMatchObject({
      accept: expect.any(Number),
      reject: expect.any(Number),
      defer: expect.any(Number),
      conflicts: expect.any(Number),
      suppressed: expect.any(Number),
      truncated: expect.any(Boolean),
    });
    expect(adjudication.summary.total).toBe(
      adjudication.summary.accept +
        adjudication.summary.reject +
        adjudication.summary.defer
    );
    expect(adjudication).not.toHaveProperty("decisions");
    expect(adjudication.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("omits adjudication entirely when set to off", () => {
    const result = rebuildBundle(INPUT, { adjudication: "off" });

    expect(result.audit).not.toHaveProperty("adjudication");
    expect(Object.keys(result.audit)).not.toContain("adjudication");
  });

  it("emits the decisions array only in full mode", () => {
    const summary = rebuildBundle(INPUT, { adjudication: "summary" });
    const full = rebuildBundle(INPUT, { adjudication: "full" });

    expect(adjudicationOf(summary)).not.toHaveProperty("decisions");
    expect(adjudicationOf(full).decisions).toBeInstanceOf(Array);
    expect(adjudicationOf(full).decisions).toHaveLength(lengthOfEntries(full));
    expect(adjudicationOf(full).summary).toEqual(
      adjudicationOf(summary).summary
    );
    expect(adjudicationOf(full).hash).toBe(adjudicationOf(summary).hash);
  });

  it("rejects unknown adjudication modes instead of silently defaulting", () => {
    expect(() => rebuildBundle(INPUT, invalidOptions("everything"))).toThrow(
      /adjudication must be one of off, summary, full/
    );
    expect(() => rebuildBundle(INPUT, invalidOptions(true))).toThrow(
      /adjudication must be one of off, summary, full/
    );
  });
});

describe("rebuildBundle · adjudication hash binding", () => {
  it("is deterministic for the same input", () => {
    const first = rebuildBundle(INPUT);
    const second = rebuildBundle(INPUT);

    expect(adjudicationOf(first).hash).toBe(adjudicationOf(second).hash);
  });

  it("binds inputHash and source metadata", () => {
    const input = rebuildBundle(INPUT);
    const other = rebuildBundle(OTHER_INPUT);
    const explicitScript = rebuildBundle(INPUT, { sourceType: "script" });

    expect(adjudicationOf(input).hash).not.toBe(adjudicationOf(other).hash);
    expect(adjudicationOf(input).hash).not.toBe(
      adjudicationOf(explicitScript).hash
    );
  });
});

describe("rebuildBundle · non-enumerable decision log", () => {
  it("exposes decisionLog without changing the enumerable result shape", () => {
    const result = rebuildBundle(INPUT);
    const log = decisionLogOf(result);
    const adjudication = adjudicationOf(result);

    expect(log).toBeTypeOf("object");
    expect(log.schemaVersion).toBe(DECISION_SCHEMA_VERSION);
    expect(Array.isArray(log.entries)).toBe(true);
    expect(log.byAnchor).toBeInstanceOf(Map);
    expect(log.counts).toEqual({
      accept: adjudication.summary.accept,
      reject: adjudication.summary.reject,
      defer: adjudication.summary.defer,
    });
    expect(
      Object.getOwnPropertyDescriptor(result, "decisionLog")
    ).toMatchObject({ enumerable: false });
    expect(Object.keys(result)).not.toContain("decisionLog");
    expect({ ...result }).not.toHaveProperty("decisionLog");
    expect(JSON.stringify(result)).not.toContain("decisionLog");
  });

  it("keeps the audit aggregate aligned with the in-memory log", () => {
    const result = rebuildBundle(INPUT);
    const { summary } = adjudicationOf(result);

    expect(summary.total).toBe(decisionLogOf(result).entries.length);
    expect(summary.total).toBe(summary.accept + summary.reject + summary.defer);
  });
});

describe("rebuildBundle · adjudication mirrors rejection", () => {
  const CASES = [
    { name: "verified", options: {} },
    {
      name: "reverted",
      options: { __forceContractFailure: "moduleLinkage" },
    },
    {
      name: "unverified",
      options: { strict: false, __forceContractFailure: "moduleLinkage" },
    },
  ];

  it("keeps status consistent with the rebuild-level rejection", () => {
    for (const { name, options } of CASES) {
      const result = rebuildBundle(INPUT, options);
      const rejected = result.audit.rejection !== null;

      if (rejected) {
        expect(
          ["reverted", "unverified"],
          `${name}: a rejection requires a non-verified status`
        ).toContain(result.audit.status);
      } else {
        expect(result.audit.status, `${name}: no rejection is verified`).toBe(
          "verified"
        );
      }
    }
  });

  // B1–B4 record each declined transformation as a `reject`. That is a mirror
  // of the existing refusal ledger, not a rebuild-level rejection: a verified
  // rebuild can legitimately carry rejects (e.g. deadBindings refuses a
  // program-scope binding). Only `audit.rejection` drives the status.
  it("mirrors pass-level rejects into the existing refusal ledger", () => {
    const result = rebuildBundle(INPUT);
    const { summary } = adjudicationOf(result);

    if (summary.reject > 0) {
      expect(result.audit.refusals.length).toBeGreaterThan(0);
    }
  });
});
