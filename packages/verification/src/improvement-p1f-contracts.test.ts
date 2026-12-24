/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type -- contract tests intentionally assert malformed inputs and parsed JSON shapes */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  CJ_ERROR_DEFINITIONS,
  CjError,
  createErrorEnvelope,
  isKnownErrorCode,
  mapErrorToStderr,
  normalizeError,
  sanitizeJsonValue,
  serializeErrorEnvelope,
  stableJsonStringify,
  toSafeJsonObject,
} from "@cj/core/errors.js";
import type { CjErrorCode } from "@cj/core/errors.js";
import {
  EVENT_SINK_SCHEMA_VERSION,
  createEventSink,
} from "@cj/core/observability.js";
import {
  SCHEMA_COMPATIBILITY_MATRIX,
  SCHEMA_VERSION_REGISTRY,
  assertDocumentSchemaVersion,
  assertSchemaVersion,
  checkSchemaVersion,
  isSchemaVersionSupported,
  knownSchemaKinds,
  schemaVersionOf,
} from "@cj/core/schema-versions.js";
import { afterEach, describe, expect, it } from "vitest";

import {
  CORPUS_FLOOR_PATH,
  checkCorpusFloor,
  loadCorpusFloor,
  refreshCorpusFloorManifest,
} from "./vv/test-lanes/corpus-floor.js";

const directories: string[] = [];

function tempDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-p1f-core-"));

  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { force: true, recursive: true });
  }
});

function catchDomainError(run: () => unknown) {
  try {
    run();
  } catch (error) {
    return error;
  }

  throw new Error("expected a domain error");
}

