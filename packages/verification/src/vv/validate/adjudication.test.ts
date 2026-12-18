import { describe, expect, it } from "vitest";

import { hashJson } from "../harness/stable.js";
import { adjudicationFindings } from "./adjudication.js";

const binding = { inputHash: "sha256:input" };

interface FixtureSummary {
  total: number;
  accept: number;
  reject: number;
  defer: number;
  conflicts: number;
  suppressed: number;
  truncated: boolean;
}

interface FixtureDecision {
  anchorId: string;
  pass: string;
  kind: string;
  nodeType: string;
  start: number | null;
  end: number | null;
  ordinal: number;
  path?: unknown;
  verdict: string;
  check: string;
  code: string | null;
  evidenceHash?: unknown;
  evidence?: unknown;
  scope?: unknown;
}

function makeDecision(
  verdict: "accept" | "reject" | "defer" = "accept",
  ordinal = 0
) {
  const location = {
    pass: "restore",
    kind: "statement",
    nodeType: "ExpressionStatement",
    start: ordinal,
    end: ordinal + 1,
    ordinal,
  };

  const decision: FixtureDecision = {
    anchorId: hashJson(location),
    ...location,
    verdict,
    check: "safe",
    code: null,
  };

  return decision;
}

function makeAudit(
  decisions: FixtureDecision[],
  summary: FixtureSummary = summaryFor(decisions)
) {
  return {
    schemaVersion: 1,
    summary,
    hash: `sha256:${hashJson({
      schemaVersion: 1,
      summary,
      decisions,
      binding,
    })}`,
    decisions,
  };
}

function summaryFor(decisions: readonly FixtureDecision[]) {
  const counts = { accept: 0, reject: 0, defer: 0 };

  for (const decision of decisions) {
    if (
      decision.verdict === "accept" ||
      decision.verdict === "reject" ||
      decision.verdict === "defer"
    ) {
      counts[decision.verdict] += 1;
    }
  }

  return {
    total: decisions.length,
    ...counts,
    conflicts: 0,
    suppressed: 0,
    truncated: false,
  };
}

function codes(findings: ReturnType<typeof adjudicationFindings>) {
  return findings.map(({ code }) => code);
}

describe("adjudication validator", () => {
  it("accepts a bound, internally consistent full audit", () => {
    const audit = makeAudit([makeDecision()]);

    expect(adjudicationFindings(audit, { mode: "full", binding })).toEqual([]);
  });

  it("rejects stale evidence and malformed path, evidence, and scope fields", () => {
    const decision = makeDecision();
    decision.path = 42;
    decision.evidence = new Date(0);
    decision.evidenceHash = `sha256:${hashJson({ source: "old" })}`;
    decision.scope = [];
    const audit = makeAudit([decision]);

    expect(
      codes(adjudicationFindings(audit, { mode: "full", binding }))
    ).toEqual(
      expect.arrayContaining([
        "adjudication-path",
        "adjudication-evidence",
        "adjudication-scope",
      ])
    );
  });

  it("rejects a stale hash for otherwise valid evidence", () => {
    const decision = makeDecision();
    decision.evidence = { source: "current" };
    decision.evidenceHash = `sha256:${hashJson({ source: "old" })}`;
    const audit = makeAudit([decision]);

    expect(
      codes(adjudicationFindings(audit, { mode: "full", binding }))
    ).toContain("adjudication-evidence-content");
  });

  it("rejects a forged full summary even when its audit hash is recomputed", () => {
    const decisions = [makeDecision()];
    const forged = makeAudit(decisions, {
      total: 0,
      accept: 0,
      reject: 0,
      defer: 0,
      conflicts: 0,
      suppressed: 0,
      truncated: false,
    });

    expect(
      codes(adjudicationFindings(forged, { mode: "full", binding }))
    ).toContain("adjudication-summary-decisions");
  });

  it("allows bounded counts for a truncated decision list", () => {
    const visible = [makeDecision("accept")];
    const audit = makeAudit(visible, {
      total: 2,
      accept: 1,
      reject: 1,
      defer: 0,
      conflicts: 0,
      suppressed: 1,
      truncated: true,
    });

    expect(adjudicationFindings(audit, { mode: "full", binding })).toEqual([]);
  });

  it("rejects a truncated summary whose suppressed count does not cover the list", () => {
    const audit = makeAudit([makeDecision()], {
      total: 3,
      accept: 1,
      reject: 1,
      defer: 1,
      conflicts: 0,
      suppressed: 1,
      truncated: true,
    });

    expect(
      codes(adjudicationFindings(audit, { mode: "full", binding }))
    ).toContain("adjudication-summary-decisions");
  });

  it("rejects duplicate and stale anchors", () => {
    const first = makeDecision("accept", 0);
    const duplicate = { ...first, ordinal: 1 };
    const audit = makeAudit([first, duplicate]);

    expect(
      codes(adjudicationFindings(audit, { mode: "full", binding }))
    ).toEqual(
      expect.arrayContaining([
        "adjudication-anchor-duplicate",
        "adjudication-anchor-mismatch",
      ])
    );
  });

  it("reports summary-only audits as unverifiable after JSON round-trip", () => {
    const full = makeAudit([makeDecision()]);
    const summaryOnly = {
      schemaVersion: full.schemaVersion,
      summary: full.summary,
      hash: full.hash,
    };
    // SAFETY: JSON.parse returns the exact JSON-shaped summary fixture above.
    const roundTripped = JSON.parse(JSON.stringify(summaryOnly)) as unknown;

    expect(
      codes(adjudicationFindings(roundTripped, { mode: "summary", binding }))
    ).toContain("adjudication-hash-unverifiable");
  });

  it("can verify a summary audit when full decisions are supplied separately", () => {
    const decisions = [makeDecision()];
    const full = makeAudit(decisions);
    const summaryOnly = {
      schemaVersion: full.schemaVersion,
      summary: full.summary,
      hash: full.hash,
    };

    expect(
      adjudicationFindings(summaryOnly, {
        mode: "summary",
        binding,
        decisions,
      })
    ).toEqual([]);
  });
});
