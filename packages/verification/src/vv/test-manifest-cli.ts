#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import type { JsonSerializable } from "@cj/engine/hash.js";

import {
  CORPUS_FLOOR_PATH,
  parseVitestFileCounts,
  refreshCorpusFloorManifest,
} from "./test-lanes/corpus-floor.js";

const HELP = `Usage: cj-vv-test-manifest --report <vitest.json> [--write] [--cwd <dir>]

Refresh packages/verification/src/vv/baselines/test-files.json from a real
Vitest JSON report. Existing recorded floors are preserved; newly discovered
test files are added with their executed test count. Removing registered files
or lowering an existing floor is refused and requires an explicit review.

Options:
  --report <file>  Vitest JSON report produced with --reporter=json
  --write          Write the refreshed manifest (default: dry-run summary)
  --cwd <dir>      Repository root (default: current directory)
  -h, --help       Show this help
`;

interface TestManifestArgs {
  report: string | null;
  write: boolean;
  cwd: string;
  help: boolean;
}

function parseArgs(argv: readonly string[]) {
  let report: string | null = null;
  let write = false;
  let cwd = process.cwd();
  let help = false;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];

    if (arg === undefined) {
      continue;
    }

    if (arg === "--write") {
      write = true;
      continue;
    }

    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }

    if (arg === "--report" || arg === "--cwd") {
      const value = argv[index + 1];

      if (value === undefined || value.length === 0) {
        throw new Error(`${arg} requires a value`);
      }

      if (arg === "--report") {
        report = value;
      } else {
        cwd = path.resolve(value);
      }

      index++;
      continue;
    }

    throw new Error(`Unknown option: ${arg}`);
  }

  const args: TestManifestArgs = { report, write, cwd, help };

  return args;
}

function readReportCounts(file: string, cwd: string) {
  const raw = fs.readFileSync(file, "utf-8");
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`vitest report is not valid JSON: ${file}`, {
      cause: error,
    });
  }

  // SAFETY: JSON.parse output is validated by parseVitestFileCounts before
  // any field is trusted.
  const report = parsed as JsonSerializable;

  return parseVitestFileCounts(report, cwd);
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    process.stdout.write(HELP);
    return;
  }

  if (args.report === null) {
    throw new Error("--report <vitest.json> is required");
  }

  const reportPath = path.resolve(args.cwd, args.report);
  const counts = readReportCounts(reportPath, args.cwd);
  const result = refreshCorpusFloorManifest({ cwd: args.cwd, counts });

  if (args.write) {
    const target = path.resolve(args.cwd, CORPUS_FLOOR_PATH);

    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      `${JSON.stringify(
        { schemaVersion: result.schemaVersion, files: result.files },
        null,
        2
      )}\n`,
      "utf-8"
    );
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        schemaVersion: result.schemaVersion,
        files: Object.keys(result.files).length,
        added: result.added.length,
        preserved: result.preserved.length,
        written: args.write,
      },
      null,
      2
    )}\n`
  );
}

try {
  main();
} catch (error) {
  process.stderr.write(
    `cj-vv-test-manifest: ${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exitCode = 1;
}
