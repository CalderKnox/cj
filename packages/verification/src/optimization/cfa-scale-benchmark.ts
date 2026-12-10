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
    maxDominatorDepth: Math.max(
      0,
      ...last.functions.flatMap((entry) => Object.values(entry.dominatorDepth))
    ),
    limitations: last.limitations,
  };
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

function parseSizes(argv: string[]) {
  const index = argv.indexOf("--sizes");

  if (index === -1) {
    return DEFAULT_SIZES;
  }

  const raw = argv[index + 1];

  if (raw === undefined) {
    throw new Error("--sizes requires a comma-separated value");
  }

  return raw
    .split(",")
    .map(Number)
    .filter((value) => Number.isInteger(value) && value > 0);
}

function parseRepeat(argv: string[]) {
  const index = argv.indexOf("--repeat");

  if (index === -1) {
    return DEFAULT_REPEAT;
  }

  const value = Number(argv[index + 1]);

  return Number.isInteger(value) && value > 0 ? value : DEFAULT_REPEAT;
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
  const file = path.join(os.tmpdir(), `cj-legacy-cfa-${process.pid}.mjs`);

  fs.writeFileSync(file, source, "utf8");

  try {
    const module: { analyzeControlFlow?: AnalyzeControlFlow } = await import(
      pathToFileURL(file).href
    );

    if (typeof module.analyzeControlFlow !== "function") {
      throw new Error("legacy module does not export analyzeControlFlow()");
    }

    return module.analyzeControlFlow;
  } finally {
    fs.rmSync(file, { force: true });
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

async function main() {
  const argv = process.argv;
  const legacy = argv.includes("--legacy");
  const analyzer = await loadAnalyzer(legacy);
  const childIndex = argv.indexOf("--child");

  if (childIndex !== -1) {
    const size = Number(argv[childIndex + 1]);

    process.stdout.write(
      `${JSON.stringify(measure(size, parseRepeat(argv), analyzer, legacy))}\n`
    );
    return;
  }

  const sizes = parseSizes(argv);
  const repeat = parseRepeat(argv);
  const rows: Row[] = [];

  for (const size of sizes) {
    const args = [
      new URL(import.meta.url).pathname,
      "--child",
      String(size),
      "--repeat",
      String(repeat),
    ];

    if (legacy) {
      args.push("--legacy");
    }

    const child = spawnSync(process.execPath, args, {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });

    if (child.status !== 0) {
      rows.push({
        legacy,
        requestedNodes: size,
        failed: true,
        exitCode: child.status,
        signal: child.signal,
        stderr: (child.stderr ?? "").trim().split("\n").slice(-4).join(" | "),
      });
      continue;
    }

    const parsed: Measurement = JSON.parse(child.stdout.trim());

    rows.push(parsed);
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
