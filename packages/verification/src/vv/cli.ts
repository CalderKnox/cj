#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { deobfuscateAsync } from "cj";

import { loadConfig, validateConfig } from "./config.js";
import type { LoadedCorpus, LoadCorpusOptions } from "./corpus/index.js";
import { loadCorpus } from "./corpus/index.js";
import type {
  ArtifactMap,
  EvidenceManifest,
  StageArtifact,
} from "./evidence.js";
import {
  createEvidenceWriter,
  createRunId,
  findLatestReportDir,
  loadArtifacts,
  loadManifest,
} from "./evidence.js";
import { collectEnvironment } from "./harness/environment.js";
import type { VvEnvironment } from "./harness/environment.js";
import { hashJson } from "./harness/stable.js";
import type { TestRunner } from "./harness/test-runner.js";
import { runVitest } from "./harness/test-runner.js";
import { renderConsoleSummary, renderMarkdown } from "./report.js";
import { buildManifest, createContext, runStage, runStages } from "./run.js";
import type { StageName } from "./stage-order.js";
import { STAGE_ORDER } from "./stage-order.js";

/** CLI 帮助文本；同时作为 `--help` 与用法错误的输出。 */
export const HELP = `Usage: cj-vv <command> [options]

Strict Verification & Validation for the cj deobfuscator.

Commands:
  detect     检测   Static defect detection and baseline drift
  test       测试   Run the project test suite
  verify     验证   Differential semantics, idempotency, determinism, structure
  evaluate   评估   Transformation quality, size, timing, residue metrics
  confirm    确认   Evidence integrity, reproducibility, requirements traceability
  accept     验收   Apply acceptance criteria and emit the final verdict
  all        Run all six stages in order (default workflow)

Options:
  --corpus <file>       JSON / ESM corpus (default: built-in + sample/mssdk.min.js)
  --config <file>       Config JSON (default: packages/verification/src/vv/config.json if present)
  --out <dir>           Evidence output dir; for confirm/accept, input dir
  --only <ids>          Comma-separated corpus case ids
  --skip <stages>       Comma-separated stages to skip in "all"
  --timeout <ms>        Per-execution vm timeout for verify
  --update-baseline     Rewrite the detection baseline after this run
  --baseline <file>     Override the baseline path
  --no-baseline         Disable baseline comparison
  --strict              Force strict mode
  --no-strict           Disable strict mode
  --approver <name>     Record the acceptance approver
  --note <text>         Record an acceptance note
  --json                Print a machine-readable summary
  --force               Allow writing into a non-empty evidence dir
  -h, --help            Show this help

Exit codes:
  0  pass / accepted
  1  failed / rejected
  2  usage, config or evidence error
`;

/** V&V CLI 命令。 */
export type VvCommand =
  | "detect"
  | "test"
  | "verify"
  | "evaluate"
  | "confirm"
  | "accept"
  | "all";

/** `--help` 的返回值。 */
export interface VvHelpArgs {
  help: true;
}

/** 解析后的 CLI 参数。 */
export interface VvArgs {
  command: VvCommand | null;
  corpus: string | null;
  config: string | null;
  out: string | null;
  only: string[] | null;
  skip: StageName[];
  timeout: number | null;
  updateBaseline: boolean;
  baseline: string | null;
  noBaseline: boolean;
  strict: boolean | null;
  approver: string | null;
  note: string | null;
  json: boolean;
  force: boolean;
}

/** 解析结果：参数或 help 短路。 */
export type ParsedVvArgs = VvArgs | VvHelpArgs;

/** 可写文本流；`process.stdout` / `process.stderr` 与测试桩都满足。 */
export interface VvTextWriter {
  write: (chunk: string) => void;
}

/** CLI 的 IO 注入点。 */
export interface VvIo {
  stdout?: VvTextWriter;
  stderr?: VvTextWriter;
}

