import { sha256 } from "@cj/engine/hash.js";
import type { JsonObject, JsonSerializable } from "@cj/engine/hash.js";
import { restoreProgram } from "@cj/restore";
import { cleanBundle } from "@cj/restore/clean.js";
import type { CleanOptions } from "@cj/restore/clean.js";
import {
  createDecisionLog,
  recordDecision,
  toAudit,
} from "@cj/restore/model/decision.js";
import type {
  DecisionLog,
  DecisionVerdict,
} from "@cj/restore/model/decision.js";
import type { lintCleanOutput } from "@cj/restore/output-lint.js";
import type { RestoreOptions } from "@cj/restore/restore.js";
import { afterEach, describe, expect, it, vi } from "vitest";

type CleanResult = Awaited<ReturnType<typeof cleanBundle>>;
type RestoreResult = Awaited<ReturnType<typeof restoreProgram>>;
type LintRunResult = ReturnType<typeof lintCleanOutput>;

/**
 * clean 的 revert / lint 失败路径会丢弃候选输出：裁决必须保留，且 hash 要
 * 按最终（原始）输出重新绑定，而不是继续绑定被丢弃的候选 outputHash。
 */
const lintState = vi.hoisted(() => ({ fail: false }));

vi.mock(import("@cj/restore/output-lint.js"), async (importOriginal) => {
  const actual = await importOriginal();

  return {
    ...actual,
    lintCleanOutput: (...args: Parameters<typeof actual.lintCleanOutput>) =>
      lintState.fail ? failingLint() : actual.lintCleanOutput(...args),
  };
});

const FAIL_LINT_OUTPUT: LintRunResult = {
  status: "fail",
  tool: "oxlint",
  version: null,
  profile: "mock",
  profileArgs: [],
  // SAFETY: this mocked gate never runs, so the real fail path leaves
  // configHash null even though the declared result type says string.
  configHash: null as never,
  diagnostics: [],
  inputDiagnostics: [],
  inherited: [],
  allowedResidue: [],
  introduced: [{ code: "eslint(no-unused-vars)", severity: "error" }],
  residueOverLimit: [],
  residueLimit: null,
  inputReportMissing: false,
  error: null,
};

function failingLint() {
  return FAIL_LINT_OUTPUT;
}

const INPUT = "(function () { var unused; 0; return 7; })();";

afterEach(() => {
  lintState.fail = false;
});

function withCleanFailure(
  options: CleanOptions & { __forceContractFailure?: string }
) {
  return options;
}

function withRestoreFailure(
  options: RestoreOptions & { __forceContractFailure?: string }
) {
  return options;
}

function requireAdjudication(result: CleanResult) {
  const audit = result.audit;

  if (!("adjudication" in audit) || audit.adjudication === undefined) {
    throw new Error("expected clean audit to carry adjudication");
  }

  return audit.adjudication;
}

function decisionLogOf(result: RestoreResult) {
  // SAFETY: restoreProgram attaches the in-memory decision log as a
  // non-enumerable `decisionLog` property omitted from the public type.
  const { decisionLog } = result as RestoreResult & {
    readonly decisionLog?: DecisionLog;
  };

  if (decisionLog === undefined) {
    throw new Error("expected restore decision log");
  }

  return decisionLog;
}

function restoreAdjudication(result: RestoreResult) {
  const audit = result.audit;

  if (!("adjudication" in audit) || audit.adjudication === undefined) {
    throw new Error("expected restore audit to carry adjudication");
  }

  return audit.adjudication;
}

function decisionsOf(result: CleanResult) {
  const decisions = requireAdjudication(result).decisions;

  if (decisions === undefined) {
    throw new Error("expected serialized decisions");
  }

  return decisions;
}

function requireRecord(value: JsonSerializable) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("serialized decision must be a JSON object");
  }

  // SAFETY: after excluding primitives, null and arrays, the remaining
  // JsonSerializable member is JsonObject.
  return value as JsonObject;
}

function requireStringField(record: JsonObject, field: string) {
  const value = record[field];

  if (typeof value !== "string") {
    throw new Error(`decision.${field} must be a string`);
  }

  return value;
}

function requireNumberField(record: JsonObject, field: string) {
  const value = record[field];

  if (typeof value !== "number") {
    throw new Error(`decision.${field} must be a number`);
  }

  return value;
}

function optionalStringField(record: JsonObject, field: string) {
  const value = record[field];

  if (value === undefined || value === null || typeof value === "string") {
    return value;
  }

  throw new Error(`decision.${field} must be a string or null`);
}

function optionalPlainStringField(record: JsonObject, field: string) {
  const value = record[field];

  if (value === undefined || typeof value === "string") {
    return value;
  }

  throw new Error(`decision.${field} must be a string`);
}

function optionalNumberField(record: JsonObject, field: string) {
  const value = record[field];

  if (value === undefined || value === null || typeof value === "number") {
    return value;
  }

  throw new Error(`decision.${field} must be a number or null`);
}

function requireVerdictField(record: JsonObject) {
  const value = record.verdict;

  if (value === "accept" || value === "reject" || value === "defer") {
    const verdict: DecisionVerdict = value;

    return verdict;
  }

  throw new Error("decision.verdict must be a known verdict");
}

