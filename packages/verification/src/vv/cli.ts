#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import type { JsonSerializable } from "@cj/engine/hash.js";
import { deobfuscateAsync } from "cj";

import { loadConfig, validateConfig } from "./config.js";
import type { LoadedCorpus, LoadCorpusOptions } from "./corpus/index.js";
import { loadCorpus } from "./corpus/index.js";
import type {
  ArtifactCheck,
  ArtifactMap,
  EvidenceManifest,
  EvidenceWriter,
  StageArtifact,
} from "./evidence.js";
import {
  computePayloadHash,
  createEvidenceWriter,
  createRunId,
  EVIDENCE_INTEGRITY_METADATA,
  EvidenceVerificationError,
  findLatestReportDir,
  genesisHash,
  manifestWorktreeDigestVersion,
  persistStage,
  resolveEvidencePath,
  verifyEvidenceDir,
  worktreeDigestBindingIssues,
  writeJsonAtomic,
  writeTextAtomic,
} from "./evidence.js";
import { collectEnvironment } from "./harness/environment.js";
import type { VvEnvironment } from "./harness/environment.js";
import { hashJson, sha256 } from "./harness/stable.js";
import type { TestRunner } from "./harness/test-runner.js";
import { runVitest } from "./harness/test-runner.js";
import { renderConsoleSummary, renderMarkdown } from "./report.js";
import type { CreateContextOptions, VvContext } from "./run.js";
import { buildManifest, createContext, runStage, runStages } from "./run.js";
import type { StageName } from "./stage-order.js";
import { REQUIRED_UPSTREAM, STAGE_ORDER, stageFile } from "./stage-order.js";
import type { JsonValue, RequirementRow } from "./stages/helpers.js";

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
export type VvCommand = StageName | "all";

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

  if (parsed.skip.length > 0 && parsed.command !== "all") {
    throw new Error('--skip is only supported with the "all" command');
  }

  return parsed;
}

function applyValueFlag(parsed: VvArgs, flag: string, value: string) {
  const key = flag.slice(2);
  switch (key) {
    case "corpus":
    case "config":
    case "out":
    case "baseline":
    case "approver":
    case "note": {
      parsed[key] = value;
      break;
    }

    case "only": {
      parsed.only = value
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);

      if (parsed.only.length === 0) {
        throw new Error("--only requires at least one case id");
      }
      break;
    }

    case "skip": {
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

      if (stages.length === 0) {
        throw new Error("--skip requires at least one stage");
      }

      parsed.skip = stages;
      break;
    }

    case "timeout": {
      const timeout = Number(value);

      if (!Number.isInteger(timeout) || timeout <= 0) {
        throw new Error("--timeout requires a positive integer");
      }

      parsed.timeout = timeout;
      break;
    }

    default: {
      break;
    }
  }
}

function reportError<T>(stderr: VvTextWriter, error: T) {
  stderr.write(
    `cj-vv: ${error instanceof Error ? error.message : String(error)}\n`
  );
  return 2;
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
  try {
    return await runVvCliInternal(argv, io, deps);
  } catch (error) {
    return reportError(io.stderr ?? process.stderr, error);
  }
}

async function runVvCliInternal(
  argv: readonly string[],
  io: VvIo,
  deps: VvCliDependencies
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
    return reportError(stderr, error);
  }

  const { config } = loaded;

  if (parsed.strict != null) {
    config.strict = parsed.strict;
  }

  if (parsed.timeout != null) {
    config.execute.timeoutMs = parsed.timeout;
  }

  try {
    if (parsed.baseline != null) {
      assertSafeBaselinePath(cwd, parsed.baseline, "--baseline");
      config.detect.baseline.path = parsed.baseline;
    }

    if (parsed.noBaseline) {
      config.detect.baseline.enabled = false;
    }

    if (config.detect.baseline.enabled) {
      assertSafeBaselinePath(
        cwd,
        config.detect.baseline.path,
        "config.detect.baseline.path"
      );
    }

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
    return reportError(stderr, error);
  }

  const contextOptions: CreateContextOptions = {
    cases: corpus.cases,
    config,
    configHash,
    corpusHash: corpus.corpusHash,
    cwd,
    deobfuscateAsync: deobfuscate,
    testRunner: deps.testRunner ?? (async (options) => runVitest(options)),
    options: {
      updateBaseline: parsed.updateBaseline,
      approver: parsed.approver,
      note: parsed.note,
      now,
    },
  };

  let environment: VvEnvironment;

  try {
    environment = deps.environment ?? collectEnvironment({ cwd });
  } catch (error) {
    return reportError(stderr, error);
  }

  try {
    if (command === "confirm" || command === "accept") {
      return await runAgainstExistingEvidence(
        command,
        parsed,
        contextOptions,
        environment,
        stdout,
        stderr
      );
    }

    const stages = selectStages(command, parsed.skip);
    const startedAt = now();
    let outDir: string;

    try {
      outDir = parsed.out
        ? path.resolve(cwd, parsed.out)
        : path.join(cwd, ".vv", "reports", createRunId(startedAt));
      assertWritableOut(outDir, parsed.force, cwd);
    } catch (error) {
      return reportError(stderr, error);
    }

    return await executeFreshRun({
      command,
      parsed,
      contextOptions,
      environment,
      stages,
      outDir,
      startedAt,
      stdout,
      stderr,
      corpus,
      configHash,
    });
  } catch (error) {
    return reportError(stderr, error);
  }
}

