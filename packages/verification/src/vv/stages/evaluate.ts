import { FEATURE_KEYS, RESIDUE_KEYS } from "../harness/static-analysis.js";
import { analyzeSource, rate, roundNumber, roundRatio } from "./helpers.js";
import type { StageArtifact, StageContext } from "./helpers.js";

/** 单个特征的 before / after 观测值。 */
interface FeatureSample {
  before: number | null;
  after: number | null;
}

/** 单个 case 的质量指标。 */
interface QualityMetric {
  id: string;
  status: "error" | "transformed" | "unchanged";
  changed: boolean;
  verified: boolean | null;
  durationMs: number;
  bytes: {
    input: number;
    output: number | null;
    inputCompact: number | null;
    outputCompact: number | null;
    delta: number | null;
    deltaPercent: number | null;
  };
  features: { [key: string]: FeatureSample };
}

/** 特征聚合计数。 */
interface FeatureAggregate {
  before: number;
  after: number;
  observed: number;
  reduction: number;
  reductionRate: number | null;
}

/** 一条阈值裁决。 */
interface ThresholdCheck {
  id: string;
  actual: number | null;
  limit: number;
  comparator: ">=" | "<=";
  status: "pass" | "fail" | "skip";
  detail?: string;
}

/** 质量评分输入。 */
interface QualityScoreInput {
  semanticPassRate: number | null;
  idempotencyRate: number | null;
  determinismRate: number | null;
  changedRate: number | null;
  sizeDeltaPercent: number | undefined;
  p95Ms: number;
  thresholds: StageContext["config"]["evaluate"]["thresholds"];
}

/** lane 汇总中参与总计的字段。 */
const LANE_TOTAL_KEYS = [
  "total",
  "passed",
  "failed",
  "skipped",
  "missing",
] as const;

/**
 * 评估（Evaluation）
 *
 * 量化变换效果与质量，不重复语义判定：
 * - 变换覆盖率 / 未变化 case / 错误 case；
 * - 压缩 AST 体积变化（排除格式化噪声）；
 * - 变换耗时（mean / median / p95）；
 * - 去混淆残留特征的前后计数与消除率；
 * - 与 verify 产物联动的语义 / 幂等 / 确定性通过率；
 * - 可解释的质量评分与阈值裁决。
 *
 * 任一阈值不满足或无法计算（skip）则阶段失败，与 strict 无关。缺少 verify 时
 * 相关阈值记为 skip，由验收阶段强制要求 verify 证据。
 */
