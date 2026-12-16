import { restoreProgram } from "@cj/restore";
import type { RestoreOptions } from "@cj/restore/restore.js";

import {
  DIFFERENTIAL_ONLY_CASES,
  SEMANTIC_CASES,
} from "../../rebuild/fixtures.js";
import { truncate } from "../harness/stable.js";
import { messageOf } from "../lanes.js";
import type { LaneFinding } from "../lanes.js";
import type { StageContext } from "../stages/helpers.js";
import {
  createAdjudicationChecks,
  adjudicationHashOf,
} from "./adjudication.js";

/**
 * 封闭运行时等价验证。
 *
 * 对固定对抗矩阵与仓库语料执行 `restoreProgram()`：
 * - 重建必须 `verified`（静态契约 / 幂等 / 收敛）；
 * - 封闭运行时（quickjs，固定 seed 与虚拟时钟）中两侧必须 `equivalent`；
 * - 重放稳定性由 `equivalence.status` 隐含要求（两侧各自 replays 次一致）。
 *
 * 语义上不可执行的 case（sandbox / decodeStrings / module）显式跳过，
 * 而不是静默通过。
 */
type RestoreOutcome = Awaited<ReturnType<typeof restoreProgram>>;
type RestoreAudit = RestoreOutcome["audit"];

const isObject: <T>(value: T) => value is T & object = (value) =>
  value !== null && typeof value === "object";

function equivalenceStatusOf(audit: RestoreAudit) {
  const equivalence = Reflect.get(audit, "equivalence");
  const status = isObject(equivalence)
    ? Reflect.get(equivalence, "status")
    : undefined;

  return typeof status === "string" ? status : undefined;
}

function equivalenceReplaysOf(audit: RestoreAudit) {
  const equivalence = Reflect.get(audit, "equivalence");
  const replays = isObject(equivalence)
    ? Reflect.get(equivalence, "replays")
    : undefined;

  return typeof replays === "number" ? replays : 0;
}

function equivalenceReasonOf(audit: RestoreAudit) {
  const equivalence = Reflect.get(audit, "equivalence");
  const reason = isObject(equivalence)
    ? Reflect.get(equivalence, "reason")
    : undefined;

  return typeof reason === "string" ? reason : undefined;
}

function fingerprintsOf(audit: RestoreAudit, side: "original" | "restored") {
  const equivalence = Reflect.get(audit, "equivalence");
  const replay = isObject(equivalence)
    ? Reflect.get(equivalence, side)
    : undefined;
  const fingerprints = isObject(replay)
    ? Reflect.get(replay, "fingerprints")
    : undefined;

  return Array.isArray(fingerprints) ? fingerprints : null;
}

/** restore lane 的逐检查结果。 */
export interface RestoreCheck {
  id: string;
  kind: string;
  status: string;
  reason?: string;
  error?: string;
  expected?: string;
  actual?: string;
  outputHash?: string;
  seed?: number | null;
  replays?: number;
  transforms?: unknown;
}