interface FreshRunInput {
  command: VvCommand;
  parsed: VvArgs;
  contextOptions: CreateContextOptions;
  environment: VvEnvironment;
  stages: readonly StageName[];
  outDir: string;
  startedAt: Date;
  stdout: VvTextWriter;
  stderr: VvTextWriter;
  corpus: LoadedCorpus;
  configHash: string;
}

async function executeFreshRun({
  command,
  parsed,
  contextOptions,
  environment,
  stages,
  outDir,
  startedAt,
  stdout,
  stderr,
  corpus,
  configHash,
}: FreshRunInput) {
  let writer: EvidenceWriter | null = null;
  let ctx: VvContext | null = null;
  let backup: EvidenceBackup | null = null;

  try {
    backup = backupEvidenceFiles(outDir, contextOptions.cwd);
    const manifest = buildManifest({
      ...contextOptions,
      command,
      stages,
      environment,
      // Reuse the timestamp that named the default report directory so the
      // manifest runId and directory always match, even across a clock tick.
      now: () => startedAt,
    });

    writer = createEvidenceWriter({
      outDir,
      configHash,
      corpusHash: corpus.corpusHash,
    });

    writer.writeManifest(manifest);

    ctx = createContext({
      ...contextOptions,
      environment,
      manifest,
      writer,
    });

    // SAFETY: runStages writes one StageArtifact per requested stage into its
    // result map; the local type captures exactly those entries.
    const results = (await runStages(ctx, stages)) as Record<
      string,
      StageArtifact
    >;

    // 旧阶段文件已备份；新证据完整写出且原证据仍在备份中时才清理陈旧产物。
    removeStaleStageFiles(outDir, ctx.artifacts, contextOptions.cwd);

    const markdown = appendIntegrityNotice(
      renderMarkdown({
        manifest: ctx.manifest,
        artifacts: ctx.artifacts,
        outDir,
      })
    );

    writer.writeSummary(markdown);

    verifyEvidenceDir(outDir, {
      configHash,
      corpusHash: corpus.corpusHash,
      expectedCwd: contextOptions.cwd,
    });

    const acceptance: StageArtifact | null = ctx.artifacts.accept ?? null;
    let exitCode = acceptance
      ? acceptance.status === "pass"
        ? 0
        : 1
      : Object.values(results).every((result) => result.status === "pass")
        ? 0
        : 1;

    if (command === "all" && !isCompleteStageOrder(stages) && exitCode === 0) {
      exitCode = 1;
    }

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

    cleanupTemporaryFiles(outDir, contextOptions.cwd);
    removeAbortedStatus(outDir, contextOptions.cwd);
    discardEvidenceBackup(backup);

    return exitCode;
  } catch (error) {
    closePartialRun(
      outDir,
      writer,
      ctx,
      errorMessage(error),
      backup,
      contextOptions.cwd
    );
    return reportError(stderr, error);
  }
}

function selectStages(command: VvCommand, skip: readonly StageName[]) {
  if (command !== "all") {
    if (skip.length > 0) {
      throw new Error('--skip is only supported with the "all" command');
    }

    return [command];
  }

  const selected = STAGE_ORDER.filter((stage) => !skip.includes(stage));

  if (selected.length === 0) {
    throw new Error("no stages selected");
  }

  const skippedRequired = skip.filter(
    (stage) => REQUIRED_UPSTREAM.includes(stage) || stage === "accept"
  );

  if (skippedRequired.length > 0) {
    throw new Error(
      `cannot skip required stage(s): ${[...new Set(skippedRequired)].join(", ")}`
    );
  }

  return selected;
}

function isCompleteStageOrder(stages: readonly StageName[]) {
  return (
    stages.length === STAGE_ORDER.length &&
    STAGE_ORDER.every((stage, index) => stages[index] === stage)
  );
}

