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
  module?: string | null;
  config: string;
  bytes: number;
  medianMs: number;
  peakRssKb: number;
  functions: number;
  complete: boolean;
  reasons: string[];
  failed?: false;
}

interface CfaRow {
  label: string;
  legacy: boolean;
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

function sha256(file: string) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(file))
    .digest("hex");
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
  const code = fs.readFileSync(file, "utf8");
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
    sha256: sha256(file),
    bytes: Buffer.byteLength(code),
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
 * 子进程：测量同一 bundle 的 CFA 阶段。
 */
async function measureCfa(file: string, legacy: boolean, repeat: number) {
  const code = fs.readFileSync(file, "utf8");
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
    sha256: sha256(file),
    bytes: Buffer.byteLength(code),
    repeat,
    durations: samples.map(round),
    ...summarize(samples),
    peakRssKb: process.resourceUsage().maxRSS,
    functions: fixture.functions.length,
    programNodes: fixture.program.nodes.length,
    totalNodes: sizes.reduce((sum, size) => sum + size, 0),
    maxFunctionNodes: Math.max(0, ...sizes),
    complete: last.complete === true,
    limitations: last.limitations,
  };
}

const optionValue: (
  argv: string[],
  name: string,
  fallback: string | null
) => string | null = (argv, name, fallback) => {
  const index = argv.indexOf(name);

  return index === -1 ? fallback : (argv[index + 1] ?? fallback);
};

const runChild: <T>(args: string[], limits: ChildLimits) => T | ChildFailure = (
  args,
  limits
) => {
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

  if (child.status !== 0) {
    return {
      failed: true,
      stopped: timedOut
        ? "timeout"
        : child.signal
          ? `signal:${child.signal}`
          : `exit:${child.status}`,
      exitCode: child.status,
      signal: child.signal,
      timedOut,
      thresholds: { ...limits },
      stderr: (child.stderr ?? "").trim().split("\n").slice(-6).join(" | "),
    };
  }

  return {
    ...JSON.parse(child.stdout.trim()),
    stopped: null,
    exitCode: 0,
    signal: null,
    timedOut: false,
    thresholds: { ...limits },
  };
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
    new URL(import.meta.url).pathname,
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

async function main() {
  const argv = process.argv;
  const file =
    optionValue(argv, "--file", "sample/mssdk.min.js") ?? "sample/mssdk.min.js";
  const repeat = Number(optionValue(argv, "--repeat", "3"));
  const timeoutMs = Number(
    optionValue(argv, "--timeout-ms", String(DEFAULT_TIMEOUT_MS))
  );
  const maxOldSpaceMb = Number(
    optionValue(argv, "--max-old-space-mb", String(DEFAULT_MAX_OLD_SPACE_MB))
  );
  const limits: ChildLimits = { timeoutMs, maxOldSpaceMb };
  const modulePath = path.resolve(
    optionValue(argv, "--module", DEFAULT_MODULE) ?? DEFAULT_MODULE
  );

  if (argv.includes("--child")) {
    const mode = optionValue(argv, "--mode", "investigate");
    const configName = optionValue(argv, "--config", "default") ?? "default";
    const legacy = argv.includes("--legacy");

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

  const configs = (optionValue(argv, "--config", "default,no-cpg") ?? "")
    .split(",")
    .filter((name) => name in CONFIGS);
  const baselineModuleOption = optionValue(argv, "--baseline-module", null);
  const baselineModule = baselineModuleOption
    ? path.resolve(baselineModuleOption)
    : null;
  const groups = [{ label: "current", module: modulePath }];

  if (baselineModule) {
    groups.push({ label: "baseline", module: baselineModule });
  }

  const withCfa = argv.includes("--cfa");
  const investigateRows: (InvestigateRow | ChildFailure)[] = [];
  const cfaRows: (CfaRow | ChildFailure)[] = [];

  for (const group of groups) {
    for (const configName of configs) {
      const row = runChild<InvestigateRow>(
        childArgs(file, "investigate", configName, repeat, false, group.module),
        limits
      );

      row.label = group.label;
      row.module = group.module;
      investigateRows.push(row);
    }
  }

  if (withCfa) {
    const currentRow = runChild<CfaRow>(
      childArgs(file, "cfa", "default", repeat, false, null),
      limits
    );
    const legacyRow = runChild<CfaRow>(
      childArgs(file, "cfa", "default", repeat, true, null),
      limits
    );

    currentRow.label = "current";
    legacyRow.label = "legacy";
    cfaRows.push(currentRow, legacyRow);
  }

  const result = {
    file,
    sha256: sha256(file),
    bytes: fs.statSync(file).size,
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
