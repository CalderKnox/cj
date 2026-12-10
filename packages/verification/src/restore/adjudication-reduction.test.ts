import {
  createDecisionLog,
  decisionHash,
  summarizeDecisions,
  toAudit,
} from "@cj/restore/model/decision.js";
import type { DecisionLog } from "@cj/restore/model/decision.js";
import { reduceVerified } from "@cj/restore/verified-reduction.js";
import { describe, expect, it } from "vitest";

const UNUSED_FUNCTION = `
var keep = 1;
function unused() {
  var table = ["aaaa", "bbbb", "cccc", "dddd", "eeee", "ffff", "gggg", "hhhh"];
  return table.join("-");
}
keep;
`;

const USED_FUNCTION = `
function used() {
  var x = 1;
  var y = 2;
  return x + y + Date.now();
}
var result = used();
result;
`;

const PROTOTYPE_WRITING_FUNCTION = `
function patchStringPrototype() {
  const ignored = 12345;
  String.prototype.__cj_probe = 1;
  return ignored + 6;
}
patchStringPrototype();
var keep = 1;
keep;
`;

const EQUIVALENCE_CODES = new Set([
  "different",
  "unstable",
  "inconclusive",
  "error",
]);

function acceptedEntries(log: DecisionLog) {
  return log.entries.filter((entry) => entry.verdict === "accept");
}

function entriesWithCheck(log: DecisionLog, check: string) {
  return log.entries.filter((entry) => entry.check === check);
}

function firstOf<T>(items: readonly T[]) {
  const [first] = items;

  if (first === undefined) {
    throw new Error("expected at least one decision");
  }

  return first;
}

describe("verified reduction adjudication · accept", () => {
  it("records an accept with the equivalence evidence hash", async () => {
    const log = createDecisionLog();
    const result = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
      decisions: log,
    });

    expect(result.changed).toBe(true);
    expect(result.audit.accepted).toBeGreaterThan(0);

    const accepts = acceptedEntries(log);

    expect(accepts).toHaveLength(result.audit.accepted);
    expect(accepts).toContainEqual(
      expect.objectContaining({
        pass: "verifiedReduction",
        kind: "stub-function-body",
        check: "equivalence",
        code: null,
      })
    );

    for (const entry of accepts) {
      expect(entry.check).toBe("equivalence");
      expect(entry.code).toBeNull();
      expect(entry.evidenceHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(Number.isInteger(entry.ordinal)).toBe(true);
      expect(Number.isFinite(entry.start)).toBe(true);
      expect(Number.isFinite(entry.end)).toBe(true);
    }
  });
});

describe("verified reduction adjudication · reject", () => {
  it("records an equivalence reject with the verification reason", async () => {
    const log = createDecisionLog();
    const result = await reduceVerified(USED_FUNCTION, {
      original: USED_FUNCTION,
      decisions: log,
    });

    expect(result.changed).toBe(false);
    expect(result.audit.accepted).toBe(0);

    const rejects = log.entries.filter(
      (entry) => entry.verdict === "reject" && entry.check === "equivalence"
    );

    expect(rejects.length).toBeGreaterThan(0);
    expect(rejects).toContainEqual(
      expect.objectContaining({
        kind: "stub-function-body",
        check: "equivalence",
        code: "different",
      })
    );

    for (const entry of rejects) {
      expect(EQUIVALENCE_CODES.has(entry.code ?? "")).toBe(true);
      expect(entry.evidenceHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
  });

  it("records a defer with an isolated anchor when the transform produces no new program", async () => {
    const log = createDecisionLog();

    await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
      decisions: log,
    });

    const defers = log.entries.filter(
      (entry) => entry.verdict === "defer" && entry.check === "apply"
    );

    expect(defers).toContainEqual(
      expect.objectContaining({
        kind: "no-change",
        nodeType: "Program",
        code: null,
      })
    );

    const decidableAnchors = new Set(
      log.entries
        .filter((entry) => entry.verdict !== "defer")
        .map((entry) => entry.anchorId)
    );

    for (const entry of defers) {
      expect(decidableAnchors.has(entry.anchorId)).toBe(false);
    }
  });
});

