import { cloneState } from "./abstract-state.js";
import type { AbstractState } from "./abstract-state.js";
import { UNKNOWN } from "./lattice.js";

/** Captured bindings invalidated after an opaque call. */
export interface CallBoundaryContext {
  capturedKeys?: ReadonlySet<string>;
}

/** 调用之后作废可能被闭包 / 未知代码改写的绑定。 */
export function invalidateCapturedAndGlobals(
  state: AbstractState,
  context: CallBoundaryContext
) {
  const captured = context.capturedKeys;
  let out: AbstractState | null = null;

  for (const key of state.keys()) {
    if (typeof key !== "string") {
      continue;
    }

    if (!captured?.has(key) && !key.startsWith("global:")) {
      continue;
    }

    if (!out) {
      out = cloneState(state);
    }

    out.set(key, UNKNOWN);
  }

  return out ?? state;
}