/** 对既有证据目录运行 confirm / accept。 */
async function runAgainstExistingEvidence(
  command: "confirm" | "accept",
  parsed: VvArgs,
  contextOptions: CreateContextOptions,
  environment: VvEnvironment,
  stdout: VvTextWriter,
  stderr: VvTextWriter
) {
  const { cwd } = contextOptions;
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

  try {
    assertContainedEvidenceDir(cwd, evidenceDir);
  } catch (error) {
    return reportError(stderr, error);
  }

  let artifacts: ArtifactMap;
  let manifest: EvidenceManifest;
  let preflightIssues: JsonValue[] = [];

  try {
    const verified = verifyEvidenceDir(evidenceDir, {
      configHash: contextOptions.configHash,
      corpusHash: contextOptions.corpusHash,
      expectedCwd: cwd,
    });
    artifacts = verified.artifacts;
    manifest = verified.manifest;
  } catch (error) {
    if (!(error instanceof EvidenceVerificationError)) {
      return reportError(stderr, error);
    }

    if (!error.result.manifest) {
      stderr.write(`cj-vv: run-manifest.json missing in ${evidenceDir}\n`);

      return 2;
    }

    artifacts = error.result.artifacts;
    manifest = error.result.manifest;
    preflightIssues = [...error.issues];
  }

  const beforeManifest = hashJson(manifest);
  const approver = parsed.approver ?? manifest.options?.approver ?? null;
  const note = parsed.note ?? manifest.options?.note ?? null;
  const commandIndex = STAGE_ORDER.indexOf(command);
  const removedStages: readonly StageName[] = STAGE_ORDER.slice(
    commandIndex + 1
  );

  if (preflightIssues.length > 0) {
    const visibleArtifacts: ArtifactMap = { ...artifacts };

    for (const stage of removedStages) {
      delete visibleArtifacts[stage];
    }

    const ctx = createContext({
      ...contextOptions,
      environment,
      manifest,
      artifacts: visibleArtifacts,
      writer: null,
      options: {
        ...contextOptions.options,
        updateBaseline: false,
        approver,
        note,
      },
    });
    const result = failPreflightResult(
      await runStage(command, ctx),
      command,
      preflightIssues
    );
    const exitCode = result.status === "pass" ? 0 : 1;

    if (parsed.json) {
      stdout.write(
        `${JSON.stringify({ command, outDir: evidenceDir, result, integrity: EVIDENCE_INTEGRITY_METADATA }, null, 2)}\n`
      );
    } else {
      stdout.write(renderStandaloneSummary(command, result, evidenceDir));
      stdout.write("\n");
    }

    return exitCode;
  }

  for (const stage of removedStages) {
    delete artifacts[stage];
  }

  manifest.options = { ...manifest.options, approver, note };

  const presentStages = new Set<string>([
    ...(manifest.stages ?? []).filter(
      (stage) => !removedStages.some((removed) => removed === stage)
    ),
    ...STAGE_ORDER.filter((stage) => artifacts[stage]),
    command,
  ]);
  manifest.stages = STAGE_ORDER.filter((stage) => presentStages.has(stage));

  const manifestChanged = hashJson(manifest) !== beforeManifest;
  let writer: EvidenceWriter | null = null;
  let ctx: VvContext | null = null;
  let backup: EvidenceBackup | null = null;

  try {
    backup = backupEvidenceFiles(evidenceDir, cwd);

    if (manifestChanged) {
      manifest.writtenAt = new Date().toISOString();
      writeJsonAtomic(path.join(evidenceDir, "run-manifest.json"), manifest);
      rebaseExistingChain(evidenceDir, artifacts, manifest, {
        configHash: manifest.configHash ?? contextOptions.configHash,
        corpusHash: manifest.corpusHash ?? contextOptions.corpusHash,
      });
    }

    writer = createExistingEvidenceWriter({
      outDir: evidenceDir,
      artifacts,
      configHash: contextOptions.configHash,
      corpusHash: contextOptions.corpusHash,
      manifest,
    });

    ctx = createContext({
      ...contextOptions,
      environment,
      manifest,
      artifacts,
      writer,
      options: {
        ...contextOptions.options,
        updateBaseline: false,
        approver,
        note,
      },
    });

    const result = await runStage(command, ctx);

    removeStaleStageFiles(evidenceDir, artifacts, cwd);

    const markdown = appendIntegrityNotice(
      renderMarkdown({
        manifest: ctx.manifest ?? manifest,
        artifacts: ctx.artifacts,
        outDir: evidenceDir,
      })
    );

    writer.writeSummary(markdown);

    verifyEvidenceDir(evidenceDir, {
      configHash: contextOptions.configHash,
      corpusHash: contextOptions.corpusHash,
      expectedCwd: cwd,
    });

    const exitCode = result.status === "pass" ? 0 : 1;

    if (parsed.json) {
      stdout.write(
        `${JSON.stringify({ command, outDir: evidenceDir, result, integrity: EVIDENCE_INTEGRITY_METADATA }, null, 2)}\n`
      );
    } else {
      stdout.write(renderStandaloneSummary(command, result, evidenceDir));
      stdout.write("\n");
    }

    cleanupTemporaryFiles(evidenceDir, cwd);
    removeAbortedStatus(evidenceDir, cwd);
    discardEvidenceBackup(backup);

    return exitCode;
  } catch (error) {
    closePartialRun(evidenceDir, writer, ctx, errorMessage(error), backup, cwd);
    return reportError(stderr, error);
  }
}

const CONFIRM_EVIDENCE_CHECKS = [
  "evidence-complete",
  "manifest-present",
  "payload-integrity",
  "chain-integrity",
  "artifact-binding",
  "corpus-binding",
  "upstream-status",
  "reproducible-replay",
  "git-binding",
  "worktree-binding",
] as const;

