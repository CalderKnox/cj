#!/usr/bin/env node

import { readFileSync } from "node:fs";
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
  CliMode,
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

type ProduceVerificationResult = () =>
  | VerificationResult
  | Promise<VerificationResult>;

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

  let parsed;

  try {
    parsed = parseArgs(argv);
  } catch (error) {
    stderr.write(`cj: ${errorMessage(error)}\n\n${HELP}`);

    return 1;
  }

  if ("help" in parsed) {
    stdout.write(HELP);

    return 0;
  }

  if (parsed.meta.version) {
    stdout.write(`${readPackageVersion()}\n`);

    return 0;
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
      return runAnalyzeCli(code, output, parsed, { stdout, stderr });
    }

    case "deobfuscate": {
      return runDeobfuscateCli(code, parsed, { stdout, stderr });
    }

    case "rebuild": {
      return runRebuildCli(code, parsed, { stdout, stderr });
    }

    case "restore": {
      return runRestoreCli(code, parsed, { stdout, stderr });
    }

    case "clean": {
      return runCleanCli(code, parsed, { stdout, stderr });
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
    io.stdout.write(text);

    return 0;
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
    io.stdout.write(result);

    return 0;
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

/**
 * 还原路径：无副作用重建 + 封闭运行时等价验证，fail-closed。
 *
 * - `status === "verified"`：写输出 / stdout；
 * - `status === "unverified"`（显式 `--no-strict`）：写输出并在 stderr 提示；
 * - `status === "reverted"`：不写输出，返回退出码 1。
 */
async function runRestoreCli(
  code: string,
  options: CliModel,
  io: ResolvedCliIO
) {
  return runVerifiedCli({
    kind: "restore",
    output: options.output,
    io,
    auditPath: options.verification.auditPath,
    produce: async () =>
      asVerificationResult(
        await restoreProgram(code, toRestoreOptions(options))
      ),
  });
}

/**
 * 一站式清洁入口：强制 strict + verify + replays >= 2。
 *
 * `--no-strict` / `--replays 1` 等请求不会被采纳，但会作为
 * `audit.clean.overrides` 出现在审计里，而不是被静默忽略。
 */
async function runCleanCli(code: string, options: CliModel, io: ResolvedCliIO) {
  return runVerifiedCli({
    kind: "clean",
    output: options.output,
    io,
    auditPath: options.verification.auditPath,
    produce: async () =>
      asVerificationResult(await cleanBundle(code, toCleanOptions(options))),
  });
}

async function runRebuildCli(
  code: string,
  options: CliModel,
  io: ResolvedCliIO
) {
  return runVerifiedCli({
    kind: "rebuild",
    output: options.output,
    io,
    auditPath: options.verification.auditPath,
    produce: async () =>
      asVerificationResult(
        await rebuildBundle(code, toRebuildOptions(options))
      ),
  });
}

/**
 * 重建 / 还原共用的 fail-closed 输出路径。
 *
 * - `status === "verified"`：写输出 / stdout；
 * - `status === "unverified"`（显式 `--no-strict`）：写输出并在 stderr 提示；
 * - `status === "reverted"`：不写输出，返回退出码 1。
 */
async function runVerifiedCli({
  kind,
  output,
  io,
  auditPath,
  produce,
}: {
  kind: CliMode;
  output: string | null;
  io: ResolvedCliIO;
  auditPath: string | null;
  produce: ProduceVerificationResult;
}) {
  let result;

  try {
    result = await produce();
  } catch (error) {
    io.stderr.write(`cj: ${errorMessage(error)}\n`);

    return 1;
  }

  if (auditPath) {
    try {
      writeTextFile(
        auditPath,
        `${JSON.stringify(result.audit, jsonReplacer, 2)}\n`
      );
    } catch (error) {
      io.stderr.write(
        `cj: cannot write ${auditPath}: ${errorMessage(error)}\n`
      );

      return 1;
    }
  }

  if (result.audit.status === "reverted") {
    const rejection = result.audit.rejection;

    if (!rejection) {
      io.stderr.write(`cj: ${kind} reverted without rejection evidence\n`);

      return 1;
    }

    io.stderr.write(
      `cj: ${kind} reverted (${rejection.code}: ${rejection.message}); input is unchanged\n`
    );

    return 1;
  }

  if (result.audit.status === "unverified") {
    io.stderr.write(
      `cj: warning: ${kind} kept an unverified result (${result.audit.rejection?.code ?? "unknown"})\n`
    );
  }

  if (!output) {
    io.stdout.write(result.code);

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
