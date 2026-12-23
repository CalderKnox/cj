/* oxlint-disable landmines/no-explicit-return-types -- public harness API pins explicit verification contracts */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import type { JsonObject, JsonSerializable } from "@cj/engine/hash.js";

import type { LaneFinding } from "../lanes.js";

/**
 * WP11 targeted mutation verification harness.
 *
 * Each mutation runs in an isolated temporary workspace: tracked repository
 * files are copied from the real checkout (the acceptance tree is never
 * modified) and node_modules entries are symlinked read-only while Vite/Vitest
 * caches stay inside the temporary workspace. The original targeted tests must
 * pass before the mutation is applied; then the mutant must fail the expected
 * assertion. Build / transform / import failures and zero-test runs never count
 * as detection.
 */

/** 对临时工作区中一个文件的精确替换。 */
export interface FileEdit {
  readonly file: string;
  readonly find?: string;
  readonly replace?: string;
  readonly expectedCount?: number;
  readonly apply?: (content: string) => string;
}

/** 变异后必须命中的回归断言。 */
export interface ExpectedFailure {
  readonly file: string;
  readonly testName?: RegExp;
  readonly message?: RegExp;
}

/** 一条定向变异定义。 */
export interface TargetedMutation {
  readonly id: string;
  readonly description: string;
  readonly files: readonly string[];
  readonly edits: readonly FileEdit[];
  readonly targetedTests: readonly string[];
  readonly expectedFailure: ExpectedFailure;
  readonly rationale?: string;
}

/** 单条失败断言。 */
export interface FailedAssertion {
  readonly file: string;
  readonly fullName: string;
  readonly title: string;
  readonly messages: readonly string[];
}

/** 一次 Vitest 运行的分类结果。 */
export type RunClassificationKind =
  | "passed"
  | "assertion-failed"
  | "infrastructure-failure"
  | "no-tests"
  | "timed-out"
  | "invalid-report";

/** 一次 Vitest 运行的分类摘要。 */
export interface ClassifiedRun {
  readonly kind: RunClassificationKind;
  readonly executedTests: number;
  readonly passedTests: number;
  readonly failedTests: number;
  readonly skippedTests: number;
  readonly failedAssertions: readonly FailedAssertion[];
  readonly fileErrors: readonly string[];
  readonly reason: string | null;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
}

/** 进程级运行元数据。 */
export interface RunMeta {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
}

/** 原始 Vitest 运行结果。 */
export interface VitestRunResult {
  readonly meta: RunMeta;
  readonly report: JsonSerializable;
  readonly reportPath: string;
  readonly stdout: string;
  readonly stderr: string;
}

/** 判定结果状态。 */
export type MutationOutcomeStatus =
  | "detected"
  | "not-detected"
  | "invalid-original";

/** 原始结果 + 变异结果的判定。 */
export interface MutationOutcome {
  readonly status: MutationOutcomeStatus;
  readonly detected: boolean;
  readonly reason: string;
}

/** 单条变异的完整诊断。 */
export interface MutationVerificationResult {
  readonly id: string;
  readonly description: string;
  readonly files: readonly string[];
  readonly targetedTests: readonly string[];
  readonly original: ClassifiedRun;
  readonly mutant: ClassifiedRun;
  readonly detected: boolean;
  readonly status: MutationOutcomeStatus;
  readonly reason: string;
  readonly diagnostic: string;
}

/** 运行选项。 */
export interface RunMutationOptions {
  readonly repoRoot?: string;
  readonly timeoutMs?: number;
  readonly tempDirectory?: string;
}

/** 原始测试失败或变异补丁无法应用时抛出的无效运行错误。 */
export class InvalidMutationError extends Error {
  readonly code: "invalid-run" | "application";

  /**
   * @param message - 人类可读的失败原因
   * @param code - 机器可读的失败类别
   */
  constructor(
    message: string,
    code: "invalid-run" | "application" = "invalid-run"
  ) {
    super(message);
    this.name = "InvalidMutationError";
    this.code = code;
  }
}