describe("stable domain error model", () => {
  it("registers stable codes and rejects unknown codes fail-closed", () => {
    expect(isKnownErrorCode("CJ_CLI_USAGE")).toBe(true);
    expect(isKnownErrorCode("CJ_NOT_A_REAL_CODE")).toBe(false);

    for (const [code, definition] of Object.entries(CJ_ERROR_DEFINITIONS)) {
      expect(isKnownErrorCode(code)).toBe(true);
      expect(definition.exitCode).toBe(1);
    }

    const unknownEnvelope = catchDomainError(() =>
      createErrorEnvelope("CJ_NOT_A_REAL_CODE", "boom")
    );

    expect(unknownEnvelope).toBeInstanceOf(CjError);
    expect((unknownEnvelope as CjError).code).toBe("CJ_ERROR_CODE_UNKNOWN");

    // SAFETY: deliberately invalid code exercises the runtime guard.
    const unknownError = catchDomainError(
      () => new CjError("CJ_NOT_A_REAL_CODE" as CjErrorCode, "boom")
    );

    expect(unknownError).toBeInstanceOf(CjError);
    expect((unknownError as CjError).code).toBe("CJ_ERROR_CODE_UNKNOWN");
  });

  it("redacts secrets and sorts envelope output deterministically", () => {
    const error = new CjError("CJ_CLI_USAGE", "bad token=abc", {
      details: {
        token: "secret-value",
        nested: { password: "p", safe: "ok" },
      },
      cause: new Error("Bearer xyz"),
    });
    const normalized = normalizeError(error);

    expect(normalized.code).toBe("CJ_CLI_USAGE");
    expect(normalized.exitCode).toBe(1);
    expect(normalized.message).not.toContain("abc");
    expect(normalized.message).toContain("[REDACTED]");

    const envelope = createErrorEnvelope(error.code, error.message, {
      details: error.details,
      cause: error.cause,
    });
    const line = serializeErrorEnvelope(envelope);

    expect(JSON.parse(line)).toEqual(envelope);
    expect(line).not.toContain("secret-value");
    expect(line).not.toContain("abc");
    expect(line).not.toContain("xyz");
    expect(line).toContain("[REDACTED]");
    expect(line.endsWith("\n")).toBe(true);
    expect(stableJsonStringify({ b: 1, a: { d: 2, c: 3 } })).toBe(
      '{"a":{"c":3,"d":2},"b":1}'
    );

    const text = mapErrorToStderr(new Error("token=abc"), {
      errorFormat: "text",
    });
    const json = mapErrorToStderr(new Error("token=abc"), {
      errorFormat: "json",
      fallbackCode: "CJ_CLI_INPUT_READ",
    });

    expect(text.exitCode).toBe(1);
    expect(text.output).toBe("cj: token=[REDACTED]\n");
    expect(json.exitCode).toBe(1);
    expect(JSON.parse(json.output)).toMatchObject({
      schemaVersion: 1,
      error: {
        code: "CJ_CLI_INPUT_READ",
        exitCode: 1,
      },
    });
    expect(json.output).not.toContain("abc");
  });

  it("redacts secret-shaped names and codes in error cause chains", () => {
    const named = Object.assign(new Error("outer"), {
      code: "Bearer secret-code",
      name: "token=secret-name",
    });
    const envelope = createErrorEnvelope("CJ_CLI_USAGE", "failed", {
      cause: named,
    });
    const line = serializeErrorEnvelope(envelope);

    expect(line).not.toContain("secret-name");
    expect(line).not.toContain("secret-code");
    expect(envelope.error.cause).toMatchObject({
      code: "Bearer [REDACTED]",
      message: "outer",
      name: "token=[REDACTED]",
    });

    const plainEnvelope = createErrorEnvelope("CJ_CLI_USAGE", "failed", {
      cause: {
        code: "api_key=secret-key",
        message: "token=secret-message",
        name: "password=secret-name",
      },
    });
    const plainLine = serializeErrorEnvelope(plainEnvelope);

    expect(plainLine).not.toContain("secret-key");
    expect(plainLine).not.toContain("secret-message");
    expect(plainLine).not.toContain("secret-name");
    expect(plainEnvelope.error.cause).toMatchObject({
      code: "api_key=[REDACTED]",
      message: "token=[REDACTED]",
      name: "password=[REDACTED]",
    });

    expect(
      createErrorEnvelope("CJ_CLI_USAGE", "failed", {
        cause: new Error("ordinary"),
      }).error.cause
    ).toMatchObject({ code: null, message: "ordinary", name: "Error" });
  });

  it("maps CjError causes without duplicating the CjError itself", () => {
    const withCause = new CjError("CJ_CLI_USAGE", "bad input", {
      cause: new Error("root cause"),
    });
    const mapped = mapErrorToStderr(withCause, { errorFormat: "json" });
    const parsed = JSON.parse(mapped.output) as {
      error: { cause: unknown };
    };

    expect(mapped.normalized.cause).toMatchObject({
      name: "Error",
      message: "root cause",
      code: null,
    });
    expect(mapped.envelope.error.cause).toEqual(mapped.normalized.cause);
    expect(parsed.error.cause).toEqual(mapped.envelope.error.cause);

    const withoutCause = new CjError("CJ_CLI_USAGE", "plain failure");
    const plain = mapErrorToStderr(withoutCause, { errorFormat: "json" });

    expect(plain.normalized.cause).toBeNull();
    expect(plain.envelope.error.cause).toBeNull();
    expect(plain.output).not.toContain('"name":"CjError"');

    const generic = mapErrorToStderr(new Error("ordinary"), {
      errorFormat: "json",
    });

    expect(generic.envelope.error.cause).toMatchObject({
      name: "Error",
      message: "ordinary",
    });
  });
});

