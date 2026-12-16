#!/usr/bin/env node

import {
  chmodSync,
  closeSync,
  copyFileSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";

import { investigate } from "@cj/analysis/insight.js";
import { toSerializable } from "@cj/analysis/report.js";
import {
  assertNoPathCollision,
  readTextFile,
  writeTextFile,
} from "@cj/core/utils/fs.js";
import {
  analyzeProgram,
  cleanBundle,
  rebuildBundle,
  restoreProgram,
} from "@cj/restore";
import { deobfuscateAsync } from "@cj/restore/deobfuscate.js";

import {
  toAnalyzeProgramOptions,
  toCleanOptions,
  toDeobfuscateOptions,
  toInvestigateOptions,
  toRebuildOptions,
  toRestoreOptions,
} from "./cli/adapters.js";
import type {
  CliIO,
  CliModel,
  CliOutput,
  JsonObject,
  JsonSerializable,
} from "./cli/model.js";
import { HELP, parseArgs } from "./cli/options.js";

export { HELP, parseArgs };

interface ResolvedCliIO {
  stdout: CliOutput;
  stderr: CliOutput;
}

interface PackageManifest {
  version?: unknown;
}

interface AuditRejection {
  code: string;
  message: string;
}

interface AuditResult {
  status: string;
  rejection?: AuditRejection | null;
}

/** Verified pipeline outcome: emitted code plus its fail-closed audit. */
export interface VerificationResult {
  code: string;
  audit: AuditResult;
}

/** 读取 package.json 的版本号（`--version`）。 */
function readPackageVersion() {
  const manifest: PackageManifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf-8")
  );

  if (typeof manifest.version !== "string") {
    throw new Error("package.json version must be a string");
  }

  return manifest.version;
}

/**
 * CLI 的业务编排：参数解析 -> 读文件 -> 按归一化模式分派 -> 写文件 / stdout。
 *
 * 通过注入 stdout / stderr 保持可测试；返回进程退出码，不直接调用
 * `process.exit()`。使用异步入口是为了支持可选的 QuickJS 沙箱。
 *
 * @param {string[]} argv
 * @param {{ stdout?: { write(chunk: string): void }, stderr?: { write(chunk: string): void } }} [io]
 * @returns {Promise<number>} exit code
 */
export async function runCli(argv: readonly string[], io: CliIO = {}) {
  const stdout: CliOutput = io.stdout ?? process.stdout;
  const stderr: CliOutput = io.stderr ?? process.stderr;
  const streams: ResolvedCliIO = { stdout, stderr };

  let parsed;

  try {
    parsed = parseArgs(argv);
  } catch (error) {
    stderr.write(`cj: ${errorMessage(error)}\n\n${HELP}`);

    return 1;
  }

  if ("help" in parsed) {
    return writeStdout(streams, HELP);
  }

  if (parsed.meta.version) {
    let version: string;

    try {
      version = readPackageVersion();
    } catch (error) {
      stderr.write(`cj: cannot read version: ${errorMessage(error)}\n`);

      return 1;
    }

    return writeStdout(streams, `${version}\n`);
  }

  const { input, output, mode } = parsed;

  if (!input) {
    stderr.write("cj: Missing input file\n");

    return 1;
  }

  try {
    assertNoPathCollision(
      input,
      [output, parsed.verification.auditPath],
      [parsed.analysis.tracePath, parsed.analysis.dynamicPath]
    );
  } catch (error) {
    stderr.write(`cj: ${errorMessage(error)}\n`);

    return 1;
  }

  let code;

  try {
    code = readTextFile(input);
  } catch (error) {
    stderr.write(`cj: cannot read ${input}: ${errorMessage(error)}\n`);

    return 1;
  }

  if (parsed.analysis.tracePath) {
    try {
      const trace: JsonSerializable | undefined = JSON.parse(
        readTextFile(parsed.analysis.tracePath)
      );

      if (!isJsonObject(trace)) {
        throw new Error("trace must be a JSON object");
      }

      parsed.analysis.trace = trace;
    } catch (error) {
      stderr.write(
        `cj: cannot read ${parsed.analysis.tracePath}: ${errorMessage(error)}\n`
      );

      return 1;
    }
  }

  switch (mode) {
    case "analyze": {
      return runAnalyzeCli(code, output, parsed, streams);
    }

    case "deobfuscate": {
      return runDeobfuscateCli(code, parsed, streams);
    }

    case "rebuild":
    case "restore":
    case "clean": {
      return runVerifiedCli(mode, code, parsed, streams);
    }

    default: {
      stderr.write(`cj: unsupported mode: ${mode}\n`);

      return 1;
    }
  }
}

