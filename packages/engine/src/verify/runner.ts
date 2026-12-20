/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters -- probe runner validates untrusted runtime outcome metadata through descriptor-safe helpers */
import { types } from "node:util";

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
        restorationFailed = !restoreProbeState(sandbox, state);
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
  const grouped = new Map<string, ProbeGroup>();

  for (const entry of results) {
    let group = grouped.get(entry.category);

    if (!group) {
      group = { total: 0, passed: 0, failed: 0 };
      grouped.set(entry.category, group);
    }

    group.total++;

    if (entry.status === "pass") {
      group.passed++;
    } else {
      group.failed++;
    }
  }

  // Define own enumerable properties so probe-supplied category names such as
  // "__proto__" or "toString" cannot collide with Object.prototype and
  // pollute the host realm.
  for (const [category, group] of grouped) {
    Object.defineProperty(groups, category, {
      value: group,
      enumerable: true,
      writable: true,
      configurable: true,
    });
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
  let last: { readonly value: ProbeValue } | null = null;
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

    const validatedOutcome = readValidatedOutcome(outcome);

    if (typeof validatedOutcome === "string") {
      failureReason = validatedOutcome;
      failed = true;
      break;
    }

    for (const entry of validatedOutcome.logs) {
      logs.push({ level: entry.level, text: entry.text });
    }

    last = { value: validatedOutcome.value };
    truncated ||=
      validatedOutcome.truncated ||
      validatedOutcome.asyncOnlyTruncated ||
      validatedOutcome.droppedLogs > 0;
    timedOut ||= validatedOutcome.timedOut;

    const stepAsync = selectAsyncError(probe, [
      validatedOutcome.asyncError,
      drainAsyncError(sandbox),
    ]);

    if (stepAsync) {
      asyncError ??= asyncErrorText(stepAsync);
    }

    values.push(validatedOutcome.ok ? validatedOutcome.value : undefined);

    if (validatedOutcome.timedOut) {
      failureReason = "evaluation timed out";
      failed = true;
      break;
    }

    if (!validatedOutcome.ok || validatedOutcome.error) {
      failureReason = validatedOutcome.error
        ? outcomeErrorText(validatedOutcome.error)
        : "evaluation failed";
      failed = true;
      break;
    }

    if (
      validatedOutcome.truncated ||
      validatedOutcome.asyncOnlyTruncated ||
      validatedOutcome.droppedLogs > 0
    ) {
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

interface ValidatedOutcome {
  readonly ok: boolean;
  readonly value: ProbeValue;
  readonly logs: readonly { readonly level: string; readonly text: string }[];
  readonly truncated: boolean;
  readonly timedOut: boolean;
  readonly droppedLogs: number;
  readonly asyncOnlyTruncated: boolean;
  readonly error: { readonly name: string; readonly message: string } | null;
  readonly asyncError: ThrownDescription | null;
}

function readOwnDataField(target: object, key: string) {
  if (types.isProxy(target)) {
    return null;
  }

  try {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);

    if (!descriptor) {
      return { present: false, value: undefined };
    }

    if (!("value" in descriptor)) {
      return null;
    }

    return { present: true, value: descriptor.value };
  } catch {
    return null;
  }
}

function readOutcomeLogs(outcome: object) {
  const logsField = readOwnDataField(outcome, "logs");

  if (
    !logsField ||
    !logsField.present ||
    !Array.isArray(logsField.value) ||
    types.isProxy(logsField.value)
  ) {
    return "evaluation returned invalid logs";
  }

  const rawLogs = logsField.value;
  const logs: { readonly level: string; readonly text: string }[] = [];

  for (let index = 0; index < rawLogs.length; index++) {
    const entryField = readOwnDataField(rawLogs, String(index));

    if (
      !entryField ||
      !entryField.present ||
      typeof entryField.value !== "object" ||
      entryField.value === null ||
      Array.isArray(entryField.value) ||
      types.isProxy(entryField.value)
    ) {
      return "evaluation returned invalid log entry";
    }

    const levelField = readOwnDataField(entryField.value, "level");
    const textField = readOwnDataField(entryField.value, "text");

    if (
      !levelField ||
      !levelField.present ||
      typeof levelField.value !== "string" ||
      !textField ||
      !textField.present ||
      typeof textField.value !== "string"
    ) {
      return "evaluation returned invalid log entry";
    }

    logs.push({ level: levelField.value, text: textField.value });
  }

  return logs;
}

function readOutcomeError(outcome: object) {
  const errorField = readOwnDataField(outcome, "error");

  if (!errorField || !errorField.present) {
    return { ok: false as const, reason: "evaluation returned invalid error" };
  }

  if (errorField.value === null || errorField.value === undefined) {
    return { ok: true as const, value: null };
  }

  if (
    typeof errorField.value !== "object" ||
    Array.isArray(errorField.value) ||
    types.isProxy(errorField.value)
  ) {
    return { ok: false as const, reason: "evaluation returned invalid error" };
  }

  const nameField = readOwnDataField(errorField.value, "name");
  const messageField = readOwnDataField(errorField.value, "message");
  const codeField = readOwnDataField(errorField.value, "code");

  if (
    !nameField ||
    !nameField.present ||
    typeof nameField.value !== "string" ||
    !messageField ||
    !messageField.present ||
    typeof messageField.value !== "string" ||
    !codeField
  ) {
    return { ok: false as const, reason: "evaluation returned invalid error" };
  }

  if (
    codeField.present &&
    codeField.value !== undefined &&
    codeField.value !== null &&
    typeof codeField.value !== "string"
  ) {
    return { ok: false as const, reason: "evaluation returned invalid error" };
  }

  return {
    ok: true as const,
    value: { name: nameField.value, message: messageField.value },
  };
}

function readOutcomeAsyncError(outcome: object) {
  const asyncField = readOwnDataField(outcome, "asyncError");

  if (!asyncField) {
    return {
      ok: false as const,
      reason: "evaluation returned invalid async error",
    };
  }

  if (
    !asyncField.present ||
    asyncField.value === null ||
    asyncField.value === undefined
  ) {
    return { ok: true as const, value: null };
  }

  const normalized = normalizeThrownDescription(asyncField.value);

  if (normalized === null) {
    return {
      ok: false as const,
      reason: "evaluation returned invalid async error",
    };
  }

  return { ok: true as const, value: normalized };
}

function readValidatedOutcome(rawOutcome: EngineEvaluation | null | undefined) {
  try {
    if (
      typeof rawOutcome !== "object" ||
      rawOutcome === null ||
      types.isProxy(rawOutcome)
    ) {
      return "evaluation returned an invalid outcome";
    }

    const logs = readOutcomeLogs(rawOutcome);

    if (typeof logs === "string") {
      return logs;
    }

    const okField = readOwnDataField(rawOutcome, "ok");

    if (!okField || !okField.present || typeof okField.value !== "boolean") {
      return "evaluation returned invalid ok flag";
    }

    const truncatedField = readOwnDataField(rawOutcome, "truncated");

    if (
      !truncatedField ||
      !truncatedField.present ||
      typeof truncatedField.value !== "boolean"
    ) {
      return "evaluation returned invalid truncated flag";
    }

    const timedOutField = readOwnDataField(rawOutcome, "timedOut");

    if (
      !timedOutField ||
      !timedOutField.present ||
      typeof timedOutField.value !== "boolean"
    ) {
      return "evaluation returned invalid timedOut flag";
    }

    const asyncOnlyField = readOwnDataField(rawOutcome, "asyncOnlyTruncated");

    if (
      !asyncOnlyField ||
      (asyncOnlyField.present &&
        asyncOnlyField.value !== undefined &&
        typeof asyncOnlyField.value !== "boolean")
    ) {
      return "evaluation returned invalid asyncOnlyTruncated flag";
    }

    const droppedField = readOwnDataField(rawOutcome, "droppedLogs");

    if (
      !droppedField ||
      !droppedField.present ||
      typeof droppedField.value !== "number" ||
      !Number.isSafeInteger(droppedField.value) ||
      droppedField.value < 0
    ) {
      return "evaluation returned invalid droppedLogs count";
    }

    const error = readOutcomeError(rawOutcome);

    if (!error.ok) {
      return error.reason;
    }

    const asyncError = readOutcomeAsyncError(rawOutcome);

    if (!asyncError.ok) {
      return asyncError.reason;
    }

    const valueField = readOwnDataField(rawOutcome, "value");

    if (!valueField || !valueField.present) {
      return "evaluation returned an invalid outcome";
    }

    if (!isValidOutcomeValue(valueField.value, new Set<object>())) {
      return "evaluation returned invalid value";
    }

    // SAFETY: isValidOutcomeValue() established that the field is a
    // descriptor-safe host DecodedValue tree before probes inspect it.
    const value = valueField.value as ProbeValue;

    return {
      ok: okField.value,
      value,
      logs,
      truncated: truncatedField.value,
      timedOut: timedOutField.value,
      droppedLogs: droppedField.value,
      asyncOnlyTruncated:
        asyncOnlyField.present && asyncOnlyField.value === true,
      error: error.value,
      asyncError: asyncError.value,
    } satisfies ValidatedOutcome;
  } catch {
    return "evaluation returned an invalid outcome";
  }
}

const VIEW_PROTOTYPES = new Set<object>([
  DataView.prototype,
  Int8Array.prototype,
  Uint8Array.prototype,
  Uint8ClampedArray.prototype,
  Int16Array.prototype,
  Uint16Array.prototype,
  Int32Array.prototype,
  Uint32Array.prototype,
  Float32Array.prototype,
  Float64Array.prototype,
  BigInt64Array.prototype,
  BigUint64Array.prototype,
]);

function isValidOutcomeValue(raw: unknown, seen: Set<object>) {
  if (raw === null || raw === undefined) {
    return true;
  }

  const kind = typeof raw;

  if (
    kind === "string" ||
    kind === "number" ||
    kind === "boolean" ||
    kind === "bigint" ||
    kind === "symbol"
  ) {
    return true;
  }

  if (kind !== "object" || types.isProxy(raw) || seen.has(raw)) {
    return false;
  }

  seen.add(raw);

  try {
    return isValidOutcomeObject(raw, seen);
  } finally {
    seen.delete(raw);
  }
}

function isValidOutcomeObject(raw: object, seen: Set<object>) {
  if (types.isDate(raw)) {
    return (
      Object.getPrototypeOf(raw) === Date.prototype &&
      isValidOwnDataObject(raw, seen, null)
    );
  }

  if (types.isRegExp(raw)) {
    return (
      Object.getPrototypeOf(raw) === RegExp.prototype &&
      isValidOwnDataObject(raw, seen, null)
    );
  }

  if (types.isMap(raw)) {
    if (Object.getPrototypeOf(raw) !== Map.prototype) {
      return false;
    }
    // SAFETY: types.isMap() established the host Map internal slot.
    const entries = Map.prototype.entries.call(raw as Map<unknown, unknown>);

    for (const [key, item] of entries) {
      if (!isValidOutcomeValue(key, seen) || !isValidOutcomeValue(item, seen)) {
        return false;
      }
    }

    return isValidOwnDataObject(raw, seen, null);
  }

  if (types.isSet(raw)) {
    if (Object.getPrototypeOf(raw) !== Set.prototype) {
      return false;
    }
    // SAFETY: types.isSet() established the host Set internal slot.
    const items = Set.prototype.values.call(raw as Set<unknown>);

    for (const item of items) {
      if (!isValidOutcomeValue(item, seen)) {
        return false;
      }
    }

    return isValidOwnDataObject(raw, seen, null);
  }

  if (ArrayBuffer.isView(raw)) {
    if (!VIEW_PROTOTYPES.has(Object.getPrototypeOf(raw))) {
      return false;
    }

    return isValidOwnDataObject(raw, seen, null);
  }

  if (Array.isArray(raw)) {
    if (Object.getPrototypeOf(raw) !== Array.prototype) {
      return false;
    }

    return isValidOwnDataObject(raw, seen, "length");
  }

  const prototype = Object.getPrototypeOf(raw);

  if (prototype !== Object.prototype && prototype !== null) {
    return false;
  }

  return isValidOwnDataObject(raw, seen, null);
}

function isValidOwnDataObject(
  raw: object,
  seen: Set<object>,
  ignoredKey: string | null
) {
  for (const key of Reflect.ownKeys(raw)) {
    if (ignoredKey !== null && key === ignoredKey) {
      continue;
    }

    const descriptor = Object.getOwnPropertyDescriptor(raw, key);

    if (!descriptor || !("value" in descriptor)) {
      return false;
    }

    if (!isValidOutcomeValue(descriptor.value, seen)) {
      return false;
    }
  }

  return true;
}

function normalizeThrownDescription(raw: unknown) {
  if (
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw) ||
    types.isProxy(raw)
  ) {
    return null;
  }

  const nameField = readOwnDataField(raw, "name");
  const messageField = readOwnDataField(raw, "message");
  const codeField = readOwnDataField(raw, "code");

  if (
    !nameField ||
    !nameField.present ||
    typeof nameField.value !== "string" ||
    !messageField ||
    !messageField.present ||
    typeof messageField.value !== "string" ||
    !codeField
  ) {
    return null;
  }

  let code: string | null = null;

  if (
    codeField.present &&
    codeField.value !== undefined &&
    codeField.value !== null
  ) {
    if (typeof codeField.value !== "string") {
      return null;
    }
    code = codeField.value;
  }

  return { name: nameField.value, message: messageField.value, code };
}

