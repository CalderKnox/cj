import { sourceHash } from "@cj/analysis/dynamic.js";
import { boundaryValues } from "@cj/core/shared/boundary-values.js";
import type { DynamicValue } from "@cj/core/shared/boundary-values.js";
import { positiveInteger } from "@cj/core/shared/budgets.js";
import { sha256 } from "@cj/engine/hash.js";
import type { JsonObject, JsonSerializable } from "@cj/engine/hash.js";
import type { EngineError } from "@cj/engine/runtime/contracts.js";
import type { RuntimeLimits } from "@cj/engine/runtime/limits.js";
import type { DecodedValue } from "@cj/engine/runtime/serialize.js";

import {
  classifyFailure,
  runInstrumentedProgram,
  runUninstrumentedOutcome,
} from "./runtime-instrument.js";
import type { InstrumentRunOptions } from "./runtime-instrument.js";

const DEFAULT_MAX_FUZZ_CASES = 8;

/** 探针记录的标量值。 */
type ProbeScalar = string | number | boolean | null;

/** fuzz 失败分类。 */
type FailureKind = "program" | "instrumentation" | "timeout" | null;

/** 参与确定性哈希的运行时值。 */
type FuzzHashInput = DynamicValue | DecodedValue;

/** 一条 fuzz 用例（campaign 输入与反馈派生用例共用）。 */
interface FuzzCase {
  id?: string;
  targetName?: string | null;
  args?: DynamicValue[];
  globals?: Record<string, DynamicValue>;
  targetProbe?: string | null;
}

interface QueueItem {
  entry: FuzzCase;
  feedback: boolean;
}

interface Probe {
  id: string;
  kind: string;
  line: number | null;
  column: number | null;
}

interface BranchEvent {
  id: string;
  line: number | null;
  value: ProbeScalar;
}

/** 一条 fuzz 用例的执行记录。 */
export interface CaseRecord {
  id: string;
  ok: boolean;
  error: EngineError | null;
  failureKind: FailureKind;
  eventCount: number;
  branches: number;
  feedback: boolean;
  targetProbe: string | null;
  complete: boolean;
}

type DifferentialInput = JsonObject;

interface ObservableFingerprint {
  ok: boolean;
  value: JsonSerializable;
  error: JsonObject | null;
  asyncError: JsonObject | null;
  logs: JsonSerializable;
  droppedLogs: number;
}

interface DifferentialSame {
  status: "same";
}

interface DifferentialIncomplete {
  status: "incomplete";
  reason: "timeout" | "truncated";
  input: DifferentialInput;
}

/** 原程序与还原程序的运行时差异。 */
export interface DifferentialDifferent {
  status: "different";
  input: DifferentialInput;
  original: {
    status: "ok" | "error";
    fingerprint: string;
    sourceHash: string;
  };
  candidate: {
    status: "ok" | "error";
    fingerprint: string;
    sourceHash: string;
  };
  firstDifference: JsonObject | null;
}

type DifferentialOutcome =
  | DifferentialSame
  | DifferentialIncomplete
  | DifferentialDifferent;

interface DifferentialState {
  planned: number;
  runs: number;
  skipped: number;
  empty: number;
  counterexamples: DifferentialDifferent[];
  incomplete: number;
  complete: boolean;
}

interface FuzzState {
  code: string;
  maxCases: number;
  maxFeedbackCases: number;
  maxDifferentialRuns: number;
  queue: QueueItem[];
  seen: Set<string>;
  cases: CaseRecord[];
  coverage: Map<string, Set<boolean>>;
  differential: DifferentialState;
  probeMap: Probe[] | null;
  crashed: number;
  instrumentationFailures: number;
  traceIncomplete: number;
  traceLimitations: Set<string>;
  timeouts: number;
  truncated: boolean;
  argsSkipped: boolean;
  feedbackGenerated: number;
  feedbackAttempts: number;
  feedbackBudgetExhausted: boolean;
  index: number;
}

interface PendingTarget {
  id: string;
  line: number | null;
  column: number | null;
  direction: boolean;
}

