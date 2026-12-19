/* oxlint-disable jsdoc-js/require-jsdoc, landmines/no-explicit-return-types, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions -- benchmark workloads measure optional report fields and treat fixture/child data as untrusted at a single boundary */
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";

import { analyzeProgram } from "@cj/analysis";
import { verifyEquivalence } from "@cj/engine/equivalence.js";
import { createQuickJSSandbox } from "@cj/engine/quickjs-sandbox.js";
import { rebuildBundle } from "@cj/restore/rebuild.js";

import { evaluateExpression } from "../fixture-execution.js";
import {
  classifyBundle,
  decisionEntriesOf,
  defaultCorpusRoot,
  loadRealCorpus,
  readBundleSource,
} from "../reconstruction/real-corpus.js";
import type {
  BundleSizeBounds,
  RealCorpusEntry,
  RealCorpusManifest,
} from "../reconstruction/real-corpus.js";
import { hashJson, sha256, stableStringify } from "../vv/harness/stable.js";
import { buildDiamondChain, loadAnalyzer } from "./cfa-scale-benchmark.js";
import { measureInvestigateFile } from "./investigate-bundle-benchmark.js";
import {
  MISSING_INCONCLUSIVE,
  MISSING_NA,
  ratioMetric,
  summarizeLatency,
  summarizeThroughput,
  missingWorkloadRecord,
} from "./perf-metrics.js";
import type {
  CorpusKind,
  CostCounters,
  DeterminismEvidence,
  DeterminismRun,
  EvidenceSummary,
  RefusalSummary,
  ResourceSummary,
  WorkloadRecord,
  WorkloadStatus,
} from "./perf-metrics.js";

/** 确定性合成夹具：默认 rebuild 必须保持 verified 且拒绝跨块猜测。 */
export const SYNTHETIC_REBUILD_CODE =
  "function f(p){let x;if(p){x=7}else{x=7}return x+1} f(true); f(false);";
export const SYNTHETIC_REBUILD_BEHAVIOR = [
  { expression: "f(true)", value: 8 },
  { expression: "f(false)", value: 8 },
] as const;
export const SYNTHETIC_ANALYSIS_CODE = "let x = 1; x + 2;";
export const SYNTHETIC_ANALYSIS_LAYERS = [
  "dataflow",
  "abstract",
  "symbolic",
] as const;
export const SYNTHETIC_EQUIVALENCE_ORIGINAL = "var x = 1 + 1; x;";
export const SYNTHETIC_EQUIVALENCE_RESTORED = "var x = 2; x;";

function round(value: number) {
  return Math.round(value * 1000) / 1000;
}

function totalMsOf(samples: readonly number[]) {
  return round(samples.reduce((sum, value) => sum + value, 0));
}

async function timed<T>(operation: () => Promise<T> | T) {
  const started = performance.now();
  const value = await operation();
  return { value, ms: performance.now() - started };
}

function peakRssKb() {
  return process.resourceUsage().maxRSS;
}

function integerOrMissing(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : MISSING_INCONCLUSIVE;
}

function hashOrInconclusive(value: unknown) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
    ? value
    : MISSING_INCONCLUSIVE;
}

function determinismFromRuns(
  runs: readonly DeterminismRun[]
): DeterminismEvidence {
  if (runs.length === 0) {
    return { repeat: 0, identical: MISSING_INCONCLUSIVE, runs: [] };
  }

  const first = runs[0];

  if (!first) {
    return { repeat: 0, identical: MISSING_INCONCLUSIVE, runs: [] };
  }

  const serialized = runs.map((run) =>
    stableStringify({
      outputHash: run.outputHash,
      auditHash: run.auditHash,
      decisionOrderHash: run.decisionOrderHash,
      status: run.status,
    })
  );
  const allEqual = serialized.every((entry) => entry === serialized[0]);

  if (!allEqual) {
    return { repeat: runs.length, identical: false, runs: [...runs] };
  }

  const complete = runs.every(
    (run) =>
      typeof run.outputHash === "string" &&
      typeof run.auditHash === "string" &&
      typeof run.decisionOrderHash === "string" &&
      run.status !== "inconclusive" &&
      run.status !== "n/a"
  );

  return {
    repeat: runs.length,
    identical: complete ? true : MISSING_INCONCLUSIVE,
    runs: [...runs],
  };
}

function behaviorMatches(
  code: string,
  behavior: readonly { expression: string; value: unknown }[]
) {
  for (const entry of behavior) {
    try {
      if (!Object.is(evaluateExpression(code, entry.expression), entry.value)) {
        return false;
      }
    } catch {
      return false;
    }
  }

  return true;
}

function refusalSummary(codes: readonly string[]): RefusalSummary {
  const unique = [...new Set(codes)].sort();

  if (codes.length === 0) {
    return { status: "none", count: 0, codes: [] };
  }

  return { status: "present", count: codes.length, codes: unique };
}

export interface RebuildMeasurementOptions {
  code?: string;
  label?: string;
  corpus?: CorpusKind;
  repeat: number;
  behavior?: readonly { expression: string; value: unknown }[];
}