export const restoreLane = {
  id: "validate/restore",
  label: "封闭运行时等价验证",
  category: "validate",
  async run(ctx: StageContext) {
    const findings: LaneFinding[] = [];
    const checks: RestoreCheck[] = [];
    let quickjsExecutions = 0;
    const evidence = createAdjudicationChecks("restore", checks, findings);
    const timeoutMs = ctx.config.execute.timeoutMs ?? 1000;
    // 与 CLI 默认一致：真实 bundle 会调度长延迟定时器；1s 虚拟窗口之外的
    // pending 会让等价性正确地 fail closed 为 inconclusive。
    const limits = { timeoutMs, maxTimerHorizonMs: 600_000 };

    const fixtures = [...SEMANTIC_CASES, ...DIFFERENTIAL_ONLY_CASES];

    for (const testCase of fixtures) {
      await verifyCase(`fixture:${testCase.id}`, testCase.code, {
        replays: 2,
        limits,
      });
    }

    for (const testCase of ctx.cases) {
      if (testCase.options?.sandbox || testCase.options?.decodeStrings) {
        checks.push({
          id: `corpus:${testCase.id}`,
          kind: "restore",
          status: "skip",
          reason: "semantics-changing-option",
        });
        continue;
      }

      if ((testCase.options?.sourceType ?? "unambiguous") === "module") {
        checks.push({
          id: `corpus:${testCase.id}`,
          kind: "restore",
          status: "skip",
          reason: "module-source-not-executable",
        });
        continue;
      }

      await verifyCase(`corpus:${testCase.id}`, testCase.code, {
        ...testCase.options,
        replays: 2,
        limits,
      });
    }

    async function verifyCase(
      id: string,
      code: string,
      options: RestoreOptions
    ) {
      let result: RestoreOutcome;

      try {
        result = await restoreProgram(code, options);
      } catch (error) {
        checks.push({
          id,
          kind: "restore",
          status: "fail",
          error: truncate(messageOf(error), 1000),
        });
        findings.push({
          severity: "error",
          code: "restore-error",
          file: id,
          message: truncate(messageOf(error), 1000),
        });

        return;
      }

      if (result.audit.runtime?.runtime === "quickjs") {
        quickjsExecutions += 1;
      }

      const equivalenceStatus = equivalenceStatusOf(result.audit);
      const noCandidateChanges =
        equivalenceStatus === "skipped" &&
        equivalenceReasonOf(result.audit) === "no-candidate-changes";
      const equivalent =
        equivalenceStatus === "equivalent" || noCandidateChanges;
      const verified = result.audit.status === "verified";
      const runtimeOk =
        result.audit.runtime?.runtime === "quickjs" || noCandidateChanges;
      const replays = equivalenceReplaysOf(result.audit);
      const replaysOk = noCandidateChanges || replays >= 2;

      checks.push({
        id,
        kind: "restore",
        status:
          verified && equivalent && runtimeOk && replaysOk ? "pass" : "fail",
        expected: "verified/equivalent/quickjs",
        actual: `${result.audit.status}/${equivalenceStatus ?? "missing"}/${
          result.audit.runtime?.runtime ?? "none"
        }`,
        outputHash: result.audit.outputHash,
        seed: result.audit.runtime?.seed ?? null,
        replays,
        transforms: result.audit.rebuild?.transforms ?? null,
      });

      evidence.checkCase(id, result, options.adjudication);

      if (!verified) {
        findings.push({
          severity: "error",
          code: "restore-not-verified",
          file: id,
          message: `还原状态为 ${result.audit.status}`,
          evidence: { rejection: result.audit.rejection },
        });
      }

      if (!equivalent) {
        findings.push({
          severity: "error",
          code: "restore-not-equivalent",
          file: id,
          message: `封闭运行时判定为 ${equivalenceStatus ?? "missing"}`,
          evidence: {
            original: fingerprintsOf(result.audit, "original"),
            restored: fingerprintsOf(result.audit, "restored"),
          },
        });
      }

      if (!runtimeOk) {
        findings.push({
          severity: "error",
          code: "restore-runtime-not-quickjs",
          file: id,
          message: "封闭运行时未使用 quickjs",
        });
      }

      if (!replaysOk) {
        findings.push({
          severity: "error",
          code: "restore-insufficient-replays",
          file: id,
          message: `封闭运行时重放次数 ${replays} 低于最低要求 2`,
        });
      }
    }

    /**
     * 独立验证裁决证据契约：summary / full 形状、模式一致性、三次运行
     * 确定性与 binding。使用固定小 fixture，不参与等价结论。
     */
    async function validateAdjudicationEvidence() {
      const id = "adjudication/fixture";
      const options = { replays: 2, limits };
      const code = "(function () { 0; return 0x10 * 2; })();";
      const other = "(function () { 1; return 0x10 * 2; })();";
      const runs: RestoreOutcome[] = [];

      for (let index = 0; index < 3; index++) {
        runs.push(
          await restoreProgram(code, { ...options, adjudication: "full" })
        );
      }

      const summaryRun = await restoreProgram(code, {
        ...options,
        adjudication: "summary",
      });
      evidence.checkRuns(id, runs, summaryRun);

      const otherRun = await restoreProgram(other, {
        ...options,
        adjudication: "summary",
      });
      const configRun = await restoreProgram(code, {
        ...options,
        limits: { ...limits, timeoutMs: (limits.timeoutMs ?? 1000) + 1 },
        adjudication: "summary",
      });
      const bound =
        adjudicationHashOf(otherRun) !== adjudicationHashOf(summaryRun);
      const configBound =
        adjudicationHashOf(configRun) !== adjudicationHashOf(summaryRun);

      checks.push({
        id: `${id}/binding`,
        kind: "adjudication",
        status: bound && configBound ? "pass" : "fail",
      });

      if (!bound) {
        findings.push({
          severity: "error",
          code: "restore-adjudication-binding",
          file: id,
          message: "不同输入的 adjudication hash 未变化",
        });
      }

      if (!configBound) {
        findings.push({
          severity: "error",
          code: "restore-adjudication-config-binding",
          file: id,
          message: "不同运行时配置的 adjudication hash 未变化",
        });
      }

      // pass 级 reject 不等于全局失败：verified 结果可以携带局部拒绝。
      const local = await restoreProgram("var top = 1; top;", {
        ...options,
        adjudication: "summary",
      });
      evidence.checkLocalReject(id, local);
    }

    await validateAdjudicationEvidence();

    // 全部 case 都“无变化”时，restore 从不执行 quickjs；这不能算验证通过。
    if (quickjsExecutions === 0) {
      findings.push({
        severity: "error",
        code: "restore-no-executions",
        message: "validate/restore 没有执行任何 quickjs 等价验证",
      });
    }

    const executed = checks.filter((check) => check.status !== "skip");
    const passed = executed.filter((check) => check.status === "pass").length;

    return {
      status: findings.length > 0 ? "fail" : "pass",
      summary: {
        fixtures: fixtures.length,
        corpusCases: ctx.cases.length,
        cases: executed.length,
        passed,
        failed: executed.length - passed,
        skipped: checks.length - executed.length,
        quickjsExecutions,
        seed: executed[0]?.seed ?? null,
      },
      checks,
      findings,
    };
  },
};
