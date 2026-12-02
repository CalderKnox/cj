import { runNodeBin } from "../harness/commands.js";
import { rel } from "../harness/files.js";
import { truncate } from "../harness/stable.js";

/** Lint 检查：oxlint JSON reporter，统计 error / warning 并保留规则与位置。 */
export const lintLane = {
  id: "check/lint",
  label: "Lint 检查",
  category: "check",
  async run(ctx) {
    const config = ctx.config.check.lint;

    const result = runNodeBin(ctx, "oxlint", ["-f", "json", ...config.roots], {
      timeoutMs: config.timeoutMs,
    });

    const report = parseReport(result.stdout);

    if (!report) {
      const output = `${result.stdout}\n${result.stderr}`.trim();

      return {
        status: "fail",
        summary: {
          tool: "oxlint",
          exitCode: result.status,
          error: result.error ?? { code: "invalid-report" },
          durationMs: result.durationMs,
        },
        findings: [
          {
            severity: "error",
            code: "lint-report-missing",
            message: truncate(output || "oxlint produced no JSON report"),
          },
        ],
      };
    }

    const diagnostics = report.diagnostics ?? [];

    const errors = diagnostics.filter(
      (entry) => entry.severity === "error"
    ).length;

    const warnings = diagnostics.filter(
      (entry) => entry.severity === "warning"
    ).length;

    const ok = errors <= config.maxErrors && warnings <= config.maxWarnings;

    return {
      status: ok ? "pass" : "fail",
      summary: {
        tool: "oxlint",
        files: report.number_of_files ?? null,
        rules: report.number_of_rules ?? null,
        errors,
        warnings,
        maxErrors: config.maxErrors,
        maxWarnings: config.maxWarnings,
        durationMs: result.durationMs,
      },
      findings: diagnostics.slice(0, 200).map((entry) => ({
        severity: entry.severity === "error" ? "error" : "warn",
        code: entry.code ?? "lint",
        file: entry.filename ? rel(ctx.cwd, entry.filename) : null,
        line: entry.labels?.[0]?.span?.line ?? null,
        message: entry.message ?? "lint diagnostic",
        evidence: entry.help ? { help: entry.help } : undefined,
      })),
    };
  },
};

function parseReport(stdout) {
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}
