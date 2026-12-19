/* oxlint-disable landmines/no-explicit-return-types -- cleanup harness exports explicit evidence contracts */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import type { LaneFinding } from "../lanes.js";
import { hashJson } from "./stable.js";

/**
 * Unified temp/env cleanup, repeated-run and flaky diagnostics harness (P1-D).
 *
 * Every workspace tracks its own temp directory and environment overrides; the
 * cleanup report is explicit evidence and missing cleanup fails closed. Retries
 * exist only to collect diagnostics: any failed attempt keeps the overall
 * status failed, even when a later retry passes.
 */

type EnvRecord = Record<string, string | undefined>;

interface ActiveEnvOverrideScope {
  readonly id: symbol;
  readonly owner: string;
}

let activeProcessEnvOverride: ActiveEnvOverrideScope | null = null;

function acquireProcessEnvOverride(owner: string) {
  if (activeProcessEnvOverride !== null) {
    throw new Error(
      `process env overrides are already active (${activeProcessEnvOverride.owner}); overlapping process-global env overrides are rejected fail-closed`
    );
  }

  const id = Symbol(owner);

  activeProcessEnvOverride = { id, owner };
  return id;
}

function releaseProcessEnvOverride(id: symbol | null) {
  if (id !== null && activeProcessEnvOverride?.id === id) {
    activeProcessEnvOverride = null;
  }
}

/** 清理证据；缺失或不完整时调用方必须失败关闭。 */
export interface CleanupReport {
  readonly ok: boolean;
  readonly root: string;
  readonly removed: boolean;
  readonly envRestored: boolean;
  readonly envKeys: readonly string[];
  readonly errors: readonly string[];
}

/** 带环境隔离与清理证据的临时工作区。 */
export interface TempWorkspace {
  readonly root: string;
  path: (...segments: string[]) => string;
  cleanup: () => CleanupReport;
}

