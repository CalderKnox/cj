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
  let captured: Set<string> | null = null;

  try {
    if (!context || typeof context !== "object" || Array.isArray(context)) {
      return invalidateAllBindings(state);
    }

    const raw = Reflect.get(context, "capturedKeys");

    if (raw !== undefined) {
      captured = capturedKeySet(raw);

      if (!captured) {
        return invalidateAllBindings(state);
      }
    }
  } catch {
    return invalidateAllBindings(state);
  }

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

function invalidateAllBindings(state: AbstractState) {
  const out = cloneState(state);

  for (const key of out.keys()) {
    if (typeof key === "string") {
      out.set(key, UNKNOWN);
    }
  }

  return out;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary validation accepts untrusted contexts
function isSetLike(value: unknown) {
  if (value instanceof Set) {
    return true;
  }

  return (
    typeof value === "object" &&
    value !== null &&
    Object.prototype.toString.call(value) === "[object Set]" &&
    typeof Reflect.get(value, "has") === "function" &&
    typeof Reflect.get(value, Symbol.iterator) === "function"
  );
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary validation accepts untrusted contexts
function capturedKeySet(value: unknown) {
  if (!isSetLike(value)) {
    return null;
  }

  const keys = new Set<string>();

  try {
    // SAFETY: isSetLike() verified a callable iterator on a Set-like value.
    const iterable = value as Iterable<unknown>;

    for (const key of iterable) {
      if (typeof key !== "string") {
        return null;
      }

      keys.add(key);
    }
  } catch {
    return null;
  }

  return keys;
}
