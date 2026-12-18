import type { JSValueHandle } from "quickjs-wasi";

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

/** 仅在记录未处理异步错误时创建 Promise 租约的惰性工厂。 */
export type QuickJSPromiseLeaseFactory = () => QuickJSPromiseLease | null;

/** 待处理异步错误描述及其可选的 Promise 租约。 */
export interface QuickJSPendingAsyncError {
  readonly description: ThrownDescription;
  readonly promise: QuickJSPromiseLease | null;
}

/**
 * 待处理异步错误队列上限（与 VM 异步错误上限一致）。
 * 超限时保留队列中的首个可见错误并强制硬截断，不再持有新的 Promise 租约。
 */
export const MAX_PENDING_ASYNC_ERRORS = 100;

/** QuickJS 运行时中异步结算相关的可变状态。 */
export interface QuickJSAsyncState {
  disposed: boolean;
  settleTruncated: boolean;
  asyncTruncated: boolean;
  asyncError: ThrownDescription | null;
  pendingErrors: QuickJSPendingAsyncError[];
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

function releasePendingErrors(state: QuickJSAsyncState) {
  const pending = state.pendingErrors.splice(0);
  for (const entry of pending) {
    releasePromiseLease(entry.promise);
  }
}

function syncVisibleAsyncError(state: QuickJSAsyncState) {
  state.asyncError = state.pendingErrors[0]?.description ?? null;
}

/**
 * 记录一次 guest 异步错误；多个待处理错误或描述截断升级为硬截断。
 *
 * 每个待处理拒绝最多持有一个 `retainPromise` 租约；仅在队列未满且身份
 * 尚未登记时调用。返回 `null` 表示身份不可用或无法持有 `dup()` 引用，
 * 此时错误保留但后续 `isHandled=true` 不会清除它（失败关闭）。
 * 队列按到达顺序保存：首个待处理错误保持可见，处理后可提升下一个待处理错误。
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
  if (state.pendingErrors.length >= MAX_PENDING_ASYNC_ERRORS) {
    state.settleTruncated = true;
    state.asyncTruncated = false;
    return;
  }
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
  if (
    lease &&
    state.pendingErrors.some(
      (entry) =>
        entry.promise !== null && entry.promise.identity === lease.identity
    )
  ) {
    releasePromiseLease(lease);
    return;
  }
  const hadPending = state.pendingErrors.length > 0;
  state.pendingErrors.push({
    description: bounded.description,
    promise: lease,
  });
  if (hadPending || bounded.truncated || described?.truncated) {
    state.settleTruncated = true;
    state.asyncTruncated = false;
  } else {
    state.asyncTruncated = true;
  }
  syncVisibleAsyncError(state);
}

/**
 * QuickJS 会在 rejection 刚创建、尚未挂接 handler 时先报告一次
 * `isHandled=false`，随后挂接 handler 时再以 `isHandled=true` 回调。
 * 后一次回调说明该 rejection 已被 guest 处理，不应继续保留为截断标志。
 *
 * 只按 Promise 身份匹配并移除对应待处理项；身份不可用或属于另一个
 * Promise 时保留原错误。首个待处理错误被移除后提升下一个待处理错误。
 * 错误描述仅用于诊断，不参与归因。
 */
export function clearHandledQuickJSAsyncError(
  state: QuickJSAsyncState,
  promiseIdentity: number | null
) {
  if (
    state.disposed ||
    promiseIdentity === null ||
    !Number.isSafeInteger(promiseIdentity) ||
    promiseIdentity <= 0
  ) {
    return;
  }

  const index = state.pendingErrors.findIndex(
    (entry) =>
      entry.promise !== null && entry.promise.identity === promiseIdentity
  );
  if (index < 0) {
    return;
  }

  const [removed] = state.pendingErrors.splice(index, 1);
  if (removed) {
    releasePromiseLease(removed.promise);
  }
  state.asyncTruncated = false;
  syncVisibleAsyncError(state);
}

/** 取出并清空当前待报告的异步错误与截断标志。 */
export function takeQuickJSOutcomeAsyncState(state: QuickJSAsyncState) {
  const asyncState = {
    asyncError: state.asyncError,
    asyncTruncated: state.asyncTruncated,
    settleTruncated: state.settleTruncated,
  };

  releasePendingErrors(state);
  state.asyncError = null;
  state.asyncTruncated = false;
  state.settleTruncated = false;

  return asyncState;
}

/** 取走当前异步错误并释放全部待处理 Promise 引用。 */
export function takeQuickJSAsyncError(state: QuickJSAsyncState) {
  const error = state.asyncError;
  releasePendingErrors(state);
  state.asyncError = null;
  return error;
}

/** 清空异步错误状态并释放全部待处理 Promise 引用（重置 / 初始化失败 / 销毁）。 */
export function clearQuickJSAsyncState(state: QuickJSAsyncState) {
  releasePendingErrors(state);
  state.asyncError = null;
  state.asyncTruncated = false;
  state.settleTruncated = false;
}

function disposePromiseHandle(handle: JSValueHandle) {
  if (handle.disposed) {
    return;
  }
  try {
    handle.dispose();
  } catch (error) {
    void error;
  }
}

/** 读取 QuickJS Promise 句柄的堆身份；不可用或非堆对象时返回 null。 */
export function readQuickJSPromiseIdentity(promise: JSValueHandle) {
  try {
    if (promise.disposed) {
      return null;
    }
    const identity = promise.identity;
    return Number.isSafeInteger(identity) && identity > 0 ? identity : null;
  } catch (error) {
    void error;
    return null;
  }
}

/**
 * 为待处理 rejection 持有受控的 `dup()` 引用，防止 Promise 值释放后
 * 其堆身份被其他对象复用。身份不可用或复制失败时返回 null（失败关闭）。
 */
export function retainQuickJSPromise(promise: JSValueHandle) {
  const identity = readQuickJSPromiseIdentity(promise);
  if (identity === null) {
    return null;
  }
  let duplicate: JSValueHandle;
  try {
    duplicate = promise.dup();
  } catch (error) {
    void error;
    return null;
  }
  if (readQuickJSPromiseIdentity(duplicate) !== identity) {
    disposePromiseHandle(duplicate);
    return null;
  }
  return {
    identity,
    release: () => {
      disposePromiseHandle(duplicate);
    },
  };
}
