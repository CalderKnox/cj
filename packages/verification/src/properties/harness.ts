/* oxlint-disable anti-slop/no-unknown-parameters -- property harness accepts arbitrary generated counterexamples and reports them verbatim */

import fs from "node:fs";
import path from "node:path";

import fc from "fast-check";

import {
  PropertyBudgetExceededError,
  PropertyFailureError,
  safeStringify,
} from "./errors.js";

export {
  PropertyBudgetExceededError,
  PropertyFailureError,
  safeStringify,
} from "./errors.js";

/** 快速性质测试的固定样本数。 */
export const FAST_SAMPLES = 100;
/** 扩展验证的固定样本数（CJ_PROPERTY_EXTENDED=1 或 CJ_PROPERTY_RUNS=1000）。 */
export const EXTENDED_SAMPLES = 1_000;
/** 单个样本的默认资源预算。 */
export const DEFAULT_SAMPLE_TIMEOUT_MS = 2_000;
/** 单条性质的默认总预算。 */
export const DEFAULT_TOTAL_BUDGET_MS = 60_000;
/** 每个样本允许的跳过次数；超过即显式失败。 */
export const DEFAULT_MAX_SKIPS_PER_RUN = 1;

/** 性质运行的固定配置与可覆盖项。 */
export interface PropertyRunOptions {
  readonly numRuns?: number;
  readonly sampleTimeoutMs?: number;
  readonly totalBudgetMs?: number;
  readonly maxSkipsPerRun?: number;
  readonly artifactDirectory?: string | null;
}

/** 解析后的性质运行选项。 */
export interface ResolvedPropertyOptions {
  readonly numRuns: number;
  readonly sampleTimeoutMs: number;
  readonly totalBudgetMs: number;
  readonly maxSkipsPerRun: number;
  readonly extended: boolean;
  readonly seed: number;
  readonly artifactDirectory: string | null;
}

/** 一条可缩减、可重放的性质。 */
export interface PropertySpec<T> {
  readonly name: string;
  readonly seed: number;
  readonly arbitrary: fc.Arbitrary<T>;
  readonly predicate: (input: T) => void | Promise<void>;
  readonly sampleTimeoutMs?: number;
  readonly totalBudgetMs?: number;
  readonly artifactDirectory?: string | null;
}

/** 性质失败类别；超预算与跳过不会静默通过。 */
export type PropertyFailureKind =
  | "counterexample"
  | "budget-exhausted"
  | "too-many-skips"
  | "interrupted";

/** 失败报告保留 seed、shrink path、最小输入、选项与可观察差异。 */
export interface PropertyFailureReport<T> {
  readonly property: string;
  readonly kind: PropertyFailureKind;
  readonly seed: number;
  readonly shrinkPath: string | null;
  readonly counterexample: T | null;
  readonly options: ResolvedPropertyOptions;
  readonly difference: string;
  readonly numRuns: number;
  readonly numShrinks: number;
  readonly artifactPath?: string;
}

/** 一次性质运行的结果（不抛错版本）。 */
export interface PropertyRunResult<T> {
  readonly passed: boolean;
  readonly property: string;
  readonly seed: number;
  readonly numRuns: number;
  readonly numShrinks: number;
  readonly shrinkPath: string | null;
  readonly counterexample: T | null;
  readonly difference: string | null;
  readonly kind: "passed" | PropertyFailureKind;
  readonly options: ResolvedPropertyOptions;
}

/** 从记录中的 seed/path 重放最小反例的结果。 */
export interface PropertyReplayResult<T> {
  readonly property: string;
  readonly seed: number;
  readonly shrinkPath: string;
  readonly failed: boolean;
  readonly counterexample: T | null;
  readonly difference: string | null;
  readonly kind: "passed" | PropertyFailureKind;
  readonly options: ResolvedPropertyOptions;
}

/** 直接执行一个最小反例的结果。 */
export interface MinimalCounterexampleResult {
  readonly passed: boolean;
  readonly difference: string | null;
  readonly kind: "passed" | PropertyFailureKind;
}

function readPositiveIntegerEnv(name: string) {
  const raw = process.env[name];

  if (raw === undefined || raw === "") {
    return null;
  }

  if (!/^\d+$/u.test(raw)) {
    throw new Error(
      `${name} must be a positive integer, got ${JSON.stringify(raw)}`
    );
  }

  const value = Number(raw);

  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(
      `${name} must be a positive integer, got ${JSON.stringify(raw)}`
    );
  }

  return value;
}

function resolveExtendedFlag() {
  const raw = process.env.CJ_PROPERTY_EXTENDED;

  if (raw === undefined || raw === "") {
    return false;
  }

  if (raw === "1" || raw === "true") {
    return true;
  }

  if (raw === "0" || raw === "false") {
    return false;
  }

  throw new Error(
    `CJ_PROPERTY_EXTENDED must be 0/1/true/false, got ${JSON.stringify(raw)}`
  );
}

