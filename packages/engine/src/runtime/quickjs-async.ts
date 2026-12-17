import type { RuntimeLimits } from "./limits.js";
import { boundThrownDescription } from "./result.js";
import type { ThrownDescription } from "./result.js";

/** 异步错误描述（含是否已截断）。 */
export interface DescribedThrown extends ThrownDescription {
  readonly truncated?: boolean;
}

/** QuickJS 运行时中异步结算相关的可变状态。 */
export interface QuickJSAsyncState {
  disposed: boolean;
  settleTruncated: boolean;
  asyncTruncated: boolean;
  asyncError: ThrownDescription | null;
}

/** 记录一次 guest 异步错误；已有未处理错误或描述截断时升级为硬截断。 */
export function recordQuickJSAsyncError(
  state: QuickJSAsyncState,
  limits: RuntimeLimits,
  described: DescribedThrown | null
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
}

/**
 * QuickJS 会在 rejection 刚创建、尚未挂接 handler 时先报告一次
 * `isHandled=false`，随后挂接 handler 时再以 `isHandled=true` 回调。
 * 后一次回调说明该 rejection 已被 guest 处理，不应继续保留为截断标志。
 */
export function clearHandledQuickJSAsyncError(
  state: QuickJSAsyncState,
  limits: RuntimeLimits,
  described: DescribedThrown | null
) {
  const current = state.asyncError;

  if (state.disposed || !current) {
    return;
  }

  const bounded = boundThrownDescription(
    described ?? { name: "Error", message: "", code: null },
    limits.maxStringLength
  );
  const handled = bounded.description;

  if (
    current.name === handled.name &&
    current.message === handled.message &&
    (current.code ?? null) === (handled.code ?? null)
  ) {
    state.asyncError = null;
    state.asyncTruncated = false;
  }
}

/** 取出并清空当前待报告的异步错误与截断标志。 */
export function takeQuickJSOutcomeAsyncState(state: QuickJSAsyncState) {
  const asyncState = {
    asyncError: state.asyncError,
    asyncTruncated: state.asyncTruncated,
    settleTruncated: state.settleTruncated,
  };

  state.asyncError = null;
  state.asyncTruncated = false;
  state.settleTruncated = false;

  return asyncState;
}
