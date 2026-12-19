import { hashJson } from "../hash.js";
import type { JsonSerializable } from "../hash.js";
import type { EngineEvaluation, EngineSandbox } from "../runtime/contracts.js";
import type { ThrownDescription } from "../runtime/result.js";
import { PROBES, PROBE_SET_HASH } from "./probes/index.js";
import { createProbeStateController } from "./probes/state.js";
import { describeProbeValue } from "./probes/types.js";
import type {
  Probe,
  ProbeConfig,
  ProbeContext,
  ProbeStep,
  ProbeValue,
} from "./probes/types.js";
import {
  PROOF_OBLIGATIONS,
  validateProofObligationMapping,
} from "./proof-obligations.js";
import type { ProofObligationIssue } from "./proof-obligations.js";

const BUILT_IN_PROBES: readonly Probe[] = PROBES;

interface RunProbeOptions {
  readonly probes?: readonly Probe[];
  readonly filter?: (probe: Probe) => boolean;
}

interface ProbeResult {
  readonly id: string;
  readonly category: string;
  readonly description: string;
  readonly status: "pass" | "fail";
  readonly expected: string;
  readonly actual: string;
  readonly valuesHash: string;
  readonly reason: string | null;
  readonly durationMs: number;
  readonly truncated: boolean;
  readonly timedOut: boolean;
  readonly asyncError: string | null;
}

interface ProbeGroup {
  total: number;
  passed: number;
  failed: number;
}

interface ProbeState {
  readonly baselineGlobals: readonly string[] | null;
  readonly title: string | null;
}

/**
 * 在一个 sandbox 上执行探针集合，产出可哈希的证据。
 *
 * 每个探针可以是一段 `code`，也可以是若干 `steps`；step 的
 * `advanceMs` 在求值 **之前** 推进虚拟时钟。只有无错误、未截断、
 * 未超时且没有任何异步错误的求值才算干净通过。内置探针集在结束后
 * 恢复文档标题与新增全局，避免同一 sandbox 的重复 / 过滤运行互相污染。
 */
export function runProbes(
  sandbox: EngineSandbox,
  options: RunProbeOptions = {}
) {
  const isolateState = hasLiveEnvironment(sandbox);
  const probes = options.probes ?? PROBES;
  const controller = isolateState ? createProbeStateController(sandbox) : null;
  const state: ProbeState | null =
    isolateState && !controller ? captureProbeState(sandbox) : null;
  const started = Date.now();
  const results: ProbeResult[] = [];

  for (const probe of probes) {
    if (options.filter && !options.filter(probe)) {
      continue;
    }

    controller?.begin();
    let probeResult: ProbeResult | null = null;
    let restorationFailed = false;

    try {
      probeResult = runProbe(sandbox, probe);
    } finally {
      if (controller) {
        restorationFailed = !controller.end();
        drainAsyncError(sandbox);
      } else if (state) {
        restoreProbeState(sandbox, state);
      }
    }

    if (restorationFailed) {
      results.push(restorationFailureResult(probe, probeResult));
      break;
    }

    if (probeResult) {
      results.push(probeResult);
    }
  }

  // 只有完整内置探针套件（无显式 filter / 自定义 probes）才声明
  // proofObligations；诊断过滤与自定义探针返回 null，避免用部分执行
  // 冒充完整证明义务通过。
  const fullBuiltInRun =
    options.probes === undefined && options.filter === undefined;
  const mappingIssues = fullBuiltInRun
    ? validateProofObligationMapping(PROBES, results)
    : [];

  for (let index = 0; index < mappingIssues.length; index++) {
    const mappingIssue = mappingIssues[index];

    if (mappingIssue) {
      results.push(mappingFailureResult(mappingIssue, index));
    }
  }

  const passed = results.filter((entry) => entry.status === "pass").length;
  const failed = results.length - passed;
  const groups: Record<string, ProbeGroup> = {};

  for (const entry of results) {
    const group = (groups[entry.category] ??= {
      total: 0,
      passed: 0,
      failed: 0,
    });

    group.total++;

    if (entry.status === "pass") {
      group.passed++;
    } else {
      group.failed++;
    }
  }

  return {
    runtime: sandbox.runtime,
    configHash: sandbox.configHash,
    environmentHash: sandbox.environmentHash,
    probeSetHash: PROBE_SET_HASH,
    total: results.length,
    passed,
    failed,
    status: failed === 0 ? "pass" : "fail",
    durationMs: Date.now() - started,
    groups,
    results,
    proofObligations: fullBuiltInRun
      ? {
          status: mappingIssues.length === 0 ? "pass" : "fail",
          obligations: PROOF_OBLIGATIONS.map(
            ({ id, title, probes, testFiles, lanes }) => ({
              id,
              title,
              probes: probes.map(({ id: probeId, category }) => ({
                id: probeId,
                category,
              })),
              testFiles: [...testFiles],
              lanes: [...lanes],
            })
          ),
          issues: mappingIssues,
        }
      : null,
    digest: hashJson(
      results.map(
        ({
          id,
          status,
          actual,
          reason,
          valuesHash,
          truncated,
          timedOut,
          asyncError,
        }) => ({
          id,
          status,
          actual,
          reason,
          valuesHash,
          truncated,
          timedOut,
          asyncError,
        })
      )
    ),
  };
}