function requirePositiveInteger(value: number, label: string) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(
      `${label} must be a positive integer, got ${String(value)}`
    );
  }

  return value;
}

function requireNonNegativeInteger(value: number, label: string) {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(
      `${label} must be a non-negative integer, got ${String(value)}`
    );
  }

  return value;
}

/** 解析固定种子与资源预算；非法配置立即显式失败。 */
export function resolvePropertyOptions<T>(
  spec: PropertySpec<T>,
  overrides: PropertyRunOptions = {}
) {
  const extended = resolveExtendedFlag();
  const envRuns = readPositiveIntegerEnv("CJ_PROPERTY_RUNS");
  const numRuns = requirePositiveInteger(
    overrides.numRuns ??
      envRuns ??
      (extended ? EXTENDED_SAMPLES : FAST_SAMPLES),
    "numRuns"
  );
  const sampleTimeoutMs = requirePositiveInteger(
    overrides.sampleTimeoutMs ??
      spec.sampleTimeoutMs ??
      DEFAULT_SAMPLE_TIMEOUT_MS,
    "sampleTimeoutMs"
  );
  const totalBudgetMs = requirePositiveInteger(
    overrides.totalBudgetMs ?? spec.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS,
    "totalBudgetMs"
  );
  const maxSkipsPerRun = requireNonNegativeInteger(
    overrides.maxSkipsPerRun ?? DEFAULT_MAX_SKIPS_PER_RUN,
    "maxSkipsPerRun"
  );

  if (
    !Number.isInteger(spec.seed) ||
    spec.seed < 0 ||
    spec.seed > 0xff_ff_ff_ff
  ) {
    throw new Error(
      `seed for ${spec.name} must be a 32-bit non-negative integer, got ${String(spec.seed)}`
    );
  }

  const configuredArtifactDirectory =
    overrides.artifactDirectory ??
    spec.artifactDirectory ??
    process.env.CJ_PROPERTY_REPORT_DIR ??
    null;
  const artifactDirectory =
    configuredArtifactDirectory === null || configuredArtifactDirectory === ""
      ? null
      : path.resolve(configuredArtifactDirectory);

  return {
    numRuns,
    sampleTimeoutMs,
    totalBudgetMs,
    maxSkipsPerRun,
    extended,
    seed: spec.seed,
    artifactDirectory,
  };
}

function describeError(error: unknown) {
  if (error instanceof Error) {
    return error.message.length > 0 ? error.message : error.name;
  }

  try {
    return String(error);
  } catch {
    return "<unprintable error>";
  }
}

function runWithSampleBudget<T>(
  label: string,
  input: unknown,
  timeoutMs: number,
  task: () => T | Promise<T>
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // oxlint-disable-next-line promise/avoid-new -- the sample budget bridges a timer into a rejection
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new PropertyBudgetExceededError(label, timeoutMs, input));
    }, timeoutMs);
  });

  return Promise.race([Promise.resolve().then(task), timeout]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

function buildAsyncProperty<T>(
  spec: PropertySpec<T>,
  options: ResolvedPropertyOptions
) {
  return fc.asyncProperty(spec.arbitrary, async (input: T) => {
    await runWithSampleBudget(spec.name, input, options.sampleTimeoutMs, () =>
      spec.predicate(input)
    );
  });
}

function resultFromDetails<T>(
  spec: PropertySpec<T>,
  options: ResolvedPropertyOptions,
  details: fc.RunDetails<[T]>
) {
  const counterexample = details.counterexample?.[0] ?? null;

  if (!details.failed) {
    return {
      passed: true,
      property: spec.name,
      seed: details.seed,
      numRuns: details.numRuns,
      numShrinks: details.numShrinks,
      shrinkPath: details.counterexamplePath,
      counterexample,
      difference: null,
      kind: "passed" as const,
      options,
    };
  }

  let kind: PropertyFailureKind;

  if (counterexample !== null) {
    kind =
      details.errorInstance instanceof PropertyBudgetExceededError
        ? "budget-exhausted"
        : "counterexample";
  } else if (details.interrupted) {
    kind = "interrupted";
  } else {
    kind = "too-many-skips";
  }

  let difference: string;

  if (details.errorInstance != null) {
    difference = describeError(details.errorInstance);
  } else if (kind === "interrupted") {
    difference = `property interrupted after total budget ${String(options.totalBudgetMs)}ms`;
  } else if (kind === "too-many-skips") {
    difference = `property exhausted skip budget after ${String(details.numSkips)} skips`;
  } else {
    difference = "property failed without an error instance";
  }

  return {
    passed: false,
    property: spec.name,
    seed: details.seed,
    numRuns: details.numRuns,
    numShrinks: details.numShrinks,
    shrinkPath: details.counterexamplePath,
    counterexample,
    difference,
    kind,
    options,
  };
}

function failureReportFromResult<T>(result: PropertyRunResult<T>) {
  if (result.passed || result.kind === "passed") {
    throw new Error(
      `property ${result.property} passed; no failure report exists`
    );
  }

  return {
    property: result.property,
    kind: result.kind,
    seed: result.seed,
    shrinkPath: result.shrinkPath,
    counterexample: result.counterexample,
    options: result.options,
    difference: result.difference ?? "property failed",
    numRuns: result.numRuns,
    numShrinks: result.numShrinks,
  };
}

function writeReportArtifact<T>(
  report: PropertyFailureReport<T>,
  directory: string
) {
  const safeName = report.property.replaceAll(/[^a-zA-Z0-9_-]+/gu, "-");
  const file = path.join(directory, `${safeName}-${String(report.seed)}.json`);

  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(report, null, 2), "utf8");

  return file;
}