interface PendingTargetOptions {
  requireObserved?: boolean;
}

/** 有界 fuzz 的 campaign 输入。 */
export interface FuzzCampaignInput {
  cases?: readonly FuzzCase[];
}

/** 有界 fuzz 的执行选项。 */
export interface FuzzOptions {
  maxCases?: number;
  maxFeedbackCases?: number;
  maxDifferentialRuns?: number;
  candidateCode?: string;
  feedback?: boolean;
  seed?: number | string;
  limits?: Partial<RuntimeLimits>;
  profile?: string;
}

type UninstrumentedOutcome = Awaited<
  ReturnType<typeof runUninstrumentedOutcome>
>;

/**
 * 有界 QuickJS fuzz：真实插桩覆盖 + 确定性反馈输入 + 未插桩差分复核。
 *
 * 反馈只翻转**已观察到一个方向**的分支；目标按源码位置稳定排序，
 * 边界变异按目标 / 实参 / globals 去重，并复用同一用例预算。候选存在时，
 * 每个用例在相同输入 / 环境 / 观测面下分别未插桩执行原程序与候选；
 * 只有两侧完整且首个可观测差异才记录为可重放反例。
 *
 * @param {string} code
 * @param {{ cases?: object[] }} campaign
 * @param {{
 *   maxCases?: number,
 *   maxFeedbackCases?: number,
 *   maxDifferentialRuns?: number,
 *   candidateCode?: string,
 *   feedback?: boolean,
 *   seed?: number | string,
 *   limits?: object,
 *   profile?: string,
 * }} [options]
 * @returns {Promise<object>}
 */
export async function runFuzzing(
  code: string,
  campaign: FuzzCampaignInput = {},
  options: FuzzOptions = {}
) {
  const state = createState(code, campaign, options);

  while (
    state.index < state.queue.length &&
    state.cases.length < state.maxCases
  ) {
    const item = state.queue[state.index++];

    if (!item) {
      break;
    }

    await executeCase(state, item, options);

    if (options.feedback !== false) {
      enqueueFeedback(state, item.entry);
    }
  }

  return finalize(state);
}

function createState(
  code: string,
  campaign: FuzzCampaignInput,
  options: FuzzOptions
) {
  const maxCases = positiveInteger(options.maxCases, DEFAULT_MAX_FUZZ_CASES);
  const source = Array.isArray(campaign.cases) ? campaign.cases : [];
  const queue = source.map((entry) => ({ entry, feedback: false }));

  return {
    code,
    maxCases,
    maxFeedbackCases: positiveInteger(options.maxFeedbackCases, maxCases),
    maxDifferentialRuns: positiveInteger(options.maxDifferentialRuns, maxCases),
    queue,
    seen: new Set(queue.map(({ entry }) => caseKey(entry))),
    cases: [],
    coverage: new Map(),
    differential: {
      planned: 0,
      runs: 0,
      skipped: 0,
      empty: 0,
      counterexamples: [],
      incomplete: 0,
      complete: true,
    },
    probeMap: null,
    crashed: 0,
    instrumentationFailures: 0,
    traceIncomplete: 0,
    traceLimitations: new Set(),
    timeouts: 0,
    truncated: false,
    argsSkipped: false,
    feedbackGenerated: 0,
    feedbackAttempts: 0,
    feedbackBudgetExhausted: false,
    index: 0,
  } satisfies FuzzState;
}

