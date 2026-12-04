import { cloneState } from "./abstract-state.js";
import { UNKNOWN } from "./lattice.js";

/** 调用之后作废可能被闭包 / 未知代码改写的绑定（健全性要求）。 */
export function invalidateCapturedAndGlobals(state, context) {
  const captured = context.capturedKeys;
  let out = null;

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
