#!/usr/bin/env node
/**
 * 真实仓库 bundle 的只读洞察基准（可重跑）。
 *
 * 用 `investigate()` 真实入口测量仓库内 bundle 的端到端耗时、峰值 RSS、
 * `complete` 与降级原因；用同一 bundle 的 CFG 再测量改前 / 改后 CFA 阶段，
 * 得到相同节点规模的可比数据。`--legacy` 的改前实现从 `HEAD:packages/analysis/src/cfa.ts`
 * 取到临时模块，不修改工作树。
 *
 * 运行（仓库根目录）：
 *   node packages/verification/dist/optimization/investigate-bundle-benchmark.js \
 *     --file sample/mssdk.min.js --repeat 3 --config default,no-cpg --cfa
 *
 * 改前 / 改后端到端：把 HEAD 只读导出到临时目录后，用
 * `--baseline-module <dir>/packages/analysis/src/insight.ts` 指定旧版入口；同一文件、
 * 配置、重复次数与 import 边界对测。每个子进程都有 `--timeout-ms` 与
 * `--max-old-space-mb` 停机阈值，超时 / OOM / 非零退出会记录 `stopped`。
 *
 * 每个配置 / 版本在独立子进程中测量，用 `process.resourceUsage().maxRSS`
 * 记录峰值 RSS（KB），避免相互污染。
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildCallGraph } from "@cj/analysis/callgraph.js";
import type { CFAAnalysisResult } from "@cj/analysis/cfa.js";
import type {
  Investigate,
  InvestigationResult,
} from "@cj/analysis/insight-types.js";

import { buildFixture } from "../analysis/helpers.js";
import { loadAnalyzer } from "./cfa-scale-benchmark.js";
import type { AnalyzeControlFlow } from "./cfa-scale-benchmark.js";

const CONFIGS = Object.freeze({
  default: { insight: { includeReport: true } },
  "no-cpg": { cpg: false },
});

const DEFAULT_MODULE = fileURLToPath(
  new URL("../../../../packages/analysis/src/insight.ts", import.meta.url)
);
const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_OLD_SPACE_MB = 4_096;
const MAX_BENCHMARK_REPEAT = 1_000;
const MAX_BENCHMARK_TIMEOUT_MS = 86_400_000;
const MAX_BENCHMARK_OLD_SPACE_MB = 1_048_576;

interface ChildLimits {
  timeoutMs: number;
  maxOldSpaceMb: number;
}

interface ChildFailure {
  failed: true;
  stopped: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  thresholds: ChildLimits;
  stderr: string;
  label?: string;
  module?: string | null;
}

interface InvestigateRow {
  label: string;
  file: string;
  module: string;
  config: string;
  sha256: string;
  bytes: number;
  repeat: number;
  medianMs: number;
  peakRssKb: number;
  functions: number;
  complete: boolean;
  reasons: string[];
  failed?: false;
}

interface BenchmarkArgs {
  file: string;
  repeat: number;
  timeoutMs: number;
  maxOldSpaceMb: number;
  module: string;
  baselineModule: string | null;
  configs: string[];
  configName: string;
  mode: "investigate" | "cfa";
  legacy: boolean;
  cfa: boolean;
  child: boolean;
}

interface CfaRow {
  label: string;
  legacy: boolean;
  file: string;
  sha256: string;
  bytes: number;
  repeat: number;
  totalNodes: number;
  maxFunctionNodes: number;
  medianMs: number;
  peakRssKb: number;
  complete: boolean;
  failed?: false;
}

function round(value: number) {
  return Math.round(value * 100) / 100;
}

function sampleAt(samples: number[], index: number) {
  const value = samples.at(index);

  if (value === undefined) {
    throw new Error("no samples recorded");
  }

  return value;
}

function digestBytes(bytes: Uint8Array) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function readSourceFile(file: string) {
  const raw = fs.readFileSync(file);

  return {
    code: raw.toString("utf8"),
    sha256: digestBytes(raw),
    bytes: raw.length,
  };
}

function summarize(samples: number[]) {
  const sorted = [...samples].sort((left, right) => left - right);

  return {
    medianMs: round(sampleAt(sorted, Math.floor(sorted.length / 2))),
    minMs: round(sampleAt(sorted, 0)),
    maxMs: round(sampleAt(sorted, -1)),
  };
}

function resolveConfig(configName: string) {
  switch (configName) {
    case "default": {
      return CONFIGS.default;
    }
    case "no-cpg": {
      return CONFIGS["no-cpg"];
    }
    default: {
      throw new Error(`unknown config: ${configName}`);
    }
  }
}

/**
 * 以绝对路径导入指定版本的洞察入口；改前 / 改后使用同一边界。
 */
