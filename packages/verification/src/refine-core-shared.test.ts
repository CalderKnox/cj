import {
  CjError,
  sanitizeJsonValue,
  sanitizeText,
  stableJsonStringify,
} from "@cj/core/errors.js";
import {
  SCHEMA_VERSION_REGISTRY,
  assertDocumentSchemaVersion,
  checkSchemaVersion,
} from "@cj/core/schema-versions.js";
import { describe, expect, it } from "vitest";

function expectDomainError(run: () => void) {
  try {
    run();
  } catch (error) {
    if (error instanceof CjError) {
      return error;
    }

    throw new Error(`expected CjError, received ${String(error)}`, {
      cause: error,
    });
  }

  throw new Error("expected a domain error");
}

describe("sanitize resource limits", () => {
  it("falls back to default bounds for invalid or non-finite limits", () => {
    const long = "a".repeat(5000);
    const expectedText = `${"a".repeat(4096)}...[truncated]`;
    const expectedString = `${"a".repeat(1024)}...[truncated]`;

    for (const maxLength of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      expect(sanitizeText(long, { maxLength })).toBe(expectedText);
    }

    for (const maxStringLength of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -1,
      1.5,
    ]) {
      expect(sanitizeJsonValue(long, { maxStringLength })).toBe(expectedString);
    }
  });

  it("keeps valid custom limits and default depth and node bounds", () => {
    const long = "a".repeat(5000);

    expect(sanitizeText(long, { maxLength: 10 })).toBe(
      `${"a".repeat(10)}...[truncated]`
    );
    expect(sanitizeJsonValue(long, { maxStringLength: 5 })).toBe(
      "aaaaa...[truncated]"
    );
    expect(sanitizeJsonValue({ a: 1, b: 2, c: 3 }, { maxNodes: 2 })).toEqual({
      a: 1,
      b: "[Truncated]",
      c: "[Truncated]",
    });

    const deep = {
      l1: {
        l2: { l3: { l4: { l5: { l6: { l7: { l8: { l9: { leaf: 1 } } } } } } } },
      },
    };
    const baselineDepth = sanitizeJsonValue(deep);

    expect(JSON.stringify(baselineDepth)).toContain("[Truncated]");

    for (const maxDepth of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      expect(sanitizeJsonValue(deep, { maxDepth })).toEqual(baselineDepth);
    }

    const wide: Record<string, number> = {};

    for (let index = 0; index < 2100; index += 1) {
      wide[`k${index}`] = index;
    }

    const baselineNodes = sanitizeJsonValue(wide);

    expect(JSON.stringify(baselineNodes)).toContain("[Truncated]");

    for (const maxNodes of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      expect(sanitizeJsonValue(wide, { maxNodes })).toEqual(baselineNodes);
    }
  });
});

describe("secret redaction hardening", () => {
  it("redacts quoted JSON-style, escaped and scheme-prefixed secret values", () => {
    expect(sanitizeText('{"password":"hunter2"}')).toBe(
      '{"password":"[REDACTED]"}'
    );
    expect(sanitizeText("'api_key': 'sk-live-123'")).toBe(
      "'api_key': '[REDACTED]'"
    );
    expect(sanitizeText('token="a\\"b"')).toBe('token="[REDACTED]"');
    expect(sanitizeText("authorization: Basic dXNlcjpwYXNz")).toBe(
      "authorization: [REDACTED]"
    );
    expect(sanitizeText('{"authorization":"Bearer abc.def"}')).toBe(
      '{"authorization":"[REDACTED]"}'
    );
    expect(sanitizeText("Bearer xyz, token=abc")).toBe(
      "Bearer [REDACTED], token=[REDACTED]"
    );
  });

  it("keeps non-sensitive keys unchanged and redaction idempotent", () => {
    const plain = "keyboard: value; mode: clean";

    expect(sanitizeText(plain)).toBe(plain);
    expect(sanitizeText('{"token": {"x":1}}')).toBe('{"token": {"x":1}}');
    expect(sanitizeText("token=abc", { redact: false })).toBe("token=abc");

    const once = sanitizeText('{"password":"hunter2"} token=abc');

    expect(sanitizeText(once)).toBe(once);
  });
});

