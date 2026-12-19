import { runNodeBin } from "../harness/commands.js";
import { findMissingRoots, rel } from "../harness/files.js";
import { truncate } from "../harness/stable.js";
import { missingRootFindings } from "./shared.js";
import type { CheckContext, CheckLane } from "./shared.js";

interface LintLabel {
  span?: {
    line?: number;
  };
}

interface LintDiagnostic {
  severity?: string;
  code?: string;
  filename?: string;
  message?: string;
  help?: string;
  labels?: LintLabel[];
}

interface LintReport {
  number_of_files?: number;
  number_of_rules?: number;
  diagnostics: LintDiagnostic[];
}

/** Lint 检查：oxlint JSON reporter，统计 error / warning 并保留规则与位置。 */
export const lintLane = {
  id: "check/lint",
  label: "Lint 检查",
  category: "check",
  async run(ctx: CheckContext) {
    const config = ctx.config.check.lint;
    const missingRoots = findMissingRoots(ctx.cwd, config.roots);

    if (missingRoots.length > 0) {
      return {
        status: "fail",
        summary: {
          tool: "oxlint",
          exitCode: null,
          missingRoots: missingRoots.length,
          durationMs: 0,
          error: null,
        },
        findings: missingRootFindings(missingRoots),
      };
    }

    const result = runNodeBin(ctx, "oxlint", ["-f", "json", ...config.roots], {
      timeoutMs: config.timeoutMs,
    });

    const report = parseReport(result.stdout);

    if (!report || result.error) {
      const output = `${result.stdout}\n${result.stderr}`.trim();
      const reason = result.error?.message
        ? `${result.error.message}${output ? `\n${output}` : ""}`
        : output;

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
            message: truncate(reason || "oxlint produced no JSON report"),
          },
        ],
      };
    }

    const diagnostics = report.diagnostics;

    const errors = diagnostics.filter(
      (entry) => entry.severity === "error"
    ).length;

    const warnings = diagnostics.filter(
      (entry) => entry.severity === "warning"
    ).length;

    const accounted = errors + warnings;
    const exitAccounted =
      result.status === 0 ? errors === 0 : result.status === 1 && accounted > 0;
    const ok =
      result.status !== null &&
      accounted === diagnostics.length &&
      exitAccounted &&
      errors <= config.maxErrors &&
      warnings <= config.maxWarnings;

    const findings = diagnostics.slice(0, 200).map((entry) => ({
      severity:
        entry.severity === "error" ? ("error" as const) : ("warn" as const),
      code: entry.code ?? "lint",
      file: entry.filename ? rel(ctx.cwd, entry.filename) : null,
      line: entry.labels?.[0]?.span?.line ?? null,
      message: entry.message ?? "lint diagnostic",
      evidence: entry.help ? { help: entry.help } : undefined,
    }));

    if (!exitAccounted || accounted !== diagnostics.length) {
      findings.unshift({
        severity: "error",
        code: "lint-exit-unaccounted",
        file: null,
        line: null,
        message: `oxlint exited with status ${String(result.status)} and ${diagnostics.length} diagnostic(s) (${errors} error, ${warnings} warning); exit status is not accounted for by the report`,
        evidence: undefined,
      });
    }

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
        exitAccounted,
        missingRoots: 0,
        durationMs: result.durationMs,
      },
      findings,
    };
  },
} satisfies CheckLane;

function parseReport(stdout: string) {
  let parsed: unknown;

  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }

  // SAFETY: hasValidLintReport() verified a non-null object with a diagnostics
  // array; the remaining fields are read defensively below.
  return hasValidLintReport(parsed) ? (parsed as LintReport) : null;
}

/** A usable oxlint JSON report must be an object with a diagnostics array. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSON.parse output is unvalidated input by definition
export function hasValidLintReport(value: unknown) {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !Array.isArray(Reflect.get(value, "diagnostics"))
  ) {
    return false;
  }

  const diagnostics: unknown[] = Reflect.get(value, "diagnostics");

  return diagnostics.every((entry) => isValidLintDiagnostic(entry));
}

const LINT_SEVERITIES = new Set(["error", "warning"]);

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSON report entries are validated before use
function isValidLintDiagnostic(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  const severity: unknown = Reflect.get(value, "severity");

  if (typeof severity !== "string" || !LINT_SEVERITIES.has(severity)) {
    return false;
  }

  for (const field of ["code", "message", "filename", "help"]) {
    const fieldValue: unknown = Reflect.get(value, field);

    if (fieldValue !== undefined && typeof fieldValue !== "string") {
      return false;
    }
  }

  const labels: unknown = Reflect.get(value, "labels");

  if (labels === undefined) {
    return true;
  }

  return Array.isArray(labels) && labels.every(isValidLintLabel);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSON report labels are validated before use
function isValidLintLabel(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  const span: unknown = Reflect.get(value, "span");

  if (span === undefined) {
    return true;
  }

  if (typeof span !== "object" || span === null || Array.isArray(span)) {
    return false;
  }

  const line: unknown = Reflect.get(span, "line");

  return (
    line === undefined ||
    (typeof line === "number" &&
      Number.isFinite(line) &&
      Number.isInteger(line) &&
      line >= 0)
  );
}
