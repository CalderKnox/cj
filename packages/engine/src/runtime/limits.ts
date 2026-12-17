/** Fully normalized resource limits attached to every execution. */
export interface RuntimeLimits {
  timeoutMs: number;
  memoryLimitBytes: number;
  maxStackSizeBytes: number;
  maxSourceLength: number;
  maxResultDepth: number;
  maxResultEntries: number;
  maxLogEntries: number;
  maxStringLength: number;
  settleMicrotasks: number;
  maxTimerHorizonMs: number;
  maxTimerCallbacks: number;
  maxTimerDrainRounds: number;
}

/** Deterministic bytecode-tick interrupt counter. */
export interface InterruptBudget {
  ticks: number;
  maxTicks: number;
}

const DEFAULT_LIMIT_VALUES: RuntimeLimits = {
  timeoutMs: 1000,
  memoryLimitBytes: 16 * 1024 * 1024,
  maxStackSizeBytes: 512 * 1024,
  maxSourceLength: 100_000,
  maxResultDepth: 8,
  maxResultEntries: 1000,
  maxLogEntries: 200,
  maxStringLength: 100_000,
  settleMicrotasks: 1000,
  maxTimerHorizonMs: 1000,
  maxTimerCallbacks: 10_000,
  maxTimerDrainRounds: 16,
};

/** 引擎默认资源上限；执行必须同时受预算、深度与条目上限约束。 */
export const DEFAULT_LIMITS: Readonly<RuntimeLimits> =
  Object.freeze(DEFAULT_LIMIT_VALUES);

export const INTERRUPT_TICKS_PER_MS = 8;

/** Hard ceiling for arbitrary normalized host limits (1 GiB / 2^30). */
export const MAX_LIMIT_VALUE = 1_073_741_824;

/** Documented practical maxima for each normalized runtime limit. */
export const MAX_LIMIT_VALUES: Readonly<Record<keyof RuntimeLimits, number>> =
  Object.freeze({
    timeoutMs: 86_400_000,
    memoryLimitBytes: 1_073_741_824,
    maxStackSizeBytes: 512 * 1024,
    maxSourceLength: 67_108_864,
    maxResultDepth: 256,
    maxResultEntries: 1_000_000,
    maxLogEntries: 100_000,
    maxStringLength: 16_777_216,
    settleMicrotasks: 1_000_000,
    maxTimerHorizonMs: 86_400_000,
    maxTimerCallbacks: 1_000_000,
    maxTimerDrainRounds: 100_000,
  });

/** Validate and clamp one non-negative finite limit to a safe practical integer. */
export function normalizeLimitNumber(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- limit inputs are untrusted host options
  value: unknown,
  key: string,
  maximum?: number
) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`limits.${key} must be a finite number`);
  }

  if (value < 0) {
    throw new TypeError(`limits.${key} must be a non-negative finite number`);
  }

  const limitMaximum = resolveLimitMaximum(key, maximum);
  const floored = Math.floor(value);

  const normalized = Number.isSafeInteger(floored)
    ? Math.min(floored, limitMaximum)
    : limitMaximum;

  return Object.is(normalized, -0) ? 0 : normalized;
}

/** Validate one positive finite limit and clamp it to its practical maximum. */
export function normalizePositiveLimitNumber(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- limit inputs are untrusted host options
  value: unknown,
  key: string,
  maximum?: number
) {
  const normalized = normalizeLimitNumber(value, key, maximum);

  if (normalized <= 0) {
    throw new TypeError(`limits.${key} must be a positive finite number`);
  }

  return normalized;
}

function resolveLimitMaximum(key: string, maximum: number | undefined) {
  if (maximum !== undefined) {
    if (typeof maximum !== "number" || !Number.isFinite(maximum)) {
      return MAX_LIMIT_VALUE;
    }

    return Math.max(0, Math.min(Math.floor(maximum), MAX_LIMIT_VALUE));
  }

  if (Object.hasOwn(MAX_LIMIT_VALUES, key)) {
    // SAFETY: Object.hasOwn() guards membership in the RuntimeLimits keys.
    return MAX_LIMIT_VALUES[key as keyof RuntimeLimits];
  }

  return MAX_LIMIT_VALUE;
}

/** 为执行段创建确定性中断预算。 */
export function createInterruptBudget(timeoutMs: number) {
  const rawTicks = timeoutMs * INTERRUPT_TICKS_PER_MS;
  const maxTicks =
    typeof rawTicks === "number" && Number.isFinite(rawTicks) && rawTicks > 0
      ? Math.min(Math.max(1, Math.ceil(rawTicks)), MAX_LIMIT_VALUE)
      : 1;
  const budget: InterruptBudget = {
    ticks: 0,
    maxTicks,
  };

  return budget;
}

/** 解除中断预算（宿主侧桥接调用期间）。 */
export function createDisarmedBudget() {
  const budget: InterruptBudget = {
    ticks: 0,
    maxTicks: Number.POSITIVE_INFINITY,
  };

  return budget;
}

const INTEGER_LIMITS = Object.freeze([
  "timeoutMs",
  "memoryLimitBytes",
  "maxStackSizeBytes",
  "maxSourceLength",
  "maxResultDepth",
  "maxResultEntries",
  "maxLogEntries",
  "maxStringLength",
  "settleMicrotasks",
  "maxTimerHorizonMs",
  "maxTimerCallbacks",
  "maxTimerDrainRounds",
] as const);

// Memory=0 fails closed in the allocator and maxLogEntries=0 intentionally
// drops all log output (marking observations truncated), so those two keep
// non-negative semantics. Every other execution-affecting limit is positive.
const NON_NEGATIVE_ONLY_LIMITS = Object.freeze([
  "memoryLimitBytes",
  "maxLogEntries",
] as const);

function isNonNegativeOnlyLimit(key: keyof RuntimeLimits) {
  return NON_NEGATIVE_ONLY_LIMITS.some((entry) => entry === key);
}

/** 校验并补齐资源上限；未知字段被忽略。 */
export function normalizeLimits(input: Partial<RuntimeLimits> = {}) {
  const limits: RuntimeLimits = { ...DEFAULT_LIMIT_VALUES };

  for (const key of INTEGER_LIMITS) {
    const value = input[key];

    if (value === undefined) {
      continue;
    }

    limits[key] = isNonNegativeOnlyLimit(key)
      ? normalizeLimitNumber(value, key)
      : normalizePositiveLimitNumber(value, key);
  }

  return limits;
}