function mappingFailureResult(issue: ProofObligationIssue, index: number) {
  const label = issue.probeId ?? issue.obligationId ?? "global";
  const detail = issue.detail;

  return {
    id: `proof-obligation.${issue.code}.${label}.${index}`,
    category: "proof-obligation",
    description: detail,
    status: "fail",
    expected: "proof obligation mapping satisfied",
    actual: `${issue.code}:${label}`,
    valuesHash: hashJson([issue.code, issue.obligationId, issue.probeId]),
    reason: detail,
    durationMs: 0,
    truncated: false,
    timedOut: false,
    asyncError: null,
  } satisfies ProbeResult;
}

function restorationFailureResult(probe: Probe, base: ProbeResult | null) {
  const reason = "probe state restoration failed";
  const actual = "state-restoration-failed";
  const valuesHash = hashJson([actual]);
  if (base) {
    return {
      ...base,
      status: "fail",
      actual,
      valuesHash,
      reason,
    } satisfies ProbeResult;
  }
  return {
    id: probe.id,
    category: probe.category,
    description: probe.description,
    status: "fail",
    expected: "probe state restored",
    actual,
    valuesHash,
    reason,
    durationMs: 0,
    truncated: false,
    timedOut: false,
    asyncError: null,
  } satisfies ProbeResult;
}

