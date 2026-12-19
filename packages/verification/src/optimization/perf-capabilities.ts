/* oxlint-disable jsdoc-js/require-jsdoc, landmines/no-explicit-return-types, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions -- opt-in capability experiments parse frozen corpus JSON and measure baseline/candidate cost and quality at one boundary */
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";

import generateModule from "@babel/generator";
import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { createStats } from "@cj/restore/model/stats.js";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import { runScalarPropagation } from "@cj/restore/transformer/expression/scalar-propagation.js";

import { evaluateExpression } from "../fixture-execution.js";
import {
  defaultCorpusRoot,
  decisionEntriesOf,
} from "../reconstruction/real-corpus.js";
import { hashJson, sha256 } from "../vv/harness/stable.js";
import {
  MISSING_INCONCLUSIVE,
  MISSING_NA,
  captureEnvironmentIdentity,
  environmentIdentityHash,
  evaluateCapabilityGate,
  summarizeLatency,
  unmeasuredCapabilityDecision,
} from "./perf-metrics.js";
import type {
  CapabilityDecision,
  CapabilityGateInput,
  CapabilityRepeatEvidence,
  DeterminismRun,
  LatencySummary,
} from "./perf-metrics.js";

const traverse = traverseModule;
const OP_FACTS_CODE = "function f(p){let x=1; (x = 2, x + 1);} f(true);";
const CUT3_TRIAL = { transforms: { scalarPropagation: true } };

interface TimedSide {
  durations: number[];
  runs: DeterminismRun[];
  refusals: number;
  complete: boolean;
  semantic: boolean;
  firstHash: string;
  firstAuditHash: string;
  firstOrderHash: string;
}

function averageLatency(durations: readonly number[]): LatencySummary {
  return summarizeLatency(durations);
}

function parseProgramPath(code: string) {
  const ast = parse(code, {
    sourceType: "script",
    allowReturnOutsideFunction: true,
  });
  let programPath: NodePath<t.Program> | null = null;

  traverse(ast, {
    Program(path) {
      programPath = path;
      path.stop();
    },
  });

  if (!programPath) {
    throw new Error("fixture did not produce a Program path");
  }

  return { ast, programPath };
}

function opFactsSide(options: {
  code: string;
  opFacts: boolean;
  repeat: number;
}): TimedSide {
  const durations: number[] = [];
  const runs: DeterminismRun[] = [];
  const outputs: string[] = [];
  const outputHashes: string[] = [];
  const auditHashes: string[] = [];
  const orderHashes: string[] = [];
  let refusals = 0;
  let complete = true;

  for (let index = 0; index < options.repeat; index++) {
    const started = performance.now();
    const { ast, programPath } = parseProgramPath(options.code);
    const stats = createStats();
    const result = runScalarPropagation(programPath, stats, {
      opFacts: options.opFacts,
      sourceHash: sha256(options.code),
    });
    const output = generateModule(ast).code;
    durations.push(performance.now() - started);
    outputs.push(output);

    const entries = stats.decisions.entries.map((entry) => ({
      anchorId: entry.anchorId,
      ordinal: entry.ordinal,
      pass: entry.pass,
      verdict: entry.verdict,
      check: entry.check,
      code: entry.code,
    }));
    if (index === 0) {
      refusals = entries.filter((entry) => entry.verdict === "reject").length;
      complete = stats.decisions.entries.length < stats.decisions.maxDecisions;
    }
    const outputHash = sha256(output);
    const auditHash = hashJson({
      candidates: result.candidates,
      committed: result.committed,
      facts: stats.scalarFactStats,
      counts: {
        accept: stats.decisions.counts.accept,
        reject: stats.decisions.counts.reject,
        defer: stats.decisions.counts.defer,
        conflicts: stats.decisions.conflicts,
        suppressed: stats.decisions.suppressed,
      },
    });
    const orderHash = hashJson(entries);

    outputHashes.push(outputHash);
    auditHashes.push(auditHash);
    orderHashes.push(orderHash);
    runs.push({
      outputHash,
      auditHash,
      status: "complete",
      decisionOrderHash: orderHash,
    });
  }

  let baselineValue: unknown = MISSING_INCONCLUSIVE;
  let baselineOk = false;

  try {
    baselineValue = evaluateExpression(options.code, "f(true)");
    baselineOk = true;
  } catch {
    baselineOk = false;
  }

  let semantic = baselineOk;
  for (const output of outputs) {
    try {
      if (
        !baselineOk ||
        !Object.is(evaluateExpression(output, "f(true)"), baselineValue)
      ) {
        semantic = false;
      }
    } catch {
      semantic = false;
    }
  }

  return {
    durations,
    runs,
    refusals,
    complete,
    semantic,
    firstHash: outputHashes[0] ?? MISSING_NA,
    firstAuditHash: auditHashes[0] ?? MISSING_NA,
    firstOrderHash: orderHashes[0] ?? MISSING_NA,
  };
}