const CHAIN_PREFLIGHT_CODES = new Set([
  "chain-hash-mismatch",
  "payload-hash-mismatch",
  "invalid-stage-evidence",
  "missing-stage-evidence",
  "invalid-confirm-chain",
  "duplicate-stage",
  "chain-order-mismatch",
  "chain-step-missing-artifact",
  "missing-stage",
  "undeclared-stage",
  "stage-mismatch",
]);

function stringFieldOf(
  value: JsonValue | JsonSerializable | undefined,
  key: string
) {
  const field =
    typeof value === "object" && value !== null
      ? Reflect.get(value, key)
      : undefined;

  return typeof field === "string" ? field : null;
}

function splitPreflightIssues(issues: readonly JsonValue[]) {
  const digestIssues: JsonValue[] = [];
  const chainIssues: JsonValue[] = [];

  for (const issue of issues) {
    const code = stringFieldOf(issue, "code");

    if (code !== null && CHAIN_PREFLIGHT_CODES.has(code)) {
      chainIssues.push(issue);
    } else {
      digestIssues.push(issue);
    }
  }

  return { digestIssues, chainIssues };
}

function mergeFailureIssues(
  detail: JsonValue | JsonSerializable | undefined,
  issues: readonly JsonValue[]
) {
  const base =
    typeof detail === "object" && detail !== null && !Array.isArray(detail)
      ? detail
      : {};
  const existing: unknown = Reflect.get(base, "failures");
  const failures: JsonValue[] = [];

  if (Array.isArray(existing)) {
    for (const entry of existing) {
      failures.push(entry);
    }
  }

  const seen = new Set(failures.map((entry) => hashJson(entry)));

  for (const issue of issues) {
    const key = hashJson(issue);

    if (!seen.has(key)) {
      seen.add(key);
      failures.push(issue);
    }
  }

  // SAFETY: both detail shapes are JSON-serializable records; appending a
  // deduplicated JSON-serializable failures array preserves that invariant.
  const merged: JsonValue & JsonSerializable = {
    ...base,
    failures,
  } as JsonValue & JsonSerializable;

  return merged;
}

function applyCheckIssues(
  entries: readonly ArtifactCheck[],
  name: string,
  issues: readonly JsonValue[]
) {
  if (issues.length === 0) {
    return [...entries];
  }

  return entries.map((entry) =>
    entry.name === name
      ? {
          ...entry,
          status: "fail",
          detail: mergeFailureIssues(entry.detail, issues),
        }
      : entry
  );
}

function applyEvidenceRequirement(
  requirements: readonly RequirementRow[],
  checks: readonly ArtifactCheck[]
) {
  const records = CONFIRM_EVIDENCE_CHECKS.flatMap((name) => {
    const record = checks.find((entry) => entry.name === name);

    return record ? [record] : [];
  });
  const failed = records.filter((entry) => entry.status === "fail").length;
  const status =
    records.length < CONFIRM_EVIDENCE_CHECKS.length
      ? "not-covered"
      : failed > 0
        ? "fail"
        : "pass";
  const evidence: JsonValue = {
    checked: records.length,
    required: CONFIRM_EVIDENCE_CHECKS.length,
    failed,
  };

  return requirements.map((entry) =>
    entry.id === "VV-EVID-1" ? { ...entry, status, evidence } : entry
  );
}

function applyRequirementsTraceability(
  entries: readonly ArtifactCheck[],
  requirements: readonly RequirementRow[]
) {
  const failures = requirements.filter((entry) => entry.status !== "pass");
  const status = failures.length === 0 ? "pass" : "fail";
  const detail: JsonValue =
    failures.length === 0
      ? { total: requirements.length }
      : { failures: [...failures] };

  return entries.map((entry) =>
    entry.name === "requirements-traceability"
      ? { ...entry, status, detail }
      : entry
  );
}

function confirmSummary(
  result: StageArtifact,
  checks: readonly ArtifactCheck[],
  requirements: readonly RequirementRow[]
) {
  const failed = checks.filter((entry) => entry.status === "fail").length;

  return {
    ...result.summary,
    checks: {
      ...result.summary?.checks,
      total: checks.length,
      passed: checks.length - failed,
      failed,
      skipped: result.summary?.checks?.skipped ?? 0,
      missing: result.summary?.checks?.missing ?? 0,
    },
    requirements: {
      ...result.summary?.requirements,
      total: requirements.length,
      passed: requirements.filter((entry) => entry.status === "pass").length,
      failed: requirements.filter((entry) => entry.status === "fail").length,
      notCovered: requirements.filter((entry) => entry.status === "not-covered")
        .length,
    },
  };
}