function runProbe(sandbox: EngineSandbox, probe: Probe) {
  const steps: readonly ProbeStep[] =
    probe.steps ?? (probe.code ? [{ code: probe.code }] : []);
  const values: ProbeValue[] = [];
  const logs: JsonSerializable[] = [];
  let last: EngineEvaluation | null = null;
  let truncated = false;
  let timedOut = false;
  let asyncError: string | null = null;
  let failureReason: string | null = null;
  let failed = false;
  const started = Date.now();

  for (const step of steps) {
    if (step.advanceMs) {
      try {
        sandbox.advance(step.advanceMs);
      } catch (error) {
        failureReason = `advance failed: ${
          error instanceof Error ? error.message : String(error)
        }`;
        failed = true;
        break;
      }

      const advanceAsync = selectAsyncError(probe, [drainAsyncError(sandbox)]);

      if (advanceAsync) {
        asyncError ??= asyncErrorText(advanceAsync);
        failureReason = `async error: ${asyncError}`;
        failed = true;
        break;
      }
    }

    let outcome: EngineEvaluation;

    try {
      outcome = sandbox.evaluate(step.code);
    } catch (error) {
      failureReason = `evaluation failed: ${
        error instanceof Error ? error.message : String(error)
      }`;
      failed = true;
      break;
    }

    const invalidOutcome = outcomeValidationError(outcome);

    if (invalidOutcome) {
      failureReason = invalidOutcome;
      failed = true;
      break;
    }

    for (const entry of outcome.logs ?? []) {
      logs.push(entry);
    }

    last = outcome;
    truncated ||= Boolean(outcome.truncated);
    timedOut ||= Boolean(outcome.timedOut);

    const stepAsync = selectAsyncError(probe, [
      outcome.asyncError ?? null,
      drainAsyncError(sandbox),
    ]);

    if (stepAsync) {
      asyncError ??= asyncErrorText(stepAsync);
    }

    values.push(outcome.ok ? outcome.value : undefined);

    if (outcome.timedOut) {
      failureReason = "evaluation timed out";
      failed = true;
      break;
    }

    if (!outcome.ok || outcome.error) {
      failureReason = outcome.error
        ? outcomeErrorText(outcome.error)
        : "evaluation failed";
      failed = true;
      break;
    }

    if (outcome.truncated) {
      failureReason = "evaluation truncated";
      failed = true;
      break;
    }

    if (stepAsync) {
      failureReason = `async error: ${asyncError}`;
      failed = true;
      break;
    }
  }

  if (!failed) {
    const trailingAsync = selectAsyncError(probe, [drainAsyncError(sandbox)]);

    if (trailingAsync) {
      asyncError ??= asyncErrorText(trailingAsync);
      failureReason = `async error: ${asyncError}`;
      failed = true;
    }
  }

  let status: ProbeResult["status"] = "fail";
  let reason: string | null = failureReason;

  if (!failed && last) {
    try {
      // SAFETY: createSandbox() validates and materializes the full shim config before probes run.
      const config = sandbox.config as ProbeConfig;
      const context: ProbeContext = {
        config,
        runtime: sandbox.runtime,
        values,
        logs,
        last,
      };
      const passed = probe.check(last.value, context);

      if (passed) {
        status = "pass";
        reason = null;
      } else if (reason === null) {
        reason = "oracle rejected the observed value";
      }
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
  } else if (!failed) {
    reason = "probe produced no evaluation";
  }

  return {
    id: probe.id,
    category: probe.category,
    description: probe.description ?? "",
    status,
    expected: probe.expected ?? probe.description ?? "",
    actual: describeProbeValue(last ? last.value : undefined),
    valuesHash: hashJson(values.map((value) => describeProbeValue(value))),
    reason,
    durationMs: Date.now() - started,
    truncated,
    timedOut,
    asyncError,
  };
}

function outcomeValidationError(outcome: EngineEvaluation | null | undefined) {
  try {
    if (typeof outcome !== "object" || outcome === null) {
      return "evaluation returned an invalid outcome";
    }

    const logs = Reflect.get(outcome, "logs");
    if (logs !== undefined && !Array.isArray(logs)) {
      return "evaluation returned invalid logs";
    }

    if (Array.isArray(logs)) {
      for (const entry of logs) {
        if (
          typeof entry !== "object" ||
          entry === null ||
          typeof Reflect.get(entry, "level") !== "string" ||
          typeof Reflect.get(entry, "text") !== "string"
        ) {
          return "evaluation returned invalid log entry";
        }
      }
    }

    const ok = Reflect.get(outcome, "ok");
    if (ok !== undefined && typeof ok !== "boolean") {
      return "evaluation returned invalid ok flag";
    }
    const truncated = Reflect.get(outcome, "truncated");
    if (truncated !== undefined && typeof truncated !== "boolean") {
      return "evaluation returned invalid truncated flag";
    }
    const timedOut = Reflect.get(outcome, "timedOut");
    if (timedOut !== undefined && typeof timedOut !== "boolean") {
      return "evaluation returned invalid timedOut flag";
    }
    const asyncOnlyTruncated = Reflect.get(outcome, "asyncOnlyTruncated");
    if (
      asyncOnlyTruncated !== undefined &&
      typeof asyncOnlyTruncated !== "boolean"
    ) {
      return "evaluation returned invalid asyncOnlyTruncated flag";
    }
    const droppedLogs = Reflect.get(outcome, "droppedLogs");
    if (
      droppedLogs !== undefined &&
      (typeof droppedLogs !== "number" ||
        !Number.isSafeInteger(droppedLogs) ||
        droppedLogs < 0)
    ) {
      return "evaluation returned invalid droppedLogs count";
    }

    const error = Reflect.get(outcome, "error");
    if (error !== undefined && error !== null) {
      if (
        typeof error !== "object" ||
        Array.isArray(error) ||
        typeof Reflect.get(error, "name") !== "string" ||
        typeof Reflect.get(error, "message") !== "string"
      ) {
        return "evaluation returned invalid error";
      }
    }

    const asyncError = Reflect.get(outcome, "asyncError");
    if (asyncError !== undefined && asyncError !== null) {
      if (
        typeof asyncError !== "object" ||
        Array.isArray(asyncError) ||
        typeof Reflect.get(asyncError, "name") !== "string" ||
        typeof Reflect.get(asyncError, "message") !== "string"
      ) {
        return "evaluation returned invalid async error";
      }
      const code = Reflect.get(asyncError, "code");
      if (code !== undefined && code !== null && typeof code !== "string") {
        return "evaluation returned invalid async error";
      }
    }

    return null;
  } catch {
    return "evaluation returned an invalid outcome";
  }
}

function outcomeErrorText(error: EngineEvaluation["error"]) {
  if (typeof error === "object" && error !== null) {
    const name = Reflect.get(error, "name");
    const message = Reflect.get(error, "message");
    return `${String(name ?? "Error")}: ${String(message ?? "")}`;
  }

  return `Error: ${String(error)}`;
}

function selectAsyncError(
  probe: Probe,
  candidates: readonly (ThrownDescription | null | undefined)[]
) {
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    // QuickJS surfaces synchronously handled rejections through asyncError too;
    // this built-in probe intentionally creates and catches an offline fetch rejection.
    if (
      probe.id === "network.fetch-rejects" &&
      BUILT_IN_PROBES.includes(probe) &&
      candidate.name === "TypeError" &&
      candidate.message === "Failed to fetch"
    ) {
      continue;
    }
    return candidate;
  }
  return null;
}

