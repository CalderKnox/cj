import { performance } from "node:perf_hooks";
/* oxlint-disable jsdoc-js/require-jsdoc, landmines/no-explicit-return-types, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions, promise/avoid-new -- performance experiments parse untrusted corpus metadata and measure controlled reuse without changing evidence execution */

import { parse } from "@babel/parser";
import { analyzeProgram } from "@cj/analysis";
import { sourceHash } from "@cj/analysis/dynamic.js";
import { createQuickJSSandbox } from "@cj/engine/quickjs-sandbox.js";

import {
  defaultCorpusRoot,
  loadRealCorpus,
  readBundleSource,
} from "../reconstruction/real-corpus.js";
import type { RealCorpusEntry } from "../reconstruction/real-corpus.js";
import { hashJson, stableStringify } from "../vv/harness/stable.js";
import {
  MISSING_INCONCLUSIVE,
  MISSING_NA,
  summarizeLatency,
} from "./perf-metrics.js";
import type { ExperimentRecord, LatencySummary } from "./perf-metrics.js";
import {
  SYNTHETIC_ANALYSIS_CODE,
  SYNTHETIC_ANALYSIS_LAYERS,
  createReadOnlyBundleCache,
  mapBounded,
} from "./perf-workloads.js";

async function timed<T>(operation: () => Promise<T> | T) {
  const started = performance.now();
  const value = await operation();
  return { value, ms: performance.now() - started };
}

function selectEntries(
  entries: readonly RealCorpusEntry[],
  limit: number | "n/a" | undefined
) {
  return typeof limit === "number" ? entries.slice(0, limit) : entries;
}

function passHash(records: readonly unknown[]) {
  return hashJson(records);
}

function repeatedStable(values: readonly string[]) {
  return values.length > 0 && values.every((value) => value === values[0]);
}

function auditHashOf(
  records: readonly {
    id: string;
    sha256: string;
    bytes: number;
  }[]
) {
  return hashJson(
    records.map((entry) => ({
      id: entry.id,
      sha256: entry.sha256,
      bytes: entry.bytes,
    }))
  );
}

function orderHashOf(records: readonly { id: string }[]) {
  return hashJson(records.map((entry) => entry.id));
}

function experimentIdentity(input: {
  baselineOutputHashes: readonly string[];
  candidateOutputHashes: readonly string[];
  baselineAuditHashes: readonly string[];
  candidateAuditHashes: readonly string[];
  baselineStatus: ExperimentRecord["baselineStatus"];
  candidateStatus: ExperimentRecord["candidateStatus"];
}) {
  const baselineRepeatsStable =
    repeatedStable(input.baselineOutputHashes) &&
    repeatedStable(input.baselineAuditHashes);
  const candidateRepeatsStable =
    repeatedStable(input.candidateOutputHashes) &&
    repeatedStable(input.candidateAuditHashes);
  const baselineOutputHash = input.baselineOutputHashes[0] ?? MISSING_NA;
  const candidateOutputHash = input.candidateOutputHashes[0] ?? MISSING_NA;
  const baselineAuditHash = input.baselineAuditHashes[0] ?? MISSING_NA;
  const candidateAuditHash = input.candidateAuditHashes[0] ?? MISSING_NA;
  const identityPreserved =
    baselineRepeatsStable &&
    candidateRepeatsStable &&
    typeof baselineOutputHash === "string" &&
    baselineOutputHash === candidateOutputHash &&
    typeof baselineAuditHash === "string" &&
    baselineAuditHash === candidateAuditHash &&
    input.baselineStatus === input.candidateStatus;

  return {
    baselineOutputHash,
    candidateOutputHash,
    baselineAuditHash,
    candidateAuditHash,
    baselineStatus: baselineRepeatsStable
      ? input.baselineStatus
      : ("unstable" as const),
    candidateStatus: candidateRepeatsStable
      ? input.candidateStatus
      : ("unstable" as const),
    identityPreserved,
  };
}

function emptyLatency(): LatencySummary {
  return summarizeLatency([]);
}

