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
  const serialized = JSON.stringify(report, null, 2);
  if (options.out)
    fs.writeFileSync(path.resolve(options.out), serialized + fileEnding);
  process.stdout.write(`${options.json ? serialized : render(report)}\n`);
}

/** Forward the command's exit code and preserve its failure convention. */
export function runBenchmarkCli(run: Promise<number>, failureCode: number) {
  run
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${thrownText(error)}\n`);
      process.exitCode = failureCode;
    });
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