describe("schema version registry and compatibility matrix", () => {
  it("pins every registered source path and accepts only the current version", () => {
    const kinds = knownSchemaKinds();

    expect(kinds).toEqual([...kinds].sort());
    expect(SCHEMA_COMPATIBILITY_MATRIX.map((row) => row.kind)).toEqual(kinds);

    for (const kind of kinds) {
      const entry = SCHEMA_VERSION_REGISTRY[kind];

      expect(entry.supported).toContain(entry.current);
      expect(entry.sources.length).toBeGreaterThan(0);

      for (const source of entry.sources) {
        expect(
          fs.existsSync(path.join(process.cwd(), source)),
          `${kind} source ${source}`
        ).toBe(true);
      }

      expect(checkSchemaVersion(kind, entry.current)).toMatchObject({
        ok: true,
        kind,
        value: entry.current,
      });

      const future =
        typeof entry.current === "number"
          ? entry.current + 1
          : `${entry.current}-next`;
      const futureResult = checkSchemaVersion(kind, future);

      expect(futureResult.ok, kind).toBe(false);

      if (!futureResult.ok) {
        expect(futureResult.code).toBe("CJ_SCHEMA_VERSION_UNSUPPORTED");
      }

      const old = typeof entry.current === "number" ? 0 : "legacy-version";
      const oldResult = checkSchemaVersion(kind, old);

      expect(oldResult.ok, kind).toBe(false);

      if (!oldResult.ok) {
        expect(oldResult.code).toBe("CJ_SCHEMA_VERSION_UNSUPPORTED");
      }
    }
  });

  it("rejects unknown kinds and malformed or missing versions", () => {
    expect(checkSchemaVersion("no.such.kind", 1)).toMatchObject({
      ok: false,
      code: "CJ_SCHEMA_KIND_UNKNOWN",
    });

    const unknown = catchDomainError(() =>
      assertSchemaVersion("no.such.kind", 1)
    );

    expect((unknown as CjError).code).toBe("CJ_SCHEMA_KIND_UNKNOWN");

    const future = catchDomainError(() =>
      assertSchemaVersion("vv.api-baseline", 2)
    );

    expect(future).toBeInstanceOf(CjError);
    expect((future as CjError).code).toBe("CJ_SCHEMA_VERSION_UNSUPPORTED");
    expect((future as CjError).details).toMatchObject({
      kind: "vv.api-baseline",
      field: "schemaVersion",
      expected: 1,
      actual: 2,
    });

    for (const malformed of [1.5, -1, Number.NaN, null, true, ""]) {
      const result = checkSchemaVersion("vv.api-baseline", malformed);

      expect(result.ok, String(malformed)).toBe(false);

      if (!result.ok) {
        expect(result.code, String(malformed)).toBe(
          "CJ_SCHEMA_VERSION_INVALID"
        );
      }
    }

    expect(isSchemaVersionSupported("vv.api-baseline", 1)).toBe(true);
    expect(isSchemaVersionSupported("vv.api-baseline", 2)).toBe(false);
    expect(isSchemaVersionSupported("vv.api-baseline", undefined)).toBe(false);
    expect(schemaVersionOf("analysis.ir.version")).toBe(2);
  });

  it("rejects old evidence and migrates only optional legacy evidence inputs", () => {
    expect(assertDocumentSchemaVersion("analysis.dynamic", {})).toBe(1);
    expect(assertDocumentSchemaVersion("analysis.trace", {})).toBe(1);

    const missing = catchDomainError(() =>
      assertDocumentSchemaVersion("vv.api-baseline", {})
    );

    expect((missing as CjError).code).toBe("CJ_SCHEMA_VERSION_INVALID");

    expect(
      assertDocumentSchemaVersion("vv.api-baseline", { schemaVersion: 1 })
    ).toBe(1);

    const legacyEvidence = catchDomainError(() =>
      assertDocumentSchemaVersion("vv.evidence-manifest", {
        schemaVersion: 0,
      })
    );

    expect((legacyEvidence as CjError).code).toBe(
      "CJ_SCHEMA_VERSION_UNSUPPORTED"
    );

    const prototypeVersion = JSON.parse(
      '{"__proto__":{"schemaVersion":1}}'
    ) as object;
    const prototypeRejected = catchDomainError(() =>
      assertDocumentSchemaVersion("vv.api-baseline", prototypeVersion)
    );

    expect((prototypeRejected as CjError).code).toBe(
      "CJ_SCHEMA_VERSION_INVALID"
    );
  });
});