/** 构造缺失实验记录；用于真实语料缺失等失败关闭场景。 */
export function missingExperiment(
  name: ExperimentRecord["name"],
  corpus: ExperimentRecord["corpus"],
  concurrency: number | "n/a" | "inconclusive",
  note: string
): ExperimentRecord {
  return {
    name,
    corpus,
    status: "inconclusive",
    identityPreserved: MISSING_INCONCLUSIVE,
    baselineOutputHash: MISSING_NA,
    candidateOutputHash: MISSING_NA,
    baselineAuditHash: MISSING_NA,
    candidateAuditHash: MISSING_NA,
    baselineDecisionOrderHash: MISSING_NA,
    candidateDecisionOrderHash: MISSING_NA,
    baselineStatus: "inconclusive",
    candidateStatus: "inconclusive",
    orderPreserved: MISSING_INCONCLUSIVE,
    concurrency,
    cache: {
      hits: MISSING_NA,
      misses: MISSING_NA,
      evictions: MISSING_NA,
    },
    latency: { baseline: emptyLatency(), candidate: emptyLatency() },
    notes: [note],
  };
}

export interface ReadOnlyCacheExperimentOptions {
  root?: string;
  limit?: number | "n/a";
  repeat: number;
  cacheEntries?: number;
}

/**
 * 只读 hash/read cache 对照实验。
 *
 * 基线每次运行重新读取并由 loader 校验；候选使用绑定 root / 条目元数据 /
 * bounds 的 LRU 只读缓存。两者输出哈希与顺序必须完全一致，否则实验失败。
 */
export async function measureReadOnlyCacheExperiment(
  options: ReadOnlyCacheExperimentOptions
) {
  const root = options.root ?? defaultCorpusRoot();
  const manifest = loadRealCorpus(root);
  const selected = selectEntries(manifest.entries, options.limit);

  if (selected.length === 0) {
    throw new Error("read-only cache experiment selected no entries");
  }

  const bounds = {
    minBytes: manifest.minBytes,
    maxBytes: manifest.maxBytes,
  };
  const readEntry = (entry: RealCorpusEntry) => {
    const source = readBundleSource(root, entry, bounds);

    return {
      id: entry.id,
      sha256: entry.sha256,
      bytes: entry.bytes,
      sourceHash: hashJson({ source }),
    };
  };
  const baselineDurations: number[] = [];
  const candidateDurations: number[] = [];
  const baselineHashes: string[] = [];
  const candidateHashes: string[] = [];
  const baselineAuditHashes: string[] = [];
  const candidateAuditHashes: string[] = [];
  const baselineOrderHashes: string[] = [];
  const candidateOrderHashes: string[] = [];
  let baselineIds: string[] = [];
  let candidateIds: string[] = [];
  const cache = createReadOnlyBundleCache(
    options.cacheEntries ?? Math.max(8, selected.length)
  );

  for (let index = 0; index < options.repeat; index++) {
    const baseline = await timed(() => selected.map(readEntry));
    baselineDurations.push(baseline.ms);
    baselineHashes.push(passHash(baseline.value));
    baselineAuditHashes.push(auditHashOf(baseline.value));
    baselineOrderHashes.push(orderHashOf(baseline.value));
    const baselineRecord = baseline.value;
    baselineIds = baselineRecord.map((entry) => entry.id);

    const candidate = await timed(() =>
      selected.map((entry) => {
        const cached = cache.read(root, entry, bounds);

        return {
          id: entry.id,
          sha256: cached.sha256,
          bytes: cached.bytes,
          sourceHash: hashJson({ source: cached.source }),
        };
      })
    );
    candidateDurations.push(candidate.ms);
    candidateHashes.push(passHash(candidate.value));
    candidateAuditHashes.push(auditHashOf(candidate.value));
    candidateOrderHashes.push(orderHashOf(candidate.value));
    const candidateRecord = candidate.value;
    candidateIds = candidateRecord.map((entry) => entry.id);
  }

  const identity = experimentIdentity({
    baselineOutputHashes: baselineHashes,
    candidateOutputHashes: candidateHashes,
    baselineAuditHashes,
    candidateAuditHashes,
    baselineStatus: "complete",
    candidateStatus: "complete",
  });
  const baselineDecisionOrderHash = baselineOrderHashes[0] ?? MISSING_NA;
  const candidateDecisionOrderHash = candidateOrderHashes[0] ?? MISSING_NA;
  const orderPreserved =
    repeatedStable(baselineOrderHashes) &&
    repeatedStable(candidateOrderHashes) &&
    typeof baselineDecisionOrderHash === "string" &&
    baselineDecisionOrderHash === candidateDecisionOrderHash &&
    baselineIds.length === candidateIds.length &&
    baselineIds.every((id, index) => id === candidateIds[index]);
  const stats = cache.stats();
  const status =
    identity.identityPreserved && orderPreserved
      ? ("pass" as const)
      : ("fail" as const);

  return {
    name: "read-only-corpus-cache",
    corpus: "real",
    status,
    ...identity,
    baselineDecisionOrderHash,
    candidateDecisionOrderHash,
    orderPreserved,
    concurrency: 1,
    cache: {
      hits: stats.hits,
      misses: stats.misses,
      evictions: stats.evictions,
    },
    latency: {
      baseline: summarizeLatency(baselineDurations),
      candidate: summarizeLatency(candidateDurations),
    },
    notes: [
      "缓存键绑定 root / entry 元数据 / sha256 / bytes / bounds；LRU 命中刷新",
      "命中前重新核对源码 sha256 与字节数；不一致 fail-closed",
      "比较每次重复的输出 / audit / status / decision order hash 与输入顺序",
      "只读缓存实验不改变默认 real-corpus loader",
    ],
  } satisfies ExperimentRecord;
}

