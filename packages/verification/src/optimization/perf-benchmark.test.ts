/* oxlint-disable promise/avoid-new -- tests schedule deterministic async interleaving */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import {
  defaultCorpusRoot,
  loadRealCorpus,
} from "../reconstruction/real-corpus.js";
import { hashJson } from "../vv/harness/stable.js";
import {
  parseBenchmarkArgs,
  runPerformanceBenchmark,
} from "./perf-benchmark.js";
import {
  measureCfgFrontierExperiment,
  measureCut3Experiment,
  measureOpFactsExperiment,
} from "./perf-capabilities.js";
import {
  DEFAULT_COST_GATE_THRESHOLDS,
  MISSING_INCONCLUSIVE,
  MISSING_NA,
  captureEnvironmentIdentity,
  check,
  environmentIdentityHash,
  evaluateCapabilityGate,
  gateStatusFromChecks,
  parsePerformanceReport,
  summarizeGate,
  summarizeLatency,
  summarizeThroughput,
  validatePerformanceReport,
} from "./perf-metrics.js";
import type {
  CapabilityGateInput,
  MetricValue,
  PerformanceReport,
  WorkloadRecord,
} from "./perf-metrics.js";
import {
  createReadOnlyBundleCache,
  mapBounded,
  measureRealCorpusLoader,
} from "./perf-workloads.js";

let report: PerformanceReport;

beforeAll(async () => {
  report = await runPerformanceBenchmark({
    mode: "fast",
    corpora: ["synthetic", "real"],
    repeat: 2,
    corpusLimit: 2,
  });
}, 60_000);

function cloneReport() {
  return structuredClone(report);
}

function resignReport(value: PerformanceReport) {
  value.configHash = hashJson(value.config);
  const { reportHash, ...unsigned } = value;
  void reportHash;
  value.reportHash = hashJson(unsigned);

  return value;
}

function recordsOf(value: PerformanceReport) {
  return [...value.corpus.synthetic, ...value.corpus.real];
}

function numeric(value: MetricValue) {
  if (typeof value !== "number") {
    throw new Error(`expected number, got ${String(value)}`);
  }

  return value;
}

function recordByWorkload(
  value: PerformanceReport,
  workload: WorkloadRecord["workload"]
) {
  const found = recordsOf(value).find((entry) => entry.workload === workload);

  if (!found) {
    throw new Error(`missing workload record ${workload}`);
  }

  return found;
}

function capabilityInput(overrides: Partial<CapabilityGateInput> = {}) {
  const environment = captureEnvironmentIdentity();
  const baseline = {
    p50: 10,
    p95: 20,
    peakRssKb: 1000,
    timeout: false as const,
    truncated: false as const,
    rssAttribution: "isolated-child-process" as const,
  };
  const candidate = {
    p50: 10.5,
    p95: 21,
    peakRssKb: 1050,
    timeout: false as const,
    truncated: false as const,
    rssAttribution: "isolated-child-process" as const,
  };

  const input: CapabilityGateInput = {
    capability: "cut3",
    environment,
    environmentHash: environmentIdentityHash(environment),
    quality: {
      semanticCorrectness: true,
      deterministic: true,
      evidenceComplete: true,
      refusalPolicy: "identical",
      baselineRefusals: 3,
      candidateRefusals: 3,
      baselineOutputHash: "a".repeat(64),
      candidateOutputHash: "b".repeat(64),
      baselineAuditHash: "c".repeat(64),
      candidateAuditHash: "d".repeat(64),
      baselineDecisionOrderHash: "e".repeat(64),
      candidateDecisionOrderHash: "f".repeat(64),
      baselineRuns: {
        outputHashes: ["a".repeat(64), "a".repeat(64)],
        auditHashes: ["c".repeat(64), "c".repeat(64)],
        decisionOrderHashes: ["e".repeat(64), "e".repeat(64)],
      },
      candidateRuns: {
        outputHashes: ["b".repeat(64), "b".repeat(64)],
        auditHashes: ["d".repeat(64), "d".repeat(64)],
        decisionOrderHashes: ["f".repeat(64), "f".repeat(64)],
      },
    },
    cost: { baseline, candidate },
    thresholds: { ...DEFAULT_COST_GATE_THRESHOLDS },
    ...overrides,
  };

  return input;
}

