import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import vm from "node:vm";

import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { engineCounters } from "@cj/engine/sandbox.js";
import { runFuzzing } from "@cj/restore/runtime-fuzz.js";
import { createAnalysisFacts } from "@cj/restore/transformer/analysis/facts.js";
import { rebuildBundle } from "cj";
import { runCli } from "cj/cli.js";

import type {
  CheckStatus,
  JsonValue,
  StageContext,
} from "../stages/helpers.js";

const TRIAL = { transforms: { scalarPropagation: true } };
const COST_P95_LIMIT = 0.1;
const COST_RSS_LIMIT = 0.15;
const COST_PAIRS = 20;

/** 一条行为断言：在结果代码上求值 `expression` 应得到 `value`。 */
interface OptimizationBehavior {
  expression: string;
  value: JsonValue;
}

/** 冻结优化语料中的一个 case。 */
interface OptimizationCorpusCase {
  id: string;
  group: string;
  trial: boolean;
  code: string;
  contains?: string[];
  absent?: string[];
  refusals?: string[];
  behavior?: OptimizationBehavior[];
}

/** 单次重建的耗时与常驻内存样本。 */
interface RunSample {
  ms: number;
  rss: number;
}

/** 冷 / 热配对成本的统计结果。 */
interface PairwiseMetrics {
  baselineP95: number;
  trialP95: number;
  p95Ratio: number;
  rssRatio: number;
}

/** 语料 case 的逐项断言结果。 */
interface CorpusCaseResult {
  status: "pass" | "fail";
  id: string;
  reason?: string;
  contains?: boolean;
  absent?: boolean;
  refusals?: boolean;
  behavior?: boolean;
}

/** 单个 A0x 检查展开的返回值。 */
interface CheckResult {
  status?: string;
  ok?: boolean;
}

/** lane 产物中的一条 check。 */
export interface LaneCheck {
  name: string;
  status: CheckStatus;
  detail: unknown;
}

/** lane 产物中的一条 finding。 */
export interface LaneFinding {
  severity: "error" | "info";
  code: string;
  message: string;
  evidence?: unknown;
}

/**
 * Cut 0–3 的实现证据 lane。
 *
 * 它把 A01–A10 的 ATDD 场景、真实 QuickJS fuzz / 差分、默认兼容性、
 * 确定性与冷 / 热配对成本写入同一个 V&V 产物。成本超出冻结门限时只记录
 * `status:"skip"` 与诊断，不把试验路径变成默认发布。
 */
export const optimizationLane = {
  id: "validate/optimization",
  label: "混合分析与静态优化验收",
  category: "validate",

  async run(ctx: StageContext) {
    const cwd = ctx.cwd;
    const corpus = loadCorpus(cwd);
    const checks: LaneCheck[] = [];
    const findings: LaneFinding[] = [];

    addCheck(checks, "A01", checkA01());
    addCheck(checks, "A02", checkA02());
    addCheck(checks, "A03", await checkA03(cwd));
    addCheck(checks, "A04", await checkA04());
    addCheck(checks, "A05", await checkA05());

    const corpusResult = checkCorpus(corpus);
    addCheck(checks, "A06", corpusResult.crossBlock);
    addCheck(checks, "A07", corpusResult.rejects);
    addCheck(checks, "A08", corpusResult.deadBranches);
    addCheck(checks, "A09", corpusResult.determinism);
    addCheck(checks, "A10", corpusResult.regression);

    const cost = measureCost(cwd, corpus);
    checks.push({
      name: "COST",
      status: cost.withinLimits ? "pass" : "skip",
      detail: cost,
    });

    for (const check of checks) {
      if (check.status === "fail") {
        findings.push({
          severity: "error",
          code: `optimization-${check.name.toLowerCase()}-failed`,
          message: `${check.name} 未满足验收条件`,
          evidence: check.detail,
        });
      }
    }

    if (!cost.withinLimits) {
      findings.push({
        severity: "info",
        code: "optimization-cost-over-trial-limit",
        message: "试验路径成本超过默认发布门限，保持试验状态",
        evidence: cost,
      });
    }

    const failed = checks.filter((check) => check.status === "fail").length;

    return {
      status: failed === 0 ? "pass" : "fail",
      summary: {
        cases: checks.length,
        passed: checks.filter((check) => check.status === "pass").length,
        failed,
        anchor: "A01-A10",
        corpus: {
          cases: corpus.length,
          groups: countGroups(corpus),
        },
        recovery: corpusResult.recovery,
        cost: {
          coldP95Ratio: cost.cold.p95Ratio,
          warmP95Ratio: cost.warm.p95Ratio,
          withinLimits: cost.withinLimits,
          trialRecommended: cost.withinLimits,
        },
      },
      checks,
      findings,
    };
  },
};

