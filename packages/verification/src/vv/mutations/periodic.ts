import { DEFAULT_CONFIG } from "../config.js";
import { createReportSnapshots } from "../harness/report-snapshots.js";
import type { LaneFinding } from "../lanes.js";
import {
  evaluateMutationKillRate,
  formatMutationKillRateReport,
} from "./harness.js";
import type {
  MutationKillRateSummary,
  MutationVerificationResult,
} from "./harness.js";

/**
 * Periodic mutation reporting (P1-D).
 *
 * The six targeted mutants remain the per-change acceptance gate; periodic runs
 * add kill-rate and escaped-mutant reporting. Build failures, zero-test runs
 * and invalid originals never count as kills (see `summarizeMutationKillRate`).
 */

/** 周期性 mutation 默认策略，与 `DEFAULT_CONFIG.test.mutation` 对齐。 */
export const PERIODIC_MUTATION_POLICY = {
  intervalDays: DEFAULT_CONFIG.test.mutation.periodicIntervalDays,
  minKillRate: DEFAULT_CONFIG.test.mutation.minKillRate,
} as const;

const periodicReports = createReportSnapshots<PeriodicMutationReport>();

/** 仅当提交对象是指定的周期性变异报告原件时，返回生成时的快照。 */
export const getTrustedPeriodicMutationReportSnapshot = periodicReports.lookup;

/** 判断上次运行时间是否已过周期性间隔（缺失 / 非法时间视为到期）。 */
export function isPeriodicMutationDue(options: {
  readonly now: Date;
  readonly lastRunAt?: string | null;
  readonly intervalDays?: number;
}) {
  const intervalDays =
    typeof options.intervalDays === "number" &&
    Number.isFinite(options.intervalDays) &&
    options.intervalDays > 0
      ? options.intervalDays
      : PERIODIC_MUTATION_POLICY.intervalDays;
  const nowMs = options.now.getTime();

  if (!Number.isFinite(nowMs)) {
    return true;
  }

  if (!options.lastRunAt) {
    return true;
  }

  const lastMs = Date.parse(options.lastRunAt);

  if (!Number.isFinite(lastMs)) {
    return true;
  }

  return nowMs - lastMs >= intervalDays * 24 * 60 * 60 * 1000;
}

/** 周期性 mutation 运行报告。 */
export interface PeriodicMutationReport {
  readonly due: boolean;
  readonly ok: boolean;
  readonly minKillRate: number;
  readonly intervalDays: number;
  readonly summary: MutationKillRateSummary;
  readonly findings: readonly LaneFinding[];
  readonly formatted: string;
}

/** 形成周期性 kill-rate / escaped-mutant 报告与门禁判定。 */
export function evaluatePeriodicMutationRun(
  results: readonly MutationVerificationResult[],
  options: {
    readonly minKillRate?: number;
    readonly intervalDays?: number;
    readonly now?: Date;
    readonly lastRunAt?: string | null;
  } = {}
) {
  const minKillRate =
    options.minKillRate ?? PERIODIC_MUTATION_POLICY.minKillRate;
  const intervalDays =
    options.intervalDays ?? PERIODIC_MUTATION_POLICY.intervalDays;
  const due = isPeriodicMutationDue({
    now: options.now ?? new Date(),
    ...(options.lastRunAt === undefined
      ? {}
      : { lastRunAt: options.lastRunAt }),
    intervalDays,
  });
  const evaluation = evaluateMutationKillRate(results, { minKillRate });
  const findings: LaneFinding[] = [...evaluation.findings];

  if (evaluation.summary.killed > 0 && evaluation.summary.escaped.length > 0) {
    findings.push({
      severity: "error",
      code: "mutation-partial-kill",
      message: `${evaluation.summary.escaped.length} mutant(s) escaped while ${evaluation.summary.killed} were killed`,
    });
  }

  const report: PeriodicMutationReport = {
    due,
    ok: evaluation.ok,
    minKillRate,
    intervalDays,
    summary: evaluation.summary,
    findings,
    formatted: formatMutationKillRateReport(evaluation.summary),
  };

  return periodicReports.record(report);
}