function outcomeErrorText(error: {
  readonly name: string;
  readonly message: string;
}) {
  return `${error.name}: ${error.message}`;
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
    if (typeof sandbox.takeAsyncError !== "function") {
      return null;
    }

    const raw = sandbox.takeAsyncError();

    if (raw === null || raw === undefined) {
      return null;
    }

    const normalized = normalizeThrownDescription(raw);

    if (normalized === null) {
      return {
        name: "SandboxError",
        message: "invalid async error description",
        code: null,
      } satisfies ThrownDescription;
    }

    return normalized;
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

function readProbeBaselineGlobals(raw: EngineEvaluation | null | undefined) {
  const validated = readValidatedOutcome(raw);

  if (typeof validated === "string") {
    return null;
  }

  if (
    !validated.ok ||
    validated.truncated ||
    validated.timedOut ||
    validated.asyncOnlyTruncated ||
    validated.droppedLogs > 0 ||
    validated.error !== null
  ) {
    return null;
  }

  const rawNames = validated.value;

  if (!Array.isArray(rawNames) || types.isProxy(rawNames)) {
    return null;
  }

  const names: string[] = [];

  for (let index = 0; index < rawNames.length; index++) {
    const entry = readOwnDataField(rawNames, String(index));

    if (!entry || !entry.present || typeof entry.value !== "string") {
      return null;
    }

    names.push(entry.value);
  }

  return names;
}

function captureProbeState(sandbox: EngineSandbox) {
  let baselineGlobals: readonly string[] | null = null;
  const title = readDocumentTitle(sandbox.config);

  try {
    baselineGlobals = readProbeBaselineGlobals(
      sandbox.evaluate("Object.getOwnPropertyNames(globalThis)")
    );
  } catch {
    baselineGlobals = null;
  }

  return { baselineGlobals, title };
}

function restoreProbeState(sandbox: EngineSandbox, state: ProbeState) {
  if (state.baselineGlobals === null && state.title === null) {
    return true;
  }

  const baselineLiteral =
    state.baselineGlobals === null
      ? "null"
      : jsonStringLiteral(state.baselineGlobals);
  const titleLiteral =
    state.title === null ? "null" : jsonStringLiteral(state.title);
  const code = `(function (baseline, title) {
    var ok = true;
    if (baseline) {
      var keep = Object.create(null);
      for (var i = 0; i < baseline.length; i++) keep[baseline[i]] = true;
      var names;
      try { names = Object.getOwnPropertyNames(globalThis); } catch (error) { ok = false; names = []; }
      for (var j = 0; j < names.length; j++) {
        var name = names[j];
        if (keep[name]) continue;
        try {
          var descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
          if (descriptor && descriptor.configurable) delete globalThis[name];
          else ok = false;
        } catch (error) { ok = false; }
        try {
          if (Object.getOwnPropertyDescriptor(globalThis, name)) ok = false;
        } catch (error) { ok = false; }
      }
    }
    if (title !== null) {
      try {
        if (typeof document === "object" && document !== null) {
          document.title = title;
          if (document.title !== title) ok = false;
        } else {
          ok = false;
        }
      } catch (error) { ok = false; }
    }
    return ok ? 1 : 0;
  })(${baselineLiteral}, ${titleLiteral})`;

  try {
    const outcome = readValidatedOutcome(sandbox.evaluate(code));
    const asyncFailure = drainAsyncError(sandbox);

    return (
      typeof outcome !== "string" &&
      outcome.ok &&
      !outcome.truncated &&
      !outcome.timedOut &&
      !outcome.asyncOnlyTruncated &&
      outcome.droppedLogs === 0 &&
      outcome.error === null &&
      outcome.value === 1 &&
      asyncFailure === null
    );
  } catch {
    return false;
  }
}

function readDocumentTitle(config: EngineSandbox["config"]) {
  if (typeof config !== "object" || config === null) {
    return null;
  }

  const documentField = readOwnDataField(config, "document");

  if (!documentField || !documentField.present) {
    return null;
  }

  const document = documentField.value;

  if (typeof document !== "object" || document === null) {
    return null;
  }

  const titleField = readOwnDataField(document, "title");

  return titleField &&
    titleField.present &&
    typeof titleField.value === "string"
    ? titleField.value
    : null;
}

function jsonStringLiteral(value: readonly string[] | string) {
  const text = JSON.stringify(value);

  if (text === undefined) {
    throw new TypeError("probe state is not JSON-serializable");
  }

  return text.replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}
