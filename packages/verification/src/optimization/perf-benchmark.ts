/* oxlint-disable jsdoc-js/require-jsdoc, landmines/no-explicit-return-types, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- performance benchmark CLI parses untrusted arguments and assembles validated report payloads at one boundary */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  defaultCorpusRoot,
  loadRealCorpus,
  readBundleSource,
} from "../reconstruction/real-corpus.js";
import { hashJson, sha256 } from "../vv/harness/stable.js";
import {
  measureCfgFrontierExperiment,
  measureCut3Experiment,
  measureOpFactsExperiment,
} from "./perf-capabilities.js";
import {
  measureBoundedConcurrencyExperiment,
  measureReadOnlyCacheExperiment,
  measureRuntimeReuseExperiment,
  measureSnapshotReuseExperiment,
  missingExperiment,
} from "./perf-experiments.js";
import {
  MISSING_NA,
  PERF_REPORT_ENGINE,
  PERF_REPORT_SCHEMA_VERSION,
  DEFAULT_COST_GATE_THRESHOLDS,
  capabilityIds,
  captureEnvironmentIdentity,
  check,
  environmentIdentityHash,
  hashReportPayload,
  markLatencyIncomplete,
  summarizeGate,
  unmeasuredCapabilityDecision,
  validatePerformanceReport,
} from "./perf-metrics.js";
import type {
  CapabilityDecision,
  CapabilityId,
  CorpusKind,
  GateCheck,
  PerformanceReport,
  PerfRunConfig,
  RunMode,
  WorkloadKind,
  WorkloadRecord,
} from "./perf-metrics.js";
import {
  measureCfaDiamond,
  measureEquivalenceReplay,
  measureInvestigateBundle,
  measureQuickJSCache,
  measureRealCorpusLoader,
  measureRebuildCode,
  measureAnalysisCode,
  safeMissingRecord,
  SYNTHETIC_ANALYSIS_CODE,
  SYNTHETIC_EQUIVALENCE_ORIGINAL,
  SYNTHETIC_EQUIVALENCE_RESTORED,
  SYNTHETIC_REBUILD_BEHAVIOR,
  SYNTHETIC_REBUILD_CODE,
} from "./perf-workloads.js";

const MAX_REPEAT = 1000;
const MAX_TIMEOUT_MS = 86_400_000;
const MAX_OLD_SPACE_MB = 1_048_576;
const MAX_LIMIT = 1_000_000;
const MAX_CONCURRENCY = 1024;

export interface BenchmarkOptions {
  mode?: RunMode;
  corpora?: CorpusKind[];
  repeat?: number;
  corpusLimit?: number | "n/a";
  concurrency?: number;
  optIn?: CapabilityId[];
  root?: string;
  timeoutMs?: number;
  maxOldSpaceMb?: number;
  rssBudgetKb?: number | "n/a";
  realBundles?: boolean;
  cfa?: boolean;
  cfaNodes?: number;
  investigateBundle?: boolean;
}