/** 运行一条性质并返回结果，不抛出反例失败。 */
export async function checkProperty<T>(
  spec: PropertySpec<T>,
  overrides: PropertyRunOptions = {}
) {
  const options = resolvePropertyOptions(spec, overrides);
  const property = buildAsyncProperty(spec, options);
  const details = await fc.check(property, {
    seed: options.seed,
    numRuns: options.numRuns,
    maxSkipsPerRun: options.maxSkipsPerRun,
    interruptAfterTimeLimit: options.totalBudgetMs,
    markInterruptAsFailure: true,
  });

  return resultFromDetails(spec, options, details);
}

/**
 * 运行一条性质；失败时抛出携带完整报告的 PropertyFailureError。
 *
 * 报告包含 seed、shrink path、最小输入、运行选项与可观察差异；配置了
 * artifactDirectory（或 CJ_PROPERTY_REPORT_DIR）时同时落盘 JSON 证据。
 */
export async function runProperty<T>(
  spec: PropertySpec<T>,
  overrides: PropertyRunOptions = {}
) {
  const result = await checkProperty(spec, overrides);

  if (result.passed) {
    return result;
  }

  const report = failureReportFromResult(result);

  if (result.options.artifactDirectory !== null) {
    const artifactPath = writeReportArtifact(
      report,
      result.options.artifactDirectory
    );

    throw new PropertyFailureError({ ...report, artifactPath });
  }

  throw new PropertyFailureError(report);
}

/**
 * 使用记录中的 seed 与 shrink path 重放最小反例。
 *
 * 缺少 shrink path 时显式失败，不猜测种子或跳过。
 */
export async function replayProperty<T>(
  spec: PropertySpec<T>,
  recorded: Pick<PropertyFailureReport<T>, "seed" | "shrinkPath">,
  overrides: PropertyRunOptions = {}
) {
  if (recorded.shrinkPath === null || recorded.shrinkPath.length === 0) {
    throw new Error(
      `cannot replay ${spec.name}: no recorded shrink path for seed ${String(recorded.seed)}`
    );
  }

  const options = resolvePropertyOptions(
    { ...spec, seed: recorded.seed },
    overrides
  );
  const property = buildAsyncProperty(spec, options);
  const details = await fc.check(property, {
    seed: options.seed,
    path: recorded.shrinkPath,
    endOnFailure: true,
    numRuns: 1,
    maxSkipsPerRun: options.maxSkipsPerRun,
    interruptAfterTimeLimit: options.totalBudgetMs,
    markInterruptAsFailure: true,
  });
  const result = resultFromDetails(spec, options, details);

  return {
    property: spec.name,
    seed: options.seed,
    shrinkPath: recorded.shrinkPath,
    failed: !result.passed,
    counterexample: result.counterexample,
    difference: result.difference,
    kind: result.kind,
    options,
  };
}

/** 直接执行一个最小输入并返回失败差异，便于独立核对反例。 */
export async function runMinimalCounterexample<T>(
  spec: PropertySpec<T>,
  input: T,
  overrides: PropertyRunOptions = {}
) {
  const options = resolvePropertyOptions(spec, overrides);

  try {
    await runWithSampleBudget(spec.name, input, options.sampleTimeoutMs, () =>
      spec.predicate(input)
    );

    return { passed: true, difference: null, kind: "passed" as const };
  } catch (error) {
    return {
      passed: false,
      difference: describeError(error),
      kind:
        error instanceof PropertyBudgetExceededError
          ? ("budget-exhausted" as const)
          : ("counterexample" as const),
    };
  }
}

/** 性质断言失败时抛出带可观察差异的错误。 */
export function propertyRequire(
  condition: unknown,
  difference: string
): asserts condition {
  if (!condition) {
    throw new Error(difference);
  }
}

/** 格式化两个观测值的差异；相同返回 null。 */
export function observableDiff(
  label: string,
  actual: unknown,
  expected: unknown
) {
  const actualText = safeStringify(actual);
  const expectedText = safeStringify(expected);

  return actualText === expectedText
    ? null
    : `${label}: actual ${actualText} != expected ${expectedText}`;
}