describe("stable JSON serialization hardening", () => {
  it("emits valid JSON for sparse arrays without invoking accessors", () => {
    const sparse: unknown[] = [1];

    sparse.length = 3;
    sparse[2] = 3;

    const serializedSparse = stableJsonStringify(sparse);

    expect(serializedSparse).toBe("[1,null,3]");
    expect(() => JSON.parse(serializedSparse)).not.toThrow();

    let accessed = false;
    const withAccessor: unknown[] = [1];

    Object.defineProperty(withAccessor, "1", {
      enumerable: true,
      get() {
        accessed = true;

        return 2;
      },
    });
    withAccessor.length = 2;

    expect(stableJsonStringify(withAccessor)).toBe("[1,null]");
    expect(accessed).toBe(false);
  });

  it("terminates on cycles and preserves shared non-cyclic references", () => {
    const circular = { name: "x" };

    Object.defineProperty(circular, "self", {
      enumerable: true,
      value: circular,
    });

    expect(stableJsonStringify(circular)).toBe(
      '{"name":"x","self":"[Circular]"}'
    );

    const shared = { value: 1 };

    expect(stableJsonStringify({ a: shared, b: shared })).toBe(
      '{"a":{"value":1},"b":{"value":1}}'
    );
  });

  it("degrades non-JSON primitives without throwing", () => {
    expect(stableJsonStringify(1n)).toBe('"[Unsupported]"');
    expect(stableJsonStringify({ amount: 1n })).toBe(
      '{"amount":"[Unsupported]"}'
    );
    expect(stableJsonStringify(undefined)).toBe("null");
  });
});

describe("schema version validation hardening", () => {
  it("rejects wrong-typed versions as invalid instead of unsupported", () => {
    expect(checkSchemaVersion("vv.api-baseline", "1")).toMatchObject({
      ok: false,
      code: "CJ_SCHEMA_VERSION_INVALID",
      expected: 1,
      actual: "1",
    });
    expect(checkSchemaVersion("vv.worktree-digest", 1)).toMatchObject({
      ok: false,
      code: "CJ_SCHEMA_VERSION_INVALID",
      expected: "cj-worktree-v2",
      actual: 1,
    });
    expect(checkSchemaVersion("vv.api-baseline", 1).ok).toBe(true);
    expect(checkSchemaVersion("vv.worktree-digest", "cj-worktree-v2").ok).toBe(
      true
    );
  });

  it("freezes registry entries and accepted version arrays", () => {
    const entry = SCHEMA_VERSION_REGISTRY["vv.api-baseline"];

    expect(Object.isFrozen(entry)).toBe(true);
    expect(Object.isFrozen(entry.supported)).toBe(true);
    expect(Object.isFrozen(entry.sources)).toBe(true);
    expect(Reflect.set(entry.supported, "0", 2)).toBe(false);
    expect(entry.supported[0]).toBe(1);
    expect(checkSchemaVersion("vv.api-baseline", 2).ok).toBe(false);
  });

  it("rejects non-object documents instead of migrating them", () => {
    for (const document of [null, undefined, [], "text", 1, true]) {
      const error = expectDomainError(() =>
        assertDocumentSchemaVersion("analysis.dynamic", document)
      );

      expect(error.code).toBe("CJ_SCHEMA_VERSION_INVALID");
    }

    expect(assertDocumentSchemaVersion("analysis.dynamic", {})).toBe(1);
    expect(assertDocumentSchemaVersion("analysis.trace", {})).toBe(1);
  });

  it("fails closed when reading a document version throws", () => {
    const hostile = Object.defineProperty({}, "schemaVersion", {
      enumerable: true,
      get() {
        throw new Error("getter boom");
      },
    });
    const error = expectDomainError(() =>
      assertDocumentSchemaVersion("vv.api-baseline", hostile)
    );

    expect(error.code).toBe("CJ_SCHEMA_VERSION_INVALID");
    expect(error.details).toEqual({
      kind: "vv.api-baseline",
      field: "schemaVersion",
      expected: 1,
    });
  });

  it("reports unknown kinds before document validation", () => {
    const error = expectDomainError(() =>
      assertDocumentSchemaVersion("no.such.kind", "not-an-object")
    );

    expect(error.code).toBe("CJ_SCHEMA_KIND_UNKNOWN");
  });
});
