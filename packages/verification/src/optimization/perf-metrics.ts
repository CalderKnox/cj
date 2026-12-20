/* oxlint-disable jsdoc-js/require-jsdoc, landmines/no-explicit-return-types, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening -- performance report schema validation parses untrusted JSON at one I/O boundary with explicit report contracts */
import os from "node:os";
import process from "node:process";
import v8 from "node:v8";

import { hashJson, stableStringify } from "../vv/harness/stable.js";

/**
 * 性能与可扩展性实验报告（P2-G）。
 *
 * 本模块只定义测量协议、环境身份、成本/质量门禁与失败关闭的 schema
 * 校验，不改变任何产品默认语义。缺失的测量值必须以 `"n/a"` 或
 * `"inconclusive"` 表示，禁止用 0 或平均值伪造。
 */

export const PERF_REPORT_SCHEMA_VERSION = 1;
export const PERF_REPORT_ENGINE = "cj-performance-experiment-v1";

/** 缺失值统一编码；没有测量就是没有测量，不能填 0。 */
export const MISSING_NA = "n/a" as const;
export const MISSING_INCONCLUSIVE = "inconclusive" as const;

/** 数值指标：有限非负数，或显式的缺失标记。 */
export type MissingMetric = "n/a" | "inconclusive";
export type MetricValue = number | MissingMetric;

export type CorpusKind = "synthetic" | "real";
export type WorkloadKind =
  | "rebuild"
  | "analysis"
  | "equivalence-replay"
  | "quickjs-cache"
  | "real-corpus-loader"
  | "cfa-analysis"
  | "investigate-bundle";
export type RunMode = "fast" | "heavy";
export type GateStatus = "pass" | "fail" | "inconclusive";
export type CorrectnessStatus =
  | "correct"
  | "incorrect"
  | "inconclusive"
  | "n/a";
export type TruncationStatus = "none" | "truncated" | "inconclusive" | "n/a";
export type RefusalStatus = "none" | "present" | "inconclusive" | "n/a";
export type EvidenceStatus = "complete" | "incomplete" | "inconclusive" | "n/a";
export type RssScope = "process-cumulative" | "child-process" | "n/a";
export type WorkloadStatus =
  | "verified"
  | "reverted"
  | "unverified"
  | "equivalent"
  | "different"
  | "unstable"
  | "complete"
  | "incomplete"
  | "error"
  | "inconclusive"
  | "n/a";

export type CapabilityId = "opFacts" | "cut3" | "cfgFrontier";
export type CapabilityState =
  | "eligible-for-default-review"
  | "keep-opt-in"
  | "rejected"
  | "inconclusive"
  | "not-measured";

export type ExperimentName =
  | "read-only-corpus-cache"
  | "bounded-corpus-concurrency"
  | "controlled-snapshot-reuse"
  | "controlled-runtime-reuse";

/** 机器 / Node / heap 身份；性能结论必须绑定它。 */
export interface EnvironmentIdentity {
  machine: {
    platform: string;
    arch: string;
    osRelease: string;
    cpuModel: string;
    cpuCount: number;
    totalMemoryBytes: number;
  };
  node: {
    version: string;
    v8: string;
  };
  heap: {
    heapSizeLimitBytes: number;
    execArgv: string[];
    nodeOptions: string;
  };
}

export interface LatencySummary {
  unit: "ms";
  samples: number;
  p50: MetricValue;
  p95: MetricValue;
  min: MetricValue;
  max: MetricValue;
}

export interface ThroughputSummary {
  unit: "bytes/s" | "items/s";
  value: MetricValue;
}

export interface ResourceSummary {
  peakRssKb: MetricValue;
  rssScope: RssScope;
  timeout: boolean | MissingMetric;
  wallMs: MetricValue;
  throughput: ThroughputSummary | "n/a";
}

export interface CostCounters {
  parse: MetricValue;
  pass: MetricValue;
  round: MetricValue;
  hits: MetricValue;
  evictions: MetricValue;
}

export interface OutputSizeSummary {
  inputBytes: MetricValue;
  outputBytes: MetricValue;
  ratio: MetricValue;
}

export interface RefusalSummary {
  status: RefusalStatus;
  count: MetricValue;
  codes: string[];
}

export interface EvidenceSummary {
  status: EvidenceStatus;
  complete: boolean | MissingMetric;
  truncated: TruncationStatus;
  missing: string[];
}

export interface DeterminismRun {
  outputHash: string | MissingMetric;
  auditHash: string | MissingMetric;
  status: WorkloadStatus;
  decisionOrderHash: string | MissingMetric;
}

export interface DeterminismEvidence {
  repeat: number;
  identical: boolean | MissingMetric;
  runs: DeterminismRun[];
}

export interface WorkloadRecord {
  workload: WorkloadKind;
  corpus: CorpusKind;
  label: string;
  inputHash: string;
  error: string | "n/a";
  notes: string[];
  counters: CostCounters;
  latency: LatencySummary;
  memory: ResourceSummary;
  outputSize: OutputSizeSummary;
  correctness: CorrectnessStatus;
  refusals: RefusalSummary;
  evidence: EvidenceSummary;
  determinism: DeterminismEvidence;
}

export interface ExperimentRecord {
  name: ExperimentName;
  corpus: CorpusKind;
  status: GateStatus;
  identityPreserved: boolean | MissingMetric;
  baselineOutputHash: string | MissingMetric;
  candidateOutputHash: string | MissingMetric;
  baselineAuditHash: string | MissingMetric;
  candidateAuditHash: string | MissingMetric;
  baselineDecisionOrderHash: string | MissingMetric;
  candidateDecisionOrderHash: string | MissingMetric;
  baselineStatus: WorkloadStatus;
  candidateStatus: WorkloadStatus;
  orderPreserved: boolean | MissingMetric;
  concurrency: MetricValue;
  cache: {
    hits: MetricValue;
    misses: MetricValue;
    evictions: MetricValue;
  };
  latency: {
    baseline: LatencySummary;
    candidate: LatencySummary;
  };
  notes: string[];
}

export interface GateCheck {
  id: string;
  status: GateStatus;
  message: string;
  evidence?: unknown;
}

export interface GateSummary {
  status: GateStatus;
  checks: GateCheck[];
}

export interface CostGateThresholds {
  maxP95Ratio: number;
  maxRssRatio: number;
}

export interface CapabilityDecision {
  capability: CapabilityId;
  state: CapabilityState;
  defaultEligible: boolean;
  environmentHash: string;
  thresholds: CostGateThresholds;
  checks: GateCheck[];
  reason: string;
}

export interface PerfRunConfig {
  mode: RunMode;
  repeat: number;
  corpora: CorpusKind[];
  corpusLimit: number | "n/a";
  concurrency: number;
  optIn: CapabilityId[];
  timeoutMs: number;
  maxOldSpaceMb: number;
  rssBudgetKb: number | "n/a";
}

export interface PerformanceReport {
  schemaVersion: 1;
  engine: "cj-performance-experiment-v1";
  mode: RunMode;
  generatedAt: string;
  environment: EnvironmentIdentity;
  environmentHash: string;
  config: PerfRunConfig;
  configHash: string;
  corpus: {
    synthetic: WorkloadRecord[];
    real: WorkloadRecord[];
  };
  experiments: ExperimentRecord[];
  gates: {
    semanticCorrectness: GateSummary;
    determinism: GateSummary;
    evidenceCompleteness: GateSummary;
    resourceDegradation: GateSummary;
    overall: GateSummary;
  };
  capabilities: CapabilityDecision[];
  reportHash: string;
  status: GateStatus;
}

/** 既有成本门限（与 hybrid-analysis-optimization 计划 §6 一致）。 */
export const DEFAULT_COST_GATE_THRESHOLDS: CostGateThresholds = Object.freeze({
  maxP95Ratio: 1.1,
  maxRssRatio: 1.15,
});

/** 采集当前进程的机器 / Node / heap / flags 身份。 */
export function captureEnvironmentIdentity(): EnvironmentIdentity {
  const cpus = os.cpus();
  const heap = v8.getHeapStatistics();
  const cpuModel = cpus[0]?.model?.trim();

  return {
    machine: {
      platform: os.platform(),
      arch: os.arch(),
      osRelease: os.release(),
      cpuModel: cpuModel && cpuModel.length > 0 ? cpuModel : "unknown",
      cpuCount: cpus.length > 0 ? cpus.length : os.availableParallelism(),
      totalMemoryBytes: os.totalmem(),
    },
    node: {
      version: process.version,
      v8: process.versions.v8 ?? MISSING_NA,
    },
    heap: {
      heapSizeLimitBytes: heap.heap_size_limit,
      execArgv: [...process.execArgv],
      nodeOptions: process.env.NODE_OPTIONS ?? MISSING_NA,
    },
  };
}

/** 环境身份哈希；报告与能力门禁都绑定它。 */
export function environmentIdentityHash(identity: EnvironmentIdentity) {
  return hashJson(identity);
}

export function isMissingMetric(value: MetricValue): value is MissingMetric {
  return value === MISSING_NA || value === MISSING_INCONCLUSIVE;
}

function roundMetric(value: number) {
  if (!Number.isFinite(value)) {
    return MISSING_INCONCLUSIVE;
  }

  return Math.round(value * 1000) / 1000;
}

function percentile(sorted: readonly number[], fraction: number) {
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * fraction) - 1)
  );
  const value = sorted[index];

  if (value === undefined) {
    throw new Error("percentile called with empty samples");
  }

  return value;
}