describe("optional event and metrics sink", () => {
  it("is a no-op by default and emits nothing when disabled", () => {
    const sink = createEventSink();

    expect(sink.enabled).toBe(false);
    expect(() => sink.emit("cli.start", { mode: "clean" })).not.toThrow();
    expect(() => sink.emit("bad name!", {})).not.toThrow();
    expect(() => sink.emitMetric("cli.input_bytes", Number.NaN)).not.toThrow();
    expect(sink.size).toBe(0);
    expect(sink.render()).toBe("");
  });

  it("redacts fields, sorts keys and produces order-independent output", () => {
    const sink = createEventSink({ enabled: true });

    expect(sink.enabled).toBe(true);

    sink.emit("cli.start", {
      token: "secret-value",
      nested: { message: "Bearer abc", safe: true },
      mode: "deobfuscate",
    });
    sink.emitMetric("cli.input_bytes", 12, { password: "p" });

    const rendered = sink.render();
    const lines = rendered.trim().split("\n");

    expect(lines).toHaveLength(2);
    expect(lines).toEqual([...lines].sort());
    expect(rendered).not.toContain("secret-value");
    expect(rendered).not.toContain("abc");
    expect(rendered).not.toContain('"p"');
    expect(rendered).toContain("[REDACTED]");

    for (const line of lines) {
      const record = JSON.parse(line) as {
        schemaVersion: number;
        event: string;
        fields: Record<string, unknown>;
      };

      expect(record.schemaVersion).toBe(EVENT_SINK_SCHEMA_VERSION);
      expect(record.event).toBeTypeOf("string");
      expect(Object.keys(record)).toEqual(Object.keys(record).sort());
      expect(record.fields).toBeTruthy();
    }

    const reversed = createEventSink({ enabled: true });

    reversed.emitMetric("cli.input_bytes", 12, { password: "p" });
    reversed.emit("cli.start", {
      mode: "deobfuscate",
      nested: { safe: true, message: "Bearer abc" },
      token: "secret-value",
    });

    expect(reversed.render()).toBe(rendered);
  });

  it("degrades hostile proxies and throwing getters without throwing", () => {
    const ownKeysHostile = new Proxy(
      { safe: "ok" },
      {
        ownKeys() {
          throw new Error("ownKeys trap");
        },
      }
    );
    const descriptorHostile = new Proxy(
      { safe: "ok" },
      {
        getOwnPropertyDescriptor() {
          throw new Error("descriptor trap");
        },
      }
    );
    const getHostileArray = new Proxy([1, 2], {
      get() {
        throw new Error("get trap");
      },
    });
    const throwingGetter = Object.defineProperty({}, "danger", {
      enumerable: true,
      get() {
        throw new Error("getter");
      },
    });

    Object.defineProperty(throwingGetter, "safe", {
      enumerable: true,
      value: "ok",
    });

    expect(sanitizeJsonValue(ownKeysHostile)).toBe("[Unsupported]");
    expect(sanitizeJsonValue(descriptorHostile)).toBe("[Unsupported]");
    expect(sanitizeJsonValue(getHostileArray)).toBe("[Unsupported]");
    expect(sanitizeJsonValue(throwingGetter)).toEqual({
      danger: "[Unsupported]",
      safe: "ok",
    });
    expect(toSafeJsonObject(ownKeysHostile)).toEqual({
      value: "[Unsupported]",
    });
    expect(toSafeJsonObject(throwingGetter)).toEqual({
      danger: "[Unsupported]",
      safe: "ok",
    });
    expect(stableJsonStringify(ownKeysHostile)).toBe('"[Unsupported]"');

    const hostileCause = new Proxy(
      {},
      {
        get() {
          throw new Error("cause trap");
        },
      }
    );
    const normalized = normalizeError(
      new Error("outer", { cause: hostileCause })
    );

    expect(normalized.cause).toMatchObject({
      message: "outer",
      name: "Error",
      cause: {
        message: "[Unsupported]",
        name: "Cause",
      },
    });

    const sink = createEventSink({ enabled: true });

    expect(() => sink.emit("cli.start", ownKeysHostile)).not.toThrow();
    expect(() =>
      sink.emitMetric("cli.bytes", 1, descriptorHostile)
    ).not.toThrow();
    expect(sink.size).toBe(2);
    expect(sink.render()).toContain("[Unsupported]");
    expect(sink.render()).toBe(sink.render());
  });

  it("marks any malformed event sink input as a stable fallback", () => {
    const sink = createEventSink({ enabled: true });
    // SAFETY: runtime guard tests deliberately bypass the TypeScript shape.
    sink.emit("cli.start", [1, 2] as never);

    expect(sink.render()).toContain('"value":[1,2]');
  });

  it("rejects invalid events and metrics once enabled and bounds record count", () => {
    const sink = createEventSink({ enabled: true });

    expect(() => sink.emit("", {})).toThrow(CjError);
    expect(() => sink.emit("bad name!", {})).toThrow(CjError);
    expect(() => sink.emitMetric("", 1)).toThrow(CjError);
    expect(() => sink.emitMetric("m", Number.POSITIVE_INFINITY)).toThrow(
      CjError
    );
    expect(() => sink.emitMetric("m", 1, { value: 1 })).not.toThrow();

    const boundedDirectory = tempDirectory();

    expect(fs.existsSync(boundedDirectory)).toBe(true);

    const bounded = createEventSink({ enabled: true, maxEvents: 1 });

    bounded.emit("a.event", { index: 1 });
    bounded.emit("b.event", { index: 2 });

    expect(bounded.size).toBe(1);
    expect(bounded.dropped).toBe(1);
    expect(bounded.render()).toContain('"event":"a.event"');

    bounded.clear();

    expect(bounded.size).toBe(0);
    expect(bounded.dropped).toBe(0);
    expect(bounded.render()).toBe("");
  });
});

