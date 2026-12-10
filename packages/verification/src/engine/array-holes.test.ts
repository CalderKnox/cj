import {
  createSandbox,
  decodeValue,
  describeObservable,
  fingerprintResult,
} from "@cj/engine";
import type { DecodedValue } from "@cj/engine/runtime/serialize.js";
import { describe, expect, it } from "vitest";

const LIMITS = { timeoutMs: 1000, maxResultDepth: 8, maxResultEntries: 50 };
const RUNTIMES = ["quickjs", "vm"] as const;

const asArray: (value: DecodedValue) => DecodedValue[] = (value) => {
  if (!Array.isArray(value)) {
    throw new TypeError("expected decoded value to be an array");
  }

  return value;
};

const taggedType: (value: DecodedValue | undefined) => DecodedValue = (
  value
) => {
  if (typeof value !== "object" || value === null || !("$type" in value)) {
    throw new TypeError("expected a tagged decoded value");
  }

  return value.$type;
};

describe("array hole observation", () => {
  it("decodes a hole node as a real hole, not undefined", () => {
    const value = asArray(
      decodeValue({
        type: "array",
        items: [{ type: "hole" }, { type: "number", value: 1 }],
        truncated: false,
      })
    );

    expect(Array.isArray(value)).toBe(true);
    expect(value).toHaveLength(2);
    expect(0 in value).toBe(false);
    expect(1 in value).toBe(true);
    expect(value[1]).toBe(1);
    expect(describeObservable(value)).toBe("[[hole],1]");
  });

  it("keeps an explicit undefined distinct from a hole", () => {
    const value = asArray(
      decodeValue({
        type: "array",
        items: [{ type: "undefined" }, { type: "number", value: 1 }],
        truncated: false,
      })
    );

    expect(value).toHaveLength(2);
    expect(0 in value).toBe(true);
    expect(value[0]).toBeUndefined();
    expect(describeObservable(value)).toBe("[undefined,1]");
  });

  it("preserves a trailing hole", () => {
    const value = asArray(
      decodeValue({
        type: "array",
        items: [{ type: "number", value: 1 }, { type: "hole" }],
        truncated: false,
      })
    );

    expect(value).toHaveLength(2);
    expect(0 in value).toBe(true);
    expect(1 in value).toBe(false);
    expect(describeObservable(value)).toBe("[1,[hole]]");
  });

  it("leaves dense arrays unchanged", () => {
    const value = asArray(
      decodeValue({
        type: "array",
        items: [
          { type: "number", value: 1 },
          { type: "undefined" },
          { type: "number", value: 2 },
        ],
        truncated: false,
      })
    );

    expect(value).toEqual([1, undefined, 2]);
    expect(describeObservable(value)).toBe("[1,undefined,2]");
  });

  for (const runtime of RUNTIMES) {
    describe(runtime, () => {
      it("distinguishes [, 1] from [undefined, 1]", async () => {
        const sandbox = await createSandbox({ runtime, limits: LIMITS });

        try {
          const hole = sandbox.evaluate("[, 1]");
          const explicit = sandbox.evaluate("[undefined, 1]");

          expect(hole.ok).toBe(true);
          expect(explicit.ok).toBe(true);

          const holeValue = asArray(hole.value);
          const explicitValue = asArray(explicit.value);

          expect(holeValue).toHaveLength(2);
          expect(0 in holeValue).toBe(false);
          expect(holeValue[0]).toBeUndefined();

          expect(explicitValue).toHaveLength(2);
          expect(0 in explicitValue).toBe(true);
          expect(explicitValue[0]).toBeUndefined();

          expect(describeObservable(holeValue)).toBe("[[hole],1]");
          expect(describeObservable(explicitValue)).toBe("[undefined,1]");
          expect(fingerprintResult(hole)).not.toBe(fingerprintResult(explicit));
        } finally {
          await sandbox.dispose();
        }
      });

      it("preserves all holes in new Array(3)", async () => {
        const sandbox = await createSandbox({ runtime, limits: LIMITS });

        try {
          const result = sandbox.evaluate("new Array(3)");

          expect(result.ok).toBe(true);
          const resultValue = asArray(result.value);

          expect(resultValue).toHaveLength(3);
          expect(Object.keys(resultValue)).toEqual([]);
          expect(0 in resultValue).toBe(false);
          expect(1 in resultValue).toBe(false);
          expect(2 in resultValue).toBe(false);
          expect(describeObservable(resultValue)).toBe(
            "[[hole],[hole],[hole]]"
          );
        } finally {
          await sandbox.dispose();
        }
      });

      it("preserves holes in a sparse dispatch table", async () => {
        const sandbox = await createSandbox({ runtime, limits: LIMITS });

        try {
          const result = sandbox.evaluate(
            "var table = []; table[0] = function () { return 0; }; table[2] = function () { return 2; }; table;"
          );

          expect(result.ok).toBe(true);
          const resultValue = asArray(result.value);

          expect(resultValue).toHaveLength(3);
          expect(0 in resultValue).toBe(true);
          expect(1 in resultValue).toBe(false);
          expect(2 in resultValue).toBe(true);
          expect(resultValue[1]).toBeUndefined();
          expect(taggedType(resultValue[2])).toBe("function");
          expect(describeObservable(resultValue)).toContain("[hole]");
        } finally {
          await sandbox.dispose();
        }
      });

      it("preserves holes created by deleting an element", async () => {
        const sandbox = await createSandbox({ runtime, limits: LIMITS });

        try {
          const result = sandbox.evaluate("var a = [1, 2, 3]; delete a[1]; a;");

          expect(result.ok).toBe(true);
          const resultValue = asArray(result.value);

          expect(1 in resultValue).toBe(false);
          expect(describeObservable(resultValue)).toBe("[1,[hole],3]");
        } finally {
          await sandbox.dispose();
        }
      });

      it("preserves a hole when the array is truncated", async () => {
        const sandbox = await createSandbox({
          runtime,
          limits: { ...LIMITS, maxResultEntries: 2 },
        });

        try {
          const result = sandbox.evaluate("[, 1, 2]");

          expect(result.ok).toBe(true);
          expect(result.truncated).toBe(true);
          const resultValue = asArray(result.value);

          expect(0 in resultValue).toBe(false);
          expect(resultValue[1]).toBe(1);
          expect(resultValue[2]).toEqual({
            $type: "truncated",
            reason: "entries",
          });
          expect(describeObservable(resultValue)).toBe(
            '[[hole],1,{"$type":"truncated","reason":"entries"}]'
          );
        } finally {
          await sandbox.dispose();
        }
      });
    });
  }
});