/**
 * 从样本计算 p50 / p95。空样本返回 `"n/a"`；已知不完整（超时 / 截断）
 * 时返回 `"inconclusive"`，绝不从部分样本伪造整体延迟。
 */
export function summarizeLatency(
  samples: readonly number[],
  options: { incomplete?: boolean } = {}
): LatencySummary {
  for (const sample of samples) {
    if (typeof sample !== "number" || !Number.isFinite(sample) || sample < 0) {
      throw new TypeError(
        "latency samples must be finite non-negative numbers"
      );
    }
  }

  if (samples.length === 0) {
    return {
      unit: "ms",
      samples: 0,
      p50: MISSING_NA,
      p95: MISSING_NA,
      min: MISSING_NA,
      max: MISSING_NA,
    };
  }

  if (options.incomplete === true) {
    return {
      unit: "ms",
      samples: samples.length,
      p50: MISSING_INCONCLUSIVE,
      p95: MISSING_INCONCLUSIVE,
      min: MISSING_INCONCLUSIVE,
      max: MISSING_INCONCLUSIVE,
    };
  }

  const sorted = [...samples].sort((left, right) => left - right);

  return {
    unit: "ms",
    samples: samples.length,
    p50: roundMetric(percentile(sorted, 0.5)),
    p95: roundMetric(percentile(sorted, 0.95)),
    min: roundMetric(percentile(sorted, 0)),
    max: roundMetric(percentile(sorted, 1)),
  };
}

/** 将已记录的延迟样本标记为 inconclusive（超时 / 截断已知后使用）。 */
export function markLatencyIncomplete(latency: LatencySummary): LatencySummary {
  if (latency.samples === 0) {
    return latency;
  }

  return {
    unit: "ms",
    samples: latency.samples,
    p50: MISSING_INCONCLUSIVE,
    p95: MISSING_INCONCLUSIVE,
    min: MISSING_INCONCLUSIVE,
    max: MISSING_INCONCLUSIVE,
  };
}

/** 吞吐量；时长 / 输入缺失或为 0 时返回 `"inconclusive"`。 */
export function summarizeThroughput(
  units: number,
  durationMs: number,
  unit: ThroughputSummary["unit"]
): ThroughputSummary {
  if (
    !Number.isFinite(units) ||
    units < 0 ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0
  ) {
    return { unit, value: MISSING_INCONCLUSIVE };
  }

  return { unit, value: roundMetric(units / (durationMs / 1000)) };
}

/** 计算比率；分母缺失或非正时返回 `"inconclusive"`。 */
export function ratioMetric(
  numerator: MetricValue,
  denominator: MetricValue
): MetricValue {
  if (isMissingMetric(numerator) || isMissingMetric(denominator)) {
    return MISSING_INCONCLUSIVE;
  }

  if (denominator <= 0 || !Number.isFinite(numerator)) {
    return MISSING_INCONCLUSIVE;
  }

  return roundMetric(numerator / denominator);
}

/** 由多项 check 求最差状态；不做平均分，任何失败或不确定都占优。 */
export function gateStatusFromChecks(checks: readonly GateCheck[]): GateStatus {
  if (checks.some((check) => check.status === "fail")) {
    return "fail";
  }

  if (checks.some((check) => check.status === "inconclusive")) {
    return "inconclusive";
  }

  return "pass";
}

export function summarizeGate(checks: GateCheck[]): GateSummary {
  return { status: gateStatusFromChecks(checks), checks };
}

export function check(
  id: string,
  status: GateStatus,
  message: string,
  evidence?: unknown
): GateCheck {
  return evidence === undefined
    ? { id, status, message }
    : { id, status, message, evidence };
}

export type QualityObservation = boolean | "inconclusive" | "n/a";
export type RefusalPolicy = "identical" | "no-new" | "not-required";
export type RssAttribution =
  | "isolated-child-process"
  | "shared-process"
  | "n/a";

export interface CapabilityRepeatEvidence {
  outputHashes: string[];
  auditHashes: string[];
  decisionOrderHashes: string[];
}

export interface CapabilityCostSide {
  p50: MetricValue;
  p95: MetricValue;
  peakRssKb: MetricValue;
  timeout: boolean | MissingMetric;
  truncated: boolean | MissingMetric;
  rssAttribution: RssAttribution;
}

export interface CapabilityGateInput {
  capability: CapabilityId;
  environment: EnvironmentIdentity;
  environmentHash: string;
  quality: {
    semanticCorrectness: QualityObservation;
    deterministic: QualityObservation;
    evidenceComplete: QualityObservation;
    refusalPolicy: RefusalPolicy;
    baselineRefusals: MetricValue;
    candidateRefusals: MetricValue;
    baselineOutputHash: string | MissingMetric;
    candidateOutputHash: string | MissingMetric;
    baselineAuditHash: string | MissingMetric;
    candidateAuditHash: string | MissingMetric;
    baselineDecisionOrderHash: string | MissingMetric;
    candidateDecisionOrderHash: string | MissingMetric;
    baselineRuns: CapabilityRepeatEvidence;
    candidateRuns: CapabilityRepeatEvidence;
  };
  cost: {
    baseline: CapabilityCostSide;
    candidate: CapabilityCostSide;
  };
  thresholds?: Partial<CostGateThresholds>;
}

const CAPABILITY_IDS: readonly CapabilityId[] = [
  "opFacts",
  "cut3",
  "cfgFrontier",
];

/** evaluateCapabilityGate() 在 eligible 状态下必须产出的全部检查项。 */
const REQUIRED_CAPABILITY_CHECK_IDS = Object.freeze([
  "environment-identity",
  "semantic-correctness",
  "determinism",
  "evidence-completeness",
  "refusals",
  "determinism-evidence",
  "baseline-timeout",
  "baseline-truncation",
  "candidate-timeout",
  "candidate-truncation",
  "latency-p50",
  "latency-p95",
  "peak-rss",
]);

