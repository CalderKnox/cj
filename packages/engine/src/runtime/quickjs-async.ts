import type { RuntimeLimits } from "./limits.js";
import { boundThrownDescription } from "./result.js";
import type { ThrownDescription } from "./result.js";

/** 异步错误描述（含是否已截断）。 */
export interface DescribedThrown extends ThrownDescription {
  readonly truncated?: boolean;
}

/**
 * 待处理 rejection 的 Promise 租约。
 *
 * `identity` 是 QuickJS 句柄的底层堆身份；`release` 释放为该身份持有的
 * `dup()` 引用，避免值释放后身份被复用。
 */
export interface QuickJSPromiseLease {
  readonly identity: number;
  readonly release: () => void;
}

/** 仅在记录首个异步错误时创建 Promise 租约的惰性工厂。 */
export type QuickJSPromiseLeaseFactory = () => QuickJSPromiseLease | null;

/** QuickJS 运行时中异步结算相关的可变状态。 */
export interface QuickJSAsyncState {
  disposed: boolean;
  settleTruncated: boolean;
  asyncTruncated: boolean;
  asyncError: ThrownDescription | null;
  asyncErrorPromise: QuickJSPromiseLease | null;
}

function releasePromiseLease(lease: QuickJSPromiseLease | null) {
  if (!lease) {
    return;
  }
  try {
    lease.release();
  } catch (error) {
    void error;
  }
}

function releasePendingPromise(state: QuickJSAsyncState) {
  const lease = state.asyncErrorPromise;
  state.asyncErrorPromise = null;
  releasePromiseLease(lease);
}

/**
 * 记录一次 guest 异步错误；已有未处理错误或描述截断时升级为硬截断。
 *
 * `retainPromise` 仅在记录首个错误时调用；返回 `null` 表示身份不可用或
 * 无法持有 `dup()` 引用，此时错误保留但后续 `isHandled=true` 不会清除它
 * （失败关闭）。
 */
export function recordQuickJSAsyncError(
  state: QuickJSAsyncState,
  limits: RuntimeLimits,
  described: DescribedThrown | null,
  retainPromise?: QuickJSPromiseLeaseFactory
) {
  if (state.disposed) {
    return;
  }
  const bounded = boundThrownDescription(
    described ?? { name: "Error", message: "", code: null },
    limits.maxStringLength
  );
  if (state.asyncError) {
    state.settleTruncated = true;
    state.asyncTruncated = false;
    return;
  }
  if (bounded.truncated || described?.truncated) {
    state.settleTruncated = true;
    state.asyncTruncated = false;
  } else {
    state.asyncTruncated = true;
  }
  state.asyncError = bounded.description;
  let lease: QuickJSPromiseLease | null = null;
  if (retainPromise) {
    try {
      lease = retainPromise();
    } catch (error) {
      void error;
      lease = null;
    }
  }
  if (lease && (!Number.isSafeInteger(lease.identity) || lease.identity <= 0)) {
    releasePromiseLease(lease);
    lease = null;
  }
  releasePendingPromise(state);
  state.asyncErrorPromise = lease;
}

/**
 * QuickJS 会在 rejection 刚创建、尚未挂接 handler 时先报告一次
 * `isHandled=false`，随后挂接 handler 时再以 `isHandled=true` 回调。
 * 后一次回调说明该 rejection 已被 guest 处理，不应继续保留为截断标志。
 *
 * 只按 Promise 身份匹配；身份不可用或属于另一个 Promise 时保留原错误。
 * 错误描述仅用于诊断，不参与归因。
 */
export function clearHandledQuickJSAsyncError(
  state: QuickJSAsyncState,
  promiseIdentity: number | null
) {
  if (
    state.disposed ||
    !state.asyncError ||
    promiseIdentity === null ||
    !Number.isSafeInteger(promiseIdentity) ||
    promiseIdentity <= 0
  ) {
    return;
  }

  const lease = state.asyncErrorPromise;
  if (!lease || lease.identity !== promiseIdentity) {
    return;
  }

  releasePendingPromise(state);
  state.asyncError = null;
  state.asyncTruncated = false;
}

/** 取出并清空当前待报告的异步错误与截断标志。 */
export function takeQuickJSOutcomeAsyncState(state: QuickJSAsyncState) {
  const asyncState = {
    asyncError: state.asyncError,
    asyncTruncated: state.asyncTruncated,
    settleTruncated: state.settleTruncated,
  };

  releasePendingPromise(state);
  state.asyncError = null;
  state.asyncTruncated = false;
  state.settleTruncated = false;

  return asyncState;
}

/** 取走当前异步错误并释放待处理 Promise 引用。 */
export function takeQuickJSAsyncError(state: QuickJSAsyncState) {
  const error = state.asyncError;
  releasePendingPromise(state);
  state.asyncError = null;
  return error;
}

/** 清空异步错误状态并释放待处理 Promise 引用（重置 / 初始化失败 / 销毁）。 */
export function clearQuickJSAsyncState(state: QuickJSAsyncState) {
  releasePendingPromise(state);
  state.asyncError = null;
  state.asyncTruncated = false;
  state.settleTruncated = false;
}