function deterministicSide(side: TimedSide) {
  if (side.runs.length === 0) {
    return MISSING_INCONCLUSIVE;
  }

  const first = side.runs[0];

  if (!first) {
    return MISSING_INCONCLUSIVE;
  }

  return side.runs.every(
    (run) =>
      run.outputHash === first.outputHash &&
      run.auditHash === first.auditHash &&
      run.decisionOrderHash === first.decisionOrderHash &&
      run.status === first.status
  );
}

function repeatEvidenceOf(
  runs: readonly DeterminismRun[]
): CapabilityRepeatEvidence {
  return {
    outputHashes: runs.map((run) =>
      typeof run.outputHash === "string" ? run.outputHash : MISSING_NA
    ),
    auditHashes: runs.map((run) =>
      typeof run.auditHash === "string" ? run.auditHash : MISSING_NA
    ),
    decisionOrderHashes: runs.map((run) =>
      typeof run.decisionOrderHash === "string"
        ? run.decisionOrderHash
        : MISSING_NA
    ),
  };
}

function costSide(side: TimedSide, repeat: number) {
  const latency = averageLatency(side.durations);
  const totalMs = side.durations.reduce((sum, value) => sum + value, 0);
  return {
    latency,
    cost: {
      p50: latency.p50,
      p95: latency.p95,
      peakRssKb: process.resourceUsage().maxRSS,
      timeout: false as const,
      truncated: false as const,
      // 同进程 maxRSS 是进程累计值，无法独立归因到 baseline / candidate；
      // 因此门禁必须对此保持 inconclusive 而不是伪造比值。
      rssAttribution: "shared-process" as const,
    },
    note: `samples=${side.durations.length} totalMs=${Math.round(totalMs * 1000) / 1000} repeat=${repeat}`,
  };
}

function capabilityInput(
  capability: CapabilityGateInput["capability"],
  quality: CapabilityGateInput["quality"],
  baseline: TimedSide,
  candidate: TimedSide,
  repeat: number,
  environment = captureEnvironmentIdentity()
): CapabilityGateInput {
  const environmentHash = environmentIdentityHash(environment);
  const baselineCost = costSide(baseline, repeat);
  const candidateCost = costSide(candidate, repeat);

  return {
    capability,
    environment,
    environmentHash,
    quality,
    cost: {
      baseline: baselineCost.cost,
      candidate: candidateCost.cost,
    },
  };
}

export interface OpFactsExperimentOptions {
  repeat: number;
}

/** 显式 opFacts 成本 / 质量门禁实验；默认保持 opt-in。 */
export function measureOpFactsExperiment(
  options: OpFactsExperimentOptions
): CapabilityDecision {
  if (!Number.isSafeInteger(options.repeat) || options.repeat < 2) {
    throw new TypeError("opFacts experiment repeat must be an integer >= 2");
  }

  const baseline = opFactsSide({
    code: OP_FACTS_CODE,
    opFacts: false,
    repeat: options.repeat,
  });
  const candidate = opFactsSide({
    code: OP_FACTS_CODE,
    opFacts: true,
    repeat: options.repeat,
  });
  const environment = captureEnvironmentIdentity();
  const baselineDeterministic = deterministicSide(baseline);
  const candidateDeterministic = deterministicSide(candidate);
  const input = capabilityInput(
    "opFacts",
    {
      semanticCorrectness: baseline.semantic && candidate.semantic,
      deterministic:
        baselineDeterministic === true && candidateDeterministic === true,
      evidenceComplete: baseline.complete && candidate.complete,
      refusalPolicy: "no-new",
      baselineRefusals: baseline.refusals,
      candidateRefusals: candidate.refusals,
      baselineOutputHash: baseline.firstHash,
      candidateOutputHash: candidate.firstHash,
      baselineAuditHash: baseline.firstAuditHash,
      candidateAuditHash: candidate.firstAuditHash,
      baselineDecisionOrderHash: baseline.firstOrderHash,
      candidateDecisionOrderHash: candidate.firstOrderHash,
      baselineRuns: repeatEvidenceOf(baseline.runs),
      candidateRuns: repeatEvidenceOf(candidate.runs),
    },
    baseline,
    candidate,
    options.repeat,
    environment
  );

  return evaluateCapabilityGate(input);
}