function isRecord(value: JsonSerializable | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: JsonSerializable | undefined) {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function regexMatches(regex: RegExp | undefined, value: string) {
  if (!regex) {
    return true;
  }
  regex.lastIndex = 0;
  return regex.test(value);
}

function normalizeFile(value: string) {
  return value.split(path.sep).join("/");
}

function fileMatches(actual: string, expected: string) {
  const normalizedActual = normalizeFile(actual);
  const normalizedExpected = normalizeFile(expected);
  return (
    normalizedActual === normalizedExpected ||
    normalizedActual.endsWith(`/${normalizedExpected}`)
  );
}

function shortFile(file: string) {
  const normalized = normalizeFile(file);
  const marker = "/packages/";
  const index = normalized.lastIndexOf(marker);
  return index >= 0
    ? `packages/${normalized.slice(index + marker.length)}`
    : normalized;
}

function firstLine(text: string) {
  return text.split(/\r?\n/, 1)[0] ?? "";
}

function summarizeFailures(run: ClassifiedRun) {
  if (run.failedAssertions.length === 0) {
    return "none";
  }

  return run.failedAssertions
    .slice(0, 5)
    .map(
      (failure) =>
        `${shortFile(failure.file)} :: ${failure.fullName}${
          failure.messages[0] ? ` :: ${firstLine(failure.messages[0])}` : ""
        }`
    )
    .join(" | ");
}

/**
 * 把 Vitest JSON 报告分类为断言失败 / 基础设施失败 / 未执行测试 / 超时等。
 *
 * 文件级加载失败（语法、转换、导入、beforeAll 异常）不会产生 failed
 * assertionResults；这类结果与零测试执行一样，绝不视为变异被识别。
 */
export function classifyVitestReport(
  report: JsonSerializable,
  meta: RunMeta
): ClassifiedRun {
  const failedAssertions: FailedAssertion[] = [];
  const fileErrors: string[] = [];
  const base = {
    executedTests: 0,
    passedTests: 0,
    failedTests: 0,
    skippedTests: 0,
    failedAssertions,
    fileErrors,
    exitCode: meta.exitCode,
    timedOut: meta.timedOut,
    durationMs: meta.durationMs,
  };

  if (meta.timedOut) {
    return {
      ...base,
      kind: "timed-out",
      reason: "vitest timed out before reporting results",
    };
  }

  if (!isRecord(report)) {
    return {
      ...base,
      kind: "invalid-report",
      reason: "vitest JSON report is missing or not an object",
    };
  }

  const rawTestResults = report.testResults;

  if (!Array.isArray(rawTestResults)) {
    return {
      ...base,
      kind: "invalid-report",
      reason: "vitest JSON report has no testResults array",
    };
  }

  let executedTests = 0;
  let passedTests = 0;
  let failedTests = 0;
  let skippedTests = 0;

  for (const rawFile of rawTestResults) {
    if (!isRecord(rawFile)) {
      fileErrors.push("malformed testResults entry");
      continue;
    }

    const file =
      typeof rawFile.name === "string" ? rawFile.name : "<unknown file>";
    const status = typeof rawFile.status === "string" ? rawFile.status : "";
    const message =
      typeof rawFile.message === "string" ? rawFile.message.trim() : "";

    if (!Array.isArray(rawFile.assertionResults)) {
      fileErrors.push(`${file}: malformed assertionResults`);
      continue;
    }

    let fileFailedAssertions = 0;

    for (const rawAssertion of rawFile.assertionResults) {
      if (!isRecord(rawAssertion)) {
        fileErrors.push(`${file}: malformed assertionResults entry`);
        continue;
      }

      const assertionStatus =
        typeof rawAssertion.status === "string" ? rawAssertion.status : "";
      const title =
        typeof rawAssertion.title === "string" ? rawAssertion.title : "";
      const fullName =
        typeof rawAssertion.fullName === "string"
          ? rawAssertion.fullName
          : title;

      if (assertionStatus === "passed") {
        executedTests += 1;
        passedTests += 1;
      } else if (assertionStatus === "failed") {
        executedTests += 1;
        failedTests += 1;
        fileFailedAssertions += 1;
        failedAssertions.push({
          file,
          fullName,
          title,
          messages: stringArray(rawAssertion.failureMessages),
        });
      } else {
        skippedTests += 1;
      }
    }

    if (status === "failed" && fileFailedAssertions === 0) {
      fileErrors.push(
        `${file}: ${
          message || "test file failed without a failed assertion result"
        }`
      );
    }
  }

  const summary = {
    ...base,
    executedTests,
    passedTests,
    failedTests,
    skippedTests,
    failedAssertions,
    fileErrors,
  };

  if (fileErrors.length > 0) {
    return {
      ...summary,
      kind: "infrastructure-failure",
      reason: fileErrors[0] ?? "test file failed to load or transform",
    };
  }

  if (executedTests === 0) {
    return {
      ...summary,
      kind: "no-tests",
      reason: "no tests were executed",
    };
  }

  if (failedTests > 0) {
    return {
      ...summary,
      kind: "assertion-failed",
      reason: `${failedTests} assertion(s) failed`,
    };
  }

  if (skippedTests > 0) {
    return {
      ...summary,
      kind: "invalid-report",
      reason: `vitest report contains ${skippedTests} skipped or pending assertion(s); targeted tests were not fully executed`,
    };
  }

  if (report.success !== true) {
    return {
      ...summary,
      kind: "infrastructure-failure",
      reason: "vitest reported success=false without failed assertions",
    };
  }

  if (meta.exitCode !== 0) {
    return {
      ...summary,
      kind: "infrastructure-failure",
      reason: `vitest exited with code ${String(meta.exitCode)} without failed assertions`,
    };
  }

  return {
    ...summary,
    kind: "passed",
    reason: null,
  };
}

function matchesExpectedFailure(
  failure: FailedAssertion,
  expected: ExpectedFailure
) {
  if (!fileMatches(failure.file, expected.file)) {
    return false;
  }

  if (
    expected.testName &&
    !regexMatches(expected.testName, failure.fullName) &&
    !regexMatches(expected.testName, failure.title)
  ) {
    return false;
  }

  if (expected.message) {
    const joined = failure.messages.join("\n");
    if (!regexMatches(expected.message, joined)) {
      return false;
    }
  }

  return true;
}

function describeExpected(expected: ExpectedFailure) {
  return `${expected.file}${
    expected.testName ? ` :: /${expected.testName.source}/` : ""
  }${expected.message ? ` :: /${expected.message.source}/` : ""}`;
}

/** 原版测试必须完整通过且确实执行了测试。 */
export function assertOriginalPassed(
  mutationId: string,
  original: ClassifiedRun
) {
  if (original.kind === "passed" && original.skippedTests === 0) {
    return;
  }

  throw new InvalidMutationError(
    `mutation ${mutationId} aborted: original targeted tests did not pass ` +
      `(${original.kind}: ${original.reason ?? "unknown"}; ` +
      `executed=${original.executedTests}, failed=${original.failedTests}, ` +
      `skipped=${original.skippedTests}, ` +
      `fileErrors=${original.fileErrors.length})`
  );
}

/** 根据原版 / 变异结果与预期回归判定是否识别。 */
export function evaluateMutationOutcome(
  original: ClassifiedRun,
  mutant: ClassifiedRun,
  expected: ExpectedFailure
): MutationOutcome {
  if (original.kind !== "passed" || original.skippedTests !== 0) {
    return {
      status: "invalid-original",
      detected: false,
      reason: `original targeted tests did not pass (${original.kind}: ${original.reason ?? "unknown"}${original.skippedTests > 0 ? `; ${original.skippedTests} skipped/pending` : ""})`,
    };
  }

  if (mutant.kind === "assertion-failed") {
    const matched = mutant.failedAssertions.find((failure) =>
      matchesExpectedFailure(failure, expected)
    );

    if (matched) {
      return {
        status: "detected",
        detected: true,
        reason: `expected assertion failed: ${shortFile(matched.file)} :: ${matched.fullName}`,
      };
    }

    return {
      status: "not-detected",
      detected: false,
      reason:
        `mutant failed ${mutant.failedAssertions.length} assertion(s), ` +
        `but none matched ${describeExpected(expected)}; ` +
        `failed: ${summarizeFailures(mutant)}`,
    };
  }

  if (mutant.kind === "passed") {
    return {
      status: "not-detected",
      detected: false,
      reason: "mutant passed targeted tests (equivalent or no-op mutation)",
    };
  }

  if (mutant.kind === "infrastructure-failure") {
    return {
      status: "not-detected",
      detected: false,
      reason:
        "mutant failed at build/transform/import level, not an assertion: " +
        (mutant.reason ?? "unknown"),
    };
  }

  if (mutant.kind === "no-tests") {
    return {
      status: "not-detected",
      detected: false,
      reason: "mutant executed zero tests",
    };
  }

  if (mutant.kind === "timed-out") {
    return {
      status: "not-detected",
      detected: false,
      reason: "mutant timed out",
    };
  }

  return {
    status: "not-detected",
    detected: false,
    reason: `mutant produced invalid report: ${mutant.reason ?? "unknown"}`,
  };
}

function isExcludedRelative(relative: string) {
  const normalized = normalizeFile(relative);
  return (
    normalized === ".git" ||
    normalized.startsWith(".git/") ||
    normalized === ".vv" ||
    normalized.startsWith(".vv/") ||
    normalized === "node_modules" ||
    normalized.startsWith("node_modules/") ||
    normalized.includes("/node_modules/")
  );
}

function linkNodeModulesEntries(sourceModules: string, targetModules: string) {
  if (!fs.existsSync(sourceModules)) {
    return false;
  }

  fs.mkdirSync(targetModules, { recursive: true });

  const skip = new Set([
    ".vite",
    ".vite-temp",
    ".vitest",
    ".vitest-cache",
    ".cache-npm",
    ".pnpm-store",
    ".pnpm-recovered",
  ]);

  for (const entry of fs.readdirSync(sourceModules)) {
    if (skip.has(entry)) {
      continue;
    }

    const sourceEntry = path.join(sourceModules, entry);
    const targetEntry = path.join(targetModules, entry);

    fs.symlinkSync(sourceEntry, targetEntry);
  }

  return true;
}

function copyTrackedRepository(repoRoot: string, workspace: string) {
  // Include untracked-but-not-ignored files so local work-in-progress sources are
  // present in the isolated workspace exactly as they are in the checkout.
  /* oxlint-disable sonarjs/no-os-command-from-path -- the harness uses the checkout's git binary */
  const listed = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: repoRoot,
      encoding: "utf-8",
      maxBuffer: 64 * 1024 * 1024,
    }
  );
  /* oxlint-enable sonarjs/no-os-command-from-path */

  if (listed.error || listed.status !== 0) {
    throw new InvalidMutationError(
      `failed to list tracked repository files in ${repoRoot}: ${
        listed.error?.message ??
        listed.stderr?.trim() ??
        `exit ${String(listed.status)}`
      }`
    );
  }

  const root = path.resolve(repoRoot);

  for (const relative of (listed.stdout ?? "").split("\0").filter(Boolean)) {
    if (isExcludedRelative(relative)) {
      continue;
    }

    const source = path.resolve(root, relative);

    if (source !== root && !source.startsWith(`${root}${path.sep}`)) {
      continue;
    }

    let stat: fs.Stats;

    try {
      stat = fs.lstatSync(source);
    } catch {
      continue;
    }

    const target = path.resolve(workspace, relative);

    if (!target.startsWith(`${path.resolve(workspace)}${path.sep}`)) {
      continue;
    }

    fs.mkdirSync(path.dirname(target), { recursive: true });

    if (stat.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(source), target);
    } else if (stat.isFile()) {
      fs.copyFileSync(source, target);
      fs.chmodSync(target, stat.mode & 0o777);
    }
  }
}

