import { sha256 } from "../engine/hash.js";
import { sourceHash } from "../insights/dynamic.js";
import {
  classifyFailure,
  runInstrumentedProgram,
  runUninstrumentedOutcome,
} from "./runtime-instrument.js";

const DEFAULT_MAX_FUZZ_CASES = 8;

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
export async function runFuzzing(code, campaign = {}, options = {}) {
  const state = createState(code, campaign, options);

  while (
    state.index < state.queue.length &&
    state.cases.length < state.maxCases
  ) {
    const item = state.queue[state.index++];
    await executeCase(state, item, options);

    if (options.feedback !== false) {
      enqueueFeedback(state, item.entry);
    }
  }

  return finalize(state);
}

function createState(code, campaign, options) {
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
    timeouts: 0,
    truncated: false,
    argsSkipped: false,
    feedbackGenerated: 0,
    feedbackAttempts: 0,
    feedbackBudgetExhausted: false,
    index: 0,
  };
}

async function executeCase(state, item, options) {
  const { entry, feedback } = item;
  const call = callOf(entry);

  if (!call && Array.isArray(entry.args) && entry.args.length > 0) {
    state.argsSkipped = true;
  }

  if (feedback) {
    state.feedbackAttempts += 1;
  }

  const run = await runInstrumentedProgram(state.code, {
    ...options,
    globals: entry.globals ?? {},
    call,
  });

  state.probeMap ??= run.probeMap ?? null;

  for (const event of run.events) {
    if (event.kind === "branch") {
      addCoverage(state.coverage, event);
    }
  }

  if (
    call &&
    !run.events.some(
      (event) => event.kind === "call" && event.id === "__cj_fuzz__"
    )
  ) {
    state.argsSkipped = true;
  }

  const failureKind = await classifyFailure(state.code, run, {
    ...options,
    globals: entry.globals ?? {},
    call,
  });

  recordFailure(state, failureKind);

  state.cases.push({
    id: entry.id ?? `case/${state.cases.length}`,
    ok: run.ok,
    error: run.error,
    failureKind,
    eventCount: run.events.length,
    branches: run.events.filter((event) => event.kind === "branch").length,
    feedback: Boolean(feedback),
    targetProbe: entry.targetProbe ?? null,
  });

  await maybeDifferential(state, entry, options);
}

function recordFailure(state, failureKind) {
  if (failureKind === "program") {
    state.crashed += 1;
  } else if (failureKind === "instrumentation") {
    state.instrumentationFailures += 1;
  } else if (failureKind === "timeout") {
    state.timeouts += 1;
  }
}

