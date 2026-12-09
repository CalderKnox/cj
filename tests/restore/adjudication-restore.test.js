import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createDecisionLog,
  recordDecision,
} from "../../src/restore/model/decision.js";

const fuzzResult = vi.hoisted(() => ({ current: null }));
const rebuildOverride = vi.hoisted(() => ({ current: null }));
const reduceOverride = vi.hoisted(() => ({ current: null }));

vi.mock(import("../../src/restore/runtime-fuzz.js"), () => ({
  runFuzzing: vi.fn(async () => fuzzResult.current),
}));

// rebuild / reduction 默认走真实实现；需要精确控制裁决日志的用例再切换到
// 合成结果，避免依赖 B1–B5 是否已经合入。
vi.mock(import("../../src/restore/rebuild.js"), async (importOriginal) => {
  const actual = await importOriginal();

  return {
    ...actual,
    rebuildBundle: (...args) =>
      rebuildOverride.current
        ? rebuildOverride.current(...args)
        : actual.rebuildBundle(...args),
  };
});

vi.mock(
  import("../../src/restore/verified-reduction.js"),
  async (importOriginal) => {
    const actual = await importOriginal();

    return {
      ...actual,
      reduceVerified: (...args) =>
        reduceOverride.current
          ? reduceOverride.current(...args)
          : actual.reduceVerified(...args),
    };
  }
);

const { fuzzDecision } =
  await import("../../src/restore/model/adjudication.js");
const { restoreProgram } = await import("../../src/index.js");

afterEach(() => {
  fuzzResult.current = null;
  rebuildOverride.current = null;
  reduceOverride.current = null;
});

function makeDecision(overrides = {}) {
  return {
    pass: "pureStatements",
    kind: "statement",
    nodeType: "ExpressionStatement",
    start: 0,
    end: 10,
    ordinal: 0,
    verdict: "accept",
    check: "effect-none",
    code: null,
    ...overrides,
  };
}

function rebuildResult(
  code,
  { status = "verified", decisions = [], audit = {} } = {}
) {
  const decisionLog = createDecisionLog();

  for (const entry of decisions) {
    recordDecision(decisionLog, entry);
  }

  const result = {
    code,
    changed: false,
    audit: {
      schemaVersion: 1,
      engine: "cj-rebuild",
      status,
      rejection:
        status === "verified"
          ? null
          : {
              code: "contract-violation",
              check: "contract",
              message: "forced for test",
            },
      inputHash: `input:${code}`,
      outputHash: `input:${code}`,
      resolvedSourceType: "script",
      limitations: [],
      guarantees: status === "verified" ? ["deterministic-output"] : [],
      ...audit,
    },
  };

  // B5 约定：decisionLog 是非枚举属性。
  Object.defineProperty(result, "decisionLog", {
    value: decisionLog,
    enumerable: false,
  });

  return result;
}

function counterexampleResult(input) {
  const replay = input ?? { targetName: "f", args: [1] };

  return {
    engine: "cj-runtime-fuzz",
    status: "counterexample",
    differential: {
      planned: 1,
      executed: 1,
      skipped: 0,
      empty: 0,
      runs: 1,
      counterexamples: [
        {
          status: "different",
          input: replay,
          firstDifference: {
            field: "value",
            original: "one",
            candidate: "two",
          },
        },
      ],
      incomplete: 0,
      complete: true,
    },
  };
}