async function loadInvestigate(modulePath: string) {
  const module: { investigate?: Investigate } = await import(
    pathToFileURL(modulePath).href
  );

  if (typeof module.investigate !== "function") {
    throw new Error(`${modulePath} does not export investigate()`);
  }

  return module.investigate;
}

/**
 * 子进程：测量 `investigate()`。
 */
function measureInvestigate(
  file: string,
  configName: string,
  repeat: number,
  investigate: Investigate,
  modulePath: string
) {
  const source = readSourceFile(file);
  const code = source.code;
  const options = resolveConfig(configName);
  const samples: number[] = [];
  let last: InvestigationResult | null = null;

  for (let index = 0; index < repeat; index++) {
    const started = process.hrtime.bigint();

    last = investigate(code, options);
    samples.push(Number(process.hrtime.bigint() - started) / 1_000_000);
  }

  if (!last) {
    throw new Error("repeat must be a positive integer");
  }

  return {
    mode: "investigate",
    module: modulePath,
    config: configName,
    file,
    sha256: source.sha256,
    bytes: source.bytes,
    repeat,
    durations: samples.map(round),
    ...summarize(samples),
    peakRssKb: process.resourceUsage().maxRSS,
    complete: last.complete === true,
    assessment: last.judgement.assessment,
    risk: last.judgement.risk,
    reasons: last.judgement.reasons,
    limitations: last.limitations,
    constraints: last.model.constraints,
    types: last.model.types,
    cpg: last.model.cpg,
    functions: last.model.functions.length,
    analyses: last.analysis,
  };
}

/**
 * 供性能实验复用的单文件 investigate 测量入口。
 *
 * 复用本文件的默认模块路径、配置解析、重复采样与峰值 RSS 框架。
 */
export async function measureInvestigateFile(
  file: string,
  configName = "default",
  repeat = 3
) {
  const modulePath = DEFAULT_MODULE;
  const investigate = await loadInvestigate(modulePath);

  return measureInvestigate(file, configName, repeat, investigate, modulePath);
}

/**
 * 子进程：测量同一 bundle 的 CFA 阶段。
 */
async function measureCfa(file: string, legacy: boolean, repeat: number) {
  const source = readSourceFile(file);
  const code = source.code;
  const fixture = buildFixture(code, { sourceType: "script" });
  const callgraph = buildCallGraph(fixture);
  const analyze: AnalyzeControlFlow = await loadAnalyzer(legacy);
  const sizes = fixture.functions.map((cfg) => cfg.nodes.length);
  const samples: number[] = [];
  let last: CFAAnalysisResult | null = null;

  for (let index = 0; index < repeat; index++) {
    const started = process.hrtime.bigint();

    last = analyze(fixture, { callgraph });
    samples.push(Number(process.hrtime.bigint() - started) / 1_000_000);
  }

  if (!last) {
    throw new Error("repeat must be a positive integer");
  }

  return {
    mode: "cfa",
    legacy,
    file,
    sha256: source.sha256,
    bytes: source.bytes,
    repeat,
    durations: samples.map(round),
    ...summarize(samples),
    peakRssKb: process.resourceUsage().maxRSS,
    functions: fixture.functions.length,
    programNodes: fixture.program.nodes.length,
    totalNodes: sizes.reduce((sum, size) => sum + size, 0),
    maxFunctionNodes: maxOf(sizes),
    complete: last.complete === true,
    limitations: last.limitations,
  };
}

