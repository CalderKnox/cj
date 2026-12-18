#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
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

const KNOWN_AUDIT_FIELDS: ReadonlySet<string> = new Set(
  "schemaVersion engine tool mode status rejection inputHash outputHash inputContractHash sourceType resolvedSourceType rounds stopReason converged idempotent transforms refusals adjudication proofs contract effects limitations guarantees analysis insight runtime equivalence reduction runtimeTrace fuzz rebuild clean restoreEquivalence prepare evidenceBinding".split(
    " "
  )
);

const KNOWN_REJECTION_FIELDS: ReadonlySet<string> = new Set(
  "code check message detail stage equivalenceStatus cause counterexamples input firstDifference".split(
    " "
  )
);

const MAX_EVIDENCE_JSON_BYTES = 1_048_576;
const MAX_EVIDENCE_JSON_DEPTH = 64;
const MAX_EVIDENCE_JSON_NODES = 100_000;
const MAX_TEMP_BASENAME = 32;
const FORBIDDEN_JSON_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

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

type StreamErrorListener = (error: Error | null) => void;
type StreamWriteResult = undefined | boolean | PromiseLike<void>;

interface EventStream extends CliOutput {
  write: (
    chunk: string,
    encodingOrCallback?: undefined | StreamErrorListener,
    callback?: StreamErrorListener
  ) => StreamWriteResult;
  once: (event: string, listener: StreamErrorListener) => void;
  removeListener?: (event: string, listener: StreamErrorListener) => void;
  off?: (event: string, listener: StreamErrorListener) => void;
  writableFinished?: boolean;
  _writableState?: unknown;
}

/** CLI 编排：参数解析 -> 读文件 -> 分派模式 -> 写文件 / stdout，返回退出码。 */
export async function runCli(argv: readonly string[], io: CliIO = {}) {
  const stdout: CliOutput = io.stdout ?? process.stdout;
  const stderr: CliOutput = io.stderr ?? process.stderr;
  const streams: ResolvedCliIO = { stdout, stderr };

  let parsed;

  try {
    parsed = parseArgs(argv);
  } catch (error) {
    await writeErr(streams, `cj: ${errorMessage(error)}\n\n${HELP}`);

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
      await writeErr(
        streams,
        `cj: cannot read version: ${errorMessage(error)}\n`
      );

      return 1;
    }

    return writeStdout(streams, `${version}\n`);
  }
  const { input, output, mode } = parsed;

  if (!input) {
    await writeErr(streams, "cj: Missing input file\n");
    return 1;
  }

  try {
    assertNoPathCollision(
      input,
      [output, parsed.verification.auditPath],
      [parsed.analysis.tracePath, parsed.analysis.dynamicPath]
    );
  } catch (error) {
    await writeErr(streams, `cj: ${errorMessage(error)}\n`);

    return 1;
  }
  let code;

  try {
    code = readTextFile(input);
  } catch (error) {
    await writeErr(
      streams,
      `cj: cannot read ${input}: ${errorMessage(error)}\n`
    );

    return 1;
  }

  if (parsed.analysis.tracePath) {
    try {
      parsed.analysis.trace = parseEvidenceObject(
        parsed.analysis.tracePath,
        "trace must be a JSON object"
      );
    } catch (error) {
      await writeErr(
        streams,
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
      await writeErr(streams, `cj: unsupported mode: ${mode}\n`);

      return 1;
    }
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

function isPromiseLike<T>(value: T): value is T & PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof Reflect.get(value, "then") === "function"
  );
}

// SAFETY: EventEmitter-like outputs expose once plus removeListener/off; the
// optional checks below verify the shape before any cast-derived use.
function asEventStream(output: CliOutput) {
  // SAFETY: Partial<EventStream> only makes the stream hooks optional; the
  // following checks reject every shape that does not provide them.
  const candidate = output as Partial<EventStream>;

  if (
    typeof candidate.once === "function" &&
    (typeof candidate.removeListener === "function" ||
      typeof candidate.off === "function")
  ) {
    // SAFETY: once and removeListener/off were verified above; write comes
    // from CliOutput and accepts injected chunks.
    return candidate as EventStream;
  }
  return null;
}