function addCheck(checks: LaneCheck[], name: string, result: CheckResult) {
  const status: CheckStatus =
    result.status === "pass" ||
    result.status === "fail" ||
    result.status === "skip"
      ? result.status
      : result.ok
        ? "pass"
        : "fail";

  checks.push({ name, status, detail: result });
}

/** 判断一个未知值是否是可以安全遍历的 JSON 值。 */
function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return true;
  }

  if (Array.isArray(value)) {
    return value.every((entry) => isJsonValue(entry));
  }

  if (typeof value === "object") {
    return Object.values(value).every((entry) => isJsonValue(entry));
  }

  return false;
}

/** 判断一个 JSON 值是否是字符串数组。 */
function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  );
}

/** 判断可选字段是否满足字符串数组契约。 */
function isOptionalStringArray(value: unknown): value is string[] | undefined {
  return value === undefined || isStringArray(value);
}

/** 判断一个 JSON 值是否是一条行为断言。 */
function isBehavior(value: unknown): value is OptimizationBehavior {
  if (!(
    isJsonValue(value) &&
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  )) {
    return false;
  }

  return typeof value.expression === "string" && Object.hasOwn(value, "value");
}

/** 判断一个 JSON 值是否是冻结优化语料中的 case。 */
function isCorpusCase(value: unknown): value is OptimizationCorpusCase {
  if (!(
    isJsonValue(value) &&
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  )) {
    return false;
  }

  const record = value;

  return (
    typeof record.id === "string" &&
    typeof record.group === "string" &&
    typeof record.trial === "boolean" &&
    typeof record.code === "string" &&
    isOptionalStringArray(record.contains) &&
    isOptionalStringArray(record.absent) &&
    isOptionalStringArray(record.refusals) &&
    (record.behavior === undefined ||
      (Array.isArray(record.behavior) && record.behavior.every(isBehavior)))
  );
}

function loadCorpus(cwd: string) {
  const raw: unknown = JSON.parse(
    fs.readFileSync(
      path.join(cwd, "packages/verification/src/optimization/corpus.json"),
      "utf8"
    )
  );

  if (!(Array.isArray(raw) && raw.every(isCorpusCase))) {
    throw new TypeError("optimization corpus must be an array of cases");
  }

  if (raw.length === 0) {
    throw new TypeError("optimization corpus must not be empty");
  }

  const ids = new Set<string>();

  for (const entry of raw) {
    if (ids.has(entry.id)) {
      throw new TypeError(`duplicate optimization corpus case id: ${entry.id}`);
    }

    ids.add(entry.id);
  }

  return raw;
}

function countGroups(corpus: OptimizationCorpusCase[]) {
  const groups: Record<string, number> = {};

  for (const entry of corpus) {
    groups[entry.group] = (groups[entry.group] ?? 0) + 1;
  }

  return groups;
}

function normalize(code: string) {
  return code.replaceAll(/\s+/g, " ").trim();
}

function runBehavior(code: string, expression: string) {
  const result: unknown = vm.runInNewContext(
    `(() => { ${code}; return (${expression}); })()`,
    {},
    { timeout: 1000 }
  );

  return result;
}

