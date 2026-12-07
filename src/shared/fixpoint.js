/**
 * 通用固定点驱动（单一终止语义）。
 *
 * 终止条件始终是**状态相等**：一轮 `step` 产生的状态与本轮输入的状态相同。
 * 若产生的状态在更早的轮次出现过，则视为振荡（cycle），立即停止并把
 * `converged` 置为 false；调用方据此 fail-closed，而不是继续消耗预算。
 *
 * `key` 用于把复合状态投影成可比较的标量（例如 `state => state.code`）。
 * 默认按 `Object.is` 比较状态本身，因此字符串 / 数字可以直接使用。
 */

import { ROUND_BUDGETS } from "./budgets.js";

/**
 * 同步地把状态迭代到固定点。
 *
 * @template T
 * @param {T} initial 初始状态
 * @param {(state: T, round: number) => T} step 一轮状态转移
 * @param {{ maxRounds?: number, key?: (state: T) => unknown }} [options]
 * @returns {{
 *   value: T,
 *   rounds: number,
 *   converged: boolean,
 *   cycle: boolean,
 *   repeated: T | null,
 * }}
 *   `value` 在收敛时是固定点，在振荡 / 预算耗尽时是最后一次被接受的状态；
 *   `repeated` 只在振荡时给出导致回环的状态。
 */
export function iterateToFixpoint(initial, step, options = {}) {
  const loop = createLoop(initial, options);

  while (loop.rounds < loop.maxRounds) {
    const result = observe(loop, step(loop.current, loop.rounds));

    if (result) {
      return result;
    }
  }

  return exhausted(loop);
}

/**
 * 异步版本的 {@link iterateToFixpoint}；用于需要先 prepare 沙箱候选的流水线。
 *
 * @template T
 * @param {T} initial 初始状态
 * @param {(state: T, round: number) => Promise<T> | T} step 一轮异步状态转移
 * @param {{ maxRounds?: number, key?: (state: T) => unknown }} [options]
 * @returns {Promise<{
 *   value: T,
 *   rounds: number,
 *   converged: boolean,
 *   cycle: boolean,
 *   repeated: T | null,
 * }>}
 */
export async function iterateToFixpointAsync(initial, step, options = {}) {
  const loop = createLoop(initial, options);

  while (loop.rounds < loop.maxRounds) {
    const result = observe(loop, await step(loop.current, loop.rounds));

    if (result) {
      return result;
    }
  }

  return exhausted(loop);
}

function createLoop(initial, options) {
  const maxRounds = options.maxRounds ?? ROUND_BUDGETS.default;

  if (!Number.isInteger(maxRounds) || maxRounds <= 0) {
    throw new Error("maxRounds must be a positive integer");
  }

  const key = options.key ?? identity;
  const initialKey = key(initial);

  return {
    maxRounds,
    key,
    current: initial,
    currentKey: initialKey,
    seen: new Set([initialKey]),
    rounds: 0,
  };
}

/**
 * 记录一轮结果。返回 null 表示还需要继续迭代；否则返回最终结果。
 */
function observe(loop, next) {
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

  if (loop.seen.has(nextKey)) {
    return {
      value: loop.current,
      rounds: loop.rounds,
      converged: false,
      cycle: true,
      repeated: next,
    };
  }

  loop.seen.add(nextKey);
  loop.current = next;
  loop.currentKey = nextKey;

  return null;
}

function exhausted(loop) {
  return {
    value: loop.current,
    rounds: loop.maxRounds,
    converged: false,
    cycle: false,
    repeated: null,
  };
}

function identity(value) {
  return value;
}