/** 测量 rebuild：决策顺序 hash、audit、round、p50/p95、RSS、throughput。 */
export async function measureRebuildCode(options: RebuildMeasurementOptions) {
  const code = options.code ?? SYNTHETIC_REBUILD_CODE;
  const label = options.label ?? "synthetic-rebuild";
  const corpus = options.corpus ?? "synthetic";
  const behavior = options.behavior;
  const durations: number[] = [];
  const runs: DeterminismRun[] = [];
  let firstResult: ReturnType<typeof rebuildBundle> | null = null;
  let firstEntries: ReturnType<typeof decisionEntriesOf> = [];

  for (let index = 0; index < options.repeat; index++) {
    const measured = await timed(() =>
      rebuildBundle(code, { adjudication: "full" })
    );
    const result = measured.value;
    const entries = decisionEntriesOf(result);
    const run: DeterminismRun = {
      outputHash: hashOrInconclusive(result.audit.outputHash),
      auditHash: hashJson(result.audit),
      status: result.audit.status as WorkloadStatus,
      decisionOrderHash: hashJson(
        entries.map((entry) => ({
          anchorId: entry.anchorId,
          ordinal: entry.ordinal,
          pass: entry.pass,
          kind: entry.kind,
          nodeType: entry.nodeType,
          start: entry.start,
          end: entry.end,
          verdict: entry.verdict,
          check: entry.check,
          code: entry.code,
        }))
      ),
    };

    durations.push(measured.ms);
    runs.push(run);
    firstResult ??= result;
    if (firstResult === result) {
      firstEntries = entries;
    }
  }

  if (!firstResult) {
    throw new Error("rebuild benchmark recorded no runs");
  }

  const audit = firstResult.audit;
  const adjudicationTruncated = audit.adjudication?.summary?.truncated === true;
  const stopTruncated =
    audit.stopReason === "max-rounds" || audit.stopReason === "cycle";
  const truncated = adjudicationTruncated || stopTruncated;
  const converged = audit.converged === true;
  const idempotent = audit.idempotent === true;
  const complete = converged && idempotent && !truncated;
  const missing: string[] = [];

  if (!converged) missing.push("not-converged");
  if (!idempotent) missing.push("not-idempotent");
  if (adjudicationTruncated) missing.push("decision-log-truncated");
  if (audit.stopReason === "max-rounds") missing.push("max-rounds");
  if (audit.stopReason === "cycle") missing.push("cycle");
  if (!complete && missing.length === 0) missing.push("incomplete");

  const evidence: EvidenceSummary = {
    status: complete ? "complete" : "incomplete",
    complete,
    truncated: truncated ? "truncated" : "none",
    missing,
  };
  const outputIntegrity = audit.outputHash === sha256(firstResult.code);
  const behaviorOk =
    behavior && behavior.length > 0
      ? behaviorMatches(firstResult.code, behavior)
      : null;
  let correctness: WorkloadRecord["correctness"];

  if (audit.status !== "verified") {
    correctness = behaviorOk === false ? "incorrect" : "inconclusive";
  } else if (!outputIntegrity || behaviorOk === false) {
    correctness = "incorrect";
  } else {
    correctness = "correct";
  }

  const refusalCodes = audit.refusals.map((entry) => entry.code);
  const factStats = audit.transforms.scalarFactStats ?? null;
  const hits =
    factStats && typeof factStats.cacheHits === "number"
      ? factStats.cacheHits
      : MISSING_NA;
  const counters: CostCounters = {
    parse: MISSING_NA,
    pass: new Set(firstEntries.map((entry) => entry.pass)).size,
    round: integerOrMissing(audit.rounds),
    hits,
    evictions: MISSING_NA,
  };
  const inputBytes = Buffer.byteLength(code, "utf8");
  const outputBytes = Buffer.byteLength(firstResult.code, "utf8");
  const totalMs = totalMsOf(durations);
  const memory: ResourceSummary = {
    peakRssKb: peakRssKb(),
    rssScope: "process-cumulative",
    timeout: false,
    wallMs: totalMs,
    throughput: summarizeThroughput(
      inputBytes * options.repeat,
      totalMs,
      "bytes/s"
    ),
  };

  return {
    workload: "rebuild",
    corpus,
    label,
    inputHash: sha256(code),
    error: MISSING_NA,
    notes: [
      "decisionOrderHash uses the in-memory decisionLog insertion order",
      "parse 计数未在 rebuild 内部暴露，按 n/a 记录",
    ],
    counters,
    latency: summarizeLatency(durations, { incomplete: truncated }),
    memory,
    outputSize: {
      inputBytes,
      outputBytes,
      ratio: ratioMetric(outputBytes, inputBytes),
    },
    correctness,
    refusals: refusalSummary(refusalCodes),
    evidence,
    determinism: determinismFromRuns(runs),
  } satisfies WorkloadRecord;
}

export interface AnalysisMeasurementOptions {
  code?: string;
  label?: string;
  corpus?: CorpusKind;
  repeat: number;
  analyses?: readonly string[];
}