function isNodeWritable(stream: EventStream) {
  return (
    stream._writableState !== undefined ||
    typeof stream.writableFinished === "boolean"
  );
}

function removeErrorListener(
  stream: EventStream,
  listener: StreamErrorListener
) {
  if (stream.removeListener) {
    stream.removeListener("error", listener);
  } else if (stream.off) {
    stream.off("error", listener);
  }
}

function toError(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- stream errors cross an untyped event boundary
  error: unknown
) {
  return error instanceof Error ? error : new Error(errorMessage(error));
}

async function settleStreamPromise(
  result: PromiseLike<unknown>,
  finish: (error?: Error | null) => void
) {
  try {
    await Promise.resolve(result);
    finish();
  } catch (error) {
    finish(toError(error));
  }
}

function usesTerminalCallback(stream: EventStream) {
  try {
    const source = Function.prototype.toString.call(stream.write);
    const close = source.indexOf(")");
    const header = close === -1 ? source : source.slice(0, close);

    return (
      header.includes("...") ||
      (stream.write.length === 0 && /\barguments\b/u.test(source))
    );
  } catch {
    return false;
  }
}

function writeWithSettlement(stream: EventStream, text: string) {
  // oxlint-disable-next-line promise/avoid-new -- stream completion is bridged from Node events/callbacks into a promise
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onError = (error: Error | null) => {
      finish(error ?? new Error("stream error"));
    };
    const finish = (error?: Error | null, keepListener = false) => {
      if (settled) {
        return;
      }

      settled = true;
      if (keepListener) {
        setImmediate(() => {
          removeErrorListener(stream, onError);
        });
      } else {
        removeErrorListener(stream, onError);
      }

      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };

    stream.once("error", onError);
    const callback = (error?: Error | null) =>
      finish(error ?? null, Boolean(error));

    try {
      let waitForCallback = true;
      let result: StreamWriteResult;

      if (isNodeWritable(stream)) {
        result = stream.write(text, callback);
      } else if (stream.write.length >= 3) {
        result = stream.write(text, undefined, callback);
      } else if (stream.write.length === 2) {
        result = stream.write(text, callback);
      } else {
        result = stream.write(text, callback, callback);
        waitForCallback = usesTerminalCallback(stream);
      }
      if (isPromiseLike(result)) {
        void settleStreamPromise(result, finish);
      } else if (!waitForCallback) {
        setImmediate(() => finish());
      }
    } catch (error) {
      finish(toError(error));
    }
  });
}

type CliCompletion = NonNullable<CliOutput["completion"]>;

type WritableCall = (
  chunk: string,
  encodingOrCallback?: undefined | StreamErrorListener,
  callback?: StreamErrorListener
) => StreamWriteResult;

function writeWithExplicitCompletion(
  output: CliOutput,
  stream: EventStream | null,
  text: string,
  completion: CliCompletion
) {
  // oxlint-disable-next-line promise/avoid-new -- completion protocols bridge callbacks, events, and promises into one settlement
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onError = (error: Error | null) => {
      finish(error ?? new Error("stream error"));
    };
    const finish = (error?: Error | null, keepListener = false) => {
      if (settled) {
        return;
      }

      settled = true;
      if (stream) {
        if (keepListener) {
          setImmediate(() => {
            removeErrorListener(stream, onError);
          });
        } else {
          removeErrorListener(stream, onError);
        }
      }

      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };

    stream?.once("error", onError);

    try {
      if (completion === "sync") {
        output.write(text);
        finish();
        return;
      }
      if (completion === "promise") {
        const result = output.write(text);

        if (!isPromiseLike(result)) {
          finish(
            new Error("promise completion writer did not return a Promise")
          );
          return;
        }
        void settleStreamPromise(result, finish);
        return;
      }

      // SAFETY: explicit callback completion writers receive callback
      // arguments even though CliOutput.write declares only the chunk.
      const write = output.write as WritableCall;
      const callback = (error?: Error | null) =>
        finish(error ?? null, Boolean(error));
      let result: StreamWriteResult;

      if (write.length >= 3) {
        result = write(text, undefined, callback);
      } else if (write.length === 2) {
        result = write(text, callback);
      } else {
        result = write(text, callback, callback);
      }
      if (isPromiseLike(result)) {
        void Promise.resolve(result).catch((error) => {
          finish(toError(error));
        });
      }
    } catch (error) {
      finish(toError(error));
    }
  });
}