function failPreflightResult(
  result: StageArtifact,
  command: "confirm" | "accept",
  issues: readonly JsonValue[]
) {
  if (issues.length === 0) {
    return result;
  }

  const { digestIssues, chainIssues } = splitPreflightIssues(issues);

  if (command === "confirm") {
    // SAFETY: confirm artifacts store CheckRecord-shaped entries compatible
    // with ArtifactCheck; only name / status / detail are read or updated.
    const entries = (result.checks ?? []) as readonly ArtifactCheck[];
    const updatedChecks = applyCheckIssues(
      applyCheckIssues(entries, "artifact-binding", digestIssues),
      "chain-integrity",
      chainIssues
    );
    const requirements = applyEvidenceRequirement(
      result.requirements ?? [],
      updatedChecks
    );
    const checks = applyRequirementsTraceability(updatedChecks, requirements);
    const next: StageArtifact = {
      ...result,
      status: "fail",
      checks,
      requirements,
      summary: confirmSummary(result, checks, requirements),
    };

    return next;
  }

  let criteria = result.criteria ?? [];

  if (digestIssues.length > 0) {
    criteria = criteria.map((entry) =>
      entry.id === "evidence.binding"
        ? {
            ...entry,
            status: "fail",
            detail: mergeFailureIssues(entry.detail, digestIssues),
          }
        : entry
    );
  }

  if (chainIssues.length > 0) {
    criteria = criteria.map((entry) =>
      entry.id === "evidence.chain"
        ? {
            ...entry,
            status: "fail",
            detail: mergeFailureIssues(entry.detail, chainIssues),
          }
        : entry
    );
  }

  const failed = criteria.filter((entry) => entry.status === "fail").length;
  const waived = criteria.filter((entry) => entry.status === "waived").length;
  const passed = criteria.filter((entry) => entry.status === "pass").length;
  const next: StageArtifact = {
    ...result,
    status: "fail",
    verdict: "REJECTED",
    criteria,
    summary: {
      ...result.summary,
      total: criteria.length,
      passed,
      failed,
      waived,
    },
  };

  return next;
}

interface ExistingWriterOptions {
  outDir: string;
  artifacts: ArtifactMap;
  configHash: string;
  corpusHash: string;
  manifest: EvidenceManifest;
}

/** 为既有证据目录构造写入器：沿用既有阶段的链尾继续追加。 */
function createExistingEvidenceWriter({
  outDir,
  artifacts,
  configHash,
  corpusHash,
  manifest,
}: ExistingWriterOptions) {
  const genesis = genesisHash({ configHash, corpusHash, manifest });
  let chain = latestChainHash(artifacts, genesis);
  const worktreeDigestVersion = manifestWorktreeDigestVersion(manifest);
  const written: StageName[] = [];
  const writer: EvidenceWriter = {
    outDir,

    get chainHash() {
      return chain;
    },

    get artifacts() {
      return [...written];
    },

    writeManifest(manifest) {
      const writtenAt = new Date().toISOString();
      writeJsonAtomic(path.join(outDir, "run-manifest.json"), {
        ...manifest,
        writtenAt,
      });
      manifest.writtenAt = writtenAt;
    },

    writeStage(stage, result) {
      if (!STAGE_ORDER.includes(stage)) {
        throw new Error(`Unknown V&V stage: ${String(stage)}`);
      }

      const previous = previousChainHash(artifacts, stage, genesis);
      const saved = persistStage(outDir, stage, result, previous, {
        worktreeDigestVersion,
      });
      chain = saved.chainHash;
      artifacts[stage] = saved.result;
      if (!written.includes(stage)) {
        written.push(stage);
      }
      return saved;
    },

    writeSummary(markdown) {
      const file = path.join(outDir, "summary.md");

      writeTextAtomic(file, markdown);

      return file;
    },

    writeText(name, contents) {
      const target = resolveEvidencePath(outDir, name);

      writeTextAtomic(target, contents);

      return target;
    },
  };

  return writer;
}

interface RebaseBinding {
  configHash: string;
  corpusHash: string;
}

/**
 * manifest 注解或阶段列表变化会改变证据链的 genesis。保持普通阶段 payload
 * 不变，重算 envelope 的 payload / chain hash；confirm 内嵌的链记录也同步
 * 重绑到新 genesis，避免遗留旧链值。
 */
function rebaseExistingChain(
  outDir: string,
  artifacts: ArtifactMap,
  manifest: EvidenceManifest,
  { configHash, corpusHash }: RebaseBinding
) {
  if (worktreeDigestBindingIssues(manifest, artifacts).length > 0) {
    throw new Error(
      "Cannot rebase evidence with mismatched worktree digest versions"
    );
  }

  const genesis = genesisHash({ configHash, corpusHash, manifest });
  let chain = genesis;
  const steps: {
    stage: StageName;
    payloadHash: string;
    chainHash: string;
  }[] = [];

  for (const stage of STAGE_ORDER) {
    const artifact = artifacts[stage];

    if (!artifact) {
      continue;
    }

    let currentArtifact = artifact;

    if (stage === "confirm") {
      const existing = artifact.chain;
      const algorithm =
        typeof existing === "object" &&
        existing !== null &&
        !Array.isArray(existing) &&
        typeof Reflect.get(existing, "algorithm") === "string"
          ? String(Reflect.get(existing, "algorithm"))
          : "sha256(previousChain + ':' + payloadHash)";
      const recordedSteps = steps.map((step) => ({ ...step }));

      currentArtifact = {
        ...artifact,
        chain: {
          genesis,
          chainHash: chain,
          steps: recordedSteps,
          artifacts: recordedSteps,
          algorithm,
        },
      };
    }

    const payloadHash = computePayloadHash(currentArtifact);

    chain = sha256(`${chain}:${payloadHash}`);
    steps.push({ stage, payloadHash, chainHash: chain });

    if (!currentArtifact.evidence) {
      artifacts[stage] = currentArtifact;
      continue;
    }

    const updated: StageArtifact = {
      ...currentArtifact,
      evidence: {
        ...currentArtifact.evidence,
        payloadHash,
        chainHash: chain,
      },
    };

    writeJsonAtomic(path.join(outDir, stageFile(stage)), updated);
    artifacts[stage] = updated;
  }
}