function parseFixture(code: string) {
  const ast = parse(code, { sourceType: "script" });
  const programPaths: NodePath<t.Program>[] = [];

  traverse(ast, {
    Program(astPath) {
      programPaths.push(astPath);
      astPath.stop();
    },
  });

  const programPath = programPaths[0];

  if (!programPath) {
    throw new Error("fixture has no Program path");
  }

  programPath.scope.crawl();

  return { ast, programPath };
}

function readsOf(programPath: NodePath<t.Program>, name: string) {
  const reads: NodePath[] = [];

  programPath.traverse({
    ReferencedIdentifier(astPath) {
      if (astPath.node.name === name) {
        reads.push(astPath);
      }
    },
  });

  return reads;
}

function checkA01() {
  const { programPath } = parseFixture(
    "function f(p){let x;if(p){x=7}else{x=7}return x+x;}"
  );
  const facts = createAnalysisFacts(programPath, { sourceHash: "vv-a01" });
  const reads = readsOf(programPath, "x");
  const first = facts.queryConstant(reads[0]);
  const second = facts.queryConstant(reads[1]);
  const assignments: t.AssignmentExpression[] = [];

  programPath.traverse({
    AssignmentExpression(path) {
      assignments.push(path.node);
    },
  });

  const lastAssignment = assignments.at(-1);

  if (!lastAssignment) {
    throw new Error("fixture has no assignment expression");
  }

  lastAssignment.right = t.numericLiteral(9);
  programPath.scope.crawl();
  facts.advance();

  const stale = facts.consume(first);
  const changed = facts.queryConstant(reads[0]);
  const ok =
    reads.length === 2 &&
    first.result === "proven" &&
    second.result === "proven" &&
    first.value === 7 &&
    second.value === 7 &&
    first.target.node !== second.target.node &&
    stale?.reasonCode === "stale-snapshot" &&
    changed.reasonCode === "non-constant-join";

  return ok
    ? { status: "pass", targets: 2, stale: stale?.reasonCode }
    : { status: "fail", first, second, stale, changed };
}

function checkA02() {
  const { programPath } = parseFixture(
    "function f(p){let x;if(p){x=7}else{x=7}return x;}"
  );
  const mismatchFacts = createAnalysisFacts(programPath, {
    sourceHash: "vv-a02",
  });
  const mismatch = mismatchFacts.checkSource("other");
  const facts = createAnalysisFacts(programPath, { sourceHash: "vv-a02" });
  const [read] = readsOf(programPath, "x");
  const ambiguous = facts.queryLocation({ line: 1 });
  const budgetFacts = createAnalysisFacts(programPath, {
    sourceHash: "vv-a02",
    maxIterations: 1,
  });
  const budget = budgetFacts.queryConstant(read);
  const contradicted = facts.recordEvidence(read, {
    source: "abstract",
    value: 7,
  });
  const conflict = facts.recordEvidence(read, {
    source: "runtime",
    value: 9,
  });
  const ok =
    mismatch === false &&
    ambiguous.reasonCode === "ambiguous-location" &&
    budget.reasonCode === "budget-exhausted" &&
    contradicted?.result === "proven" &&
    conflict?.result === "contradicted";

  return ok
    ? {
        status: "pass",
        reasons: ["source", "ambiguous", "budget", "contradicted"],
      }
    : { status: "fail", mismatch, ambiguous, budget, conflict };
}

