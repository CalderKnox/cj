import type { ErrorFormat } from "./model.js";

/** Diagnostics options detected before full CLI parsing completes. */
export interface PrescannedDiagnostics {
  errorFormat: ErrorFormat;
  eventLogPath: string | null;
}

/**
 * Best-effort scan of raw argv for diagnostics options only.
 *
 * This lets argument-parse failures honor `--error-format json` without
 * weakening the normal fail-closed option parser. Unknown values are ignored;
 * parseArgs() remains the single source of truth for valid combinations.
 */
export function prescanDiagnostics(argv: readonly string[]) {
  let errorFormat: ErrorFormat = "text";
  let eventLogPath: string | null = null;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === undefined || token === "--") {
      break;
    }

    if (token === "--error-format") {
      const value = argv[index + 1];

      if (isSeparatedOptionValue(value)) {
        if (value === "json" || value === "text") {
          errorFormat = value;
        }

        index += 1;
      }

      continue;
    }

    if (token.startsWith("--error-format=")) {
      const value = token.slice("--error-format=".length);

      if (value === "json" || value === "text") {
        errorFormat = value;
      }

      continue;
    }

    if (token === "--event-log") {
      const value = argv[index + 1];

      if (isSeparatedOptionValue(value)) {
        eventLogPath = value;
        index += 1;
      }

      continue;
    }

    if (token.startsWith("--event-log=")) {
      const value = token.slice("--event-log=".length);

      if (value.length > 0) {
        eventLogPath = value;
      }
    }
  }

  return { errorFormat, eventLogPath };
}

/**
 * Mirrors the parser's separated-value rule: a following dash-leading token is
 * another option (except the literal `-` path), not a value for this option.
 */
function isSeparatedOptionValue(value: string | undefined): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    (value === "-" || !value.startsWith("-"))
  );
}