export interface BoundedConcurrencyExperimentOptions {
  root?: string;
  limit?: number | "n/a";
  repeat: number;
  concurrency: number;
  cacheEntries?: number;
}

/**
 * 有界语料并发实验；保持输入顺序与输出哈希，且不改变任何重复验证执行。
 */
export async function measureBoundedConcurrencyExperiment(
  options: BoundedConcurrencyExperimentOptions
) {
  if (!Number.isSafeInteger(options.concurrency) || options.concurrency <= 0) {
    throw new TypeError("concurrency must be a positive integer");
  }

  const root = options.root ?? defaultCorpusRoot();
  const manifest = loadRealCorpus(root);
  const selected = selectEntries(manifest.entries, options.limit);

  if (selected.length === 0) {
    throw new Error("bounded concurrency experiment selected no entries");
  }

  const bounds = {
    minBytes: manifest.minBytes,
    maxBytes: manifest.maxBytes,
  };
  const baselineCache = createReadOnlyBundleCache(
    options.cacheEntries ?? Math.max(8, selected.length)
  );
  const candidateCache = createReadOnlyBundleCache(
    options.cacheEntries ?? Math.max(8, selected.length)
  );
  const work = async (
    cache: ReturnType<typeof createReadOnlyBundleCache>,
    entry: RealCorpusEntry
  ) => {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    const cached = cache.read(root, entry, bounds);

    return {
      id: entry.id,
      sha256: cached.sha256,
      bytes: cached.bytes,
      sourceHash: hashJson({ source: cached.source }),
    };
  };
  const baselineDurations: number[] = [];
  const candidateDurations: number[] = [];
  const baselineHashes: string[] = [];
  const candidateHashes: string[] = [];
  const baselineAuditHashes: string[] = [];
  const candidateAuditHashes: string[] = [];
  const baselineOrderHashes: string[] = [];
  const candidateOrderHashes: string[] = [];
  let baselineIds: string[] = [];
  let candidateIds: string[] = [];

  for (let index = 0; index < options.repeat; index++) {
    const baseline = await timed(async () => {
      const records = [];

      for (const entry of selected) {
        records.push(await work(baselineCache, entry));
      }

      return records;
    });
    baselineDurations.push(baseline.ms);
    baselineHashes.push(passHash(baseline.value));
    baselineAuditHashes.push(auditHashOf(baseline.value));
    baselineOrderHashes.push(orderHashOf(baseline.value));
    const baselineRecord = baseline.value;
    baselineIds = baselineRecord.map((entry) => entry.id);

    const candidate = await timed(() =>
      mapBounded(selected, options.concurrency, (entry) =>
        work(candidateCache, entry)
      )
    );
    candidateDurations.push(candidate.ms);
    candidateHashes.push(passHash(candidate.value));
    candidateAuditHashes.push(auditHashOf(candidate.value));
    candidateOrderHashes.push(orderHashOf(candidate.value));
    const candidateRecord = candidate.value;
    candidateIds = candidateRecord.map((entry) => entry.id);
  }

  const identity = experimentIdentity({
    baselineOutputHashes: baselineHashes,
    candidateOutputHashes: candidateHashes,
    baselineAuditHashes,
    candidateAuditHashes,
    baselineStatus: "complete",
    candidateStatus: "complete",
  });
  const baselineDecisionOrderHash = baselineOrderHashes[0] ?? MISSING_NA;
  const candidateDecisionOrderHash = candidateOrderHashes[0] ?? MISSING_NA;
  const orderPreserved =
    repeatedStable(baselineOrderHashes) &&
    repeatedStable(candidateOrderHashes) &&
    typeof baselineDecisionOrderHash === "string" &&
    baselineDecisionOrderHash === candidateDecisionOrderHash &&
    baselineIds.length === candidateIds.length &&
    baselineIds.every((id, index) => id === candidateIds[index]);
  const stats = candidateCache.stats();

  return {
    name: "bounded-corpus-concurrency",
    corpus: "real",
    status:
      identity.identityPreserved && orderPreserved
        ? ("pass" as const)
        : ("fail" as const),
    ...identity,
    baselineDecisionOrderHash,
    candidateDecisionOrderHash,
    orderPreserved,
    concurrency: options.concurrency,
    cache: {
      hits: stats.hits,
      misses: stats.misses,
      evictions: stats.evictions,
    },
    latency: {
      baseline: summarizeLatency(baselineDurations),
      candidate: summarizeLatency(candidateDurations),
    },
    notes: [
      "有界并发仅改变调度，保持输入顺序与输出哈希",
      `concurrency=${options.concurrency}`,
      "比较每次重复的输出 / audit / status / decision order hash",
      "重复验证所需执行未被合并或跳过",
    ],
  } satisfies ExperimentRecord;
}