describe("fuzzDecision", () => {
  it("returns null without a trusted counterexample", () => {
    expect(fuzzDecision(null)).toBeNull();
    expect(fuzzDecision({ engine: "other" })).toBeNull();
    expect(
      fuzzDecision({ engine: "cj-runtime-fuzz", differential: {} })
    ).toBeNull();
    expect(
      fuzzDecision({
        engine: "cj-runtime-fuzz",
        differential: { counterexamples: [] },
      })
    ).toBeNull();
  });

  it("is a recordable reject bound to the first counterexample summary", () => {
    const decision = fuzzDecision(counterexampleResult());

    expect(decision).toMatchObject({
      pass: "restore",
      kind: "fuzz",
      nodeType: "Program",
      path: "fuzz.differential.counterexamples[0]",
      verdict: "reject",
      check: "fuzz-differential",
      code: "behavior-mismatch",
    });
    expect(decision.evidenceHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(decision.evidence).toMatchObject({
      counterexamples: 1,
      input: { targetName: "f", args: [1] },
    });
    expect(() => recordDecision(createDecisionLog(), decision)).not.toThrow();
  });

  it("is deterministic and changes when the counterexample changes", () => {
    const first = fuzzDecision(counterexampleResult());
    const again = fuzzDecision(counterexampleResult());
    const other = fuzzDecision(
      counterexampleResult({ targetName: "f", args: [2] })
    );

    expect(again.evidenceHash).toBe(first.evidenceHash);
    expect(other.evidenceHash).not.toBe(first.evidenceHash);
  });
});

describe("restore adjudication · rebuild reject path", () => {
  it("fails loudly when rebuild exposes no decision log", async () => {
    const code = "var a = 1;";

    rebuildOverride.current = () => ({
      code,
      changed: false,
      audit: { status: "verified" },
    });

    await expect(restoreProgram(code)).rejects.toThrow(/invalid decision log/);
  });

  it("still reports the rebuild rejection and adds a final adjudication", async () => {
    const code = "(function () { var unused; return 7; })();";
    const result = await restoreProgram(code, {
      __forceContractFailure: "moduleLinkage",
    });

    expect(result.audit.status).toBe("reverted");
    expect(result.audit.rejection.check).toBe("moduleLinkage");
    expect(result.code).toBe(code);
    expect(result.audit.adjudication).toMatchObject({
      schemaVersion: 1,
      summary: {
        conflicts: 0,
        suppressed: 0,
        truncated: false,
      },
    });
    expect(result.audit.adjudication.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.audit.adjudication).not.toHaveProperty("decisions");
  });
});

describe("restore adjudication · fuzz differential", () => {
  it("merges the fuzz reject into the final adjudication", async () => {
    fuzzResult.current = counterexampleResult();
    const code = "var a = 1 + 2 * 3; a;";

    const result = await restoreProgram(code, {
      replays: 1,
      adjudication: "full",
      fuzz: { cases: [{ targetName: "f", args: [1] }] },
    });

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(code);
    expect(result.audit.rejection).toMatchObject({
      check: "differential",
      code: "behavior-mismatch",
    });

    const { adjudication } = result.audit;

    expect(adjudication.summary.reject).toBeGreaterThanOrEqual(1);
    expect(adjudication.summary.total).toBe(
      adjudication.summary.accept +
        adjudication.summary.reject +
        adjudication.summary.defer
    );

    const fuzz = adjudication.decisions.find(
      (entry) => entry.check === "fuzz-differential"
    );

    expect(fuzz).toMatchObject({
      verdict: "reject",
      check: "fuzz-differential",
      code: "behavior-mismatch",
    });
    expect(fuzz.evidenceHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("omits decisions in summary mode but keeps the same hash", async () => {
    fuzzResult.current = counterexampleResult();
    const code = "var a = 1 + 2 * 3; a;";
    const options = {
      replays: 1,
      fuzz: { cases: [{ targetName: "f", args: [1] }] },
    };

    const summary = await restoreProgram(code, options);
    const full = await restoreProgram(code, {
      ...options,
      adjudication: "full",
    });

    expect(summary.audit.adjudication).not.toHaveProperty("decisions");
    expect(full.audit.adjudication).toHaveProperty("decisions");
    expect(full.audit.adjudication.hash).toBe(summary.audit.adjudication.hash);
  });
});

describe("restore adjudication · accept and reduction merge", () => {
  it("reports an all-accept adjudication taken from rebuild.decisionLog", async () => {
    const code = "var a = 1;";
    rebuildOverride.current = () =>
      rebuildResult(code, {
        decisions: [makeDecision({ verdict: "accept" })],
      });

    const result = await restoreProgram(code, { adjudication: "full" });

    expect(result.audit.status).toBe("verified");
    expect(result.audit.adjudication.summary).toMatchObject({
      total: 1,
      accept: 1,
      reject: 0,
      defer: 0,
    });
    expect(result.audit.adjudication.decisions).toHaveLength(1);
    expect(result.audit.adjudication.decisions[0]).toMatchObject({
      verdict: "accept",
      check: "effect-none",
    });
  });

  it("merges decisions that verified reduction records into options.decisions", async () => {
    const code = "(function () { return 1; })();";
    reduceOverride.current = (source, reductionOptions) => {
      recordDecision(
        reductionOptions.decisions,
        makeDecision({
          pass: "verifiedReduction",
          kind: "reduction",
          verdict: "accept",
          check: "equivalence",
        })
      );

      return {
        code: source,
        changed: false,
        audit: { status: "unchanged", accepted: 0 },
      };
    };

    const result = await restoreProgram(code, {
      reduce: true,
      adjudication: "full",
    });

    expect(result.audit.status).toBe("verified");
    expect(result.audit.reduction).toMatchObject({ status: "unchanged" });

    const reduction = result.audit.adjudication.decisions.find(
      (entry) => entry.pass === "verifiedReduction"
    );

    expect(reduction).toMatchObject({
      check: "equivalence",
      verdict: "accept",
    });
  });

  it("recomputes a final adjudication instead of trusting an earlier rebuild one", async () => {
    const code = "var a = 1;";
    rebuildOverride.current = () =>
      rebuildResult(code, {
        decisions: [makeDecision({ verdict: "accept" })],
        audit: {
          adjudication: {
            schemaVersion: 1,
            summary: {
              total: 9,
              accept: 9,
              reject: 0,
              defer: 0,
              conflicts: 0,
              suppressed: 0,
              truncated: false,
            },
            hash: "sha256:stale",
          },
        },
      });

    const result = await restoreProgram(code);

    expect(result.audit.adjudication.hash).not.toBe("sha256:stale");
    expect(result.audit.adjudication.summary.total).toBe(1);
    // rebuild 自己的聚合只保留在嵌套审计里，不能覆盖顶层的最终结果。
    expect(result.audit.rebuild.adjudication.hash).toBe("sha256:stale");
  });

  it("keeps the adjudication hash stable across identical runs", async () => {
    const code = "var a = 1;";
    rebuildOverride.current = () =>
      rebuildResult(code, {
        decisions: [makeDecision({ verdict: "accept" })],
      });

    const first = await restoreProgram(code);
    const second = await restoreProgram(code);

    expect(first.audit.adjudication.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(second.audit.adjudication.hash).toBe(first.audit.adjudication.hash);
  });
});
