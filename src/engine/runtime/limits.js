/**
 * 引擎默认资源上限。
 *
 * 每次执行都必须同时受时间、内存、栈、源码长度、返回结构深度与条目数
 * 约束；任何一项缺失都可能让不可信输入把分析进程拖死。
 */
export const DEFAULT_LIMITS = Object.freeze({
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
});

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
]);

/**
 * 校验并补齐资源上限。
 *
 * 只接受非负有限数；`timeoutMs` 必须为正。未知字段被忽略，避免把调用方
 * 的拼写错误静默带进执行层。
 *
 * @param {Record<string, number>} [input]
 * @returns {typeof DEFAULT_LIMITS}
 */
export function normalizeLimits(input = {}) {
  const limits = { ...DEFAULT_LIMITS };

  for (const key of INTEGER_LIMITS) {
    const value = input[key];

    if (value === undefined) {
      continue;
    }

    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new TypeError(`limits.${key} must be a non-negative finite number`);
    }

    limits[key] = Math.floor(value);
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