/** 测量 analyzeProgram 的全层分析成本与完整性。 */
export async function measureAnalysisCode(options: AnalysisMeasurementOptions) {
  const code = options.code ?? SYNTHETIC_ANALYSIS_CODE;
  const label = options.label ?? "synthetic-analysis";
  const corpus = options.corpus ?? "synthetic";
  const analyses = options.analyses ?? [...SYNTHETIC_ANALYSIS_LAYERS];
  const durations: number[] = [];
  const runs: DeterminismRun[] = [];
  let firstReport: ReturnType<typeof analyzeProgram> | null = null;

  for (let index = 0; index < options.repeat; index++) {
    const measured = await timed(() =>
      analyzeProgram(code, { cpg: false, analyses: [...analyses] })
    );
    const report = measured.value;
    const auditPayload = {
      complete: report.complete,
      errors: report.errors,
      limitations: report.limitations,
      summary: report.summary,
    };
    const run: DeterminismRun = {
      outputHash: hashJson(report),
      auditHash: hashJson(auditPayload),
      status: report.complete ? "complete" : "incomplete",
      decisionOrderHash: hashJson(report.findings),
    };

    durations.push(measured.ms);
    runs.push(run);
    firstReport ??= report;
  }

  if (!firstReport) {
    throw new Error("analysis benchmark recorded no runs");
  }

  const report = firstReport;
  const truncated = report.symbolic?.truncated === true;
  const errors = report.errors ?? [];
  const complete =
    report.complete === true && errors.length === 0 && !truncated;
  const missing: string[] = [];

  if (report.complete !== true) missing.push("analysis-incomplete");
  for (const error of errors) missing.push(`${error.analysis}:${error.code}`);
  if (truncated) missing.push("symbolic-truncated");
  if (!complete && missing.length === 0) missing.push("incomplete");

  const evidence: EvidenceSummary = {
    status: complete ? "complete" : "incomplete",
    complete,
    truncated: truncated ? "truncated" : "none",
    missing,
  };
  const correctness: WorkloadRecord["correctness"] = complete
    ? "correct"
    : errors.length > 0
      ? "incorrect"
      : "inconclusive";
  const refusalCodes = errors.map((entry) => entry.code);
  const inputBytes = Buffer.byteLength(code, "utf8");
  const outputBytes = Buffer.byteLength(JSON.stringify(report), "utf8");
  const totalMs = totalMsOf(durations);

  return {
    workload: "analysis",
    corpus,
    label,
    inputHash: sha256(code),
    error: MISSING_NA,
    notes: [
      "pass 记录 analyzeProgram 请求的分析层数",
      "decisionOrderHash 绑定 findings 顺序",
    ],
    counters: {
      parse: MISSING_NA,
      pass: report.analyses.length,
      round: MISSING_NA,
      hits: MISSING_NA,
      evictions: MISSING_NA,
    },
    latency: summarizeLatency(durations, { incomplete: truncated }),
    memory: {
      peakRssKb: peakRssKb(),
      rssScope: "process-cumulative",
      timeout: false,
      wallMs: totalMs,
      throughput: summarizeThroughput(
        inputBytes * options.repeat,
        totalMs,
        "bytes/s"
      ),
    },
    outputSize: {
      inputBytes,
      outputBytes,
      ratio: ratioMetric(outputBytes, inputBytes),
    },
    correctness,
    refusals: refusalSummary(refusalCodes),
    evidence,
    determinism: determinismFromRuns(runs),
  } satisfies WorkloadRecord;
}

export interface EquivalenceMeasurementOptions {
  original?: string;
  restored?: string;
  label?: string;
  corpus?: CorpusKind;
  repeat: number;
  replays?: number;
}

/** 测量封闭运行时等价重放；不跳过证据所需重复执行。 */
export async function measureEquivalenceReplay(
  options: EquivalenceMeasurementOptions
) {
  const original = options.original ?? SYNTHETIC_EQUIVALENCE_ORIGINAL;
  const restored = options.restored ?? SYNTHETIC_EQUIVALENCE_RESTORED;
  const label = options.label ?? "synthetic-equivalence-replay";
  const corpus = options.corpus ?? "synthetic";
  const replays = options.replays ?? 2;
  const durations: number[] = [];
  const runs: DeterminismRun[] = [];
  let first: Awaited<ReturnType<typeof verifyEquivalence>> | null = null;

  for (let index = 0; index < options.repeat; index++) {
    const measured = await timed(() =>
      verifyEquivalence(original, restored, { replays })
    );
    const result = measured.value;
    const run: DeterminismRun = {
      outputHash: hashOrInconclusive(result.restored.digest),
      auditHash: hashOrInconclusive(result.evidenceHash),
      status: result.status as WorkloadStatus,
      decisionOrderHash: hashJson({
        original: result.original.fingerprints,
        restored: result.restored.fingerprints,
      }),
    };

    durations.push(measured.ms);
    runs.push(run);
    first ??= result;
  }

  if (!first) {
    throw new Error("equivalence benchmark recorded no runs");
  }

  const result = first;
  const truncated =
    result.original.truncated === true || result.restored.truncated === true;
  const complete =
    result.stabilityChecked &&
    result.configMatch &&
    result.runtimeAccepted &&
    !truncated;
  const missing: string[] = [];

  if (!result.stabilityChecked)
    missing.push("replays-below-stability-threshold");
  if (!result.configMatch) missing.push("runtime-config-mismatch");
  if (!result.runtimeAccepted) missing.push("runtime-not-quickjs");
  if (truncated) missing.push("runtime-truncated");

  const evidence: EvidenceSummary = {
    status: complete ? "complete" : "incomplete",
    complete,
    truncated: truncated ? "truncated" : "none",
    missing,
  };
  const correctness: WorkloadRecord["correctness"] =
    result.status === "equivalent" && complete
      ? "correct"
      : result.status === "different"
        ? "incorrect"
        : "inconclusive";
  const refusals =
    result.status === "equivalent"
      ? refusalSummary([])
      : refusalSummary([`equivalence-${result.status}`]);
  const inputBytes = Buffer.byteLength(original, "utf8");
  const outputBytes = Buffer.byteLength(restored, "utf8");
  const totalMs = totalMsOf(durations);

  return {
    workload: "equivalence-replay",
    corpus,
    label,
    inputHash: hashJson({ original, restored }),
    error: MISSING_NA,
    notes: [
      "round 记录 equivalence.replays（每个程序的重放次数）",
      "每个重放都在独立 closed runtime 中执行，未复用或跳过",
    ],
    counters: {
      parse: MISSING_NA,
      pass: 2,
      round: integerOrMissing(result.replays),
      hits: MISSING_NA,
      evictions: MISSING_NA,
    },
    latency: summarizeLatency(durations, { incomplete: truncated }),
    memory: {
      peakRssKb: peakRssKb(),
      rssScope: "process-cumulative",
      timeout: false,
      wallMs: totalMs,
      throughput: summarizeThroughput(
        inputBytes * options.repeat,
        totalMs,
        "bytes/s"
      ),
    },
    outputSize: {
      inputBytes,
      outputBytes,
      ratio: ratioMetric(outputBytes, inputBytes),
    },
    correctness,
    refusals,
    evidence,
    determinism: determinismFromRuns(runs),
  } satisfies WorkloadRecord;
}

