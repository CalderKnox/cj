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

  try {
    return await run(sandbox);
  } finally {
    await sandbox.dispose();
  }
}

const isDecodedRecord = (value: DecodedValue): value is DecodedRecord =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Date) &&
  !(value instanceof RegExp) &&
  !(value instanceof Map) &&
  !(value instanceof Set) &&
  !ArrayBuffer.isView(value);

/** Read a decoded object returned by the fixture sandbox. */
export const recordOf: (value: DecodedValue) => DecodedRecord = (value) => {
  if (!isDecodedRecord(value)) {
    throw new TypeError("expected a decoded record");
  }

  return value;
};