/** CLI 的依赖注入点，供 V&V 自测离线运行。 */
export interface VvCliDependencies {
  cwd?: string;
  now?: () => Date;
  deobfuscateAsync?: typeof deobfuscateAsync;
  testRunner?: TestRunner;
  loadCorpus?: (options: LoadCorpusOptions) => Promise<LoadedCorpus>;
  environment?: VvEnvironment;
}

/** 写入 JSON / 控制台摘要所需的上下文。 */
interface WriteOutputOptions {
  parsed: VvArgs;
  stdout: VvTextWriter;
  command: VvCommand;
  outDir: string;
  artifacts: ArtifactMap;
  acceptance: StageArtifact | null;
  exitCode: number;
  corpus: LoadedCorpus;
  configHash: string;
}

/** 对既有证据目录运行 confirm / accept 所需的上下文。 */
interface ExistingEvidenceOptions {
  command: "confirm" | "accept";
  parsed: VvArgs;
  config: ReturnType<typeof loadConfig>["config"];
  configHash: string;
  corpus: LoadedCorpus;
  cwd: string;
  now: () => Date;
  deobfuscate: typeof deobfuscateAsync;
  deps: VvCliDependencies;
  stdout: VvTextWriter;
  stderr: VvTextWriter;
}

const COMMANDS = new Set<string>([
  "detect",
  "test",
  "verify",
  "evaluate",
  "confirm",
  "accept",
  "all",
]);

const VALUE_FLAGS = new Set([
  "--corpus",
  "--config",
  "--out",
  "--only",
  "--skip",
  "--timeout",
  "--baseline",
  "--approver",
  "--note",
]);

/**
 * 解析 CLI 参数。与 packages/cj/src/cli.ts 一致：不产生 IO / 退出码副作用。
 */
export function parseVvArgs(argv: readonly string[]) {
  const parsed: VvArgs = {
    command: null,
    corpus: null,
    config: null,
    out: null,
    only: null,
    skip: [],
    timeout: null,
    updateBaseline: false,
    baseline: null,
    noBaseline: false,
    strict: null,
    approver: null,
    note: null,
    json: false,
    force: false,
  };

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];

    if (arg === undefined) {
      break;
    }

    switch (arg) {
      case "-h":
      case "--help": {
        return { help: true } satisfies VvHelpArgs;
      }

      case "--json": {
        parsed.json = true;
        break;
      }
      case "--force": {
        parsed.force = true;
        break;
      }
      case "--update-baseline": {
        parsed.updateBaseline = true;
        break;
      }
      case "--no-baseline": {
        parsed.noBaseline = true;
        break;
      }
      case "--strict": {
        parsed.strict = true;
        break;
      }
      case "--no-strict": {
        parsed.strict = false;
        break;
      }

      default: {
        if (VALUE_FLAGS.has(arg)) {
          const value = argv[++index];
          if (value === undefined || value.startsWith("--")) {
            throw new Error(`${arg} requires a value`);
          }
          applyValueFlag(parsed, arg, value);
          break;
        }

        if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
        if (parsed.command !== null)
          throw new Error(`Unexpected argument: ${arg}`);
        if (!isVvCommand(arg)) {
          throw new Error(`Unknown command: ${arg}`);
        }
        parsed.command = arg;
      }
    }
  }

  if (parsed.command === null) {
    throw new Error("Missing command");
  }

  return parsed;
}

function applyValueFlag(parsed: VvArgs, flag: string, value: string) {
  switch (flag) {
    case "--corpus": {
      parsed.corpus = value;
      break;
    }

    case "--config": {
      parsed.config = value;
      break;
    }

    case "--out": {
      parsed.out = value;
      break;
    }

    case "--only": {
      parsed.only = value
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);

      if (parsed.only.length === 0) {
        throw new Error("--only requires at least one case id");
      }
      break;
    }

    case "--skip": {
      const stages: StageName[] = [];

      for (const raw of value.split(",")) {
        const stage = raw.trim();

        if (!stage) {
          continue;
        }

        if (!isStageName(stage)) {
          throw new Error(`Unknown stage in --skip: ${stage}`);
        }

        stages.push(stage);
      }

      parsed.skip = stages;
      break;
    }

    case "--timeout": {
      const timeout = Number(value);

      if (!Number.isInteger(timeout) || timeout <= 0) {
        throw new Error("--timeout requires a positive integer");
      }

      parsed.timeout = timeout;
      break;
    }

    case "--baseline": {
      parsed.baseline = value;
      break;
    }

    case "--approver": {
      parsed.approver = value;
      break;
    }

    case "--note": {
      parsed.note = value;
      break;
    }

    default: {
      break;
    }
  }
}

