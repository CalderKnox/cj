#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { runRealBenchmark } from "./real-corpus.js";
import type { RealBenchmarkReport } from "./real-corpus.js";

const HELP = `Usage: node packages/verification/dist/reconstruction/real-cli.js [options]

Real-bundle corpus measurement (L0).

Options:
  --execute            Also run restoreProgram() in the quickjs-wasi closed runtime
  --limit <n>          Measure the first n corpus entries
  --root <dir>         Repository root containing corpus/real (default: auto)
  --replays <n>        Closed-runtime replays (default: 2)
  --timer-horizon <ms> Virtual timer horizon (default: 600000)
  --timeout-ms <n>     Per-execution timeout (default: 5000)
  --json               Print the full JSON report
  --progress           Print per-bundle progress to stderr
  --out <file>         Write the JSON report to <file>
  -h, --help           Show this help
`;

interface CliOptions {
  execute: boolean;
  limit: number | null;
  root: string | null;
  replays: number;
  maxTimerHorizonMs: number;
  timeoutMs: number;
  json: boolean;
  progress: boolean;
  out: string | null;
  help: boolean;
}

function optionValue(argv: readonly string[], name: string, fallback: string) {
  const index = argv.indexOf(name);

  return index === -1 ? fallback : (argv[index + 1] ?? fallback);
}

function parseArgs(argv: readonly string[]) {
  const limit = optionValue(argv, "--limit", "");
  const replays = Number(optionValue(argv, "--replays", "2"));
  const maxTimerHorizonMs = Number(
    optionValue(argv, "--timer-horizon", "600000")
  );
  const timeoutMs = Number(optionValue(argv, "--timeout-ms", "5000"));

  return {
    execute: argv.includes("--execute"),
    limit: limit === "" ? null : Number(limit),
    root: optionValue(argv, "--root", "") || null,
    replays,
    maxTimerHorizonMs,
    timeoutMs,
    json: argv.includes("--json"),
    progress: argv.includes("--progress"),
    out: optionValue(argv, "--out", "") || null,
    help: argv.includes("--help") || argv.includes("-h"),
  } satisfies CliOptions;
}

function percent(value: number) {
  return `${(value * 100).toFixed(2)}%`;
}

function renderReport(report: RealBenchmarkReport) {
  const { metrics } = report;
  const lines = [
    `real-bundle benchmark  corpus=${report.corpusHash.slice(0, 12)}  config=${report.configHash.slice(0, 12)}`,
    `entries=${metrics.entries} eligible=${metrics.eligible} module=${metrics.excludedModule} unparseable=${metrics.excludedUnparseable} errors=${metrics.runtimeErrors}`,
    `verified=${metrics.verified} (${percent(metrics.verifiedRate)})  recovered=${metrics.recovered} (${percent(metrics.reconstructionRate)})  families=${metrics.supportedFamilyCount}/${metrics.familyCount}`,
    `accepts=${metrics.totals.accepts} (${metrics.totals.acceptsPerBundle.toFixed(1)}/bundle)  rejects=${metrics.totals.rejects}  bytes=${metrics.totals.inputBytes}→${metrics.totals.outputBytes}`,
    "",
    "accepts by pass:",
  ];

  for (const bucket of metrics.acceptHistogram.slice(0, 12)) {
    lines.push(
      `  ${String(bucket.count).padStart(6)}  ${percent(bucket.share).padStart(7)}  ${bucket.pass}`
    );
  }

  lines.push(
    "",
    "family                  bundles  eligible  verified  recovered  verified%  recovered%"
  );

  for (const family of metrics.families) {
    lines.push(
      [
        family.family.padEnd(22),
        String(family.bundles).padStart(7),
        String(family.eligible).padStart(9),
        String(family.verified).padStart(9),
        String(family.recovered).padStart(10),
        percent(family.verifiedRate).padStart(10),
        percent(family.reconstructionRate).padStart(11),
      ].join("  ")
    );
  }

  lines.push(
    "",
    "packaging format        bundles  eligible  verified  recovered"
  );

  for (const format of metrics.packaging) {
    lines.push(
      [
        format.packaging.padEnd(22),
        String(format.bundles).padStart(7),
        String(format.eligible).padStart(9),
        String(format.verified).padStart(9),
        String(format.recovered).padStart(10),
      ].join("  ")
    );
  }

  lines.push("", "top rejection codes:");

  for (const bucket of metrics.rejectionHistogram.slice(0, 20)) {
    lines.push(
      `  ${String(bucket.count).padStart(6)}  ${percent(bucket.share).padStart(7)}  ${bucket.check}/${bucket.code}`
    );
  }

  return lines.join("\n");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (options.help) {
    process.stdout.write(HELP);

    return 0;
  }

  const report = await runRealBenchmark({
    ...(options.root === null ? {} : { root: path.resolve(options.root) }),
    execute: options.execute,
    limit: options.limit,
    replays: options.replays,
    maxTimerHorizonMs: options.maxTimerHorizonMs,
    timeoutMs: options.timeoutMs,
    onProgress: options.progress
      ? (index, total, result) => {
          process.stderr.write(
            `[${index + 1}/${total}] ${result.id} ${result.classification.packaging}/${result.classification.family} runtime=${result.runtime?.status ?? "skipped"}\n`
          );
        }
      : undefined,
  });
  const serialized = JSON.stringify(report, null, 2);

  if (options.out) {
    fs.writeFileSync(path.resolve(options.out), `${serialized}\n`);
  }

  process.stdout.write(
    options.json ? `${serialized}\n` : `${renderReport(report)}\n`
  );

  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    process.stderr.write(`${thrownText(error)}\n`);
    process.exitCode = 1;
  });

function thrownText<T>(error: T) {
  if (typeof error === "object" && error !== null && "stack" in error) {
    const stack = error.stack;

    if (stack !== undefined && stack !== null) {
      return String(stack);
    }
  }

  return String(error);
}