function isPositiveFiniteThreshold(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isInvalidCostMetric(value: MetricValue) {
  return typeof value === "number" && (!Number.isFinite(value) || value < 0);
}

export function isCapabilityId(value: string): value is CapabilityId {
  return CAPABILITY_IDS.includes(value as CapabilityId);
}

export function capabilityIds() {
  return [...CAPABILITY_IDS];
}

function qualityCheck(
  id: string,
  value: QualityObservation,
  label: string
): GateCheck {
  if (value === true) {
    return check(id, "pass", `${label} 通过`);
  }

  if (value === false) {
    return check(id, "fail", `${label} 失败`);
  }

  return check(id, "inconclusive", `${label} 缺少可判定测量 (${value})`);
}

function refusalGateCheck(
  capability: CapabilityId,
  quality: CapabilityGateInput["quality"]
) {
  const { refusalPolicy, baselineRefusals, candidateRefusals } = quality;

  if (refusalPolicy === "not-required") {
    const reason =
      capability === "cut3"
        ? "refusal 门禁对 Cut3 禁用：候选 scalar pass 在拒绝语料上预期新增 scalar refusal，拒绝期望由语料断言检查"
        : "refusal 门禁对该能力禁用";
    return check("refusals", "pass", reason, {
      policy: "not-required",
      disabled: true,
    });
  }

  if (isMissingMetric(baselineRefusals) || isMissingMetric(candidateRefusals)) {
    return check("refusals", "inconclusive", "refusal 计数缺失");
  }

  if (refusalPolicy === "identical") {
    return baselineRefusals === candidateRefusals
      ? check("refusals", "pass", `refusal 数保持一致 (${baselineRefusals})`, {
          baseline: baselineRefusals,
          candidate: candidateRefusals,
        })
      : check(
          "refusals",
          "fail",
          `refusal 数变化: ${baselineRefusals} -> ${candidateRefusals}`,
          { baseline: baselineRefusals, candidate: candidateRefusals }
        );
  }

  return candidateRefusals <= baselineRefusals
    ? check(
        "refusals",
        "pass",
        `refusal 未增加 (${baselineRefusals} -> ${candidateRefusals})`,
        { baseline: baselineRefusals, candidate: candidateRefusals }
      )
    : check(
        "refusals",
        "fail",
        `refusal 增加: ${baselineRefusals} -> ${candidateRefusals}`,
        { baseline: baselineRefusals, candidate: candidateRefusals }
      );
}

function sideDegradationChecks(
  side: "baseline" | "candidate",
  cost: CapabilityCostSide
) {
  const checks: GateCheck[] = [];

  if (cost.timeout === false) {
    checks.push(check(`${side}-timeout`, "pass", `${side} 未超时`));
  } else if (cost.timeout === true) {
    checks.push(check(`${side}-timeout`, "fail", `${side} 超时`));
  } else {
    checks.push(
      check(`${side}-timeout`, "inconclusive", `${side} 超时状态缺失`)
    );
  }

  if (cost.truncated === false) {
    checks.push(check(`${side}-truncation`, "pass", `${side} 未截断`));
  } else if (cost.truncated === true) {
    checks.push(check(`${side}-truncation`, "fail", `${side} 被截断`));
  } else {
    checks.push(
      check(`${side}-truncation`, "inconclusive", `${side} 截断状态缺失`)
    );
  }

  return checks;
}

function ratioGateCheck(
  id: string,
  label: string,
  baseline: MetricValue,
  candidate: MetricValue,
  maximum: number
): GateCheck {
  if (isMissingMetric(baseline) || isMissingMetric(candidate)) {
    return check(id, "inconclusive", `${label} 缺少基线或候选测量`);
  }

  if (isInvalidCostMetric(baseline) || isInvalidCostMetric(candidate)) {
    return check(id, "fail", `${label} 测量值必须是有限非负数`, {
      baseline,
      candidate,
    });
  }

  if (baseline <= 0) {
    return check(id, "inconclusive", `${label} 基线非正，无法计算比例`);
  }

  const ratio = candidate / baseline;
  const detail = {
    baseline,
    candidate,
    ratio: roundMetric(ratio),
    maximum,
  };

  return ratio <= maximum
    ? check(id, "pass", `${label} 比例 ${detail.ratio} <= ${maximum}`, detail)
    : check(id, "fail", `${label} 比例 ${detail.ratio} > ${maximum}`, detail);
}

function isHex64(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function evidenceArraysValid(
  evidence: CapabilityRepeatEvidence | undefined
): evidence is CapabilityRepeatEvidence {
  if (typeof evidence !== "object" || evidence === null) {
    return false;
  }

  const arrays = [
    evidence.outputHashes,
    evidence.auditHashes,
    evidence.decisionOrderHashes,
  ];

  if (
    !arrays.every(
      (list) =>
        Array.isArray(list) &&
        list.length >= 2 &&
        list.every((entry) => isHex64(entry))
    )
  ) {
    return false;
  }

  const length = evidence.outputHashes.length;

  return (
    evidence.auditHashes.length === length &&
    evidence.decisionOrderHashes.length === length
  );
}

function repeatsEqual(values: readonly string[]) {
  return values.length >= 2 && values.every((value) => value === values[0]);
}

function determinismEvidenceCheck(
  quality: CapabilityGateInput["quality"]
): GateCheck {
  if (quality.deterministic === false) {
    return check(
      "determinism-evidence",
      "fail",
      "重复确定性失败，不能声明确定性证据通过"
    );
  }

  if (quality.deterministic !== true) {
    return check(
      "determinism-evidence",
      "inconclusive",
      `重复确定性未判定 (${String(quality.deterministic)})`
    );
  }

  const summaryHashes = [
    quality.baselineOutputHash,
    quality.candidateOutputHash,
    quality.baselineAuditHash,
    quality.candidateAuditHash,
    quality.baselineDecisionOrderHash,
    quality.candidateDecisionOrderHash,
  ];

  if (!summaryHashes.every(isHex64)) {
    return check(
      "determinism-evidence",
      "inconclusive",
      "确定性证据 hash 缺失，不能声明重复一致"
    );
  }

  if (
    !evidenceArraysValid(quality.baselineRuns) ||
    !evidenceArraysValid(quality.candidateRuns)
  ) {
    return check(
      "determinism-evidence",
      "inconclusive",
      "缺少可核验的重复运行 hash 证据（每侧至少 2 次完整运行）"
    );
  }

  if (
    quality.baselineRuns.outputHashes.length !==
    quality.candidateRuns.outputHashes.length
  ) {
    return check(
      "determinism-evidence",
      "fail",
      "baseline 与 candidate 的重复运行次数不一致"
    );
  }

  const baseline = quality.baselineRuns;
  const candidate = quality.candidateRuns;
  const baselineRepeatsStable =
    repeatsEqual(baseline.outputHashes) &&
    repeatsEqual(baseline.auditHashes) &&
    repeatsEqual(baseline.decisionOrderHashes);
  const candidateRepeatsStable =
    repeatsEqual(candidate.outputHashes) &&
    repeatsEqual(candidate.auditHashes) &&
    repeatsEqual(candidate.decisionOrderHashes);

  if (!baselineRepeatsStable || !candidateRepeatsStable) {
    return check(
      "determinism-evidence",
      "fail",
      "重复运行输出 / audit / decision order hash 不一致"
    );
  }

  if (
    quality.baselineOutputHash !== baseline.outputHashes[0] ||
    quality.baselineAuditHash !== baseline.auditHashes[0] ||
    quality.baselineDecisionOrderHash !== baseline.decisionOrderHashes[0] ||
    quality.candidateOutputHash !== candidate.outputHashes[0] ||
    quality.candidateAuditHash !== candidate.auditHashes[0] ||
    quality.candidateDecisionOrderHash !== candidate.decisionOrderHashes[0]
  ) {
    return check(
      "determinism-evidence",
      "fail",
      "报告的基线 / 候选 hash 与各侧重复运行证据不一致"
    );
  }

  return check(
    "determinism-evidence",
    "pass",
    "输出 hash / audit / decision order 重复运行一致且与报告字段绑定"
  );
}

/**
 * 评估 opt-in 能力的成本 / 质量门禁。
 *
 * 通过只代表“可进入默认开启评审”，本函数本身不会修改默认语义。
 * 任何超时、截断、证据不完整、确定性失败或口径缺失都会阻止默认资格；
 * 门禁取最差项，而不是对多项指标求平均。
 */
export function evaluateCapabilityGate(
  input: CapabilityGateInput
): CapabilityDecision {
  const thresholdsInputValid =
    input.thresholds === undefined ||
    (typeof input.thresholds === "object" &&
      input.thresholds !== null &&
      !Array.isArray(input.thresholds));
  const requestedP95 =
    input.thresholds?.maxP95Ratio ?? DEFAULT_COST_GATE_THRESHOLDS.maxP95Ratio;
  const requestedRss =
    input.thresholds?.maxRssRatio ?? DEFAULT_COST_GATE_THRESHOLDS.maxRssRatio;
  const thresholdsValid =
    thresholdsInputValid &&
    isPositiveFiniteThreshold(requestedP95) &&
    isPositiveFiniteThreshold(requestedRss);
  const thresholds: CostGateThresholds = thresholdsValid
    ? { maxP95Ratio: requestedP95, maxRssRatio: requestedRss }
    : {
        maxP95Ratio: DEFAULT_COST_GATE_THRESHOLDS.maxP95Ratio,
        maxRssRatio: DEFAULT_COST_GATE_THRESHOLDS.maxRssRatio,
      };
  const checks: GateCheck[] = [];

  if (!thresholdsValid) {
    checks.push(
      check("thresholds", "fail", "成本门禁阈值必须是有限正数", {
        requestedP95,
        requestedRss,
      })
    );
  }

  const environmentHash = hashJson(input.environment);
  if (input.environmentHash === environmentHash) {
    checks.push(
      check(
        "environment-identity",
        "pass",
        "成本测量已绑定机器 / Node / heap 身份",
        { environmentHash }
      )
    );
  } else {
    checks.push(
      check(
        "environment-identity",
        "fail",
        "环境身份哈希与机器/Node/heap 标识不一致"
      )
    );
  }

  checks.push(
    qualityCheck(
      "semantic-correctness",
      input.quality.semanticCorrectness,
      "语义正确性"
    ),
    qualityCheck("determinism", input.quality.deterministic, "重复确定性"),
    qualityCheck(
      "evidence-completeness",
      input.quality.evidenceComplete,
      "证据完整性"
    ),
    refusalGateCheck(input.capability, input.quality)
  );

  checks.push(determinismEvidenceCheck(input.quality));

  for (const side of ["baseline", "candidate"] as const) {
    const cost = input.cost[side];
    checks.push(...sideDegradationChecks(side, cost));

    for (const [field, value] of [
      ["p50", cost.p50],
      ["p95", cost.p95],
      ["peakRssKb", cost.peakRssKb],
    ] as const) {
      if (isInvalidCostMetric(value)) {
        checks.push(
          check(
            `${side}-${field}-validity`,
            "fail",
            `${side} ${field} 测量值必须是有限非负数`
          )
        );
      }
    }
  }

  if (
    isInvalidCostMetric(input.quality.baselineRefusals) ||
    isInvalidCostMetric(input.quality.candidateRefusals)
  ) {
    checks.push(
      check("refusal-counts-validity", "fail", "refusal 计数必须是有限非负数")
    );
  }

  const baselineP50 = input.cost.baseline.p50;
  const candidateP50 = input.cost.candidate.p50;
  checks.push(
    isMissingMetric(baselineP50) || isMissingMetric(candidateP50)
      ? check("latency-p50", "inconclusive", "p50 测量缺失")
      : isInvalidCostMetric(baselineP50) || isInvalidCostMetric(candidateP50)
        ? check("latency-p50", "fail", "p50 测量值必须是有限非负数", {
            baseline: baselineP50,
            candidate: candidateP50,
          })
        : check("latency-p50", "pass", "p50 测量齐全", {
            baseline: baselineP50,
            candidate: candidateP50,
          })
  );

  checks.push(
    ratioGateCheck(
      "latency-p95",
      "p95 延迟",
      input.cost.baseline.p95,
      input.cost.candidate.p95,
      thresholds.maxP95Ratio
    )
  );

  const baselineRssAttributed =
    input.cost.baseline.rssAttribution === "isolated-child-process";
  const candidateRssAttributed =
    input.cost.candidate.rssAttribution === "isolated-child-process";
  checks.push(
    baselineRssAttributed && candidateRssAttributed
      ? ratioGateCheck(
          "peak-rss",
          "峰值 RSS",
          input.cost.baseline.peakRssKb,
          input.cost.candidate.peakRssKb,
          thresholds.maxRssRatio
        )
      : check(
          "peak-rss",
          "inconclusive",
          "峰值 RSS 未在独立子进程中分别归因，无法比较 baseline / candidate",
          {
            baselineAttribution: input.cost.baseline.rssAttribution,
            candidateAttribution: input.cost.candidate.rssAttribution,
          }
        )
  );

  const status = gateStatusFromChecks(checks);
  const state: CapabilityState =
    status === "fail"
      ? "rejected"
      : status === "inconclusive"
        ? "inconclusive"
        : "eligible-for-default-review";

  return {
    capability: input.capability,
    state,
    defaultEligible: state === "eligible-for-default-review",
    environmentHash,
    thresholds,
    checks,
    reason:
      state === "eligible-for-default-review"
        ? "成本与质量门禁全部通过，可进入默认开启评审；默认仍保持关闭"
        : status === "fail"
          ? "存在失败门禁项，保持 opt-in"
          : "存在缺失或不确定门禁项，保持 opt-in",
  };
}

/** 未测量的 opt-in 能力；不得用推测值填充。 */
export function unmeasuredCapabilityDecision(
  capability: CapabilityId,
  environmentHash: string,
  reason: string,
  thresholds: CostGateThresholds = DEFAULT_COST_GATE_THRESHOLDS
): CapabilityDecision {
  return {
    capability,
    state: "not-measured",
    defaultEligible: false,
    environmentHash,
    thresholds: { ...thresholds },
    checks: [check("measured", "inconclusive", reason)],
    reason,
  };
}

// ---------------------------------------------------------------------------
// Returned records with explicit missing values
// ---------------------------------------------------------------------------

export interface MissingRecordContext {
  workload: WorkloadKind;
  corpus: CorpusKind;
  label: string;
  inputHash: string;
  reason: string;
  repeat: number;
  timeout?: boolean | MissingMetric;
  wallMs?: MetricValue;
  peakRssKb?: MetricValue;
  rssScope?: RssScope;
}

/** 构造缺失测量记录：所有不可得指标显式标为 n/a 或 inconclusive。 */
export function missingWorkloadRecord(
  context: MissingRecordContext
): WorkloadRecord {
  const runs = Array.from({ length: Math.max(1, context.repeat) }, () => ({
    outputHash: MISSING_NA,
    auditHash: MISSING_NA,
    status: "inconclusive" as const,
    decisionOrderHash: MISSING_NA,
  }));

  return {
    workload: context.workload,
    corpus: context.corpus,
    label: context.label,
    inputHash: context.inputHash,
    error: context.reason,
    notes: [context.reason],
    counters: {
      parse: MISSING_NA,
      pass: MISSING_NA,
      round: MISSING_NA,
      hits: MISSING_NA,
      evictions: MISSING_NA,
    },
    latency: summarizeLatency([]),
    memory: {
      peakRssKb: context.peakRssKb ?? MISSING_NA,
      rssScope: context.rssScope ?? "n/a",
      timeout: context.timeout ?? MISSING_INCONCLUSIVE,
      wallMs: context.wallMs ?? MISSING_NA,
      throughput: "n/a",
    },
    outputSize: {
      inputBytes: MISSING_NA,
      outputBytes: MISSING_NA,
      ratio: MISSING_NA,
    },
    correctness: "inconclusive",
    refusals: { status: "inconclusive", count: MISSING_NA, codes: [] },
    evidence: {
      status: "inconclusive",
      complete: "inconclusive",
      truncated: "inconclusive",
      missing: [context.reason],
    },
    determinism: {
      repeat: context.repeat,
      identical: "inconclusive",
      runs,
    },
  };
}

// ---------------------------------------------------------------------------
// Fail-closed schema validation
// ---------------------------------------------------------------------------

const HEX64 = /^[0-9a-f]{64}$/;
const WORKLOAD_KINDS: readonly WorkloadKind[] = [
  "rebuild",
  "analysis",
  "equivalence-replay",
  "quickjs-cache",
  "real-corpus-loader",
  "cfa-analysis",
  "investigate-bundle",
];
const CORPUS_KINDS: readonly CorpusKind[] = ["synthetic", "real"];
const EXPERIMENT_NAMES: readonly ExperimentName[] = [
  "read-only-corpus-cache",
  "bounded-corpus-concurrency",
  "controlled-snapshot-reuse",
  "controlled-runtime-reuse",
];
const CAPABILITY_STATES: readonly CapabilityState[] = [
  "eligible-for-default-review",
  "keep-opt-in",
  "rejected",
  "inconclusive",
  "not-measured",
];
const GATE_STATUSES: readonly GateStatus[] = ["pass", "fail", "inconclusive"];
const WORKLOAD_STATUSES: readonly WorkloadStatus[] = [
  "verified",
  "reverted",
  "unverified",
  "equivalent",
  "different",
  "unstable",
  "complete",
  "incomplete",
  "error",
  "inconclusive",
  "n/a",
];
const CORRECTNESS_STATUSES: readonly CorrectnessStatus[] = [
  "correct",
  "incorrect",
  "inconclusive",
  "n/a",
];
const TRUNCATION_STATUSES: readonly TruncationStatus[] = [
  "none",
  "truncated",
  "inconclusive",
  "n/a",
];
const REFUSAL_STATUSES: readonly RefusalStatus[] = [
  "none",
  "present",
  "inconclusive",
  "n/a",
];
const EVIDENCE_STATUSES: readonly EvidenceStatus[] = [
  "complete",
  "incomplete",
  "inconclusive",
  "n/a",
];
const RSS_SCOPES: readonly RssScope[] = [
  "process-cumulative",
  "child-process",
  "n/a",
];

function validationError(label: string, message: string): never {
  throw new TypeError(`performance report ${label}: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, label: string) {
  if (!isRecord(value)) {
    validationError(label, "must be an object");
  }

  return value;
}

function requireKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string
) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      validationError(label, `unknown field ${key}`);
    }
  }
}

function requireExactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string
) {
  requireKeys(value, allowed, label);

  for (const key of allowed) {
    if (!Object.hasOwn(value, key)) {
      validationError(label, `missing field ${key}`);
    }
  }
}

function requireString(value: unknown, label: string) {
  if (typeof value !== "string" || value.length === 0) {
    validationError(label, "must be a non-empty string");
  }

  return value;
}

function requireInteger(
  value: unknown,
  label: string,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER
) {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    validationError(label, `must be an integer in [${minimum}, ${maximum}]`);
  }

  return value;
}

function requireFiniteNumber(value: unknown, label: string) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    validationError(label, "must be a finite number");
  }

  return value;
}

function requireBoolean(value: unknown, label: string) {
  if (typeof value !== "boolean") {
    validationError(label, "must be a boolean");
  }

  return value;
}

function assertEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string
): asserts value is T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    validationError(
      label,
      `must be one of ${allowed.join(", ")} (got ${JSON.stringify(value)})`
    );
  }
}

function assertMetric(
  value: unknown,
  label: string,
  options: { integer?: boolean } = {}
): asserts value is MetricValue {
  if (value === MISSING_NA || value === MISSING_INCONCLUSIVE) {
    return;
  }

  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    validationError(
      label,
      'must be a finite non-negative number, "n/a", or "inconclusive"'
    );
  }

  if (options.integer === true && !Number.isSafeInteger(value)) {
    validationError(label, "must be a non-negative safe integer");
  }
}

function assertHexOrMissing(value: unknown, label: string) {
  if (value === MISSING_NA || value === MISSING_INCONCLUSIVE) {
    return;
  }

  if (typeof value !== "string" || !HEX64.test(value)) {
    validationError(
      label,
      "must be 64 lowercase hex characters or a missing marker"
    );
  }
}

function assertStringArray(value: unknown, label: string) {
  if (!Array.isArray(value)) {
    validationError(label, "must be an array of strings");
  }

  for (const [index, entry] of value.entries()) {
    if (typeof entry !== "string") {
      validationError(`${label}[${index}]`, "must be a string");
    }
  }
}

function isJsonValue(value: unknown): boolean {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return true;
  }

  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }

  if (isRecord(value)) {
    return Object.values(value).every(isJsonValue);
  }

  return false;
}

export function validateEnvironmentIdentity(
  value: unknown,
  label = "environment"
): EnvironmentIdentity {
  const record = requireRecord(value, label);

  requireExactKeys(record, ["machine", "node", "heap"], label);
  const machine = requireRecord(record.machine, `${label}.machine`);
  requireExactKeys(
    machine,
    [
      "platform",
      "arch",
      "osRelease",
      "cpuModel",
      "cpuCount",
      "totalMemoryBytes",
    ],
    `${label}.machine`
  );
  requireString(machine.platform, `${label}.machine.platform`);
  requireString(machine.arch, `${label}.machine.arch`);
  requireString(machine.osRelease, `${label}.machine.osRelease`);
  requireString(machine.cpuModel, `${label}.machine.cpuModel`);
  requireInteger(machine.cpuCount, `${label}.machine.cpuCount`, 1);
  requireInteger(
    machine.totalMemoryBytes,
    `${label}.machine.totalMemoryBytes`,
    1
  );

  const node = requireRecord(record.node, `${label}.node`);
  requireExactKeys(node, ["version", "v8"], `${label}.node`);
  requireString(node.version, `${label}.node.version`);
  requireString(node.v8, `${label}.node.v8`);

  const heap = requireRecord(record.heap, `${label}.heap`);
  requireExactKeys(
    heap,
    ["heapSizeLimitBytes", "execArgv", "nodeOptions"],
    `${label}.heap`
  );
  requireInteger(
    heap.heapSizeLimitBytes,
    `${label}.heap.heapSizeLimitBytes`,
    1
  );
  assertStringArray(heap.execArgv, `${label}.heap.execArgv`);
  requireString(heap.nodeOptions, `${label}.heap.nodeOptions`);

  // SAFETY: field-by-field validation above established the declared shape.
  return record as unknown as EnvironmentIdentity;
}

function assertLatency(value: unknown, label: string) {
  const record = requireRecord(value, label);
  requireExactKeys(
    record,
    ["unit", "samples", "p50", "p95", "min", "max"],
    label
  );
  if (record.unit !== "ms") {
    validationError(`${label}.unit`, "must be ms");
  }
  const samples = requireInteger(record.samples, `${label}.samples`, 0);
  for (const field of ["p50", "p95", "min", "max"] as const) {
    assertMetric(record[field], `${label}.${field}`);
  }

  if (samples === 0) {
    for (const field of ["p50", "p95", "min", "max"] as const) {
      if (typeof record[field] === "number") {
        validationError(
          `${label}.${field}`,
          "must not be numeric when no samples were recorded"
        );
      }
    }
    return;
  }

  const min = record.min;
  const max = record.max;
  const p50 = record.p50;
  const p95 = record.p95;

  if (typeof min === "number" && typeof max === "number" && min > max) {
    validationError(label, "min must not exceed max");
  }

  if (typeof p50 === "number" && typeof p95 === "number" && p50 > p95) {
    validationError(label, "p50 must not exceed p95");
  }
}

function assertThroughput(value: unknown, label: string) {
  if (value === MISSING_NA) {
    return;
  }

  const record = requireRecord(value, label);
  requireExactKeys(record, ["unit", "value"], label);
  if (record.unit !== "bytes/s" && record.unit !== "items/s") {
    validationError(`${label}.unit`, "must be bytes/s or items/s");
  }
  assertMetric(record.value, `${label}.value`);
}

function assertCounterMetric(value: unknown, label: string) {
  assertMetric(value, label, { integer: true });
}

function assertCounters(value: unknown, label: string) {
  const record = requireRecord(value, label);
  requireExactKeys(
    record,
    ["parse", "pass", "round", "hits", "evictions"],
    label
  );
  for (const field of ["parse", "pass", "round", "hits", "evictions"]) {
    assertCounterMetric(record[field], `${label}.${field}`);
  }
}

function assertResource(value: unknown, label: string) {
  const record = requireRecord(value, label);
  requireExactKeys(
    record,
    ["peakRssKb", "rssScope", "timeout", "wallMs", "throughput"],
    label
  );
  assertMetric(record.peakRssKb, `${label}.peakRssKb`);
  assertEnum(record.rssScope, RSS_SCOPES, `${label}.rssScope`);

  if (
    typeof record.timeout !== "boolean" &&
    record.timeout !== MISSING_NA &&
    record.timeout !== MISSING_INCONCLUSIVE
  ) {
    validationError(
      `${label}.timeout`,
      'must be boolean, "n/a", or "inconclusive"'
    );
  }

  assertMetric(record.wallMs, `${label}.wallMs`);
  assertThroughput(record.throughput, `${label}.throughput`);
}

function assertOutputSize(value: unknown, label: string) {
  const record = requireRecord(value, label);
  requireExactKeys(record, ["inputBytes", "outputBytes", "ratio"], label);
  assertMetric(record.inputBytes, `${label}.inputBytes`, { integer: true });
  assertMetric(record.outputBytes, `${label}.outputBytes`, { integer: true });
  assertMetric(record.ratio, `${label}.ratio`);
}

function assertRefusals(value: unknown, label: string) {
  const record = requireRecord(value, label);
  requireExactKeys(record, ["status", "count", "codes"], label);
  assertEnum(record.status, REFUSAL_STATUSES, `${label}.status`);
  assertCounterMetric(record.count, `${label}.count`);
  assertStringArray(record.codes, `${label}.codes`);

  if (record.status === "none") {
    if (record.count !== 0) {
      validationError(`${label}.count`, "must be 0 when status is none");
    }
    if ((record.codes as string[]).length > 0) {
      validationError(`${label}.codes`, "must be empty when status is none");
    }
  }

  if (record.status === "present") {
    if (typeof record.count !== "number" || record.count < 1) {
      validationError(
        `${label}.count`,
        "must be a positive integer when status is present"
      );
    }
  }

  if (record.status === "n/a" && typeof record.count === "number") {
    validationError(`${label}.count`, "must be missing when status is n/a");
  }
}

function assertEvidence(value: unknown, label: string) {
  const record = requireRecord(value, label);
  requireExactKeys(
    record,
    ["status", "complete", "truncated", "missing"],
    label
  );
  assertEnum(record.status, EVIDENCE_STATUSES, `${label}.status`);
  if (
    typeof record.complete !== "boolean" &&
    record.complete !== MISSING_NA &&
    record.complete !== MISSING_INCONCLUSIVE
  ) {
    validationError(
      `${label}.complete`,
      'must be boolean, "n/a", or "inconclusive"'
    );
  }
  assertEnum(record.truncated, TRUNCATION_STATUSES, `${label}.truncated`);
  assertStringArray(record.missing, `${label}.missing`);

  if (record.status === "complete") {
    if (record.complete !== true) {
      validationError(`${label}.complete`, "must be true when complete");
    }
    if (record.truncated !== "none") {
      validationError(`${label}.truncated`, "must be none when complete");
    }
    if ((record.missing as string[]).length > 0) {
      validationError(`${label}.missing`, "must be empty when complete");
    }
  }

  if (record.status === "incomplete") {
    if (record.complete !== false) {
      validationError(
        `${label}.complete`,
        "must be false when evidence status is incomplete"
      );
    }
    const hasIndicator =
      record.truncated === "truncated" ||
      (record.missing as string[]).length > 0;
    if (!hasIndicator) {
      validationError(
        label,
        "incomplete evidence must record a missing reason"
      );
    }
  }

  if (record.status === "inconclusive") {
    if (
      record.complete !== MISSING_INCONCLUSIVE &&
      record.complete !== MISSING_NA
    ) {
      validationError(
        `${label}.complete`,
        'must be "inconclusive" or "n/a" when evidence status is inconclusive'
      );
    }
    if (
      record.truncated !== MISSING_INCONCLUSIVE &&
      record.truncated !== MISSING_NA
    ) {
      validationError(
        `${label}.truncated`,
        'must be "inconclusive" or "n/a" when evidence status is inconclusive'
      );
    }
    if ((record.missing as string[]).length === 0) {
      validationError(
        `${label}.missing`,
        "inconclusive evidence must record a missing reason"
      );
    }
  }
}

function assertDeterminismRun(value: unknown, label: string) {
  const record = requireRecord(value, label);
  requireExactKeys(
    record,
    ["outputHash", "auditHash", "status", "decisionOrderHash"],
    label
  );
  assertHexOrMissing(record.outputHash, `${label}.outputHash`);
  assertHexOrMissing(record.auditHash, `${label}.auditHash`);
  assertEnum(record.status, WORKLOAD_STATUSES, `${label}.status`);
  assertHexOrMissing(record.decisionOrderHash, `${label}.decisionOrderHash`);
}

function runComplete(run: DeterminismRun) {
  return (
    isHex64(run.outputHash) &&
    isHex64(run.auditHash) &&
    isHex64(run.decisionOrderHash) &&
    run.status !== "inconclusive" &&
    run.status !== "n/a"
  );
}

function assertDeterminism(
  value: unknown,
  label: string,
  expectedRepeat: number
) {
  const record = requireRecord(value, label);
  requireExactKeys(record, ["repeat", "identical", "runs"], label);
  const repeat = requireInteger(record.repeat, `${label}.repeat`, 1, 1000);
  if (repeat !== expectedRepeat) {
    validationError(
      `${label}.repeat`,
      `must equal config repeat (${expectedRepeat})`
    );
  }
  if (
    typeof record.identical !== "boolean" &&
    record.identical !== MISSING_NA &&
    record.identical !== MISSING_INCONCLUSIVE
  ) {
    validationError(
      `${label}.identical`,
      'must be boolean, "n/a", or "inconclusive"'
    );
  }
  if (!Array.isArray(record.runs) || record.runs.length !== repeat) {
    validationError(`${label}.runs`, `must contain ${repeat} recorded runs`);
  }
  for (const [index, run] of record.runs.entries()) {
    assertDeterminismRun(run, `${label}.runs[${index}]`);
  }
  const runs = record.runs as DeterminismRun[];
  const allComplete = runs.every(runComplete);
  const serialized = runs.map((run) =>
    stableStringify({
      outputHash: run.outputHash,
      auditHash: run.auditHash,
      status: run.status,
      decisionOrderHash: run.decisionOrderHash,
    })
  );
  const allEqual = serialized.every((entry) => entry === serialized[0]);

  if (allComplete) {
    if (typeof record.identical !== "boolean") {
      validationError(
        `${label}.identical`,
        "must be boolean when all runs are complete"
      );
    }
    if (record.identical !== allEqual) {
      validationError(
        `${label}.identical`,
        "must match the recorded run hashes / status / decision order"
      );
    }
    return;
  }

  if (record.identical === true) {
    validationError(
      `${label}.identical`,
      "cannot be true when runs contain missing hash or status"
    );
  }

  if (!allEqual) {
    if (record.identical !== false) {
      validationError(
        `${label}.identical`,
        "must be false when recorded runs differ"
      );
    }
    return;
  }

  if (record.identical !== MISSING_INCONCLUSIVE) {
    validationError(
      `${label}.identical`,
      'must be "inconclusive" when incomplete runs are identical'
    );
  }
}

function assertWorkloadRecord(
  value: unknown,
  label: string,
  corpus: CorpusKind,
  expectedRepeat: number
) {
  const record = requireRecord(value, label);
  requireExactKeys(
    record,
    [
      "workload",
      "corpus",
      "label",
      "inputHash",
      "error",
      "notes",
      "counters",
      "latency",
      "memory",
      "outputSize",
      "correctness",
      "refusals",
      "evidence",
      "determinism",
    ],
    label
  );
  assertEnum(record.workload, WORKLOAD_KINDS, `${label}.workload`);
  assertEnum(record.corpus, CORPUS_KINDS, `${label}.corpus`);
  if (record.corpus !== corpus) {
    validationError(`${label}.corpus`, `must match section ${corpus}`);
  }
  requireString(record.label, `${label}.label`);
  if (typeof record.inputHash !== "string" || !HEX64.test(record.inputHash)) {
    validationError(
      `${label}.inputHash`,
      "must be 64 lowercase hex characters"
    );
  }
  if (record.error !== MISSING_NA && typeof record.error !== "string") {
    validationError(`${label}.error`, 'must be a string or "n/a"');
  }
  assertStringArray(record.notes, `${label}.notes`);
  assertCounters(record.counters, `${label}.counters`);
  assertLatency(record.latency, `${label}.latency`);
  assertResource(record.memory, `${label}.memory`);
  assertOutputSize(record.outputSize, `${label}.outputSize`);
  assertEnum(record.correctness, CORRECTNESS_STATUSES, `${label}.correctness`);
  assertRefusals(record.refusals, `${label}.refusals`);
  assertEvidence(record.evidence, `${label}.evidence`);
  assertDeterminism(record.determinism, `${label}.determinism`, expectedRepeat);

  const memory = record.memory as ResourceSummary;
  const evidence = record.evidence as EvidenceSummary;

  if (memory.timeout === true && evidence.status === "complete") {
    validationError(label, "timeout cannot be reported as complete evidence");
  }

  if (evidence.truncated === "truncated" && evidence.status !== "incomplete") {
    validationError(
      `${label}.evidence.status`,
      "truncated evidence must be marked incomplete"
    );
  }

  if (memory.timeout === true || evidence.truncated === "truncated") {
    const latency = record.latency as LatencySummary;

    if (latency.samples > 0) {
      for (const field of ["p50", "p95", "min", "max"] as const) {
        if (latency[field] !== MISSING_INCONCLUSIVE) {
          validationError(
            `${label}.latency.${field}`,
            'must be "inconclusive" when timeout or truncation is known'
          );
        }
      }
    }
  }

  if (record.error !== MISSING_NA) {
    if (record.correctness === "correct") {
      validationError(
        `${label}.correctness`,
        "an errored workload cannot be marked correct"
      );
    }
    if (evidence.status === "complete") {
      validationError(
        `${label}.evidence.status`,
        "an errored workload cannot be marked complete"
      );
    }
  }
}

function assertGateCheckValue(value: unknown, label: string) {
  const record = requireRecord(value, label);
  requireKeys(record, ["id", "status", "message", "evidence"], label);
  for (const field of ["id", "status", "message"]) {
    if (!Object.hasOwn(record, field)) {
      validationError(label, `missing field ${field}`);
    }
  }
  requireString(record.id, `${label}.id`);
  assertEnum(record.status, GATE_STATUSES, `${label}.status`);
  requireString(record.message, `${label}.message`);
  if (Object.hasOwn(record, "evidence") && !isJsonValue(record.evidence)) {
    validationError(`${label}.evidence`, "must be JSON-serializable");
  }
}

function assertGateSummary(value: unknown, label: string) {
  const record = requireRecord(value, label);
  requireExactKeys(record, ["status", "checks"], label);
  assertEnum(record.status, GATE_STATUSES, `${label}.status`);
  if (!Array.isArray(record.checks) || record.checks.length === 0) {
    validationError(`${label}.checks`, "must be a non-empty array");
  }
  for (const [index, entry] of record.checks.entries()) {
    assertGateCheckValue(entry, `${label}.checks[${index}]`);
  }
  const checks = record.checks as GateCheck[];
  const computed = gateStatusFromChecks(checks);
  if (record.status !== computed) {
    validationError(
      `${label}.status`,
      `must equal worst-case check status ${computed}`
    );
  }
}

function assertThresholds(value: unknown, label: string) {
  const record = requireRecord(value, label);
  requireExactKeys(record, ["maxP95Ratio", "maxRssRatio"], label);
  const p95 = requireFiniteNumber(record.maxP95Ratio, `${label}.maxP95Ratio`);
  const rss = requireFiniteNumber(record.maxRssRatio, `${label}.maxRssRatio`);
  if (p95 <= 0 || rss <= 0) {
    validationError(label, "threshold ratios must be positive");
  }
}

function assertCapability(
  value: unknown,
  label: string,
  environmentHash: string,
  optIn: readonly CapabilityId[]
) {
  const record = requireRecord(value, label);
  requireExactKeys(
    record,
    [
      "capability",
      "state",
      "defaultEligible",
      "environmentHash",
      "thresholds",
      "checks",
      "reason",
    ],
    label
  );
  assertEnum(record.capability, CAPABILITY_IDS, `${label}.capability`);
  assertEnum(record.state, CAPABILITY_STATES, `${label}.state`);
  requireBoolean(record.defaultEligible, `${label}.defaultEligible`);
  if (record.environmentHash !== environmentHash) {
    validationError(
      `${label}.environmentHash`,
      "must match the report environment identity hash"
    );
  }
  assertThresholds(record.thresholds, `${label}.thresholds`);
  if (!Array.isArray(record.checks) || record.checks.length === 0) {
    validationError(`${label}.checks`, "must be a non-empty array");
  }
  for (const [index, entry] of record.checks.entries()) {
    assertGateCheckValue(entry, `${label}.checks[${index}]`);
  }
  requireString(record.reason, `${label}.reason`);

  const checks = record.checks as GateCheck[];
  const status = gateStatusFromChecks(checks);
  const capability = record.capability as CapabilityId;
  const explicitlyOptedIn = optIn.includes(capability);

  if (!explicitlyOptedIn) {
    if (record.state !== "not-measured" || record.defaultEligible !== false) {
      validationError(
        label,
        "capability not listed in config.optIn must remain not-measured and defaultEligible=false"
      );
    }
    return;
  }

  if (record.state === "eligible-for-default-review") {
    if (record.defaultEligible !== true || status !== "pass") {
      validationError(
        label,
        "eligible-for-default-review requires defaultEligible=true and all checks pass"
      );
    }
    const seen = new Set<string>();

    for (const entry of checks) {
      if (seen.has(entry.id)) {
        validationError(
          `${label}.checks`,
          `duplicate check id ${JSON.stringify(entry.id)}`
        );
      }
      seen.add(entry.id);
    }

    for (const required of REQUIRED_CAPABILITY_CHECK_IDS) {
      if (!seen.has(required)) {
        validationError(
          `${label}.checks`,
          `eligible-for-default-review requires check ${required}`
        );
      }
    }
  } else {
    if (record.defaultEligible !== false) {
      validationError(
        `${label}.defaultEligible`,
        "must be false unless state is eligible-for-default-review"
      );
    }
    if (record.state === "rejected" && status !== "fail") {
      validationError(`${label}.state`, "rejected requires a failing check");
    }
    if (record.state === "inconclusive" && status !== "inconclusive") {
      validationError(
        `${label}.state`,
        "inconclusive requires inconclusive checks and no failing check"
      );
    }
  }
}

function assertExperiment(value: unknown, label: string) {
  const record = requireRecord(value, label);
  requireExactKeys(
    record,
    [
      "name",
      "corpus",
      "status",
      "identityPreserved",
      "baselineOutputHash",
      "candidateOutputHash",
      "baselineAuditHash",
      "candidateAuditHash",
      "baselineDecisionOrderHash",
      "candidateDecisionOrderHash",
      "baselineStatus",
      "candidateStatus",
      "orderPreserved",
      "concurrency",
      "cache",
      "latency",
      "notes",
    ],
    label
  );
  assertEnum(record.name, EXPERIMENT_NAMES, `${label}.name`);
  assertEnum(record.corpus, CORPUS_KINDS, `${label}.corpus`);
  assertEnum(record.status, GATE_STATUSES, `${label}.status`);
  assertEnum(
    record.baselineStatus,
    WORKLOAD_STATUSES,
    `${label}.baselineStatus`
  );
  assertEnum(
    record.candidateStatus,
    WORKLOAD_STATUSES,
    `${label}.candidateStatus`
  );
  for (const field of ["identityPreserved", "orderPreserved"] as const) {
    const fieldValue = record[field];
    if (
      typeof fieldValue !== "boolean" &&
      fieldValue !== MISSING_NA &&
      fieldValue !== MISSING_INCONCLUSIVE
    ) {
      validationError(
        `${label}.${field}`,
        'must be boolean, "n/a", or "inconclusive"'
      );
    }
  }
  assertHexOrMissing(record.baselineOutputHash, `${label}.baselineOutputHash`);
  assertHexOrMissing(
    record.candidateOutputHash,
    `${label}.candidateOutputHash`
  );
  assertHexOrMissing(record.baselineAuditHash, `${label}.baselineAuditHash`);
  assertHexOrMissing(record.candidateAuditHash, `${label}.candidateAuditHash`);
  assertHexOrMissing(
    record.baselineDecisionOrderHash,
    `${label}.baselineDecisionOrderHash`
  );
  assertHexOrMissing(
    record.candidateDecisionOrderHash,
    `${label}.candidateDecisionOrderHash`
  );
  assertCounterMetric(record.concurrency, `${label}.concurrency`);

  const cache = requireRecord(record.cache, `${label}.cache`);
  requireExactKeys(cache, ["hits", "misses", "evictions"], `${label}.cache`);
  assertCounterMetric(cache.hits, `${label}.cache.hits`);
  assertCounterMetric(cache.misses, `${label}.cache.misses`);
  assertCounterMetric(cache.evictions, `${label}.cache.evictions`);

  const latency = requireRecord(record.latency, `${label}.latency`);
  requireExactKeys(latency, ["baseline", "candidate"], `${label}.latency`);
  assertLatency(latency.baseline, `${label}.latency.baseline`);
  assertLatency(latency.candidate, `${label}.latency.candidate`);
  assertStringArray(record.notes, `${label}.notes`);

  if (record.identityPreserved === true) {
    if (
      !isHex64(record.baselineOutputHash) ||
      !isHex64(record.candidateOutputHash) ||
      record.baselineOutputHash !== record.candidateOutputHash ||
      !isHex64(record.baselineAuditHash) ||
      !isHex64(record.candidateAuditHash) ||
      record.baselineAuditHash !== record.candidateAuditHash ||
      record.baselineStatus !== record.candidateStatus ||
      record.baselineStatus === "inconclusive" ||
      record.baselineStatus === "n/a"
    ) {
      validationError(
        label,
        "identityPreserved=true requires equal non-missing output/audit hashes and matching status"
      );
    }
  }

  if (record.orderPreserved === true) {
    if (
      !isHex64(record.baselineDecisionOrderHash) ||
      !isHex64(record.candidateDecisionOrderHash) ||
      record.baselineDecisionOrderHash !== record.candidateDecisionOrderHash
    ) {
      validationError(
        label,
        "orderPreserved=true requires equal non-missing decision order hashes"
      );
    }
  }

  if (record.status === "pass") {
    if (
      record.identityPreserved !== true ||
      record.orderPreserved !== true ||
      !isHex64(record.baselineOutputHash) ||
      !isHex64(record.candidateOutputHash) ||
      !isHex64(record.baselineAuditHash) ||
      !isHex64(record.candidateAuditHash) ||
      !isHex64(record.baselineDecisionOrderHash) ||
      !isHex64(record.candidateDecisionOrderHash) ||
      record.baselineStatus !== "complete" ||
      record.candidateStatus !== "complete"
    ) {
      validationError(
        label,
        "pass requires identity/order equality across complete output, audit, status and decision order evidence"
      );
    }
  }
}

function assertConfig(value: unknown) {
  const record = requireRecord(value, "config");
  requireExactKeys(
    record,
    [
      "mode",
      "repeat",
      "corpora",
      "corpusLimit",
      "concurrency",
      "optIn",
      "timeoutMs",
      "maxOldSpaceMb",
      "rssBudgetKb",
    ],
    "config"
  );
  assertEnum(record.mode, ["fast", "heavy"] as const, "config.mode");
  requireInteger(record.repeat, "config.repeat", 2, 1000);

  if (!Array.isArray(record.corpora) || record.corpora.length === 0) {
    validationError("config.corpora", "must be a non-empty array");
  }
  for (const [index, entry] of record.corpora.entries()) {
    assertEnum(entry, CORPUS_KINDS, `config.corpora[${index}]`);
  }
  if (new Set(record.corpora).size !== record.corpora.length) {
    validationError("config.corpora", "must not contain duplicates");
  }

  if (record.corpusLimit !== MISSING_NA) {
    requireInteger(record.corpusLimit, "config.corpusLimit", 1);
  }

  requireInteger(record.concurrency, "config.concurrency", 1, 1_000_000);
  if (!Array.isArray(record.optIn)) {
    validationError("config.optIn", "must be an array");
  }
  for (const [index, entry] of record.optIn.entries()) {
    if (typeof entry !== "string" || !isCapabilityId(entry)) {
      validationError(
        `config.optIn[${index}]`,
        "must be one of opFacts, cut3, cfgFrontier"
      );
    }
  }
  if (new Set(record.optIn).size !== record.optIn.length) {
    validationError("config.optIn", "must not contain duplicates");
  }
  requireInteger(record.timeoutMs, "config.timeoutMs", 1, 86_400_000);
  requireInteger(record.maxOldSpaceMb, "config.maxOldSpaceMb", 1, 1_048_576);
  if (record.rssBudgetKb !== MISSING_NA) {
    const rssBudgetKb = requireFiniteNumber(
      record.rssBudgetKb,
      "config.rssBudgetKb"
    );
    if (rssBudgetKb <= 0) {
      validationError("config.rssBudgetKb", "must be a positive number");
    }
  }
}

function assertJsonReportValue(value: unknown, label: string) {
  if (!isJsonValue(value)) {
    validationError(label, "contains non-JSON value");
  }
}

/**
 * 失败关闭校验报告：严格字段、身份哈希、确定性证据与门禁一致性。
 * 任何篡改、未知字段、缺失身份或用平均值掩盖退化都会抛错。
 */
export function validatePerformanceReport(value: unknown): PerformanceReport {
  const record = requireRecord(value, "root");

  requireExactKeys(
    record,
    [
      "schemaVersion",
      "engine",
      "mode",
      "generatedAt",
      "environment",
      "environmentHash",
      "config",
      "configHash",
      "corpus",
      "experiments",
      "gates",
      "capabilities",
      "reportHash",
      "status",
    ],
    "root"
  );

  assertJsonReportValue(record, "root");

  if (record.schemaVersion !== PERF_REPORT_SCHEMA_VERSION) {
    validationError("schemaVersion", "must be 1");
  }
  if (record.engine !== PERF_REPORT_ENGINE) {
    validationError("engine", `must be ${PERF_REPORT_ENGINE}`);
  }
  assertEnum(record.mode, ["fast", "heavy"] as const, "mode");
  const generatedAt = requireString(record.generatedAt, "generatedAt");
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(generatedAt) ||
    Number.isNaN(Date.parse(generatedAt))
  ) {
    validationError("generatedAt", "must be an ISO-8601 UTC timestamp");
  }

  const environment = validateEnvironmentIdentity(record.environment);
  if (typeof record.environmentHash !== "string") {
    validationError("environmentHash", "must be 64 lowercase hex characters");
  }
  if (!HEX64.test(record.environmentHash)) {
    validationError("environmentHash", "must be 64 lowercase hex characters");
  }
  if (record.environmentHash !== environmentIdentityHash(environment)) {
    validationError(
      "environmentHash",
      "does not match environment machine/Node/heap identity"
    );
  }

  assertConfig(record.config);
  const config = record.config as unknown as PerfRunConfig;
  if (config.mode !== record.mode) {
    validationError("mode", "must match config.mode");
  }
  if (
    typeof record.configHash !== "string" ||
    !HEX64.test(record.configHash) ||
    record.configHash !== hashJson(config)
  ) {
    validationError("configHash", "does not match config");
  }

  const corpus = requireRecord(record.corpus, "corpus");
  requireExactKeys(corpus, ["synthetic", "real"], "corpus");
  for (const kind of CORPUS_KINDS) {
    if (!Array.isArray(corpus[kind])) {
      validationError(`corpus.${kind}`, "must be an array");
    }
    for (const [index, entry] of corpus[kind].entries()) {
      assertWorkloadRecord(
        entry,
        `corpus.${kind}[${index}]`,
        kind,
        config.repeat
      );
    }
    if (config.corpora.includes(kind) && corpus[kind].length === 0) {
      validationError(
        `corpus.${kind}`,
        "requested corpus section must contain at least one measurement"
      );
    }
    if (!config.corpora.includes(kind) && corpus[kind].length > 0) {
      validationError(
        `corpus.${kind}`,
        "must be empty when the corpus was not requested"
      );
    }
  }

  if (!Array.isArray(record.experiments)) {
    validationError("experiments", "must be an array");
  }
  for (const [index, entry] of record.experiments.entries()) {
    assertExperiment(entry, `experiments[${index}]`);
  }

  const gates = requireRecord(record.gates, "gates");
  requireExactKeys(
    gates,
    [
      "semanticCorrectness",
      "determinism",
      "evidenceCompleteness",
      "resourceDegradation",
      "overall",
    ],
    "gates"
  );
  for (const field of [
    "semanticCorrectness",
    "determinism",
    "evidenceCompleteness",
    "resourceDegradation",
    "overall",
  ] as const) {
    assertGateSummary(gates[field], `gates.${field}`);
  }
  const semantic = gates.semanticCorrectness as GateSummary;
  const determinism = gates.determinism as GateSummary;
  const completeness = gates.evidenceCompleteness as GateSummary;
  const degradation = gates.resourceDegradation as GateSummary;
  const overall = gates.overall as GateSummary;
  const worstGate = gateStatusFromChecks([
    check("semanticCorrectness", semantic.status, "semantic"),
    check("determinism", determinism.status, "determinism"),
    check("evidenceCompleteness", completeness.status, "completeness"),
    check("resourceDegradation", degradation.status, "degradation"),
  ]);
  if (overall.status !== worstGate) {
    validationError(
      "gates.overall.status",
      `must equal worst-case gate status ${worstGate}`
    );
  }

  if (!Array.isArray(record.capabilities)) {
    validationError("capabilities", "must be an array");
  }
  const seenCapabilities = new Set<string>();
  for (const [index, entry] of record.capabilities.entries()) {
    assertCapability(
      entry,
      `capabilities[${index}]`,
      record.environmentHash,
      config.optIn
    );
    const capability = (entry as Record<string, unknown>).capability;
    if (typeof capability === "string") {
      if (seenCapabilities.has(capability)) {
        validationError(
          `capabilities[${index}].capability`,
          "duplicate capability decision"
        );
      }
      seenCapabilities.add(capability);
    }
  }
  for (const id of CAPABILITY_IDS) {
    if (!seenCapabilities.has(id)) {
      validationError("capabilities", `missing capability decision ${id}`);
    }
  }
  const capabilities = record.capabilities as CapabilityDecision[];

  if (
    typeof record.status !== "string" ||
    !GATE_STATUSES.includes(record.status as GateStatus)
  ) {
    validationError("status", "must be pass, fail, or inconclusive");
  }
  if (record.status !== overall.status) {
    validationError("status", "must equal gates.overall.status");
  }

  const records = [
    ...(corpus.synthetic as WorkloadRecord[]),
    ...(corpus.real as WorkloadRecord[]),
  ];
  const experiments = record.experiments as ExperimentRecord[];
  const capabilityById = new Map(
    capabilities.map((entry) => [entry.capability, entry])
  );
  const semanticCheck = (entry: WorkloadRecord) =>
    entry.correctness === "correct"
      ? "pass"
      : entry.correctness === "incorrect"
        ? "fail"
        : "inconclusive";
  const evidenceCheck = (entry: WorkloadRecord) =>
    entry.evidence.status === "complete"
      ? "pass"
      : entry.evidence.status === "incomplete"
        ? "fail"
        : "inconclusive";
  const timeoutCheck = (entry: WorkloadRecord) =>
    entry.memory.timeout === false
      ? "pass"
      : entry.memory.timeout === true
        ? "fail"
        : "inconclusive";
  const truncationCheck = (entry: WorkloadRecord) =>
    entry.evidence.truncated === "none"
      ? "pass"
      : entry.evidence.truncated === "truncated"
        ? "fail"
        : "inconclusive";
  const rssBudgetCheck = (entry: WorkloadRecord) => {
    if (config.rssBudgetKb === MISSING_NA) {
      return null;
    }

    if (typeof entry.memory.peakRssKb !== "number") {
      return "inconclusive" as const;
    }

    return entry.memory.peakRssKb <= config.rssBudgetKb
      ? ("pass" as const)
      : ("fail" as const);
  };
  const capabilityGateItems = config.optIn.flatMap((id) => {
    const decision = capabilityById.get(id);

    if (!decision) {
      return [];
    }

    const stateStatus: GateStatus =
      decision.state === "eligible-for-default-review"
        ? "pass"
        : decision.state === "rejected"
          ? "fail"
          : "inconclusive";

    return [
      { category: "evidence" as const, status: stateStatus },
      ...decision.checks.map((entry) => {
        const category =
          entry.id === "semantic-correctness"
            ? ("semantic" as const)
            : entry.id === "determinism" || entry.id === "determinism-evidence"
              ? ("determinism" as const)
              : entry.id === "evidence-completeness" ||
                  entry.id === "refusals" ||
                  entry.id === "environment-identity"
                ? ("evidence" as const)
                : ("resource" as const);

        return { category, status: entry.status };
      }),
    ];
  });
  const capabilityChecksFor = (category: string) =>
    capabilityGateItems
      .filter((item) => item.category === category)
      .map((item, index) =>
        check(`capability-${category}-${index}`, item.status, category)
      );
  const semanticWorst = gateStatusFromChecks([
    ...records.map((entry, index) =>
      check(`record-${index}-semantic`, semanticCheck(entry), "semantic")
    ),
    ...capabilityChecksFor("semantic"),
  ]);
  if (semantic.status !== semanticWorst) {
    validationError(
      "gates.semanticCorrectness.status",
      `must match workload correctness worst case ${semanticWorst}`
    );
  }
  const determinismWorst = gateStatusFromChecks([
    ...records.map((entry, index) =>
      check(
        `record-${index}-determinism`,
        entry.determinism.identical === true
          ? "pass"
          : entry.determinism.identical === false
            ? "fail"
            : "inconclusive",
        "determinism"
      )
    ),
    ...experiments.flatMap((entry, index) => [
      check(
        `experiment-${index}-identity`,
        entry.identityPreserved === true
          ? "pass"
          : entry.identityPreserved === false
            ? "fail"
            : "inconclusive",
        "identity"
      ),
      check(
        `experiment-${index}-order`,
        entry.orderPreserved === true
          ? "pass"
          : entry.orderPreserved === false
            ? "fail"
            : "inconclusive",
        "order"
      ),
    ]),
    ...capabilityChecksFor("determinism"),
  ]);
  if (determinism.status !== determinismWorst) {
    validationError(
      "gates.determinism.status",
      `must match determinism evidence worst case ${determinismWorst}`
    );
  }
  const completenessWorst = gateStatusFromChecks([
    ...records.map((entry, index) =>
      check(`record-${index}-evidence`, evidenceCheck(entry), "evidence")
    ),
    ...experiments.map((entry, index) =>
      check(
        `experiment-${index}-status`,
        entry.status === "pass"
          ? "pass"
          : entry.status === "fail"
            ? "fail"
            : "inconclusive",
        "experiment status"
      )
    ),
    ...capabilityChecksFor("evidence"),
  ]);
  if (completeness.status !== completenessWorst) {
    validationError(
      "gates.evidenceCompleteness.status",
      `must match evidence completeness worst case ${completenessWorst}`
    );
  }
  const resourceWorst = gateStatusFromChecks([
    ...records.flatMap((entry, index) => {
      const budget = rssBudgetCheck(entry);

      return [
        check(`record-${index}-timeout`, timeoutCheck(entry), "timeout"),
        check(
          `record-${index}-truncation`,
          truncationCheck(entry),
          "truncation"
        ),
        ...(budget === null
          ? []
          : [check(`record-${index}-rss-budget`, budget, "rss budget")]),
      ];
    }),
    ...capabilityChecksFor("resource"),
  ]);
  if (degradation.status !== resourceWorst) {
    validationError(
      "gates.resourceDegradation.status",
      `must match resource degradation worst case ${resourceWorst}`
    );
  }

  for (const capability of config.optIn) {
    const decision = capabilityById.get(capability);

    if (!decision) {
      validationError(
        "capabilities",
        `missing opted-in capability decision ${capability}`
      );
    }

    if (decision.state === "rejected" && overall.status !== "fail") {
      validationError(
        "gates.overall.status",
        `must be fail when opted-in capability ${capability} is rejected`
      );
    }

    if (
      decision.state !== "eligible-for-default-review" &&
      overall.status === "pass"
    ) {
      validationError(
        "gates.overall.status",
        `must not be pass when opted-in capability ${capability} is ${decision.state}`
      );
    }
  }

  if (overall.status === "pass") {
    for (const [index, entry] of records.entries()) {
      const label = `corpus record ${index}`;
      const latency = entry.latency;

      if (entry.error !== MISSING_NA) {
        validationError(label, "pass report cannot contain errored workloads");
      }
      if (entry.correctness !== "correct") {
        validationError(
          `${label}.correctness`,
          `pass report requires correctness=correct (got ${entry.correctness})`
        );
      }
      if (entry.evidence.status !== "complete") {
        validationError(
          `${label}.evidence.status`,
          `pass report requires complete evidence (got ${entry.evidence.status})`
        );
      }
      if (entry.memory.timeout !== false) {
        validationError(
          `${label}.memory.timeout`,
          "pass report requires timeout=false"
        );
      }
      if (entry.determinism.identical !== true) {
        validationError(
          `${label}.determinism.identical`,
          "pass report requires determinism.identical=true"
        );
      }
      if (
        latency.samples === 0 ||
        typeof latency.p50 !== "number" ||
        typeof latency.p95 !== "number" ||
        typeof latency.min !== "number" ||
        typeof latency.max !== "number"
      ) {
        validationError(
          `${label}.latency`,
          "pass report requires numeric latency percentiles"
        );
      }
      if (
        typeof entry.memory.peakRssKb !== "number" ||
        typeof entry.memory.wallMs !== "number"
      ) {
        validationError(
          `${label}.memory`,
          "pass report requires numeric peak RSS and wall time"
        );
      }
    }
    for (const [index, entry] of experiments.entries()) {
      if (
        entry.status !== "pass" ||
        entry.identityPreserved !== true ||
        entry.orderPreserved !== true ||
        entry.baselineStatus !== "complete" ||
        entry.candidateStatus !== "complete"
      ) {
        validationError(
          `experiments[${index}]`,
          "pass report requires every controlled reuse experiment to pass with complete identity evidence"
        );
      }
    }
  }

  const reportHash = record.reportHash;
  if (typeof reportHash !== "string" || !HEX64.test(reportHash)) {
    validationError("reportHash", "must be 64 lowercase hex characters");
  }
  const unsigned: Record<string, unknown> = { ...record };
  delete unsigned.reportHash;
  if (hashJson(unsigned) !== reportHash) {
    validationError("reportHash", "does not match report payload");
  }

  // SAFETY: all fields are validated above against the declared report shape.
  return record as unknown as PerformanceReport;
}

/** 解析并校验 JSON 报告；解析或校验失败都 fail-closed。 */
export function parsePerformanceReport(text: string): PerformanceReport {
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new TypeError(
      `performance report is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error }
    );
  }

  return validatePerformanceReport(parsed);
}

/** 生成不带 reportHash 的稳定哈希。 */
export function hashReportPayload(
  report: Omit<PerformanceReport, "reportHash">
) {
  return hashJson(report);
}