async function executeCase(
  state: FuzzState,
  item: QueueItem,
  options: FuzzOptions
) {
  const { entry, feedback } = item;
  const call = callOf(entry);

  if (!call && Array.isArray(entry.args) && entry.args.length > 0) {
    state.argsSkipped = true;
  }

  if (feedback) {
    state.feedbackAttempts += 1;
  }

  const runOptions: InstrumentRunOptions = {
    ...options,
    globals: entry.globals ?? {},
    call,
  };
  const run = await runInstrumentedProgram(state.code, runOptions);
  const tamperedRun = run.limitations.some(isTamperLimitation);
  const traceIncomplete =
    tamperedRun ||
    run.limitations.some(isTraceTrustFailure) ||
    (run.ok === true && (run.complete !== true || run.truncated === true));

  state.probeMap ??= run.probeMap ?? null;

  if (traceIncomplete) {
    state.traceIncomplete += 1;
    for (const limitation of run.limitations) {
      state.traceLimitations.add(limitation);
    }
  }

  const usableEvents = tamperedRun ? [] : run.events;

  for (const event of usableEvents) {
    if (event.kind === "branch") {
      addCoverage(state.coverage, event);
    }
  }

  if (
    call &&
    !usableEvents.some(
      (event) => event.kind === "call" && event.id === "__cj_fuzz__"
    )
  ) {
    state.argsSkipped = true;
  }

  const failureKind = await classifyFailure(state.code, run, runOptions);

  recordFailure(state, failureKind);

  state.cases.push({
    id: entry.id ?? `case/${state.cases.length}`,
    ok: run.ok,
    error: run.error,
    failureKind,
    eventCount: usableEvents.length,
    branches: usableEvents.filter((event) => event.kind === "branch").length,
    feedback: Boolean(feedback),
    targetProbe: entry.targetProbe ?? null,
    complete: !traceIncomplete,
  });

  await maybeDifferential(state, entry, options);
}

function isTamperLimitation(limitation: string) {
  return (
    limitation.startsWith("runtime-trace-tampered") ||
    limitation === "runtime-trace-events-unreadable"
  );
}

function isTraceTrustFailure(limitation: string) {
  return (
    limitation === "runtime-trace-event-budget" ||
    limitation === "runtime-trace-serializer-truncated" ||
    limitation === "runtime-trace-dynamic-scope" ||
    limitation === "runtime-trace-dynamic-code-uninstrumented" ||
    limitation.endsWith("-uninstrumented")
  );
}

function recordFailure(state: FuzzState, failureKind: FailureKind) {
  if (failureKind === "program") {
    state.crashed += 1;
  } else if (failureKind === "instrumentation") {
    state.instrumentationFailures += 1;
  } else if (failureKind === "timeout") {
    state.timeouts += 1;
  }
}

async function maybeDifferential(
  state: FuzzState,
  entry: FuzzCase,
  options: FuzzOptions
) {
  if (typeof options.candidateCode !== "string") {
    return;
  }

  state.differential.planned += 1;

  if (state.differential.runs >= state.maxDifferentialRuns) {
    state.differential.skipped += 1;
    state.differential.complete = false;

    return;
  }

  const outcome: DifferentialOutcome = await runDifferentialCase(
    state.code,
    options.candidateCode,
    entry,
    options
  );

  state.differential.runs += 1;

  if (isEmptySample(entry)) {
    state.differential.empty += 1;
  }

  if (outcome.status === "different") {
    state.differential.counterexamples.push(outcome);
  } else if (outcome.status === "incomplete") {
    state.differential.incomplete += 1;
    state.differential.complete = false;
  }
}

/**
 * 空样本：没有目标函数、也没有 globals 的差分用例。它仍会执行并比较全局
 * 观测面，但没有定向输入，记录在报告里便于区分“覆盖不足”和“用例为空”。
 */
function isEmptySample(entry: FuzzCase) {
  return !callOf(entry) && Object.keys(entry.globals ?? {}).length === 0;
}

function enqueueFeedback(state: FuzzState, entry: FuzzCase) {
  const pending = pendingTargets(state.probeMap, state.coverage, {
    requireObserved: true,
  });

  for (const target of pending) {
    if (state.feedbackGenerated >= state.maxFeedbackCases) {
      state.feedbackBudgetExhausted = true;
      return;
    }

    if (enqueueTarget(state, entry, target)) {
      continue;
    }

    if (state.feedbackGenerated >= state.maxFeedbackCases) {
      state.feedbackBudgetExhausted = true;
    }
  }
}

function enqueueTarget(
  state: FuzzState,
  entry: FuzzCase,
  target: PendingTarget
) {
  const derived = feedbackCasesFor(entry, target, state.feedbackGenerated);

  for (const candidate of derived) {
    const key = caseKey(candidate);

    if (state.seen.has(key)) {
      continue;
    }

    state.seen.add(key);
    state.queue.push({ entry: candidate, feedback: true });
    state.feedbackGenerated += 1;

    return true;
  }

  return false;
}