function validateBenchmarkOptions(options: BenchmarkOptions) {
  const mode = options.mode ?? "fast";

  if (mode !== "fast" && mode !== "heavy") {
    throw new TypeError("mode must be fast or heavy");
  }

  const corpora = options.corpora ?? ["synthetic", "real"];

  if (!Array.isArray(corpora) || corpora.length === 0) {
    throw new TypeError("corpora must be a non-empty array");
  }

  for (const corpus of corpora) {
    if (corpus !== "synthetic" && corpus !== "real") {
      throw new TypeError("corpora entries must be synthetic or real");
    }
  }

  if (new Set(corpora).size !== corpora.length) {
    throw new TypeError("corpora must not contain duplicates");
  }

  const repeat = options.repeat ?? 2;

  if (!Number.isSafeInteger(repeat) || repeat < 2 || repeat > MAX_REPEAT) {
    throw new TypeError(`repeat must be an integer in [2, ${MAX_REPEAT}]`);
  }

  const corpusLimit = options.corpusLimit ?? 2;

  if (
    corpusLimit !== MISSING_NA &&
    (!Number.isSafeInteger(corpusLimit) ||
      corpusLimit <= 0 ||
      corpusLimit > MAX_LIMIT)
  ) {
    throw new TypeError(
      `corpusLimit must be "n/a" or an integer in [1, ${MAX_LIMIT}]`
    );
  }

  const concurrency = options.concurrency ?? 1;

  if (
    !Number.isSafeInteger(concurrency) ||
    concurrency <= 0 ||
    concurrency > MAX_CONCURRENCY
  ) {
    throw new TypeError(
      `concurrency must be an integer in [1, ${MAX_CONCURRENCY}]`
    );
  }

  const optIn = options.optIn ?? [];

  if (!Array.isArray(optIn)) {
    throw new TypeError("optIn must be an array");
  }

  for (const capability of optIn) {
    if (!capabilityIds().includes(capability)) {
      throw new TypeError(`unknown opt-in capability: ${String(capability)}`);
    }
  }

  if (new Set(optIn).size !== optIn.length) {
    throw new TypeError("optIn must not contain duplicates");
  }

  const timeoutMs = options.timeoutMs ?? 60_000;

  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new TypeError(
      `timeoutMs must be an integer in [1, ${MAX_TIMEOUT_MS}]`
    );
  }

  const maxOldSpaceMb = options.maxOldSpaceMb ?? 4096;

  if (
    !Number.isSafeInteger(maxOldSpaceMb) ||
    maxOldSpaceMb <= 0 ||
    maxOldSpaceMb > MAX_OLD_SPACE_MB
  ) {
    throw new TypeError(
      `maxOldSpaceMb must be an integer in [1, ${MAX_OLD_SPACE_MB}]`
    );
  }

  const rssBudgetKb = options.rssBudgetKb ?? MISSING_NA;

  if (
    rssBudgetKb !== MISSING_NA &&
    (typeof rssBudgetKb !== "number" ||
      !Number.isFinite(rssBudgetKb) ||
      rssBudgetKb <= 0)
  ) {
    throw new TypeError('rssBudgetKb must be a positive number or "n/a"');
  }

  const root = options.root ?? defaultCorpusRoot();

  if (typeof root !== "string" || root.length === 0) {
    throw new TypeError("root must be a non-empty path");
  }

  const realBundles = options.realBundles ?? false;
  const cfa = options.cfa ?? false;
  const investigateBundle = options.investigateBundle ?? false;

  if (typeof realBundles !== "boolean") {
    throw new TypeError("realBundles must be boolean");
  }

  if (typeof cfa !== "boolean") {
    throw new TypeError("cfa must be boolean");
  }

  if (typeof investigateBundle !== "boolean") {
    throw new TypeError("investigateBundle must be boolean");
  }

  if (realBundles && !corpora.includes("real")) {
    throw new TypeError("realBundles requires the real corpus");
  }

  if (cfa && !corpora.includes("synthetic")) {
    throw new TypeError("cfa requires the synthetic corpus");
  }

  if (investigateBundle && !corpora.includes("real")) {
    throw new TypeError("investigateBundle requires the real corpus");
  }

  const cfaNodes = options.cfaNodes ?? 5000;

  if (!Number.isSafeInteger(cfaNodes) || cfaNodes < 6 || cfaNodes > 1_000_000) {
    throw new TypeError("cfaNodes must be an integer in [6, 1000000]");
  }

  return {
    mode,
    corpora,
    repeat,
    corpusLimit,
    concurrency,
    optIn,
    root,
    timeoutMs,
    maxOldSpaceMb,
    rssBudgetKb,
    realBundles,
    cfa,
    cfaNodes,
    investigateBundle,
  };
}

