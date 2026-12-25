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

/** 单条 lane 的运行遥测：时长、seed、case 数、跳过数、覆盖标记与 RSS。 */
export interface LaneTelemetry {
  laneId: string;
  durationMs: number;
  seed: number | null;
  cases: number;
  skipped: number;
  coverage: boolean | null;
  rssBytes: number | null;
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
  telemetry?: LaneTelemetry;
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
    const raw: unknown = await lane.run(ctx);
    const invalid = invalidLaneBodyReason(raw);

    if (invalid === null) {
      // SAFETY: invalidLaneBodyReason() validated the object shape, status,
      // summary, findings, checks and error before this cast.
      body = raw as LaneResultBody;
    } else {
      body = {
        status: "fail",
        summary: {},
        findings: [
          {
            severity: "error",
            code: "lane-invalid-result",
            message: invalid,
          },
        ],
        error: {
          name: "InvalidLaneResult",
          message: invalid,
        },
      };
    }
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

  const durationMs = roundNumber(performance.now() - started, 3);
  const status = normalizeStatus(body.status);
  const summary = body.summary ?? {};
  const telemetry = createLaneTelemetry(lane.id, durationMs, summary, ctx);

  return {
    id: lane.id,
    label: lane.label,
    category: lane.category,
    status,
    durationMs,
    summary,
    findings: Array.isArray(body.findings) ? body.findings : [],
    ...(body.checks ? { checks: body.checks } : {}),
    ...(body.error ? { error: body.error } : {}),
    telemetry,
  };
}

const CASE_KEYS = [
  "cases",
  "programs",
  "tests",
  "checked",
  "executed",
] as const;

/** 运行器与分层校验共享计数优先级；显式零次执行不能回退到其他计数。 */
export function laneCaseCount(summary: LaneSummary) {
  for (const key of CASE_KEYS) {
    const value = summary[key];
    if (isNonNegativeNumber(value)) {
      return value;
    }
  }
  return 0;
}

