import type { JsonSerializable } from "@cj/engine/hash.js";
import {
  DECISION_SCHEMA_VERSION,
  MAX_DECISIONS,
  createDecisionLog,
  decisionHash,
  recordDecision,
  summarizeDecisions,
  toAudit,
} from "@cj/restore/model/decision.js";
import type { DecisionInput, DecisionLog } from "@cj/restore/model/decision.js";
import {
  createStats,
  recordDecision as recordDecisionOnStats,
  snapshotStats,
} from "@cj/restore/model/stats.js";
import { describe, expect, it } from "vitest";

const DEFAULT_DECISION: DecisionInput = {
  pass: "pureStatements",
  kind: "statement",
  nodeType: "ExpressionStatement",
  start: 10,
  end: 20,
  ordinal: 0,
  verdict: "accept",
  check: "effect-none",
  code: null,
};

interface DecisionOverrides {
  pass?: string;
  kind?: string;
  nodeType?: string;
  start?: number | null;
  end?: number | null;
  ordinal?: number;
  path?: string | null;
  verdict?: string;
  check?: string;
  code?: string | null;
  evidenceHash?: string;
  evidence?: unknown;
  scope?: unknown;
}

/**
 * 构造一条裁决输入。对抗性用例会故意传入运行时非法值，用于验证
 * `recordDecision()` 的校验路径，因此这里用比 `DecisionInput` 更宽的形状。
 */
function makeDecision(overrides: DecisionOverrides = {}) {
  // SAFETY: the adversarial fixtures intentionally pass invalid runtime values
  // (e.g. `verdict: "maybe"`) to exercise recordDecision's validation.
  return { ...DEFAULT_DECISION, ...overrides } as DecisionInput;
}

function firstEntry(log: DecisionLog) {
  const entry = log.entries[0];

  if (entry === undefined) {
    throw new Error("expected a recorded decision");
  }

  return entry;
}

function firstOf<T>(items: readonly T[]) {
  const [first] = items;

  if (first === undefined) {
    throw new Error("expected at least one item");
  }

  return first;
}

function serializedAnchorId(entry: JsonSerializable) {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw new Error("serialized decision is not a JSON object");
  }

  if (!("anchorId" in entry) || typeof entry.anchorId !== "string") {
    throw new Error("serialized decision lacks an anchorId");
  }

  return entry.anchorId;
}

function anchorIdOf(decision: DecisionInput) {
  const log = createDecisionLog();
  recordDecision(log, decision);

  return firstEntry(log).anchorId;
}

