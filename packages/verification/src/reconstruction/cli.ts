#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { runBenchmark } from "./benchmark.js";
import type { BenchmarkReport } from "./benchmark.js";
import { createProofContext } from "./certificate.js";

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

/** CLI 解析后的选项。 */
interface CliOptions {
  count: number;
  seed: number;
  tier: "proven" | "tested";
  includeCff: boolean;
  includeNativeSource: boolean;
  includeAliasTable: boolean;
  includeFactoryTable: boolean;
  includeNestedTable: boolean;
  includeSliceTable: boolean;
  includeArrayMethodTable: boolean;
  includeJsonLiteral: boolean;
  includeNumericBuiltin: boolean;
  includeObjectGlobal: boolean;
  includeSplitString: boolean;
  includeArrayProjection: boolean;
  includeSequenceSplit: boolean;
  includeIndirectCall: boolean;
  includeIndirectJump: boolean;
  includeWebpack: boolean;
  includeBrowserify: boolean;
  includeEs6Syntax: boolean;
  includeAsyncAwait: boolean;
  includeClass: boolean;
  includeTypeScriptHelpers: boolean;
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
    const serialized = JSON.stringify(report, null, 2);

    if (options.out) {
      fs.writeFileSync(path.resolve(options.out), serialized);
    }