export async function runEvaluate(ctx: StageContext) {
  const { thresholds } = ctx.config.evaluate;
  const verify = ctx.artifacts.verify ?? null;

  const verifyCases = new Map(
    (verify?.cases ?? []).map((testCase) => [testCase.id, testCase])
  );

  const metrics: QualityMetric[] = [];

  for (const testCase of ctx.cases) {
    const outcome = await ctx.transforms.get(testCase);
    const input = analyzeSource(ctx, testCase.code, testCase.options);

    const output = outcome.ok
      ? analyzeSource(ctx, outcome.output, testCase.options)
      : null;

    const parsed = Boolean(output?.parse.ok);

    const changed =
      parsed && output && input.parse.ok
        ? input.compactHash !== output.compactHash
        : outcome.ok && outcome.output !== testCase.code;

    const inputCompact = input.compactBytes;
    const outputCompact = output?.compactBytes ?? null;

    const delta =
      inputCompact != null && outputCompact != null
        ? outputCompact - inputCompact
        : null;

    const deltaPercent =
      delta != null && inputCompact
        ? roundNumber((delta / inputCompact) * 100, 2)
        : null;

    const verifyCase = verifyCases.get(testCase.id);

    metrics.push({
      id: testCase.id,
      status:
        !outcome.ok || (outcome.ok && !parsed)
          ? "error"
          : changed
            ? "transformed"
            : "unchanged",
      changed,
      verified: verifyCase ? verifyCase.status === "pass" : null,
      durationMs: outcome.durationMs,
      bytes: {
        input: input.bytes,
        output: output?.bytes ?? null,
        inputCompact,
        outputCompact,
        delta,
        deltaPercent,
      },
      features: Object.fromEntries(
        FEATURE_KEYS.map((key) => [
          key,
          {
            before: input.features?.[key] ?? null,
            after: output?.features?.[key] ?? null,
          },
        ])
      ),
    });
  }

  const errors = metrics.filter((metric) => metric.status === "error").length;

  const transformed = metrics.filter(
    (metric) => metric.status === "transformed"
  ).length;

  const unchanged = metrics.filter(
    (metric) => metric.status === "unchanged"
  ).length;

  const changedRate = rate(transformed, metrics.length);

  const size = aggregateSize(metrics);
  const timings = aggregateTimings(metrics);
  const features = aggregateFeatures(metrics);
  const residue = aggregateResidue(features);

  const semanticPassRate = verify?.semantic?.executed
    ? rate(verify.semantic.matched, verify.semantic.executed)
    : null;

  const idempotencyRate = rateOfCheck(verify, "idempotent");
  const determinismRate = rateOfCheck(verify, "deterministic");

  const checks: ThresholdCheck[] = [];
  addCasesThreshold(checks, metrics.length, thresholds.minCases);
  addThreshold(
    checks,
    "minSemanticPassRate",
    semanticPassRate,
    thresholds.minSemanticPassRate,
    ">="
  );
  addThreshold(
    checks,
    "minIdempotencyRate",
    idempotencyRate,
    thresholds.minIdempotencyRate,
    ">="
  );
  addThreshold(
    checks,
    "minDeterminismRate",
    determinismRate,
    thresholds.minDeterminismRate,
    ">="
  );
  addThreshold(
    checks,
    "minChangedRate",
    changedRate,
    thresholds.minChangedRate,
    ">="
  );
  addThreshold(
    checks,
    "maxSizeDeltaPercent",
    size.deltaPercent ?? null,
    thresholds.maxSizeDeltaPercent,
    "<="
  );
  addThreshold(
    checks,
    "maxP95TransformMs",
    timings.p95Ms,
    thresholds.maxP95TransformMs,
    "<="
  );
  addThreshold(
    checks,
    "minResidueReductionRate",
    residue.reductionRate,
    thresholds.minResidueReductionRate,
    ">="
  );

  const thresholdSummary = {
    passed: checks.filter((record) => record.status === "pass").length,
    failed: checks.filter((record) => record.status === "fail").length,
    skipped: checks.filter((record) => record.status === "skip").length,
  };

  const score = qualityScore({
    semanticPassRate,
    idempotencyRate,
    determinismRate,
    changedRate,
    sizeDeltaPercent: size.deltaPercent,
    p95Ms: timings.p95Ms,
    thresholds,
  });

  const laneMatrix = {
    check: ctx.artifacts.detect?.summary?.checks ?? null,
    test: ctx.artifacts.test?.summary?.lanes ?? null,
    validate: ctx.artifacts.verify?.summary?.validations ?? null,
  };

  const laneTotals = {
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    missing: 0,
  };

  for (const entry of Object.values(laneMatrix)) {
    if (!entry) {
      continue;
    }

    for (const key of LANE_TOTAL_KEYS) {
      laneTotals[key] += entry[key] ?? 0;
    }
  }

  const skippedThresholds = thresholdSummary.skipped > 0;

  return {
    status: thresholdSummary.failed > 0 || skippedThresholds ? "fail" : "pass",
    metrics,
    thresholds: checks,
    summary: {
      total: metrics.length,
      transformed,
      unchanged,
      errors,
      changedRate,
      semanticPassRate,
      semanticInconclusive: verify?.semantic?.inconclusive ?? null,
      idempotencyRate,
      determinismRate,
      verificationAvailable: Boolean(verify),
      bytes: size,
      timings,
      features,
      residue,
      thresholds: thresholdSummary,
      lanes: { ...laneMatrix, totals: laneTotals },
      score,
    },
  };
}

function addCasesThreshold(
  checks: ThresholdCheck[],
  actual: number,
  limit: number
) {
  if (!Number.isInteger(limit) || limit <= 0) {
    checks.push({
      id: "minCases",
      actual,
      limit,
      comparator: ">=",
      status: "fail",
      detail: "invalid minimum",
    });

    return;
  }

  addThreshold(checks, "minCases", actual, limit, ">=");
}

function addThreshold(
  checks: ThresholdCheck[],
  id: string,
  actual: number | null,
  limit: number,
  comparator: ">=" | "<="
) {
  if (actual == null) {
    checks.push({
      id,
      actual: null,
      limit,
      comparator,
      status: "skip",
      detail: "metric not available",
    });

    return;
  }

  const ok = comparator === ">=" ? actual >= limit : actual <= limit;
  checks.push({
    id,
    actual,
    limit,
    comparator,
    status: ok ? "pass" : "fail",
  });
}