function drainAsyncError(sandbox: EngineSandbox) {
  try {
    return typeof sandbox.takeAsyncError === "function"
      ? sandbox.takeAsyncError()
      : null;
  } catch (error) {
    return {
      name: "SandboxError",
      message: error instanceof Error ? error.message : String(error),
      code: null,
    } satisfies ThrownDescription;
  }
}

function asyncErrorText(error: ThrownDescription | null | undefined) {
  if (!error) {
    return null;
  }

  return `${error.name}: ${error.message}`;
}

function hasLiveEnvironment(sandbox: EngineSandbox) {
  try {
    return (
      typeof sandbox.environmentSource === "function" &&
      sandbox.environmentSource().includes("var __cj_helpers")
    );
  } catch {
    return false;
  }
}

function captureProbeState(sandbox: EngineSandbox) {
  let baselineGlobals: readonly string[] | null = null;
  const title = readDocumentTitle(sandbox.config);

  try {
    const outcome = sandbox.evaluate("Object.getOwnPropertyNames(globalThis)");

    if (
      outcome &&
      outcome.ok &&
      !outcome.truncated &&
      !outcome.timedOut &&
      Array.isArray(outcome.value)
    ) {
      const names: string[] = [];
      for (const name of outcome.value) {
        if (typeof name === "string") {
          names.push(name);
        }
      }
      if (names.length === outcome.value.length) {
        baselineGlobals = names;
      }
    }
  } catch {
    baselineGlobals = null;
  }

  return { baselineGlobals, title };
}

function restoreProbeState(sandbox: EngineSandbox, state: ProbeState) {
  if (state.baselineGlobals === null && state.title === null) {
    return;
  }

  const baselineLiteral =
    state.baselineGlobals === null
      ? "null"
      : jsonStringLiteral(state.baselineGlobals);
  const titleLiteral =
    state.title === null ? "null" : jsonStringLiteral(state.title);
  const code = `(function (baseline, title) {
    if (baseline) {
      var keep = Object.create(null);
      for (var i = 0; i < baseline.length; i++) keep[baseline[i]] = true;
      var names;
      try { names = Object.getOwnPropertyNames(globalThis); } catch (error) { names = []; }
      for (var j = 0; j < names.length; j++) {
        var name = names[j];
        if (keep[name]) continue;
        try {
          var descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
          if (descriptor && descriptor.configurable) delete globalThis[name];
        } catch (error) { void error; }
      }
    }
    if (title !== null) {
      try {
        if (typeof document === "object" && document !== null) document.title = title;
      } catch (error) { void error; }
    }
    return 0;
  })(${baselineLiteral}, ${titleLiteral})`;

  try {
    sandbox.evaluate(code);
    drainAsyncError(sandbox);
  } catch {
    // Probe state restoration is best effort; a failed cleanup must not turn
    // already collected probe evidence into an uncaught host exception.
  }
}

function readDocumentTitle(config: EngineSandbox["config"]) {
  if (typeof config !== "object" || config === null) {
    return null;
  }

  const documentDescriptor = Object.getOwnPropertyDescriptor(
    config,
    "document"
  );

  if (!documentDescriptor || !("value" in documentDescriptor)) {
    return null;
  }

  const document = documentDescriptor.value;

  if (typeof document !== "object" || document === null) {
    return null;
  }

  const titleDescriptor = Object.getOwnPropertyDescriptor(document, "title");

  return titleDescriptor &&
    "value" in titleDescriptor &&
    typeof titleDescriptor.value === "string"
    ? titleDescriptor.value
    : null;
}

function jsonStringLiteral(value: readonly string[] | string) {
  const text = JSON.stringify(value);

  if (text === undefined) {
    throw new TypeError("probe state is not JSON-serializable");
  }

  return text.replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}
