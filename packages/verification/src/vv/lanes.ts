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

/** 先确定身份；只有选中后才能读取其余字段。诊断占位符不参与注册匹配。 */
function readRegistration<C>(lanes: readonly Lane<C>[], index: number) {
  try {
    const lane = lanes[index];
    const id = lane?.id;
    if (lane && typeof id === "string" && id.trim() !== "") {
      return { id, lane } as const;
    }
    return { id: null, message: "lane id must be a non-blank string" } as const;
  } catch (error) {
    return {
      id: null,
      message: `lane id access threw: ${messageOf(error)}`,
    } as const;
  }
}

/** 固定本次调用的方法及其接收者，不复制扩展对象的其他属性。 */
function prepareLane<C>(
  registration: ReturnType<typeof readRegistration<C>>,
  index?: number
) {
  const { id } = registration;
  if (id === null) {
    const fallback =
      index === undefined
        ? "lane/invalid-metadata"
        : `lane/invalid-metadata/${index}`;
    return invalidLaneMetadata(fallback, registration.message);
  }
  try {
    const { lane } = registration;
    const { label, category, run } = lane;
    if (
      typeof label !== "string" ||
      typeof category !== "string" ||
      typeof run !== "function"
    ) {
      return invalidLaneMetadata(
        id,
        "lane requires string label and category and a run function"
      );
    }
    // 方法自身可能遮蔽 bind；绑定时不能让它替换已读取的 run。
    const invoke: Lane<C>["run"] = Function.prototype.bind.call(run, lane);
    return { id, label, category, run: invoke };
  } catch (error) {
    return invalidLaneMetadata(
      id,
      `lane metadata access threw: ${messageOf(error)}`
    );
  }
}

/** check / test / validate 共用的执行器；注册或运行异常只让当前 lane 失败。 */
export async function runLane<C>(lane: Lane<C>, ctx: C) {
  return executeLane(prepareLane(readRegistration([lane], 0)), ctx);
}

async function executeLane<C>(lane: Lane<C>, ctx: C) {
  const started = performance.now();
  const { id, label, category } = lane;
  let body: Pick<
    LaneResult,
    "status" | "summary" | "findings" | "checks" | "error"
  >;

  try {
    const parsed = readLaneBody(await lane.run(ctx), "raw");
    body =
      typeof parsed === "string"
        ? laneFailure("lane-invalid-result", "InvalidLaneResult", parsed)
        : parsed;
  } catch (error) {
    body = laneFailure("lane-crashed", errorName(error), messageOf(error));
  }

  const durationMs = roundNumber(performance.now() - started, 3);
  let telemetry: LaneTelemetry;
  try {
    telemetry = createLaneTelemetry(id, durationMs, body.summary, ctx);
  } catch (error) {
    // 不重读异常上下文；若执行本身已失败，保留原始诊断。
    if (body.status !== "fail") {
      body = laneFailure("lane-crashed", errorName(error), messageOf(error));
    }
    telemetry = createLaneTelemetry(id, durationMs, body.summary);
  }

  return { id, label, category, durationMs, ...body, telemetry };
}

/** 复用正常失败路径生成诊断、遥测和汇总，不调用损坏的 lane。 */
function invalidLaneMetadata(id: string, message: string) {
  return {
    id,
    label: "invalid lane metadata",
    category: "unknown",
    run: () =>
      laneFailure("lane-invalid-metadata", "InvalidLaneMetadata", message),
  };
}