/**
 * CLI 编排：加载配置 / 语料 -> 选择阶段 -> 运行 -> 写证据与报告。
 *
 * 依赖注入（cwd / deobfuscateAsync / testRunner / now）让 V&V 自身的测试
 * 可以完全离线、确定性地运行。
 */
export async function runVvCli(
  argv: readonly string[],
  io: VvIo = {},
  deps: VvCliDependencies = {}
) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const cwd = deps.cwd ?? process.cwd();
  const now = deps.now ?? (() => new Date());
  const deobfuscate = deps.deobfuscateAsync ?? deobfuscateAsync;

  let parsed: ParsedVvArgs;

  try {
    parsed = parseVvArgs(argv);
  } catch (error) {
    stderr.write(
      `cj-vv: ${error instanceof Error ? error.message : String(error)}\n\n${HELP}`
    );

    return 2;
  }

  if ("help" in parsed) {
    stdout.write(HELP);

    return 0;
  }

  let loaded: ReturnType<typeof loadConfig>;

  try {
    loaded = loadConfig({ file: parsed.config, cwd });
  } catch (error) {
    stderr.write(
      `cj-vv: ${error instanceof Error ? error.message : String(error)}\n`
    );

    return 2;
  }

  const { config } = loaded;

  if (parsed.strict != null) {
    config.strict = parsed.strict;
  }

  if (parsed.timeout != null) {
    config.execute.timeoutMs = parsed.timeout;
  }

  if (parsed.baseline != null) {
    config.detect.baseline.path = parsed.baseline;
  }

  if (parsed.noBaseline) {
    config.detect.baseline.enabled = false;
  }

  try {
    validateConfig(config);
  } catch (error) {
    stderr.write(
      `cj-vv: invalid config: ${error instanceof Error ? error.message : String(error)}\n`
    );

    return 2;
  }

  if (parsed.command === null) {
    stderr.write("cj-vv: Missing command\n");

    return 2;
  }

  const command = parsed.command;
  const configHash = hashJson(config);

  let corpus: LoadedCorpus;

  try {
    corpus = await (deps.loadCorpus ?? loadCorpus)({
      file: parsed.corpus,
      cwd,
      includeTargetBundle: config.corpus.includeTargetBundle,
      only: parsed.only,
    });
  } catch (error) {
    stderr.write(
      `cj-vv: ${error instanceof Error ? error.message : String(error)}\n`
    );

    return 2;
  }

  if (command === "confirm" || command === "accept") {
    return runAgainstExistingEvidence({
      command,
      parsed,
      config,
      configHash,
      corpus,
      cwd,
      now,
      deobfuscate,
      deps,
      stdout,
      stderr,
    });
  }

  const stages =
    command === "all"
      ? STAGE_ORDER.filter((stage) => !parsed.skip.includes(stage))
      : [command];

  let outDir: string;

  try {
    outDir = parsed.out
      ? path.resolve(cwd, parsed.out)
      : path.join(cwd, ".vv", "reports", createRunId(now()));
    assertWritableOut(outDir, parsed.force);
  } catch (error) {
    stderr.write(
      `cj-vv: ${error instanceof Error ? error.message : String(error)}\n`
    );

    return 2;
  }

  const environment = deps.environment ?? collectEnvironment({ cwd });

  const manifest = buildManifest({
    command,
    stages,
    cases: corpus.cases,
    config,
    configHash,
    corpusHash: corpus.corpusHash,
    cwd,
    environment,
    now,
    options: {
      updateBaseline: parsed.updateBaseline,
      approver: parsed.approver,
      note: parsed.note,
    },
  });

  const writer = createEvidenceWriter({
    outDir,
    configHash,
    corpusHash: corpus.corpusHash,
  });

  writer.writeManifest(manifest);

  const ctx = createContext({
    cases: corpus.cases,
    config,
    configHash,
    corpusHash: corpus.corpusHash,
    cwd,
    deobfuscateAsync: deobfuscate,
    testRunner: deps.testRunner ?? (async (options) => runVitest(options)),
    environment,
    manifest,
    writer,
    options: {
      updateBaseline: parsed.updateBaseline,
      approver: parsed.approver,
      note: parsed.note,
      now,
    },
  });

  let results: Record<string, StageArtifact>;

  try {
    // SAFETY: runStages writes one StageArtifact per requested stage into its
    // result map; the local type captures exactly those entries.
    results = (await runStages(ctx, stages)) as Record<string, StageArtifact>;
  } catch (error) {
    stderr.write(
      `cj-vv: ${error instanceof Error ? error.message : String(error)}\n`
    );

    return 2;
  }

  const markdown = renderMarkdown({
    manifest: ctx.manifest,
    artifacts: ctx.artifacts,
    outDir,
  });

  writer.writeSummary(markdown);

  const acceptance: StageArtifact | null = ctx.artifacts.accept ?? null;

  const exitCode = acceptance
    ? acceptance.status === "pass"
      ? 0
      : 1
    : Object.values(results).every((result) => result.status === "pass")
      ? 0
      : 1;

  writeOutput({
    parsed,
    stdout,
    command,
    outDir,
    artifacts: ctx.artifacts,
    acceptance,
    exitCode,
    corpus,
    configHash,
  });

  return exitCode;
}