/** 创建隔离临时工作区：复制 tracked 文件并只链接 node_modules 条目。 */
export function createIsolatedWorkspace(repoRoot: string, workspace: string) {
  fs.mkdirSync(workspace, { recursive: true });
  copyTrackedRepository(repoRoot, workspace);

  const rootLinked = linkNodeModulesEntries(
    path.join(repoRoot, "node_modules"),
    path.join(workspace, "node_modules")
  );

  if (!rootLinked) {
    throw new InvalidMutationError(
      `node_modules not found at ${path.join(repoRoot, "node_modules")}; install dependencies before running mutation verification`
    );
  }

  const packagesDirectory = path.join(repoRoot, "packages");

  if (fs.existsSync(packagesDirectory)) {
    for (const entry of fs.readdirSync(packagesDirectory, {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory()) {
        continue;
      }

      const sourceModules = path.join(
        packagesDirectory,
        entry.name,
        "node_modules"
      );

      if (fs.existsSync(sourceModules)) {
        linkNodeModulesEntries(
          sourceModules,
          path.join(workspace, "packages", entry.name, "node_modules")
        );
      }
    }
  }
}

/** 定位仓库自带的 vitest 入口。 */
export function resolveVitestEntry(repoRoot: string) {
  const candidates = [
    path.join(repoRoot, "node_modules", "vitest", "vitest.mjs"),
    path.join(
      repoRoot,
      "packages",
      "verification",
      "node_modules",
      "vitest",
      "vitest.mjs"
    ),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return fs.realpathSync(candidate);
    }
  }

  throw new InvalidMutationError(
    `vitest entry not found under ${repoRoot}; install dependencies first`
  );
}