function applyTimeoutBudget(
  record: WorkloadRecord,
  timeoutMs: number
): WorkloadRecord {
  if (
    typeof record.memory.wallMs !== "number" ||
    record.memory.wallMs <= timeoutMs ||
    record.memory.timeout === true
  ) {
    return record;
  }

  return {
    ...record,
    latency: markLatencyIncomplete(record.latency),
    memory: { ...record.memory, timeout: true },
    evidence: {
      ...record.evidence,
      status: "incomplete",
      complete: false,
      missing: [...record.evidence.missing, "timeout-budget-exceeded"],
    },
    notes: [
      ...record.notes,
      `timeout budget exceeded (post-hoc, non-preemptive): ${record.memory.wallMs}ms > ${timeoutMs}ms`,
    ],
  };
}

async function captureRecord(
  workload: WorkloadKind,
  corpus: CorpusKind,
  label: string,
  inputHash: string,
  repeat: number,
  timeoutMs: number,
  operation: () => Promise<WorkloadRecord>
) {
  try {
    return applyTimeoutBudget(await operation(), timeoutMs);
  } catch (error) {
    return safeMissingRecord(workload, corpus, label, inputHash, repeat, error);
  }
}

function recordGateChecks(
  records: readonly WorkloadRecord[],
  experiments: readonly {
    name: string;
    status: "pass" | "fail" | "inconclusive";
    identityPreserved: boolean | "n/a" | "inconclusive";
    orderPreserved: boolean | "n/a" | "inconclusive";
  }[],
  capabilities: readonly CapabilityDecision[],
  config: PerfRunConfig
) {
  const semanticChecks: GateCheck[] = [];
  const determinismChecks: GateCheck[] = [];
  const evidenceChecks: GateCheck[] = [];
  const resourceChecks: GateCheck[] = [];

  for (const record of records) {
    const prefix = `${record.corpus}:${record.workload}:${record.label}`;
    semanticChecks.push(
      check(
        `${prefix}:semantic`,
        record.correctness === "correct"
          ? "pass"
          : record.correctness === "incorrect"
            ? "fail"
            : "inconclusive",
        `correctness=${record.correctness}`,
        { error: record.error, notes: record.notes }
      )
    );
    determinismChecks.push(
      check(
        `${prefix}:determinism`,
        record.determinism.identical === true
          ? "pass"
          : record.determinism.identical === false
            ? "fail"
            : "inconclusive",
        `identical=${String(record.determinism.identical)}`
      )
    );
    evidenceChecks.push(
      check(
        `${prefix}:evidence`,
        record.evidence.status === "complete"
          ? "pass"
          : record.evidence.status === "incomplete"
            ? "fail"
            : "inconclusive",
        `evidence=${record.evidence.status}`,
        { missing: record.evidence.missing }
      )
    );
    resourceChecks.push(
      check(
        `${prefix}:timeout`,
        record.memory.timeout === false
          ? "pass"
          : record.memory.timeout === true
            ? "fail"
            : "inconclusive",
        `timeout=${String(record.memory.timeout)}`
      ),
      check(
        `${prefix}:truncation`,
        record.evidence.truncated === "none"
          ? "pass"
          : record.evidence.truncated === "truncated"
            ? "fail"
            : "inconclusive",
        `truncated=${record.evidence.truncated}`
      )
    );

    if (config.rssBudgetKb !== MISSING_NA) {
      resourceChecks.push(
        typeof record.memory.peakRssKb === "number"
          ? check(
              `${prefix}:rss-budget`,
              record.memory.peakRssKb <= config.rssBudgetKb ? "pass" : "fail",
              `process-cumulative peakRssKb=${record.memory.peakRssKb} budgetKb=${config.rssBudgetKb}`
            )
          : check(
              `${prefix}:rss-budget`,
              "inconclusive",
              "peak RSS 缺失，无法对照预算"
            )
      );
    }
  }

  for (const experiment of experiments) {
    determinismChecks.push(
      check(
        `experiment:${experiment.name}:identity`,
        experiment.identityPreserved === true
          ? "pass"
          : experiment.identityPreserved === false
            ? "fail"
            : "inconclusive",
        `identityPreserved=${String(experiment.identityPreserved)}`
      ),
      check(
        `experiment:${experiment.name}:order`,
        experiment.orderPreserved === true
          ? "pass"
          : experiment.orderPreserved === false
            ? "fail"
            : "inconclusive",
        `orderPreserved=${String(experiment.orderPreserved)}`
      )
    );
    evidenceChecks.push(
      check(
        `experiment:${experiment.name}:status`,
        experiment.status === "pass"
          ? "pass"
          : experiment.status === "fail"
            ? "fail"
            : "inconclusive",
        `experiment status=${experiment.status}`
      )
    );
  }

  for (const capability of capabilities) {
    if (!config.optIn.includes(capability.capability)) {
      continue;
    }

    const prefix = `capability:${capability.capability}`;
    const detail = {
      capability: capability.capability,
      state: capability.state,
      reason: capability.reason,
    };
    const stateStatus: GateCheck["status"] =
      capability.state === "eligible-for-default-review"
        ? "pass"
        : capability.state === "rejected"
          ? "fail"
          : "inconclusive";

    evidenceChecks.push(
      check(
        `${prefix}:state`,
        stateStatus,
        `capability state=${capability.state} defaultEligible=${String(capability.defaultEligible)}`,
        detail
      )
    );

    for (const entry of capability.checks) {
      const target =
        entry.id === "semantic-correctness"
          ? semanticChecks
          : entry.id === "determinism" || entry.id === "determinism-evidence"
            ? determinismChecks
            : entry.id === "evidence-completeness" ||
                entry.id === "refusals" ||
                entry.id === "environment-identity"
              ? evidenceChecks
              : resourceChecks;
      target.push(
        check(
          `${prefix}:${entry.id}`,
          entry.status,
          entry.message,
          entry.evidence === undefined
            ? detail
            : { ...detail, checkEvidence: entry.evidence }
        )
      );
    }
  }

  return { semanticChecks, determinismChecks, evidenceChecks, resourceChecks };
}

