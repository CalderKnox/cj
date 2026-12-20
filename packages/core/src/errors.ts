/* oxlint-disable landmines/no-explicit-return-types, anti-slop/no-unknown-parameters, anti-slop/no-object-parameters, anti-slop/require-safety-comment-for-type-assertion, jsdoc-js/require-jsdoc -- error boundary accepts arbitrary caught values and pins explicit safe serialization contracts */
/**
 * Stable domain error model shared by the cj CLI facade and internal packages.
 *
 * The numeric exit codes are part of the existing CLI contract: every failure
 * keeps exit code 1. Codes, details and causes are safe to serialize: secrets
 * are redacted, control characters removed and the output is deterministically
 * sorted before it reaches stderr or an event sink.
 */

/** JSON-compatible values accepted by safe error details and event fields. */
export type SafeJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly SafeJsonValue[]
  | SafeJsonObject;

/** Deterministically sorted JSON object. */
export interface SafeJsonObject {
  readonly [key: string]: SafeJsonValue;
}

/** Serializable view of an error cause. */
export interface SafeErrorCause {
  readonly name: string;
  readonly message: string;
  readonly code: string | null;
  readonly cause?: SafeErrorCause;
}

/** Domain error categories used to document and validate stable codes. */
export type CjErrorCategory =
  | "cli"
  | "input"
  | "io"
  | "meta"
  | "pipeline"
  | "verification"
  | "schema"
  | "observability"
  | "internal";

/** Per-code contract: the numeric exit code and ownership category. */
export interface CjErrorDefinition {
  readonly exitCode: number;
  readonly category: CjErrorCategory;
}

/** Stable domain error codes. Never reuse or rename an existing code. */
export const CJ_ERROR_DEFINITIONS = Object.freeze({
  CJ_CLI_USAGE: { exitCode: 1, category: "cli" },
  CJ_CLI_MISSING_INPUT: { exitCode: 1, category: "cli" },
  CJ_CLI_PATH_COLLISION: { exitCode: 1, category: "cli" },
  CJ_CLI_INPUT_READ: { exitCode: 1, category: "input" },
  CJ_CLI_INPUT_INVALID: { exitCode: 1, category: "input" },
  CJ_CLI_EVIDENCE_READ: { exitCode: 1, category: "input" },
  CJ_CLI_EVIDENCE_INVALID: { exitCode: 1, category: "input" },
  CJ_CLI_OUTPUT_WRITE: { exitCode: 1, category: "io" },
  CJ_CLI_STDOUT_WRITE: { exitCode: 1, category: "io" },
  CJ_CLI_EVENT_LOG_WRITE: { exitCode: 1, category: "io" },
  CJ_CLI_SERIALIZE: { exitCode: 1, category: "io" },
  CJ_CLI_ANALYSIS_FAILED: { exitCode: 1, category: "pipeline" },
  CJ_CLI_DEOBFUSCATE_FAILED: { exitCode: 1, category: "pipeline" },
  CJ_CLI_VERIFICATION_FAILED: { exitCode: 1, category: "pipeline" },
  CJ_CLI_VERIFICATION_REVERTED: { exitCode: 1, category: "verification" },
  CJ_CLI_UNVERIFIED_REFUSED: { exitCode: 1, category: "verification" },
  CJ_CLI_AUDIT_INVALID: { exitCode: 1, category: "verification" },
  CJ_CLI_RESULT_INVALID: { exitCode: 1, category: "verification" },
  CJ_CLI_ROLLBACK_FAILED: { exitCode: 1, category: "io" },
  CJ_CLI_VERSION_READ: { exitCode: 1, category: "meta" },
  CJ_CLI_INTERNAL: { exitCode: 1, category: "internal" },
  CJ_SCHEMA_KIND_UNKNOWN: { exitCode: 1, category: "schema" },
  CJ_SCHEMA_VERSION_INVALID: { exitCode: 1, category: "schema" },
  CJ_SCHEMA_VERSION_UNSUPPORTED: { exitCode: 1, category: "schema" },
  CJ_OBSERVABILITY_INVALID: { exitCode: 1, category: "observability" },
  CJ_ERROR_CODE_UNKNOWN: { exitCode: 1, category: "internal" },
  CJ_UNKNOWN_ERROR: { exitCode: 1, category: "internal" },
} as const satisfies Record<string, CjErrorDefinition>);

/** Union of all stable domain error codes. */
export type CjErrorCode = keyof typeof CJ_ERROR_DEFINITIONS;