async function checkA03(cwd: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-vv-analyze-"));

  try {
    const input = path.join(directory, "fixture.js");
    const traceFile = path.join(directory, "trace.json");
    const code = [
      'console.log("EXECUTED");',
      "globalThis.answer = 42;",
      "function f(p){return p+1}",
    ].join("\n");

    fs.writeFileSync(input, code);
    fs.writeFileSync(
      traceFile,
      JSON.stringify({ calls: [], branches: [], values: [], taint: [] })
    );

    const before = fs.readFileSync(input);
    const creations = engineCounters.sandboxCreations;
    let stdout = "";
    let stderr = "";
    const exitCode = await runCli(
      [input, "--analyze", "--insight", "--trace", traceFile],
      {
        stdout: { write: (chunk) => (stdout += chunk) },
        stderr: { write: (chunk) => (stderr += chunk) },
      }
    );
    const unchanged = fs.readFileSync(input).equals(before);
    const noExecution =
      engineCounters.sandboxCreations === creations &&
      !stdout.includes("EXECUTED");
    let parsed = false;

    try {
      JSON.parse(stdout);
      parsed = true;
    } catch {
      parsed = false;
    }

    const ok =
      cwd.length > 0 &&
      exitCode === 0 &&
      unchanged &&
      noExecution &&
      parsed &&
      stderr === "";

    return ok
      ? {
          status: "pass",
          executorCalls: engineCounters.sandboxCreations - creations,
          inputUnchanged: unchanged,
        }
      : { status: "fail", exitCode, unchanged, noExecution, parsed, stderr };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function checkA04() {
  const code =
    'function f(p){if(p){console.log("yes")}else{console.log("no")}}';
  const result = await runFuzzing(
    code,
    { cases: [{ targetName: "f", args: [true] }] },
    { seed: 1, maxCases: 8 }
  );
  const directions = result.coverage.uniqueDirections;
  const ok =
    directions.filter((entry) => entry.endsWith(":true")).length === 1 &&
    directions.filter((entry) => entry.endsWith(":false")).length === 1 &&
    result.feedback.generated > 0 &&
    result.feedback.uncovered.length === 0;

  return ok
    ? {
        status: "pass",
        directions: result.coverage.branchDirections,
        feedback: result.feedback.generated,
      }
    : { status: "fail", coverage: result.coverage, feedback: result.feedback };
}

async function checkA05() {
  const original = 'function f(p){if(p===1){return "one"}return "two"}';
  const candidate = 'function f(p){if(p===1){return "one"}return "three"}';
  const result = await runFuzzing(
    original,
    {
      cases: [
        { targetName: "f", args: [1] },
        { targetName: "f", args: [2] },
      ],
    },
    {
      seed: 1,
      maxCases: 2,
      candidateCode: candidate,
      feedback: false,
    }
  );
  const [counterexample] = result.differential.counterexamples;
  const replay = counterexample
    ? await runFuzzing(
        original,
        { cases: [{ ...counterexample.input }] },
        { seed: 1, maxCases: 1, candidateCode: candidate, feedback: false }
      )
    : null;
  const ok =
    result.differential.counterexamples.length === 1 &&
    counterexample?.firstDifference?.field === "value" &&
    replay?.differential.counterexamples.length === 1;

  return ok && counterexample
    ? {
        status: "pass",
        input: counterexample.input,
        firstDifference: counterexample.firstDifference,
      }
    : { status: "fail", differential: result.differential, replay };
}

function behaviorMatches(entry: OptimizationCorpusCase, code: string) {
  return (entry.behavior ?? []).every((check) => {
    try {
      return Object.is(runBehavior(code, check.expression), check.value);
    } catch {
      return false;
    }
  });
}

function corpusAssertions(
  entry: OptimizationCorpusCase,
  result: ReturnType<typeof rebuildBundle>
) {
  const output = normalize(result.code);

  return {
    contains: (entry.contains ?? []).every((text) => output.includes(text)),
    absent: (entry.absent ?? []).every((text) => !output.includes(text)),
    refusals: (entry.refusals ?? []).every((code) =>
      result.audit.refusals.some((item) => item.code === code)
    ),
    behavior: behaviorMatches(entry, result.code),
  };
}

function checkCorpus(corpus: OptimizationCorpusCase[]) {
  const crossBlock: CorpusCaseResult[] = [];
  const rejects: CorpusCaseResult[] = [];
  const deadBranches: CorpusCaseResult[] = [];
  let determinism = true;
  const recovery = { defaultCrossBlock: 0, trialCrossBlock: 0 };

  for (const entry of corpus) {
    const baseline = rebuildBundle(entry.code);
    const options = entry.trial ? TRIAL : {};
    const result = rebuildBundle(entry.code, options);
    const output = normalize(result.code);

    if (result.audit.status !== "verified") {
      const failed: CorpusCaseResult = {
        status: "fail",
        id: entry.id,
        reason: "not-verified",
      };

      if (entry.group === "cross-block") crossBlock.push(failed);
      if (entry.group === "reject") rejects.push(failed);
      if (entry.group === "dead-branch") deadBranches.push(failed);
      continue;
    }

    const assertions = corpusAssertions(entry, result);

    if (Object.values(assertions).some((value) => !value)) {
      const failed: CorpusCaseResult = {
        status: "fail",
        id: entry.id,
        ...assertions,
      };

      if (entry.group === "cross-block") crossBlock.push(failed);
      if (entry.group === "reject") rejects.push(failed);
      if (entry.group === "dead-branch") deadBranches.push(failed);
      continue;
    }

    if (entry.group === "cross-block") {
      crossBlock.push({ status: "pass", id: entry.id });
      recovery.defaultCrossBlock += normalize(baseline.code).includes(
        "return 8;"
      )
        ? 1
        : 0;
      recovery.trialCrossBlock += output.includes("return 8;") ? 1 : 0;
    }

    if (entry.group === "reject") {
      rejects.push({ status: "pass", id: entry.id });
    }

    if (entry.group === "dead-branch") {
      deadBranches.push({ status: "pass", id: entry.id });
    }

    const again = rebuildBundle(entry.code, options);
    const twice = rebuildBundle(result.code, options);

    if (
      again.code !== result.code ||
      again.audit.outputHash !== result.audit.outputHash ||
      again.audit.status !== result.audit.status ||
      twice.code !== result.code ||
      twice.audit.outputHash !== result.audit.outputHash ||
      twice.audit.status !== "verified"
    ) {
      determinism = false;
    }
  }

  return {
    crossBlock: summarizeGroup(crossBlock),
    rejects: summarizeGroup(rejects),
    deadBranches: summarizeGroup(deadBranches),
    determinism: determinism
      ? { status: "pass" }
      : { status: "fail", reason: "non-deterministic" },
    regression: summarizeGroup(checkRegression(corpus)),
    recovery,
  };
}

function summarizeGroup(entries: CorpusCaseResult[]) {
  if (entries.length === 0) {
    return { status: "fail", cases: 0, reason: "empty-group" };
  }

  const failed = entries.filter((entry) => entry.status === "fail");

  return failed.length === 0
    ? { status: "pass", cases: entries.length }
    : { status: "fail", cases: entries.length, failed };
}

function checkRegression(corpus: OptimizationCorpusCase[]) {
  const entries: CorpusCaseResult[] = [];

  for (const entry of corpus.filter((item) => item.group === "regression")) {
    const baseline = rebuildBundle(entry.code);
    const trial = rebuildBundle(entry.code, TRIAL);
    const baselineAssertions = corpusAssertions(entry, baseline);
    const trialAssertions = corpusAssertions(entry, trial);
    const ok =
      baseline.audit.status === "verified" &&
      trial.audit.status === "verified" &&
      trial.code === baseline.code &&
      trial.audit.outputHash === baseline.audit.outputHash &&
      Object.values(baselineAssertions).every(Boolean) &&
      Object.values(trialAssertions).every(Boolean);
    entries.push(
      ok
        ? { status: "pass", id: entry.id }
        : { status: "fail", id: entry.id, ...trialAssertions }
    );
  }

  return entries;
}

function measureCost(cwd: string, corpus: OptimizationCorpusCase[]) {
  const entry = corpus.find((item) => item.id === "cross-block/switch-same");
  const code = entry?.code ?? "function f(p){return p+1}";

  const cold: PairwiseMetrics = pairwise(
    () => coldRun(cwd, code, false),
    () => coldRun(cwd, code, true)
  );
  warmInProcess(code);
  const warm: PairwiseMetrics = pairwise(
    () => warmRun(code, false),
    () => warmRun(code, true)
  );

  return {
    pairs: COST_PAIRS,
    cold,
    warm,
    withinLimits:
      cold.p95Ratio <= 1 + COST_P95_LIMIT &&
      warm.p95Ratio <= 1 + COST_P95_LIMIT &&
      cold.rssRatio <= 1 + COST_RSS_LIMIT &&
      warm.rssRatio <= 1 + COST_RSS_LIMIT,
  };
}

function pairwise(baselineRun: () => RunSample, trialRun: () => RunSample) {
  const baseline: RunSample[] = [];
  const trial: RunSample[] = [];

  for (let index = 0; index < COST_PAIRS; index++) {
    const first = index % 2 === 0 ? baselineRun : trialRun;
    const second = index % 2 === 0 ? trialRun : baselineRun;
    const firstResult = first();
    const secondResult = second();

    if (index % 2 === 0) {
      baseline.push(firstResult);
      trial.push(secondResult);
    } else {
      trial.push(firstResult);
      baseline.push(secondResult);
    }
  }

  const baselineP95 = p95(baseline.map((item) => item.ms));
  const trialP95 = p95(trial.map((item) => item.ms));
  const baselineRss = p95(baseline.map((item) => item.rss));
  const trialRss = p95(trial.map((item) => item.rss));

  return {
    baselineP95,
    trialP95,
    p95Ratio: ratio(trialP95, baselineP95),
    rssRatio: ratio(trialRss, baselineRss),
  };
}

const COLD_SCRIPT = `
const { rebuildBundle } = await import(process.env.CJ_ENTRY);
const code = process.env.CJ_CODE;
const trial = process.env.CJ_TRIAL === "1";
const started = performance.now();
rebuildBundle(code, trial ? { transforms: { scalarPropagation: true } } : {});
console.log(JSON.stringify({
  ms: performance.now() - started,
  rss: process.resourceUsage().maxRSS * 1024,
}));
`;

/** 判断一个 JSON 值是否是冷启动样本。 */
function isRunSample(value: unknown): value is RunSample {
  return (
    isJsonValue(value) &&
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof value.ms === "number" &&
    typeof value.rss === "number"
  );
}

function coldRun(cwd: string, code: string, trial: boolean) {
  const output = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", COLD_SCRIPT],
    {
      cwd,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        CJ_ENTRY: pathToFileURL(path.join(cwd, "packages/cj/dist/index.js"))
          .href,
        CJ_CODE: code,
        CJ_TRIAL: trial ? "1" : "0",
      },
    }
  );
  const lastLine = output.trim().split("\n").at(-1);

  if (lastLine === undefined) {
    throw new Error("cold run produced no output");
  }

  const parsed: unknown = JSON.parse(lastLine);

  if (!isRunSample(parsed)) {
    throw new TypeError("cold run output must contain numeric ms and rss");
  }

  return parsed;
}

function warmInProcess(code: string) {
  for (let index = 0; index < 3; index++) {
    rebuildBundle(code);
    rebuildBundle(code, TRIAL);
  }
}

function warmRun(code: string, trial: boolean) {
  const started = performance.now();
  rebuildBundle(code, trial ? TRIAL : {});
  const elapsed = performance.now() - started;

  return {
    ms: elapsed,
    rss: process.memoryUsage().rss,
  };
}

function p95(values: number[]) {
  if (values.length === 0) {
    return 0;
  }

  const sorted = [...values].sort((left, right) => left - right);

  return (
    sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ??
    0
  );
}

function ratio(value: number, baseline: number) {
  if (!baseline) {
    return 1;
  }

  return value / baseline;
}