function cacheSource(index: number) {
  return `"cache-${index}-${"a".repeat(176)}"`;
}

function outcomeSnapshot(
  outcome: ReturnType<
    Awaited<ReturnType<typeof createQuickJSSandbox>>["evaluate"]
  >
) {
  return outcome.ok
    ? { ok: true, value: outcome.value }
    : { ok: false, error: outcome.error.message };
}

export interface QuickJSCacheMeasurementOptions {
  label?: string;
  corpus?: CorpusKind;
  repeat: number;
}

/**
 * 测量 QuickJS 结果缓存命中与淘汰。
 *
 * 命中由“重复 prepare 不再增加执行次数”推断；淘汰通过收窄缓存字节上限
 * 后重新 prepare 旧源码并观察到重新执行来推断。证据重放仍使用独立的
 * 两个 VM（`prepareReplays`），该计数一并绑定进结果。
 */
export async function measureQuickJSCache(
  options: QuickJSCacheMeasurementOptions
) {
  const label = options.label ?? "quickjs-cache-hit-eviction";
  const corpus = options.corpus ?? "synthetic";
  const sources = [cacheSource(1), cacheSource(2), cacheSource(3)];
  const replaySource = "1 + 1";
  const durations: number[] = [];
  const runs: DeterminismRun[] = [];
  let firstSummary: {
    hits: number;
    evictions: number;
    preparePasses: number;
    outcomes: unknown[];
    replayStats: unknown;
    directStats: unknown;
    replayValue: unknown;
  } | null = null;

  for (let index = 0; index < options.repeat; index++) {
    const measured = await timed(async () => {
      const sandbox = await createQuickJSSandbox({
        timeoutMs: 1000,
        maxDirectExecutions: 10,
        maxDirectTotalBytes: 1000,
        maxReplayExecutions: 2,
        maxReplayTotalBytes: 1,
        maxSourceLength: 10_000,
      });
      const replaySandbox = await createQuickJSSandbox({
        timeoutMs: 1000,
        maxReplayExecutions: 4,
        maxReplayTotalBytes: 10_000,
      });
      let hits = 0;
      let evictions = 0;
      let preparePasses = 0;

      const outcomes: ReturnType<typeof outcomeSnapshot>[] = [];

      for (const source of sources) {
        const before = sandbox.stats().direct;
        await sandbox.prepare([source]);
        preparePasses += 1;
        const afterFirst = sandbox.stats().direct;
        if (afterFirst.executions === before.executions) hits += 1;

        const beforeRepeat = sandbox.stats().direct;
        await sandbox.prepare([source]);
        preparePasses += 1;
        const afterRepeat = sandbox.stats().direct;
        if (
          afterRepeat.executions === beforeRepeat.executions &&
          afterRepeat.refused === beforeRepeat.refused
        ) {
          hits += 1;
        }
        outcomes.push(outcomeSnapshot(sandbox.evaluate(source)));
      }

      const beforeRevisit = sandbox.stats().direct;
      const firstSource = sources[0];

      if (firstSource === undefined) {
        throw new Error("cache fixture has no sources");
      }

      await sandbox.prepare([firstSource]);
      preparePasses += 1;
      const afterRevisit = sandbox.stats().direct;
      if (
        afterRevisit.executions > beforeRevisit.executions &&
        afterRevisit.refused === beforeRevisit.refused
      ) {
        evictions += 1;
      }
      const directStats = sandbox.stats();
      await replaySandbox.prepareReplays([replaySource]);
      const replayOutcome = outcomeSnapshot(
        replaySandbox.evaluate(replaySource)
      );
      const replayStats = replaySandbox.stats();

      return {
        hits,
        evictions,
        preparePasses: preparePasses + 1,
        outcomes,
        replayStats,
        directStats,
        replayValue: replayOutcome,
      };
    });

    const summary = measured.value;
    const run: DeterminismRun = {
      outputHash: hashJson({
        outcomes: summary.outcomes,
        replay: summary.replayValue,
      }),
      auditHash: hashJson({
        direct: summary.directStats,
        replay: summary.replayStats,
      }),
      status: "complete",
      decisionOrderHash: hashJson(
        summary.outcomes.map((entry) =>
          typeof entry === "object" && entry !== null && "value" in entry
            ? entry.value
            : null
        )
      ),
    };

    durations.push(measured.ms);
    runs.push(run);
    firstSummary ??= summary;
  }

  if (!firstSummary) {
    throw new Error("QuickJS cache benchmark recorded no runs");
  }

  const summary = firstSummary;
  const expected = sources.map((source) => JSON.parse(source) as string);
  const outcomes = summary.outcomes as {
    ok: boolean;
    value?: unknown;
    error?: string;
  }[];
  let matches = true;

  if (outcomes.length === expected.length) {
    for (const [index, outcome] of outcomes.entries()) {
      if (!outcome.ok || outcome.value !== expected[index]) {
        matches = false;
      }
    }
  } else {
    matches = false;
  }

  const replayOk =
    typeof summary.replayValue === "object" &&
    summary.replayValue !== null &&
    "ok" in summary.replayValue &&
    summary.replayValue.ok === true &&
    "value" in summary.replayValue &&
    summary.replayValue.value === 2;
  const replayStats = summary.replayStats as {
    replay: { executions: number; refused: number; failed: number };
    doubleRun: {
      checked: number;
      agreed: number;
      mismatched: number;
      failed: number;
    };
  };
  const directStats = summary.directStats as {
    direct: { refused: number; failed: number };
  };
  const replayEvidenceOk =
    replayStats.replay.executions === 2 &&
    replayStats.doubleRun.checked === 1 &&
    replayStats.doubleRun.agreed === 1 &&
    replayStats.replay.refused === 0 &&
    replayStats.replay.failed === 0;
  const directOk =
    directStats.direct.refused === 0 && directStats.direct.failed === 0;
  const truncated =
    directStats.direct.refused > 0 ||
    replayStats.replay.refused > 0 ||
    replayStats.doubleRun.mismatched > 0;
  const complete = matches && replayOk && replayEvidenceOk && directOk;
  const missing: string[] = [];

  if (!matches) missing.push("cache-outcome-mismatch");
  if (!replayOk) missing.push("replay-outcome-mismatch");
  if (!replayEvidenceOk) missing.push("replay-evidence-count-mismatch");
  if (!directOk) missing.push("direct-execution-refused-or-failed");
  if (truncated) missing.push("sandbox-refused-or-mismatched");
  if (!complete && missing.length === 0) missing.push("incomplete");

  const evidence: EvidenceSummary = {
    status: complete ? "complete" : "incomplete",
    complete,
    truncated: truncated ? "truncated" : "none",
    missing,
  };
  const correctness: WorkloadRecord["correctness"] = complete
    ? "correct"
    : matches && (directOk || replayEvidenceOk)
      ? "incorrect"
      : "inconclusive";
  const refusalCodes: string[] = [];
  if (directStats.direct.refused > 0)
    refusalCodes.push("direct-budget-refused");
  if (directStats.direct.failed > 0)
    refusalCodes.push("direct-execution-failed");
  if (replayStats.replay.refused > 0)
    refusalCodes.push("replay-budget-refused");
  if (replayStats.replay.failed > 0)
    refusalCodes.push("replay-execution-failed");
  const sourceBytes = sources.reduce(
    (sum, source) => sum + Buffer.byteLength(source, "utf8"),
    Buffer.byteLength(replaySource, "utf8")
  );
  const outputBytes = Buffer.byteLength(
    JSON.stringify({ outcomes: summary.outcomes, replay: summary.replayValue }),
    "utf8"
  );
  const totalMs = totalMsOf(durations);

  return {
    workload: "quickjs-cache",
    corpus,
    label,
    inputHash: hashJson({ sources, replaySource }),
    error: MISSING_NA,
    notes: [
      "hits/evictions 由外部执行计数推断，不修改引擎内部缓存",
      "prepareReplays 仍为每个源码在两个全新 VM 中各执行一次",
    ],
    counters: {
      parse: MISSING_NA,
      pass: summary.preparePasses,
      round: replayStats.replay.executions,
      hits: summary.hits,
      evictions: summary.evictions,
    },
    latency: summarizeLatency(durations, { incomplete: truncated }),
    memory: {
      peakRssKb: peakRssKb(),
      rssScope: "process-cumulative",
      timeout: false,
      wallMs: totalMs,
      throughput: summarizeThroughput(
        sources.length * options.repeat,
        totalMs,
        "items/s"
      ),
    },
    outputSize: {
      inputBytes: sourceBytes,
      outputBytes,
      ratio: ratioMetric(outputBytes, sourceBytes),
    },
    correctness,
    refusals: refusalSummary(refusalCodes),
    evidence,
    determinism: determinismFromRuns(runs),
  } satisfies WorkloadRecord;
}