/** Version of the JSON error envelope. */
export const ERROR_ENVELOPE_SCHEMA_VERSION = 1;

/** Structured error payload emitted on stderr in JSON mode. */
export interface CjErrorEnvelope {
  readonly schemaVersion: typeof ERROR_ENVELOPE_SCHEMA_VERSION;
  readonly error: {
    readonly code: CjErrorCode;
    readonly message: string;
    readonly exitCode: number;
    readonly details: SafeJsonObject;
    readonly cause: SafeErrorCause | null;
  };
}

/** Normalized error view used by CLI stderr and tests. */
export interface NormalizedCjError {
  readonly code: CjErrorCode;
  readonly message: string;
  readonly details: SafeJsonObject;
  readonly cause: SafeErrorCause | null;
  readonly exitCode: number;
}

/** Options accepted by {@link CjError}. */
export interface CjErrorOptions {
  readonly details?: unknown;
  readonly cause?: unknown;
  readonly exitCode?: number;
}

const DEFAULT_MAX_TEXT_LENGTH = 4096;
const MAX_CAUSE_DEPTH = 3;
const MAX_JSON_DEPTH = 8;
const MAX_JSON_NODES = 2048;
const MAX_JSON_STRING_LENGTH = 1024;
const MAX_ARRAY_LENGTH = 1000;
const REDACTED = "[REDACTED]";
const SENSITIVE_KEY_PATTERN =
  /authorization|token|secret|password|passwd|credential|cookie|api[_-]?key|private[_-]?key|session|passphrase/iu;