function optionalObjectField(record: JsonObject, field: string) {
  const value = record[field];

  if (value === undefined) {
    return value;
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`decision.${field} must be a JSON object`);
  }

  // SAFETY: after excluding primitives, null and arrays, the remaining
  // JsonSerializable member is JsonObject.
  return value as JsonObject;
}

function toDecisionInput(value: JsonSerializable) {
  const record = requireRecord(value);

  return {
    pass: requireStringField(record, "pass"),
    kind: requireStringField(record, "kind"),
    nodeType: requireStringField(record, "nodeType"),
    start: optionalNumberField(record, "start"),
    end: optionalNumberField(record, "end"),
    ordinal: requireNumberField(record, "ordinal"),
    path: optionalStringField(record, "path"),
    verdict: requireVerdictField(record),
    check: requireStringField(record, "check"),
    code: optionalStringField(record, "code"),
    evidenceHash: optionalPlainStringField(record, "evidenceHash"),
    evidence: optionalObjectField(record, "evidence"),
    scope: optionalObjectField(record, "scope"),
  };
}

function expectedAdjudication(
  restoreResult: RestoreResult,
  {
    inputHash,
    outputHash,
  }: { readonly inputHash: string; readonly outputHash: string }
) {
  return toAudit(decisionLogOf(restoreResult), {
    full: true,
    binding: {
      inputHash,
      outputHash,
      configHash: restoreResult.audit.runtime?.configHash,
      environmentHash: restoreResult.audit.runtime?.environmentHash,
    },
  });
}

/** 用 clean 结果自身保留的 decisions 重算，验证 hash 可对最终输出复现。 */
function recomputedAdjudication(
  result: CleanResult,
  restore: RestoreResult,
  {
    inputHash,
    outputHash,
  }: { readonly inputHash: string; readonly outputHash: string }
) {
  const log = createDecisionLog();
  const decisions = requireAdjudication(result).decisions;

  if (decisions === undefined) {
    throw new Error("expected serialized decisions for recomputation");
  }

  for (const decision of decisions) {
    // SAFETY: `toAudit({ full: true })` serializes normalized DecisionEntry
    // records, which carry every field `recordDecision()` reads.
    recordDecision(log, toDecisionInput(decision));
  }

  return toAudit(log, {
    full: true,
    binding: {
      inputHash,
      outputHash,
      configHash: restore.audit.runtime?.configHash,
      environmentHash: restore.audit.runtime?.environmentHash,
    },
  });
}

describe("clean adjudication · lint failure rebinding", () => {
  it("keeps decisions and rebinds hash to the original output", async () => {
    lintState.fail = true;

    const result = await cleanBundle(INPUT, {
      adjudication: "full",
      replays: 2,
    });
    const restore = await restoreProgram(INPUT, {
      adjudication: "full",
      replays: 2,
    });
    const inputHash = sha256(INPUT);

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(INPUT);
    expect(result.audit.outputHash).toBe(inputHash);
    expect(decisionsOf(result).length).toBeGreaterThan(0);
    expect(requireAdjudication(result).summary.total).toBeGreaterThan(0);
    expect(requireAdjudication(result)).toEqual(
      expectedAdjudication(restore, {
        inputHash,
        outputHash: inputHash,
      })
    );
    expect(requireAdjudication(result).hash).not.toBe(
      restoreAdjudication(restore).hash
    );
  });
});

describe("clean adjudication · sandbox revert paths", () => {
  it("keeps decisions when restore does not verify", async () => {
    const result = await cleanBundle(
      INPUT,
      withCleanFailure({
        sandbox: true,
        adjudication: "full",
        replays: 2,
        sandboxOptions: { timeoutMs: 500 },
        __forceContractFailure: "moduleLinkage",
      })
    );
    const restore = await restoreProgram(
      INPUT,
      withRestoreFailure({
        adjudication: "full",
        replays: 2,
        __forceContractFailure: "moduleLinkage",
      })
    );
    const inputHash = sha256(INPUT);

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(INPUT);
    expect(result.audit.outputHash).toBe(inputHash);
    expect(decisionsOf(result).length).toBeGreaterThan(0);
    expect(requireAdjudication(result)).toEqual(
      recomputedAdjudication(result, restore, {
        inputHash,
        outputHash: inputHash,
      })
    );
  });

  it("keeps decisions when the sandbox lint gate fails", async () => {
    lintState.fail = true;

    const result = await cleanBundle(INPUT, {
      sandbox: true,
      adjudication: "full",
      replays: 2,
      sandboxOptions: { timeoutMs: 500 },
    });
    const restore = await restoreProgram(INPUT, {
      adjudication: "full",
      replays: 2,
    });
    const inputHash = sha256(INPUT);

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(INPUT);
    expect(decisionsOf(result).length).toBeGreaterThan(0);
    expect(requireAdjudication(result)).toEqual(
      recomputedAdjudication(result, restore, {
        inputHash,
        outputHash: inputHash,
      })
    );
  });
});