/** JSON 序列化 BigInt 时输出带 `n` 后缀的字符串，而不是抛 TypeError。 */
function jsonReplacer(_key: string, value: JsonSerializable | bigint) {
  return typeof value === "bigint" ? `${value}n` : value;
}

/** 写入 stdout；失败时报告到 stderr 并以 exit code 1 失败关闭。 */
function writeStdout(io: ResolvedCliIO, text: string) {
  try {
    io.stdout.write(text);

    return 0;
  } catch (error) {
    try {
      io.stderr.write(`cj: cannot write stdout: ${errorMessage(error)}\n`);
    } catch (stderrError) {
      void stderrError;
    }

    return 1;
  }
}

/**
 * 只读分析入口：输出 `analyzeProgram()` 的稳定 JSON 报告。
 *
 * 不执行输入、不修改 AST；`complete:false` / `truncated:true` 表示分析
 * 置信度，不是 CLI 失败，因此仍返回 0，除非解析或分析本身抛错。
 */
function runAnalyzeCli(
  code: string,
  output: string | null,
  options: CliModel,
  io: ResolvedCliIO
) {
  if (options.analysis.dynamicPath) {
    try {
      const dynamic: JsonSerializable | undefined = JSON.parse(
        readTextFile(options.analysis.dynamicPath)
      );

      if (!isJsonObject(dynamic)) {
        throw new Error("observations must be a JSON object");
      }

      options.analysis.dynamic = dynamic;
    } catch (error) {
      io.stderr.write(
        `cj: cannot read ${options.analysis.dynamicPath}: ${errorMessage(error)}\n`
      );

      return 1;
    }
  }

  let report: JsonSerializable;

  try {
    const reportValue = options.analysis.insight
      ? investigate(code, toInvestigateOptions(options))
      : analyzeProgram(code, toAnalyzeProgramOptions(options));
    // SAFETY: toSerializable() removes analysis-only object graphs; remaining
    // BigInt values are handled by the CLI's JSON writer replacer.
    report = toSerializable(reportValue) as JsonSerializable;
  } catch (error) {
    io.stderr.write(`cj: ${errorMessage(error)}\n`);

    return 1;
  }

  let text;

  try {
    text = `${JSON.stringify(
      report,
      jsonReplacer,
      options.format.compact ? 0 : 2
    )}\n`;
  } catch (error) {
    io.stderr.write(
      `cj: cannot serialize analysis report: ${errorMessage(error)}\n`
    );

    return 1;
  }

  if (!output) {
    return writeStdout(io, text);
  }

  try {
    writeTextFile(output, text);
  } catch (error) {
    io.stderr.write(`cj: cannot write ${output}: ${errorMessage(error)}\n`);

    return 1;
  }

  return 0;
}

async function runDeobfuscateCli(
  code: string,
  options: CliModel,
  io: ResolvedCliIO
) {
  let result;

  try {
    result = await deobfuscateAsync(code, toDeobfuscateOptions(options));
  } catch (error) {
    io.stderr.write(`cj: ${errorMessage(error)}\n`);

    return 1;
  }

  if (!options.output) {
    return writeStdout(io, result);
  }

  try {
    writeTextFile(options.output, result);
  } catch (error) {
    io.stderr.write(
      `cj: cannot write ${options.output}: ${errorMessage(error)}\n`
    );

    return 1;
  }

  return 0;
}

const verifiedModes = {
  rebuild: (code: string, options: CliModel) =>
    rebuildBundle(code, toRebuildOptions(options)),
  restore: (code: string, options: CliModel) =>
    restoreProgram(code, toRestoreOptions(options)),
  clean: (code: string, options: CliModel) =>
    cleanBundle(code, toCleanOptions(options)),
};

/**
 * 重建 / 还原共用的 fail-closed 输出路径。
 *
 * - `status === "verified"`：写输出 / stdout；
 * - `status === "unverified"`（显式 `--no-strict`）：写输出并在 stderr 提示；
 * - `status === "reverted"`：不写输出，返回退出码 1。
 */