interface Cut3CorpusCase {
  id: string;
  group?: string;
  trial?: boolean;
  code: string;
  contains?: readonly string[];
  absent?: readonly string[];
  refusals?: readonly string[];
  behavior?: readonly { expression: string; value: unknown }[];
}

function parseCut3Corpus(value: unknown): Cut3CorpusCase[] {
  if (!Array.isArray(value)) {
    throw new TypeError("optimization corpus must be an array");
  }

  const cases: Cut3CorpusCase[] = [];

  for (const [index, entry] of value.entries()) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new TypeError(
        `optimization corpus entry ${index} must be an object`
      );
    }

    // SAFETY: the frozen corpus is checked field-by-field below before use.
    const record = entry as Record<string, unknown>;

    if (
      typeof record.id !== "string" ||
      typeof record.code !== "string" ||
      (record.trial !== undefined && typeof record.trial !== "boolean") ||
      (record.group !== undefined && typeof record.group !== "string")
    ) {
      throw new TypeError(`optimization corpus entry ${index} is malformed`);
    }

    const stringList = (
      field: "contains" | "absent" | "refusals"
    ): string[] | undefined => {
      const raw = record[field];

      if (raw === undefined) {
        return;
      }

      if (
        !Array.isArray(raw) ||
        !raw.every((item) => typeof item === "string")
      ) {
        throw new TypeError(
          `optimization corpus entry ${index}.${field} must be a string array`
        );
      }

      return raw;
    };

    const behavior = (():
      | { expression: string; value: unknown }[]
      | undefined => {
      const raw = record.behavior;

      if (raw === undefined) {
        return;
      }

      if (!Array.isArray(raw)) {
        throw new TypeError(
          `optimization corpus entry ${index}.behavior must be an array`
        );
      }

      return raw.map((item, behaviorIndex) => {
        if (
          typeof item !== "object" ||
          item === null ||
          Array.isArray(item) ||
          typeof Reflect.get(item, "expression") !== "string" ||
          !Object.hasOwn(item, "value")
        ) {
          throw new TypeError(
            `optimization corpus entry ${index}.behavior[${behaviorIndex}] is malformed`
          );
        }

        return {
          expression: String(Reflect.get(item, "expression")),
          value: Reflect.get(item, "value"),
        };
      });
    })();

    cases.push({
      id: record.id,
      code: record.code,
      group: typeof record.group === "string" ? record.group : undefined,
      trial: typeof record.trial === "boolean" ? record.trial : undefined,
      contains: stringList("contains"),
      absent: stringList("absent"),
      refusals: stringList("refusals"),
      behavior,
    });
  }

  return cases;
}

function normalizeOutput(code: string) {
  return code.replaceAll(/\s+/g, " ").trim();
}

function loadCut3Corpus(root: string) {
  const file = path.join(
    root,
    "packages/verification/src/optimization/corpus.json"
  );
  const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));

  return parseCut3Corpus(parsed);
}

export interface Cut3ExperimentOptions {
  root?: string;
  repeat: number;
  limit?: number;
}

interface Cut3Run {
  duration: number;
  outputHash: string;
  auditHash: string;
  decisionOrderHash: string;
  status: string;
  code: string;
  audit: ReturnType<typeof rebuildBundle>["audit"];
}

function rebuildForCut3(
  code: string,
  trial: boolean
): Omit<Cut3Run, "duration"> {
  const result = rebuildBundle(code, trial ? CUT3_TRIAL : {});
  const entries = decisionEntriesOf(result);

  return {
    outputHash: result.audit.outputHash,
    auditHash: hashJson(result.audit),
    decisionOrderHash: hashJson(
      entries.map((entry) => ({
        anchorId: entry.anchorId,
        ordinal: entry.ordinal,
        pass: entry.pass,
        verdict: entry.verdict,
        check: entry.check,
        code: entry.code,
      }))
    ),
    status: result.audit.status,
    code: result.code,
    audit: result.audit,
  };
}

function cut3Complete(run: Omit<Cut3Run, "duration">) {
  const adjudicationTruncated =
    run.audit.adjudication?.summary?.truncated === true;

  return (
    run.audit.converged === true &&
    run.audit.idempotent === true &&
    !adjudicationTruncated &&
    run.audit.stopReason !== "cycle" &&
    run.audit.stopReason !== "max-rounds"
  );
}