describe("decision log · deterministic anchors and hashes", () => {
  it("produces identical anchorIds and hashes across three fresh runs", () => {
    const runs = Array.from({ length: 3 }, () => {
      const log = createDecisionLog();
      recordDecision(log, makeDecision());

      return {
        anchorId: firstEntry(log).anchorId,
        audit: toAudit(log, {
          full: true,
          binding: { inputHash: "sha256:abc", sourceType: "script" },
        }),
      };
    });

    const firstRun = firstOf(runs);

    expect(new Set(runs.map((run) => run.anchorId)).size).toBe(1);
    expect(new Set(runs.map((run) => run.audit.hash)).size).toBe(1);
    expect(firstRun.audit.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(firstRun.audit.summary).toEqual({
      total: 1,
      accept: 1,
      reject: 0,
      defer: 0,
      conflicts: 0,
      suppressed: 0,
      truncated: false,
    });
  });

  it("keeps the anchor stable when serialization order changes", () => {
    const first = createDecisionLog();
    const second = createDecisionLog();

    recordDecision(first, makeDecision({ ordinal: 1 }));
    recordDecision(first, makeDecision({ ordinal: 2 }));
    recordDecision(first, makeDecision({ ordinal: 3 }));

    recordDecision(second, makeDecision({ ordinal: 3 }));
    recordDecision(second, makeDecision({ ordinal: 1 }));
    recordDecision(second, makeDecision({ ordinal: 2 }));

    const binding = { inputHash: "sha256:abc" };

    expect(decisionHash(first, binding)).toBe(decisionHash(second, binding));
    expect(toAudit(first, { full: true, binding }).hash).toBe(
      toAudit(second, { full: true, binding }).hash
    );
  });

  it("binds the caller-provided binding into the hash", () => {
    const log = createDecisionLog();
    recordDecision(log, makeDecision());

    const withA = toAudit(log, {
      binding: { inputHash: "hash-a", sourceType: "script" },
    });
    const withB = toAudit(log, {
      binding: { inputHash: "hash-b", sourceType: "script" },
    });
    const reordered = toAudit(log, {
      binding: { sourceType: "script", inputHash: "hash-a" },
    });

    expect(withA.hash).not.toBe(withB.hash);
    expect(reordered.hash).toBe(withA.hash);
  });

  it("uses the caller-provided path when the span is missing", () => {
    const log = createDecisionLog();

    recordDecision(
      log,
      makeDecision({
        start: null,
        end: null,
        path: "Program.body[0].declarations[0]",
      })
    );

    expect(firstEntry(log)).toMatchObject({
      start: null,
      end: null,
      path: "Program.body[0].declarations[0]",
    });

    expect(() =>
      recordDecision(log, makeDecision({ start: null, end: null }))
    ).toThrow(/decision\.path is required/);
  });

  it("includes path in the anchor identity", () => {
    const left = anchorIdOf(
      makeDecision({ start: null, end: null, path: "Program.body[0]" })
    );
    const right = anchorIdOf(
      makeDecision({ start: null, end: null, path: "Program.body[1]" })
    );

    expect(left).not.toBe(right);
  });
});

describe("decision log · dedupe and fail-closed conflicts", () => {
  it("ignores an identical verdict for the same anchor", () => {
    const log = createDecisionLog();

    recordDecision(log, makeDecision());
    recordDecision(log, makeDecision());

    expect(log.entries).toHaveLength(1);
    expect(log.conflicts).toBe(0);
    expect(summarizeDecisions(log)).toMatchObject({
      total: 1,
      accept: 1,
      reject: 0,
      defer: 0,
      conflicts: 0,
    });
  });

  it("converges conflicts to reject > defer > accept", () => {
    const acceptThenReject = createDecisionLog();
    recordDecision(acceptThenReject, makeDecision({ verdict: "accept" }));
    recordDecision(
      acceptThenReject,
      makeDecision({ verdict: "reject", check: "guarded" })
    );
    recordDecision(acceptThenReject, makeDecision({ verdict: "reject" }));

    expect(firstEntry(acceptThenReject)).toMatchObject({
      verdict: "reject",
      check: "guarded",
    });
    expect(acceptThenReject.counts).toEqual({
      accept: 0,
      reject: 1,
      defer: 0,
    });
    expect(summarizeDecisions(acceptThenReject).conflicts).toBe(1);

    const rejectThenAccept = createDecisionLog();
    recordDecision(rejectThenAccept, makeDecision({ verdict: "reject" }));
    recordDecision(rejectThenAccept, makeDecision({ verdict: "accept" }));

    expect(firstEntry(rejectThenAccept).verdict).toBe("reject");
    expect(rejectThenAccept.counts).toEqual({
      accept: 0,
      reject: 1,
      defer: 0,
    });
    expect(rejectThenAccept.conflicts).toBe(1);

    const deferThenAccept = createDecisionLog();
    recordDecision(deferThenAccept, makeDecision({ verdict: "defer" }));
    recordDecision(deferThenAccept, makeDecision({ verdict: "accept" }));

    expect(firstEntry(deferThenAccept).verdict).toBe("defer");
    expect(deferThenAccept.counts).toEqual({
      accept: 0,
      reject: 0,
      defer: 1,
    });
    expect(deferThenAccept.conflicts).toBe(1);
  });

  it("rejects malformed decisions instead of recording them", () => {
    const log = createDecisionLog();

    expect(() =>
      recordDecision(log, makeDecision({ verdict: "maybe" }))
    ).toThrow(/verdict/);
    expect(() =>
      recordDecision(log, makeDecision({ evidence: { fn: () => null } }))
    ).toThrow(/plain JSON data/);
    expect(log.entries).toHaveLength(0);
  });

  it("stores a deep copy of evidence so callers cannot mutate the log", () => {
    const log = createDecisionLog();
    const evidence = { reason: { nested: 1 } };

    recordDecision(
      log,
      makeDecision({ evidence, evidenceHash: `sha256:${"a".repeat(64)}` })
    );
    evidence.reason.nested = 2;

    expect(firstEntry(log).evidence).toEqual({ reason: { nested: 1 } });
  });
});

describe("decision log · span and evidence validation", () => {
  it("rejects negative or non-integer spans", () => {
    const log = createDecisionLog();

    expect(() =>
      recordDecision(log, makeDecision({ start: -1, end: 10 }))
    ).toThrow(/non-negative integers/);
    expect(() =>
      recordDecision(log, makeDecision({ start: 0, end: -1 }))
    ).toThrow(/non-negative integers/);
    expect(() =>
      recordDecision(log, makeDecision({ start: 1.5, end: 10 }))
    ).toThrow(/non-negative integers/);
    expect(() =>
      recordDecision(log, makeDecision({ start: 10, end: 5 }))
    ).toThrow(/greater than or equal/);
  });

  it("normalizes -0 so the anchor matches a zero span", () => {
    const negativeZero = createDecisionLog();
    const zero = createDecisionLog();

    recordDecision(negativeZero, makeDecision({ start: -0, end: 5 }));
    recordDecision(zero, makeDecision({ start: 0, end: 5 }));

    expect(firstEntry(negativeZero).start).toBe(0);
    expect(firstEntry(negativeZero).anchorId).toBe(firstEntry(zero).anchorId);
  });

  it("rejects evidence hashes that are not sha256:<64 hex>", () => {
    const log = createDecisionLog();

    expect(() =>
      recordDecision(log, makeDecision({ evidenceHash: "sha256:evidence" }))
    ).toThrow(/sha256/);
    expect(() =>
      recordDecision(log, makeDecision({ evidenceHash: "a".repeat(64) }))
    ).toThrow(/sha256/);
    expect(() =>
      recordDecision(
        log,
        makeDecision({ evidenceHash: `sha256:${"a".repeat(64)}` })
      )
    ).not.toThrow();
  });
});

describe("decision log · binding sensitivity", () => {
  it("changes the hash for every bound evidence field", () => {
    const log = createDecisionLog();
    recordDecision(log, makeDecision());

    const base = {
      inputHash: "input",
      outputHash: "output",
      configHash: "config",
      environmentHash: "environment",
      resolvedSourceType: "script",
      stopReason: "fixed-point",
      converged: true,
    };
    const baseline = decisionHash(log, base);

    for (const [field, value] of Object.entries(base)) {
      const changed = typeof value === "boolean" ? !value : `${value}-x`;

      expect(
        decisionHash(log, { ...base, [field]: changed }),
        `${field} must be bound into the hash`
      ).not.toBe(baseline);
    }
  });
});

describe("decision log · serialization budget", () => {
  it("keeps full counts while truncating only the serialized output", () => {
    const log = createDecisionLog({ maxDecisions: 2 });

    recordDecision(log, makeDecision({ ordinal: 0, verdict: "accept" }));
    recordDecision(log, makeDecision({ ordinal: 1, verdict: "reject" }));
    recordDecision(log, makeDecision({ ordinal: 2, verdict: "defer" }));
    recordDecision(log, makeDecision({ ordinal: 3, verdict: "accept" }));
    recordDecision(log, makeDecision({ ordinal: 4, verdict: "reject" }));

    expect(summarizeDecisions(log)).toEqual({
      total: 5,
      accept: 2,
      reject: 2,
      defer: 1,
      conflicts: 0,
      suppressed: 3,
      truncated: true,
    });
    expect(log.suppressed).toBe(3);

    const audit = toAudit(log, { full: true });

    expect(audit.decisions).toHaveLength(2);
    expect(audit.summary).toMatchObject({
      total: 5,
      accept: 2,
      reject: 2,
      defer: 1,
      suppressed: 3,
      truncated: true,
    });
  });

  it("defaults the budget to MAX_DECISIONS", () => {
    const log = createDecisionLog();

    expect(log.maxDecisions).toBe(MAX_DECISIONS);
    expect(log.schemaVersion).toBe(DECISION_SCHEMA_VERSION);
  });
});

describe("decision log · audit shape and ordering", () => {
  it("sorts serialized decisions by anchorId", () => {
    const log = createDecisionLog();

    recordDecision(log, makeDecision({ ordinal: 7 }));
    recordDecision(log, makeDecision({ ordinal: 2 }));
    recordDecision(log, makeDecision({ ordinal: 5 }));

    const audit = toAudit(log, { full: true });
    const serialized = audit.decisions;

    if (serialized === undefined) {
      throw new Error("full audit must serialize decisions");
    }

    // `toAudit({ full: true })` serializes normalized DecisionEntry records.
    const ids = serialized.map(serializedAnchorId);

    expect(ids).toEqual([...ids].sort());
  });

  it("omits decisions when full=false and includes them when full=true", () => {
    const log = createDecisionLog();
    recordDecision(log, makeDecision());

    const summary = toAudit(log);
    const full = toAudit(log, { full: true });

    expect(summary).toEqual({
      schemaVersion: DECISION_SCHEMA_VERSION,
      summary: {
        total: 1,
        accept: 1,
        reject: 0,
        defer: 0,
        conflicts: 0,
        suppressed: 0,
        truncated: false,
      },
      hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    });
    expect(summary).not.toHaveProperty("decisions");
    expect(full).toHaveProperty("decisions");
    expect(full.decisions).toHaveLength(1);
    expect(full.hash).toBe(summary.hash);
  });
});

describe("stats integration", () => {
  it("exposes a decision log and forwards records without changing snapshots", () => {
    const stats = createStats();

    expect(stats.decisions).toMatchObject({
      schemaVersion: DECISION_SCHEMA_VERSION,
      entries: [],
      conflicts: 0,
      suppressed: 0,
    });

    recordDecisionOnStats(stats, makeDecision());

    expect(stats.decisions.counts.accept).toBe(1);
    expect(stats.decisions.entries).toHaveLength(1);

    expect(snapshotStats(stats)).toEqual({
      pureStatementRemoval: 0,
      deadBranchFold: 0,
      deadBindingRemoval: 0,
      refusals: [],
    });
  });
});
