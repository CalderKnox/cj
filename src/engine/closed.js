import { describeObservable } from "./describe.js";
import { hashJson, sha256 } from "./hash.js";
import { createSandbox } from "./sandbox.js";
import { DEFAULT_SEED } from "./shim/identity.js";
import { buildSnapshotInstaller } from "./snapshot.js";

/** 封闭运行时默认值；seed 同时驱动 Math.random 与 crypto 熵流。 */
export const DEFAULT_SEAL = Object.freeze({
  runtime: "quickjs",
  profile: "chrome-120-macos",
  seed: DEFAULT_SEED,
  clock: Object.freeze({ mode: "virtual" }),
  replays: 2,
});

/**
 * 创建一个封闭运行时。
 *
 * 固定项：
 * - `runtime: "quickjs"`（可用 vm，但隔离声明会降级）；
 * - `seed`：驱动 Math.random 与 crypto 熵流；
 * - `clock.mode: "virtual"`：Date.now / performance.now 由同一时钟驱动，
 *   同步执行期间不前进；
 * - `profile` / `limits`：决定环境源码与资源边界。
 *
 * 同一个 `profile + seed + clock + limits` 产生相同的
 * `configHash` / `environmentHash`；同一程序重复执行的指纹必须一致。
 *
 * @param {{
 *   runtime?: "quickjs" | "vm",
 *   profile?: string,
 *   seed?: number | string,
 *   clock?: { mode?: string, startEpochMs?: number, performanceOriginMs?: number },
 *   limits?: object,
 *   shims?: string[],
 *   overrides?: object,
 *   locale?: string,
 * }} [options]
 * @returns {Promise<{
 *   runtime: string,
 *   isolation: string,
 *   profile: string,
 *   seed: number,
 *   configHash: string,
 *   environmentHash: string,
 *   evaluate(code: string, evalOptions?: object): object,
 *   fingerprint(code: string, evalOptions?: object): string,
 *   advance(ms: number): number,
 *   now(): number,
 *   dispose(): Promise<void>,
 * }>}
 */
