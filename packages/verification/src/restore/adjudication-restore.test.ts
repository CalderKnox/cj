import type { JsonObject, JsonSerializable } from "@cj/engine/hash.js";
import type { RuntimeFuzzResult } from "@cj/restore/model/adjudication.js";
import type {
  DecisionAudit,
  DecisionInput,
  DecisionLog,
} from "@cj/restore/model/decision.js";
import {
  createDecisionLog,
  recordDecision,
} from "@cj/restore/model/decision.js";
import type { RestoreOptions } from "@cj/restore/restore.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { counterexampleResult } from "./adjudication-fixtures.js";

type FuzzResult = Awaited<
  ReturnType<typeof import("@cj/restore/runtime-fuzz.js").runFuzzing>
>;
type RebuildFn = typeof import("@cj/restore/rebuild.js").rebuildBundle;
type ReduceFn =
  typeof import("@cj/restore/verified-reduction.js").reduceVerified;

/** 测试夹具额外携带的差分统计。 */
interface FuzzFixture extends RuntimeFuzzResult {
  readonly status?: string;
  readonly differential?: {
    readonly planned?: number;
    readonly executed?: number;
    readonly skipped?: number;
    readonly empty?: number;
    readonly runs?: number;
    readonly incomplete?: number;
    readonly complete?: boolean;
    readonly counterexamples?: readonly {
      readonly status?: string;
      readonly input?: JsonObject | null;
      readonly firstDifference?: JsonObject | null;
    }[];
  };
}

/** 合成 rebuild 结果在审计合并路径上只需要这些字段。 */
interface SyntheticRebuildAudit {
  status: string;
  schemaVersion?: number;
  engine?: string;
  rejection?: { code: string; check: string; message: string } | null;
  inputHash?: string;
  outputHash?: string;
  resolvedSourceType?: string;
  limitations?: readonly string[];
  guarantees?: readonly string[];
  adjudication?: DecisionAudit;
}

interface SyntheticRebuildResult {
  code: string;
  changed: boolean;
  audit: SyntheticRebuildAudit;
  decisionLog?: DecisionLog;
}

interface SyntheticReduceResult {
  code: string;
  changed: boolean;
  audit: { status: string; accepted?: number };
}

// SAFETY: the hoisted slots start empty and are populated by each fixture
// before the mocked entry points are invoked; `null` is the declared empty
// state.
const fuzzResult = vi.hoisted(() => ({
  current: null as FuzzFixture | null,
}));
// SAFETY: the rebuild override starts unset; `null` is the declared empty
// slot and the mock only casts populated synthetic results at its boundary.
const rebuildOverride = vi.hoisted(() => ({
  current: null as
    | ((...args: Parameters<RebuildFn>) => SyntheticRebuildResult)
    | null,
}));
// SAFETY: the reduction override starts unset; `null` is the declared empty
// slot and the mock only casts populated synthetic results at its boundary.
const reduceOverride = vi.hoisted(() => ({
  current: null as
    | ((...args: Parameters<ReduceFn>) => SyntheticReduceResult)
    | null,
}));

vi.mock(import("@cj/restore/runtime-fuzz.js"), () => ({
  runFuzzing: vi.fn<typeof import("@cj/restore/runtime-fuzz.js").runFuzzing>(
    async () => {
      if (fuzzResult.current === null) {
        throw new Error("fuzz result not configured");
      }

      // SAFETY: the adjudication layer only reads `engine` and
      // `differential.counterexamples`, which these fixtures supply.
      return fuzzResult.current as FuzzResult;
    }
  ),
}));

// rebuild / reduction 默认走真实实现；需要精确控制裁决日志的用例再切换到
// 合成结果，避免依赖 B1–B5 是否已经合入。
vi.mock(import("@cj/restore/rebuild.js"), async (importOriginal) => {
  const actual = await importOriginal();

  return {
    ...actual,
    rebuildBundle: (...args: Parameters<RebuildFn>) => {
      if (!rebuildOverride.current) {
        return actual.rebuildBundle(...args);
      }

      const result = rebuildOverride.current(...args);
      // SAFETY: the fixture result supplies the code / changed / audit fields
      // consumed by restore's rebuild-reject and adjudication merge paths.
      return result as ReturnType<RebuildFn>;
    },
  };
});

vi.mock(import("@cj/restore/verified-reduction.js"), async (importOriginal) => {
  const actual = await importOriginal();

  return {
    ...actual,
    reduceVerified: async (...args: Parameters<ReduceFn>) => {
      if (!reduceOverride.current) {
        return actual.reduceVerified(...args);
      }

      const result = reduceOverride.current(...args);
      // SAFETY: the fixture result supplies the code / changed / audit fields
      // consumed by restore's reduction merge path.
      return result as Awaited<ReturnType<ReduceFn>>;
    },
  };
});

const { fuzzDecision } = await import("@cj/restore/model/adjudication.js");
const { restoreProgram } = await import("cj");

type RestoreResult = Awaited<ReturnType<typeof restoreProgram>>;
type RestoreAudit = RestoreResult["audit"];

function adjudicationOf(audit: RestoreAudit) {
  if (!("adjudication" in audit) || audit.adjudication === undefined) {
    throw new Error("restore audit is missing adjudication");
  }

  return audit.adjudication;
}

function reductionOf(audit: RestoreAudit) {
  if (!("reduction" in audit)) {
    throw new Error("restore audit is missing reduction");
  }

  return audit.reduction;
}

