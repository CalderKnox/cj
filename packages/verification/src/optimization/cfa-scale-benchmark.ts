#!/usr/bin/env node
/**
 * CFA 支配关系规模基准（可重跑）。
 *
 * 目的：量化 `analyzeControlFlow()` 在可控合成 CFG 上的延迟与峰值内存，
 * 证明支配集初始化的复杂度与修复后的线性行为。样本不是随机输入，而是
 * 确定性的“菱形链”（diamond chain）：每个块由 test / true / false / merge
 * 四个节点组成，每个 merge 有两个前驱，支配深度随块数线性增长。
 *
 * 运行：
 *   node packages/verification/dist/optimization/cfa-scale-benchmark.js
 *   node packages/verification/dist/optimization/cfa-scale-benchmark.js --sizes 1000,10000,100000
 *   node packages/verification/dist/optimization/cfa-scale-benchmark.js --repeat 5 --child <size>
 *
 * 每个规模在独立子进程中测量，用 `process.resourceUsage().maxRSS` 记录
 * 峰值 RSS（KB），避免父进程堆污染。输出为 JSON，便于前后对比。
 *
 * 旧版对照：`--legacy` 从 `HEAD:packages/analysis/src/cfa.ts` 取出改前实现到临时
 * 模块再导入，不修改工作树；同一输入、同一环境即可得到相同节点规模的
 * 新旧成对数据。
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import type { CFAAnalysisResult } from "@cj/analysis/cfa.js";

const DEFAULT_SIZES = [1000, 10000, 50000, 100000];
const DEFAULT_REPEAT = 3;
const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_OLD_SPACE_MB = 4_096;
const MAX_BENCHMARK_NODES = 1_000_000;
const MAX_BENCHMARK_REPEAT = 1_000;

interface DiamondNode {
  id: number;
  functionId: number;
  kind: string;
  node: null;
  path: null;
  loc: null;
}

interface DiamondEdge {
  from: number;
  to: number;
  kind: string;
}

interface DiamondCFG {
  id: number;
  kind: "function";
  name: string;
  node: null;
  path: null;
  entry: number;
  exit: number;
  nodes: DiamondNode[];
  edges: DiamondEdge[];
  successors: Map<number, DiamondEdge[]>;
  predecessors: Map<number, DiamondEdge[]>;
  reachable: Set<number>;
  unreachable: number[];
}

interface DiamondCallgraphFunction {
  id: string;
  cfgId: number;
  kind: string;
  name: string;
}

interface DiamondCallgraph {
  schemaVersion: number;
  engine: string;
  complete: boolean;
  limitations: string[];
  functions: DiamondCallgraphFunction[];
  edges: DiamondEdge[];
  calls: DiamondEdge[];
}

/** 基准分析器只需读取的 CFG 拓扑子集。 */
export interface AnalyzableCFG {
  readonly id: number;
  readonly nodes: readonly { readonly id: number }[];
  readonly edges: readonly {
    readonly from: number;
    readonly to: number;
    readonly kind: string;
  }[];
}

/** 基准分析器只需读取的程序夹具子集。 */
export interface AnalyzableFixture {
  readonly program: AnalyzableCFG;
  readonly functions: readonly AnalyzableCFG[];
}

/** 基准分析器只需读取的调用图子集。 */
export interface AnalyzableCallgraph {
  readonly functions: readonly {
    readonly id: string;
    readonly kind: string;
  }[];
}

/** 基准分析器的选项子集。 */
export interface AnalyzableOptions {
  readonly callgraph?: AnalyzableCallgraph | null;
}

/** 被测 `analyzeControlFlow` 的可调用形状。 */
export type AnalyzeControlFlow = (
  fixture: AnalyzableFixture,
  options?: AnalyzableOptions
) => CFAAnalysisResult;

interface Measurement {
  legacy: boolean;
  requestedNodes: number;
  nodes: number;
  edges: number;
  repeat: number;
  medianMs: number;
  minMs: number;
  maxMs: number;
  peakRssKb: number;
  completed: boolean;
  converged: boolean;
  maxDominatorDepth: number;
  limitations: string[];
  failed?: false;
}