async function runVerifiedCli(
  kind: keyof typeof verifiedModes,
  code: string,
  options: CliModel,
  io: ResolvedCliIO
) {
  const {
    output,
    verification: { auditPath },
  } = options;
  let result;

  try {
    result = asVerificationResult(await verifiedModes[kind](code, options));
  } catch (error) {
    io.stderr.write(`cj: ${errorMessage(error)}\n`);

    return 1;
  }

  if (!result || typeof result.code !== "string") {
    io.stderr.write(`cj: ${kind} returned a malformed result\n`);

    return 1;
  }

  const audit: AuditResult | undefined = result.audit;

  if (!audit || typeof audit.status !== "string") {
    io.stderr.write(`cj: ${kind} returned a malformed audit result\n`);

    return 1;
  }

  const { rejection, status } = audit;
  let auditText: string | null = null;

  if (auditPath) {
    try {
      auditText = `${JSON.stringify(audit, jsonReplacer, 2)}\n`;
    } catch (error) {
      io.stderr.write(
        `cj: cannot write ${auditPath}: ${errorMessage(error)}\n`
      );

      return 1;
    }
  }

  const writesOutput =
    status === "verified" ||
    (status === "unverified" &&
      kind !== "clean" &&
      options.verification.strict === false);
  const stagedWrite =
    writesOutput && output !== null && auditPath !== null && auditText !== null;

  if (auditPath && auditText !== null && !stagedWrite) {
    try {
      writeTextFile(auditPath, auditText);
    } catch (error) {
      io.stderr.write(
        `cj: cannot write ${auditPath}: ${errorMessage(error)}\n`
      );

      return 1;
    }
  }

  if (status === "reverted") {
    if (!rejection) {
      io.stderr.write(`cj: ${kind} reverted without rejection evidence\n`);

      return 1;
    }

    io.stderr.write(
      `cj: ${kind} reverted (${rejection.code}: ${rejection.message}); input is unchanged\n`
    );

    return 1;
  }

  if (status === "unverified") {
    if (kind === "clean" || options.verification.strict !== false) {
      io.stderr.write(
        kind === "clean"
          ? `cj: ${kind} refused an unverified result (--clean is always strict)\n`
          : `cj: ${kind} refused an unverified result without --no-strict\n`
      );

      return 1;
    }

    io.stderr.write(
      `cj: warning: ${kind} kept an unverified result (${rejection?.code ?? "unknown"})\n`
    );
  }

  if (status !== "verified" && status !== "unverified") {
    io.stderr.write(
      `cj: ${kind} returned unexpected audit status: ${JSON.stringify(status)}\n`
    );

    return 1;
  }

  if (!output) {
    return writeStdout(io, result.code);
  }

  if (stagedWrite && auditPath !== null && auditText !== null) {
    const failure = writeVerifiedArtifacts(
      output,
      result.code,
      auditPath,
      auditText
    );

    if (failure) {
      io.stderr.write(
        `cj: cannot write ${failure.path}: ${errorMessage(failure.error)}\n`
      );

      if (failure.rollback) {
        io.stderr.write(
          `cj: rollback failed: ${errorMessage(failure.rollback.error)}; previous audit preserved at ${failure.rollback.backupPath}\n`
        );
      }

      return 1;
    }

    return 0;
  }

  try {
    writeTextFile(output, result.code);
  } catch (error) {
    io.stderr.write(`cj: cannot write ${output}: ${errorMessage(error)}\n`);

    return 1;
  }

  return 0;
}

interface ArtifactFailure {
  path: string;
  error: unknown;
  rollback?: RollbackFailure;
}

interface RollbackFailure {
  backupPath: string;
  error: Error;
}

type StageResult =
  | { ok: true; path: string }
  | { ok: false; failure: ArtifactFailure };

let artifactSequence = 0;

function siblingTempPath(targetPath: string, kind: string) {
  const resolved = path.resolve(targetPath);
  const suffix = `${process.pid}.${(artifactSequence++).toString(36)}`;

  return path.join(
    path.dirname(resolved),
    `.${path.basename(resolved)}.${suffix}.${kind}`
  );
}

function removeFileQuietly(filePath: string | null) {
  if (!filePath) {
    return;
  }

  try {
    unlinkSync(filePath);
  } catch (cleanupError) {
    void cleanupError;
  }
}

function stageArtifact(targetPath: string, contents: string) {
  const stagePath = siblingTempPath(targetPath, "stage");
  let result: StageResult;

  try {
    writeStageFile(stagePath, contents, existingTargetMode(targetPath));
    result = { ok: true, path: stagePath };
  } catch (error) {
    removeFileQuietly(stagePath);
    result = { ok: false, failure: { path: targetPath, error } };
  }

  return result;
}

function existingTargetMode(targetPath: string) {
  try {
    return statSync(targetPath).mode & 0o777;
  } catch (statError) {
    void statError;

    return null;
  }
}

/**
 * 独占创建并刷新暂存文件；已有目标文件的权限位在发布前保留，
 * 与 `writeTextFile()` 的原子替换语义一致。
 */