describe("test-files baseline schema validation", () => {
  it("accepts schemaVersion 1 and rejects missing/unknown/unsupported versions", () => {
    const cwd = tempDirectory();
    const baselinePath = path.join(cwd, CORPUS_FLOOR_PATH);
    const file = "packages/verification/src/a.test.ts";

    fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
    fs.writeFileSync(
      baselinePath,
      JSON.stringify({ schemaVersion: 1, files: { [file]: 1 } }),
      "utf-8"
    );

    const accepted = loadCorpusFloor(cwd);

    expect(accepted).toEqual({
      available: true,
      files: { [file]: 1 },
      reason: null,
    });
    expect(checkCorpusFloor([{ name: file, tests: 1 }], accepted)).toEqual([]);

    for (const document of [
      { files: { [file]: 1 } },
      { schemaVersion: 2, files: { [file]: 1 } },
      { schemaVersion: 0, files: { [file]: 1 } },
      { schemaVersion: "1", files: { [file]: 1 } },
      { schemaVersion: null, files: { [file]: 1 } },
    ]) {
      fs.writeFileSync(baselinePath, JSON.stringify(document), "utf-8");
      const rejected = loadCorpusFloor(cwd);

      expect(rejected.available).toBe(false);
      expect(rejected.files).toEqual({});
      expect(rejected.reason).toBe("test-baseline-invalid");
      expect(checkCorpusFloor([{ name: file, tests: 1 }], rejected)).toEqual([
        expect.objectContaining({
          severity: "error",
          code: "test-baseline-missing",
        }),
      ]);
    }

    fs.writeFileSync(
      baselinePath,
      JSON.stringify({ files: { [file]: 1 } }),
      "utf-8"
    );

    expect(() =>
      refreshCorpusFloorManifest({
        cwd,
        discovered: [file],
        counts: { [file]: 1 },
      })
    ).toThrow(/schemaVersion/u);
  });
});
