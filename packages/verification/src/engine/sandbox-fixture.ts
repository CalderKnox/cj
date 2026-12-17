import { types } from "node:util";

import { createSandbox } from "@cj/engine";
import type {
  DecodedRecord,
  DecodedValue,
} from "@cj/engine/runtime/serialize.js";

type Sandbox = Awaited<ReturnType<typeof createSandbox>>;

/** Run one fixture in a fresh sandbox and release it even if an assertion fails. */
export async function withSandbox<T>(
  options: Parameters<typeof createSandbox>[0],
  run: (sandbox: Sandbox) => T | Promise<T>
) {
  const sandbox = await createSandbox(options);

  return runWithSandbox(sandbox, run);
}

/** Run a fixture against an existing sandbox and preserve both run and dispose failures. */
export async function runWithSandbox<
  S extends { dispose: () => Promise<void> | void },
  T,
>(sandbox: S, run: (sandbox: S) => T | Promise<T>) {
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };

  try {
    outcome = { ok: true, value: await run(sandbox) };
  } catch (error) {
    outcome = { ok: false, error };
  }

  let disposeFailed = false;
  let disposeError: unknown;

  try {
    await sandbox.dispose();
  } catch (error) {
    disposeFailed = true;
    disposeError = error;
  }

  if (!outcome.ok) {
    throw disposeFailed
      ? combineErrors(outcome.error, disposeError)
      : outcome.error;
  }

  if (disposeFailed) {
    throw disposeError;
  }

  return outcome.value;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- thrown values are arbitrary
function combineErrors(primary: unknown, secondary: unknown) {
  if (
    (primary instanceof Error || types.isNativeError(primary)) &&
    primary.cause === undefined
  ) {
    try {
      Object.defineProperty(primary, "cause", {
        value: secondary,
        configurable: true,
        writable: true,
      });

      return primary;
    } catch {
      // Fall through to AggregateError when the original error is frozen.
    }
  }

  let message = "fixture execution failed";

  if (primary instanceof Error || types.isNativeError(primary)) {
    message = primary.message;
  } else {
    try {
      message = String(primary);
    } catch {
      message = "fixture execution failed";
    }
  }

  return new AggregateError(
    [primary, secondary],
    `${message} (sandbox dispose also failed)`,
    { cause: primary }
  );
}

const isDecodedRecord = (value: DecodedValue): value is DecodedRecord =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !types.isDate(value) &&
  !types.isRegExp(value) &&
  !types.isMap(value) &&
  !types.isSet(value) &&
  !types.isWeakMap(value) &&
  !types.isWeakSet(value) &&
  !types.isArrayBufferView(value) &&
  !types.isAnyArrayBuffer(value) &&
  !types.isNativeError(value) &&
  !types.isPromise(value) &&
  !types.isProxy(value) &&
  !types.isBoxedPrimitive(value);

/** Read a decoded object returned by the fixture sandbox. */
export const recordOf: (value: DecodedValue) => DecodedRecord = (value) => {
  if (!isDecodedRecord(value)) {
    throw new TypeError("expected a decoded record");
  }

  return value;
};