interface FailedMeasurement {
  legacy: boolean;
  requestedNodes: number;
  failed: true;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

type Row = Measurement | FailedMeasurement;

/**
 * 构造一个恰好 `blocks * 4 + 2` 个节点的可归约菱形链 CFG。
 */
export function buildDiamondChain(blocks: number) {
  const nodes: DiamondNode[] = [];
  const edges: DiamondEdge[] = [];
  const successors = new Map<number, DiamondEdge[]>();
  const predecessors = new Map<number, DiamondEdge[]>();

  const addNode = (kind: string) => {
    const id = nodes.length;

    nodes.push({ id, functionId: 0, kind, node: null, path: null, loc: null });
    successors.set(id, []);
    predecessors.set(id, []);
    return id;
  };
  const addEdge = (from: number, to: number, kind = "next") => {
    const edge = { from, to, kind };

    edges.push(edge);
    successors.get(from)?.push(edge);
    predecessors.get(to)?.push(edge);
  };

  const entry = addNode("entry");
  let previous = entry;

  for (let index = 0; index < blocks; index++) {
    const test = addNode("test");
    const truthy = addNode("statement");
    const falsy = addNode("statement");
    const merge = addNode("merge");

    addEdge(previous, test);
    addEdge(test, truthy, "true");
    addEdge(test, falsy, "false");
    addEdge(truthy, merge);
    addEdge(falsy, merge);
    previous = merge;
  }

  const exit = addNode("exit");

  addEdge(previous, exit);

  const reachable = new Set(nodes.map((node) => node.id));
  const cfg: DiamondCFG = {
    id: 0,
    kind: "function",
    name: "diamondChain",
    node: null,
    path: null,
    entry,
    exit,
    nodes,
    edges,
    successors,
    predecessors,
    reachable,
    unreachable: [],
  };
  const callgraph: DiamondCallgraph = {
    schemaVersion: 1,
    engine: "cj-callgraph",
    complete: true,
    limitations: [],
    functions: [{ id: "fn0", cfgId: 0, kind: "program", name: "diamondChain" }],
    edges: [],
    calls: [],
  };

  return {
    program: cfg,
    functions: [cfg],
    byId: new Map([[0, cfg]]),
    callgraph,
  };
}

/**
 * 在子进程中测量一个规模。
 */
function measure(
  nodes: number,
  repeat: number,
  analyze: AnalyzeControlFlow,
  legacy: boolean
) {
  const blocks = Math.max(1, Math.floor((nodes - 2) / 4));
  const fixture = buildDiamondChain(blocks);
  const actual = fixture.program.nodes.length;
  const samples: number[] = [];
  let last: CFAAnalysisResult | null = null;

  for (let index = 0; index < repeat; index++) {
    const started = process.hrtime.bigint();

    last = analyze(fixture, { callgraph: fixture.callgraph });
    samples.push(Number(process.hrtime.bigint() - started) / 1_000_000);
  }

  samples.sort((left, right) => left - right);

  if (!last) {
    throw new Error("repeat must be a positive integer");
  }

  if (last.functions.length === 0) {
    throw new Error("analyzer returned no CFA functions");
  }

  return {
    legacy,
    requestedNodes: nodes,
    nodes: actual,
    edges: fixture.program.edges.length,
    repeat,
    medianMs: round(sampleAt(samples, Math.floor(samples.length / 2))),
    minMs: round(sampleAt(samples, 0)),
    maxMs: round(sampleAt(samples, -1)),
    peakRssKb: process.resourceUsage().maxRSS,
    completed: last.complete === true,
    converged: last.functions.every((entry) => entry.converged === true),
    maxDominatorDepth: maxDominatorDepthOf(last),
    limitations: last.limitations,
  };
}

function maxDominatorDepthOf(result: CFAAnalysisResult) {
  let max = 0;

  for (const entry of result.functions) {
    for (const depth of Object.values(entry.dominatorDepth)) {
      if (Number.isFinite(depth) && depth > max) {
        max = depth;
      }
    }
  }

  return Math.max(0, max);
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

function positiveInteger(
  raw: string | undefined,
  option: string,
  maximum: number
) {
  if (raw === undefined || raw.trim().length === 0) {
    throw new Error(`${option} requires a positive integer`);
  }

  const value = Number(raw);

  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${option} requires a positive integer`);
  }

  if (value > maximum) {
    throw new Error(`${option} requires a positive integer <= ${maximum}`);
  }

  return value;
}

function readToken(argv: readonly string[], index: number, option: string) {
  const raw = argv[index];

  if (raw === undefined || raw.trim().length === 0) {
    throw new Error(`${option} requires a positive integer`);
  }

  return raw;
}

function parseSizeList(raw: string) {
  if (raw.trim().length === 0) {
    throw new Error(
      "--sizes requires a comma-separated list of positive integers"
    );
  }

  return raw
    .split(",")
    .map((token) =>
      positiveInteger(token.trim(), "--sizes", MAX_BENCHMARK_NODES)
    );
}

function parseCliOptions(argv: readonly string[]) {
  let legacy = false;
  let sizes: number[] | null = null;
  let repeat: number | null = null;
  let childSize: number | null = null;

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];

    switch (argument) {
      case "--legacy": {
        legacy = true;
        break;
      }

      case "--sizes": {
        if (sizes !== null) {
          throw new Error("--sizes may only be specified once");
        }

        sizes = parseSizeList(readToken(argv, ++index, argument));
        break;
      }

      case "--repeat": {
        if (repeat !== null) {
          throw new Error("--repeat may only be specified once");
        }

        repeat = positiveInteger(
          readToken(argv, ++index, argument),
          argument,
          MAX_BENCHMARK_REPEAT
        );
        break;
      }

      case "--child": {
        if (childSize !== null) {
          throw new Error("--child may only be specified once");
        }

        childSize = positiveInteger(
          readToken(argv, ++index, argument),
          argument,
          MAX_BENCHMARK_NODES
        );
        break;
      }

      default: {
        throw new Error(`unknown argument: ${String(argument)}`);
      }
    }
  }

  return { legacy, sizes, repeat, childSize };
}

/** 解析 `--sizes`；每个 token 必须是正整数，非法输入直接失败。 */
export function parseSizes(argv: readonly string[]) {
  return parseCliOptions(argv).sizes ?? DEFAULT_SIZES;
}

/** 解析 `--repeat`；缺省返回默认值，非法值直接失败。 */
export function parseRepeat(argv: readonly string[]) {
  return parseCliOptions(argv).repeat ?? DEFAULT_REPEAT;
}

/** 解析 `--child <size>`；未处于子进程模式时返回 null。 */
export function parseChildSize(argv: readonly string[]) {
  return parseCliOptions(argv).childSize;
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

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- validates JSON.parse output
function isMeasurement(value: unknown): value is Measurement {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  return (
    booleanField(value, "legacy") &&
    numberField(value, "requestedNodes") &&
    numberField(value, "nodes") &&
    numberField(value, "edges") &&
    numberField(value, "repeat") &&
    numberField(value, "medianMs") &&
    numberField(value, "minMs") &&
    numberField(value, "maxMs") &&
    numberField(value, "peakRssKb") &&
    booleanField(value, "completed") &&
    booleanField(value, "converged") &&
    numberField(value, "maxDominatorDepth") &&
    stringArrayField(value, "limitations") &&
    Reflect.get(value, "failed") !== true
  );
}

function invalidChildRow(
  legacy: boolean,
  requestedNodes: number,
  child: {
    readonly stdout?: string | null;
    readonly stderr?: string | null;
    readonly status?: number | null;
    readonly signal?: NodeJS.Signals | null;
  },
  error: Error | string
) {
  const message = error instanceof Error ? error.message : error;
  const stderr = [child.stderr?.trim(), message]
    .filter((entry): entry is string => Boolean(entry))
    .join("\n");

  return {
    legacy,
    requestedNodes,
    failed: true,
    exitCode: child.status ?? null,
    signal: child.signal ?? null,
    stderr: stderr.split("\n").slice(-4).join(" | "),
  } satisfies FailedMeasurement;
}

/**
 * 加载被测实现：默认用工作树里的 cfa.js；`legacy` 从 HEAD 取出旧版到临时
 * 文件再导入，不修改工作树。
 */
export async function loadAnalyzer(legacy: boolean) {
  if (!legacy) {
    const module = await import("@cj/analysis/cfa.js");

    // SAFETY: both call sites pass a structurally compatible CFG fixture; the
    // analyzer only reads the topology fields declared by `AnalyzableFixture`.
    return module.analyzeControlFlow as AnalyzeControlFlow;
  }

  const source =
    // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixed repo tool, no user input
    execFileSync("git", ["show", "HEAD:packages/analysis/src/cfa.ts"], {
      encoding: "utf8",
    });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-legacy-cfa-"));
  const file = path.join(directory, "cfa.mjs");

  try {
    fs.writeFileSync(file, source, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    const module: { analyzeControlFlow?: AnalyzeControlFlow } = await import(
      pathToFileURL(file).href
    );

    if (typeof module.analyzeControlFlow !== "function") {
      throw new Error("legacy module does not export analyzeControlFlow()");
    }

    return module.analyzeControlFlow;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function format(row: Measurement) {
  return [
    (row.legacy ? "legacy" : "current").padStart(8),
    String(row.nodes).padStart(8),
    String(row.edges).padStart(8),
    String(row.medianMs).padStart(12),
    String(row.peakRssKb).padStart(14),
    String(row.maxDominatorDepth).padStart(8),
    row.completed && row.converged ? "complete" : "degraded",
  ].join("  ");
}

function isDegraded(row: Row) {
  if (row.failed === true) {
    return true;
  }

  return !row.completed || !row.converged;
}

async function main() {
  const argv = process.argv.slice(2);
  const options = parseCliOptions(argv);
  const legacy = options.legacy;
  const childSize = options.childSize;
  const sizes = childSize === null ? (options.sizes ?? DEFAULT_SIZES) : [];
  const repeat = options.repeat ?? DEFAULT_REPEAT;
  const analyzer = await loadAnalyzer(legacy);

  if (childSize !== null) {
    process.stdout.write(
      `${JSON.stringify(measure(childSize, repeat, analyzer, legacy))}\n`
    );
    return;
  }

  const rows: Row[] = [];
  const scriptPath = import.meta.filename;

  for (const size of sizes) {
    const args = [
      scriptPath,
      "--child",
      String(size),
      "--repeat",
      String(repeat),
    ];

    if (legacy) {
      args.push("--legacy");
    }

    const child = spawnSync(
      process.execPath,
      [`--max-old-space-size=${DEFAULT_MAX_OLD_SPACE_MB}`, ...args],
      {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: DEFAULT_TIMEOUT_MS,
      }
    );

    if (child.status !== 0) {
      const stderr = [child.stderr?.trim(), child.error?.message]
        .filter((entry): entry is string => Boolean(entry))
        .join("\n");

      rows.push({
        legacy,
        requestedNodes: size,
        failed: true,
        exitCode: child.status,
        signal: child.signal,
        stderr: stderr.split("\n").slice(-4).join(" | "),
      });
      continue;
    }

    let parsed: unknown;

    try {
      parsed = JSON.parse((child.stdout ?? "").trim());
    } catch (error) {
      rows.push(
        invalidChildRow(
          legacy,
          size,
          child,
          error instanceof Error ? error : String(error)
        )
      );

      continue;
    }

    if (!isMeasurement(parsed)) {
      rows.push(
        invalidChildRow(
          legacy,
          size,
          child,
          new Error("child returned an invalid measurement")
        )
      );
      continue;
    }

    if (
      parsed.legacy !== legacy ||
      parsed.requestedNodes !== size ||
      parsed.repeat !== repeat
    ) {
      rows.push(
        invalidChildRow(
          legacy,
          size,
          child,
          new Error("child measurement identity mismatch")
        )
      );
      continue;
    }

    rows.push(parsed);
  }

  if (rows.some(isDegraded)) {
    process.exitCode = 1;
  }

  const header = [
    "version".padStart(8),
    "nodes".padStart(8),
    "edges".padStart(8),
    "median ms".padStart(12),
    "peak RSS KB".padStart(14),
    "max depth".padStart(8),
    "status",
  ].join("  ");

  process.stderr.write(`${header}\n`);

  for (const row of rows) {
    if (row.failed) {
      process.stderr.write(
        `${String(row.legacy ? "legacy" : "current").padStart(8)}  ${String(row.requestedNodes).padStart(8)}  FAILED exit=${row.exitCode} signal=${row.signal ?? "-"} ${row.stderr}\n`
      );
    } else {
      process.stderr.write(`${format(row)}\n`);
    }
  }

  process.stdout.write(
    `${JSON.stringify({ repeat, legacy, rows }, null, 2)}\n`
  );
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
