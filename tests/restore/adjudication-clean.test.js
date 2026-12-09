import { afterEach, describe, expect, it, vi } from "vitest";

import { sha256 } from "../../src/engine/hash.js";
import { cleanBundle } from "../../src/restore/clean.js";
import { restoreProgram } from "../../src/restore/index.js";
import {
  createDecisionLog,
  recordDecision,
  toAudit,
} from "../../src/restore/model/decision.js";

/**
 * clean 的 revert / lint 失败路径会丢弃候选输出：裁决必须保留，且 hash 要
 * 按最终（原始）输出重新绑定，而不是继续绑定被丢弃的候选 outputHash。
 */
const lintState = vi.hoisted(() => ({ fail: false }));

vi.mock(import("../../src/utils/output-lint.js"), async (importOriginal) => {
  const actual = await importOriginal();

  return {
    ...actual,
    lintCleanOutput: (...args) =>
      lintState.fail ? failingLint() : actual.lintCleanOutput(...args),
  };
});

function failingLint() {
  return {
    status: "fail",
    tool: "oxlint",
    version: null,
    profile: "mock",
    configHash: null,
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
}

const INPUT = "(function () { var unused; 0; return 7; })();";

afterEach(() => {
  lintState.fail = false;
});

function expectedAdjudication(restoreResult, { inputHash, outputHash }) {
  return toAudit(restoreResult.decisionLog, {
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
function recomputedAdjudication(result, restore, { inputHash, outputHash }) {
  const log = createDecisionLog();

  for (const decision of result.audit.adjudication.decisions) {
    recordDecision(log, decision);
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
    expect(result.audit.adjudication.decisions.length).toBeGreaterThan(0);
    expect(result.audit.adjudication.summary.total).toBeGreaterThan(0);
    expect(result.audit.adjudication).toEqual(
      expectedAdjudication(restore, {
        inputHash,
        outputHash: inputHash,
      })
    );
    expect(result.audit.adjudication.hash).not.toBe(
      restore.audit.adjudication.hash
    );
  });
});

describe("clean adjudication · sandbox revert paths", () => {
  it("keeps decisions when restore does not verify", async () => {
    const result = await cleanBundle(INPUT, {
      sandbox: true,
      adjudication: "full",
      replays: 2,
      sandboxOptions: { timeoutMs: 500 },
      __forceContractFailure: "moduleLinkage",
    });
    const restore = await restoreProgram(INPUT, {
      adjudication: "full",
      replays: 2,
      __forceContractFailure: "moduleLinkage",
    });
    const inputHash = sha256(INPUT);

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(INPUT);
    expect(result.audit.outputHash).toBe(inputHash);
    expect(result.audit.adjudication.decisions.length).toBeGreaterThan(0);
    expect(result.audit.adjudication).toEqual(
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
    expect(result.audit.adjudication.decisions.length).toBeGreaterThan(0);
    expect(result.audit.adjudication).toEqual(
      recomputedAdjudication(result, restore, {
        inputHash,
        outputHash: inputHash,
      })
    );
  });
});
