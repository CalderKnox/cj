import { performance } from "node:perf_hooks";

import { outputLintConfigHash } from "@cj/restore/output-lint.js";

import {
  OUTPUT_LINT_ARGS,
  RESIDUE_RULES,
  buildCaseMap,
  classifyDiagnostics,
  createLintWorkspace,
  isUsableLintRun,
  isValidLintReport,
  normalizeResidueLimit,
  resolveLintVersion,
  roundMs,
  runOutputLint,
  toFindings,
  writeTransformOutputs,
} from "../harness/output-lint.js";
import { truncate } from "../harness/stable.js";
import type { CheckContext, CheckLane } from "./shared.js";

/**
 * 输出 lint 检查：对每个 case 的去混淆产物执行 oxlint。
 *
 * 先跑最严格的 `correctness + --deny-warnings`。由于当前语料包含一个真实
 * bundle，其原始源码本身就带有既有诊断，若要求产物“绝对零诊断”，只能
 * 禁用大量真实缺陷规则，反而更弱。因此采用差分门槛：
 *
 * - 同一规则名的诊断，按输入中已有的数量抵扣（输入也触发的视为继承）；
 *   line number 会漂移，故意不参与比较；
 * - 仅 `no-unused-vars` 作为变换残留放行；默认不限，lane 可通过
 *   `check.outputLint.residueLimit` 显式收紧并在证据中记录；
 * - 其余任何产物新引入的诊断都判定失败；
 * - 输入 / 产物任一报告缺失或畸形都 fail-closed。
 *
 * 这样既能在当前语料上全绿，又能拦住 `no-unsafe-finally`、`no-unreachable`
 * 等真实缺陷的回归。profile / version / configHash 写入 lane summary，
 * 随 detect 产物进入 V&V 证据链。
 */