/** 为一条 lane 结果收集统一遥测；缺失的 seed / coverage 记录为 null。 */
export function createLaneTelemetry(
  laneId: string,
  durationMs: number,
  summary: LaneSummary,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- lane contexts are heterogeneous; only optional config seed is read
  ctx?: unknown
) {
  const skippedValue = summary.skipped;
  const coverageValue = summary.coverageOk;
  const telemetry: LaneTelemetry = {
    laneId,
    durationMs,
    seed: extractContextSeed(ctx),
    cases: laneCaseCount(summary),
    skipped: isNonNegativeNumber(skippedValue) ? skippedValue : 0,
    coverage: typeof coverageValue === "boolean" ? coverageValue : null,
    rssBytes: sampleRssBytes(),
  };

  return telemetry;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- lane contexts are heterogeneous; only optional config seed is read
function extractContextSeed(ctx: unknown) {
  if (typeof ctx !== "object" || ctx === null) {
    return null;
  }

  const config = Reflect.get(ctx, "config");

  if (typeof config !== "object" || config === null) {
    return null;
  }

  const test = Reflect.get(config, "test");

  if (typeof test !== "object" || test === null) {
    return null;
  }

  const fuzz = Reflect.get(test, "fuzz");

  if (typeof fuzz !== "object" || fuzz === null) {
    return null;
  }

  const seed = Reflect.get(fuzz, "seed");

  return typeof seed === "number" && Number.isFinite(seed) && seed >= 0
    ? seed
    : null;
}

/** 采样当前进程 RSS；无法读取时返回 null 而不是伪造数值。 */
export function sampleRssBytes() {
  try {
    const rss = process.memoryUsage().rss;

    return Number.isFinite(rss) && rss > 0 ? rss : null;
  } catch {
    return null;
  }
}

/** 运行器和分层验证器共享同一套结果与状态一致性规则。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- lane implementations are runtime extensions validated here
export function invalidLaneBodyReason(value: unknown) {
  try {
    if (!isPlainRecord(value)) {
      return "lane must return a non-null result object";
    }

    const status: unknown = Reflect.get(value, "status");

    if (status !== "pass" && status !== "fail" && status !== "skip") {
      return `lane returned an invalid status: ${String(status)}`;
    }

    const summary: unknown = Reflect.get(value, "summary");

    if (summary !== undefined && !isPlainRecord(summary)) {
      return "lane summary must be an object";
    }

    const findings: unknown = Reflect.get(value, "findings");

    if (findings !== undefined && !isLaneFindingList(findings)) {
      return "lane findings must be an array of valid findings";
    }

    const checks: unknown = Reflect.get(value, "checks");

    if (checks !== undefined && !Array.isArray(checks)) {
      return "lane checks must be an array";
    }

    const error: unknown = Reflect.get(value, "error");

    if (error !== undefined && !isLaneError(error)) {
      return "lane error must be an object with string name and message";
    }

    if (status !== "fail") {
      if (findings?.some((finding) => finding.severity === "error")) {
        return `lane returned error findings with status ${String(status)}`;
      }

      if (status === "pass" && error !== undefined) {
        return "lane returned an error with pass status";
      }
    }

    return null;
  } catch (error) {
    return `lane result access threw: ${messageOf(error)}`;
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- lane results are runtime values validated here
function isPlainRecord(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 校验运行时 finding 的必需字段；逐项读取，不能让 every 跳过稀疏数组的空位。 */
export function isLaneFindingList(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- runner extensions and deserialized reports share this runtime boundary
  value: unknown
): value is readonly Pick<LaneFinding, "severity" | "code" | "message">[] {
  if (!Array.isArray(value)) {
    return false;
  }
  for (let index = 0; index < value.length; index++) {
    if (!isValidLaneFinding(value[index])) {
      return false;
    }
  }
  return true;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- finding entries are validated here
function isValidLaneFinding(value: unknown) {
  if (!isPlainRecord(value)) {
    return false;
  }

  const severity: unknown = Reflect.get(value, "severity");
  const code: unknown = Reflect.get(value, "code");
  const message: unknown = Reflect.get(value, "message");

  return (
    (severity === "error" ||
      severity === "warn" ||
      severity === "warning" ||
      severity === "info") &&
    typeof code === "string" &&
    typeof message === "string"
  );
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- lane errors are validated here
function isLaneError(value: unknown) {
  return (
    isPlainRecord(value) &&
    typeof Reflect.get(value, "name") === "string" &&
    typeof Reflect.get(value, "message") === "string"
  );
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

  const telemetry: LaneTelemetry[] = [];

  for (const result of results) {
    if (result.telemetry) {
      telemetry.push(result.telemetry);
    } else {
      telemetry.push(
        createLaneTelemetry(result.id, result.durationMs, result.summary, ctx)
      );
    }
  }

  return {
    lanes: results,
    missing,
    telemetry,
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
      if (finding.severity === "error") {
        findings.error += 1;
      } else if (
        finding.severity === "warn" ||
        finding.severity === "warning"
      ) {
        findings.warn += 1;
      } else if (finding.severity === "info") {
        findings.info += 1;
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
  if (
    typeof summary !== "object" ||
    summary === null ||
    Array.isArray(summary)
  ) {
    return true;
  }

  const failed: unknown = Reflect.get(summary, "failed");
  const missing: unknown = Reflect.get(summary, "missing");

  if (!isNonNegativeNumber(failed) || !isNonNegativeNumber(missing)) {
    return true;
  }

  if (failed > 0 || missing > 0) {
    return true;
  }

  const findings: unknown = Reflect.get(summary, "findings");

  if (findings !== undefined) {
    if (!isPlainRecord(findings)) {
      return true;
    }

    const errors: unknown = Reflect.get(findings, "error");

    if (errors !== undefined && !isNonNegativeNumber(errors)) {
      return true;
    }

    if (isNonNegativeNumber(errors) && errors > 0) {
      return true;
    }
  }

  if (Reflect.get(summary, "enabled") === false) {
    return false;
  }

  const total: unknown = Reflect.get(summary, "total");

  if (!isNonNegativeNumber(total)) {
    return true;
  }

  // An enabled lane set that ran zero lanes is vacuous and must not pass.
  return total === 0;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- summary fields are read defensively
function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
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
      enabled: false,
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
