#!/usr/bin/env node

import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { runBenchmark } from "./benchmark.js";
import type { BenchmarkReport } from "./benchmark.js";
import { createProofContext } from "./certificate.js";
import { runBenchmarkCli, writeReport } from "./cli-output.js";
import { RESTORE_FAMILIES } from "./restore-families.js";

const HELP = `Usage: node packages/verification/dist/reconstruction/cli.js [options]

Reconstruction inverse-problem benchmark (paired ground truth + independent
oracles + Z3-checked proof-carrying rewrites).

Options:
  --count <n>     Number of expression cases (default: 10)
  --seed <n>      Deterministic seed (default: 1)
  --tier <name>   proven | tested (default: proven)
  --cff           Include control-flow-flattening cases
  --native-source Include JSFuck-style native-source character cases
  --alias-table   Include constant-alias literal-table read cases
  --factory-table Include factory-returned literal-table read cases
  --nested-table  Include nested literal-table chain cases
  --slice-table   Include literal-array slice projection cases
  --array-method-table Include literal-array read-only method cases
  --json-literal  Include JSON.stringify pure-literal cases
  --numeric-builtin Include pure numeric builtin call cases
  --object-global Include Object.keys/values/entries projection cases
  --split-string Include String.prototype.split projection cases
  --array-projection Include inline array flat/concat projection cases
  --sequence-split Include comma-sequence statement split cases
  --indirect-call Include indirect-call accept / refuse cases (Phase 2)
  --indirect-jump Include indirect-jump accept / refuse cases (Phase 2)
  --webpack       Include webpack unpacking cases (Phase 3)
  --browserify    Include Browserify unpacking cases (Phase 3)
  --es6-syntax    Include ES6+ syntax recovery cases (Phase 3)
  --async-await   Include async/await reconstruction cases (Phase 3)
  --class         Include class reconstruction cases (Phase 3)
  --typescript-helpers Include TypeScript helper recovery cases (Phase 3)
  --bound <n>     Integer bound for translation validation (default: 1048576)
  --json          Print machine-readable JSON
  --out <file>    Write JSON report to <file>
  -h, --help      Show this help
`;

const RESTORE_CLI_LIMITS = Object.freeze({
  maxCount: 10_000,
  maxSeed: 2_147_483_647,
  maxBound: 1_000_000_000,
});

const FAMILY_FLAGS = {
  "--cff": "includeCff",
  "--native-source": "includeNativeSource",
  "--indirect-call": "includeIndirectCall",
  "--indirect-jump": "includeIndirectJump",
  "--webpack": "includeWebpack",
  "--browserify": "includeBrowserify",
  "--es6-syntax": "includeEs6Syntax",
  "--async-await": "includeAsyncAwait",
  "--class": "includeClass",
  "--typescript-helpers": "includeTypeScriptHelpers",
} as const;

type FamilyOption =
  | (typeof FAMILY_FLAGS)[keyof typeof FAMILY_FLAGS]
  | (typeof RESTORE_FAMILIES)[keyof typeof RESTORE_FAMILIES]["enabled"];

const familyOptions = new Map<string, FamilyOption>(
  Object.entries(FAMILY_FLAGS)
);
for (const family of Object.values(RESTORE_FAMILIES)) {
  familyOptions.set(`--${family.kind}`, family.enabled);
}

/** CLI 解析后的选项。 */
interface CliOptions extends Partial<Record<FamilyOption, boolean>> {
  count: number;
  seed: number;
  tier: "proven" | "tested";
  bound: number;
  json: boolean;
  out: string | null;
  help: boolean;
}

/** CLI 入口：解析参数、运行 benchmark 并输出报告。 */
export async function main(argv: readonly string[]) {
  const options = parseArgs(argv);

  if (options.help) {
    process.stdout.write(HELP);

    return 0;
  }

  const proof = await createProofContext("cj-reconstruction-cli");

  try {
    const report = await runBenchmark({
      ...options,
      context: proof.context,
    });
    writeReport(report, options, renderTable);

    return report.summary.status === "pass" ? 0 : 1;
  } finally {
    await proof.dispose();
  }
}