export interface CachedBundleSource {
  readonly source: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ReadOnlyBundleCacheStats {
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly entries: number;
}

export interface ReadOnlyBundleCache {
  read: (
    root: string,
    entry: RealCorpusEntry,
    bounds?: Partial<BundleSizeBounds>
  ) => CachedBundleSource;
  stats: () => ReadOnlyBundleCacheStats;
}

function normalizedBounds(bounds?: Partial<BundleSizeBounds>) {
  if (!bounds) {
    return null;
  }

  const minBytes = bounds.minBytes ?? 0;
  const maxBytes = bounds.maxBytes ?? Number.MAX_SAFE_INTEGER;

  if (
    !Number.isSafeInteger(minBytes) ||
    !Number.isSafeInteger(maxBytes) ||
    minBytes < 0 ||
    minBytes > maxBytes
  ) {
    throw new TypeError("corpus cache bounds must satisfy 0 <= min <= max");
  }

  return { minBytes, maxBytes };
}

/**
 * 只读语料读取缓存：键绑定 root / 条目元数据 / bounds；命中前再次校验
 * 缓存内容与 manifest sha256 / bytes 一致。仅用于性能实验，不改变默认
 * real-corpus loader。
 */
export function createReadOnlyBundleCache(
  maxEntries = 32
): ReadOnlyBundleCache {
  if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
    throw new TypeError("cache maxEntries must be a positive integer");
  }