export async function createClosedRuntime(options = {}) {
  const seal = normalizeSeal(options);
  const sandbox = await createSandbox(seal);

  if (sandbox.config?.random?.deterministic !== true) {
    await sandbox.dispose();
    throw new Error("closed runtime requires deterministic Math.random");
  }

  if (sandbox.config?.clock?.mode !== "virtual") {
    await sandbox.dispose();
    throw new Error("closed runtime requires clock.mode = 'virtual'");
  }

  if (sandbox.limits.settleMicrotasks === 0) {
    await sandbox.dispose();
    throw new Error("closed runtime requires settleMicrotasks > 0");
  }

  const baselineProbe = sandbox.evaluate("Object.keys(globalThis)");

  const baselineNames =
    baselineProbe.ok && Array.isArray(baselineProbe.value)
      ? baselineProbe.value
      : null;

  // 引导期安装状态快照，然后立刻取走函数句柄并从 globalThis 删除：
  // 用户代码执行期间不应看到任何 __cj_* 钩子，也不应能读到快照源码。
  let snapshotHandle = null;

  if (baselineNames) {
    const installer = sandbox.evaluate(buildSnapshotInstaller(baselineNames));

    if (installer && installer.ok) {
      snapshotHandle = sandbox.captureGlobal("__cj_snapshot");
    }
  }

  /**
   * 执行一次并返回指纹与“观测是否被截断”。
   *
   * 该函数不依赖 `this`，因此 `fingerprint` / `measure` 可以被解构后直接
   * 调用。
   *
   * @param {string} code
   * @param {object} [evalOptions]
   * @returns {{ fingerprint: string, truncated: boolean, result: object, state: unknown }}
   */
  function measure(code, evalOptions = {}) {
    const result = sandbox.evaluate(code, evalOptions);

    // 有界排空虚拟定时器：在 maxTimerHorizonMs 窗口内跳到每个到期时刻，
    // 每次 guest 调用最多执行 maxTimerCallbacks 个回调。每轮之间结算微任务，
    // 因为回调可能通过 Promise 继续安排定时器；轮次由 maxTimerDrainRounds 限制。
    const drainDeadline = sandbox.now() + sandbox.limits.maxTimerHorizonMs;
    const settleResults = [];
    let drainedFired = 0;
    let drainRounds = 0;
    let drainTruncated = false;
    let drainAsyncError = null;

    while (true) {
      if (drainRounds >= sandbox.limits.maxTimerDrainRounds) {
        // 轮次预算耗尽时仍有回调在运行：无法证明其余队列已被观测。
        drainTruncated = true;
        break;
      }

      drainRounds++;
      const remainingHorizon = Math.max(0, drainDeadline - sandbox.now());

      const remainingBudget = Math.max(
        0,
        sandbox.limits.maxTimerCallbacks - drainedFired
      );

      const report = sandbox.drain(remainingHorizon, remainingBudget);
      drainedFired += report.fired;

      if (report.truncated) {
        drainTruncated = true;
      }

      drainAsyncError ??= sandbox.takeAsyncError();

      // 结算该轮回调遗留的微任务；它们可能安排新的定时器。
      const settled = sandbox.evaluate("0");
      settleResults.push(settled);
      drainAsyncError ??= settled.asyncError ?? sandbox.takeAsyncError();

      if (report.fired === 0) {
        break;
      }
    }

    const settleResult = settleResults.at(-1) ?? null;

    const settleTruncated = settleResults.some(
      (part) => part.truncated || part.timedOut
    );

    const stateResult = snapshotHandle
      ? sandbox.invokeCaptured(snapshotHandle)
      : null;

    const stateAsyncError = sandbox.takeAsyncError() ?? stateResult?.asyncError;
    const stateUnavailable = !stateResult || !stateResult.ok;
    const state = stateResult?.ok ? stateResult.value : null;
    const stateTruncated = Boolean(stateResult && stateResult.truncated);

    // 有界排空后仍 pending 的定时器（超出窗口 / 预算，或 interval 仍未到界）
    // 其后续行为未被观测，必须标记为截断，否则差异会被静默判为等价。
    // setImmediate 以 delay=0 调度，会被排空，因此不在此列。
    const timerUnsettled =
      Number(state?.timer?.pendingDelayed) > 0 ||
      Number(state?.timer?.pendingIntervals) > 0 ||
      Number(state?.timer?.pendingFrames) > 0 ||
      Number(state?.timer?.pendingIdleCallbacks) > 0;

    const parts = [result, ...settleResults, stateResult].filter(Boolean);

    const asyncError =
      drainAsyncError ??
      result.asyncError ??
      settleResult?.asyncError ??
      stateAsyncError ??
      null;

    const logs = parts.flatMap((part) => part.logs ?? []);

    const droppedLogs = parts.reduce(
      (sum, part) => sum + (part.droppedLogs ?? 0),
      0
    );

    const logTruncated =
      droppedLogs > 0 || logs.some((entry) => String(entry.text).endsWith("…"));

    return {
      fingerprint: fingerprintResult(
        { ...result, logs, droppedLogs, asyncError },
        state
      ),
      truncated:
        Boolean(result.truncated) ||
        Boolean(result.timedOut) ||
        settleTruncated ||
        stateUnavailable ||
        Boolean(stateResult?.timedOut) ||
        stateTruncated ||
        drainTruncated ||
        timerUnsettled ||
        isInterruptedError(asyncError) ||
        logTruncated,
      result: { ...result, logs, droppedLogs, asyncError },
      state,
    };
  }

  return {
    runtime: sandbox.runtime,
    isolation: sandbox.isolation,
    profile: seal.profile,
    seed: seal.seed,
    configHash: sandbox.configHash,
    environmentHash: sandbox.environmentHash,
    snapshotCaptured: Boolean(snapshotHandle),

    evaluate(code, evalOptions = {}) {
      return sandbox.evaluate(code, evalOptions);
    },

    /**
     * 执行一次并返回稳定指纹。
     *
     * 指纹包含执行结果与执行后的可观察状态（新增全局、storage、location、
     * cookie、window.name）。运行时是有状态的：需要独立样本时请创建新的
     * closed runtime（`replayProgram()` 会这样做）。
     *
     * @param {string} code
     * @param {object} [evalOptions]
     * @returns {string}
     */
    fingerprint(code, evalOptions = {}) {
      return measure(code, evalOptions).fingerprint;
    },

    measure,

    advance(ms) {
      return sandbox.advance(ms);
    },

    now() {
      return sandbox.now();
    },

    async dispose() {
      return sandbox.dispose();
    },
  };
}

