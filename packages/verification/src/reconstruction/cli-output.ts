import fs from "node:fs";
import path from "node:path";
import process from "node:process";

/** Write the JSON artifact and the selected terminal format. */
export function writeReport<T>(
  report: T,
  options: { out: string | null; json: boolean },
  render: (report: T) => string,
  fileEnding = ""
) {
  const serialized = serializeReport(report);
  const rendered = options.json ? serialized : render(report);

  if (typeof rendered !== "string") {
    throw new Error("benchmark report renderer must return a string");
  }

  if (options.out) {
    fs.writeFileSync(path.resolve(options.out), serialized + fileEnding);
  }

  process.stdout.write(`${rendered}\n`);
}

function serializeReport<T>(report: T) {
  let serialized: unknown;

  try {
    serialized = JSON.stringify(report, null, 2);
  } catch (error) {
    throw new Error(
      `benchmark report serialization failed: ${thrownText(error)}`,
      { cause: error }
    );
  }

  if (typeof serialized !== "string") {
    throw new Error("benchmark report must serialize to a JSON string");
  }

  return serialized;
}

/** Forward the command's exit code and preserve its failure convention. */
export async function runBenchmarkCli(
  run: Promise<number> | (() => number | Promise<number>),
  failureCode = 1
) {
  const fallback = normalizeFailureCode(failureCode);

  try {
    const code = await (typeof run === "function" ? run() : run);

    if (!Number.isInteger(code) || code < 0) {
      throw new Error(
        `benchmark returned an invalid exit code: ${String(code)}`
      );
    }

    process.exitCode = code;
    return code;
  } catch (error) {
    process.stderr.write(`${thrownText(error)}\n`);
    process.exitCode = fallback;
    return fallback;
  }
}

function normalizeFailureCode(failureCode: number) {
  return Number.isInteger(failureCode) && failureCode > 0 ? failureCode : 1;
}

function thrownText<T>(error: T) {
  if (typeof error === "object" && error !== null && "stack" in error) {
    const stack = error.stack;

    if (stack !== undefined && stack !== null) {
      return String(stack);
    }
  }

  return String(error);
}