  const entries = new Map<string, CachedBundleSource>();
  let hits = 0;
  let misses = 0;
  let evictions = 0;

  return {
    read(root, entry, bounds) {
      const normalized = normalizedBounds(bounds);
      const key = stableStringify({
        root: path.resolve(root),
        id: entry.id,
        file: entry.file,
        sha256: entry.sha256,
        bytes: entry.bytes,
        bounds: normalized,
      });
      const cached = entries.get(key);

      if (cached) {
        if (
          cached.sha256 !== entry.sha256 ||
          cached.bytes !== entry.bytes ||
          sha256(cached.source) !== entry.sha256 ||
          Buffer.byteLength(cached.source, "utf8") !== entry.bytes
        ) {
          throw new Error(
            `read-only corpus cache entry failed verification for ${entry.id}`
          );
        }
        hits += 1;
        // 命中刷新为最近使用，确保真正的 LRU 淘汰顺序。
        entries.delete(key);
        entries.set(key, cached);
        // 返回浅拷贝，避免调用方修改缓存记录本身。
        return { ...cached };
      }

      misses += 1;
      const source = readBundleSource(root, entry, normalized ?? undefined);
      const digest = sha256(source);
      const bytes = Buffer.byteLength(source, "utf8");

      if (digest !== entry.sha256 || bytes !== entry.bytes) {
        throw new Error(
          `read-only corpus cache verification mismatch for ${entry.id}: sha256=${digest} bytes=${bytes}`
        );
      }

      const value: CachedBundleSource = { source, sha256: digest, bytes };
      entries.set(key, value);

      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;

        if (oldest === undefined) {
          break;
        }

        entries.delete(oldest);
        evictions += 1;
      }

      return { ...value };
    },
    stats() {
      return { hits, misses, evictions, entries: entries.size };
    },
  };
}

/** 有界并发映射；验证 concurrency 并保持输入顺序。 */
export async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R> | R
) {
  if (!Number.isSafeInteger(concurrency) || concurrency <= 0) {
    throw new TypeError("concurrency must be a positive integer");
  }

  if (items.length === 0) {
    return [] as R[];
  }

  const results = Array.from<R>({ length: items.length });
  let cursor = 0;
  const workerCount = Math.min(concurrency, items.length);
  const runWorker = async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;

      if (index >= items.length) {
        return;
      }

      const item = items[index];

      if (item === undefined && !(index in items)) {
        throw new Error(`bounded map lost item at index ${index}`);
      }

      // SAFETY: index is within [0, items.length) from the shared cursor.
      results[index] = await worker(item as T, index);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  return results;
}

export interface RealCorpusLoaderMeasurementOptions {
  root?: string;
  limit?: number | "n/a";
  repeat: number;
  cacheEntries?: number;
}

interface LoaderEntryRecord {
  id: string;
  sha256: string;
  bytes: number;
  family: string;
  packaging: string;
  parseOk: boolean;
  scriptEligible: boolean;
}

