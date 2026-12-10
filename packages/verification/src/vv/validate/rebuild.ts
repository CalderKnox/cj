import { rebuildBundle } from "@cj/restore/rebuild.js";

import {
  DIFFERENTIAL_ONLY_CASES,
  SEMANTIC_CASES,
} from "../../rebuild/fixtures.js";
import { execute } from "../harness/execute.js";
import { truncate } from "../harness/stable.js";
import type { LaneFinding } from "../lanes.js";
import type { StageContext } from "../stages/helpers.js";
import {
  adjudicationFindings,
  adjudicationFingerprint,
  adjudicationModeFindings,
} from "./adjudication.js";

/**
 * 无副作用重建验证。
 *
 * 对固定的对抗矩阵 + 仓库语料执行 `rebuildBundle()`，逐项检查：
 * - 静态契约（directives / moduleLinkage / programBindings）全部 pass；
 * - 输出可解析、幂等、确定性；
 * - 可执行 case 的差分指纹与输入完全一致；
 * - 不可执行 case 被显式标注为 unverified，而不是静默通过。
 *
 * 该 lane 把“重建工具本身”的证据放进仓库级 V&V 链，与 formal /
 * simulation / engine 等 lane 并列。
 */
type RebuildOutcome = ReturnType<typeof rebuildBundle>;
type RebuildOptions = NonNullable<Parameters<typeof rebuildBundle>[1]>;
type RebuildAudit = RebuildOutcome["audit"];

const isObject: <T>(value: T) => value is T & object = (value) =>
  value !== null && typeof value === "object";

function adjudicationOf(audit: RebuildAudit) {
  return Reflect.get(audit, "adjudication");
}

function adjudicationHashOf(audit: RebuildAudit) {
  return adjudicationFingerprint(adjudicationOf(audit)).hash;
}

function summaryRejectOf(audit: RebuildAudit) {
  const adjudication = adjudicationOf(audit);
  const summary = isObject(adjudication)
    ? Reflect.get(adjudication, "summary")
    : undefined;
  const reject = isObject(summary) ? Reflect.get(summary, "reject") : undefined;

  return typeof reject === "number" ? reject : 0;
}

function messageOf<T>(error: T) {
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = error.message;

    if (message !== undefined && message !== null) {
      return String(message);
    }
  }

  return String(error);
}

/** rebuild lane 的逐检查结果。 */
export interface RebuildCheck {
  id: string;
  kind: string;
  status: string;
  reason?: string;
  error?: string;
  expected?: string;
  actual?: string;
  outputHash?: string;
  contract?: unknown;
  transforms?: unknown;
  refusals?: number;
}