function maxOf(values: readonly number[]) {
  let max = 0;

  for (const value of values) {
    if (Number.isFinite(value) && value > max) {
      max = value;
    }
  }

  return max;
}

function readValue(argv: readonly string[], index: number, option: string) {
  const value = argv[index];

  if (value === undefined || value.length === 0 || value.startsWith("--")) {
    throw new Error(`${option} requires a non-empty value`);
  }

  return value;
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

function parseConfigList(raw: string) {
  const names = raw.split(",").map((name) => name.trim());

  if (names.length === 0 || names.some((name) => name.length === 0)) {
    throw new Error("--config requires a non-empty comma-separated value");
  }

  for (const name of names) {
    resolveConfig(name);
  }

  return names;
}

/** 解析 CLI 参数；未知标志、缺失值与非法数值直接失败。 */
export function parseArgs(argv: readonly string[]) {
  let file: string | null = null;
  let repeat = 3;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let maxOldSpaceMb = DEFAULT_MAX_OLD_SPACE_MB;
  let modulePath: string | null = null;
  let baselineModule: string | null = null;
  let configRaw: string | null = null;
  let mode: "investigate" | "cfa" = "investigate";
  let legacy = false;
  let cfa = false;
  let child = false;

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];

    switch (argument) {
      case "--child": {
        child = true;
        break;
      }

      case "--legacy": {
        legacy = true;
        break;
      }

      case "--cfa": {
        cfa = true;
        break;
      }

      case "--file": {
        file = readValue(argv, ++index, argument);
        break;
      }

      case "--repeat": {
        repeat = positiveInteger(argv[++index], argument, MAX_BENCHMARK_REPEAT);
        break;
      }

      case "--timeout-ms": {
        timeoutMs = positiveInteger(
          argv[++index],
          argument,
          MAX_BENCHMARK_TIMEOUT_MS
        );
        break;
      }

      case "--max-old-space-mb": {
        maxOldSpaceMb = positiveInteger(
          argv[++index],
          argument,
          MAX_BENCHMARK_OLD_SPACE_MB
        );
        break;
      }

      case "--module": {
        modulePath = readValue(argv, ++index, argument);
        break;
      }

      case "--baseline-module": {
        baselineModule = readValue(argv, ++index, argument);
        break;
      }

      case "--config": {
        configRaw = readValue(argv, ++index, argument);
        break;
      }

      case "--mode": {
        const value = readValue(argv, ++index, argument);

        if (value !== "investigate" && value !== "cfa") {
          throw new Error("--mode must be investigate or cfa");
        }

        mode = value;
        break;
      }

      default: {
        throw new Error(`unknown argument: ${String(argument)}`);
      }
    }
  }

  const configs = parseConfigList(
    configRaw ?? (child ? "default" : "default,no-cpg")
  );

  if (child && configs.length !== 1) {
    throw new Error("--config in --child mode must name a single config");
  }

  return {
    file: file ?? "sample/mssdk.min.js",
    repeat,
    timeoutMs,
    maxOldSpaceMb,
    module: path.resolve(modulePath ?? DEFAULT_MODULE),
    baselineModule:
      baselineModule === null ? null : path.resolve(baselineModule),
    configs,
    configName: configs[0] ?? "default",
    mode,
    legacy,
    cfa,
    child,
  } satisfies BenchmarkArgs;
}

// oxlint-disable-next-line anti-slop/no-object-parameters -- Reflect reads fields from JSON-parsed payloads
function booleanField(object: object, key: string) {
  return typeof Reflect.get(object, key) === "boolean";
}

// oxlint-disable-next-line anti-slop/no-object-parameters -- Reflect reads fields from JSON-parsed payloads
function numberField(object: object, key: string) {
  const value = Reflect.get(object, key);

  return typeof value === "number" && Number.isFinite(value);
}