function latestChainHash(artifacts: ArtifactMap, genesis: string) {
  for (let index = STAGE_ORDER.length - 1; index >= 0; index--) {
    const stage = STAGE_ORDER[index];
    const chainHash = stage ? artifacts[stage]?.evidence?.chainHash : null;

    if (typeof chainHash === "string" && chainHash.length > 0) {
      return chainHash;
    }
  }

  return genesis;
}

function previousChainHash(
  artifacts: ArtifactMap,
  stage: StageName,
  genesis: string
) {
  const index = STAGE_ORDER.indexOf(stage);

  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const previous = STAGE_ORDER[cursor];
    const chainHash = previous
      ? artifacts[previous]?.evidence?.chainHash
      : null;

    if (typeof chainHash === "string" && chainHash.length > 0) {
      return chainHash;
    }
  }

  return genesis;
}

function removeStaleStageFiles(
  outDir: string,
  artifacts: ArtifactMap,
  cwd: string
) {
  const root = safeEvidenceRoot(outDir, { create: false, cwd });

  if (root === null) {
    throw new Error(`Invalid evidence directory: ${outDir}`);
  }

  for (const stage of STAGE_ORDER) {
    if (artifacts[stage]) {
      continue;
    }

    const target = resolveEvidencePath(root, stageFile(stage));
    const entry = lstatOrNullCli(target);

    if (entry !== null && !entry.isDirectory()) {
      fs.rmSync(target, { force: true });
    }
  }
}

function removeAbortedStatus(outDir: string, cwd?: string) {
  const root = safeEvidenceRoot(outDir, { create: false, cwd });

  if (root === null) {
    return;
  }

  const target = resolveEvidencePath(root, "aborted.json");
  const entry = lstatOrNullCli(target);

  if (entry !== null && !entry.isDirectory()) {
    fs.rmSync(target, { force: true });
  }
}

interface EvidenceBackup {
  directory: string;
  files: readonly string[];
  hadSummary: boolean;
}

function managedEvidenceFiles() {
  return [
    "run-manifest.json",
    "summary.md",
    "aborted.json",
    ...STAGE_ORDER.map((stage) => stageFile(stage)),
  ];
}

/** 重跑前备份既有证据；成功前不删除旧证据，失败时回滚。 */
function backupEvidenceFiles(outDir: string, cwd?: string) {
  const resolved = path.resolve(outDir);

  if (cwd !== undefined) {
    assertContainedEvidenceDir(cwd, resolved);
  }

  const rootStat = lstatOrNullCli(resolved);

  if (rootStat === null) {
    return null;
  }

  if (rootStat.isSymbolicLink()) {
    throw new Error(
      `Invalid evidence directory ${resolved}: symbolic links are not allowed`
    );
  }

  if (!rootStat.isDirectory()) {
    throw new Error(`Cannot reuse evidence path ${resolved}: not a directory`);
  }

  const files: string[] = [];

  for (const name of managedEvidenceFiles()) {
    const target = path.join(resolved, name);
    const entry = lstatOrNullCli(target);

    if (entry === null) {
      continue;
    }

    if (entry.isSymbolicLink()) {
      throw new Error(`Invalid evidence file: ${name} is a symbolic link`);
    }

    if (entry.isFile()) {
      files.push(name);
    }
  }

  if (files.length === 0) {
    return null;
  }

  // Keep backups inside the evidence directory so they stay on the same
  // filesystem and are covered by the evidence directory's ignore rules; a
  // sibling directory would pollute the worktree content hash during confirm /
  // accept.
  const directory = path.join(resolved, `.backup-${randomUUID()}`);

  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

  try {
    for (const name of files) {
      const destination = path.join(directory, name);

      fs.copyFileSync(path.join(resolved, name), destination);
      fs.chmodSync(destination, 0o600);
    }
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }

  return {
    directory,
    files,
    hadSummary: files.includes("summary.md"),
  };
}