async function writeChunk(output: CliOutput, text: string) {
  if (text.length === 0) {
    return;
  }

  const stream = asEventStream(output);

  if (stream && isNodeWritable(stream)) {
    await writeWithSettlement(stream, text);
    return;
  }
  if (output.completion) {
    await writeWithExplicitCompletion(output, stream, text, output.completion);
    return;
  }
  if (!stream) {
    const result = output.write(text);

    if (isPromiseLike(result)) {
      await Promise.resolve(result);
    }

    return;
  }
  await writeWithSettlement(stream, text);
}

/** 集中式 stderr 写入：任何流错误都不会逃逸出 runCli。 */
async function writeErr(io: ResolvedCliIO, message: string) {
  try {
    await writeChunk(io.stderr, message);

    return true;
  } catch (error) {
    void error;

    return false;
  }
}

/** 写入 stdout；失败时报告到 stderr 并以 exit code 1 失败关闭。 */
async function writeStdout(io: ResolvedCliIO, text: string) {
  try {
    await writeChunk(io.stdout, text);
    return 0;
  } catch (error) {
    await writeErr(io, `cj: cannot write stdout: ${errorMessage(error)}\n`);

    return 1;
  }
}

/** 只读分析入口：输出 `analyzeProgram()` 的稳定 JSON 报告。 */
async function runAnalyzeCli(
  code: string,
  output: string | null,
  options: CliModel,
  io: ResolvedCliIO
) {
  if (options.analysis.dynamicPath) {
    try {
      options.analysis.dynamic = parseEvidenceObject(
        options.analysis.dynamicPath,
        "observations must be a JSON object"
      );
    } catch (error) {
      await writeErr(
        io,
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
    await writeErr(io, `cj: ${errorMessage(error)}\n`);

    return 1;
  }

  let text: string;
  try {
    text = serializeJsonText(report, options.format.compact ? 0 : 2);
  } catch (error) {
    await writeErr(
      io,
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
    await writeErr(io, `cj: cannot write ${output}: ${errorMessage(error)}\n`);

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
    await writeErr(io, `cj: ${errorMessage(error)}\n`);

    return 1;
  }

  if (typeof result !== "string") {
    await writeErr(
      io,
      "cj: cannot serialize deobfuscate output: result is not a string\n"
    );
    return 1;
  }
  if (!options.output) {
    return writeStdout(io, result);
  }

  try {
    writeTextFile(options.output, result);
  } catch (error) {
    await writeErr(
      io,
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

  if (unknown) {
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

  if (unknown) {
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
    await writeErr(io, `cj: ${errorMessage(error)}\n`);

    return 1;
  }

  if (!result || typeof result.code !== "string") {
    await writeErr(io, `cj: ${kind} returned a malformed result\n`);
    return 1;
  }

  const audit: AuditResult | undefined = result.audit;

  if (
    !audit ||
    typeof audit !== "object" ||
    Array.isArray(audit) ||
    typeof audit.status !== "string"
  ) {
    await writeErr(io, `cj: ${kind} returned a malformed audit result\n`);

    return 1;
  }

  const validation = validateAuditResult(audit, kind);
  if (!validation.ok) {
    await writeErr(io, `cj: ${validation.message}\n`);

    return 1;
  }
  const { status, rejection } = validation;
  let auditText: string | null = null;

  if (auditPath) {
    try {
      auditText = serializeJsonText(audit, 2);
    } catch (error) {
      await writeErr(
        io,
        `cj: cannot write ${auditPath}: ${errorMessage(error)}\n`
      );

      return 1;
    }
  }
  if (status === "reverted") {
    await writeAuditIfRequested(io, auditPath, auditText);

    await writeErr(
      io,
      `cj: ${kind} reverted (${rejection?.code ?? "unknown"}: ${rejection?.message ?? "unknown"}); input is unchanged\n`
    );

    return 1;
  }

  if (
    status === "unverified" &&
    (kind === "clean" || options.verification.strict !== false)
  ) {
    await writeAuditIfRequested(io, auditPath, auditText);

    await writeErr(
      io,
      kind === "clean"
        ? `cj: ${kind} refused an unverified result (--clean is always strict)\n`
        : `cj: ${kind} refused an unverified result without --no-strict\n`
    );
    return 1;
  }

  if (status === "unverified") {
    await writeErr(
      io,
      `cj: warning: ${kind} kept an unverified result (${rejection?.code ?? "unknown"})\n`
    );
  }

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
    await writeErr(io, `cj: cannot write ${output}: ${errorMessage(error)}\n`);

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

function resolvedSiblingTarget(targetPath: string) {
  const absolute = path.resolve(targetPath);
  const base = path.basename(absolute);
  const parent = path.dirname(absolute);

  if (base === "" || base === "." || base === "..") {
    return absolute;
  }

  try {
    return path.join(realpathSync.native(parent), base);
  } catch (error) {
    void error;
    return absolute;
  }
}

function siblingTempPath(targetPath: string, kind: string) {
  const resolved = resolvedSiblingTarget(targetPath);
  const base = path.basename(resolved).slice(0, MAX_TEMP_BASENAME);
  const suffix = `${process.pid}.${(artifactSequence++).toString(36)}.${randomBytes(8).toString("hex")}`;
  return path.join(path.dirname(resolved), `.${base}.${suffix}.${kind}`);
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

function errorCode(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Node filesystem errors are untyped values
  error: unknown
) {
  if (error && typeof error === "object") {
    const code = Reflect.get(error, "code");

    if (typeof code === "string") {
      return code;
    }
  }

  return null;
}

function ensureAbsent(filePath: string, label: string) {
  try {
    lstatSync(filePath);
  } catch (statError) {
    if (errorCode(statError) === "ENOENT") {
      return;
    }

    throw statError;
  }
  throw new Error(`${label} destination already exists: ${filePath}`);
}

function stageArtifact(targetPath: string, contents: string) {
  const stagePath = siblingTempPath(targetPath, "stage");

  try {
    writeStageFile(stagePath, contents, existingTargetMode(targetPath));

    return { ok: true, path: stagePath } satisfies StageResult;
  } catch (error) {
    return {
      ok: false,
      failure: { path: targetPath, error },
    } satisfies StageResult;
  }
}

function existingTargetMode(targetPath: string) {
  try {
    return statSync(targetPath).mode & 0o777;
  } catch (statError) {
    void statError;

    return null;
  }
}

/** 独占创建并刷新暂存文件，保留已有目标文件的权限位。 */
function writeStageFile(
  stagePath: string,
  contents: string,
  mode: number | null
) {
  let handle: number | null = null;
  let created = false;

  try {
    handle = openSync(stagePath, "wx", mode ?? 0o666);
    created = true;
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

    if (created) {
      removeFileQuietly(stagePath);
    }

    throw error;
  }
}

function backupExistingAudit(auditPath: string) {
  let stats;

  try {
    stats = lstatSync(auditPath);
  } catch (statError) {
    if (errorCode(statError) === "ENOENT") {
      return null;
    }
    throw statError;
  }
  if (stats.isDirectory()) {
    return null;
  }

  const backupPath = siblingTempPath(auditPath, "backup");

  ensureAbsent(backupPath, "backup");
  renameSync(auditPath, backupPath);

  return backupPath;
}

function fsyncFile(filePath: string) {
  const handle = openSync(filePath, "r+");
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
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
    const restoreStage = siblingTempPath(auditPath, "restore");
    let created = false;

    try {
      ensureAbsent(restoreStage, "restore staging");
      created = true;
      copyFileSync(backupPath, restoreStage);

      if (backupMode !== null) {
        try {
          chmodSync(restoreStage, backupMode);
        } catch (chmodError) {
          void chmodError;
        }
      }
      fsyncFile(restoreStage);
      renameSync(restoreStage, auditPath);
      removeFileQuietly(backupPath);

      return null;
    } catch (copyError) {
      if (created) {
        removeFileQuietly(restoreStage);
      }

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

function publishStagedArtifact(stagePath: string, targetPath: string) {
  let backup: string | null = null;

  try {
    backup = backupExistingAudit(targetPath);
  } catch (error) {
    removeFileQuietly(stagePath);

    return { path: targetPath, error };
  }
  try {
    renameSync(stagePath, targetPath);
  } catch (error) {
    const rollback = restoreBackup(backup, targetPath);

    removeFileQuietly(stagePath);
    return artifactFailure(targetPath, error, rollback);
  }

  removeFileQuietly(backup);

  return null;
}

async function writeAuditIfRequested(
  io: ResolvedCliIO,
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

function artifactFailure(
  path: string,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- filesystem errors are carried as untrusted causes
  error: unknown,
  rollback: RollbackFailure | null
) {
  return rollback ? { path, error, rollback } : { path, error };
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

    return artifactFailure(auditPath, error, rollback);
  }

  try {
    renameSync(outputStage, outputPath);
  } catch (error) {
    removeFileQuietly(auditPath);

    const rollback = restoreBackup(backup, auditPath);

    removeFileQuietly(outputStage);
    return artifactFailure(outputPath, error, rollback);
  }

  removeFileQuietly(backup);

  return null;
}

/** 先暂存审计与输出，再依次发布；输出写失败时回滚审计。 */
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

async function reportArtifactFailure(
  io: ResolvedCliIO,
  failure: ArtifactFailure
) {
  await writeErr(
    io,
    `cj: cannot write ${failure.path}: ${errorMessage(failure.error)}\n`
  );

  if (failure.rollback) {
    await writeErr(
      io,
      `cj: rollback failed: ${errorMessage(failure.rollback.error)}; previous audit preserved at ${failure.rollback.backupPath}\n`
    );
  }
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

interface JsonTreeState {
  nodes: number;
}

function readBoundedEvidenceText(filePath: string) {
  const info = statSync(filePath);

  if (!info.isFile()) {
    throw new Error(`${filePath} is not a regular file`);
  }

  if (info.size > MAX_EVIDENCE_JSON_BYTES) {
    throw new Error(`JSON input exceeds ${MAX_EVIDENCE_JSON_BYTES} bytes`);
  }

  const handle = openSync(filePath, "r");
  const buffer = Buffer.alloc(MAX_EVIDENCE_JSON_BYTES + 1);
  let total = 0;
  try {
    for (;;) {
      const read = readSync(handle, buffer, total, buffer.length - total, null);

      if (read === 0) {
        break;
      }

      total += read;

      if (total > MAX_EVIDENCE_JSON_BYTES) {
        throw new Error(`JSON input exceeds ${MAX_EVIDENCE_JSON_BYTES} bytes`);
      }
    }
  } finally {
    closeSync(handle);
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      buffer.subarray(0, total)
    );
  } catch (error) {
    throw new Error(`${filePath} is not valid UTF-8`, { cause: error });
  }
}

function parseEvidenceObject(filePath: string, rootMessage: string) {
  const raw = readBoundedEvidenceText(filePath);
  const parsed: unknown = JSON.parse(raw);
  if (!isJsonObject(parsed)) {
    throw new Error(rootMessage);
  }

  validateJsonTree(parsed, 0, { nodes: 0 });

  return parsed;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- recursive JSON input boundary validation
function validateJsonTree(value: unknown, depth: number, state: JsonTreeState) {
  if (depth > MAX_EVIDENCE_JSON_DEPTH) {
    throw new Error(
      `JSON input exceeds maximum depth ${MAX_EVIDENCE_JSON_DEPTH}`
    );
  }

  state.nodes += 1;

  if (state.nodes > MAX_EVIDENCE_JSON_NODES) {
    throw new Error(
      `JSON input exceeds maximum node count ${MAX_EVIDENCE_JSON_NODES}`
    );
  }
  if (value === null || typeof value !== "object") {
    return;
  }

  if (Array.isArray(value)) {
    for (const entry of value) {
      validateJsonTree(entry, depth + 1, state);
    }

    return;
  }

  for (const key of Object.keys(value)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      throw new Error(`forbidden JSON key: ${key}`);
    }

    validateJsonTree(Reflect.get(value, key), depth + 1, state);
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
