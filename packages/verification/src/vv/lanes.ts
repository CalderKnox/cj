import { performance } from "node:perf_hooks";

import { roundNumber } from "./stages/helpers.js";

/** lane 的执行状态。 */
export type LaneStatus = "pass" | "fail" | "skip";

/** finding 的严重级别；`warning` 为历史产物保留。 */
export type LaneSeverity = "error" | "warn" | "warning" | "info";

/** lane 产生的一条 finding；字段与各 lane 的既有产物保持一致。 */
export interface LaneFinding {
  severity: LaneSeverity;
  code: string;
  message: string;
  file?: string | null;
  line?: number | null;
  evidence?: unknown;
  detail?: unknown;
  expected?: number | string;
  actual?: number;
}

/** summary 中允许出现的可序列化值。 */
export type LaneValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly LaneValue[]
  | { readonly [key: string]: LaneValue };

/** lane 的 summary 是 lane 自定义、可序列化的字典。 */
export interface LaneSummary {
  readonly [key: string]: LaneValue;
}

/** lane 捕获崩溃时记录的错误。 */
export interface LaneError {
  name: string;
  message: string;
}

/** lane.run 的原始返回值。 */
export interface LaneResultBody {
  status: string;
  summary?: LaneSummary;
  findings?: readonly LaneFinding[];
  checks?: readonly unknown[];
  error?: LaneError;
}

/** 规范化后的 lane 结果。 */
export interface LaneResult {
  id: string;
  label: string;
  category: string;
  status: LaneStatus;
  durationMs: number;
  summary: LaneSummary;
  findings: readonly LaneFinding[];
  checks?: readonly unknown[];
  error?: LaneError;
}

/** 可由 runLane / runLaneSet 执行的 lane 形状。 */
export interface Lane<C> {
  id: string;
  label: string;
  category: string;
  run: (ctx: C) => LaneResultBody | Promise<LaneResultBody>;
}

/**
 * 统一的 lane 执行器。
 *
 * check / test / validate 三类能力都实现为 lane：
 * `{ id, label, category, run(ctx) }`。lane 返回：
 * `{ status: "pass"|"fail"|"skip", summary, findings?, checks? }`。
 *
 * catch 住异常并转成 fail 产物，保证一个 lane 崩溃不会吞掉其他 lane。
 */
export async function runLane<C>(lane: Lane<C>, ctx: C) {
  const started = performance.now();
  let body: LaneResultBody;

  try {
    body = await lane.run(ctx);
  } catch (error) {
    const name = error instanceof Error ? error.name : "Error";
    const message = error instanceof Error ? error.message : String(error);

    body = {
      status: "fail",
      summary: {},
      findings: [
        {
          severity: "error",
          code: "lane-crashed",
          message,
        },
      ],
      error: {
        name,
        message,
      },
    };
  }

  return {
    id: lane.id,
    label: lane.label,
    category: lane.category,
    status: normalizeStatus(body.status),
    durationMs: roundNumber(performance.now() - started, 3),
    summary: body.summary ?? {},
    findings: Array.isArray(body.findings) ? body.findings : [],
    ...(body.checks ? { checks: body.checks } : {}),
    ...(body.error ? { error: body.error } : {}),
  };
}

/**
 * 按配置的 enabled id 执行 lane 集合。
 * `missing` 表示配置里声明了但注册表不存在的 lane——严格模式下应失败。
 */
export async function runLaneSet<C>(
  lanes: readonly Lane<C>[],
  ctx: C,
  { enabled = null }: { enabled?: readonly string[] | null } = {}
) {
  const expected = enabled == null ? lanes.map((lane) => lane.id) : enabled;
  const known = new Set(lanes.map((lane) => lane.id));
  const missing = expected.filter((id) => !known.has(id));
  const wanted = new Set(expected.filter((id) => known.has(id)));
  const selected = lanes.filter((lane) => wanted.has(lane.id));

  const results: LaneResult[] = [];

  for (const lane of selected) {
    results.push(await runLane(lane, ctx));
  }

  return {
    lanes: results,
    missing,
    summary: summarizeLaneResults(results, missing),
  };
}

/** 聚合 lane 状态与 finding 计数。 */
export function summarizeLaneResults(
  results: readonly LaneResult[],
  missing: readonly string[] = []
) {
  const findings = { error: 0, warn: 0, info: 0 };

  for (const lane of results) {
    for (const finding of lane.findings ?? []) {
      if (
        finding.severity === "error" ||
        finding.severity === "warn" ||
        finding.severity === "info"
      ) {
        findings[finding.severity] += 1;
      }
    }
  }

  return {
    total: results.length + missing.length,
    passed: results.filter((lane) => lane.status === "pass").length,
    failed: results.filter((lane) => lane.status === "fail").length,
    skipped: results.filter((lane) => lane.status === "skip").length,
    missing: missing.length,
    findings,
  };
}

/** summary 中是否记录失败或缺失的 lane。 */
export function laneHasFailures(summary: LaneSummary | null | undefined) {
  const failed = typeof summary?.failed === "number" ? summary.failed : 0;
  const missing = typeof summary?.missing === "number" ? summary.missing : 0;

  return failed > 0 || missing > 0;
}

/** 空 lane 运行结果；用于配置里没有启用任何 lane 的阶段。 */
export function emptyLaneRun() {
  const lanes: LaneResult[] = [];
  const missing: string[] = [];

  return {
    lanes,
    missing,
    summary: {
      total: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      missing: 0,
      findings: { error: 0, warn: 0, info: 0 },
    },
  };
}

function normalizeStatus(status: string) {
  const normalized: LaneStatus =
    status === "pass" || status === "fail" || status === "skip"
      ? status
      : "fail";

  return normalized;
}

/** 读取验证异常的消息，兼容非 Error 抛出值。 */
export function messageOf<T>(error: T) {
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = error.message;

    if (message !== undefined && message !== null) {
      return String(message);
    }
  }

  return String(error);
}