function finalize(state: FuzzState) {
  if (state.index < state.queue.length) {
    state.truncated = true;
  }

  const uncovered = pendingTargets(state.probeMap, state.coverage, {
    requireObserved: false,
  });

  if (
    uncovered.length > 0 &&
    (state.truncated || state.feedbackBudgetExhausted)
  ) {
    state.feedbackBudgetExhausted = true;
  }

  const uncoveredBranches = uncovered.length > 0;
  const limitations = buildLimitations(state, uncoveredBranches);

  return {
    schemaVersion: 1,
    engine: "cj-runtime-fuzz",
    sourceHash: sourceHash(state.code),
    status:
      state.differential.counterexamples.length > 0
        ? "counterexample"
        : state.crashed > 0
          ? "crashed"
          : state.instrumentationFailures > 0 ||
              state.timeouts > 0 ||
              state.traceIncomplete > 0
            ? "inconclusive"
            : "completed",
    cases: state.cases,
    crashed: state.crashed,
    instrumentationFailures: state.instrumentationFailures,
    timeouts: state.timeouts,
    coverage: {
      cases: state.cases.length,
      branchDirections: [...state.coverage.values()].reduce(
        (sum, directions) => sum + directions.size,
        0
      ),
      uniqueDirections: uniqueDirections(state.coverage),
      probes: [...state.coverage.keys()].sort(),
      targets: state.probeMap
        ? state.probeMap.filter((probe) => probe.kind === "branch").length
        : 0,
    },
    feedback: {
      generated: state.feedbackGenerated,
      attempts: state.feedbackAttempts,
      budgetExhausted: state.feedbackBudgetExhausted,
      uncovered: uncovered.map((target) => target.id),
    },
    differential: {
      planned: state.differential.planned,
      executed: state.differential.runs,
      skipped: state.differential.skipped,
      empty: state.differential.empty,
      runs: state.differential.runs,
      counterexamples: state.differential.counterexamples,
      incomplete: state.differential.incomplete,
      complete: state.differential.complete,
    },
    truncated: state.truncated,
    complete:
      !state.truncated &&
      state.instrumentationFailures === 0 &&
      state.traceIncomplete === 0 &&
      state.timeouts === 0 &&
      !state.argsSkipped &&
      !state.feedbackBudgetExhausted &&
      !uncoveredBranches &&
      state.differential.counterexamples.length === 0 &&
      state.differential.incomplete === 0 &&
      state.differential.skipped === 0,
    limitations,
  };
}

function isTraceLimitation(limitation: string) {
  return (
    limitation.startsWith("runtime-trace-") &&
    !limitation.startsWith("runtime-trace-instrumented") &&
    !limitation.startsWith("runtime-taint-")
  );
}

function buildLimitations(state: FuzzState, uncoveredBranches: boolean) {
  return [
    "runtime-fuzz-instrumented",
    ...(state.truncated ? ["runtime-fuzz-case-budget"] : []),
    ...(state.argsSkipped ? ["runtime-fuzz-args-not-applied"] : []),
    ...(state.instrumentationFailures > 0
      ? ["runtime-fuzz-instrumentation-failure"]
      : []),
    ...(state.traceIncomplete > 0 ? ["runtime-fuzz-trace-incomplete"] : []),
    ...(state.traceIncomplete > 0
      ? [...state.traceLimitations].filter(isTraceLimitation).sort()
      : []),
    ...(state.timeouts > 0 ? ["runtime-fuzz-timeout"] : []),
    ...(state.feedbackAttempts > 0 ? ["runtime-fuzz-feedback"] : []),
    ...(state.feedbackBudgetExhausted ? ["runtime-fuzz-feedback-budget"] : []),
    ...(uncoveredBranches ? ["runtime-fuzz-uncovered-branches"] : []),
    ...(state.differential.counterexamples.length > 0
      ? ["runtime-fuzz-rewrite-counterexample"]
      : []),
    ...(state.differential.incomplete > 0
      ? ["runtime-fuzz-differential-incomplete"]
      : []),
    ...(state.differential.skipped > 0
      ? ["runtime-fuzz-differential-budget"]
      : []),
  ];
}