export interface SnapshotReuseExperimentOptions {
  code?: string;
  repeat: number;
}

/**
 * 受控 snapshot 复用实验：比较每次重新 parse+analyze 与复用同一 AST 快照。
 * 报告 / audit / findings 顺序必须完全一致，且产品默认入口不变。
 */
export async function measureSnapshotReuseExperiment(
  options: SnapshotReuseExperimentOptions
) {
  const code = options.code ?? SYNTHETIC_ANALYSIS_CODE;
  const baselineDurations: number[] = [];
  const candidateDurations: number[] = [];
  const baselineHashes: string[] = [];
  const candidateHashes: string[] = [];
  const baselineAuditHashes: string[] = [];
  const candidateAuditHashes: string[] = [];
  const baselineOrderHashes: string[] = [];
  const candidateOrderHashes: string[] = [];
  const baselineStatuses: string[] = [];
  const candidateStatuses: string[] = [];

  const analysisOptions = {
    cpg: false as const,
    analyses: [...SYNTHETIC_ANALYSIS_LAYERS],
    sourceHash: sourceHash(code),
  };
  const auditOf = (report: ReturnType<typeof analyzeProgram>) =>
    hashJson({
      complete: report.complete,
      errors: report.errors,
      limitations: report.limitations,
      summary: report.summary,
    });

  for (let index = 0; index < options.repeat; index++) {
    const baseline = await timed(() => analyzeProgram(code, analysisOptions));
    baselineDurations.push(baseline.ms);
    baselineHashes.push(hashJson(baseline.value));
    baselineAuditHashes.push(auditOf(baseline.value));
    baselineOrderHashes.push(hashJson(baseline.value.findings));
    baselineStatuses.push(baseline.value.complete ? "complete" : "incomplete");
  }

  const snapshot = parse(code, {
    sourceType: "script",
    allowReturnOutsideFunction: true,
  });

  for (let index = 0; index < options.repeat; index++) {
    const candidate = await timed(() =>
      analyzeProgram(snapshot, analysisOptions)
    );
    candidateDurations.push(candidate.ms);
    candidateHashes.push(hashJson(candidate.value));
    candidateAuditHashes.push(auditOf(candidate.value));
    candidateOrderHashes.push(hashJson(candidate.value.findings));
    candidateStatuses.push(
      candidate.value.complete ? "complete" : "incomplete"
    );
  }

  const baselineStatus = baselineStatuses[0] ?? "inconclusive";
  const candidateStatus = candidateStatuses[0] ?? "inconclusive";
  const statusesStable =
    repeatedStable(baselineStatuses) && repeatedStable(candidateStatuses);
  const identity = experimentIdentity({
    baselineOutputHashes: baselineHashes,
    candidateOutputHashes: candidateHashes,
    baselineAuditHashes,
    candidateAuditHashes,
    baselineStatus: statusesStable
      ? (baselineStatus as ExperimentRecord["baselineStatus"])
      : "unstable",
    candidateStatus: statusesStable
      ? (candidateStatus as ExperimentRecord["candidateStatus"])
      : "unstable",
  });
  const baselineDecisionOrderHash = baselineOrderHashes[0] ?? MISSING_NA;
  const candidateDecisionOrderHash = candidateOrderHashes[0] ?? MISSING_NA;
  const orderPreserved =
    repeatedStable(baselineOrderHashes) &&
    repeatedStable(candidateOrderHashes) &&
    typeof baselineDecisionOrderHash === "string" &&
    baselineDecisionOrderHash === candidateDecisionOrderHash;

  return {
    name: "controlled-snapshot-reuse",
    corpus: "synthetic",
    status:
      identity.identityPreserved && orderPreserved
        ? ("pass" as const)
        : ("fail" as const),
    ...identity,
    baselineDecisionOrderHash,
    candidateDecisionOrderHash,
    orderPreserved,
    concurrency: 1,
    cache: {
      hits: MISSING_NA,
      misses: MISSING_NA,
      evictions: MISSING_NA,
    },
    latency: {
      baseline: summarizeLatency(baselineDurations),
      candidate: summarizeLatency(candidateDurations),
    },
    notes: [
      "候选复用单一 parsed snapshot，比较 analyzeProgram 输出 / audit / status / findings 顺序哈希",
      "仅实验；默认 analyzeProgram 仍自行解析输入",
    ],
  } satisfies ExperimentRecord;
}