    if (options.json) {
      process.stdout.write(`${serialized}\n`);
    } else {
      process.stdout.write(`${renderTable(report)}\n`);
    }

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
    includeCff: false,
    includeNativeSource: false,
    includeAliasTable: false,
    includeFactoryTable: false,
    includeNestedTable: false,
    includeSliceTable: false,
    includeArrayMethodTable: false,
    includeJsonLiteral: false,
    includeNumericBuiltin: false,
    includeObjectGlobal: false,
    includeSplitString: false,
    includeArrayProjection: false,
    includeSequenceSplit: false,
    includeIndirectCall: false,
    includeIndirectJump: false,
    includeWebpack: false,
    includeBrowserify: false,
    includeEs6Syntax: false,
    includeAsyncAwait: false,
    includeClass: false,
    includeTypeScriptHelpers: false,
    bound: 1_048_576,
    json: false,
    out: null,
    help: false,
  };

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];

    switch (argument) {
      case "--count": {
        options.count = positiveInteger(argv[++index], argument);
        break;
      }

      case "--seed": {
        options.seed = positiveInteger(argv[++index], argument);
        break;
      }

      case "--tier": {
        // SAFETY: validated to be "proven" | "tested" after the argument loop.
        options.tier = argv[++index] as "proven" | "tested";
        break;
      }

      case "--cff": {
        options.includeCff = true;
        break;
      }

      case "--native-source": {
        options.includeNativeSource = true;
        break;
      }

      case "--alias-table": {
        options.includeAliasTable = true;
        break;
      }

      case "--factory-table": {
        options.includeFactoryTable = true;
        break;
      }

      case "--nested-table": {
        options.includeNestedTable = true;
        break;
      }

      case "--slice-table": {
        options.includeSliceTable = true;
        break;
      }

      case "--array-method-table": {
        options.includeArrayMethodTable = true;
        break;
      }

      case "--json-literal": {
        options.includeJsonLiteral = true;
        break;
      }

      case "--numeric-builtin": {
        options.includeNumericBuiltin = true;
        break;
      }

      case "--object-global": {
        options.includeObjectGlobal = true;
        break;
      }

      case "--split-string": {
        options.includeSplitString = true;
        break;
      }

      case "--array-projection": {
        options.includeArrayProjection = true;
        break;
      }

      case "--sequence-split": {
        options.includeSequenceSplit = true;
        break;
      }

      case "--indirect-call": {
        options.includeIndirectCall = true;
        break;
      }

      case "--indirect-jump": {
        options.includeIndirectJump = true;
        break;
      }

      case "--webpack": {
        options.includeWebpack = true;
        break;
      }

      case "--browserify": {
        options.includeBrowserify = true;
        break;
      }

      case "--es6-syntax": {
        options.includeEs6Syntax = true;
        break;
      }

      case "--async-await": {
        options.includeAsyncAwait = true;
        break;
      }

      case "--class": {
        options.includeClass = true;
        break;
      }

      case "--typescript-helpers": {
        options.includeTypeScriptHelpers = true;
        break;
      }

      case "--bound": {
        options.bound = positiveInteger(argv[++index], argument);
        break;
      }

      case "--json": {
        options.json = true;
        break;
      }

      case "--out": {
        options.out = argv[++index] ?? null;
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

function positiveInteger(value: string | undefined, option: string) {
  const number = Number(value);

  if (!Number.isInteger(number) || number <= 0) {
    throw new Error(`${option} requires a positive integer`);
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
      entry.obfuscationOracle && entry.reconstructionOracle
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
  const footer = [
    `cases ${summary.cases} (expressions ${summary.expressionCases}, cff ${summary.cffCases}, native-source ${summary.nativeSourceCases}, alias-table ${summary.aliasTableCases}, factory-table ${summary.factoryTableCases}, nested-table ${summary.nestedTableCases}, slice-table ${summary.sliceTableCases}, array-method-table ${summary.arrayMethodTableCases}, json-literal ${summary.jsonLiteralCases}, numeric-builtin ${summary.numericBuiltinCases}, object-global ${summary.objectGlobalCases}, split-string ${summary.splitStringCases}, array-projection ${summary.arrayProjectionCases}, sequence-split ${summary.sequenceSplitCases}, indirect-call ${summary.indirectCallCases}, indirect-jump ${summary.indirectJumpCases})`,
    `canonical exact ${(summary.canonicalExactRate * 100).toFixed(1)}% (${summary.canonicalExact}/${summary.expressionCases})`,
    `program canonical ${(summary.programCanonicalExactRate * 100).toFixed(1)}% (${summary.programCanonicalExact}/${summary.cffCases})`,
    `native-source canonical ${(summary.nativeSourceCanonicalExactRate * 100).toFixed(1)}% (${summary.nativeSourceCanonicalExact}/${summary.nativeSourceCases})`,
    `alias-table canonical ${(summary.aliasTableCanonicalExactRate * 100).toFixed(1)}% (${summary.aliasTableCanonicalExact}/${summary.aliasTableCases})`,
    `factory-table canonical ${(summary.factoryTableCanonicalExactRate * 100).toFixed(1)}% (${summary.factoryTableCanonicalExact}/${summary.factoryTableCases})`,
    `nested-table canonical ${(summary.nestedTableCanonicalExactRate * 100).toFixed(1)}% (${summary.nestedTableCanonicalExact}/${summary.nestedTableCases})`,
    `slice-table canonical ${(summary.sliceTableCanonicalExactRate * 100).toFixed(1)}% (${summary.sliceTableCanonicalExact}/${summary.sliceTableCases})`,
    `array-method-table canonical ${(summary.arrayMethodTableCanonicalExactRate * 100).toFixed(1)}% (${summary.arrayMethodTableCanonicalExact}/${summary.arrayMethodTableCases})`,
    `json-literal canonical ${(summary.jsonLiteralCanonicalExactRate * 100).toFixed(1)}% (${summary.jsonLiteralCanonicalExact}/${summary.jsonLiteralCases})`,
    `numeric-builtin canonical ${(summary.numericBuiltinCanonicalExactRate * 100).toFixed(1)}% (${summary.numericBuiltinCanonicalExact}/${summary.numericBuiltinCases})`,
    `object-global canonical ${(summary.objectGlobalCanonicalExactRate * 100).toFixed(1)}% (${summary.objectGlobalCanonicalExact}/${summary.objectGlobalCases})`,
    `split-string canonical ${(summary.splitStringCanonicalExactRate * 100).toFixed(1)}% (${summary.splitStringCanonicalExact}/${summary.splitStringCases})`,
    `array-projection canonical ${(summary.arrayProjectionCanonicalExactRate * 100).toFixed(1)}% (${summary.arrayProjectionCanonicalExact}/${summary.arrayProjectionCases})`,
    `sequence-split canonical ${(summary.sequenceSplitCanonicalExactRate * 100).toFixed(1)}% (${summary.sequenceSplitCanonicalExact}/${summary.sequenceSplitCases})`,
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

/** 取错误的 stack（若存在），否则退回字符串形式。 */
function thrownText<T>(error: T) {
  if (typeof error === "object" && error !== null && "stack" in error) {
    const stack = error.stack;

    if (stack !== undefined && stack !== null) {
      return String(stack);
    }
  }

  return String(error);
}

const entry = process.argv[1];

if (entry && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${thrownText(error)}\n`);
      process.exitCode = 2;
    });
}