/** 对既有证据目录运行 confirm / accept。 */
async function runAgainstExistingEvidence({
  command,
  parsed,
  config,
  configHash,
  corpus,
  cwd,
  now,
  deobfuscate,
  deps,
  stdout,
  stderr,
}: ExistingEvidenceOptions) {
  const evidenceDir = parsed.out
    ? path.resolve(cwd, parsed.out)
    : findLatestReportDir(cwd);

  if (!evidenceDir) {
    stderr.write(
      "cj-vv: no evidence run found. Run `node packages/verification/dist/vv/cli.js all` first, or pass --out <dir>.\n"
    );

    return 2;
  }

  if (!fs.existsSync(evidenceDir)) {
    stderr.write(`cj-vv: evidence directory not found: ${evidenceDir}\n`);

    return 2;
  }

  let artifacts: ArtifactMap;
  let manifest: EvidenceManifest | null;

  try {
    artifacts = loadArtifacts(evidenceDir);
    manifest = loadManifest(evidenceDir);
  } catch (error) {
    stderr.write(
      `cj-vv: ${error instanceof Error ? error.message : String(error)}\n`
    );

    return 2;
  }

  if (!manifest) {
    stderr.write(`cj-vv: run-manifest.json missing in ${evidenceDir}\n`);

    return 2;
  }

  const ctx = createContext({
    cases: corpus.cases,
    config,
    configHash,
    corpusHash: corpus.corpusHash,
    cwd,
    deobfuscateAsync: deobfuscate,
    testRunner: deps.testRunner ?? (async (options) => runVitest(options)),
    environment: manifest.environment ?? collectEnvironment({ cwd }),
    manifest,
    artifacts,
    writer: null,
    options: {
      updateBaseline: false,
      approver: parsed.approver,
      note: parsed.note,
      now,
    },
  });

  let result: StageArtifact;

  try {
    result = await runStage(command, ctx);
  } catch (error) {
    stderr.write(
      `cj-vv: ${error instanceof Error ? error.message : String(error)}\n`
    );

    return 2;
  }

  const exitCode = result.status === "pass" ? 0 : 1;

  if (parsed.json) {
    stdout.write(
      `${JSON.stringify({ command, outDir: evidenceDir, result }, null, 2)}\n`
    );
  } else {
    stdout.write(renderStandaloneSummary(command, result, evidenceDir));
    stdout.write("\n");
  }

  return exitCode;
}

