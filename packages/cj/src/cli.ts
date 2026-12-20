#!/usr/bin/env node
import { readFileSync } from "node:fs";
import process from "node:process";

import { investigate } from "@cj/analysis/insight.js";
import { toSerializable } from "@cj/analysis/report.js";
import {
  createErrorEnvelope,
  isCjError,
  sanitizeText,
  serializeErrorEnvelope,
} from "@cj/core/errors.js";
import type { CjErrorCode } from "@cj/core/errors.js";
import { createEventSink } from "@cj/core/observability.js";
import type { EventSink } from "@cj/core/observability.js";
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
import {
  canWriteEventLog,
  publishStagedArtifact,
  removeFileQuietly,
  stageArtifact,
  writeVerifiedArtifacts,
} from "./cli/artifacts.js";
import type { ArtifactFailure } from "./cli/artifacts.js";
import { prescanDiagnostics } from "./cli/diagnostics.js";
import { isJsonObject, parseEvidenceObject } from "./cli/evidence.js";
import type {
  CliIO,
  CliModel,
  CliOutput,
  ErrorFormat,
  JsonSerializable,
} from "./cli/model.js";
import { HELP, parseArgs } from "./cli/options.js";
import { errorMessage, writeChunk } from "./cli/write-completion.js";

export { HELP, parseArgs };
interface ResolvedCliIO {
  stdout: CliOutput;
  stderr: CliOutput;
}

interface CliSession extends ResolvedCliIO {
  errorFormat: ErrorFormat;
  eventLogPath: string | null;
  events: EventSink;
  mode: string | null;
  inputBytes: number | null;
  outputBytes: number | null;
}

