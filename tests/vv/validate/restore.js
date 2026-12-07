import { restoreProgram } from "../../../src/restore/index.js";
import {
  DIFFERENTIAL_ONLY_CASES,
  SEMANTIC_CASES,
} from "../../rebuild/fixtures.js";
import { truncate } from "../harness/stable.js";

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
export const restoreLane = {
  id: "validate/restore",
  label: "封闭运行时等价验证",
  category: "validate",
  async run(ctx) {
    const findings = [];
    const checks = [];
    let quickjsExecutions = 0;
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

    async function verifyCase(id, code, options) {
      let result;

      try {
        result = await restoreProgram(code, options);
      } catch (error) {
        checks.push({
          id,
          kind: "restore",
          status: "fail",
          error: truncate(error?.message ?? String(error), 1000),
        });
        findings.push({
          severity: "error",
          code: "restore-error",
          file: id,
          message: truncate(error?.message ?? String(error), 1000),
        });

        return;
      }

      if (result.audit.runtime?.runtime === "quickjs") {
        quickjsExecutions += 1;
      }

      const equivalent =
        result.audit.equivalence.status === "equivalent" ||
        result.audit.equivalence.reason === "no-candidate-changes";

      const verified = result.audit.status === "verified";

      const runtimeOk =
        result.audit.runtime?.runtime === "quickjs" ||
        result.audit.equivalence.reason === "no-candidate-changes";

      checks.push({
        id,
        kind: "restore",
        status: verified && equivalent && runtimeOk ? "pass" : "fail",
        expected: "verified/equivalent/quickjs",
        actual: `${result.audit.status}/${result.audit.equivalence.status}/${
          result.audit.runtime?.runtime ?? "none"
        }`,
        outputHash: result.audit.outputHash,
        seed: result.audit.runtime?.seed ?? null,
        replays: result.audit.equivalence.replays ?? 0,
        transforms: result.audit.rebuild?.transforms ?? null,
      });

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
          message: `封闭运行时判定为 ${result.audit.equivalence.status}`,
          evidence: {
            original: result.audit.equivalence.original?.fingerprints ?? null,
            restored: result.audit.equivalence.restored?.fingerprints ?? null,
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
    }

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