function writeOutput({
  parsed,
  stdout,
  command,
  outDir,
  artifacts,
  acceptance,
  exitCode,
  corpus,
  configHash,
}: WriteOutputOptions) {
  if (parsed.json) {
    const stageSummary = Object.fromEntries(
      STAGE_ORDER.filter((stage) => artifacts[stage]).map((stage) => {
        const artifact = artifacts[stage];

        return [
          stage,
          {
            status: artifact?.status,
            durationMs: artifact?.durationMs,
          },
        ];
      })
    );

    stdout.write(
      `${JSON.stringify(
        {
          command,
          outDir,
          exitCode,
          configHash,
          corpusHash: corpus.corpusHash,
          cases: corpus.cases.length,
          stages: stageSummary,
          verdict: acceptance?.verdict ?? null,
          criteria: acceptance?.criteria ?? null,
        },
        null,
        2
      )}\n`
    );

    return;
  }

  stdout.write(`cj V&V · ${command}\n`);
  stdout.write(`${renderConsoleSummary({ artifacts, outDir, acceptance })}\n`);
  stdout.write(`\nReport: ${path.join(outDir, "summary.md")}\n`);
}

function renderStandaloneSummary(
  command: VvCommand,
  result: StageArtifact,
  evidenceDir: string
) {
  const lines = [`cj V&V · ${command} (existing evidence)`];

  if (command === "accept") {
    lines.push(`Verdict: ${result.verdict}`);

    for (const criterion of result.criteria ?? []) {
      if (criterion.status === "pass") {
        continue;
      }

      lines.push(
        `  ${criterion.status?.toUpperCase() ?? "UNKNOWN"} ${criterion.id}`
      );
    }
  } else {
    lines.push(
      `Checks: ${result.summary?.checks?.passed ?? 0}/${result.summary?.checks?.total ?? 0} passed`,
      `Requirements: ${result.summary?.requirements?.passed ?? 0}/${result.summary?.requirements?.total ?? 0} passed`,
      `Replay: ${result.summary?.replay?.matched ?? 0}/${result.summary?.replay?.total ?? 0} matched`
    );

    for (const check of result.checks ?? []) {
      if (check.status === "pass") {
        continue;
      }

      lines.push(`  ${check.status?.toUpperCase() ?? "UNKNOWN"} ${check.name}`);
    }
  }

  lines.push(`Evidence: ${evidenceDir}`);

  return lines.join("\n");
}

function assertWritableOut(outDir: string, force: boolean) {
  if (!fs.existsSync(outDir)) {
    return;
  }

  const entries = fs.readdirSync(outDir);

  if (entries.length > 0 && !force) {
    throw new Error(`Evidence directory is not empty: ${outDir} (use --force)`);
  }
}

/**
 * 入口判定：`import.meta.main` 只在 Node >=24.2 / >=22.16 存在；在这个
 * 仓库的“definition of done”入口上，旧运行时必须退回到 argv 比较，
 * 否则 `node packages/verification/dist/vv/cli.js all` 会静默退出 0 且不运行任何阶段。
 */
function isEntryPoint() {
  if (typeof import.meta.main === "boolean") {
    return import.meta.main;
  }

  const invoked = process.argv[1];

  if (!invoked) {
    return false;
  }

  try {
    return (
      fs.realpathSync(path.resolve(invoked)) ===
      fs.realpathSync(import.meta.filename)
    );
  } catch {
    return false;
  }
}

// oxlint-disable-next-line landmines/no-explicit-return-types -- type predicate requires an explicit signature
function isVvCommand(value: string): value is VvCommand {
  return COMMANDS.has(value);
}

// oxlint-disable-next-line landmines/no-explicit-return-types -- type predicate requires an explicit signature
function isStageName(value: string): value is StageName {
  return STAGE_ORDER.some((stage) => stage === value);
}

if (isEntryPoint()) {
  process.exitCode = await runVvCli(process.argv.slice(2));
}