export const rebuildLane = {
  id: "validate/rebuild",
  label: "无副作用重建验证",
  category: "validate",
  async run(ctx: StageContext) {
    const findings: LaneFinding[] = [];
    const checks: RebuildCheck[] = [];
    const timeoutMs = ctx.config.execute.timeoutMs ?? 1000;

    const fixtures = [...SEMANTIC_CASES, ...DIFFERENTIAL_ONLY_CASES];
    const fixtureIds = new Set<string>();

    for (const testCase of fixtures) {
      fixtureIds.add(`fixture:${testCase.id}`);
      await validateCase({
        id: `fixture:${testCase.id}`,
        code: testCase.code,
        options: {},
        differential: true,
      });
    }

    for (const testCase of ctx.cases) {
      if (testCase.options?.sandbox || testCase.options?.decodeStrings) {
        checks.push({
          id: `corpus:${testCase.id}`,
          kind: "rebuild",
          status: "skip",
          reason: "semantics-changing-option",
        });
        continue;
      }

      await validateCase({
        id: `corpus:${testCase.id}`,
        code: testCase.code,
        options: testCase.options ?? {},
        differential:
          testCase.capabilities?.differential !== false &&
          (testCase.options?.sourceType ?? "unambiguous") !== "module",
      });
    }

    async function validateCase({
      id,
      code,
      options,
      differential,
    }: {
      id: string;
      code: string;
      options: RebuildOptions;
      differential: boolean;
    }) {
      let result: RebuildOutcome;

      try {
        result = rebuildBundle(code, options);
      } catch (error) {
        checks.push({
          id,
          kind: "rebuild",
          status: "fail",
          error: truncate(messageOf(error), 1000),
        });
        findings.push({
          severity: "error",
          code: "rebuild-error",
          file: id,
          message: truncate(messageOf(error), 1000),
        });

        return;
      }

      const contractOk = Object.values(result.audit.contract).every(
        (value) => value === "pass"
      );

      const adjudicationMode =
        options.adjudication === "full" ? "full" : "summary";
      const adjudicationIssues = adjudicationFindings(
        result.audit.adjudication,
        { id: `${id}/adjudication`, mode: adjudicationMode }
      );

      checks.push({
        id: `${id}/adjudication`,
        kind: "adjudication",
        status: adjudicationIssues.length === 0 ? "pass" : "fail",
      });
      findings.push(...adjudicationIssues);

      checks.push({
        id,
        kind: "rebuild",
        status: result.audit.status === "verified" ? "pass" : "fail",
        expected: "verified",
        actual: result.audit.status,
        outputHash: result.audit.outputHash,
        contract: result.audit.contract,
        transforms: result.audit.transforms,
        refusals: result.audit.refusals.length,
      });

      if (result.audit.status !== "verified") {
        findings.push({
          severity: "error",
          code: "rebuild-not-verified",
          file: id,
          message: `重建状态为 ${result.audit.status}`,
          evidence: { rejection: result.audit.rejection },
        });

        return;
      }

      if (!contractOk) {
        findings.push({
          severity: "error",
          code: "rebuild-contract-failed",
          file: id,
          message: "静态契约未全部通过",
          evidence: { contract: result.audit.contract },
        });
      }

      const again = rebuildBundle(code, options);

      const deterministic =
        again.code === result.code &&
        again.audit.outputHash === result.audit.outputHash;

      checks.push({
        id: `${id}/deterministic`,
        kind: "determinism",
        status: deterministic ? "pass" : "fail",
        expected: result.audit.outputHash,
        actual: again.audit.outputHash,
      });

      if (!deterministic) {
        findings.push({
          severity: "error",
          code: "rebuild-nondeterministic",
          file: id,
          message: "两次重建的输出不一致",
        });
      }

      const twice = rebuildBundle(result.code, options);
      const idempotent = twice.code === result.code;
      checks.push({
        id: `${id}/idempotent`,
        kind: "idempotent",
        status: idempotent ? "pass" : "fail",
        expected: result.audit.outputHash,
        actual: twice.audit.outputHash,
      });

      if (!idempotent) {
        findings.push({
          severity: "error",
          code: "rebuild-not-idempotent",
          file: id,
          message: "对重建输出再次重建会继续改变代码",
        });
      }

      if (!differential) {
        checks.push({
          id: `${id}/differential`,
          kind: "differential",
          status: "skip",
          reason: "not-executable-in-vm",
        });

        return;
      }

      const original = execute(code, { timeoutMs });
      const rebuilt = execute(result.code, { timeoutMs });
      const comparable = !original.truncated && !rebuilt.truncated;

      const matched =
        comparable && original.fingerprint === rebuilt.fingerprint;

      checks.push({
        id: `${id}/differential`,
        kind: "differential",
        status: matched ? "pass" : comparable ? "fail" : "skip",
        expected: original.fingerprint,
        actual: rebuilt.fingerprint,
        ...(comparable ? {} : { reason: "truncated-result" }),
      });

      if (!matched) {
        findings.push({
          severity: "error",
          code: comparable
            ? "rebuild-behavior-mismatch"
            : "rebuild-behavior-inconclusive",
          file: id,
          message: comparable
            ? "重建前后的行为指纹不一致"
            : "行为指纹被截断，无法证明等价",
          evidence: {
            original: truncate(JSON.stringify(original), 1000),
            rebuilt: truncate(JSON.stringify(rebuilt), 1000),
          },
        });
      }
    }

    validateAdjudicationEvidence();

    /**
     * 独立验证 rebuild 聚合：summary / full 形状、off、确定性、binding 与
     * 局部 reject 语义。使用固定小 fixture，不改变重建结论。
     */
    function validateAdjudicationEvidence() {
      const id = "adjudication/rebuild";
      const code = "(function () { 0; return 1; })();";
      const other = "(function () { 1; return 1; })();";
      const runs = Array.from({ length: 3 }, () =>
        rebuildBundle(code, { adjudication: "full" })
      );
      const firstRun = runs[0];

      if (!firstRun) {
        throw new Error("adjudication fixture produced no runs");
      }

      const full = adjudicationOf(firstRun.audit);
      const fullIssues = adjudicationFindings(full, { id, mode: "full" });
      const fingerprints = runs.map((run) =>
        adjudicationFingerprint(adjudicationOf(run.audit))
      );
      const base = fingerprints[0];
      const second = fingerprints[1];
      const third = fingerprints[2];
      const deterministic =
        base !== undefined &&
        second !== undefined &&
        third !== undefined &&
        second.hash === base.hash &&
        third.hash === base.hash &&
        JSON.stringify(second.anchors) === JSON.stringify(base.anchors) &&
        JSON.stringify(second.summary) === JSON.stringify(base.summary);

      checks.push({
        id: `${id}/full`,
        kind: "adjudication",
        status: fullIssues.length === 0 ? "pass" : "fail",
      });
      findings.push(...fullIssues);

      checks.push({
        id: `${id}/deterministic`,
        kind: "adjudication",
        status: deterministic ? "pass" : "fail",
      });

      if (!deterministic) {
        findings.push({
          severity: "error",
          code: "rebuild-adjudication-nondeterministic",
          file: id,
          message:
            "三次 rebuild 的 adjudication hash / summary / anchors 不一致",
        });
      }

      const summary = rebuildBundle(code, { adjudication: "summary" });
      const summaryIssues = adjudicationFindings(
        adjudicationOf(summary.audit),
        {
          id: `${id}/summary`,
          mode: "summary",
        }
      );
      const modeIssues = adjudicationModeFindings(
        adjudicationOf(summary.audit),
        full,
        `${id}/mode`
      );

      checks.push({
        id: `${id}/mode`,
        kind: "adjudication",
        status:
          summaryIssues.length + modeIssues.length === 0 ? "pass" : "fail",
      });
      findings.push(...summaryIssues, ...modeIssues);

      const off = rebuildBundle(code, { adjudication: "off" });
      const offOk = !("adjudication" in off.audit);

      checks.push({
        id: `${id}/off`,
        kind: "adjudication",
        status: offOk ? "pass" : "fail",
      });

      if (!offOk) {
        findings.push({
          severity: "error",
          code: "rebuild-adjudication-off",
          file: id,
          message: "adjudication: off 仍然输出了 audit.adjudication",
        });
      }

      const otherRun = rebuildBundle(other, { adjudication: "summary" });
      const scriptRun = rebuildBundle(code, {
        adjudication: "summary",
        sourceType: "script",
      });
      const bindingOk =
        adjudicationHashOf(otherRun.audit) !==
          adjudicationHashOf(summary.audit) &&
        adjudicationHashOf(scriptRun.audit) !==
          adjudicationHashOf(summary.audit);

      checks.push({
        id: `${id}/binding`,
        kind: "adjudication",
        status: bindingOk ? "pass" : "fail",
      });

      if (!bindingOk) {
        findings.push({
          severity: "error",
          code: "rebuild-adjudication-binding",
          file: id,
          message: "inputHash / sourceType 变化未改变 adjudication hash",
        });
      }

      // pass 级 reject 不等于全局失败：verified 结果可以携带局部拒绝。
      const local = rebuildBundle("var top = 1; top;");
      const localOk =
        local.audit.status === "verified" &&
        local.audit.rejection === null &&
        summaryRejectOf(local.audit) > 0;

      checks.push({
        id: `${id}/local-reject`,
        kind: "adjudication",
        status: localOk ? "pass" : "fail",
      });

      if (!localOk) {
        findings.push({
          severity: "error",
          code: "rebuild-adjudication-local-reject",
          file: id,
          message: "verified 结果的 pass 级 reject 被当成全局失败",
        });
      }
    }

    const allRebuildChecks = checks.filter((check) => check.kind === "rebuild");

    const executed = allRebuildChecks.filter(
      (check) => check.status !== "skip"
    );

    const passed = executed.filter((check) => check.status === "pass").length;

    const differentialChecks = checks.filter(
      (check) => check.kind === "differential" && check.status !== "skip"
    );

    return {
      status: findings.length > 0 ? "fail" : "pass",
      summary: {
        fixtures: fixtureIds.size,
        corpusCases: ctx.cases.length,
        cases: executed.length,
        passed,
        failed: executed.length - passed,
        skipped: allRebuildChecks.length - executed.length,
        differential: differentialChecks.length,
        differentialPassed: differentialChecks.filter(
          (check) => check.status === "pass"
        ).length,
      },
      checks,
      findings,
    };
  },
};