/** 解析 CLI 参数；未知参数与非法数值直接抛错。 */
function parseArgs(argv: readonly string[]) {
  const options: CliOptions = {
    count: 10,
    seed: 1,
    tier: "proven",
    bound: 1_048_576,
    json: false,
    out: null,
    help: false,
  };

  for (const option of familyOptions.values()) {
    options[option] = false;
  }

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];

    const option = argument && familyOptions.get(argument);
    if (option) {
      options[option] = true;
      continue;
    }

    switch (argument) {
      case "--count": {
        options.count = positiveInteger(
          argv[++index],
          argument,
          RESTORE_CLI_LIMITS.maxCount
        );
        break;
      }

      case "--seed": {
        options.seed = positiveInteger(
          argv[++index],
          argument,
          RESTORE_CLI_LIMITS.maxSeed
        );
        break;
      }

      case "--tier": {
        // SAFETY: validated to be "proven" | "tested" after the argument loop.
        options.tier = argv[++index] as "proven" | "tested";
        break;
      }

      case "--bound": {
        options.bound = positiveInteger(
          argv[++index],
          argument,
          RESTORE_CLI_LIMITS.maxBound
        );
        break;
      }

      case "--json": {
        options.json = true;
        break;
      }

      case "--out": {
        const value = argv[++index];

        if (value === undefined || value.length === 0) {
          throw new Error("--out requires a file path");
        }

        options.out = value;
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

  if (options.tier !== "proven" && options.tier !== "tested") {
    throw new Error("--tier must be proven or tested");
  }

  return options;
}

function positiveInteger(
  value: string | undefined,
  option: string,
  maximum: number
) {
  if (value === undefined || value.trim().length === 0) {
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

function renderTable(report: BenchmarkReport) {
  const header = [
    "id".padEnd(28),
    "kind".padEnd(10),
    "canonical".padStart(10),
    "raw".padStart(6),
    "oracle".padStart(8),
    "certs".padStart(10),
  ].join(" ");

  const rows = report.cases.map((entry) => {
    const canonical =
      entry.verdict === "refuse"
        ? "refuse"
        : entry.capability
          ? entry.capabilityMetricPassed
            ? "cap"
            : "differ"
          : entry.kind === "expression"
            ? entry.canonicalExact
              ? "exact"
              : "differ"
            : entry.programCanonicalExact
              ? "program"
              : "differ";
    const raw = entry.rawExact ? "exact" : "differ";
    const oracle =
      entry.oracleApplicable?.obfuscation === false &&
      entry.oracleApplicable?.reconstruction === false
        ? "n/a"
        : (entry.oracleApplicable?.obfuscation === false ||
              entry.obfuscationOracle === true) &&
            (entry.oracleApplicable?.reconstruction === false ||
              entry.reconstructionOracle === true)
          ? "match"
          : "mismatch";
    const certs = `${entry.certificatesVerified}/${entry.certificates}`;

    return [
      entry.id.padEnd(28),
      entry.kind.padEnd(10),
      canonical.padStart(10),
      raw.padStart(6),
      oracle.padStart(8),
      certs.padStart(10),
    ].join(" ");
  });

  const { summary } = report;
  // SAFETY: keys come directly from the static restore family registry.
  const families = (
    Object.keys(RESTORE_FAMILIES) as (keyof typeof RESTORE_FAMILIES)[]
  ).map((key) => ({
    name: RESTORE_FAMILIES[key].kind,
    cases: summary[`${key}Cases`],
    exact: summary[`${key}CanonicalExact`],
    rate: summary[`${key}CanonicalExactRate`],
  }));
  const footer = [
    `cases ${summary.cases} (expressions ${summary.expressionCases}, cff ${summary.cffCases}, native-source ${summary.nativeSourceCases}, ${families.map((family) => `${family.name} ${family.cases}`).join(", ")}, indirect-call ${summary.indirectCallCases}, indirect-jump ${summary.indirectJumpCases})`,
    `canonical exact ${(summary.canonicalExactRate * 100).toFixed(1)}% (${summary.canonicalExact}/${summary.expressionCases})`,
    `program canonical ${(summary.programCanonicalExactRate * 100).toFixed(1)}% (${summary.programCanonicalExact}/${summary.cffCases})`,
    `native-source canonical ${(summary.nativeSourceCanonicalExactRate * 100).toFixed(1)}% (${summary.nativeSourceCanonicalExact}/${summary.nativeSourceCases})`,
    ...families.map(
      (family) =>
        `${family.name} canonical ${(family.rate * 100).toFixed(1)}% (${family.exact}/${family.cases})`
    ),
    `indirect-call canonical ${(summary.indirectCallCanonicalExactRate * 100).toFixed(1)}% (${summary.indirectCallCanonicalExact}/${summary.indirectCallAcceptCases})`,
    `indirect-call refuse decisions ${(summary.indirectCallRefuseDecisionRate * 100).toFixed(1)}% (${summary.indirectCallRefuseDecision}/${summary.indirectCallRefuseCases})`,
    `indirect-jump canonical ${(summary.indirectJumpCanonicalExactRate * 100).toFixed(1)}% (${summary.indirectJumpCanonicalExact}/${summary.indirectJumpAcceptCases})`,
    `indirect-jump refuse decisions ${(summary.indirectJumpRefuseDecisionRate * 100).toFixed(1)}% (${summary.indirectJumpRefuseDecision}/${summary.indirectJumpRefuseCases})`,
    ...Object.entries(summary.capabilities ?? {}).map(
      ([metric, entry]) =>
        `${metric} ${(entry.rate * 100).toFixed(1)}% (${entry.passed}/${entry.total})${entry.open ? " [open]" : ""}`
    ),
    `oracle pass ${(summary.oraclePassRate * 100).toFixed(1)}%`,
    `certificates ${summary.certificatesVerified}/${summary.certificates}`,
    `status ${summary.status.toUpperCase()}`,
  ].join(" · ");

  return [header, ...rows, "", footer].join("\n");
}

const entry = process.argv[1];

if (entry && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  runBenchmarkCli(main(process.argv.slice(2)), 2);
}