/** 应用一条变异的全部精确补丁，任何锚点不唯一或未改变内容都失败。 */
export function applyMutationEdits(
  workspace: string,
  mutation: TargetedMutation
) {
  const root = path.resolve(workspace);

  for (const edit of mutation.edits) {
    const target = path.resolve(root, edit.file);

    if (!target.startsWith(`${root}${path.sep}`)) {
      throw new InvalidMutationError(
        `mutation ${mutation.id} edit escapes workspace: ${edit.file}`,
        "application"
      );
    }

    let content: string;

    try {
      content = fs.readFileSync(target, "utf-8");
    } catch (error) {
      throw new InvalidMutationError(
        `mutation ${mutation.id} cannot read ${edit.file}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        "application"
      );
    }

    let next: string;

    if (edit.apply) {
      next = edit.apply(content);
    } else {
      if (
        typeof edit.find !== "string" ||
        edit.find.length === 0 ||
        typeof edit.replace !== "string"
      ) {
        throw new InvalidMutationError(
          `mutation ${mutation.id} edit for ${edit.file} lacks find/replace or apply`,
          "application"
        );
      }

      const count = content.split(edit.find).length - 1;
      const expectedCount = edit.expectedCount ?? 1;

      if (count !== expectedCount) {
        throw new InvalidMutationError(
          `mutation ${mutation.id} expected ${expectedCount} exact patch anchor(s) in ${edit.file}, found ${count}`,
          "application"
        );
      }

      next = content.split(edit.find).join(edit.replace);
    }

    if (next === content) {
      throw new InvalidMutationError(
        `mutation ${mutation.id} edit for ${edit.file} did not change content`,
        "application"
      );
    }

    fs.writeFileSync(target, next, "utf-8");
  }
}

function childEnvironment() {
  const env = { ...process.env };
  delete env.VITEST;
  delete env.VITEST_WORKER_ID;
  delete env.VITEST_POOL_ID;
  delete env.VITEST_MODE;
  env.CI = "1";
  env.FORCE_COLOR = "0";
  env.NO_COLOR = "1";
  return env;
}

function runTargetedVitest(options: {
  readonly repoRoot: string;
  readonly workspace: string;
  readonly targetedTests: readonly string[];
  readonly reportPath: string;
  readonly timeoutMs: number;
}): VitestRunResult {
  const vitestEntry = resolveVitestEntry(options.repoRoot);
  const command = [
    vitestEntry,
    "run",
    ...options.targetedTests,
    "--reporter=json",
    `--outputFile=${options.reportPath}`,
    "--no-color",
    "--no-cache",
    "--no-fsModuleCache",
    "--maxWorkers=1",
  ];
  const started = performance.now();
  const child = spawnSync(process.execPath, command, {
    cwd: options.workspace,
    encoding: "utf-8",
    timeout: options.timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env: childEnvironment(),
  });
  const durationMs = Math.round((performance.now() - started) * 1000) / 1000;
  const spawnErrorCode =
    child.error && "code" in child.error && typeof child.error.code === "string"
      ? child.error.code
      : null;
  const timedOut = spawnErrorCode === "ETIMEDOUT" || child.signal === "SIGTERM";
  let report: JsonSerializable = null;

  try {
    // SAFETY: JSON.parse returns a JSON value; malformed input throws and is caught.
    report = JSON.parse(
      fs.readFileSync(options.reportPath, "utf-8")
    ) as JsonSerializable;
  } catch {
    report = null;
  }

  return {
    meta: {
      exitCode: child.status,
      timedOut,
      durationMs,
    },
    report,
    reportPath: options.reportPath,
    stdout: child.stdout ?? "",
    stderr: child.stderr ?? "",
  };
}

function tail(text: string, maxLength = 2_000) {
  return text.length > maxLength ? text.slice(-maxLength) : text;
}

/** 在隔离工作区中执行一条变异并返回诊断结果。 */
export function runMutation(
  mutation: TargetedMutation,
  options: RunMutationOptions = {}
): MutationVerificationResult {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const tempDirectory = options.tempDirectory ?? os.tmpdir();
  const timeoutMs = options.timeoutMs ?? 180_000;
  const runRoot = fs.mkdtempSync(path.join(tempDirectory, "cj-mutation-"));
  const workspace = path.join(runRoot, "workspace");

  try {
    createIsolatedWorkspace(repoRoot, workspace);

    const originalRun = runTargetedVitest({
      repoRoot,
      workspace,
      targetedTests: mutation.targetedTests,
      reportPath: path.join(runRoot, "original.json"),
      timeoutMs,
    });
    const original = classifyVitestReport(originalRun.report, originalRun.meta);

    try {
      assertOriginalPassed(mutation.id, original);
    } catch (error) {
      const detail = [originalRun.stderr.trim(), originalRun.stdout.trim()]
        .filter(Boolean)
        .join("\n");
      throw new InvalidMutationError(
        `${error instanceof Error ? error.message : String(error)}` +
          (detail ? `\n${tail(detail)}` : "")
      );
    }

    applyMutationEdits(workspace, mutation);

    const mutantRun = runTargetedVitest({
      repoRoot,
      workspace,
      targetedTests: mutation.targetedTests,
      reportPath: path.join(runRoot, "mutant.json"),
      timeoutMs,
    });
    const mutant = classifyVitestReport(mutantRun.report, mutantRun.meta);
    const outcome = evaluateMutationOutcome(
      original,
      mutant,
      mutation.expectedFailure
    );
    const result: MutationVerificationResult = {
      id: mutation.id,
      description: mutation.description,
      files: mutation.files,
      targetedTests: mutation.targetedTests,
      original,
      mutant,
      detected: outcome.detected,
      status: outcome.status,
      reason: outcome.reason,
      diagnostic: "",
    };
    const diagnostic = formatMutationReport(result);

    return { ...result, diagnostic };
  } finally {
    try {
      fs.rmSync(runRoot, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup; the temporary workspace is never in the repo.
    }
  }
}

/** 顺序执行一组定向变异；原版失败或补丁不匹配会抛出无效运行错误。 */
export function runMutationSuite(
  mutations: readonly TargetedMutation[],
  options: RunMutationOptions = {}
) {
  return mutations.map((mutation) => runMutation(mutation, options));
}

/** 周期性 mutation 报告的计数分类。 */
export interface MutationKillRateCounts {
  detected: number;
  notDetected: number;
  invalidOriginal: number;
  infrastructureFailure: number;
  noTests: number;
  timedOut: number;
  invalidReport: number;
}

/** mutation kill-rate 与 escaped-mutant 汇总。 */
export interface MutationKillRateSummary {
  readonly total: number;
  readonly killed: number;
  readonly escaped: readonly MutationVerificationResult[];
  readonly invalidOriginals: readonly MutationVerificationResult[];
  readonly infrastructureFailures: readonly MutationVerificationResult[];
  readonly notExecuted: readonly MutationVerificationResult[];
  readonly killRate: number | null;
  readonly executedKillRate: number | null;
  readonly counts: MutationKillRateCounts;
}

/** 汇总 mutation kill-rate；构建失败 / 未执行 / 无效原版都不计 kill。 */
export function summarizeMutationKillRate(
  results: readonly MutationVerificationResult[]
): MutationKillRateSummary {
  const escaped: MutationVerificationResult[] = [];
  const invalidOriginals: MutationVerificationResult[] = [];
  const infrastructureFailures: MutationVerificationResult[] = [];
  const notExecuted: MutationVerificationResult[] = [];
  const counts: MutationKillRateCounts = {
    detected: 0,
    notDetected: 0,
    invalidOriginal: 0,
    infrastructureFailure: 0,
    noTests: 0,
    timedOut: 0,
    invalidReport: 0,
  };
  let killed = 0;
  let executedEscaped = 0;

  for (const result of results) {
    if (
      result.original.kind !== "passed" ||
      result.original.skippedTests !== 0
    ) {
      invalidOriginals.push(result);
      counts.invalidOriginal += 1;
      continue;
    }

    if (result.original.executedTests <= 0) {
      invalidOriginals.push(result);
      counts.invalidOriginal += 1;
      continue;
    }

    const mutant = result.mutant;

    if (mutant.kind === "infrastructure-failure") {
      infrastructureFailures.push(result);
      counts.infrastructureFailure += 1;
      continue;
    }

    if (mutant.kind === "no-tests") {
      notExecuted.push(result);
      counts.noTests += 1;
      continue;
    }

    if (mutant.kind === "timed-out") {
      notExecuted.push(result);
      counts.timedOut += 1;
      continue;
    }

    if (mutant.kind === "invalid-report") {
      notExecuted.push(result);
      counts.invalidReport += 1;
      continue;
    }

    if (
      result.detected &&
      mutant.kind === "assertion-failed" &&
      mutant.executedTests > 0
    ) {
      killed += 1;
      counts.detected += 1;
      continue;
    }

    if (mutant.executedTests > 0) {
      executedEscaped += 1;
    }

    escaped.push(result);
    counts.notDetected += 1;
  }

  const total = results.length;
  const executedDenominator = killed + executedEscaped;

  return {
    total,
    killed,
    escaped,
    invalidOriginals,
    infrastructureFailures,
    notExecuted,
    killRate: total === 0 ? null : killed / total,
    executedKillRate:
      executedDenominator === 0 ? null : killed / executedDenominator,
    counts,
  };
}

/** 评估 kill-rate 门禁；空集合、低于阈值或非执行失败一律 fail-closed。 */
export function evaluateMutationKillRate(
  results: readonly MutationVerificationResult[],
  options: { readonly minKillRate?: number } = {}
) {
  const minKillRate = options.minKillRate ?? 1;
  const summary = summarizeMutationKillRate(results);
  const findings: LaneFinding[] = [];

  if (!Number.isFinite(minKillRate) || minKillRate < 0 || minKillRate > 1) {
    findings.push({
      severity: "error",
      code: "mutation-invalid-threshold",
      message: `minKillRate must be between 0 and 1: ${String(minKillRate)}`,
    });
  }

  if (summary.total === 0) {
    findings.push({
      severity: "error",
      code: "mutation-empty",
      message: "mutation kill-rate requires at least one executed mutation",
    });
  }

  if (
    summary.total > 0 &&
    (summary.killRate === null || summary.killRate + 1e-9 < minKillRate)
  ) {
    findings.push({
      severity: "error",
      code: "mutation-kill-rate-below",
      expected: minKillRate,
      actual:
        summary.killRate === null
          ? undefined
          : Math.round(summary.killRate * 10_000) / 10_000,
      message: `mutation kill-rate ${String(summary.killRate)} is below ${minKillRate}`,
    });
  }

  for (const result of summary.escaped) {
    findings.push({
      severity: "error",
      code: "mutation-escaped",
      file: result.id,
      message: `escaped mutant ${result.id}: ${result.reason}`,
      evidence: {
        original: originalSummary(result.original),
        mutant: originalSummary(result.mutant),
      },
    });
  }

  for (const result of summary.infrastructureFailures) {
    findings.push({
      severity: "error",
      code: "mutation-infrastructure-failure",
      file: result.id,
      message: `mutant failed at build/transform/import level and does not count as a kill: ${result.reason}`,
    });
  }

  for (const result of summary.notExecuted) {
    findings.push({
      severity: "error",
      code: "mutation-not-executed",
      file: result.id,
      message: `mutant executed no usable tests (${result.mutant.kind}) and does not count as a kill`,
    });
  }

  for (const result of summary.invalidOriginals) {
    findings.push({
      severity: "error",
      code: "mutation-invalid-original",
      file: result.id,
      message: `original targeted tests were not a valid pass: ${result.reason}`,
    });
  }

  return { ok: findings.length === 0, minKillRate, summary, findings };
}

function originalSummary(run: ClassifiedRun) {
  return {
    kind: run.kind,
    executedTests: run.executedTests,
    passedTests: run.passedTests,
    failedTests: run.failedTests,
    skippedTests: run.skippedTests,
  };
}

/** 渲染周期性 kill-rate / escaped-mutant 报告。 */
export function formatMutationKillRateReport(summary: MutationKillRateSummary) {
  const rate =
    summary.killRate === null
      ? "n/a"
      : `${(summary.killRate * 100).toFixed(2)}%`;
  const executedRate =
    summary.executedKillRate === null
      ? "n/a"
      : `${(summary.executedKillRate * 100).toFixed(2)}%`;
  const lines = [
    `mutation kill-rate: ${summary.killed}/${summary.total} (${rate}); executed=${executedRate}`,
    `counts: detected=${summary.counts.detected} notDetected=${summary.counts.notDetected} invalidOriginal=${summary.counts.invalidOriginal} infrastructure=${summary.counts.infrastructureFailure} noTests=${summary.counts.noTests} timedOut=${summary.counts.timedOut} invalidReport=${summary.counts.invalidReport}`,
  ];

  if (summary.escaped.length > 0) {
    lines.push("escaped mutants:");
    for (const result of summary.escaped) {
      lines.push(`  - ${result.id}: ${result.reason}`);
    }
  }

  if (summary.infrastructureFailures.length > 0) {
    lines.push("infrastructure failures (not kills):");
    for (const result of summary.infrastructureFailures) {
      lines.push(`  - ${result.id}: ${result.reason}`);
    }
  }

  if (summary.notExecuted.length > 0) {
    lines.push("not executed (not kills):");
    for (const result of summary.notExecuted) {
      lines.push(`  - ${result.id}: ${result.mutant.kind} — ${result.reason}`);
    }
  }

  return lines.join("\n");
}

/** 渲染便于 CI / 验收记录的诊断文本。 */
export function formatMutationReport(result: MutationVerificationResult) {
  const lines = [
    `${result.detected ? "DETECTED" : "NOT DETECTED"} ${result.id} — ${result.description}`,
    `  files: ${result.files.join(", ")}`,
    `  targeted tests: ${result.targetedTests.join(", ")}`,
    `  original: ${formatRunSummary(result.original)}`,
    `  mutant: ${formatRunSummary(result.mutant)}`,
    `  reason: ${result.reason}`,
  ];

  if (result.mutant.failedAssertions.length > 0) {
    lines.push("  failed assertions:");
    for (const failure of result.mutant.failedAssertions.slice(0, 8)) {
      lines.push(
        `    - ${shortFile(failure.file)} :: ${failure.fullName}${
          failure.messages[0] ? ` :: ${firstLine(failure.messages[0])}` : ""
        }`
      );
    }
  }

  if (result.mutant.fileErrors.length > 0) {
    lines.push("  file errors:");
    for (const error of result.mutant.fileErrors.slice(0, 8)) {
      lines.push(`    - ${error}`);
    }
  }

  return lines.join("\n");
}

/** 单次运行的一行摘要。 */
export function formatRunSummary(run: ClassifiedRun) {
  return (
    `${run.kind} (executed=${run.executedTests}, passed=${run.passedTests}, ` +
    `failed=${run.failedTests}, skipped=${run.skippedTests}, ` +
    `exit=${String(run.exitCode)}, ${run.durationMs}ms)` +
    (run.reason ? ` [${run.reason}]` : "")
  );
}
