import { spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { hashJson } from "@cj/engine/hash.js";
import type { JsonSerializable } from "@cj/engine/hash.js";

/**
 * 输出 lint 门禁的共享配置。
 *
 * `-D correctness` 把 oxlint 默认启用的 correctness 规则提升为 error，
 * `--deny-warnings` 再让 warning 也返回非零。style / restriction 规则
 * 被有意排除：它们要求改写合法结构（`var`→`let`、`x++`→`x += 1` 等），
 * 会引入未证明的语义变换，违反“变换无副作用”的底线。
 */
export const OUTPUT_LINT_ARGS = Object.freeze([
  "-D",
  "correctness",
  "--deny-warnings",
  "-f",
  "json",
]);

/** 只读门禁禁止的修复开关；出现任何一个都说明门禁可能改写产物。 */
export const OUTPUT_LINT_FORBIDDEN_ARGS = Object.freeze([
  "--fix",
  "--fix-suggestions",
  "--fix-dangerously",
]);

/** 审计 / V&V 证据中记录的工具名。 */
export const OUTPUT_LINT_TOOL = "oxlint";

/**
 * 允许的“变换残留”规则。
 *
 * 成员解析 / 常量折叠会留下不再被引用的声明；删除它们属于额外的死代码
 * 消除，不由 lint 门禁驱动。因此按规则名放行，而不是放宽整个类别。
 * 默认不放上限（fail-closed 输出可能合法保留任意数量的这类绑定）；
 * 调用方可以通过 `residueLimit` 显式收紧，并在证据中记录该上限。
 */
export const OUTPUT_LINT_RESIDUE_RULES = new Set(["eslint(no-unused-vars)"]);

/** 默认残留上限：`null` 表示不限（与 R6/S7 的放行约定一致）。 */
export const OUTPUT_LINT_RESIDUE_LIMIT = null;

const OUTPUT_LINT_CONFIG_CONTENT = '{"rules":{}}';

const OUTPUT_LINT_ENV_DESCRIPTOR = Object.freeze({
  PATH: "/usr/bin:/bin",
  LANG: "C",
  LC_ALL: "C",
  CI: "1",
  FORCE_COLOR: "0",
  NO_COLOR: "1",
  HOME: "<isolated>",
  TMPDIR: "<isolated>",
  XDG_CONFIG_HOME: "<isolated>",
  XDG_CACHE_HOME: "<isolated>",
});

const OUTPUT_LINT_CONFIG_DESCRIPTOR = Object.freeze({
  explicit: true,
  disableNestedConfig: true,
  noIgnore: true,
  content: OUTPUT_LINT_CONFIG_CONTENT,
});

const require = createRequire(import.meta.url);

/** oxlint `-f json` 报告中的单条诊断（只建模审计读取的字段）。 */
export interface OutputLintDiagnostic {
  code?: string;
  severity?: string;
  message?: string;
  labels?: {
    span?: {
      line?: number;
    };
  }[];
}

interface LintReport {
  diagnostics: OutputLintDiagnostic[];
}

/** 绑定 lint profile / 工具版本 / 放行规则时读取的配置细节。 */
export interface OutputLintConfigDetails {
  version?: string | null;
  profileArgs?: readonly string[];
  allowedRules?: Set<string> | string[];
  residueLimit?: number | null;
  environment?: JsonSerializable;
  config?: JsonSerializable;
}

/** 差分 lint 的执行选项。 */
export interface LintCleanOutputOptions {
  cwd?: string;
  timeoutMs?: number;
  residueLimit?: number | null;
}

/** 差分 lint 的审计结果。 */
export interface CleanLintResult {
  status: "pass" | "fail" | "unavailable";
  tool: string;
  version: string | null;
  profile: string;
  profileArgs: string[];
  configHash: string;
  diagnostics: OutputLintDiagnostic[];
  inputDiagnostics: OutputLintDiagnostic[];
  inherited: OutputLintDiagnostic[];
  allowedResidue: OutputLintDiagnostic[];
  introduced: OutputLintDiagnostic[];
  residueOverLimit: OutputLintDiagnostic[];
  residueLimit: number | null;
  inputReportMissing: boolean;
  error: { code: string; message: string } | null;
}

interface OxlintRunOptions {
  cwd: string;
  timeoutMs: number;
  env: Record<string, string>;
  configPath: string;
}

interface OxlintRun {
  result: SpawnSyncReturns<string>;
  report: JsonSerializable;
  diagnostics: OutputLintDiagnostic[];
}

interface BaseLintResult {
  tool: string;
  version: string | null;
  profile: string;
  profileArgs: string[];
  configHash: string;
  diagnostics: OutputLintDiagnostic[];
  inputDiagnostics: OutputLintDiagnostic[];
  inherited: OutputLintDiagnostic[];
  allowedResidue: OutputLintDiagnostic[];
  introduced: OutputLintDiagnostic[];
  residueOverLimit: OutputLintDiagnostic[];
  residueLimit: number | null;
  inputReportMissing: boolean;
  error: { code: string; message: string } | null;
}

interface OxlintPackageManifest {
  version?: string;
  bin?: string | Record<string, string>;
}

/**
 * 断言 lint 参数不包含任何修复开关。
 *
 * 门禁必须只读：`--fix*` 会让 oxlint 改写被 lint 的产物，使“输入=输出”
 * 的证明失效。这里在真正 spawn 之前显式检查，避免 profile 被悄悄放宽。
 *
 * @param {string[]} args
 * @returns {string[]} 原样返回，便于链式调用
 */
export function assertReadOnlyArgs(args: string[]) {
  for (const arg of args) {
    const flag = String(arg).split("=", 1)[0] ?? "";

    if (OUTPUT_LINT_FORBIDDEN_ARGS.includes(flag)) {
      throw new Error(
        `output lint must be read-only; forbidden argument: ${arg}`
      );
    }
  }

  return args;
}

/**
 * 判断 `-f json` 的 stdout 是否是可用报告。
 *
 * 空诊断集必须表现为 `diagnostics: []`；缺少该数组说明报告畸形或工具崩溃，
 * 不能被当成“零诊断”静默放行。
 *
 * @param {unknown} report
 * @returns {boolean}
 */
export function isValidLintReport(
  report: JsonSerializable
): report is JsonSerializable & LintReport {
  if (report === null || typeof report !== "object" || Array.isArray(report)) {
    return false;
  }

  const diagnostics = Reflect.get(report, "diagnostics");

  return (
    Array.isArray(diagnostics) &&
    diagnostics.every((entry) => isValidLintDiagnostic(entry))
  );
}

const LINT_SEVERITIES = new Set(["error", "warning"]);

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSON report entries are validated before use
function isValidLintDiagnostic(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  const severity: unknown = Reflect.get(value, "severity");

  if (
    severity !== undefined &&
    (typeof severity !== "string" || !LINT_SEVERITIES.has(severity))
  ) {
    return false;
  }

  for (const field of ["code", "message", "filename", "help"]) {
    const fieldValue: unknown = Reflect.get(value, field);

    if (fieldValue !== undefined && typeof fieldValue !== "string") {
      return false;
    }
  }

  const code: unknown = Reflect.get(value, "code");
  const message: unknown = Reflect.get(value, "message");
  const hasIdentity =
    (typeof code === "string" && code.trim().length > 0) ||
    (typeof message === "string" && message.trim().length > 0);

  if (!hasIdentity) {
    return false;
  }

  const labels: unknown = Reflect.get(value, "labels");

  return (
    labels === undefined ||
    (Array.isArray(labels) && labels.every((label) => isValidLintLabel(label)))
  );
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSON report labels are validated before use
function isValidLintLabel(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  const span: unknown = Reflect.get(value, "span");

  if (span === undefined) {
    return true;
  }

  if (typeof span !== "object" || span === null || Array.isArray(span)) {
    return false;
  }

  const line: unknown = Reflect.get(span, "line");

  return (
    line === undefined ||
    (typeof line === "number" &&
      Number.isFinite(line) &&
      Number.isInteger(line) &&
      line >= 0)
  );
}

/**
 * 计算绑定 lint profile / 工具版本 / 放行规则的配置哈希。
 *
 * 版本变化、profile 变化、残留上限变化都会改变该哈希，使审计与 V&V
 * 证据真正钉在门禁配置上，而不是一个常量。
 *
 * @param {{
 *   version?: string | null,
 *   profileArgs?: readonly string[],
 *   allowedRules?: Set<string> | string[],
 *   residueLimit?: number | null,
 * }} [details]
 * @returns {string}
 */
export function outputLintConfigHash(details: OutputLintConfigDetails = {}) {
  const profileArgs = details.profileArgs ?? OUTPUT_LINT_ARGS;
  const allowedRules = details.allowedRules ?? OUTPUT_LINT_RESIDUE_RULES;
  const residueLimit = normalizeResidueLimit(details.residueLimit);

  return hashJson({
    tool: OUTPUT_LINT_TOOL,
    version: details.version ?? null,
    profile: profileArgs.join(" "),
    args: [...profileArgs],
    allowedRules: [...allowedRules].sort(),
    residueLimit,
    environment: details.environment ?? OUTPUT_LINT_ENV_DESCRIPTOR,
    config: details.config ?? OUTPUT_LINT_CONFIG_DESCRIPTOR,
  });
}

/**
 * 解析 pinned 的 oxlint 可执行文件与版本。
 *
 * @returns {{ bin: string, version: string | null } | null}
 */
export function resolveOxlintInfo() {
  let version: string | null = null;
  let bin: string | null = null;

  try {
    const packagePath = require.resolve("oxlint/package.json");
    const packageJson: OxlintPackageManifest = JSON.parse(
      fs.readFileSync(packagePath, "utf-8")
    );
    version = packageJson.version ?? null;

    const entry =
      typeof packageJson.bin === "string"
        ? packageJson.bin
        : (packageJson.bin?.oxlint ?? Object.values(packageJson.bin ?? {})[0]);

    if (!entry) {
      return null;
    }

    bin = path.resolve(path.dirname(packagePath), entry);
  } catch {
    return null;
  }

  return { bin, version };
}

/**
 * 对“输入源码 + clean 产物”执行差分 lint。
 *
 * 判定方式与 V&V `check/output-lint` 一致：
 * - 产物中同一规则名的诊断按输入既有数量抵扣（继承）；行号漂移不影响；
 * - `no-unused-vars` 作为变换残留放行（默认不限，可用 `residueLimit` 收紧）；
 * - 其余任何新引入诊断（error 或 warning）都判失败；
 * - 任一报告缺失 / 畸形都 fail-closed，绝不当作零诊断。
 *
 * lint 只读，不使用 `--fix`；临时目录在 finally 中删除。
 *
 * @param {string} input - 原始源码
 * @param {string} output - clean 产物
 * @param {{
 *   cwd?: string,
 *   timeoutMs?: number,
 *   residueLimit?: number | null,
 * }} [options]
 * @returns {{
 *   status: "pass" | "fail" | "unavailable",
 *   tool: "oxlint",
 *   version: string | null,
 *   profile: string,
 *   profileArgs: string[],
 *   configHash: string,
 *   diagnostics: object[],
 *   inputDiagnostics: object[],
 *   inherited: object[],
 *   allowedResidue: object[],
 *   introduced: object[],
 *   residueOverLimit: object[],
 *   residueLimit: number | null,
 *   inputReportMissing: boolean,
 *   error: { code: string, message: string } | null,
 * }}
 */
export function lintCleanOutput(
  input: string,
  output: string,
  options: LintCleanOutputOptions = {}
) {
  const profileArgs = [...OUTPUT_LINT_ARGS];
  const profile = profileArgs.join(" ");
  const residueLimit = normalizeResidueLimit(options.residueLimit);
  const resolved = resolveOxlintInfo();

  const base = {
    tool: OUTPUT_LINT_TOOL,
    version: resolved?.version ?? null,
    profile,
    profileArgs,
    configHash: outputLintConfigHash({
      version: resolved?.version ?? null,
      profileArgs,
      residueLimit,
    }),
    diagnostics: [],
    inputDiagnostics: [],
    inherited: [],
    allowedResidue: [],
    introduced: [],
    residueOverLimit: [],
    residueLimit,
    inputReportMissing: false,
    error: null,
  } satisfies BaseLintResult;

  if (!resolved) {
    return {
      ...base,
      status: "unavailable" as const,
      error: { code: "oxlint-not-found", message: "oxlint is not installed" },
    };
  }

  const timeoutMs = options.timeoutMs ?? 60_000;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cj-output-lint-"));
  const inputDir = path.join(root, "input");
  const outputDir = path.join(root, "output");
  const configPath = path.join(root, "oxlintrc.json");
  const env = isolatedLintEnv(root);

  try {
    for (const dir of [
      inputDir,
      outputDir,
      env.HOME,
      env.TMPDIR,
      env.XDG_CONFIG_HOME,
      env.XDG_CACHE_HOME,
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(configPath, OUTPUT_LINT_CONFIG_CONTENT, "utf-8");
    fs.writeFileSync(path.join(inputDir, "input.js"), input, "utf-8");
    fs.writeFileSync(path.join(outputDir, "output.js"), output, "utf-8");

    const inputRun = runOxlint(resolved.bin, inputDir, {
      cwd: root,
      timeoutMs,
      env,
      configPath,
    });
    const outputRun = runOxlint(resolved.bin, outputDir, {
      cwd: root,
      timeoutMs,
      env,
      configPath,
    });
    const outputReportValid = isValidLintReport(outputRun.report);
    const inputReportMissing =
      !isValidLintReport(inputRun.report) || !isUsableLintRun(inputRun);

    if (!outputReportValid) {
      return {
        ...base,
        status: "fail" as const,
        inputReportMissing,
        error: {
          code: outputRun.result?.error
            ? "output-lint-tool-error"
            : "output-lint-report-missing",
          message:
            summarizeToolOutput(outputRun) ||
            "oxlint produced no usable JSON report",
        },
      };
    }

    if (!isUsableLintRun(outputRun)) {
      return {
        ...base,
        status: "fail" as const,
        inputReportMissing,
        error: {
          code: "output-lint-tool-error",
          message:
            summarizeToolOutput(outputRun) ||
            "oxlint did not terminate cleanly with a usable report",
        },
      };
    }

    if (inputReportMissing) {
      return {
        ...base,
        status: "fail" as const,
        inputReportMissing: true,
        error: {
          code: "output-lint-input-report-missing",
          message:
            summarizeToolOutput(inputRun) ||
            "oxlint produced no usable input report",
        },
      };
    }

    const classification = classifyDiagnostics(
      outputRun.diagnostics,
      inputRun.diagnostics,
      OUTPUT_LINT_RESIDUE_RULES,
      residueLimit
    );

    return {
      ...base,
      status:
        classification.introduced.length === 0
          ? ("pass" as const)
          : ("fail" as const),
      diagnostics: outputRun.diagnostics,
      inputDiagnostics: inputRun.diagnostics,
      inherited: classification.inherited,
      allowedResidue: classification.allowed,
      introduced: classification.introduced,
      residueOverLimit: classification.residueOverLimit,
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * 按“每个规则名的输入计数预算”做差分分类。
 *
 * 行号会因变换漂移，因此只比较规则名与数量。缺少 `code` 的诊断（例如
 * 语法错误）按消息区分，避免把不同的解析错误错误地归入同一个 `unknown` 桶。
 *
 * @param {object[]} outputDiagnostics
 * @param {object[]} inputDiagnostics
 * @param {Set<string>} [allowedRules]
 * @param {number | null} [residueLimit] - `null` / 非有限值表示不限
 */
export function classifyDiagnostics(
  outputDiagnostics: OutputLintDiagnostic[],
  inputDiagnostics: OutputLintDiagnostic[],
  allowedRules: Set<string> = OUTPUT_LINT_RESIDUE_RULES,
  residueLimit: number | null = OUTPUT_LINT_RESIDUE_LIMIT
) {
  const limit = normalizeResidueLimit(residueLimit) ?? Infinity;
  const budget = new Map<string, number>();

  for (const diagnostic of inputDiagnostics) {
    const key = diagnosticKey(diagnostic);
    budget.set(key, (budget.get(key) ?? 0) + 1);
  }

  const inherited: OutputLintDiagnostic[] = [];
  const allowed: OutputLintDiagnostic[] = [];
  const introduced: OutputLintDiagnostic[] = [];
  const residueOverLimit: OutputLintDiagnostic[] = [];

  for (const diagnostic of outputDiagnostics) {
    const key = diagnosticKey(diagnostic);
    const remaining = budget.get(key) ?? 0;

    if (remaining > 0) {
      budget.set(key, remaining - 1);
      inherited.push(diagnostic);
      continue;
    }

    if (allowedRules.has(diagnosticRule(diagnostic))) {
      if (allowed.length < limit) {
        allowed.push(diagnostic);
      } else {
        residueOverLimit.push(diagnostic);
        introduced.push(diagnostic);
      }

      continue;
    }

    introduced.push(diagnostic);
  }

  return { inherited, allowed, introduced, residueOverLimit };
}

/**
 * 把 lint 结果压缩成可写入审计的摘要，避免把整份诊断塞进 manifest。
 *
 * 保留 `profile` / `version` / `configHash` / `status`，满足 R7 的审计绑定。
 */
export function summarizeLint(lint: CleanLintResult) {
  return {
    status: lint.status,
    tool: lint.tool,
    version: lint.version,
    profile: lint.profile,
    configHash: lint.configHash ?? null,
    diagnostics: lint.diagnostics.length,
    inputDiagnostics: lint.inputDiagnostics.length,
    inherited: lint.inherited.length,
    allowedResidue: lint.allowedResidue.length,
    residueLimit: lint.residueLimit ?? null,
    residueOverLimit: (lint.residueOverLimit ?? []).length,
    inputReportMissing: lint.inputReportMissing === true,
    introduced: (lint.introduced ?? []).slice(0, 20).map((diagnostic) => ({
      rule: diagnostic?.code ?? "unknown",
      severity: diagnostic?.severity ?? "error",
      message: diagnostic?.message ?? "oxlint diagnostic",
      line: diagnostic?.labels?.[0]?.span?.line ?? null,
    })),
    error: lint.error,
  };
}

/**
 * 把残留上限归一为 `number | null`（`null` 表示不限）。
 *
 * 负数 / 小数会被 clamp 为 `0` / 向下取整，避免证据里出现无法解释的值。
 *
 * @param {number | null | undefined} limit
 * @returns {number | null}
 */
export function normalizeResidueLimit(limit: number | null | undefined) {
  if (limit == null || !Number.isFinite(limit)) {
    return null;
  }

  return Math.max(0, Math.floor(limit));
}

function diagnosticRule(diagnostic: OutputLintDiagnostic | null | undefined) {
  return diagnostic?.code ?? `parse:${diagnostic?.message ?? "unknown"}`;
}

function diagnosticKey(diagnostic: OutputLintDiagnostic | null | undefined) {
  const code = diagnostic?.code;
  if (!code) return `parse:${diagnostic?.message ?? "unknown"}`;
  const message =
    typeof diagnostic?.message === "string"
      ? diagnostic.message.trim().replaceAll(/\s+/g, " ")
      : "";
  return `${code}\u0000${diagnostic?.severity ?? ""}\u0000${message}`;
}

function isUsableLintRun(run: OxlintRun) {
  if (!isValidLintReport(run.report)) {
    return false;
  }

  const { error, signal, status } = run.result;

  if (error || signal || status === null) {
    return false;
  }

  if (status === 0) {
    return run.diagnostics.length === 0;
  }

  if (status === 1) {
    return run.diagnostics.length > 0;
  }

  return false;
}

function runOxlint(
  bin: string,
  directory: string,
  { cwd, timeoutMs, env, configPath }: OxlintRunOptions
) {
  assertReadOnlyArgs([...OUTPUT_LINT_ARGS]);

  const result = spawnSync(
    process.execPath,
    [
      bin,
      ...OUTPUT_LINT_ARGS,
      "--disable-nested-config",
      "--no-ignore",
      "--config",
      configPath,
      directory,
    ],
    {
      cwd,
      encoding: "utf-8",
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
      env,
    }
  );

  let report: JsonSerializable = null;

  try {
    // SAFETY: JSON.parse yields a JSON value (or throws) for any text input.
    report = JSON.parse(result.stdout) as JsonSerializable;
  } catch {
    report = null;
  }

  return {
    result,
    report,
    diagnostics: isValidLintReport(report) ? report.diagnostics : [],
  };
}

function isolatedLintEnv(root: string) {
  return {
    PATH: "/usr/bin:/bin",
    LANG: "C",
    LC_ALL: "C",
    CI: "1",
    FORCE_COLOR: "0",
    NO_COLOR: "1",
    HOME: path.join(root, "home"),
    TMPDIR: path.join(root, "tmp"),
    XDG_CONFIG_HOME: path.join(root, "xdg-config"),
    XDG_CACHE_HOME: path.join(root, "xdg-cache"),
  };
}

function summarizeToolOutput(run: OxlintRun) {
  const output =
    `${run.result.stdout ?? ""}\n${run.result.stderr ?? ""}`.trim();

  return output.length > 4000 ? `${output.slice(0, 4000)}…` : output;
}