/** 临时工作区选项。 */
export interface TempWorkspaceOptions {
  readonly prefix?: string;
  readonly parent?: string;
  readonly envOverrides?: Readonly<EnvRecord>;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** 捕获指定环境变量的当前值。 */
export function captureEnvKeys(
  keys: readonly string[],
  env: EnvRecord = process.env
) {
  const snapshot: EnvRecord = {};

  for (const key of [...new Set(keys)].sort()) {
    snapshot[key] = env[key];
  }

  return snapshot;
}

/** 把环境变量恢复到捕获时的值；返回清理结果。 */
export function restoreEnvKeys(
  snapshot: Readonly<EnvRecord>,
  env: EnvRecord = process.env
) {
  const errors: string[] = [];
  const restoredKeys: string[] = [];

  for (const [key, value] of Object.entries(snapshot)) {
    try {
      if (value === undefined) {
        delete env[key];

        if (Object.hasOwn(env, key)) {
          throw new Error("key is still present after restore");
        }
      } else {
        env[key] = value;

        if (env[key] !== value) {
          throw new Error("restored value does not match snapshot");
        }
      }

      restoredKeys.push(key);
    } catch (error) {
      errors.push(`env:${key}: ${errorMessage(error)}`);
    }
  }

  return {
    ok: errors.length === 0,
    restoredKeys,
    errors,
  };
}

/** 在受控环境变量覆盖下执行任务，并在 finally 中恢复原始环境。 */
export async function withEnvOverrides<T>(
  overrides: Readonly<EnvRecord>,
  task: () => Promise<T> | T,
  env: EnvRecord = process.env
) {
  const keys = Object.keys(overrides);
  const mutatesProcessEnv = env === process.env && keys.length > 0;
  const scopeId = mutatesProcessEnv
    ? acquireProcessEnvOverride("withEnvOverrides")
    : null;
  const snapshot = captureEnvKeys(keys, env);
  const errors: string[] = [];

  for (const [key, value] of Object.entries(overrides)) {
    try {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    } catch (error) {
      errors.push(`env:${key}: ${errorMessage(error)}`);
    }
  }

  let outcome: { value: T } | null = null;
  let taskError: Error | null = null;

  try {
    outcome = { value: await task() };
  } catch (error) {
    taskError = error instanceof Error ? error : new Error(String(error));
  } finally {
    const restored = restoreEnvKeys(snapshot, env);
    errors.push(...restored.errors);

    if (restored.ok) {
      releaseProcessEnvOverride(scopeId);
    }
  }

  const cleanup = {
    ok: errors.length === 0,
    restoredKeys: keys,
    errors,
  };

  if (taskError !== null) {
    throw taskError;
  }

  if (outcome === null) {
    throw new Error("env task completed without a result");
  }

  return { value: outcome.value, cleanup };
}

/** 创建隔离临时工作区；可选环境变量覆盖会在 cleanup 时恢复。 */
export function createTempWorkspace(
  options: TempWorkspaceOptions = {}
): TempWorkspace {
  const parent = options.parent ?? os.tmpdir();
  const prefix = options.prefix ?? "cj-vv-";
  const envOverrides = options.envOverrides ?? {};
  const envKeys = Object.keys(envOverrides);
  const mutatesProcessEnv = envKeys.length > 0;
  const scopeId = mutatesProcessEnv
    ? acquireProcessEnvOverride("createTempWorkspace")
    : null;
  let root: string;

  try {
    root = fs.mkdtempSync(path.join(parent, prefix));
  } catch (error) {
    releaseProcessEnvOverride(scopeId);
    throw error;
  }

  const envSnapshot = captureEnvKeys(envKeys);
  const setupErrors: string[] = [];

  for (const [key, value] of Object.entries(envOverrides)) {
    try {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    } catch (error) {
      setupErrors.push(`env:${key}: ${errorMessage(error)}`);
    }
  }

  let cleaned: CleanupReport | null = null;

  const workspace: TempWorkspace = {
    root,
    path: (...segments: string[]) => path.join(root, ...segments),
    cleanup: () => {
      if (cleaned) {
        return cleaned;
      }

      const errors = [...setupErrors];
      let removed = false;

      try {
        fs.rmSync(root, { recursive: true, force: true });
        removed = !fs.existsSync(root);
      } catch (error) {
        errors.push(`remove:${root}: ${errorMessage(error)}`);
      }

      if (!removed && errors.length === 0) {
        errors.push(`remove:${root}: path still exists`);
      }

      const restored = restoreEnvKeys(envSnapshot);

      for (const error of restored.errors) {
        errors.push(error);
      }

      if (restored.ok) {
        releaseProcessEnvOverride(scopeId);
      }

      cleaned = {
        ok: errors.length === 0 && removed && restored.ok,
        root,
        removed,
        envRestored: restored.ok,
        envKeys,
        errors,
      };

      return cleaned;
    },
  };

  return workspace;
}

/** 执行任务并保证临时工作区与环境的清理证据被收集。 */
export async function withTempWorkspace<T>(
  options: TempWorkspaceOptions,
  task: (workspace: TempWorkspace) => Promise<T> | T
) {
  const workspace = createTempWorkspace(options);
  let outcome: { value: T } | null = null;
  let taskError: Error | null = null;

  try {
    outcome = { value: await task(workspace) };
  } catch (error) {
    taskError = error instanceof Error ? error : new Error(String(error));
  }

  const cleanup = workspace.cleanup();

  if (taskError !== null) {
    if (cleanup.ok) {
      throw taskError;
    }

    throw new Error(
      `task failed and cleanup was incomplete (${cleanup.errors.join("; ")})`,
      { cause: taskError }
    );
  }

  if (!cleanup.ok) {
    throw new Error(`cleanup failed: ${cleanup.errors.join("; ")}`);
  }

  if (outcome === null) {
    throw new Error("workspace task completed without a result");
  }

  return { value: outcome.value, cleanup };
}

/** 校验清理证据；缺失或未完成都返回 error finding。 */
export function evaluateCleanupEvidence(
  report: CleanupReport | null | undefined
): LaneFinding[] {
  if (!report) {
    return [
      {
        severity: "error",
        code: "cleanup-evidence-missing",
        message: "cleanup evidence is missing",
      },
    ];
  }

  const findings: LaneFinding[] = [];

  if (!report.removed) {
    findings.push({
      severity: "error",
      code: "cleanup-temp-not-removed",
      file: report.root,
      message: `temporary workspace was not removed: ${report.root}`,
    });
  }

  if (!report.envRestored) {
    findings.push({
      severity: "error",
      code: "cleanup-env-not-restored",
      message: "environment overrides were not restored",
      evidence: { envKeys: report.envKeys, errors: report.errors },
    });
  }

  for (const error of report.errors) {
    findings.push({
      severity: "error",
      code: "cleanup-error",
      message: error,
      file: report.root,
    });
  }

  if (findings.length === 0 && !report.ok) {
    findings.push({
      severity: "error",
      code: "cleanup-incomplete",
      message: `cleanup report is not ok for ${report.root}`,
    });
  }

  return findings;
}

/** 并发重复运行中的单次结果。 */
export interface RepeatOutcome<T> {
  readonly index: number;
  readonly result: T | null;
  readonly hash: string | null;
  readonly error: string | null;
  readonly cleanup: CleanupReport;
}

/** 并发重复运行结果；任何错误、清理不完整或输出不一致都 fail。 */
export interface RepeatRunReport<T> {
  readonly ok: boolean;
  readonly identical: boolean;
  readonly runs: number;
  readonly outcomes: readonly RepeatOutcome<T>[];
  readonly findings: readonly LaneFinding[];
}

/** 并发运行同一任务多次，比较结果哈希并收集每次的清理证据。 */
export async function runRepeatedConcurrently<T>(options: {
  readonly runs: number;
  readonly concurrency?: number;
  readonly task: (index: number, workspace: TempWorkspace) => Promise<T> | T;
  readonly workspace?: TempWorkspaceOptions;
  readonly compare?: (left: T, right: T) => boolean;
}): Promise<RepeatRunReport<T>> {
  const findings: LaneFinding[] = [];
  const runs = options.runs;
  const concurrency = options.concurrency ?? 4;

  if (!Number.isInteger(runs) || runs < 1) {
    return {
      ok: false,
      identical: false,
      runs: Number.isFinite(runs) ? runs : 0,
      outcomes: [],
      findings: [
        {
          severity: "error",
          code: "repeat-invalid-runs",
          message: `repeat runs must be a positive integer: ${String(runs)}`,
        },
      ],
    };
  }

  if (!Number.isInteger(concurrency) || concurrency < 1) {
    return {
      ok: false,
      identical: false,
      runs,
      outcomes: [],
      findings: [
        {
          severity: "error",
          code: "repeat-invalid-concurrency",
          message: `repeat concurrency must be a positive integer: ${String(concurrency)}`,
        },
      ],
    };
  }

  const envKeys = Object.keys(options.workspace?.envOverrides ?? {}).sort();

  if (concurrency > 1 && envKeys.length > 0) {
    return {
      ok: false,
      identical: false,
      runs,
      outcomes: [],
      findings: [
        {
          severity: "error",
          code: "repeat-env-overrides-concurrent",
          message:
            "repeated workspace env overrides require concurrency 1; process-global env overrides cannot be isolated across concurrent workers",
          evidence: { concurrency, envKeys },
        },
      ],
    };
  }

  const outcomes: RepeatOutcome<T>[] = [];
  let nextIndex = 0;

  async function worker() {
    for (;;) {
      const index = nextIndex;
      nextIndex++;

      if (index >= runs) {
        return;
      }

      const workspace = createTempWorkspace(options.workspace);
      let result: T | null = null;
      let error: string | null = null;

      try {
        result = await options.task(index, workspace);
      } catch (caughtError) {
        error = errorMessage(caughtError);
      }

      const cleanup = workspace.cleanup();
      const hash = error === null && result !== null ? hashJson(result) : null;

      outcomes.push({ index, result, hash, error, cleanup });

      for (const finding of evaluateCleanupEvidence(cleanup)) {
        findings.push({
          ...finding,
          message: `${finding.message} (run ${index})`,
        });
      }

      if (error !== null) {
        findings.push({
          severity: "error",
          code: "repeat-run-error",
          message: `run ${index} threw: ${error}`,
        });
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, runs) }, () => worker())
  );
  outcomes.sort((left, right) => left.index - right.index);

