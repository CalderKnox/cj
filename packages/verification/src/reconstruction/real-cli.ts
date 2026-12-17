#!/usr/bin/env node

import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { runBenchmarkCli, writeReport } from "./cli-output.js";
import { REAL_BENCHMARK_LIMITS, runRealBenchmark } from "./real-corpus.js";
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

interface RealCliOptions {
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

/** 解析 CLI 参数；未知参数与非法数值直接抛错。 */
export function parseArgs(argv: readonly string[]) {
  const options: RealCliOptions = {
    execute: false,
    limit: null,
    root: null,
    replays: 2,
    maxTimerHorizonMs: 600_000,
    timeoutMs: 5_000,
    json: false,
    progress: false,
    out: null,
    help: false,
  };

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];

    switch (argument) {
      case "--execute": {
        options.execute = true;
        break;
      }

      case "--json": {
        options.json = true;
        break;
      }

      case "--progress": {
        options.progress = true;
        break;
      }

      case "--limit": {
        options.limit = nonNegativeInteger(
          readValue(argv, ++index, argument),
          argument,
          REAL_BENCHMARK_LIMITS.maxLimit
        );
        break;
      }

      case "--replays": {
        options.replays = positiveInteger(
          readValue(argv, ++index, argument),
          argument,
          REAL_BENCHMARK_LIMITS.maxReplays
        );
        break;
      }

      case "--timer-horizon": {
        options.maxTimerHorizonMs = positiveInteger(
          readValue(argv, ++index, argument),
          argument,
          REAL_BENCHMARK_LIMITS.maxTimerHorizonMs
        );
        break;
      }

      case "--timeout-ms": {
        options.timeoutMs = positiveInteger(
          readValue(argv, ++index, argument),
          argument,
          REAL_BENCHMARK_LIMITS.maxTimeoutMs
        );
        break;
      }

      case "--root": {
        options.root = nonEmptyValue(argv, ++index, argument);
        break;
      }

      case "--out": {
        options.out = nonEmptyValue(argv, ++index, argument);
        break;
      }

      case "-h":
      case "--help": {
        options.help = true;
        break;
      }

      default: {
        throw new Error(`unknown argument: ${argument}`);
      }
    }
  }

  return options;
}

function readValue(argv: readonly string[], index: number, option: string) {
  const value = argv[index];

  if (value === undefined) {
    throw new Error(`${option} requires a value`);
  }

  return value;
}

function nonEmptyValue(argv: readonly string[], index: number, option: string) {
  const value = readValue(argv, index, option);

  if (value.length === 0) {
    throw new Error(`${option} requires a non-empty value`);
  }

  return value;
}

function positiveInteger(value: string, option: string, maximum: number) {
  if (value.trim().length === 0) {
    throw new Error(`${option} requires a positive integer`);
  }

  const number = Number(value);

  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new Error(`${option} requires a positive integer`);
  }

  if (number > maximum) {
    throw new Error(`${option} requires a positive integer <= ${maximum}`);
  }

  return number;
}

function nonNegativeInteger(value: string, option: string, maximum: number) {
  if (value.trim().length === 0) {
    throw new Error(`${option} requires a non-negative integer`);
  }

  const number = Number(value);

  if (!Number.isSafeInteger(number) || number < 0) {
    throw new Error(`${option} requires a non-negative integer`);
  }

  if (number > maximum) {
    throw new Error(`${option} requires a non-negative integer <= ${maximum}`);
  }

  return number;
}

function percent(value: number) {
  return `${(value * 100).toFixed(2)}%`;
}

function renderReport(report: RealBenchmarkReport) {
  const { metrics } = report;
  const lines = [
    `real-bundle benchmark  status=${report.status.toUpperCase()}  corpus=${report.corpusHash.slice(0, 12)}  config=${report.configHash.slice(0, 12)}`,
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

/** CLI 入口：解析参数、运行真实语料测量并输出报告。 */
export async function main(argv: readonly string[] = process.argv.slice(2)) {
  const options = parseArgs(argv);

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
  writeReport(report, options, renderReport, "\n");

  return report.status === "pass" ? 0 : 1;
}

const entry = process.argv[1];

if (entry && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  runBenchmarkCli(main(process.argv.slice(2)), 1);
}