/**
 * 未插桩差分：在相同输入、环境和观测面下分别执行原程序与候选。
 * 只有两侧都完整时才比较可观测结果；超时 / 截断归为 incomplete。
 */
async function runDifferentialCase(
  original: string,
  candidate: string,
  entry: FuzzCase,
  options: FuzzOptions
) {
  const runOptions: InstrumentRunOptions = {
    ...options,
    globals: entry.globals ?? {},
    call: callOf(entry),
  };
  const [left, right] = await Promise.all([
    runUninstrumentedOutcome(original, runOptions),
    runUninstrumentedOutcome(candidate, runOptions),
  ]);

  if (left.timedOut || right.timedOut) {
    return {
      status: "incomplete",
      reason: "timeout",
      input: replayInput(entry),
    } satisfies DifferentialOutcome;
  }

  if (
    (left.truncated || right.truncated) &&
    !(left.asyncOnlyTruncated && right.asyncOnlyTruncated)
  ) {
    return {
      status: "incomplete",
      reason: "truncated",
      input: replayInput(entry),
    } satisfies DifferentialOutcome;
  }

  const leftObservable = observableOf(left);
  const rightObservable = observableOf(right);
  const leftFingerprint = sha256(JSON.stringify(leftObservable));
  const rightFingerprint = sha256(JSON.stringify(rightObservable));

  if (leftFingerprint === rightFingerprint) {
    return { status: "same" } satisfies DifferentialOutcome;
  }

  return {
    status: "different",
    input: replayInput(entry),
    original: {
      status: left.ok ? "ok" : "error",
      fingerprint: leftFingerprint,
      sourceHash: sourceHash(original),
    },
    candidate: {
      status: right.ok ? "ok" : "error",
      fingerprint: rightFingerprint,
      sourceHash: sourceHash(candidate),
    },
    firstDifference: firstDifference(leftObservable, rightObservable),
  } satisfies DifferentialOutcome;
}

function observableOf(run: UninstrumentedOutcome) {
  return {
    ok: run.ok,
    value: encodeForHash(run.value),
    error: describeError(run.error),
    asyncError: describeError(run.asyncError),
    logs: encodeForHash(run.logs ?? []),
    droppedLogs: run.droppedLogs ?? 0,
  } satisfies ObservableFingerprint;
}

function describeError(
  error:
    | {
        name?: string;
        message?: string;
        code?: string | null;
      }
    | null
    | undefined
) {
  return error
    ? {
        name: error.name ?? "Error",
        message: error.message ?? "",
        code: error.code ?? null,
      }
    : null;
}

function firstDifference(
  left: ObservableFingerprint,
  right: ObservableFingerprint
) {
  const fields = [
    "ok",
    "value",
    "error",
    "asyncError",
    "logs",
    "droppedLogs",
  ] as const;

  for (const field of fields) {
    if (!Object.is(JSON.stringify(left[field]), JSON.stringify(right[field]))) {
      return {
        field,
        original: left[field],
        candidate: right[field],
      } satisfies JsonObject;
    }
  }

  return null;
}

function replayInput(entry: FuzzCase) {
  return {
    targetName: entry.targetName ?? null,
    args: encodeForHash(entry.args ?? []),
    globals: encodeForHash(entry.globals ?? {}),
  } satisfies DifferentialInput;
}

function callOf(entry: FuzzCase) {
  return typeof entry.targetName === "string" && Array.isArray(entry.args)
    ? { name: entry.targetName, args: entry.args }
    : null;
}

function addCoverage(coverage: Map<string, Set<boolean>>, event: BranchEvent) {
  const id = event.id || `line:${event.line}`;
  let directions = coverage.get(id);

  if (!directions) {
    directions = new Set();
    coverage.set(id, directions);
  }

  directions.add(event.value === true);
}