function laneFailure(
  code: "lane-crashed" | "lane-invalid-result" | "lane-invalid-metadata",
  name: string,
  message: string
) {
  return {
    status: "fail",
    summary: {},
    findings: [{ severity: "error", code, message }],
    error: { name, message },
  } as const;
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

/** 校验与消费同一份浅快照，不再回读扩展提供的结果。嵌套 evidence 仍由生产者负责。 */
export function readLaneBody(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- lane implementations are runtime extensions validated here
  value: unknown,
  source: "raw" | "normalized"
) {
  try {
    if (!isPlainRecord(value)) {
      return "lane must return a non-null result object";
    }

    const status: unknown = Reflect.get(value, "status");
    if (status !== "pass" && status !== "fail" && status !== "skip") {
      return `lane returned an invalid status: ${String(status)}`;
    }

    const summary: unknown = Reflect.get(value, "summary");
    const diagnostics: unknown = Reflect.get(value, "findings");
    if (
      source === "normalized" &&
      (summary === undefined || diagnostics === undefined)
    ) {
      return "normalized lane result requires summary and findings";
    }
    if (summary !== undefined && !isPlainRecord(summary)) {
      return "lane summary must be an object";
    }
    const findings =
      diagnostics === undefined ? [] : readLaneFindings(diagnostics);
    if (!findings) {
      return "lane findings must be an array of valid findings";
    }

    const checks: unknown = Reflect.get(value, "checks");
    if (checks !== undefined && !Array.isArray(checks)) {
      return "lane checks must be an array";
    }
    const rawError: unknown = Reflect.get(value, "error");
    const error = rawError === undefined ? undefined : readLaneError(rawError);
    if (error === null) {
      return "lane error must be an object with string name and message";
    }

    if (
      status !== "fail" &&
      findings.some((finding) => finding.severity === "error")
    ) {
      return `lane returned error findings with status ${status}`;
    }
    if (status === "pass" && error !== undefined) {
      return "lane returned an error with pass status";
    }

    return {
      status,
      summary: { ...summary },
      findings,
      ...(checks ? { checks: [...checks] } : {}),
      ...(error ? { error } : {}),
    } as const;
  } catch (error) {
    return `lane result access threw: ${messageOf(error)}`;
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- lane results are runtime values validated here
function isPlainRecord(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 按初始长度读取诊断浅快照；返回 null 表示无法完整校验。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- lane findings are untrusted extension values at this boundary
export function readLaneFindings(value: unknown) {
  try {
    if (!Array.isArray(value)) {
      return null;
    }
    const count = value.length;
    if (!Number.isSafeInteger(count) || count < 0) return null;

    const findings: LaneFinding[] = [];
    for (let index = 0; index < count; index++) {
      if (!Object.hasOwn(value, index)) return null;
      const entry = value[index];
      if (!isPlainRecord(entry)) {
        return null;
      }

      const severity = Reflect.get(entry, "severity");
      const code = Reflect.get(entry, "code");
      const message = Reflect.get(entry, "message");
      if (
        (severity !== "error" &&
          severity !== "warn" &&
          severity !== "warning" &&
          severity !== "info") ||
        typeof code !== "string" ||
        typeof message !== "string"
      ) {
        return null;
      }

      const finding: LaneFinding = { severity, code, message };
      const file = Reflect.get(entry, "file");
      const line = Reflect.get(entry, "line");
      const expected = Reflect.get(entry, "expected");
      const actual = Reflect.get(entry, "actual");
      if (file !== undefined) {
        if (file !== null && typeof file !== "string") return null;
        finding.file = file;
      }
      if (line !== undefined) {
        if (line !== null && !isFiniteNumber(line)) return null;
        finding.line = line;
      }
      if (expected !== undefined) {
        if (
          (typeof expected !== "number" && typeof expected !== "string") ||
          (typeof expected === "number" && !isFiniteNumber(expected))
        ) {
          return null;
        }
        finding.expected = expected;
      }
      if (actual !== undefined) {
        if (!isFiniteNumber(actual)) return null;
        finding.actual = actual;
      }
      if (Object.hasOwn(entry, "evidence")) {
        finding.evidence = Reflect.get(entry, "evidence");
      }
      if (Object.hasOwn(entry, "detail")) {
        finding.detail = Reflect.get(entry, "detail");
      }
      findings.push(finding);
    }
    return findings;
  } catch {
    return null;
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- lane errors are untrusted extension values at this boundary
function readLaneError(value: unknown) {
  try {
    if (!isPlainRecord(value)) {
      return null;
    }
    const name = Reflect.get(value, "name");
    const message = Reflect.get(value, "message");
    return typeof name === "string" && typeof message === "string"
      ? { name, message }
      : null;
  } catch {
    return null;
  }
}

/** 仅判断已反序列化的报告形状；消费扩展返回的诊断时请复用 readLaneFindings 的快照。 */
export function isLaneFindingList(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- runner extensions and deserialized reports share this runtime boundary
  value: unknown
): value is readonly Pick<LaneFinding, "severity" | "code" | "message">[] {
  return readLaneFindings(value) !== null;
}

/** 保留兼容的原因查询 API；runLane 使用 readLaneBody 返回的稳定快照。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- lane results are runtime values validated here
export function invalidLaneBodyReason(value: unknown) {
  const parsed = readLaneBody(value, "raw");
  return typeof parsed === "string" ? parsed : null;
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
  const expected = enabled == null ? null : [...enabled];
  const wanted = expected && new Set(expected);
  const known = new Set<string>();
  const selected: Lane<C>[] = [];
  const count = lanes.length;
  for (let index = 0; index < count; index++) {
    const registration = readRegistration(lanes, index);
    if (registration.id !== null) {
      if (wanted && !wanted.has(registration.id)) continue;
      known.add(registration.id);
    }
    selected.push(prepareLane(registration, index));
  }
  const missing = expected?.filter((id) => !known.has(id)) ?? [];

  const results: LaneResult[] = [];
  const telemetry: LaneTelemetry[] = [];
  for (const lane of selected) {
    const result = await executeLane(lane, ctx);
    results.push(result);
    telemetry.push(result.telemetry);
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

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- finding numeric fields are read defensively
function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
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

function errorName<T>(error: T) {
  try {
    const name = error instanceof Error ? error.name : null;
    return typeof name === "string" ? name : "Error";
  } catch {
    return "Error";
  }
}

/** 诊断不能因异常对象的属性访问或字符串转换而再次抛出。 */
export function messageOf<T>(error: T) {
  try {
    if (typeof error === "object" && error !== null && "message" in error) {
      return String(error.message ?? error);
    }
    return String(error);
  } catch {
    return "unreadable error";
  }
}