function aggregateSize(metrics: readonly QualityMetric[]) {
  let inputCompact = 0;
  let outputCompact = 0;
  let observed = 0;

  for (const metric of metrics) {
    const before = metric.bytes.inputCompact;
    const after = metric.bytes.outputCompact;

    if (before == null || after == null) {
      continue;
    }

    inputCompact += before;
    outputCompact += after;
    observed++;
  }

  const delta = outputCompact - inputCompact;

  return {
    inputCompact,
    outputCompact,
    delta,
    ...(inputCompact > 0
      ? { deltaPercent: roundNumber((delta / inputCompact) * 100, 2) }
      : {}),
    observed,
  };
}

function aggregateTimings(metrics: readonly QualityMetric[]) {
  const durations = metrics
    .map((metric) => metric.durationMs)
    .filter((value) => typeof value === "number" && Number.isFinite(value))
    .sort((left, right) => left - right);

  if (durations.length === 0) {
    return { totalMs: 0, meanMs: 0, medianMs: 0, p95Ms: 0, maxMs: 0 };
  }

  const totalMs = durations.reduce((sum, value) => sum + value, 0);

  return {
    totalMs: roundNumber(totalMs, 3),
    meanMs: roundNumber(totalMs / durations.length, 3),
    medianMs: roundNumber(percentile(durations, 0.5), 3),
    p95Ms: roundNumber(percentile(durations, 0.95), 3),
    maxMs: roundNumber(durations.at(-1) ?? 0, 3),
  };
}

function aggregateFeatures(metrics: readonly QualityMetric[]) {
  const features: Record<string, FeatureAggregate> = {};

  for (const key of FEATURE_KEYS) {
    let before = 0;
    let after = 0;
    let observed = 0;

    for (const metric of metrics) {
      const entry = metric.features[key];

      if (entry?.before == null || entry?.after == null) {
        continue;
      }

      before += entry.before;
      after += entry.after;
      observed++;
    }

    features[key] = {
      before,
      after,
      observed,
      reduction: before - after,
      reductionRate: before > 0 ? roundRatio((before - after) / before) : null,
    };
  }

  return features;
}

function aggregateResidue(features: Record<string, FeatureAggregate>) {
  let before = 0;
  let after = 0;

  for (const key of RESIDUE_KEYS) {
    before += features[key]?.before ?? 0;
    after += features[key]?.after ?? 0;
  }

  return {
    before,
    after,
    reduction: before - after,
    // 语料里没有残留特征时该指标没有观测对象；返回 null 让 strict 模式
    // 把它当作不可用门禁，而不是用 1 冒充“100% 消除”。
    reductionRate:
      before > 0 ? roundRatio(Math.max(0, (before - after) / before)) : null,
  };
}

function rateOfCheck(verify: StageArtifact | null, name: string) {
  const checksByName = verify?.summary?.checksByName;
  const bucket =
    checksByName && Object.hasOwn(checksByName, name)
      ? checksByName[name]
      : undefined;

  if (!bucket) {
    return null;
  }

  const executed = bucket.pass + bucket.fail;

  return executed ? rate(bucket.pass, executed) : null;
}

function percentile(sorted: number[], p: number) {
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(p * sorted.length) - 1)
  );

  return sorted[index] ?? 0;
}

function qualityScore({
  semanticPassRate,
  idempotencyRate,
  determinismRate,
  changedRate,
  sizeDeltaPercent,
  p95Ms,
  thresholds,
}: QualityScoreInput) {
  let weighted = 0;
  let totalWeight = 0;

  const take = (weight: number, ratio: number | null) => {
    if (ratio == null || !Number.isFinite(ratio)) {
      return;
    }

    weighted += weight * clamp01(ratio);
    totalWeight += weight;
  };

  take(40, semanticPassRate);
  take(15, idempotencyRate);
  take(15, determinismRate);
  take(10, (changedRate ?? 0) / Math.max(thresholds.minChangedRate, 0.0001));
  if (sizeDeltaPercent !== undefined) {
    take(
      10,
      sizeDeltaPercent <= 0
        ? 1
        : 1 -
            sizeDeltaPercent / Math.max(thresholds.maxSizeDeltaPercent, 0.0001)
    );
  }
  take(10, 1 - p95Ms / Math.max(thresholds.maxP95TransformMs, 1));

  return totalWeight > 0
    ? roundNumber((weighted / totalWeight) * 100, 2)
    : null;
}

function clamp01(value: number) {
  return Math.min(1, Math.max(0, value));
}
