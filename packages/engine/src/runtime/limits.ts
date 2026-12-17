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

/** Upper bound accepted for any normalized limit value. */
export const MAX_LIMIT_VALUE = Number.MAX_SAFE_INTEGER;

/** Validate and clamp one non-negative finite limit to a safe integer. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- limit inputs are untrusted host options
export function normalizeLimitNumber(value: unknown, key: string) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`limits.${key} must be a non-negative finite number`);
  }

  return Math.min(Math.floor(value), MAX_LIMIT_VALUE);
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

/** 校验并补齐资源上限；未知字段被忽略。 */
export function normalizeLimits(input: Partial<RuntimeLimits> = {}) {
  const limits: RuntimeLimits = { ...DEFAULT_LIMIT_VALUES };

  for (const key of INTEGER_LIMITS) {
    const value = input[key];

    if (value === undefined) {
      continue;
    }

    limits[key] = normalizeLimitNumber(value, key);
  }

  if (limits.timeoutMs <= 0) {
    throw new TypeError("limits.timeoutMs must be positive");
  }

  if (limits.maxResultDepth <= 0) {
    throw new TypeError("limits.maxResultDepth must be positive");
  }

  if (limits.maxResultEntries <= 0) {
    throw new TypeError("limits.maxResultEntries must be positive");
  }

  if (limits.maxTimerCallbacks <= 0) {
    throw new TypeError("limits.maxTimerCallbacks must be positive");
  }

  if (limits.maxTimerDrainRounds <= 0) {
    throw new TypeError("limits.maxTimerDrainRounds must be positive");
  }

  return limits;
}