describe("performance report schema and identity", () => {
  it("produces a validated fast report binding machine / Node / heap identity", () => {
    expect(report.schemaVersion).toBe(1);
    expect(report.engine).toBe("cj-performance-experiment-v1");
    expect(report.mode).toBe("fast");
    expect(report.status).toBe("pass");
    expect(report.environmentHash).toBe(
      environmentIdentityHash(report.environment)
    );
    expect(report.reportHash).toMatch(/^[0-9a-f]{64}$/);
    expect(report.environment.machine.platform.length).toBeGreaterThan(0);
    expect(report.environment.machine.cpuCount).toBeGreaterThan(0);
    expect(report.environment.node.version).toMatch(/^v\d+/);
    expect(report.environment.heap.heapSizeLimitBytes).toBeGreaterThan(0);

    expect(report.corpus.synthetic.map((entry) => entry.workload)).toEqual(
      expect.arrayContaining([
        "rebuild",
        "analysis",
        "equivalence-replay",
        "quickjs-cache",
      ])
    );
    expect(report.corpus.real.map((entry) => entry.workload)).toEqual(
      expect.arrayContaining(["real-corpus-loader"])
    );

    for (const record of recordsOf(report)) {
      expect(record.corpus).toBe(
        report.corpus.synthetic.includes(record) ? "synthetic" : "real"
      );
      expect(record.latency.unit).toBe("ms");
      expect(record.latency.samples).toBeTypeOf("number");
      expect(record.memory.peakRssKb).toEqual(expect.any(Number));
      expect(record.outputSize.inputBytes).toEqual(expect.any(Number));
      expect(record.outputSize.outputBytes).toEqual(expect.any(Number));
      expect(record.determinism.repeat).toBe(2);
      expect(record.determinism.runs).toHaveLength(2);
      expect(record.determinism.identical).toBe(true);
    }

    const rebuild = recordByWorkload(report, "rebuild");

    expect(rebuild.counters.round).toEqual(expect.any(Number));
    expect(rebuild.counters.pass).toEqual(expect.any(Number));
    expect(rebuild.correctness).toBe("correct");
    expect(rebuild.evidence.status).toBe("complete");
    expect(rebuild.determinism.runs[0]).toEqual(rebuild.determinism.runs[1]);

    const cache = recordByWorkload(report, "quickjs-cache");

    expect(cache.counters.hits).toBeTypeOf("number");
    expect(numeric(cache.counters.hits)).toBeGreaterThan(0);
    expect(cache.counters.evictions).toBeTypeOf("number");
    expect(numeric(cache.counters.evictions)).toBeGreaterThan(0);
    expect(cache.counters.round).toBe(2);
    expect(cache.evidence.truncated).toBe("none");

    const loader = recordByWorkload(report, "real-corpus-loader");

    expect(loader.counters.parse).toBe(6);
    expect(loader.counters.hits).toEqual(expect.any(Number));
    expect(loader.counters.evictions).toBe(0);
    expect(loader.notes.join(" ")).toContain("selection-limited");

    expect(report.experiments.map((entry) => entry.name)).toEqual(
      expect.arrayContaining([
        "read-only-corpus-cache",
        "bounded-corpus-concurrency",
        "controlled-snapshot-reuse",
        "controlled-runtime-reuse",
      ])
    );

    for (const experiment of report.experiments) {
      expect(experiment.status).toBe("pass");
      expect(experiment.identityPreserved).toBe(true);
      expect(experiment.orderPreserved).toBe(true);
      expect(experiment.baselineOutputHash).toBe(
        experiment.candidateOutputHash
      );
      expect(experiment.baselineAuditHash).toBe(experiment.candidateAuditHash);
      expect(experiment.baselineDecisionOrderHash).toBe(
        experiment.candidateDecisionOrderHash
      );
      expect(experiment.baselineStatus).toBe("complete");
      expect(experiment.candidateStatus).toBe("complete");
    }

    expect(report.capabilities).toHaveLength(3);

    for (const capability of report.capabilities) {
      expect(capability.defaultEligible).toBe(false);
      expect(capability.state).toBe("not-measured");
      expect(capability.environmentHash).toBe(report.environmentHash);
    }
  });

  it("round-trips through JSON parse and validation", () => {
    const parsed = parsePerformanceReport(JSON.stringify(report));

    expect(parsed.reportHash).toBe(report.reportHash);
    expect(parsed.status).toBe(report.status);
    expect(parsed.environment).toEqual(report.environment);
  });

  it("keeps explicit opt-in capability decisions bound to report identity", async () => {
    const decision = measureOpFactsExperiment({ repeat: 2 });

    expect(decision.capability).toBe("opFacts");
    expect(decision.environmentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(decision.checks.length).toBeGreaterThan(0);
    expect(decision.defaultEligible).toBe(
      decision.state === "eligible-for-default-review"
    );
    expect(decision.defaultEligible).toBe(false);
    expect(
      decision.checks.find((entry) => entry.id === "determinism-evidence")
        ?.status
    ).toBe("pass");
    expect(
      decision.checks.find((entry) => entry.id === "peak-rss")?.status
    ).toBe("inconclusive");

    const frontier = measureCfgFrontierExperiment();

    expect(frontier.capability).toBe("cfgFrontier");
    expect(frontier.state).toBe("not-measured");
    expect(frontier.defaultEligible).toBe(false);

    const reportWithOptIn = await runPerformanceBenchmark({
      corpora: ["synthetic"],
      repeat: 2,
      optIn: ["opFacts"],
    });
    const opFacts = reportWithOptIn.capabilities.find(
      (entry) => entry.capability === "opFacts"
    );

    if (!opFacts) {
      throw new Error("expected opFacts capability decision");
    }

    expect(opFacts.environmentHash).toBe(reportWithOptIn.environmentHash);
    expect(opFacts.state).not.toBe("not-measured");
    expect(opFacts.defaultEligible).toBe(
      opFacts.state === "eligible-for-default-review"
    );
    expect(opFacts.defaultEligible).toBe(false);
    expect(reportWithOptIn.status).not.toBe("pass");
    expect(reportWithOptIn.status).toBe(
      opFacts.state === "rejected" ? "fail" : "inconclusive"
    );
    expect(reportWithOptIn.gates.overall.status).toBe(reportWithOptIn.status);
    expect(
      reportWithOptIn.gates.overall.checks.some((entry) =>
        entry.id.startsWith("capability:opFacts:")
      )
    ).toBe(true);
  }, 30_000);

  it("keeps default no-opt-in reports pass with not-measured capabilities", () => {
    expect(report.status).toBe("pass");
    expect(report.gates.overall.status).toBe("pass");

    for (const capability of report.capabilities) {
      expect(capability.state).toBe("not-measured");
      expect(capability.defaultEligible).toBe(false);
    }

    expect(
      report.gates.overall.checks.some((entry) =>
        entry.id.startsWith("capability:")
      )
    ).toBe(false);
  });

  it("evaluates Cut3 with repeated-run evidence and an honestly disabled refusal policy", () => {
    const decision = measureCut3Experiment({ repeat: 2, limit: 1 });

    expect(decision.capability).toBe("cut3");
    expect(decision.defaultEligible).toBe(false);
    expect(
      decision.checks.find((entry) => entry.id === "determinism-evidence")
        ?.status
    ).toBe("pass");
    expect(
      decision.checks.find((entry) => entry.id === "peak-rss")?.status
    ).toBe("inconclusive");
    expect(
      decision.checks.find((entry) => entry.id === "refusals")
    ).toMatchObject({
      status: "pass",
      evidence: { policy: "not-required", disabled: true },
    });
  });

  it("propagates an explicitly requested but unmeasured capability into report gates", async () => {
    const frontierReport = await runPerformanceBenchmark({
      corpora: ["synthetic"],
      repeat: 2,
      optIn: ["cfgFrontier"],
    });
    const frontier = frontierReport.capabilities.find(
      (entry) => entry.capability === "cfgFrontier"
    );

    if (!frontier) {
      throw new Error("expected cfgFrontier capability decision");
    }

    expect(frontier.state).toBe("not-measured");
    expect(frontier.defaultEligible).toBe(false);
    expect(frontierReport.status).toBe("inconclusive");
    expect(frontierReport.gates.overall.status).toBe("inconclusive");
    expect(
      frontierReport.gates.overall.checks.some(
        (entry) =>
          entry.id === "capability:cfgFrontier:state" &&
          entry.status === "inconclusive"
      )
    ).toBe(true);
  }, 30_000);

  it("fails the resource gate instead of hiding an RSS budget breach", async () => {
    const overBudget = await runPerformanceBenchmark({
      corpora: ["synthetic"],
      repeat: 2,
      rssBudgetKb: 1,
    });

    expect(overBudget.status).toBe("fail");
    expect(overBudget.gates.resourceDegradation.status).toBe("fail");
    expect(
      overBudget.gates.resourceDegradation.checks.some(
        (entry) => entry.id.endsWith(":rss-budget") && entry.status === "fail"
      )
    ).toBe(true);
  }, 30_000);

  it("keeps synthetic and real measurements separate when only one is requested", async () => {
    const syntheticOnly = await runPerformanceBenchmark({
      corpora: ["synthetic"],
      repeat: 2,
    });

    expect(syntheticOnly.corpus.real).toEqual([]);
    expect(syntheticOnly.corpus.synthetic.length).toBeGreaterThan(0);
    expect(syntheticOnly.status).toBe("pass");

    const realOnly = await runPerformanceBenchmark({
      corpora: ["real"],
      repeat: 2,
      corpusLimit: 1,
    });

    expect(realOnly.corpus.synthetic).toEqual([]);
    expect(realOnly.corpus.real.map((entry) => entry.workload)).toEqual([
      "real-corpus-loader",
    ]);
  }, 60_000);
});

describe("report fail-closed validation", () => {
  it("rejects tampered environment identity, config, payload hash, and unknown fields", () => {
    const environment = cloneReport();
    environment.environment.node.version = "v0.0.0";

    expect(() => validatePerformanceReport(environment)).toThrow(
      /environmentHash/
    );

    const config = cloneReport();
    config.config.repeat = 3;

    expect(() => validatePerformanceReport(config)).toThrow(/configHash/);

    const hash = cloneReport();
    hash.reportHash = "0".repeat(64);

    expect(() => validatePerformanceReport(hash)).toThrow(/reportHash/);

    const unknown = cloneReport();
    Reflect.set(unknown, "extra", true);

    expect(() => validatePerformanceReport(unknown)).toThrow(/unknown field/);
  });

  it("rejects fabricated numbers, broken determinism evidence, and hidden degradation", () => {
    const fabricated = cloneReport();
    const firstSynthetic = fabricated.corpus.synthetic[0];

    if (!firstSynthetic) {
      throw new Error("expected synthetic record");
    }

    Reflect.set(firstSynthetic.latency, "p50", null);

    expect(() => validatePerformanceReport(fabricated)).toThrow(/p50/);

    const nondeterministic = cloneReport();
    const rebuild = recordByWorkload(nondeterministic, "rebuild");
    const secondRun = rebuild.determinism.runs[1];

    if (!secondRun) {
      throw new Error("expected second determinism run");
    }

    secondRun.outputHash = "0".repeat(64);

    expect(() => validatePerformanceReport(nondeterministic)).toThrow(
      /identical/
    );

    const degraded = cloneReport();
    const first = degraded.corpus.synthetic[0];

    if (!first) {
      throw new Error("expected synthetic record");
    }

    first.memory.timeout = true;
    first.evidence.status = "incomplete";
    first.evidence.complete = false;
    first.evidence.missing = ["timeout"];

    expect(() => validatePerformanceReport(degraded)).toThrow(
      /must not be pass|timeout|cannot be reported as complete/
    );

    const capability = cloneReport();
    const decision = capability.capabilities[0];

    if (!decision) {
      throw new Error("expected capability decision");
    }

    decision.defaultEligible = true;

    expect(() => validatePerformanceReport(capability)).toThrow(
      /defaultEligible|not-measured/
    );
  });

  it("rejects forged pass markers, evidence, capability eligibility, and budgets", () => {
    const inconclusiveCorrectness = cloneReport();
    recordByWorkload(inconclusiveCorrectness, "rebuild").correctness =
      "inconclusive";

    expect(() => validatePerformanceReport(inconclusiveCorrectness)).toThrow(
      /semanticCorrectness|correctness/
    );

    const inconclusiveDeterminism = cloneReport();
    const nondeterministicRecord = recordByWorkload(
      inconclusiveDeterminism,
      "rebuild"
    );
    const secondRun = nondeterministicRecord.determinism.runs[1];

    if (!secondRun) {
      throw new Error("expected second determinism run");
    }

    secondRun.outputHash = "0".repeat(64);
    nondeterministicRecord.determinism.identical = MISSING_INCONCLUSIVE;

    expect(() => validatePerformanceReport(inconclusiveDeterminism)).toThrow(
      /identical/
    );

    const forgedEvidence = cloneReport();
    const evidenceRecord = recordByWorkload(forgedEvidence, "rebuild");
    evidenceRecord.evidence = {
      status: "inconclusive",
      complete: false,
      truncated: "none",
      missing: ["forged-reason"],
    };

    expect(() => validatePerformanceReport(forgedEvidence)).toThrow(
      /evidence|complete|inconclusive/
    );

    const forgedEligibility = cloneReport();
    const firstCapability = forgedEligibility.capabilities[0];

    if (!firstCapability) {
      throw new Error("expected capability decision");
    }

    firstCapability.state = "eligible-for-default-review";
    firstCapability.defaultEligible = true;
    firstCapability.checks = [check("all", "pass", "ok")];

    expect(() => validatePerformanceReport(forgedEligibility)).toThrow(
      /optIn|not-measured|defaultEligible/
    );

    const negativeBudget = cloneReport();
    negativeBudget.config.rssBudgetKb = -1;

    expect(() => validatePerformanceReport(negativeBudget)).toThrow(
      /rssBudgetKb/
    );

    const invalidBudget = cloneReport();
    Reflect.set(invalidBudget.config, "rssBudgetKb", "invalid");

    expect(() => validatePerformanceReport(invalidBudget)).toThrow(
      /rssBudgetKb/
    );

    const timeoutLatency = cloneReport();
    const timeoutRecord = recordByWorkload(timeoutLatency, "rebuild");
    timeoutRecord.memory.timeout = true;
    timeoutRecord.evidence = {
      status: "incomplete",
      complete: false,
      truncated: "none",
      missing: ["timeout-budget-exceeded"],
    };

    expect(() => validatePerformanceReport(timeoutLatency)).toThrow(
      /latency|inconclusive/
    );

    const forgedExperiment = cloneReport();
    const forgedExperimentRecord = forgedExperiment.experiments[0];

    if (!forgedExperimentRecord) {
      throw new Error("expected experiment record");
    }

    forgedExperimentRecord.candidateAuditHash = "0".repeat(64);

    expect(() => validatePerformanceReport(forgedExperiment)).toThrow(
      /identityPreserved|audit/
    );

    const inconclusiveExperiment = cloneReport();
    const inconclusiveExperimentRecord = inconclusiveExperiment.experiments[0];

    if (!inconclusiveExperimentRecord) {
      throw new Error("expected experiment record");
    }

    inconclusiveExperimentRecord.status = "inconclusive";

    expect(() => validatePerformanceReport(inconclusiveExperiment)).toThrow(
      /evidenceCompleteness|experiment|pass/
    );
  });

  it("rejects determinism claims built from missing hash markers", () => {
    const forged = cloneReport();
    const record = recordByWorkload(forged, "rebuild");

    for (const run of record.determinism.runs) {
      run.outputHash = MISSING_NA;
      run.auditHash = MISSING_INCONCLUSIVE;
      run.decisionOrderHash = MISSING_NA;
    }

    record.determinism.identical = true;
    resignReport(forged);

    expect(() => validatePerformanceReport(forged)).toThrow(
      /identical|missing|hash/i
    );
  });

  it("rejects a pass report that hides an explicitly opted-in rejected capability", () => {
    const forgedPass = cloneReport();
    forgedPass.config.optIn = ["cut3"];
    const cut3 = forgedPass.capabilities.find(
      (entry) => entry.capability === "cut3"
    );

    if (!cut3) {
      throw new Error("expected cut3 capability decision");
    }

    cut3.state = "rejected";
    cut3.defaultEligible = false;
    cut3.checks = [check("peak-rss", "fail", "candidate RSS regression")];
    resignReport(forgedPass);

    expect(() => validatePerformanceReport(forgedPass)).toThrow(
      /gates|evidenceCompleteness|resourceDegradation|opted-in|fail/
    );

    const propagated = cloneReport();
    propagated.config.optIn = ["cut3"];
    const propagatedCut3 = propagated.capabilities.find(
      (entry) => entry.capability === "cut3"
    );

    if (!propagatedCut3) {
      throw new Error("expected cut3 capability decision");
    }

    propagatedCut3.state = "rejected";
    propagatedCut3.defaultEligible = false;
    propagatedCut3.checks = [
      check("peak-rss", "fail", "candidate RSS regression"),
    ];
    for (const gateName of [
      "evidenceCompleteness",
      "resourceDegradation",
    ] as const) {
      const gate = propagated.gates[gateName];
      gate.status = "fail";
      gate.checks.push(
        check(`${gateName}:capability`, "fail", "opted-in capability rejected")
      );
    }
    propagated.gates.overall.status = "fail";
    propagated.gates.overall.checks.push(
      check("capability:cut3:state", "fail", "opted-in capability rejected")
    );
    propagated.status = "fail";
    resignReport(propagated);

    expect(validatePerformanceReport(propagated).status).toBe("fail");
  });

  it("encodes missing measurements as n/a or inconclusive and fails closed", () => {
    expect(summarizeLatency([])).toMatchObject({
      samples: 0,
      p50: MISSING_NA,
      p95: MISSING_NA,
      min: MISSING_NA,
      max: MISSING_NA,
    });
    expect(summarizeLatency([1, 2, 3], { incomplete: true })).toMatchObject({
      p50: MISSING_INCONCLUSIVE,
      p95: MISSING_INCONCLUSIVE,
    });
    expect(summarizeThroughput(10, 0, "bytes/s").value).toBe(
      MISSING_INCONCLUSIVE
    );
  });

  it("turns a missing real corpus into explicit missing values instead of fabricated success", async () => {
    const missingRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "cj-perf-missing-root-")
    );

    try {
      const missing = await runPerformanceBenchmark({
        corpora: ["real"],
        root: missingRoot,
        repeat: 2,
        corpusLimit: 1,
      });
      const loader = recordByWorkload(missing, "real-corpus-loader");

      expect(missing.status).not.toBe("pass");
      expect(loader.error).not.toBe("n/a");
      expect(loader.counters.parse).toBe(MISSING_NA);
      expect(loader.latency.p50).toBe(MISSING_NA);
      expect(loader.memory.throughput).toBe("n/a");
      expect(loader.correctness).toBe("inconclusive");
      expect(loader.evidence.status).toBe("inconclusive");
      expect(loader.determinism.identical).toBe(MISSING_INCONCLUSIVE);

      for (const experiment of missing.experiments) {
        expect(experiment.status).toBe("inconclusive");
        expect(experiment.identityPreserved).toBe(MISSING_INCONCLUSIVE);
        expect(experiment.baselineOutputHash).toBe(MISSING_NA);
      }
    } finally {
      fs.rmSync(missingRoot, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("cost and quality capability gates", () => {
  it("does not hide a single failure or inconclusive item behind many passes", () => {
    const manyPassing = Array.from({ length: 99 }, (_, index) =>
      check(`pass-${index}`, "pass", "ok")
    );

    expect(
      gateStatusFromChecks([...manyPassing, check("bad", "fail", "bad")])
    ).toBe("fail");
    expect(
      gateStatusFromChecks([
        ...manyPassing,
        check("unknown", "inconclusive", "missing"),
      ])
    ).toBe("inconclusive");
    expect(summarizeGate(manyPassing).status).toBe("pass");
  });

  it("keeps opt-in capabilities opt-in until quality and cost gates both pass", () => {
    const eligible = evaluateCapabilityGate(capabilityInput());

    expect(eligible.state).toBe("eligible-for-default-review");
    expect(eligible.defaultEligible).toBe(true);
    expect(eligible.checks.every((entry) => entry.status === "pass")).toBe(
      true
    );

    const slow = capabilityInput({
      cost: {
        baseline: capabilityInput().cost.baseline,
        candidate: {
          ...capabilityInput().cost.candidate,
          p95: 30,
        },
      },
    });

    expect(evaluateCapabilityGate(slow).state).toBe("rejected");

    const highRss = capabilityInput({
      cost: {
        baseline: capabilityInput().cost.baseline,
        candidate: {
          ...capabilityInput().cost.candidate,
          peakRssKb: 1300,
        },
      },
    });
    const highRssDecision = evaluateCapabilityGate(highRss);

    expect(highRssDecision.state).toBe("rejected");
    expect(highRssDecision.defaultEligible).toBe(false);
    expect(
      highRssDecision.checks.find((entry) => entry.id === "peak-rss")?.status
    ).toBe("fail");

    const timeout = capabilityInput({
      cost: {
        baseline: capabilityInput().cost.baseline,
        candidate: {
          ...capabilityInput().cost.candidate,
          p95: 20.1,
          timeout: true,
        },
      },
    });
    const timeoutDecision = evaluateCapabilityGate(timeout);

    expect(timeoutDecision.state).toBe("rejected");
    expect(timeoutDecision.defaultEligible).toBe(false);

    const missing = capabilityInput({
      cost: {
        baseline: capabilityInput().cost.baseline,
        candidate: {
          ...capabilityInput().cost.candidate,
          p95: MISSING_NA,
        },
      },
    });

    expect(evaluateCapabilityGate(missing).state).toBe("inconclusive");

    const mismatch = capabilityInput({
      environmentHash: "0".repeat(64),
    });

    expect(evaluateCapabilityGate(mismatch).state).toBe("rejected");

    const incomplete = capabilityInput();
    incomplete.quality = { ...incomplete.quality, evidenceComplete: false };

    expect(evaluateCapabilityGate(incomplete).state).toBe("rejected");

    const refusal = capabilityInput();
    refusal.quality = { ...refusal.quality, candidateRefusals: 4 };

    expect(evaluateCapabilityGate(refusal).state).toBe("rejected");

    const missingHash = capabilityInput();
    missingHash.quality = {
      ...missingHash.quality,
      candidateDecisionOrderHash: MISSING_NA,
    };

    expect(evaluateCapabilityGate(missingHash).state).toBe("inconclusive");
  });

  it("never lets candidate RSS regressions pass without isolated attribution", () => {
    const shared = capabilityInput({
      cost: {
        baseline: {
          ...capabilityInput().cost.baseline,
          rssAttribution: "shared-process",
        },
        candidate: {
          ...capabilityInput().cost.candidate,
          peakRssKb: 5000,
          rssAttribution: "shared-process",
        },
      },
    });
    const sharedDecision = evaluateCapabilityGate(shared);

    expect(sharedDecision.state).toBe("inconclusive");
    expect(sharedDecision.defaultEligible).toBe(false);
    expect(
      sharedDecision.checks.find((entry) => entry.id === "peak-rss")?.status
    ).toBe("inconclusive");

    const unmeasured = capabilityInput({
      cost: {
        baseline: capabilityInput().cost.baseline,
        candidate: {
          ...capabilityInput().cost.candidate,
          peakRssKb: 5000,
          rssAttribution: "n/a",
        },
      },
    });

    expect(evaluateCapabilityGate(unmeasured).state).toBe("inconclusive");
  });

  it("requires repeated-run determinism evidence consistent with reported hashes", () => {
    const unstableRuns = capabilityInput();
    unstableRuns.quality = {
      ...unstableRuns.quality,
      candidateRuns: {
        ...unstableRuns.quality.candidateRuns,
        outputHashes: ["b".repeat(64), "9".repeat(64)],
      },
    };
    const unstableDecision = evaluateCapabilityGate(unstableRuns);

    expect(unstableDecision.state).toBe("rejected");
    expect(
      unstableDecision.checks.find(
        (entry) => entry.id === "determinism-evidence"
      )?.status
    ).toBe("fail");

    const forgedCandidateHash = capabilityInput();
    forgedCandidateHash.quality = {
      ...forgedCandidateHash.quality,
      candidateOutputHash: forgedCandidateHash.quality.baselineOutputHash,
    };

    expect(evaluateCapabilityGate(forgedCandidateHash).state).toBe("rejected");

    const nondeterministic = capabilityInput();
    nondeterministic.quality = {
      ...nondeterministic.quality,
      deterministic: false,
    };
    const nondeterministicDecision = evaluateCapabilityGate(nondeterministic);

    expect(nondeterministicDecision.state).toBe("rejected");
    expect(
      nondeterministicDecision.checks.find(
        (entry) => entry.id === "determinism-evidence"
      )?.status
    ).toBe("fail");

    const singleRun = capabilityInput();
    singleRun.quality = {
      ...singleRun.quality,
      baselineRuns: {
        outputHashes: ["a".repeat(64)],
        auditHashes: ["c".repeat(64)],
        decisionOrderHashes: ["e".repeat(64)],
      },
    };

    expect(evaluateCapabilityGate(singleRun).state).toBe("inconclusive");
  });

  it("honestly disables the Cut3 refusal policy in capability claims", () => {
    const cut3Refusal = capabilityInput({ capability: "cut3" });
    cut3Refusal.quality = {
      ...cut3Refusal.quality,
      refusalPolicy: "not-required",
    };
    const decision = evaluateCapabilityGate(cut3Refusal);
    const refusalCheck = decision.checks.find(
      (entry) => entry.id === "refusals"
    );

    expect(decision.state).toBe("eligible-for-default-review");
    expect(refusalCheck?.status).toBe("pass");
    expect(refusalCheck?.message).toContain("Cut3");
    expect(refusalCheck?.evidence).toMatchObject({
      policy: "not-required",
      disabled: true,
    });
  });
});

describe("controlled reuse and bounded concurrency experiments", () => {
  it("observes read-only cache hits and evictions without changing output identity", () => {
    const root = defaultCorpusRoot();
    const manifest = loadRealCorpus(root);
    const first = manifest.entries[0];

    if (!first) {
      throw new Error("expected real corpus entry");
    }

    const cache = createReadOnlyBundleCache(1);
    const bounds = {
      minBytes: manifest.minBytes,
      maxBytes: manifest.maxBytes,
    };
    const firstRead = cache.read(root, first, bounds);

    expect(cache.stats()).toMatchObject({
      hits: 0,
      misses: 1,
      evictions: 0,
    });

    const secondRead = cache.read(root, first, bounds);

    expect(secondRead).toEqual(firstRead);
    expect(cache.stats()).toMatchObject({
      hits: 1,
      misses: 1,
      evictions: 0,
    });

    const second = manifest.entries[1];

    if (!second) {
      throw new Error("expected second real corpus entry");
    }

    cache.read(root, second, bounds);
    const statsAfterEviction = cache.stats();

    expect(statsAfterEviction.evictions).toBe(1);
    expect(statsAfterEviction.entries).toBe(1);
  });

  it("refreshes hits in the read-only cache so eviction follows LRU order", () => {
    const root = defaultCorpusRoot();
    const manifest = loadRealCorpus(root);
    const first = manifest.entries[0];
    const second = manifest.entries[1];
    const third = manifest.entries[2];

    if (!first || !second || !third) {
      throw new Error("expected at least three real corpus entries");
    }

    const bounds = {
      minBytes: manifest.minBytes,
      maxBytes: manifest.maxBytes,
    };
    const cache = createReadOnlyBundleCache(2);
    cache.read(root, first, bounds);
    cache.read(root, second, bounds);
    cache.read(root, first, bounds);

    expect(cache.stats()).toMatchObject({
      hits: 1,
      misses: 2,
      evictions: 0,
      entries: 2,
    });

    cache.read(root, third, bounds);

    expect(cache.stats()).toMatchObject({
      hits: 1,
      misses: 3,
      evictions: 1,
      entries: 2,
    });

    cache.read(root, first, bounds);
    const statsAfterHit = cache.stats();

    expect(statsAfterHit.hits).toBe(2);
    expect(statsAfterHit.misses).toBe(3);

    cache.read(root, second, bounds);

    expect(cache.stats()).toMatchObject({
      hits: 2,
      misses: 4,
      evictions: 2,
      entries: 2,
    });
  });

  it("bounds concurrency and preserves input order", async () => {
    let active = 0;
    let maximum = 0;
    const results = await mapBounded([0, 1, 2, 3, 4, 5], 3, async (item) => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      active -= 1;
      return item * 2;
    });

    expect(maximum).toBeLessThanOrEqual(3);
    expect(results).toEqual([0, 2, 4, 6, 8, 10]);
  });

  it("records cache evictions from a bounded loader cache", async () => {
    const loaded = await measureRealCorpusLoader({
      root: defaultCorpusRoot(),
      limit: 2,
      repeat: 2,
      cacheEntries: 1,
    });

    expect(loaded.counters.evictions).toBeGreaterThan(0);
    expect(loaded.counters.parse).toBe(2 * (1 + 2));
    expect(loaded.counters.round).toBe(2);
    expect(loaded.correctness).toBe("correct");
    expect(loaded.determinism.identical).toBe(true);
  });
});

describe("benchmark CLI argument fail-closed behavior", () => {
  it("parses defaults and opt-in flags", () => {
    const defaults = parseBenchmarkArgs([]);

    expect(defaults.options).toMatchObject({
      mode: "fast",
      corpora: ["synthetic", "real"],
      repeat: 2,
      corpusLimit: 2,
      concurrency: 1,
      optIn: [],
      timeoutMs: 60_000,
      maxOldSpaceMb: 4096,
      rssBudgetKb: "n/a",
      realBundles: false,
      cfa: false,
    });
    expect(defaults.out).toBeNull();
    expect(defaults.help).toBe(false);

    const parsed = parseBenchmarkArgs([
      "--heavy",
      "--corpora",
      "synthetic",
      "--repeat",
      "3",
      "--limit",
      "all",
      "--concurrency",
      "2",
      "--opt-in",
      "opFacts,cut3,cfgFrontier",
      "--rss-budget-kb",
      "2048",
      "--out",
      "report.json",
    ]);

    expect(parsed.options).toMatchObject({
      mode: "heavy",
      corpora: ["synthetic"],
      repeat: 3,
      corpusLimit: "n/a",
      concurrency: 2,
      optIn: ["opFacts", "cut3", "cfgFrontier"],
      rssBudgetKb: 2048,
    });
    expect(parsed.out).toBe("report.json");
  });

  it("rejects unknown flags and malformed values", () => {
    for (const argv of [
      ["--bogus"],
      ["--mode"],
      ["--mode", "slow"],
      ["--repeat", "1"],
      ["--repeat", "1.5"],
      ["--repeat", "1001"],
      ["--limit", "0"],
      ["--limit", "bad"],
      ["--concurrency", "0"],
      ["--corpora", "synthetic,synthetic"],
      ["--corpora", "synthetic,unknown"],
      ["--opt-in", "unknown"],
      ["--opt-in", "opFacts,opFacts"],
      ["--timeout-ms", "0"],
      ["--max-old-space-mb", "0"],
      ["--fast", "--heavy"],
      ["--out"],
    ]) {
      expect(() => parseBenchmarkArgs(argv), argv.join(" ")).toThrow(/.+/);
    }
  });
});

describe("capability gate input and report hardening", () => {
  it("rejects non-finite thresholds and invalid cost metrics", () => {
    const infinite = evaluateCapabilityGate(
      capabilityInput({
        thresholds: {
          maxP95Ratio: Number.POSITIVE_INFINITY,
          maxRssRatio: Number.POSITIVE_INFINITY,
        },
      })
    );

    expect(infinite.state).toBe("rejected");
    expect(infinite.defaultEligible).toBe(false);
    expect(
      infinite.checks.find((entry) => entry.id === "thresholds")?.status
    ).toBe("fail");

    const invalidCost = capabilityInput();
    invalidCost.cost = {
      baseline: invalidCost.cost.baseline,
      candidate: {
        ...invalidCost.cost.candidate,
        p95: -5,
        peakRssKb: -1,
      },
    };
    const invalidCostDecision = evaluateCapabilityGate(invalidCost);

    expect(invalidCostDecision.state).toBe("rejected");
    expect(invalidCostDecision.defaultEligible).toBe(false);
    expect(
      invalidCostDecision.checks.find(
        (entry) => entry.id === "candidate-p95-validity"
      )?.status
    ).toBe("fail");
    expect(
      invalidCostDecision.checks.find(
        (entry) => entry.id === "candidate-peakRssKb-validity"
      )?.status
    ).toBe("fail");

    expect(evaluateCapabilityGate(capabilityInput()).state).toBe(
      "eligible-for-default-review"
    );
  });

  it("rejects opted-in capability eligibility without complete check evidence", () => {
    const forged = cloneReport();

    forged.config.optIn = ["cut3"];
    const cut3 = forged.capabilities.find(
      (entry) => entry.capability === "cut3"
    );

    if (!cut3) {
      throw new Error("expected cut3 capability decision");
    }

    cut3.state = "eligible-for-default-review";
    cut3.defaultEligible = true;
    cut3.checks = [check("peak-rss", "pass", "ok")];
    resignReport(forged);

    expect(() => validatePerformanceReport(forged)).toThrow(
      /requires check|duplicate check/
    );

    const accepted = cloneReport();

    accepted.config.optIn = ["cut3"];
    const acceptedCut3 = accepted.capabilities.find(
      (entry) => entry.capability === "cut3"
    );

    if (!acceptedCut3) {
      throw new Error("expected cut3 capability decision");
    }

    const decision = evaluateCapabilityGate(capabilityInput());

    expect(decision.state).toBe("eligible-for-default-review");

    acceptedCut3.state = decision.state;
    acceptedCut3.defaultEligible = decision.defaultEligible;
    acceptedCut3.checks = decision.checks;
    acceptedCut3.thresholds = decision.thresholds;
    acceptedCut3.reason = decision.reason;
    resignReport(accepted);

    expect(validatePerformanceReport(accepted).status).toBe("pass");
  });
});