function writeStageFile(
  stagePath: string,
  contents: string,
  mode: number | null
) {
  let handle: number | null = null;

  try {
    handle = openSync(stagePath, "wx", mode ?? 0o666);
    writeFileSync(handle, contents, "utf8");
    fsyncSync(handle);
    closeSync(handle);
    handle = null;

    if (mode !== null) {
      chmodSync(stagePath, mode);
    }
  } catch (error) {
    if (handle !== null) {
      try {
        closeSync(handle);
      } catch (closeError) {
        void closeError;
      }
    }

    throw error;
  }
}

function backupExistingAudit(auditPath: string) {
  let stats;

  try {
    stats = lstatSync(auditPath);
  } catch (statError) {
    void statError;

    return null;
  }

  if (stats.isDirectory()) {
    return null;
  }

  const backupPath = siblingTempPath(auditPath, "backup");

  renameSync(auditPath, backupPath);

  return backupPath;
}

function restoreBackup(backupPath: string | null, auditPath: string) {
  if (!backupPath) {
    return null;
  }

  try {
    renameSync(backupPath, auditPath);

    return null;
  } catch (renameError) {
    const backupMode = existingTargetMode(backupPath);

    try {
      copyFileSync(backupPath, auditPath);

      if (backupMode !== null) {
        try {
          chmodSync(auditPath, backupMode);
        } catch (chmodError) {
          void chmodError;
        }
      }

      removeFileQuietly(backupPath);

      return null;
    } catch (copyError) {
      return {
        backupPath,
        error: new Error(
          `rename failed (${errorMessage(renameError)}); copy failed (${errorMessage(copyError)})`,
          { cause: copyError }
        ),
      };
    }
  }
}

function publishStagedArtifacts(
  auditStage: string,
  auditPath: string,
  outputStage: string,
  outputPath: string
) {
  let backup: string | null = null;

  try {
    backup = backupExistingAudit(auditPath);
  } catch (error) {
    removeFileQuietly(auditStage);
    removeFileQuietly(outputStage);

    return { path: auditPath, error };
  }

  try {
    renameSync(auditStage, auditPath);
  } catch (error) {
    const rollback = restoreBackup(backup, auditPath);

    removeFileQuietly(auditStage);
    removeFileQuietly(outputStage);

    return rollback
      ? { path: auditPath, error, rollback }
      : { path: auditPath, error };
  }

  try {
    renameSync(outputStage, outputPath);
  } catch (error) {
    removeFileQuietly(auditPath);

    const rollback = restoreBackup(backup, auditPath);

    removeFileQuietly(outputStage);

    return rollback
      ? { path: outputPath, error, rollback }
      : { path: outputPath, error };
  }

  removeFileQuietly(backup);

  return null;
}

/**
 * 先落盘审计与输出的暂存文件，再依次发布审计与输出。
 *
 * 保持“审计写失败不产出输出”的约束，同时保证输出写失败时不会留下
 * 本次运行的审计文件（已有审计文件回滚到原内容）。
 */
function writeVerifiedArtifacts(
  outputPath: string,
  outputContents: string,
  auditPath: string,
  auditContents: string
) {
  const auditStage = stageArtifact(auditPath, auditContents);

  if (!auditStage.ok) {
    return auditStage.failure;
  }

  const outputStage = stageArtifact(outputPath, outputContents);

  if (!outputStage.ok) {
    removeFileQuietly(auditStage.path);

    return outputStage.failure;
  }

  return publishStagedArtifacts(
    auditStage.path,
    auditPath,
    outputStage.path,
    outputPath
  );
}

// SAFETY: catch clauses expose unknown by design; this normalizer narrows it.
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorMessage(error: unknown) {
  if (error instanceof Error) {
    return error.message;
  }

  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return error.message;
  }

  return String(error);
}

type IsJsonObject = (value: unknown) => value is JsonObject;

// SAFETY: JSON.parse output is accepted only after object/array rejection.
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSON.parse output is parsed at this boundary
const isJsonObject = ((value: unknown) =>
  Boolean(value) &&
  typeof value === "object" &&
  !Array.isArray(value)) as IsJsonObject;

/** Structural result exposed by restore, rebuild, and clean before narrowing. */
interface VerificationSource {
  code: string;
  audit: object;
}

function asVerificationResult(value: VerificationSource) {
  // SAFETY: restore/rebuild/clean public results always expose code and audit.
  return value as VerificationResult;
}

// 只有作为可执行入口时才运行；被测试 import 时不产生副作用。
if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2));
}