const KEY_VALUE_SECRET_PATTERN =
  // oxlint-disable-next-line sonarjs/regex-complexity -- escaped-quote aware value alternatives for redaction
  /(\b([a-z_][a-z0-9_-]{0,64})\b(["']?)\s*[:=]\s*)("(?:\\[^\n]|[^"\\\n])*"|'(?:\\[^\n]|[^'\\\n])*'|[^\s,;"'{}][^\r\n,;"'{}]*)/giu;
const BEARER_PATTERN = /(Bearer\s+)[^\s,;"'{}]+/giu;
const URL_CREDENTIAL_PATTERN = /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/giu;

function normalizeLimit(value: number | undefined, fallback: number) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : fallback;
}

function stripControlCharacters(input: string) {
  let output = "";

  for (const character of input) {
    const code = character.codePointAt(0) ?? 0;
    const allowed =
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code >= 0x20 && code !== 0x7f);

    output += allowed ? character : " ";
  }

  return output;
}

/** True when the value is a documented stable domain code. */
export function isKnownErrorCode(code: string): code is CjErrorCode {
  return Object.hasOwn(CJ_ERROR_DEFINITIONS, code);
}

/** Look up a stable domain code definition, rejecting unknown codes. */
export function errorDefinition(code: string): CjErrorDefinition {
  if (!isKnownErrorCode(code)) {
    throw new CjError(
      "CJ_ERROR_CODE_UNKNOWN",
      `Unknown CJ error code: ${sanitizeText(code, { redact: false })}`,
      { details: { code } }
    );
  }

  return CJ_ERROR_DEFINITIONS[code];
}

/**
 * Remove control characters and common secret shapes from user-facing text.
 *
 * The transformation is deliberately boring and deterministic; it never
 * throws, so it is safe to apply on any caught value.
 */
export function sanitizeText(
  input: string,
  options: { maxLength?: number; redact?: boolean } = {}
) {
  let text = stripControlCharacters(input);

  if (options.redact !== false) {
    text = text
      .replaceAll(
        KEY_VALUE_SECRET_PATTERN,
        (
          match,
          prefix: string,
          key: string,
          _keyQuote: string,
          rawValue: string
        ) => {
          if (!SENSITIVE_KEY_PATTERN.test(key)) {
            return match;
          }

          const quote = rawValue.slice(0, 1);
          const quoted = quote === '"' || quote === "'";

          return quoted
            ? `${prefix}${quote}${REDACTED}${quote}`
            : `${prefix}${REDACTED}`;
        }
      )
      .replaceAll(BEARER_PATTERN, `$1${REDACTED}`)
      .replaceAll(URL_CREDENTIAL_PATTERN, `$1${REDACTED}:${REDACTED}@`);
  }

  const maxLength = normalizeLimit(options.maxLength, DEFAULT_MAX_TEXT_LENGTH);

  if (text.length > maxLength) {
    return `${text.slice(0, maxLength)}...[truncated]`;
  }

  return text;
}

interface SanitizeState {
  nodes: number;
  readonly seen: Set<object>;
}

interface SanitizeOptions {
  readonly maxDepth?: number;
  readonly maxNodes?: number;
  readonly maxStringLength?: number;
  readonly redact?: boolean;
}

/**
 * Convert arbitrary diagnostic values into safe, sorted JSON.
 *
 * Cycles, excessive depth, non-finite numbers and unsupported values degrade
 * deterministically instead of throwing. Object keys are sorted so callers
 * can serialize the result without a second canonicalization pass.
 */
export function sanitizeJsonValue(
  value: unknown,
  options: SanitizeOptions = {}
): SafeJsonValue {
  const state: SanitizeState = { nodes: 0, seen: new Set<object>() };
  const maxDepth = normalizeLimit(options.maxDepth, MAX_JSON_DEPTH);
  const maxNodes = normalizeLimit(options.maxNodes, MAX_JSON_NODES);
  const maxStringLength = normalizeLimit(
    options.maxStringLength,
    MAX_JSON_STRING_LENGTH
  );
  const redact = options.redact !== false;

  return visit(value, 0);

  function visit(input: unknown, depth: number): SafeJsonValue {
    state.nodes += 1;

    if (state.nodes > maxNodes || depth > maxDepth) {
      return "[Truncated]";
    }

    if (input === null) {
      return null;
    }

    if (typeof input === "string") {
      return sanitizeText(input, { maxLength: maxStringLength, redact });
    }

    if (typeof input === "number") {
      return Number.isFinite(input) ? input : String(input);
    }

    if (typeof input === "boolean") {
      return input;
    }

    if (typeof input === "bigint") {
      return `${String(input)}n`;
    }

    if (typeof input !== "object") {
      return "[Unsupported]";
    }

    if (state.seen.has(input)) {
      return "[Circular]";
    }

    state.seen.add(input);

    try {
      // SAFETY: the branch above already proved `input` is a non-null object.
      return visitObject(input as object, depth);
    } catch {
      // Hostile Proxy traps or throwing getters must degrade deterministically
      // instead of escaping the diagnostic boundary.
      return "[Unsupported]";
    } finally {
      state.seen.delete(input);
    }
  }

  function visitObject(input: object, depth: number): SafeJsonValue {
    if (Array.isArray(input)) {
      return visitArray(input, depth);
    }

    if (input instanceof Date) {
      const time = input.getTime();

      return Number.isNaN(time) ? "Invalid Date" : input.toISOString();
    }

    if (input instanceof Error) {
      const code = Reflect.get(input, "code");
      const rawMessage = Reflect.get(input, "message");
      const rawName = Reflect.get(input, "name");

      return {
        code:
          typeof code === "string"
            ? sanitizeText(code, { maxLength: 128, redact })
            : null,
        message: sanitizeText(
          typeof rawMessage === "string" ? rawMessage : String(rawMessage),
          {
            maxLength: maxStringLength,
            redact,
          }
        ),
        name: sanitizeText(
          typeof rawName === "string" ? rawName : String(rawName),
          { maxLength: 128, redact }
        ),
      };
    }

    return visitPlainObject(input, depth);
  }

  function visitArray(input: object, depth: number): SafeJsonValue {
    const rawLength = Reflect.get(input, "length");
    const length =
      typeof rawLength === "number" && Number.isFinite(rawLength)
        ? Math.min(Math.max(Math.trunc(rawLength), 0), MAX_ARRAY_LENGTH)
        : 0;
    const entries: SafeJsonValue[] = [];

    for (let index = 0; index < length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(input, String(index));

      if (!descriptor) {
        entries.push(null);
        continue;
      }

      if ("value" in descriptor) {
        entries.push(visit(descriptor.value, depth + 1));
        continue;
      }

      entries.push("[Unsupported]");
    }

    return entries;
  }

  function visitPlainObject(input: object, depth: number): SafeJsonValue {
    const entries = Object.keys(input)
      .sort(compareText)
      .flatMap((key): [string, SafeJsonValue][] => {
        const descriptor = Object.getOwnPropertyDescriptor(input, key);

        if (!descriptor || !descriptor.enumerable) {
          return [];
        }

        if (SENSITIVE_KEY_PATTERN.test(key)) {
          return [[key, REDACTED]];
        }

        if ("value" in descriptor) {
          return [[key, visit(descriptor.value, depth + 1)]];
        }

        return [[key, "[Unsupported]"]];
      });

    return Object.fromEntries(entries);
  }
}

/** Convert a value into a safe object; non-object input is preserved under `value`. */
export function toSafeJsonObject(value: unknown): SafeJsonObject {
  if (value === undefined) {
    return {};
  }

  const sanitized = sanitizeJsonValue(value);

  if (
    sanitized !== null &&
    typeof sanitized === "object" &&
    !Array.isArray(sanitized)
  ) {
    // SAFETY: sanitizeJsonValue() only returns primitives, arrays, or plain objects.
    return sanitized as SafeJsonObject;
  }

  return { value: sanitized };
}

/** Deterministically serialize safe JSON with recursively sorted object keys. */
export function stableJsonStringify(value: unknown): string {
  const seen = new Set<object>();

  return serialize(value);

  function serialize(input: unknown): string {
    if (input === null || typeof input !== "object") {
      try {
        return JSON.stringify(input) ?? "null";
      } catch {
        return JSON.stringify("[Unsupported]");
      }
    }

    if (seen.has(input)) {
      return JSON.stringify("[Circular]");
    }

    seen.add(input);

    try {
      if (Array.isArray(input)) {
        const entries: string[] = [];
        const length = input.length;

        for (let index = 0; index < length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(
            input,
            String(index)
          );

          entries.push(
            descriptor && "value" in descriptor
              ? serialize(descriptor.value)
              : "null"
          );
        }

        return `[${entries.join(",")}]`;
      }

      const keys = Object.keys(input).sort(compareText);
      const entries = keys.map((key) => {
        const descriptor = Object.getOwnPropertyDescriptor(input, key);
        const entry =
          descriptor && "value" in descriptor ? descriptor.value : null;

        return `${JSON.stringify(key)}:${serialize(entry)}`;
      });

      return `{${entries.join(",")}}`;
    } catch {
      return JSON.stringify("[Unsupported]");
    } finally {
      seen.delete(input);
    }
  }
}

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Structured domain error with stable code, details and cause. */
export class CjError extends Error {
  readonly code: CjErrorCode;
  readonly details: SafeJsonObject;
  readonly exitCode: number;

  constructor(
    code: CjErrorCode,
    message: string,
    options: CjErrorOptions = {}
  ) {
    const safeMessage = sanitizeText(message, { redact: false });
    const hasCause = options.cause !== undefined;

    super(safeMessage, hasCause ? { cause: options.cause } : undefined);

    if (!isKnownErrorCode(code)) {
      throw new CjError(
        "CJ_ERROR_CODE_UNKNOWN",
        `Unknown CJ error code: ${sanitizeText(String(code), { redact: false })}`,
        { details: { code: String(code) } }
      );
    }

    const definition = CJ_ERROR_DEFINITIONS[code];

    this.name = "CjError";
    this.code = code;
    this.details = toSafeJsonObject(options.details);
    this.exitCode = normalizeExitCode(options.exitCode ?? definition.exitCode);
  }
}

/** True when the caught value is a domain error. */
export function isCjError(value: unknown): value is CjError {
  try {
    return value instanceof CjError;
  } catch {
    return false;
  }
}

/** Serialize an error cause chain without stacks, secrets or unbounded depth. */
export function describeErrorCause(
  cause: unknown,
  depth = 0
): SafeErrorCause | null {
  if (cause === undefined || cause === null) {
    return null;
  }

  if (depth >= MAX_CAUSE_DEPTH) {
    return {
      code: null,
      message: "[Truncated]",
      name: "Cause",
    };
  }

  try {
    if (cause instanceof Error) {
      const code = Reflect.get(cause, "code");
      const nested = Reflect.get(cause, "cause");
      const base: SafeErrorCause = {
        code:
          typeof code === "string"
            ? sanitizeText(code, { maxLength: 128 })
            : null,
        message: sanitizeText(cause.message),
        name: sanitizeText(cause.name, { maxLength: 128 }),
      };
      const child = describeErrorCause(nested, depth + 1);

      return child ? { ...base, cause: child } : base;
    }

    if (typeof cause === "object") {
      const message = Reflect.get(cause, "message");
      const name = Reflect.get(cause, "name");
      const code = Reflect.get(cause, "code");

      return {
        code:
          typeof code === "string"
            ? sanitizeText(code, { maxLength: 128 })
            : null,
        message: sanitizeText(
          typeof message === "string" ? message : String(cause)
        ),
        name: sanitizeText(typeof name === "string" ? name : "Cause", {
          maxLength: 128,
        }),
      };
    }

    return {
      code: null,
      message: sanitizeText(String(cause)),
      name: "Cause",
    };
  } catch {
    return {
      code: null,
      message: "[Unsupported]",
      name: "Cause",
    };
  }
}

/** Normalize any caught value into the stable error contract. */
export function normalizeError(
  error: unknown,
  fallbackCode: CjErrorCode = "CJ_UNKNOWN_ERROR"
): NormalizedCjError {
  if (isCjError(error)) {
    return {
      code: error.code,
      message: sanitizeText(error.message),
      details: error.details,
      cause: describeErrorCause(error.cause),
      exitCode: error.exitCode,
    };
  }

  const fallback = isKnownErrorCode(fallbackCode)
    ? fallbackCode
    : "CJ_UNKNOWN_ERROR";
  const definition = CJ_ERROR_DEFINITIONS[fallback];

  if (error && typeof error === "object") {
    try {
      const rawMessage = Reflect.get(error, "message");

      if (typeof rawMessage === "string") {
        const rawCode = Reflect.get(error, "code");

        if (typeof rawCode === "string" && isKnownErrorCode(rawCode)) {
          const candidate = CJ_ERROR_DEFINITIONS[rawCode];

          return {
            code: rawCode,
            message: sanitizeText(rawMessage),
            details: toSafeJsonObject(Reflect.get(error, "details")),
            cause: describeErrorCause(error),
            exitCode: candidate.exitCode,
          };
        }

        return {
          code: fallback,
          message: sanitizeText(rawMessage),
          details: {},
          cause: describeErrorCause(error),
          exitCode: definition.exitCode,
        };
      }
    } catch {
      // Hostile Proxy traps fall through to the safe fallback below.
    }
  }

  return {
    code: fallback,
    message: sanitizeText(safeString(error)),
    details: {},
    cause: null,
    exitCode: definition.exitCode,
  };
}

function safeString(value: unknown) {
  try {
    return String(value);
  } catch {
    return "[Unsupported]";
  }
}

/** Build a parseable, redacted error envelope; unknown codes fail closed. */
export function createErrorEnvelope(
  code: string,
  message: string,
  options: CjErrorOptions = {}
): CjErrorEnvelope {
  if (!isKnownErrorCode(code)) {
    throw new CjError(
      "CJ_ERROR_CODE_UNKNOWN",
      `Unknown CJ error code: ${sanitizeText(code, { redact: false })}`,
      { details: { code } }
    );
  }

  const definition = CJ_ERROR_DEFINITIONS[code];

  return {
    schemaVersion: ERROR_ENVELOPE_SCHEMA_VERSION,
    error: {
      code,
      message: sanitizeText(message),
      exitCode: normalizeExitCode(options.exitCode ?? definition.exitCode),
      details: toSafeJsonObject(options.details),
      cause: describeErrorCause(options.cause),
    },
  };
}

/** Serialize an error envelope as one deterministically sorted JSON line. */
export function serializeErrorEnvelope(envelope: CjErrorEnvelope) {
  return `${stableJsonStringify(envelope)}\n`;
}

/** Options for mapping caught errors onto safe stderr output. */
export interface StderrMappingOptions {
  readonly fallbackCode?: CjErrorCode;
  readonly errorFormat?: "text" | "json";
  readonly prefix?: string;
  readonly message?: string;
  readonly details?: unknown;
}

/** Result of safe stderr mapping, including the preserved numeric exit code. */
export interface StderrMappingResult {
  readonly exitCode: number;
  readonly output: string;
  readonly envelope: CjErrorEnvelope;
  readonly normalized: NormalizedCjError;
}

/**
 * Map a caught error to either the existing text stderr form or the JSON
 * envelope, preserving the numeric exit code contract.
 */
export function mapErrorToStderr(
  error: unknown,
  options: StderrMappingOptions = {}
): StderrMappingResult {
  const normalized = normalizeError(error, options.fallbackCode);
  const message = options.message ?? normalized.message;
  let cause: unknown = error;

  if (isCjError(error)) {
    try {
      cause = error.cause;
    } catch {
      cause = error;
    }
  }

  const envelope = createErrorEnvelope(normalized.code, message, {
    cause,
    details: options.details ?? normalized.details,
    exitCode: normalized.exitCode,
  });
  const output =
    options.errorFormat === "json"
      ? serializeErrorEnvelope(envelope)
      : `${options.prefix ?? "cj: "}${sanitizeText(message)}\n`;

  return {
    exitCode: normalized.exitCode,
    output,
    envelope,
    normalized,
  };
}

function normalizeExitCode(value: number) {
  return Number.isInteger(value) && value >= 0 ? value : 1;
}