function isJsonObject(value: JsonSerializable): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 序列化裁决条目中本文件读取的字段。 */
interface DecisionLike {
  pass: string;
  check: string;
  verdict: string;
  code: string | null;
  evidenceHash?: string;
}

function isDecisionLike(
  value: JsonSerializable
): value is JsonObject & DecisionLike {
  if (!isJsonObject(value)) {
    return false;
  }

  return (
    typeof value.pass === "string" &&
    typeof value.check === "string" &&
    typeof value.verdict === "string"
  );
}

/** `DecisionAudit.decisions` 是序列化后的裁决条目；夹具逐字段保留。 */
function decisionEntries(audit: DecisionAudit) {
  return (audit.decisions ?? []).filter(isDecisionLike);
}

afterEach(() => {
  fuzzResult.current = null;
  rebuildOverride.current = null;
  reduceOverride.current = null;
});

function makeDecision(overrides: Partial<DecisionInput> = {}) {
  const decision: DecisionInput = {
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

  return decision;
}

interface SyntheticRebuildOptions {
  status?: string;
  decisions?: readonly DecisionInput[];
  audit?: Omit<SyntheticRebuildAudit, "status">;
}

function rebuildResult(
  code: string,
  {
    status = "verified",
    decisions = [],
    audit = {},
  }: SyntheticRebuildOptions = {}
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

    if (decision === null) {
      throw new Error("expected a fuzz decision");
    }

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

    if (!first || !again || !other) {
      throw new Error("expected deterministic fuzz decisions");
    }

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
    // SAFETY: `__forceContractFailure` is the restore test hook (clean-spec
    // §5 S5); it exists at runtime but is intentionally absent from the public
    // `RestoreOptions` type.
    const result = await restoreProgram(code, {
      __forceContractFailure: "moduleLinkage",
    } as RestoreOptions & { __forceContractFailure?: string });
    const adjudication = adjudicationOf(result.audit);

    expect(result.audit.status).toBe("reverted");
    expect(result.audit.rejection?.check).toBe("moduleLinkage");
    expect(result.code).toBe(code);
    expect(adjudication).toMatchObject({
      schemaVersion: 1,
      summary: {
        conflicts: 0,
        suppressed: 0,
        truncated: false,
      },
    });
    expect(adjudication.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(adjudication).not.toHaveProperty("decisions");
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

    const audit = adjudicationOf(result.audit);

    expect(audit.summary.reject).toBeGreaterThanOrEqual(1);
    expect(audit.summary.total).toBe(
      audit.summary.accept + audit.summary.reject + audit.summary.defer
    );

    const fuzz = decisionEntries(audit).find(
      (entry) => entry.check === "fuzz-differential"
    );

    if (!fuzz) {
      throw new Error("expected a fuzz decision entry");
    }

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

    expect(adjudicationOf(summary.audit)).not.toHaveProperty("decisions");
    expect(adjudicationOf(full.audit)).toHaveProperty("decisions");
    expect(adjudicationOf(full.audit).hash).toBe(
      adjudicationOf(summary.audit).hash
    );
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
    const adjudication = adjudicationOf(result.audit);

    expect(result.audit.status).toBe("verified");
    expect(adjudication.summary).toMatchObject({
      total: 1,
      accept: 1,
      reject: 0,
      defer: 0,
    });
    expect(adjudication.decisions).toHaveLength(1);
    expect(adjudication.decisions?.[0]).toMatchObject({
      verdict: "accept",
      check: "effect-none",
    });
  });

  it("merges decisions that verified reduction records into options.decisions", async () => {
    const code = "(function () { return 1; })();";
    reduceOverride.current = (source, reductionOptions) => {
      if (!reductionOptions?.decisions) {
        throw new Error("expected reduction decision log");
      }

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
    expect(reductionOf(result.audit)).toMatchObject({ status: "unchanged" });

    const reduction = decisionEntries(adjudicationOf(result.audit)).find(
      (entry) => entry.pass === "verifiedReduction"
    );

    expect(reduction).toMatchObject({
      check: "equivalence",
      verdict: "accept",
    });
  });

  it("fails closed when the reduction phase throws", async () => {
    const code = "(function () { var unused; return 7; })();";
    reduceOverride.current = () => {
      throw new Error("reduction blew up");
    };

    const result = await restoreProgram(code, { reduce: true, replays: 2 });

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(code);
    expect(result.audit.rejection).toMatchObject({
      code: "reduction-failed",
      check: "reduction",
      message: "reduction blew up",
    });
    expect(reductionOf(result.audit)).toMatchObject({
      status: "failed",
      error: { name: "Error", message: "reduction blew up" },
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
    const adjudication = adjudicationOf(result.audit);
    const rebuild = result.audit.rebuild;

    if (!rebuild) {
      throw new Error("expected a rebuild audit");
    }

    expect(adjudication.hash).not.toBe("sha256:stale");
    expect(adjudication.summary.total).toBe(1);
    // rebuild 自己的聚合只保留在嵌套审计里，不能覆盖顶层的最终结果。
    expect(rebuild.adjudication?.hash).toBe("sha256:stale");
  });

  it("keeps the adjudication hash stable across identical runs", async () => {
    const code = "var a = 1;";
    rebuildOverride.current = () =>
      rebuildResult(code, {
        decisions: [makeDecision({ verdict: "accept" })],
      });

    const first = await restoreProgram(code);
    const second = await restoreProgram(code);
    const firstAdjudication = adjudicationOf(first.audit);
    const secondAdjudication = adjudicationOf(second.audit);

    expect(firstAdjudication.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(secondAdjudication.hash).toBe(firstAdjudication.hash);
  });
});