function uniqueDirections(coverage: Map<string, Set<boolean>>) {
  const output: string[] = [];

  for (const id of [...coverage.keys()].sort()) {
    const directions = coverage.get(id);

    if (!directions) {
      continue;
    }

    for (const direction of [false, true]) {
      if (directions.has(direction)) {
        output.push(`${id}:${direction}`);
      }
    }
  }

  return output;
}

function pendingTargets(
  probeMap: readonly Probe[] | null,
  coverage: Map<string, Set<boolean>>,
  options: PendingTargetOptions = {}
) {
  if (!Array.isArray(probeMap)) {
    return [];
  }

  const pending: PendingTarget[] = [];

  for (const probe of probeMap) {
    if (probe.kind !== "branch") {
      continue;
    }

    const directions = coverage.get(probe.id) ?? new Set();

    if (directions.size >= 2) {
      continue;
    }

    if (directions.size === 0 && options.requireObserved !== false) {
      continue;
    }

    pending.push({
      id: probe.id,
      line: probe.line,
      column: probe.column,
      direction: directions.size === 0 ? true : !directions.has(true),
    });
  }

  pending.sort(
    (left, right) =>
      (left.line ?? 0) - (right.line ?? 0) ||
      (left.column ?? 0) - (right.column ?? 0) ||
      left.id.localeCompare(right.id)
  );

  return pending;
}

function feedbackCasesFor(
  entry: FuzzCase,
  target: PendingTarget,
  sequence: number
) {
  const args = Array.isArray(entry.args) ? entry.args : [];
  const globals = entry.globals ?? {};
  const candidates: FuzzCase[] = [];

  for (let index = 0; index < args.length; index++) {
    for (const value of boundaryValues(args[index])) {
      const next = [...args];
      next[index] = value;
      candidates.push(
        feedbackCase(entry, target, sequence, next, globals, `arg${index}`)
      );
    }
  }

  for (const name of Object.keys(globals).sort()) {
    for (const value of boundaryValues(globals[name])) {
      candidates.push(
        feedbackCase(
          entry,
          target,
          sequence,
          [...args],
          { ...globals, [name]: value },
          `global-${name}`
        )
      );
    }
  }

  return candidates.slice(0, 6);
}

function feedbackCase(
  entry: FuzzCase,
  target: PendingTarget,
  sequence: number,
  args: DynamicValue[],
  globals: Record<string, DynamicValue>,
  suffix: string
) {
  return {
    ...entry,
    id: `feedback/${sequence}/${target.id}/${suffix}`,
    args,
    globals,
    mutation: "feedback-boundary",
    targetProbe: target.id,
    targetDirection: target.direction,
  };
}

function caseKey(entry: FuzzCase) {
  return stableJson({
    targetName: entry.targetName ?? null,
    args: entry.args ?? [],
    globals: entry.globals ?? {},
  });
}

const encodeForHash: (
  value: FuzzHashInput,
  seen?: Set<object>
) => JsonSerializable = (value, seen = new Set()) => {
  if (value === undefined) {
    return { __type: "undefined" };
  }

  if (typeof value === "bigint") {
    return { __type: "bigint", value: value.toString() };
  }

  if (typeof value === "symbol") {
    return null;
  }

  if (typeof value === "number" && !Number.isFinite(value)) {
    return { __type: "number", value: String(value) };
  }

  if (typeof value === "number" && Object.is(value, -0)) {
    return { __type: "number", value: "-0" };
  }

  if (value === null || typeof value !== "object") {
    return value;
  }

  if (seen.has(value)) {
    return { __type: "cycle" };
  }

  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => encodeForHash(item, seen));
  }

  const output: JsonObject = {};

  for (const key of Object.keys(value).sort()) {
    // 与 JSON.stringify 一致：对象里 symbol 值被省略（数组里退化为 null）。
    const item = Reflect.get(value, key);

    if (typeof item === "symbol") {
      continue;
    }

    output[key] = encodeForHash(item, seen);
  }

  return output;
};

function stableJson(value: FuzzHashInput) {
  return JSON.stringify(encodeForHash(value)) ?? "";
}