function failedCapabilityDecision(
  capability: CapabilityId,
  environmentHash: string,
  message: string
): CapabilityDecision {
  return {
    capability,
    state: "inconclusive",
    defaultEligible: false,
    environmentHash,
    thresholds: { ...DEFAULT_COST_GATE_THRESHOLDS },
    checks: [check("measured", "inconclusive", message)],
    reason: message,
  };
}

function realBundleSelection(root: string, limit: number | "n/a") {
  const manifest = loadRealCorpus(root);
  const selected =
    typeof limit === "number"
      ? manifest.entries.slice(0, limit)
      : manifest.entries;
  const bounds = {
    minBytes: manifest.minBytes,
    maxBytes: manifest.maxBytes,
  };

  return { manifest, selected, bounds };
}

export async function runPerformanceBenchmark(options: BenchmarkOptions = {}) {
  const resolved = validateBenchmarkOptions(options);
  const config: PerfRunConfig = {
    mode: resolved.mode,
    repeat: resolved.repeat,
    corpora: [...resolved.corpora],
    corpusLimit: resolved.corpusLimit,
    concurrency: resolved.concurrency,
    optIn: [...resolved.optIn],
    timeoutMs: resolved.timeoutMs,
    maxOldSpaceMb: resolved.maxOldSpaceMb,
    rssBudgetKb: resolved.rssBudgetKb,
  };
  const environment = captureEnvironmentIdentity();
  const environmentHash = environmentIdentityHash(environment);
  const synthetic: WorkloadRecord[] = [];
  const real: WorkloadRecord[] = [];

  if (resolved.corpora.includes("synthetic")) {
    synthetic.push(
      await captureRecord(
        "rebuild",
        "synthetic",
        "synthetic-rebuild",
        sha256(SYNTHETIC_REBUILD_CODE),
        resolved.repeat,
        resolved.timeoutMs,
        () =>
          measureRebuildCode({
            repeat: resolved.repeat,
            behavior: SYNTHETIC_REBUILD_BEHAVIOR,
          })
      ),
      await captureRecord(
        "analysis",
        "synthetic",
        "synthetic-analysis",
        sha256(SYNTHETIC_ANALYSIS_CODE),
        resolved.repeat,
        resolved.timeoutMs,
        () => measureAnalysisCode({ repeat: resolved.repeat })
      ),
      await captureRecord(
        "equivalence-replay",
        "synthetic",
        "synthetic-equivalence-replay",
        hashJson({
          original: SYNTHETIC_EQUIVALENCE_ORIGINAL,
          restored: SYNTHETIC_EQUIVALENCE_RESTORED,
        }),
        resolved.repeat,
        resolved.timeoutMs,
        () => measureEquivalenceReplay({ repeat: resolved.repeat })
      ),
      await captureRecord(
        "quickjs-cache",
        "synthetic",
        "quickjs-cache-hit-eviction",
        sha256("quickjs-cache-fixture-v1"),
        resolved.repeat,
        resolved.timeoutMs,
        () => measureQuickJSCache({ repeat: resolved.repeat })
      )
    );

    if (resolved.cfa) {
      const cfaRecord = await captureRecord(
        "cfa-analysis",
        "synthetic",
        `cfa-diamond:${resolved.cfaNodes}`,
        sha256(`cfa-diamond:${resolved.cfaNodes}`),
        resolved.repeat,
        resolved.timeoutMs,
        () =>
          measureCfaDiamond({
            repeat: resolved.repeat,
            nodes: resolved.cfaNodes,
          })
      );
      synthetic.push(cfaRecord);
    }
  }

  if (resolved.corpora.includes("real")) {
    real.push(
      await captureRecord(
        "real-corpus-loader",
        "real",
        `real-corpus-loader:${String(resolved.corpusLimit)}`,
        sha256(
          `real-corpus-loader:${resolved.root}:${String(resolved.corpusLimit)}`
        ),
        resolved.repeat,
        resolved.timeoutMs,
        () =>
          measureRealCorpusLoader({
            root: resolved.root,
            limit: resolved.corpusLimit,
            repeat: resolved.repeat,
          })
      )
    );

    if (resolved.realBundles) {
      try {
        const { selected, bounds } = realBundleSelection(
          resolved.root,
          resolved.corpusLimit
        );

        for (const entry of selected) {
          const source = readBundleSource(resolved.root, entry, bounds);
          const inputHash = sha256(source);
          real.push(
            await captureRecord(
              "rebuild",
              "real",
              `real:${entry.id}:rebuild`,
              inputHash,
              resolved.repeat,
              resolved.timeoutMs,
              () =>
                measureRebuildCode({
                  code: source,
                  label: `real:${entry.id}:rebuild`,
                  corpus: "real",
                  repeat: resolved.repeat,
                })
            ),
            await captureRecord(
              "analysis",
              "real",
              `real:${entry.id}:analysis`,
              inputHash,
              resolved.repeat,
              resolved.timeoutMs,
              () =>
                measureAnalysisCode({
                  code: source,
                  label: `real:${entry.id}:analysis`,
                  corpus: "real",
                  repeat: resolved.repeat,
                })
            )
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        real.push(
          safeMissingRecord(
            "rebuild",
            "real",
            "real-bundles",
            sha256(`real-bundles:${resolved.root}`),
            resolved.repeat,
            message
          )
        );
      }
    }

    if (resolved.investigateBundle) {
      try {
        const { selected } = realBundleSelection(
          resolved.root,
          resolved.corpusLimit
        );

        for (const entry of selected) {
          const file = path.join(resolved.root, "corpus/real", entry.file);
          real.push(
            await captureRecord(
              "investigate-bundle",
              "real",
              `real:${entry.id}:investigate`,
              entry.sha256,
              resolved.repeat,
              resolved.timeoutMs,
              () =>
                measureInvestigateBundle({
                  file,
                  label: `real:${entry.id}:investigate`,
                  repeat: resolved.repeat,
                })
            )
          );
        }
      } catch (error) {
        real.push(
          safeMissingRecord(
            "investigate-bundle",
            "real",
            "investigate-bundles",
            sha256(`investigate-bundles:${resolved.root}`),
            resolved.repeat,
            error
          )
        );
      }
    }
  }

  const experiments = [];

  if (resolved.corpora.includes("real")) {
    try {
      experiments.push(
        await measureReadOnlyCacheExperiment({
          root: resolved.root,
          limit: resolved.corpusLimit,
          repeat: resolved.repeat,
        })
      );
    } catch (error) {
      experiments.push(
        missingExperiment(
          "read-only-corpus-cache",
          "real",
          1,
          error instanceof Error ? error.message : String(error)
        )
      );
    }

    try {
      experiments.push(
        await measureBoundedConcurrencyExperiment({
          root: resolved.root,
          limit: resolved.corpusLimit,
          repeat: resolved.repeat,
          concurrency: resolved.concurrency,
        })
      );
    } catch (error) {
      experiments.push(
        missingExperiment(
          "bounded-corpus-concurrency",
          "real",
          resolved.concurrency,
          error instanceof Error ? error.message : String(error)
        )
      );
    }
  }

  if (resolved.corpora.includes("synthetic")) {
    try {
      experiments.push(
        await measureSnapshotReuseExperiment({ repeat: resolved.repeat })
      );
    } catch (error) {
      experiments.push(
        missingExperiment(
          "controlled-snapshot-reuse",
          "synthetic",
          1,
          error instanceof Error ? error.message : String(error)
        )
      );
    }

    try {
      experiments.push(
        await measureRuntimeReuseExperiment({ repeat: resolved.repeat })
      );
    } catch (error) {
      experiments.push(
        missingExperiment(
          "controlled-runtime-reuse",
          "synthetic",
          1,
          error instanceof Error ? error.message : String(error)
        )
      );
    }
  }

  const capabilities: CapabilityDecision[] = capabilityIds().map(
    (capability) => {
      if (!resolved.optIn.includes(capability)) {
        return unmeasuredCapabilityDecision(
          capability,
          environmentHash,
          capability === "cfgFrontier"
            ? "CFG frontier 仍是差分实验且未请求显式测量；保持 opt-in"
            : `未请求 --opt-in ${capability} 实验；成本/质量门禁未测量，保持 opt-in`
        );
      }

      try {
        if (capability === "opFacts") {
          return measureOpFactsExperiment({ repeat: resolved.repeat });
        }

        if (capability === "cut3") {
          return measureCut3Experiment({
            root: resolved.root,
            repeat: resolved.repeat,
          });
        }

        return measureCfgFrontierExperiment();
      } catch (error) {
        return failedCapabilityDecision(
          capability,
          environmentHash,
          error instanceof Error ? error.message : String(error)
        );
      }
    }
  );

  const records = [...synthetic, ...real];
  const checks = recordGateChecks(records, experiments, capabilities, config);
  const gates = {
    semanticCorrectness: summarizeGate(checks.semanticChecks),
    determinism: summarizeGate(checks.determinismChecks),
    evidenceCompleteness: summarizeGate(checks.evidenceChecks),
    resourceDegradation: summarizeGate(checks.resourceChecks),
    overall: summarizeGate([
      ...checks.semanticChecks,
      ...checks.determinismChecks,
      ...checks.evidenceChecks,
      ...checks.resourceChecks,
    ]),
  };
  const unsigned: Omit<PerformanceReport, "reportHash"> = {
    schemaVersion: PERF_REPORT_SCHEMA_VERSION,
    engine: PERF_REPORT_ENGINE,
    mode: config.mode,
    generatedAt: new Date().toISOString(),
    environment,
    environmentHash,
    config,
    configHash: hashJson(config),
    corpus: { synthetic, real },
    experiments,
    gates,
    capabilities,
    status: gates.overall.status,
  };
  const report: PerformanceReport = {
    ...unsigned,
    reportHash: hashReportPayload(unsigned),
  };

  return validatePerformanceReport(report);
}

export interface ParsedBenchmarkArgs {
  options: BenchmarkOptions;
  json: boolean;
  out: string | null;
  help: boolean;
}

function readValue(argv: readonly string[], index: number, option: string) {
  const value = argv[index];

  if (value === undefined || value.length === 0 || value.startsWith("--")) {
    throw new Error(`${option} requires a non-empty value`);
  }

  return value;
}

function parsePositiveInteger(
  value: string | undefined,
  option: string,
  minimum: number,
  maximum: number
) {
  if (value === undefined || value.trim().length === 0) {
    throw new Error(
      `${option} requires an integer in [${minimum}, ${maximum}]`
    );
  }

  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(
      `${option} requires an integer in [${minimum}, ${maximum}]`
    );
  }

  return parsed;
}

function parseCorpusList(raw: string) {
  const names = raw.split(",").map((name) => name.trim());

  if (names.length === 0 || names.some((name) => name.length === 0)) {
    throw new Error("--corpora requires a non-empty comma-separated list");
  }

  for (const name of names) {
    if (name !== "synthetic" && name !== "real") {
      throw new Error(`unknown corpus: ${name}`);
    }
  }

  if (new Set(names).size !== names.length) {
    throw new Error("--corpora must not contain duplicates");
  }

  return names as CorpusKind[];
}

function parseOptInList(raw: string) {
  const names = raw.split(",").map((name) => name.trim());

  if (names.length === 1 && names[0] === "none") {
    return [] as CapabilityId[];
  }

  if (names.length === 0 || names.some((name) => name.length === 0)) {
    throw new Error("--opt-in requires a comma-separated capability list");
  }

  const result: CapabilityId[] = [];

  for (const name of names) {
    if (!capabilityIds().includes(name as CapabilityId)) {
      throw new Error(`unknown opt-in capability: ${name}`);
    }

    result.push(name as CapabilityId);
  }

  if (new Set(result).size !== result.length) {
    throw new Error("--opt-in must not contain duplicates");
  }

  return result;
}

export function parseBenchmarkArgs(
  argv: readonly string[]
): ParsedBenchmarkArgs {
  let mode: RunMode = "fast";
  let modeLocked = false;
  let corpora: CorpusKind[] = ["synthetic", "real"];
  let repeat = 2;
  let corpusLimit: number | "n/a" = 2;
  let concurrency = 1;
  let optIn: CapabilityId[] = [];
  let root: string | undefined;
  let timeoutMs = 60_000;
  let maxOldSpaceMb = 4096;
  let rssBudgetKb: number | "n/a" = "n/a";
  let realBundles = false;
  let cfa = false;
  let cfaNodes = 5000;
  let investigateBundle = false;
  let json = false;
  let out: string | null = null;
  let help = false;

  const setMode = (next: RunMode) => {
    if (modeLocked && mode !== next) {
      throw new Error("--mode/--heavy/--fast may only specify one mode");
    }

    mode = next;
    modeLocked = true;
  };

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];

    switch (argument) {
      case "--mode": {
        const value = readValue(argv, ++index, argument);

        if (value !== "fast" && value !== "heavy") {
          throw new Error("--mode must be fast or heavy");
        }

        setMode(value);
        break;
      }

      case "--heavy": {
        setMode("heavy");
        break;
      }

      case "--fast": {
        setMode("fast");
        break;
      }

      case "--repeat": {
        repeat = parsePositiveInteger(argv[++index], argument, 2, MAX_REPEAT);
        break;
      }

      case "--corpora": {
        corpora = parseCorpusList(readValue(argv, ++index, argument));
        break;
      }

      case "--limit": {
        const raw = readValue(argv, ++index, argument);

        corpusLimit =
          raw === "all"
            ? MISSING_NA
            : parsePositiveInteger(raw, argument, 1, MAX_LIMIT);
        break;
      }

      case "--concurrency": {
        concurrency = parsePositiveInteger(
          argv[++index],
          argument,
          1,
          MAX_CONCURRENCY
        );
        break;
      }

      case "--opt-in": {
        optIn = parseOptInList(readValue(argv, ++index, argument));
        break;
      }

      case "--root": {
        root = readValue(argv, ++index, argument);
        break;
      }

      case "--timeout-ms": {
        timeoutMs = parsePositiveInteger(
          argv[++index],
          argument,
          1,
          MAX_TIMEOUT_MS
        );
        break;
      }

      case "--max-old-space-mb": {
        maxOldSpaceMb = parsePositiveInteger(
          argv[++index],
          argument,
          1,
          MAX_OLD_SPACE_MB
        );
        break;
      }

      case "--rss-budget-kb": {
        const raw = readValue(argv, ++index, argument);

        rssBudgetKb =
          raw === "none"
            ? MISSING_NA
            : parsePositiveInteger(raw, argument, 1, Number.MAX_SAFE_INTEGER);
        break;
      }

      case "--real-bundles": {
        realBundles = true;
        break;
      }

      case "--cfa": {
        cfa = true;
        break;
      }

      case "--cfa-nodes": {
        cfaNodes = parsePositiveInteger(argv[++index], argument, 6, 1_000_000);
        cfa = true;
        break;
      }

      case "--investigate-bundle": {
        investigateBundle = true;
        break;
      }

      case "--out": {
        out = readValue(argv, ++index, argument);
        break;
      }

      case "--json": {
        json = true;
        break;
      }

      case "-h":
      case "--help": {
        help = true;
        break;
      }

      default: {
        throw new Error(`unknown argument: ${String(argument)}`);
      }
    }
  }

  return {
    options: {
      mode,
      corpora,
      repeat,
      corpusLimit,
      concurrency,
      optIn,
      ...(root === undefined ? {} : { root }),
      timeoutMs,
      maxOldSpaceMb,
      rssBudgetKb,
      realBundles,
      cfa,
      cfaNodes,
      investigateBundle,
    },
    json,
    out,
    help,
  };
}