/** 测量真实语料 loader：manifest 校验、文件读取、SHA 校验与解析。 */
export async function measureRealCorpusLoader(
  options: RealCorpusLoaderMeasurementOptions
) {
  const root = options.root ?? defaultCorpusRoot();
  const limit = options.limit ?? "n/a";
  const cache = createReadOnlyBundleCache(options.cacheEntries ?? 32);
  const durations: number[] = [];
  const runs: DeterminismRun[] = [];
  let manifest: RealCorpusManifest | null = null;
  let selected: readonly RealCorpusEntry[] = [];
  let firstRecords: LoaderEntryRecord[] = [];
  let inputHash: string = MISSING_NA;
  let parseAttempts = 0;

  for (let index = 0; index < options.repeat; index++) {
    const measured = await timed(async () => {
      const loaded = loadRealCorpus(root);
      parseAttempts += 1;
      const chosen =
        typeof limit === "number"
          ? loaded.entries.slice(0, limit)
          : loaded.entries;
      const records: LoaderEntryRecord[] = [];

      for (const entry of chosen) {
        const cached = cache.read(root, entry, {
          minBytes: loaded.minBytes,
          maxBytes: loaded.maxBytes,
        });
        const classification = classifyBundle(cached.source);
        parseAttempts += 1;
        records.push({
          id: entry.id,
          sha256: cached.sha256,
          bytes: cached.bytes,
          family: classification.family,
          packaging: classification.packaging,
          parseOk: classification.parseOk,
          scriptEligible: classification.scriptEligible,
        });
      }

      return { loaded, chosen, records };
    });

    const { loaded, chosen, records } = measured.value;
    const run: DeterminismRun = {
      outputHash: hashJson(records),
      auditHash: hashJson({
        schemaVersion: loaded.schemaVersion,
        generatedAt: loaded.generatedAt,
        maxBytes: loaded.maxBytes,
        minBytes: loaded.minBytes,
        entries: loaded.entries.length,
        failures: loaded.failures,
      }),
      status: "complete",
      decisionOrderHash: hashJson(records.map((entry) => entry.id)),
    };

    durations.push(measured.ms);
    runs.push(run);
    manifest ??= loaded;
    if (firstRecords.length === 0) {
      selected = chosen;
      firstRecords = records;
      inputHash = hashJson(
        chosen.map((entry) => ({
          id: entry.id,
          file: entry.file,
          sha256: entry.sha256,
          bytes: entry.bytes,
        }))
      );
    }
  }

  if (!manifest) {
    throw new Error("real corpus loader benchmark recorded no runs");
  }

  const records = firstRecords;
  const integrityOk =
    records.length > 0 &&
    records.every((record, index) => {
      const entry = selected[index];

      return (
        entry !== undefined &&
        record.sha256 === entry.sha256 &&
        record.bytes === entry.bytes
      );
    });
  const complete =
    manifest.entries.length > 0 && selected.length > 0 && integrityOk;
  const evidence: EvidenceSummary = {
    status: complete ? "complete" : "incomplete",
    complete,
    truncated: "none",
    missing: complete ? [] : ["real-corpus-selection-empty-or-mismatch"],
  };
  const correctness: WorkloadRecord["correctness"] = complete
    ? "correct"
    : "incorrect";
  const failureCodes = manifest.failures.map((entry) => entry.error);
  const cacheStats = cache.stats();
  const inputBytes = records.reduce((sum, record) => sum + record.bytes, 0);
  const outputBytes = Buffer.byteLength(JSON.stringify(records), "utf8");
  const totalMs = totalMsOf(durations);
  const notes = [
    "hits/evictions 为重复运行期间只读 LRU 读取缓存的累计值",
    "parse = 每次重复的 manifest JSON 解析 1 次 + 每个选中 bundle 的 classify Babel 解析 1 次（共 repeat × (1 + selected) 次）",
  ];

  if (typeof limit === "number" && selected.length < manifest.entries.length) {
    notes.push(
      `selection-limited:${selected.length}/${manifest.entries.length}`
    );
  }

  return {
    workload: "real-corpus-loader",
    corpus: "real",
    label: `real-corpus-loader:${selected.length}`,
    inputHash,
    error: MISSING_NA,
    notes,
    counters: {
      parse: parseAttempts,
      pass: 1,
      round: options.repeat,
      hits: cacheStats.hits,
      evictions: cacheStats.evictions,
    },
    latency: summarizeLatency(durations),
    memory: {
      peakRssKb: peakRssKb(),
      rssScope: "process-cumulative",
      timeout: false,
      wallMs: totalMs,
      throughput: summarizeThroughput(
        inputBytes * options.repeat,
        totalMs,
        "bytes/s"
      ),
    },
    outputSize: {
      inputBytes,
      outputBytes,
      ratio: ratioMetric(outputBytes, inputBytes),
    },
    correctness,
    refusals: refusalSummary(failureCodes),
    evidence,
    determinism: determinismFromRuns(runs),
  } satisfies WorkloadRecord;
}

/** 供调用方将测量异常折叠成显式 n/a / inconclusive 记录。 */
export function safeMissingRecord(
  workload: WorkloadRecord["workload"],
  corpus: CorpusKind,
  label: string,
  inputHash: string,
  repeat: number,
  error: unknown,
  timeout: boolean | "n/a" | "inconclusive" = "inconclusive"
) {
  const reason = error instanceof Error ? error.message : String(error);
  return missingWorkloadRecord({
    workload,
    corpus,
    label,
    inputHash,
    reason,
    repeat,
    timeout,
  });
}

/** 复用 cfa-scale-benchmark 框架，测量合成菱形链上的 CFA 成本。 */
export interface CfaBenchmarkOptions {
  repeat: number;
  nodes?: number;
}