/**
 * 把一次执行结果与执行后状态转成可比较的稳定指纹。
 *
 * 排除 `durationMs` / `sourceHash` 等必然不同的字段；其余观测面
 * （完成值、异常、日志、超时、截断、状态快照）全部进入 SHA-256。
 *
 * @param {object} result `sandbox.evaluate()` 的返回值
 * @param {unknown} [state] 执行后状态快照
 * @returns {string}
 */
export function fingerprintResult(result, state = null) {
  return hashJson({
    ok: Boolean(result.ok),
    value: describeObservable(result.value),
    error: result.error
      ? {
          name: result.error.name ?? "Error",
          message: result.error.message ?? "",
          code: result.error.code ?? null,
        }
      : null,
    asyncError: result.asyncError
      ? {
          name: result.asyncError.name ?? "Error",
          message: result.asyncError.message ?? "",
          code: result.asyncError.code ?? null,
        }
      : null,
    logs: Array.isArray(result.logs) ? result.logs : [],
    droppedLogs: result.droppedLogs ?? 0,
    timedOut: Boolean(result.timedOut),
    truncated: Boolean(result.truncated) || Boolean(result.timedOut),
    state: state == null ? null : describeObservable(state),
  });
}

/** 计算源码哈希，供审计绑定。 */
export function sourceHash(code) {
  return sha256(code);
}

/**
 * 判断异步结算异常是否为引擎中断（超时）。
 *
 * 定时器回调 / 微任务中的超时不会出现在 `result.timedOut`，而是以
 * `InternalError: interrupted` 的形式成为异步异常。此类观测已被截断，
 * 必须让等价验证走 inconclusive。
 *
 * @param {{ name?: string, message?: string } | null} error
 * @returns {boolean}
 */
function isInterruptedError(error) {
  if (!error) {
    return false;
  }

  return (
    /interrupt/i.test(String(error.name ?? "")) ||
    /interrupt/i.test(String(error.message ?? ""))
  );
}

function normalizeSeal(options) {
  const randomOverride = options.overrides?.random;

  if (
    randomOverride &&
    Object.hasOwn(randomOverride, "deterministic") &&
    randomOverride.deterministic !== true
  ) {
    throw new Error("closed runtime requires deterministic Math.random");
  }

  if (
    options.overrides?.clock?.mode !== undefined &&
    options.overrides.clock.mode !== "virtual"
  ) {
    throw new Error("closed runtime requires clock.mode = 'virtual'");
  }

  const clock = { mode: "virtual", ...options.clock };

  if (clock.mode !== "virtual") {
    throw new Error("closed runtime requires clock.mode = 'virtual'");
  }

  return {
    runtime: options.runtime ?? DEFAULT_SEAL.runtime,
    profile: options.profile ?? DEFAULT_SEAL.profile,
    seed: options.seed ?? DEFAULT_SEAL.seed,
    clock,
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    ...(options.shims === undefined ? {} : { shims: options.shims }),
    ...(options.overrides === undefined
      ? {}
      : { overrides: options.overrides }),
    ...(options.locale === undefined ? {} : { locale: options.locale }),
  };
}