// oxlint-disable-next-line anti-slop/no-object-parameters -- Reflect reads fields from JSON-parsed payloads
function stringArrayField(object: object, key: string) {
  const value = Reflect.get(object, key);

  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  );
}

// oxlint-disable-next-line anti-slop/no-object-parameters -- Reflect reads fields from JSON-parsed payloads
function hexDigestField(object: object, key: string) {
  const value = Reflect.get(object, key);

  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

// oxlint-disable-next-line anti-slop/no-object-parameters -- Reflect reads fields from JSON-parsed payloads
function integerField(object: object, key: string, minimum: number) {
  const value = Reflect.get(object, key);

  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= minimum
  );
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- validates JSON.parse output
function isInvestigateRow(value: unknown): value is InvestigateRow {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  return (
    Reflect.get(value, "mode") === "investigate" &&
    typeof Reflect.get(value, "file") === "string" &&
    typeof Reflect.get(value, "module") === "string" &&
    typeof Reflect.get(value, "config") === "string" &&
    hexDigestField(value, "sha256") &&
    integerField(value, "bytes", 0) &&
    integerField(value, "repeat", 1) &&
    numberField(value, "medianMs") &&
    numberField(value, "peakRssKb") &&
    numberField(value, "functions") &&
    booleanField(value, "complete") &&
    stringArrayField(value, "reasons")
  );
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- validates JSON.parse output
function isCfaRow(value: unknown): value is CfaRow {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  return (
    Reflect.get(value, "mode") === "cfa" &&
    booleanField(value, "legacy") &&
    typeof Reflect.get(value, "file") === "string" &&
    hexDigestField(value, "sha256") &&
    integerField(value, "bytes", 0) &&
    integerField(value, "repeat", 1) &&
    numberField(value, "totalNodes") &&
    numberField(value, "maxFunctionNodes") &&
    numberField(value, "medianMs") &&
    numberField(value, "peakRssKb") &&
    booleanField(value, "complete")
  );
}

/** Expected identity fields bound to an investigate child row. */
export interface InvestigateExpectation {
  file: string;
  module: string;
  config: string;
  sha256: string;
  bytes: number;
  repeat: number;
}

/** Expected identity fields bound to a CFA child row. */
export interface CfaExpectation {
  file: string;
  sha256: string;
  bytes: number;
  repeat: number;
  legacy: boolean;
}

// oxlint-disable-next-line anti-slop/no-object-parameters -- identity binding compares named request fields
function assertInvestigateIdentity(
  row: InvestigateRow,
  expected: InvestigateExpectation
) {
  const mismatches: string[] = [];

  if (row.file !== expected.file) mismatches.push("file");
  if (row.module !== expected.module) mismatches.push("module");
  if (row.config !== expected.config) mismatches.push("config");
  if (row.sha256 !== expected.sha256) mismatches.push("sha256");
  if (row.bytes !== expected.bytes) mismatches.push("bytes");
  if (row.repeat !== expected.repeat) mismatches.push("repeat");

  if (mismatches.length > 0) {
    throw new Error(
      `child investigate row identity mismatch: ${mismatches.join(", ")}`
    );
  }
}

// oxlint-disable-next-line anti-slop/no-object-parameters -- identity binding compares named request fields
function assertCfaIdentity(row: CfaRow, expected: CfaExpectation) {
  const mismatches: string[] = [];

  if (row.file !== expected.file) mismatches.push("file");
  if (row.legacy !== expected.legacy) mismatches.push("legacy");
  if (row.sha256 !== expected.sha256) mismatches.push("sha256");
  if (row.bytes !== expected.bytes) mismatches.push("bytes");
  if (row.repeat !== expected.repeat) mismatches.push("repeat");

  if (mismatches.length > 0) {
    throw new Error(
      `child CFA row identity mismatch: ${mismatches.join(", ")}`
    );
  }
}

/**
 * Parse an investigate child row and bind it to the request identity.
 */
// oxlint-disable-next-line anti-slop/no-object-parameters -- expected identity is a named request contract
export function parseInvestigateOutput(
  stdout: string,
  expected: InvestigateExpectation
) {
  const parsed: unknown = JSON.parse(stdout.trim());

  if (!isInvestigateRow(parsed)) {
    throw new Error("child returned an invalid investigate row");
  }

  assertInvestigateIdentity(parsed, expected);

  return parsed;
}

/**
 * Parse a CFA child row and bind it to the request identity.
 */
// oxlint-disable-next-line anti-slop/no-object-parameters -- expected identity is a named request contract
export function parseCfaOutput(stdout: string, expected: CfaExpectation) {
  const parsed: unknown = JSON.parse(stdout.trim());

  if (!isCfaRow(parsed)) {
    throw new Error("child returned an invalid CFA row");
  }

  assertCfaIdentity(parsed, expected);

  return parsed;
}

const runChild: <T>(
  args: string[],
  limits: ChildLimits,
  parse: (stdout: string) => T
) => T | ChildFailure = (args, limits, parse) => {
  const child = spawnSync(
    process.execPath,
    [`--max-old-space-size=${limits.maxOldSpaceMb}`, ...args],
    {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      timeout: limits.timeoutMs,
    }
  );
  const timedOut =
    child.error !== undefined &&
    "code" in child.error &&
    child.error.code === "ETIMEDOUT";

  if (child.status !== 0 || child.error !== undefined) {
    const stderr = [child.stderr?.trim(), child.error?.message]
      .filter((entry): entry is string => Boolean(entry))
      .join("\n");

    return {
      failed: true,
      stopped: timedOut
        ? "timeout"
        : child.signal
          ? `signal:${child.signal}`
          : child.error
            ? `error:${String(child.error.name || "spawn")}`
            : `exit:${String(child.status)}`,
      exitCode: child.status,
      signal: child.signal,
      timedOut,
      thresholds: { ...limits },
      stderr: stderr.split("\n").slice(-6).join(" | "),
    };
  }

  try {
    const row = parse(child.stdout ?? "");

    return {
      ...row,
      stopped: null,
      exitCode: 0,
      signal: null,
      timedOut: false,
      thresholds: { ...limits },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return {
      failed: true,
      stopped: "invalid-output",
      exitCode: child.status,
      signal: child.signal,
      timedOut: false,
      thresholds: { ...limits },
      stderr: message,
    };
  }
};

/**
 * 构造子进程参数。
 */
function childArgs(
  file: string,
  mode: string,
  configName: string,
  repeat: number,
  legacy: boolean,
  modulePath: string | null
) {
  const args = [
    import.meta.filename,
    "--child",
    "--file",
    file,
    "--mode",
    mode,
    "--config",
    configName,
    "--repeat",
    String(repeat),
  ];

  if (legacy) {
    args.push("--legacy");
  }

  if (mode === "investigate" && modulePath) {
    args.push("--module", modulePath);
  }

  return args;
}

function formatInvestigate(row: InvestigateRow) {
  return [
    (row.label ?? "?").padEnd(9),
    row.config.padEnd(10),
    String(row.bytes).padStart(9),
    String(row.medianMs).padStart(10),
    String(row.peakRssKb).padStart(12),
    String(row.functions).padStart(6),
    row.complete ? "complete" : "degraded",
    (row.reasons ?? []).join(","),
  ].join("  ");
}

function formatCfa(row: CfaRow) {
  return [
    (row.legacy ? "legacy" : "current").padEnd(10),
    String(row.totalNodes).padStart(9),
    String(row.maxFunctionNodes).padStart(8),
    String(row.medianMs).padStart(10),
    String(row.peakRssKb).padStart(12),
    row.complete ? "complete" : "degraded",
  ].join("  ");
}

function requireFile(file: string) {
  if (!fs.existsSync(file)) {
    throw new Error(`--file does not exist: ${file}`);
  }

  if (!fs.statSync(file).isFile()) {
    throw new Error(`--file is not a regular file: ${file}`);
  }
}

function isDegradedRow(row: InvestigateRow | CfaRow | ChildFailure) {
  if (row.failed === true) {
    return true;
  }

  return !row.complete;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const {
    file,
    repeat,
    timeoutMs,
    maxOldSpaceMb,
    module: modulePath,
    baselineModule,
    configs,
    configName,
    mode,
    legacy,
    cfa: withCfa,
    child,
  } = args;
  const limits: ChildLimits = { timeoutMs, maxOldSpaceMb };

  requireFile(file);

  if (child) {
    if (mode === "cfa") {
      process.stdout.write(
        `${JSON.stringify(await measureCfa(file, legacy, repeat))}\n`
      );
      return;
    }

    const investigate = await loadInvestigate(modulePath);

    process.stdout.write(
      `${JSON.stringify(
        measureInvestigate(file, configName, repeat, investigate, modulePath)
      )}\n`
    );
    return;
  }

  const source = readSourceFile(file);
  const groups = [{ label: "current", module: modulePath }];

  if (baselineModule) {
    groups.push({ label: "baseline", module: baselineModule });
  }

  const investigateRows: (InvestigateRow | ChildFailure)[] = [];
  const cfaRows: (CfaRow | ChildFailure)[] = [];

  for (const group of groups) {
    for (const name of configs) {
      const row = runChild(
        childArgs(file, "investigate", name, repeat, false, group.module),
        limits,
        (stdout) =>
          parseInvestigateOutput(stdout, {
            file,
            module: group.module,
            config: name,
            sha256: source.sha256,
            bytes: source.bytes,
            repeat,
          })
      );

      row.label = group.label;
      row.module = group.module;
      investigateRows.push(row);
    }
  }

  if (withCfa) {
    for (const legacyValue of [false, true]) {
      const row = runChild(
        childArgs(file, "cfa", "default", repeat, legacyValue, null),
        limits,
        (stdout) =>
          parseCfaOutput(stdout, {
            file,
            sha256: source.sha256,
            bytes: source.bytes,
            repeat,
            legacy: legacyValue,
          })
      );

      row.label = legacyValue ? "legacy" : "current";
      cfaRows.push(row);
    }
  }

  const result = {
    file,
    sha256: source.sha256,
    bytes: source.bytes,
    repeat,
    environment: {
      node: process.version,
      platform: `${process.platform}/${process.arch}`,
    },
    thresholds: limits,
    modules: { current: modulePath, baseline: baselineModule },
    investigate: investigateRows,
    cfa: cfaRows,
  };

  if (investigateRows.some(isDegradedRow) || cfaRows.some(isDegradedRow)) {
    process.exitCode = 1;
  }

  process.stderr.write(
    `bundle ${file}  sha256=${result.sha256}  bytes=${result.bytes}\n`
  );
  process.stderr.write(
    `thresholds timeout=${timeoutMs}ms max-old-space=${maxOldSpaceMb}MB\n`
  );
  process.stderr.write(
    "investigate  version    config      bytes   median ms  peak RSS KB  funcs  status    reasons\n"
  );

  for (const row of investigateRows) {
    process.stderr.write(
      row.failed
        ? `  STOPPED ${row.label} ${row.stopped} exit=${row.exitCode} ${row.stderr}\n`
        : `${formatInvestigate(row)}\n`
    );
  }

  if (withCfa) {
    process.stderr.write(
      "CFA stage    version    nodes  max fn ms  median ms  peak RSS KB  status\n"
    );

    for (const row of cfaRows) {
      process.stderr.write(
        row.failed
          ? `  STOPPED ${row.label} ${row.stopped} exit=${row.exitCode} ${row.stderr}\n`
          : `${formatCfa(row)}\n`
      );
    }
  }

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 1;
  });
}