export async function measureCfaDiamond(options: CfaBenchmarkOptions) {
  const nodes = options.nodes ?? 5000;
  if (!Number.isSafeInteger(nodes) || nodes < 6 || nodes > 1_000_000) {
    throw new TypeError(
      "cfa benchmark nodes must be an integer in [6, 1000000]"
    );
  }

  const blocks = Math.max(1, Math.floor((nodes - 2) / 4));
  const fixture = buildDiamondChain(blocks);
  const analyze = await loadAnalyzer(false);
  const durations: number[] = [];
  const runs: DeterminismRun[] = [];
  let first: ReturnType<typeof analyze> | null = null;

  for (let index = 0; index < options.repeat; index++) {
    const measured = await timed(() =>
      analyze(fixture, { callgraph: fixture.callgraph })
    );
    const result = measured.value;
    const summary = {
      complete: result.complete,
      functions: result.functions.length,
      converged: result.functions.every((entry) => entry.converged === true),
      maxDominatorDepth: result.functions.reduce((max, entry) => {
        for (const depth of Object.values(entry.dominatorDepth)) {
          if (Number.isFinite(depth) && depth > max) {
            max = depth;
          }
        }
        return max;
      }, 0),
    };
    const run: DeterminismRun = {
      outputHash: hashJson(summary),
      auditHash: hashJson(result.limitations),
      status: summary.complete && summary.converged ? "complete" : "incomplete",
      decisionOrderHash: hashJson(
        result.functions.map((entry) => ({
          id: entry.cfgId,
          converged: entry.converged,
        }))
      ),
    };

    durations.push(measured.ms);
    runs.push(run);
    first ??= result;
  }

  if (!first) {
    throw new Error("CFA benchmark recorded no runs");
  }

  const complete =
    first.complete === true &&
    first.functions.every((entry) => entry.converged === true);
  const totalMs = totalMsOf(durations);
  const inputBytes = fixture.program.nodes.length;

  return {
    workload: "cfa-analysis" as const,
    corpus: "synthetic" as const,
    label: `cfa-diamond:${nodes}`,
    inputHash: sha256(stableStringify({ nodes, blocks })),
    error: MISSING_NA,
    notes: [
      "复用 cfa-scale-benchmark 的 buildDiamondChain / loadAnalyzer",
      "result 摘要只包含可序列化的收敛与支配深度指标",
    ],
    counters: {
      parse: MISSING_NA,
      pass: MISSING_NA,
      round: options.repeat,
      hits: MISSING_NA,
      evictions: MISSING_NA,
    },
    latency: summarizeLatency(durations, { incomplete: !complete }),
    memory: {
      peakRssKb: peakRssKb(),
      rssScope: "process-cumulative",
      timeout: false,
      wallMs: totalMs,
      throughput: summarizeThroughput(
        fixture.program.nodes.length * options.repeat,
        totalMs,
        "items/s"
      ),
    },
    outputSize: {
      inputBytes,
      outputBytes: Buffer.byteLength(JSON.stringify(first), "utf8"),
      ratio: ratioMetric(
        Buffer.byteLength(JSON.stringify(first), "utf8"),
        inputBytes
      ),
    },
    correctness: complete ? ("correct" as const) : ("inconclusive" as const),
    refusals: refusalSummary((first.limitations ?? []).map(String)),
    evidence: {
      status: complete ? ("complete" as const) : ("incomplete" as const),
      complete,
      truncated: complete ? ("none" as const) : ("truncated" as const),
      missing: complete ? [] : ["cfa-not-complete"],
    },
    determinism: determinismFromRuns(runs),
  } satisfies WorkloadRecord;
}

/** 复用 investigate-bundle-benchmark 框架测量真实 bundle 的只读洞察成本。 */
export interface InvestigateBundleMeasurementOptions {
  file: string;
  label?: string;
  repeat: number;
  configName?: string;
}

export async function measureInvestigateBundle(
  options: InvestigateBundleMeasurementOptions
) {
  const configName = options.configName ?? "default";
  const durations: number[] = [];
  const runs: DeterminismRun[] = [];
  let firstRow: Awaited<ReturnType<typeof measureInvestigateFile>> | null =
    null;

  for (let index = 0; index < options.repeat; index++) {
    const measured = await timed(() =>
      measureInvestigateFile(options.file, configName, 1)
    );
    const row = measured.value;
    const duration = row.durations[0] ?? measured.ms;
    const stable = {
      complete: row.complete,
      assessment: row.assessment,
      risk: row.risk,
      reasons: row.reasons,
      limitations: row.limitations,
      functions: row.functions,
      analyses: row.analyses,
    };
    const run: DeterminismRun = {
      outputHash: hashJson(stable),
      auditHash: hashJson({
        limitations: row.limitations,
        reasons: row.reasons,
        functions: row.functions,
      }),
      status: row.complete ? "complete" : "incomplete",
      decisionOrderHash: hashJson(row.reasons),
    };

    durations.push(duration);
    runs.push(run);
    firstRow ??= row;
  }

  if (!firstRow) {
    throw new Error("investigate bundle benchmark recorded no runs");
  }

  const complete = firstRow.complete === true;
  const inputBytes = firstRow.bytes;
  const outputBytes = Buffer.byteLength(JSON.stringify(firstRow), "utf8");
  const totalMs = totalMsOf(durations);
  const limitations = firstRow.limitations ?? [];

  return {
    workload: "investigate-bundle" as const,
    corpus: "real" as const,
    label: options.label ?? `investigate:${firstRow.file}`,
    inputHash: hashOrInconclusive(firstRow.sha256),
    error: MISSING_NA,
    notes: [
      "复用 investigate-bundle-benchmark 的 measureInvestigateFile 框架",
      `config=${configName}`,
    ],
    counters: {
      parse: MISSING_NA,
      pass: MISSING_NA,
      round: options.repeat,
      hits: MISSING_NA,
      evictions: MISSING_NA,
    },
    latency: summarizeLatency(durations, { incomplete: !complete }),
    memory: {
      peakRssKb: firstRow.peakRssKb,
      rssScope: "process-cumulative",
      timeout: false,
      wallMs: totalMs,
      throughput: summarizeThroughput(
        inputBytes * options.repeat,
        totalMs,
        "bytes/s"
      ),
    },
    outputSize: {
      inputBytes,
      outputBytes,
      ratio: ratioMetric(outputBytes, inputBytes),
    },
    correctness: complete ? ("correct" as const) : ("inconclusive" as const),
    refusals: {
      status: "n/a" as const,
      count: MISSING_NA,
      codes: [],
    },
    evidence: {
      status: complete ? ("complete" as const) : ("incomplete" as const),
      complete,
      truncated: complete ? ("none" as const) : ("inconclusive" as const),
      missing: complete
        ? []
        : ["investigate-incomplete", ...limitations.map(String)],
    },
    determinism: determinismFromRuns(runs),
  } satisfies WorkloadRecord;
}