  const validOutcomes = outcomes.filter(isCompletedOutcome);
  const hashes = validOutcomes.map((outcome) => outcome.hash);
  const identical =
    validOutcomes.length === runs &&
    hashes.length === runs &&
    new Set(hashes).size === 1;
  const firstOutcome = validOutcomes[0];
  const compare = options.compare;
  const sameByCompare =
    compare !== undefined &&
    validOutcomes.length === runs &&
    runs > 1 &&
    firstOutcome !== undefined &&
    validOutcomes.every((outcome) =>
      compare(outcome.result, firstOutcome.result)
    );

  if (!identical && !sameByCompare) {
    findings.push({
      severity: "error",
      code: "repeat-results-differ",
      message: `repeated runs produced different results (${hashes.length}/${runs} hashes, ${new Set(hashes).size} distinct)`,
      evidence: { hashes },
    });
  }

  return {
    ok: findings.length === 0 && (identical || sameByCompare),
    identical: identical || sameByCompare,
    runs,
    outcomes,
    findings,
  };
}

function isCompletedOutcome<T>(
  outcome: RepeatOutcome<T>
): outcome is RepeatOutcome<T> & {
  readonly result: T;
  readonly hash: string;
} {
  return (
    outcome.error === null && outcome.result !== null && outcome.hash !== null
  );
}