const HELP = `Usage: node packages/verification/dist/optimization/perf-benchmark.js [options]

Performance and scalability experiments (P2-G). Default is fast, deterministic,
synthetic + real-loader-only; heavy/real-bundle/opt-in runs must be requested.

Options:
  --mode <fast|heavy>       Run mode label recorded in report (default: fast; does not change workload defaults)
  --heavy                   Alias for --mode heavy (label only; request repeat/limit/real-bundles explicitly)
  --corpora <list>          Comma-separated synthetic,real (default: both)
  --repeat <n>              Repeated samples per workload, >= 2 (default: 2)
  --limit <n|all>           Real corpus entry limit (default: 2)
  --concurrency <n>         Bounded corpus concurrency (default: 1)
  --opt-in <list|none>      Measure opt-in capabilities: opFacts,cut3,cfgFrontier
  --real-bundles            Heavy: also rebuild/analyze selected real bundles
  --cfa                     Heavy: add synthetic CFA diamond workload
  --cfa-nodes <n>           Synthetic CFA nodes (default: 5000)
  --investigate-bundle      Heavy: run investigate-bundle-benchmark framework on selected real bundles
  --root <dir>              Repository root containing corpus/real
  --timeout-ms <n>          Post-hoc per-workload wall-time budget; checked after completion, does not preempt (default: 60000)
  --max-old-space-mb <n>    Declared heap budget recorded in config only; does not change V8 heap limit (default: 4096)
  --rss-budget-kb <n|none>  Gate on process-cumulative peak RSS (not per-workload) against budget
  --out <file>              Write the JSON report to <file>
  --json                    Print JSON report to stdout (default behavior)
  -h, --help                Show this help
`;

async function main() {
  const parsed = parseBenchmarkArgs(process.argv.slice(2));

  if (parsed.help) {
    process.stdout.write(HELP);
    return;
  }

  const report = await runPerformanceBenchmark(parsed.options);
  const text = `${JSON.stringify(report, null, 2)}\n`;

  if (parsed.out !== null) {
    const destination = path.resolve(parsed.out);
    fs.writeFileSync(destination, text, "utf8");
  }

  process.stdout.write(text);

  if (report.status !== "pass") {
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 1;
  });
}