describe("verified reduction adjudication · observable writes", () => {
  it("records a reject for a statically refused unobservable write", async () => {
    const log = createDecisionLog();
    const result = await reduceVerified(PROTOTYPE_WRITING_FUNCTION, {
      original: PROTOTYPE_WRITING_FUNCTION,
      decisions: log,
    });

    expect(result.changed).toBe(false);
    expect(result.audit.staticRefused).toBeGreaterThan(0);

    const refused = entriesWithCheck(log, "observable-write");

    expect(refused.length).toBeGreaterThan(0);

    for (const entry of refused) {
      expect(entry.verdict).toBe("reject");
      expect(entry.code).toBe("observable-write");
      expect(entry.kind).toBe("stub-function-body");
      expect(entry.evidenceHash).toBeUndefined();
    }
  });

  it("records observable-write rejects for newly guarded IIFE kinds", async () => {
    const code = `var sink = {};
(function () {
  Object.defineProperty(sink, "secret", { value: 1 });
})();`;
    const log = createDecisionLog();
    const result = await reduceVerified(code, {
      original: code,
      decisions: log,
    });
    const refused = entriesWithCheck(log, "observable-write");

    expect(result.changed).toBe(false);
    expect(result.audit.staticRefused).toBeGreaterThan(0);
    expect(refused).toContainEqual(
      expect.objectContaining({
        kind: "unwrap-iife",
        verdict: "reject",
        code: "observable-write",
      })
    );
  });
});

describe("verified reduction adjudication · anchors", () => {
  it("uses a stable path instead of a negative span for inline-simple-functions", async () => {
    const code = "var x = (function(){ return 1; })(); x;";
    const log = createDecisionLog();

    await reduceVerified(code, { original: code, decisions: log });

    const inline = log.entries.find(
      (entry) => entry.path === "inline-simple-functions"
    );

    expect(inline).toBeDefined();

    if (inline === undefined) {
      throw new Error("expected an inline-simple-functions decision");
    }

    expect(inline.kind).toBe("no-change");
    expect(inline.start).toBeNull();
    expect(inline.end).toBeNull();
    expect(inline.path).toBe("inline-simple-functions");
  });
});

describe("verified reduction adjudication · compatibility", () => {
  it("leaves the code and audit byte-identical when no log is passed", async () => {
    const withLog = createDecisionLog();
    const instrumented = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
      decisions: withLog,
    });
    const plain = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
    });

    expect(instrumented.code).toBe(plain.code);
    expect(instrumented.audit).toEqual(plain.audit);
    expect(instrumented.changed).toBe(plain.changed);
    expect(summarizeDecisions(withLog).total).toBe(plain.audit.candidatesTried);
  });

  it("produces deterministic anchors and hashes across fresh logs", async () => {
    const runs = await Promise.all(
      Array.from({ length: 3 }, async () => {
        const log = createDecisionLog();

        await reduceVerified(UNUSED_FUNCTION, {
          original: UNUSED_FUNCTION,
          decisions: log,
        });

        return {
          anchors: log.entries.map((entry) => entry.anchorId).sort(),
          hash: decisionHash(log, { inputHash: "sha256:fixture" }),
          audit: toAudit(log, {
            full: true,
            binding: { inputHash: "sha256:fixture" },
          }),
        };
      })
    );

    expect(new Set(runs.map((run) => run.audit.hash)).size).toBe(1);
    expect(new Set(runs.map((run) => run.hash)).size).toBe(1);

    const firstRun = firstOf(runs);

    expect(firstRun.anchors).toEqual(firstOf(runs.slice(1)).anchors);
    expect(firstRun.anchors).toEqual(firstOf(runs.slice(2)).anchors);
  });

  it("keeps every record pure JSON with no AST payload", async () => {
    const log = createDecisionLog();

    await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
      decisions: log,
    });

    for (const entry of log.entries) {
      expect(() => JSON.stringify(entry)).not.toThrow();
      expect(entry).not.toHaveProperty("node");
      expect(entry).not.toHaveProperty("ast");
      if ("path" in entry) {
        expect(entry.path).toBeTypeOf("string");
      }
    }
  });
});