function restoreEvidenceBackup(outDir: string, backup: EvidenceBackup | null) {
  if (backup === null) {
    return false;
  }

  const resolved = path.resolve(outDir);
  let restored = false;

  try {
    for (const name of managedEvidenceFiles()) {
      const target = path.join(resolved, name);
      const entry = lstatOrNullCli(target);

      if (entry !== null && !entry.isDirectory()) {
        fs.rmSync(target, { force: true });
      }
    }

    for (const name of backup.files) {
      const contents = fs.readFileSync(
        path.join(backup.directory, name),
        "utf-8"
      );

      writeTextAtomic(path.join(resolved, name), contents);
    }

    restored = true;
  } catch {
    restored = false;
  }

  if (restored) {
    discardEvidenceBackup(backup);
  }

  return restored ? backup.hadSummary : false;
}

function discardEvidenceBackup(backup: EvidenceBackup | null) {
  if (backup === null) {
    return;
  }

  try {
    fs.rmSync(backup.directory, { recursive: true, force: true });
  } catch {
    // Keeping the backup is safer than failing a completed run.
  }
}

function lstatOrNullCli(target: string) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

/**
 * 校验证据目录位于 cwd 词法根内，且从 cwd 到目标的每个已存在路径段都不是
 * symlink；拒绝 `--out link/run` 一类借父目录 symlink 逃逸到外部写证据。
 */
function assertContainedEvidenceDir(cwd: string, outDir: string) {
  const cwdResolved = path.resolve(cwd);
  const target = path.resolve(outDir);
  const relative = path.relative(cwdResolved, target);

  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`Evidence directory escapes cwd: ${outDir}`);
  }

  let cwdReal: string;

  try {
    cwdReal = fs.realpathSync(cwdResolved);

    if (!fs.statSync(cwdReal).isDirectory()) {
      throw new Error("not a directory");
    }
  } catch (error) {
    throw new Error(`Invalid cwd for evidence directory: ${cwd}`, {
      cause: error,
    });
  }

  let current = cwdResolved;
  const parts = relative === "" ? [] : relative.split(path.sep);

  for (const part of parts) {
    current = path.join(current, part);

    let entry: fs.Stats;

    try {
      entry = fs.lstatSync(current);
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? error.code
          : null;

      if (code === "ENOENT") {
        break;
      }

      throw new Error(`Cannot inspect evidence directory ${outDir}`, {
        cause: error,
      });
    }

    if (entry.isSymbolicLink()) {
      throw new Error(
        `Invalid evidence directory ${outDir}: symbolic links are not allowed`
      );
    }
  }

  try {
    const targetReal = fs.realpathSync(target);

    if (
      targetReal !== cwdReal &&
      !targetReal.startsWith(`${cwdReal}${path.sep}`)
    ) {
      throw new Error(`Evidence directory escapes cwd: ${outDir}`);
    }
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : null;

    if (code !== "ENOENT") {
      throw error;
    }
  }
}

/**
 * 解析可安全写入/清理的证据根目录：拒绝 symlink 根、非目录目标以及
 * 已存在的最深祖先为 symlink 的路径逃逸；可选创建不存在的目录。
 */
function safeEvidenceRoot(
  outDir: string,
  options: { create: boolean; cwd?: string }
) {
  const resolved = path.resolve(outDir);

  if (options.cwd !== undefined) {
    try {
      assertContainedEvidenceDir(options.cwd, resolved);
    } catch {
      return null;
    }
  }

  let entry: fs.Stats | null = null;

  try {
    entry = fs.lstatSync(resolved);
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : null;

    if (code !== "ENOENT") {
      return null;
    }
  }

  if (entry !== null) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      return null;
    }

    return resolved;
  }

  let ancestor = path.dirname(resolved);

  while (true) {
    try {
      const stat = fs.lstatSync(ancestor);

      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return null;
      }

      break;
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? error.code
          : null;

      if (code !== "ENOENT") {
        return null;
      }

      const parent = path.dirname(ancestor);

      if (parent === ancestor) {
        return null;
      }

      ancestor = parent;
    }
  }

  if (!options.create) {
    return null;
  }

  try {
    fs.mkdirSync(resolved, { recursive: true });
    const created = fs.lstatSync(resolved);

    if (created.isSymbolicLink() || !created.isDirectory()) {
      return null;
    }

    return resolved;
  } catch {
    return null;
  }
}

function appendIntegrityNotice(markdown: string) {
  if (markdown.includes(EVIDENCE_INTEGRITY_METADATA.notice)) {
    return markdown;
  }

  return `${markdown.trimEnd()}\n- Integrity: ${EVIDENCE_INTEGRITY_METADATA.notice}\n`;
}

function cleanupTemporaryFiles(outDir: string, cwd?: string) {
  const root = safeEvidenceRoot(outDir, { create: false, cwd });

  if (root === null) {
    return;
  }

  let entries: string[];

  try {
    entries = fs.readdirSync(root);
  } catch {
    return;
  }

  for (const name of entries) {
    if (
      !/\.tmp-\d+$/.test(name) &&
      !/^\..+\.[0-9]+\.[0-9a-f-]{36}\.tmp$/.test(name)
    ) {
      continue;
    }

    try {
      const target = resolveEvidencePath(root, name);
      const entry = fs.lstatSync(target);

      if (entry.isSymbolicLink() || !entry.isFile()) {
        continue;
      }

      fs.rmSync(target, { force: true });
    } catch {
      continue;
    }
  }
}