/** 诊断重试的单个 attempt。 */
export interface DiagnosticAttempt {
  readonly index: number;
  readonly status: "pass" | "fail";
  readonly durationMs: number;
  readonly slow: boolean;
  readonly detail: string | null;
}

/** 诊断重试结果；任何失败 attempt 都会让最终 status 保持 fail。 */
export interface DiagnosticRetryResult {
  readonly status: "pass" | "fail";
  readonly attempts: readonly DiagnosticAttempt[];
  readonly failedAttempts: number;
  readonly flaky: boolean;
  readonly slow: boolean;
  readonly durationMs: number;
  readonly diagnostics: readonly LaneFinding[];
}

/** 重试任务返回的领域状态。 */
export interface DiagnosticTaskResult {
  readonly status: "pass" | "fail";
  readonly detail?: string;
}

/**
 * 执行任务；失败时重试仅用于收集 slow/flaky 诊断，最终 status 仍为 fail。
 */
export async function runDiagnosticWithRetries(options: {
  readonly retries?: number;
  readonly slowThresholdMs?: number;
  readonly task: (
    attempt: number
  ) => DiagnosticTaskResult | Promise<DiagnosticTaskResult>;
}): Promise<DiagnosticRetryResult> {
  const retries =
    typeof options.retries === "number" &&
    Number.isInteger(options.retries) &&
    options.retries >= 0
      ? options.retries
      : 1;
  const slowThresholdMs =
    typeof options.slowThresholdMs === "number" &&
    Number.isFinite(options.slowThresholdMs) &&
    options.slowThresholdMs >= 0
      ? options.slowThresholdMs
      : 5_000;
  const attempts: DiagnosticAttempt[] = [];
  const started = performance.now();
  let lastStatus: "pass" | "fail" = "fail";

  for (let attemptIndex = 0; attemptIndex <= retries; attemptIndex++) {
    const attemptStarted = performance.now();
    let status: "pass" | "fail";
    let detail: string | null = null;

    try {
      const result = await options.task(attemptIndex);
      status = result.status === "pass" ? "pass" : "fail";
      detail = result.detail ?? null;
    } catch (error) {
      status = "fail";
      detail = errorMessage(error);
    }

    const durationMs =
      Math.round((performance.now() - attemptStarted) * 1000) / 1000;
    attempts.push({
      index: attemptIndex,
      status,
      durationMs,
      slow: durationMs > slowThresholdMs,
      detail,
    });
    lastStatus = status;

    if (status === "pass") {
      break;
    }
  }

  const failedAttempts = attempts.filter(
    (attempt) => attempt.status === "fail"
  ).length;
  const passedAttempts = attempts.filter(
    (attempt) => attempt.status === "pass"
  ).length;
  const flaky = failedAttempts > 0 && passedAttempts > 0;
  const slow = attempts.some((attempt) => attempt.slow);
  const status =
    attempts.length > 0 &&
    attempts.every((attempt) => attempt.status === "pass")
      ? "pass"
      : "fail";
  const diagnostics: LaneFinding[] = [];

  if (failedAttempts > 0) {
    diagnostics.push({
      severity: "error",
      code: "diagnostic-attempt-failed",
      message: `task failed on ${failedAttempts}/${attempts.length} attempt(s); diagnostic retries never convert failure to pass`,
    });
  }

  if (flaky) {
    diagnostics.push({
      severity: "error",
      code: "diagnostic-flaky",
      message: `task is flaky: ${failedAttempts} failed, ${passedAttempts} passed`,
    });
  }

  if (slow) {
    diagnostics.push({
      severity: "warn",
      code: "diagnostic-slow",
      message: `slow attempt exceeded ${slowThresholdMs}ms threshold`,
    });
  }

  if (status === "pass" && lastStatus !== "pass") {
    diagnostics.push({
      severity: "error",
      code: "diagnostic-status-mismatch",
      message: "diagnostic status mismatch",
    });
  }

  return {
    status,
    attempts,
    failedAttempts,
    flaky,
    slow,
    durationMs: Math.round((performance.now() - started) * 1000) / 1000,
    diagnostics,
  };
}