async function maybeDifferential(state, entry, options) {
  if (typeof options.candidateCode !== "string") {
    return;
  }

  state.differential.planned += 1;

  if (state.differential.runs >= state.maxDifferentialRuns) {
    state.differential.skipped += 1;

    return;
  }

  const outcome = await runDifferentialCase(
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
 *
 * @param {object} entry
 * @returns {boolean}
 */
function isEmptySample(entry) {
  return !callOf(entry) && Object.keys(entry.globals ?? {}).length === 0;
}

function enqueueFeedback(state, entry) {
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

function enqueueTarget(state, entry, target) {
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

function finalize(state) {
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
          : state.instrumentationFailures > 0 || state.timeouts > 0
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
      state.timeouts === 0 &&
      !state.argsSkipped &&
      !state.feedbackBudgetExhausted &&
      !uncoveredBranches &&
      state.differential.counterexamples.length === 0 &&
      state.differential.incomplete === 0,
    limitations,
  };
}

function buildLimitations(state, uncoveredBranches) {
  return [
    "runtime-fuzz-instrumented",
    ...(state.truncated ? ["runtime-fuzz-case-budget"] : []),
    ...(state.argsSkipped ? ["runtime-fuzz-args-not-applied"] : []),
    ...(state.instrumentationFailures > 0
      ? ["runtime-fuzz-instrumentation-failure"]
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
  ];
}

/**
 * 未插桩差分：在相同输入、环境和观测面下分别执行原程序与候选。
 * 只有两侧都完整时才比较可观测结果；超时 / 截断归为 incomplete。
 *
 * @param {string} original
 * @param {string} candidate
 * @param {object} entry
 * @param {object} options
 * @returns {Promise<object>}
 */
async function runDifferentialCase(original, candidate, entry, options) {
  const runOptions = {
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
    };
  }

  if (left.truncated || right.truncated) {
    return {
      status: "incomplete",
      reason: "truncated",
      input: replayInput(entry),
    };
  }

  const leftObservable = observableOf(left);
  const rightObservable = observableOf(right);
  const leftFingerprint = sha256(JSON.stringify(leftObservable));
  const rightFingerprint = sha256(JSON.stringify(rightObservable));

  if (leftFingerprint === rightFingerprint) {
    return { status: "same" };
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
  };
}

function observableOf(run) {
  return {
    ok: run.ok,
    value: encodeForHash(run.value),
    error: run.error
      ? { name: run.error.name ?? "Error", message: run.error.message ?? "" }
      : null,
    logs: encodeForHash(run.logs ?? []),
  };
}

function firstDifference(left, right) {
  for (const field of ["ok", "value", "error", "logs"]) {
    if (!Object.is(JSON.stringify(left[field]), JSON.stringify(right[field]))) {
      return {
        field,
        original: left[field],
        candidate: right[field],
      };
    }
  }

  return null;
}

function replayInput(entry) {
  return {
    targetName: entry.targetName ?? null,
    args: encodeForHash(entry.args ?? []),
    globals: encodeForHash(entry.globals ?? {}),
  };
}

function callOf(entry) {
  return typeof entry.targetName === "string" && Array.isArray(entry.args)
    ? { name: entry.targetName, args: entry.args }
    : null;
}

function addCoverage(coverage, event) {
  const id = event.id || `line:${event.line}`;
  let directions = coverage.get(id);

  if (!directions) {
    directions = new Set();
    coverage.set(id, directions);
  }

  directions.add(event.value === true);
}

function uniqueDirections(coverage) {
  const output = [];

  for (const id of [...coverage.keys()].sort()) {
    const directions = coverage.get(id);

    for (const direction of [false, true]) {
      if (directions.has(direction)) {
        output.push(`${id}:${direction}`);
      }
    }
  }

  return output;
}

function pendingTargets(probeMap, coverage, options = {}) {
  if (!Array.isArray(probeMap)) {
    return [];
  }

  const pending = [];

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

function feedbackCasesFor(entry, target, sequence) {
  const args = Array.isArray(entry.args) ? entry.args : [];
  const globals = entry.globals ?? {};
  const candidates = [];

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

function feedbackCase(entry, target, sequence, args, globals, suffix) {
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

function boundaryValues(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return [...new Set([0, 1, -1, value - 1, value + 1])].filter(
      (candidate) => candidate !== value
    );
  }

  if (typeof value === "boolean") {
    return [!value];
  }

  if (typeof value === "string") {
    return [...new Set(["", "a", `${value}a`])].filter(
      (candidate) => candidate !== value
    );
  }

  if (value === null || value === undefined) {
    return value === null ? [0, ""] : [null];
  }

  return [];
}

function caseKey(entry) {
  return stableJson({
    targetName: entry.targetName ?? null,
    args: entry.args ?? [],
    globals: entry.globals ?? {},
  });
}

function encodeForHash(value, seen = new Set()) {
  if (value === undefined) {
    return { __type: "undefined" };
  }

  if (typeof value === "bigint") {
    return { __type: "bigint", value: value.toString() };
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

  const output = {};

  for (const key of Object.keys(value).sort()) {
    output[key] = encodeForHash(value[key], seen);
  }

  return output;
}

function stableJson(value) {
  return JSON.stringify(encodeForHash(value));
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