/** 显式 Cut3（默认启用 scalarPropagation）成本 / 质量门禁实验。 */
export function measureCut3Experiment(
  options: Cut3ExperimentOptions
): CapabilityDecision {
  if (!Number.isSafeInteger(options.repeat) || options.repeat < 2) {
    throw new TypeError("Cut3 experiment repeat must be an integer >= 2");
  }

  if (
    options.limit !== undefined &&
    (!Number.isSafeInteger(options.limit) || options.limit <= 0)
  ) {
    throw new TypeError("Cut3 experiment limit must be a positive integer");
  }

  const root = options.root ?? defaultCorpusRoot();
  const allCases = loadCut3Corpus(root);
  const cases =
    options.limit === undefined ? allCases : allCases.slice(0, options.limit);

  if (cases.length === 0) {
    throw new TypeError("Cut3 experiment selected no corpus cases");
  }

  const baselineDurations: number[] = [];
  const candidateDurations: number[] = [];
  const baselineRepeatParts = Array.from({ length: options.repeat }, () => ({
    outputs: [] as string[],
    audits: [] as string[],
    orders: [] as string[],
  }));
  const candidateRepeatParts = Array.from({ length: options.repeat }, () => ({
    outputs: [] as string[],
    audits: [] as string[],
    orders: [] as string[],
  }));
  let baselineRefusals = 0;
  let candidateRefusals = 0;
  let semantic = true;
  let complete = true;
  let deterministic = true;

  for (const entry of cases) {
    const baselineFirst = rebuildForCut3(entry.code, false);
    const candidateFirst = rebuildForCut3(entry.code, true);
    baselineRefusals += baselineFirst.audit.refusals.length;
    candidateRefusals += candidateFirst.audit.refusals.length;

    if (!cut3Complete(baselineFirst) || !cut3Complete(candidateFirst)) {
      complete = false;
    }

    if (
      baselineFirst.status !== "verified" ||
      candidateFirst.status !== "verified"
    ) {
      semantic = false;
    }

    const candidateNormalized = normalizeOutput(candidateFirst.code);

    if (entry.trial === true) {
      for (const text of entry.contains ?? []) {
        if (!candidateNormalized.includes(text)) semantic = false;
      }
      for (const text of entry.absent ?? []) {
        if (candidateNormalized.includes(text)) semantic = false;
      }
      for (const code of entry.refusals ?? []) {
        if (!candidateFirst.audit.refusals.some((item) => item.code === code)) {
          semantic = false;
        }
      }
    }

    if (entry.group === "regression") {
      if (
        candidateFirst.code !== baselineFirst.code ||
        candidateFirst.outputHash !== baselineFirst.outputHash
      ) {
        semantic = false;
      }
    }

    for (const check of entry.behavior ?? []) {
      try {
        if (
          !Object.is(
            evaluateExpression(entry.code, check.expression),
            check.value
          )
        ) {
          semantic = false;
        }
        if (
          !Object.is(
            evaluateExpression(candidateFirst.code, check.expression),
            check.value
          )
        ) {
          semantic = false;
        }
        if (
          !Object.is(
            evaluateExpression(baselineFirst.code, check.expression),
            check.value
          )
        ) {
          semantic = false;
        }
      } catch {
        semantic = false;
      }
    }

    const baselineEntryRuns: DeterminismRun[] = [];
    const candidateEntryRuns: DeterminismRun[] = [];

    for (let index = 0; index < options.repeat; index++) {
      const runBaseline = () => {
        const started = performance.now();
        const result = rebuildForCut3(entry.code, false);
        baselineDurations.push(performance.now() - started);

        return result;
      };
      const runCandidate = () => {
        const started = performance.now();
        const result = rebuildForCut3(entry.code, true);
        candidateDurations.push(performance.now() - started);

        return result;
      };
      let baselineResult: Omit<Cut3Run, "duration">;
      let candidateResult: Omit<Cut3Run, "duration">;

      if (index % 2 === 0) {
        baselineResult = runBaseline();
        candidateResult = runCandidate();
      } else {
        candidateResult = runCandidate();
        baselineResult = runBaseline();
      }

      const toRun = (result: Omit<Cut3Run, "duration">): DeterminismRun => ({
        outputHash: result.outputHash,
        auditHash: result.auditHash,
        status: result.status as DeterminismRun["status"],
        decisionOrderHash: result.decisionOrderHash,
      });
      baselineEntryRuns.push(toRun(baselineResult));
      candidateEntryRuns.push(toRun(candidateResult));

      const baselineParts = baselineRepeatParts[index];
      const candidateParts = candidateRepeatParts[index];

      if (!baselineParts || !candidateParts) {
        throw new Error("Cut3 repeat partition missing");
      }

      baselineParts.outputs.push(baselineResult.outputHash);
      baselineParts.audits.push(baselineResult.auditHash);
      baselineParts.orders.push(baselineResult.decisionOrderHash);
      candidateParts.outputs.push(candidateResult.outputHash);
      candidateParts.audits.push(candidateResult.auditHash);
      candidateParts.orders.push(candidateResult.decisionOrderHash);
    }

    const firstBaselineEntry = baselineEntryRuns[0];
    const firstCandidateEntry = candidateEntryRuns[0];
    const baselineConsistent =
      firstBaselineEntry !== undefined &&
      baselineEntryRuns.every(
        (run) =>
          run.outputHash === firstBaselineEntry.outputHash &&
          run.auditHash === firstBaselineEntry.auditHash &&
          run.decisionOrderHash === firstBaselineEntry.decisionOrderHash &&
          run.status === firstBaselineEntry.status
      );
    const candidateConsistent =
      firstCandidateEntry !== undefined &&
      candidateEntryRuns.every(
        (run) =>
          run.outputHash === firstCandidateEntry.outputHash &&
          run.auditHash === firstCandidateEntry.auditHash &&
          run.decisionOrderHash === firstCandidateEntry.decisionOrderHash &&
          run.status === firstCandidateEntry.status
      );

    if (!baselineConsistent || !candidateConsistent) {
      deterministic = false;
    }
  }
  const baselineRuns: CapabilityRepeatEvidence = {
    outputHashes: baselineRepeatParts.map((parts) => hashJson(parts.outputs)),
    auditHashes: baselineRepeatParts.map((parts) => hashJson(parts.audits)),
    decisionOrderHashes: baselineRepeatParts.map((parts) =>
      hashJson(parts.orders)
    ),
  };
  const candidateRuns: CapabilityRepeatEvidence = {
    outputHashes: candidateRepeatParts.map((parts) => hashJson(parts.outputs)),
    auditHashes: candidateRepeatParts.map((parts) => hashJson(parts.audits)),
    decisionOrderHashes: candidateRepeatParts.map((parts) =>
      hashJson(parts.orders)
    ),
  };
  const environment = captureEnvironmentIdentity();
  const baselineLatency = averageLatency(baselineDurations);
  const candidateLatency = averageLatency(candidateDurations);
  const input: CapabilityGateInput = {
    capability: "cut3",
    environment,
    environmentHash: environmentIdentityHash(environment),
    quality: {
      semanticCorrectness: semantic,
      deterministic,
      evidenceComplete: complete,
      refusalPolicy: "not-required",
      baselineRefusals,
      candidateRefusals,
      baselineOutputHash: baselineRuns.outputHashes[0] ?? MISSING_NA,
      candidateOutputHash: candidateRuns.outputHashes[0] ?? MISSING_NA,
      baselineAuditHash: baselineRuns.auditHashes[0] ?? MISSING_NA,
      candidateAuditHash: candidateRuns.auditHashes[0] ?? MISSING_NA,
      baselineDecisionOrderHash:
        baselineRuns.decisionOrderHashes[0] ?? MISSING_NA,
      candidateDecisionOrderHash:
        candidateRuns.decisionOrderHashes[0] ?? MISSING_NA,
      baselineRuns,
      candidateRuns,
    },
    cost: {
      baseline: {
        p50: baselineLatency.p50,
        p95: baselineLatency.p95,
        peakRssKb: process.resourceUsage().maxRSS,
        timeout: false,
        truncated: false,
        rssAttribution: "shared-process",
      },
      candidate: {
        p50: candidateLatency.p50,
        p95: candidateLatency.p95,
        peakRssKb: process.resourceUsage().maxRSS,
        timeout: false,
        truncated: false,
        rssAttribution: "shared-process",
      },
    },
  };

  return evaluateCapabilityGate(input);
}

/** CFG frontier 尚未有默认替换消费者；没有测量值时保持 not-measured。 */
export function measureCfgFrontierExperiment(): CapabilityDecision {
  const environmentHash = environmentIdentityHash(captureEnvironmentIdentity());

  return unmeasuredCapabilityDecision(
    "cfgFrontier",
    environmentHash,
    "CFG frontier 仍是差分实验，缺少第二个默认消费者与成本/质量测量；保持 opt-in"
  );
}