export interface RuntimeReuseExperimentOptions {
  repeat: number;
}

/**
 * 受控 runtime/sandbox 复用实验：同一 sandbox 依次处理多个源码，但每个
 * 源码仍通过 `prepareReplays` 在两个全新 VM 中各执行一次。
 */
export async function measureRuntimeReuseExperiment(
  options: RuntimeReuseExperimentOptions
) {
  const sources = ["1 + 1", "2 + 2", "3 + 3"];
  const limits = {
    timeoutMs: 1000,
    maxReplayExecutions: 16,
    maxReplayTotalBytes: 32_000,
  };
  const baselineDurations: number[] = [];
  const candidateDurations: number[] = [];
  const baselineHashes: string[] = [];
  const candidateHashes: string[] = [];
  const baselineAuditHashes: string[] = [];
  const candidateAuditHashes: string[] = [];
  const baselineOrderHashes: string[] = [];
  const candidateOrderHashes: string[] = [];
  const baselineStatuses: ExperimentRecord["baselineStatus"][] = [];
  const candidateStatuses: ExperimentRecord["candidateStatus"][] = [];
  let baselineExecutions = 0;
  let candidateExecutions = 0;
  let candidateChecks = 0;
  let candidateHits = 0;
  let baselineIds: string[] = [];
  let candidateIds: string[] = [];
  const expectedExecutions = sources.length * 2;

  for (let index = 0; index < options.repeat; index++) {
    const baseline = await timed(async () => {
      const outcomes = [];
      let executions = 0;
      let checks = 0;

      for (const source of sources) {
        const sandbox = await createQuickJSSandbox(limits);
        await sandbox.prepareReplays([source]);
        const outcome = sandbox.evaluate(source);
        const stats = sandbox.stats();
        executions += stats.replay.executions;
        checks += stats.doubleRun.checked;
        outcomes.push({
          source,
          ok: outcome.ok,
          value: outcome.ok ? outcome.value : null,
        });
      }

      return { outcomes, executions, checks };
    });
    baselineDurations.push(baseline.ms);
    baselineHashes.push(hashJson(baseline.value.outcomes));
    baselineAuditHashes.push(
      hashJson({
        executions: baseline.value.executions,
        checks: baseline.value.checks,
      })
    );
    baselineOrderHashes.push(
      hashJson(baseline.value.outcomes.map((entry) => entry.source))
    );
    baselineStatuses.push(
      baseline.value.executions === expectedExecutions &&
        baseline.value.checks === sources.length
        ? "complete"
        : "incomplete"
    );
    baselineExecutions = baseline.value.executions;
    baselineIds = baseline.value.outcomes.map((entry) => entry.source);

    const candidate = await timed(async () => {
      const sandbox = await createQuickJSSandbox(limits);
      await sandbox.prepareReplays(sources);
      const outcomes = sources.map((source) => {
        const outcome = sandbox.evaluate(source);

        return {
          source,
          ok: outcome.ok,
          value: outcome.ok ? outcome.value : null,
        };
      });
      const beforeHit = sandbox.stats().replay.executions;
      await sandbox.prepareReplays([sources[0] ?? ""]);
      const afterHit = sandbox.stats().replay.executions;
      const stats = sandbox.stats();

      return {
        outcomes,
        executions: stats.replay.executions,
        checks: stats.doubleRun.checked,
        hit: afterHit === beforeHit ? 1 : 0,
      };
    });
    candidateDurations.push(candidate.ms);
    candidateHashes.push(hashJson(candidate.value.outcomes));
    candidateAuditHashes.push(
      hashJson({
        executions: candidate.value.executions,
        checks: candidate.value.checks,
      })
    );
    candidateOrderHashes.push(
      hashJson(candidate.value.outcomes.map((entry) => entry.source))
    );
    candidateStatuses.push(
      candidate.value.executions === expectedExecutions &&
        candidate.value.checks === sources.length
        ? "complete"
        : "incomplete"
    );
    candidateExecutions = candidate.value.executions;
    candidateChecks = candidate.value.checks;
    candidateHits += candidate.value.hit;
    candidateIds = candidate.value.outcomes.map((entry) => entry.source);
  }

  const identity = experimentIdentity({
    baselineOutputHashes: baselineHashes,
    candidateOutputHashes: candidateHashes,
    baselineAuditHashes,
    candidateAuditHashes,
    baselineStatus: repeatedStable(baselineStatuses)
      ? (baselineStatuses[0] ?? "inconclusive")
      : "unstable",
    candidateStatus: repeatedStable(candidateStatuses)
      ? (candidateStatuses[0] ?? "inconclusive")
      : "unstable",
  });
  const baselineDecisionOrderHash = baselineOrderHashes[0] ?? MISSING_NA;
  const candidateDecisionOrderHash = candidateOrderHashes[0] ?? MISSING_NA;
  const orderPreserved =
    repeatedStable(baselineOrderHashes) &&
    repeatedStable(candidateOrderHashes) &&
    typeof baselineDecisionOrderHash === "string" &&
    baselineDecisionOrderHash === candidateDecisionOrderHash &&
    baselineIds.length === candidateIds.length &&
    baselineIds.every((id, index) => id === candidateIds[index]);
  const evidenceExecutionsPreserved =
    baselineStatuses.every((status) => status === "complete") &&
    candidateStatuses.every((status) => status === "complete");

  return {
    name: "controlled-runtime-reuse",
    corpus: "synthetic",
    status:
      identity.identityPreserved &&
      orderPreserved &&
      evidenceExecutionsPreserved
        ? ("pass" as const)
        : ("fail" as const),
    ...identity,
    baselineDecisionOrderHash,
    candidateDecisionOrderHash,
    orderPreserved,
    concurrency: 1,
    cache: {
      hits: candidateHits,
      misses: sources.length,
      evictions: MISSING_INCONCLUSIVE,
    },
    latency: {
      baseline: summarizeLatency(baselineDurations),
      candidate: summarizeLatency(candidateDurations),
    },
    notes: [
      "复用 sandbox 对象，但 prepareReplays 仍为每个源码在两个全新 VM 中各执行一次",
      `replay executions baseline=${baselineExecutions} candidate=${candidateExecutions} checks=${candidateChecks}`,
    ],
  } satisfies ExperimentRecord;
}

/** 验证有界并发调度器本身：最大在途数不超过上限且顺序稳定。 */
export async function measureConcurrencyScheduler() {
  const tasks = [0, 1, 2, 3, 4, 5];
  const concurrency = 3;
  let active = 0;
  let maximum = 0;
  const order: number[] = [];
  const results = await mapBounded(tasks, concurrency, async (item) => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    order.push(item);
    active -= 1;

    return item * 2;
  });

  return {
    results,
    order,
    maximumActive: maximum,
    respectsLimit: maximum <= concurrency,
    preservesOrder: results.every((value, index) => value === index * 2),
    stable:
      stableStringify(results) ===
      stableStringify(tasks.map((item) => item * 2)),
  };
}