export const outputLintLane = {
  id: "check/output-lint",
  label: "输出 lint 检查",
  category: "check",
  async run(ctx: CheckContext) {
    const started = performance.now();
    const timeoutMs = ctx.config.check.lint.timeoutMs ?? 60_000;

    const residueLimit = normalizeResidueLimit(
      ctx.config.check.outputLint?.residueLimit
    );

    const version = resolveLintVersion(ctx, timeoutMs);

    const evidence = {
      tool: "oxlint",
      version,
      profile: OUTPUT_LINT_ARGS.join(" "),
      profileArgs: [...OUTPUT_LINT_ARGS],
      // 与 harness 的 lintConfigHash 等价：绑定 version / profile / residueLimit。
      configHash: outputLintConfigHash({
        version,
        profileArgs: OUTPUT_LINT_ARGS,
        residueLimit,
      }),
      mode: "differential",
      allowedRules: [...RESIDUE_RULES],
      residueLimit,
    };

    const workspace = createLintWorkspace();

    try {
      const { entries, skipped } = await writeTransformOutputs(ctx, workspace);
      const totalCases = ctx.cases?.length ?? 0;

      if (entries.length === 0) {
        const skippedDetail = skipped
          .slice(0, 20)
          .map((entry) => {
            const message = entry.message
              ? `: ${truncate(entry.message, 200)}`
              : "";

            return `${entry.case} (${entry.reason}${message})`;
          })
          .join("; ");

        return {
          status: "fail",
          summary: {
            ...evidence,
            cases: totalCases,
            linted: 0,
            skipped: skipped.length,
            errors: 0,
            warnings: 0,
            diagnostics: 0,
            inherited: 0,
            allowedResidue: 0,
            residueOverLimit: 0,
            inputDiagnostics: 0,
            inputReportMissing: false,
            error:
              totalCases === 0 ? "no-cases" : "no-lintable-transform-outputs",
            durationMs: roundMs(performance.now() - started),
          },
          findings: [
            {
              severity: "error",
              code:
                totalCases === 0
                  ? "output-lint-no-cases"
                  : "output-lint-no-lintable-outputs",
              message: truncate(
                totalCases === 0
                  ? "output-lint received no corpus cases"
                  : `none of ${totalCases} corpus case(s) produced a lintable transform output (${skipped.length} skipped: ${skippedDetail || "unknown reason"})`,
                4000
              ),
            },
          ],
        };
      }

      const inputRun = runOutputLint(ctx, workspace.inputDir, timeoutMs);
      const outputRun = runOutputLint(ctx, workspace.outputDir, timeoutMs);

      if (!isValidLintReport(outputRun.report)) {
        return {
          status: "fail",
          summary: {
            ...evidence,
            cases: ctx.cases?.length ?? 0,
            linted: entries.length,
            skipped: skipped.length,
            exitCode: outputRun.status,
            inputReportMissing: !isValidLintReport(inputRun.report),
            error: outputRun.error,
            durationMs: roundMs(performance.now() - started),
          },
          findings: [
            {
              severity: "error",
              code: outputRun.error
                ? "output-lint-tool-error"
                : "output-lint-report-missing",
              message: truncate(
                `${outputRun.stdout}\n${outputRun.stderr}`.trim() ||
                  "oxlint produced no usable JSON report for transform outputs",
                4000
              ),
            },
          ],
        };
      }

      if (!isUsableLintRun(outputRun)) {
        return {
          status: "fail",
          summary: {
            ...evidence,
            cases: ctx.cases?.length ?? 0,
            linted: entries.length,
            skipped: skipped.length,
            exitCode: outputRun.status,
            inputReportMissing:
              !isValidLintReport(inputRun.report) || !isUsableLintRun(inputRun),
            error: outputRun.error,
            durationMs: roundMs(performance.now() - started),
          },
          findings: [
            {
              severity: "error",
              code: "output-lint-tool-error",
              message: truncate(
                unusableRunMessage(outputRun, "transform outputs"),
                4000
              ),
            },
          ],
        };
      }

      const inputReportUsable =
        isValidLintReport(inputRun.report) && isUsableLintRun(inputRun);

      if (!inputReportUsable) {
        const inputMessage = isValidLintReport(inputRun.report)
          ? unusableRunMessage(inputRun, "input sources")
          : `${inputRun.stdout}\n${inputRun.stderr}`.trim() ||
            "oxlint produced no usable JSON report for input sources";

        return {
          status: "fail",
          summary: {
            ...evidence,
            cases: ctx.cases?.length ?? 0,
            linted: entries.length,
            skipped: skipped.length,
            exitCode: inputRun.status,
            inputReportMissing: true,
            error: inputRun.error,
            durationMs: roundMs(performance.now() - started),
          },
          findings: [
            {
              severity: "error",
              code: "output-lint-input-report-missing",
              message: truncate(inputMessage, 4000),
            },
          ],
        };
      }

      const inputDiagnostics = inputRun.diagnostics;

      const classification = classifyDiagnostics(
        outputRun.diagnostics,
        inputDiagnostics,
        RESIDUE_RULES,
        residueLimit
      );

      const caseByFile = buildCaseMap(entries, "outputFile");

      const skippedFindings = skipped.map((entry) => ({
        severity: "error" as const,
        code:
          entry.reason === "non-string-output"
            ? "output-lint-non-string-output"
            : "output-lint-transform-failed",
        file: entry.case,
        message: truncate(
          `transform output for case ${entry.case} was skipped (${entry.reason})${
            entry.message ? `: ${entry.message}` : ""
          }`,
          2000
        ),
      }));
      const findings = [
        ...toFindings(outputRun.diagnostics, classification, caseByFile),
        ...skippedFindings,
      ];

      const introducedErrors = classification.introduced.filter(
        (diagnostic) => diagnostic.severity === "error"
      ).length;

      const introducedWarnings =
        classification.introduced.length - introducedErrors;

      return {
        status:
          classification.introduced.length === 0 && skippedFindings.length === 0
            ? "pass"
            : "fail",
        summary: {
          ...evidence,
          cases: ctx.cases?.length ?? 0,
          linted: entries.length,
          skipped: skipped.length,
          errors: introducedErrors,
          warnings: introducedWarnings,
          diagnostics: outputRun.diagnostics.length,
          inherited: classification.inherited.length,
          allowedResidue: classification.allowed.length,
          residueOverLimit: classification.residueOverLimit.length,
          inputDiagnostics: inputDiagnostics.length,
          inputReportMissing: false,
          toolDurationMs: roundMs(outputRun.durationMs + inputRun.durationMs),
          durationMs: roundMs(performance.now() - started),
        },
        findings,
      };
    } finally {
      workspace.dispose();
    }
  },
} satisfies CheckLane;

function unusableRunMessage(
  run: ReturnType<typeof runOutputLint>,
  target: string
) {
  const output = `${run.stdout}\n${run.stderr}`.trim();
  const details = [
    `status ${String(run.status)}`,
    `diagnostics ${run.diagnostics.length}`,
  ];

  if (run.error) {
    details.push(`error ${run.error.code}: ${run.error.message}`);
  }

  if (run.signal) {
    details.push(`signal ${run.signal}`);
  }

  return `${target} oxlint run is unusable (${details.join(", ")})${
    output ? `\n${output}` : ""
  }`;
}