interface CliFailureInput {
  code: CjErrorCode;
  message: string;
  text?: string;
  details?: unknown;
  cause?: unknown;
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

const KNOWN_AUDIT_FIELDS: ReadonlySet<string> = new Set(
  "schemaVersion engine tool mode status state complete verified rejection inputHash outputHash inputContractHash sourceType resolvedSourceType rounds stopReason converged idempotent transforms refusals adjudication proofs contract effects limitations guarantees analysis insight runtime equivalence reduction runtimeTrace fuzz rebuild clean restoreEquivalence prepare evidenceBinding".split(
    " "
  )
);

const KNOWN_REJECTION_FIELDS: ReadonlySet<string> = new Set(
  "code check message detail stage equivalenceStatus cause counterexamples input firstDifference".split(
    " "
  )
);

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

function createCliSession(
  io: CliIO,
  diagnostics: { errorFormat: ErrorFormat; eventLogPath: string | null }
) {
  const stdout: CliOutput = io.stdout ?? process.stdout;
  const stderr: CliOutput = io.stderr ?? process.stderr;

  const session: CliSession = {
    stdout,
    stderr,
    errorFormat: diagnostics.errorFormat,
    eventLogPath: diagnostics.eventLogPath,
    events: createEventSink({ enabled: diagnostics.eventLogPath !== null }),
    mode: null,
    inputBytes: null,
    outputBytes: null,
  };

  return session;
}

/** CLI 编排：参数解析 -> 读文件 -> 分派模式 -> 写文件 / stdout，返回退出码。 */
export async function runCli(argv: readonly string[], io: CliIO = {}) {
  const session = createCliSession(io, prescanDiagnostics(argv));
  let exitCode = 1;

  try {
    exitCode = await runCliSession(argv, session);
  } finally {
    exitCode = await finalizeSession(session, exitCode);
  }

  return exitCode;
}

async function runCliSession(argv: readonly string[], session: CliSession) {
  let parsed;

  try {
    parsed = parseArgs(argv);
  } catch (error) {
    const message = errorMessage(error);
    const code: CjErrorCode =
      message === "Missing input file"
        ? "CJ_CLI_MISSING_INPUT"
        : "CJ_CLI_USAGE";

    // A parse failure cannot validate event-log path collisions safely, so the
    // sink stays fail-closed off instead of risking an overwrite of the input.
    session.eventLogPath = null;
    session.events = createEventSink({ enabled: false });

    return fail(session, {
      code,
      message,
      text: `cj: ${sanitizeText(message)}\n\n${HELP}`,
      cause: error,
    });
  }
  if ("help" in parsed) {
    return runHelpCli(session, parsed.model);
  }

  session.errorFormat = parsed.diagnostics.errorFormat;
  session.eventLogPath = parsed.diagnostics.eventLogPath;
  session.events = createEventSink({
    enabled: session.eventLogPath !== null,
  });

  if (parsed.meta.version) {
    let version: string;

    try {
      version = readPackageVersion();
    } catch (error) {
      return fail(session, {
        code: "CJ_CLI_VERSION_READ",
        message: `cannot read version: ${errorMessage(error)}`,
        cause: error,
      });
    }

    return writeStdout(session, `${version}\n`);
  }
  const { input, output, mode } = parsed;

  if (!input) {
    return fail(session, {
      code: "CJ_CLI_MISSING_INPUT",
      message: "Missing input file",
    });
  }

  session.mode = mode;
  session.events.emit("cli.start", {
    mode,
    insight: parsed.analysis.insight,
    sandbox: parsed.sandbox.enabled,
  });

  try {
    assertNoPathCollision(
      input,
      [output, parsed.verification.auditPath, parsed.diagnostics.eventLogPath],
      [parsed.analysis.tracePath, parsed.analysis.dynamicPath]
    );
  } catch (error) {
    session.eventLogPath = null;

    return fail(session, {
      code: "CJ_CLI_PATH_COLLISION",
      message: errorMessage(error),
      cause: error,
    });
  }
  if (
    parsed.diagnostics.eventLogPath &&
    !canWriteEventLog(parsed.diagnostics.eventLogPath)
  ) {
    const eventLogPath = parsed.diagnostics.eventLogPath;

    session.eventLogPath = null;

    return fail(session, {
      code: "CJ_CLI_EVENT_LOG_WRITE",
      message: `cannot write ${eventLogPath}: destination is not a writable regular file`,
    });
  }
  let code;

  try {
    code = readTextFile(input);
  } catch (error) {
    const message = `cannot read ${input}: ${errorMessage(error)}`;
    const invalidUtf8 =
      message === `cannot read ${input}: ${input} is not valid UTF-8`;

    return fail(session, {
      code: invalidUtf8 ? "CJ_CLI_INPUT_INVALID" : "CJ_CLI_INPUT_READ",
      message,
      cause: error,
    });
  }
  session.inputBytes = Buffer.byteLength(code, "utf8");

  if (parsed.analysis.tracePath) {
    try {
      parsed.analysis.trace = parseEvidenceObject(
        parsed.analysis.tracePath,
        "trace must be a JSON object",
        "analysis.trace"
      );
    } catch (error) {
      return evidenceFailure(session, parsed.analysis.tracePath, error);
    }
  }
  switch (mode) {
    case "analyze": {
      return runAnalyzeCli(code, output, parsed, session);
    }

    case "deobfuscate": {
      return runDeobfuscateCli(code, parsed, session);
    }

    case "rebuild":
    case "restore":
    case "clean": {
      return runVerifiedCli(mode, code, parsed, session);
    }

    default: {
      return fail(session, {
        code: "CJ_CLI_USAGE",
        message: `unsupported mode: ${String(mode)}`,
      });
    }
  }
}

async function runHelpCli(io: CliSession, model: CliModel | undefined) {
  // Help is a usage-only path: never persist an event log that prescan may
  // have enabled, because it could overwrite the input or an existing target.
  const eventLogPath = model?.diagnostics.eventLogPath ?? io.eventLogPath;

  io.eventLogPath = null;
  io.events = createEventSink({ enabled: false });

  if (model) {
    io.errorFormat = model.diagnostics.errorFormat;

    if (eventLogPath !== null) {
      if (model.input !== null) {
        try {
          assertNoPathCollision(
            model.input,
            [model.output, model.verification.auditPath, eventLogPath],
            [model.analysis.tracePath, model.analysis.dynamicPath]
          );
        } catch (error) {
          return fail(io, {
            code: "CJ_CLI_PATH_COLLISION",
            message: errorMessage(error),
            cause: error,
          });
        }
      }

      return fail(io, {
        code: "CJ_CLI_USAGE",
        message: "--help cannot be combined with --event-log",
      });
    }
  }

  return writeStdout(io, HELP);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- evidence parser failures are untrusted caught values
function evidenceFailure(io: CliSession, filePath: string, error: unknown) {
  const code: CjErrorCode = isCjError(error)
    ? error.code
    : error instanceof SyntaxError
      ? "CJ_CLI_EVIDENCE_INVALID"
      : "CJ_CLI_EVIDENCE_READ";
  const summary =
    code === "CJ_CLI_EVIDENCE_READ"
      ? `cannot read ${filePath}`
      : `invalid ${filePath}`;

  return fail(io, {
    code,
    message: `${summary}: ${errorMessage(error)}`,
    details: isCjError(error) ? error.details : undefined,
    cause: error,
  });
}

async function finalizeSession(io: CliSession, exitCode: number) {
  if (io.events.enabled) {
    const mode = io.mode ?? "unknown";

    if (io.inputBytes !== null) {
      io.events.emitMetric("cli.input_bytes", io.inputBytes, { mode });
    }
    if (io.outputBytes !== null) {
      io.events.emitMetric("cli.output_bytes", io.outputBytes, { mode });
    }
    io.events.emit("cli.complete", {
      exitCode,
      ok: exitCode === 0,
      mode: io.mode,
      inputBytes: io.inputBytes,
      outputBytes: io.outputBytes,
    });
  }
  if (!io.eventLogPath) {
    return exitCode;
  }

  try {
    writeTextFile(io.eventLogPath, io.events.render());
    return exitCode;
  } catch (error) {
    await fail(io, {
      code: "CJ_CLI_EVENT_LOG_WRITE",
      message: `cannot write ${io.eventLogPath}: ${errorMessage(error)}`,
      cause: error,
    });
    return 1;
  }
}

/** JSON 序列化 BigInt 时输出带 `n` 后缀的字符串，而不是抛 TypeError。 */
function jsonReplacer(_key: string, value: JsonSerializable | bigint) {
  // Explicit policy: JSON has no BigInt; emit a stable `123n` string instead.
  return typeof value === "bigint" ? `${value}n` : value;
}

function serializeJsonText(
  value: JsonSerializable | AuditResult,
  space: number
) {
  const serialized: string | undefined = JSON.stringify(
    value,
    jsonReplacer,
    space
  );
  if (typeof serialized !== "string") {
    throw new Error("value is not JSON-serializable");
  }

  return `${serialized}\n`;
}

/** 集中式 stderr 写入：任何流错误都不会逃逸出 runCli。 */
async function writeStderrRaw(io: ResolvedCliIO, message: string) {
  try {
    await writeChunk(io.stderr, message);

    return true;
  } catch (error) {
    void error;

    return false;
  }
}

async function fail(io: CliSession, input: CliFailureInput) {
  if (io.errorFormat === "json") {
    const envelope = createErrorEnvelope(input.code, input.message, {
      details: input.details,
      cause: input.cause,
    });

    await writeStderrRaw(io, serializeErrorEnvelope(envelope));
  } else {
    await writeStderrRaw(
      io,
      input.text ?? `cj: ${sanitizeText(input.message)}\n`
    );
  }

  io.events.emit("cli.error", { code: input.code, exitCode: 1 });
  return 1;
}

/** 写入 stderr 的结构化 warning（不改变退出码）。 */
async function writeWarning(io: CliSession, message: string) {
  await writeStderrRaw(io, `cj: warning: ${sanitizeText(message)}\n`);
}

/** 写入 stdout；失败时报告到 stderr 并以 exit code 1 失败关闭。 */
async function writeStdout(io: CliSession, text: string) {
  try {
    await writeChunk(io.stdout, text);
    return 0;
  } catch (error) {
    return fail(io, {
      code: "CJ_CLI_STDOUT_WRITE",
      message: `cannot write stdout: ${errorMessage(error)}`,
      cause: error,
    });
  }
}

/** 只读分析入口：输出 `analyzeProgram()` 的稳定 JSON 报告。 */
async function runAnalyzeCli(
  code: string,
  output: string | null,
  options: CliModel,
  io: CliSession
) {
  if (options.analysis.dynamicPath) {
    try {
      options.analysis.dynamic = parseEvidenceObject(
        options.analysis.dynamicPath,
        "observations must be a JSON object",
        "analysis.dynamic"
      );
    } catch (error) {
      return evidenceFailure(io, options.analysis.dynamicPath, error);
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
    return fail(io, {
      code: "CJ_CLI_ANALYSIS_FAILED",
      message: errorMessage(error),
      cause: error,
    });
  }

  let text: string;
  try {
    text = serializeJsonText(report, options.format.compact ? 0 : 2);
  } catch (error) {
    return fail(io, {
      code: "CJ_CLI_SERIALIZE",
      message: `cannot serialize analysis report: ${errorMessage(error)}`,
      cause: error,
    });
  }
  io.outputBytes = Buffer.byteLength(text, "utf8");

  if (!output) {
    return writeStdout(io, text);
  }

  try {
    writeTextFile(output, text);
  } catch (error) {
    return fail(io, {
      code: "CJ_CLI_OUTPUT_WRITE",
      message: `cannot write ${output}: ${errorMessage(error)}`,
      cause: error,
    });
  }
  return 0;
}

async function runDeobfuscateCli(
  code: string,
  options: CliModel,
  io: CliSession
) {
  let result;

  try {
    result = await deobfuscateAsync(code, toDeobfuscateOptions(options));
  } catch (error) {
    return fail(io, {
      code: "CJ_CLI_DEOBFUSCATE_FAILED",
      message: errorMessage(error),
      cause: error,
    });
  }

  if (typeof result !== "string") {
    return fail(io, {
      code: "CJ_CLI_RESULT_INVALID",
      message: "cannot serialize deobfuscate output: result is not a string",
    });
  }
  io.outputBytes = Buffer.byteLength(result, "utf8");
  if (!options.output) {
    return writeStdout(io, result);
  }

  try {
    writeTextFile(options.output, result);
  } catch (error) {
    return fail(io, {
      code: "CJ_CLI_OUTPUT_WRITE",
      message: `cannot write ${options.output}: ${errorMessage(error)}`,
      cause: error,
    });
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

function auditStatusOf(status: string) {
  if (
    status === "verified" ||
    status === "unverified" ||
    status === "reverted"
  ) {
    return status;
  }
  return null;
}

function auditFailure(message: string) {
  return { ok: false as const, message };
}

function validateRejection(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- mocked/library audit evidence is untrusted at the CLI boundary
  value: unknown,
  kind: string
) {
  if (!isJsonObject(value)) {
    return auditFailure(`${kind} returned a malformed audit rejection`);
  }

  const unknown = Object.keys(value).find(
    (key) => !KNOWN_REJECTION_FIELDS.has(key)
  );

  if (unknown !== undefined) {
    return auditFailure(
      `${kind} returned a rejection with unknown field: ${unknown}`
    );
  }

  const code = Reflect.get(value, "code");
  const message = Reflect.get(value, "message");

  if (typeof code !== "string" || code.trim().length === 0) {
    return auditFailure(
      `${kind} returned a rejection without a non-empty string code`
    );
  }
  if (typeof message !== "string" || message.trim().length === 0) {
    return auditFailure(
      `${kind} returned a rejection without a non-empty string message`
    );
  }

  return { ok: true as const, value: { code, message } };
}

function validateAuditResult(audit: AuditResult, kind: string) {
  const status = auditStatusOf(audit.status);

  if (!status) {
    return auditFailure(
      `${kind} returned unexpected audit status: ${JSON.stringify(audit.status)}`
    );
  }

  const unknown = Object.keys(audit).find(
    (key) => !KNOWN_AUDIT_FIELDS.has(key)
  );

  if (unknown !== undefined) {
    return auditFailure(
      `${kind} returned an audit with unknown field: ${unknown}`
    );
  }
  const rawRejection = Reflect.get(audit, "rejection");
  const hasRejection =
    Object.hasOwn(audit, "rejection") &&
    rawRejection !== null &&
    rawRejection !== undefined;
  if (status === "verified") {
    if (hasRejection) {
      return auditFailure(
        `${kind} returned verified status with contradictory rejection evidence`
      );
    }

    return { ok: true as const, status, rejection: null };
  }

  if (!hasRejection) {
    return auditFailure(
      status === "reverted"
        ? `${kind} reverted without rejection evidence`
        : `${kind} unverified without rejection evidence`
    );
  }

  const rejection = validateRejection(rawRejection, kind);
  if (!rejection.ok) {
    return auditFailure(rejection.message);
  }

  return { ok: true as const, status, rejection: rejection.value };
}

/** 重建 / 还原共用的 fail-closed 输出路径。 */
async function runVerifiedCli(
  kind: keyof typeof verifiedModes,
  code: string,
  options: CliModel,
  io: CliSession
) {
  const {
    output,
    verification: { auditPath },
  } = options;
  let result;

  try {
    result = asVerificationResult(await verifiedModes[kind](code, options));
  } catch (error) {
    return fail(io, {
      code: "CJ_CLI_VERIFICATION_FAILED",
      message: errorMessage(error),
      cause: error,
    });
  }

  if (!result || typeof result.code !== "string") {
    return fail(io, {
      code: "CJ_CLI_RESULT_INVALID",
      message: `${kind} returned a malformed result`,
    });
  }

  const audit: AuditResult | undefined = result.audit;

  if (
    !audit ||
    typeof audit !== "object" ||
    Array.isArray(audit) ||
    typeof audit.status !== "string"
  ) {
    return fail(io, {
      code: "CJ_CLI_AUDIT_INVALID",
      message: `${kind} returned a malformed audit result`,
    });
  }

  const validation = validateAuditResult(audit, kind);
  if (!validation.ok) {
    return fail(io, {
      code: "CJ_CLI_AUDIT_INVALID",
      message: validation.message,
    });
  }
  const { status, rejection } = validation;
  let auditText: string | null = null;

  io.events.emit("cli.verification", {
    kind,
    status,
    strict: kind === "clean" || options.verification.strict !== false,
    hasRejection: Boolean(rejection),
  });

  if (auditPath) {
    try {
      auditText = serializeJsonText(audit, 2);
    } catch (error) {
      return fail(io, {
        code: "CJ_CLI_SERIALIZE",
        message: `cannot write ${auditPath}: ${errorMessage(error)}`,
        cause: error,
      });
    }
  }
  if (status === "reverted") {
    await writeAuditIfRequested(io, auditPath, auditText);

    return fail(io, {
      code: "CJ_CLI_VERIFICATION_REVERTED",
      message: `${kind} reverted (${rejection?.code ?? "unknown"}: ${rejection?.message ?? "unknown"}); input is unchanged`,
      details: {
        kind,
        rejectionCode: rejection?.code ?? null,
      },
    });
  }

  if (
    status === "unverified" &&
    (kind === "clean" || options.verification.strict !== false)
  ) {
    await writeAuditIfRequested(io, auditPath, auditText);

    return fail(io, {
      code: "CJ_CLI_UNVERIFIED_REFUSED",
      message:
        kind === "clean"
          ? `${kind} refused an unverified result (--clean is always strict)`
          : `${kind} refused an unverified result without --no-strict`,
      details: { kind },
    });
  }

  if (status === "unverified") {
    const rejectionCode = rejection?.code ?? "unknown";

    await writeWarning(
      io,
      `${kind} kept an unverified result (${rejectionCode})`
    );
    io.events.emit("cli.warning", { kind, code: rejectionCode });
  }

  io.outputBytes = Buffer.byteLength(result.code, "utf8");

  if (!output) {
    if (auditPath && auditText !== null) {
      const auditStage = stageArtifact(auditPath, auditText);

      if (!auditStage.ok) {
        await reportArtifactFailure(io, auditStage.failure);

        return 1;
      }
      const stdoutCode = await writeStdout(io, result.code);

      if (stdoutCode !== 0) {
        removeFileQuietly(auditStage.path);

        return 1;
      }
      const failure = publishStagedArtifact(auditStage.path, auditPath);

      if (failure) {
        await reportArtifactFailure(io, failure);
        return 1;
      }

      return 0;
    }

    return writeStdout(io, result.code);
  }

  if (auditPath && auditText !== null) {
    const failure = writeVerifiedArtifacts(
      output,
      result.code,
      auditPath,
      auditText
    );

    if (failure) {
      await reportArtifactFailure(io, failure);
      return 1;
    }

    return 0;
  }

  try {
    writeTextFile(output, result.code);
  } catch (error) {
    return fail(io, {
      code: "CJ_CLI_OUTPUT_WRITE",
      message: `cannot write ${output}: ${errorMessage(error)}`,
      cause: error,
    });
  }

  return 0;
}

async function writeAuditIfRequested(
  io: CliSession,
  auditPath: string | null,
  auditText: string | null
) {
  if (!auditPath || auditText === null) {
    return;
  }
  const staged = stageArtifact(auditPath, auditText);
  const failure = staged.ok
    ? publishStagedArtifact(staged.path, auditPath)
    : staged.failure;

  if (failure) {
    await reportArtifactFailure(io, failure);
  }
}

async function reportArtifactFailure(io: CliSession, failure: ArtifactFailure) {
  await fail(io, {
    code: "CJ_CLI_OUTPUT_WRITE",
    message: `cannot write ${failure.path}: ${errorMessage(failure.error)}`,
    details: { path: failure.path },
    cause: failure.error,
  });

  if (failure.rollback) {
    await fail(io, {
      code: "CJ_CLI_ROLLBACK_FAILED",
      message: `rollback failed: ${errorMessage(failure.rollback.error)}; previous audit preserved at ${failure.rollback.backupPath}`,
      details: {
        backupPath: failure.rollback.backupPath,
        path: failure.path,
      },
      cause: failure.rollback.error,
    });
  }
}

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
  try {
    process.exitCode = await runCli(process.argv.slice(2));
  } catch (error) {
    process.exitCode = 1;
    try {
      await writeChunk(process.stderr, `cj: fatal: ${errorMessage(error)}\n`);
    } catch (writeError) {
      void writeError;
    }
  }
}