function writeAbortedStatus(
  outDir: string,
  ctx: VvContext | null,
  message: string,
  cwd?: string
) {
  try {
    const resolved = safeEvidenceRoot(outDir, { create: true, cwd });

    if (resolved === null) {
      return;
    }

    const stages = ctx
      ? STAGE_ORDER.filter((stage) => ctx.artifacts[stage])
      : [];
    const status = {
      schemaVersion: 1,
      status: "aborted",
      runId: ctx?.manifest?.runId ?? null,
      command: ctx?.manifest?.command ?? null,
      completedStages: stages,
      error: message,
      abortedAt: new Date().toISOString(),
      integrity: EVIDENCE_INTEGRITY_METADATA,
    };

    writeTextAtomic(
      resolveEvidencePath(resolved, "aborted.json"),
      `${JSON.stringify(status, null, 2)}\n`
    );
  } catch {
    // Best effort: the original error still propagates to the caller.
  }
}

function closePartialRun(
  outDir: string,
  writer: EvidenceWriter | null,
  ctx: VvContext | null,
  message: string,
  backup: EvidenceBackup | null = null,
  cwd?: string
) {
  const safeRoot = safeEvidenceRoot(outDir, { create: true, cwd });

  if (safeRoot === null) {
    return;
  }

  cleanupTemporaryFiles(safeRoot, cwd);

  const safeMessage = message.replaceAll(/\r?\n/g, " ");
  let restoredSummary = false;

  if (backup !== null) {
    restoredSummary = restoreEvidenceBackup(safeRoot, backup);
  }

  writeAbortedStatus(safeRoot, ctx, safeMessage, cwd);

  if (restoredSummary) {
    return;
  }

  const rendered = ctx ? tryRenderPartial(ctx, safeRoot) : null;
  const abortedSection = `${rendered ?? "# cj Verification & Validation Report"}\n## Aborted\n\n- Error: ${safeMessage}\n`;
  const fallback = `# cj Verification & Validation Report\n\nRun aborted: ${safeMessage}\n`;

  if (writer) {
    if (rendered != null && tryWriteSummary(writer, abortedSection)) {
      return;
    }

    tryWriteSummary(writer, fallback);

    return;
  }

  try {
    writeTextAtomic(
      resolveEvidencePath(safeRoot, "summary.md"),
      rendered == null ? fallback : abortedSection
    );
  } catch {
    // Nothing else can be persisted without a writer.
  }
}

function tryRenderPartial(ctx: VvContext, outDir: string) {
  try {
    return renderMarkdown({
      manifest: ctx.manifest,
      artifacts: ctx.artifacts,
      outDir,
    });
  } catch {
    return null;
  }
}

function tryWriteSummary(writer: EvidenceWriter, markdown: string) {
  try {
    writer.writeSummary(markdown);

    return true;
  } catch {
    return false;
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function assertSafeBaselinePath(
  cwd: string,
  baselinePath: string,
  source: string
) {
  if (!baselinePath || baselinePath.includes("\0")) {
    throw new Error(`${source} must be a non-empty path`);
  }

  if (path.isAbsolute(baselinePath)) {
    throw new Error(`${source} must be relative to cwd: ${baselinePath}`);
  }

  const root = path.resolve(cwd);
  const target = path.resolve(root, baselinePath);

  if (target === root || !target.startsWith(`${root}${path.sep}`)) {
    throw new Error(`${source} escapes cwd: ${baselinePath}`);
  }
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
          integrity: EVIDENCE_INTEGRITY_METADATA,
        },
        null,
        2
      )}\n`
    );

    return;
  }

  stdout.write(`cj V&V · ${command}\n`);
  stdout.write(`${renderConsoleSummary({ artifacts, outDir, acceptance })}\n`);
  stdout.write(`\nIntegrity: ${EVIDENCE_INTEGRITY_METADATA.notice}\n`);
  stdout.write(`Report: ${path.join(outDir, "summary.md")}\n`);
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
  lines.push(`Integrity: ${EVIDENCE_INTEGRITY_METADATA.notice}`);

  return lines.join("\n");
}

function assertWritableOut(outDir: string, force: boolean, cwd: string) {
  assertContainedEvidenceDir(cwd, outDir);

  const entry = lstatOrNullCli(outDir);

  if (entry === null) {
    return;
  }

  if (entry.isSymbolicLink()) {
    throw new Error(
      `Invalid evidence directory ${outDir}: symbolic links are not allowed`
    );
  }

  if (!entry.isDirectory()) {
    throw new Error(`Cannot reuse evidence path ${outDir}: not a directory`);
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
  return value === "all" || isStageName(value);
}

// oxlint-disable-next-line landmines/no-explicit-return-types -- type predicate requires an explicit signature
function isStageName(value: string): value is StageName {
  return STAGE_ORDER.some((stage) => stage === value);
}

if (isEntryPoint()) {
  process.exitCode = await runVvCli(process.argv.slice(2));
}
