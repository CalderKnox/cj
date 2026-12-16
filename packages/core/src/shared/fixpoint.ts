import { ROUND_BUDGETS } from "./budgets.js";

/** Value accepted by the cycle detector's Object.is keys. */
export type FixpointKey =
  | string
  | number
  | bigint
  | boolean
  | symbol
  | object
  | null
  | undefined;

/** Cancellation, key projection, and round-budget policy. */
export interface FixpointOptions<T extends FixpointKey> {
  readonly maxRounds?: number;
  readonly key?: (state: T) => FixpointKey;
}

/** Deterministic result returned by both fixpoint drivers. */
export interface FixpointResult<T extends FixpointKey> {
  readonly value: T;
  readonly rounds: number;
  readonly converged: boolean;
  readonly cycle: boolean;
  readonly repeated: T | null;
}

interface Loop<T extends FixpointKey> {
  readonly maxRounds: number;
  readonly key: (state: T) => FixpointKey;
  readonly seen: Set<FixpointKey>;
  seenPositiveZero: boolean;
  seenNegativeZero: boolean;
  current: T;
  currentKey: FixpointKey;
  rounds: number;
}

/**
 * 同步地把状态迭代到固定点。
 *
 * 终止条件始终是状态相等。若新状态在更早轮次出现过，则视为振荡并立即
 * 停止，调用方据此 fail-closed。
 */
export function iterateToFixpoint<T extends FixpointKey>(
  initial: T,
  step: (state: T, round: number) => T,
  options: FixpointOptions<T> = {}
) {
  const loop = createLoop(initial, options);

  while (loop.rounds < loop.maxRounds) {
    const result = observe(loop, step(loop.current, loop.rounds));

    if (result) {
      return result;
    }
  }

  return exhausted(loop);
}

/** 异步版本的 {@link iterateToFixpoint}。 */
export async function iterateToFixpointAsync<T extends FixpointKey>(
  initial: T,
  step: (state: T, round: number) => Promise<T> | T,
  options: FixpointOptions<T> = {}
) {
  const loop = createLoop(initial, options);

  while (loop.rounds < loop.maxRounds) {
    const result = observe(loop, await step(loop.current, loop.rounds));

    if (result) {
      return result;
    }
  }

  return exhausted(loop);
}

/** 创建一个带已访问键集合的固定点循环。 */
function createLoop<T extends FixpointKey>(
  initial: T,
  options: FixpointOptions<T>
) {
  const maxRounds = options.maxRounds ?? ROUND_BUDGETS.default;

  if (!Number.isSafeInteger(maxRounds) || maxRounds <= 0) {
    throw new Error("maxRounds must be a positive integer");
  }

  const key = options.key ?? identity<T>;
  const initialKey = key(initial);

  const loop: Loop<T> = {
    maxRounds,
    key,
    current: initial,
    currentKey: initialKey,
    seen: new Set(),
    seenPositiveZero: false,
    seenNegativeZero: false,
    rounds: 0,
  };

  if (typeof initialKey === "number" && initialKey === 0) {
    if (Object.is(initialKey, -0)) {
      loop.seenNegativeZero = true;
    } else {
      loop.seenPositiveZero = true;
    }
  } else {
    loop.seen.add(initialKey);
  }

  return loop;
}

/** 记录一轮结果；null 表示继续迭代。 */
function observe<T extends FixpointKey>(loop: Loop<T>, next: T) {
  loop.rounds += 1;
  const nextKey = loop.key(next);

  if (Object.is(nextKey, loop.currentKey)) {
    return {
      value: next,
      rounds: loop.rounds,
      converged: true,
      cycle: false,
      repeated: null,
    };
  }

  const alreadySeen =
    typeof nextKey === "number" && nextKey === 0
      ? Object.is(nextKey, -0)
        ? loop.seenNegativeZero
        : loop.seenPositiveZero
      : loop.seen.has(nextKey);

  if (alreadySeen) {
    return {
      value: loop.current,
      rounds: loop.rounds,
      converged: false,
      cycle: true,
      repeated: next,
    };
  }

  if (typeof nextKey === "number" && nextKey === 0) {
    if (Object.is(nextKey, -0)) {
      loop.seenNegativeZero = true;
    } else {
      loop.seenPositiveZero = true;
    }
  } else {
    loop.seen.add(nextKey);
  }

  loop.current = next;
  loop.currentKey = nextKey;

  return null;
}

/** 预算耗尽时的确定性返回值。 */
function exhausted<T extends FixpointKey>(loop: Loop<T>) {
  return {
    value: loop.current,
    rounds: loop.maxRounds,
    converged: false,
    cycle: false,
    repeated: null,
  };
}

function identity<T>(value: T) {
  return value;
}
