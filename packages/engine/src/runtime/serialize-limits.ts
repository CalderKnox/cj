import {
  DEFAULT_LIMITS,
  normalizeLimitNumber,
  normalizePositiveLimitNumber,
} from "./limits.js";

/** Limits enforced while decoding a serialized result tree on the host. */
export interface DecodeLimits {
  readonly maxResultDepth: number;
  readonly maxResultEntries: number;
  readonly maxStringLength: number;
  readonly memoryLimitBytes?: number;
}

/** Mutable byte/node accounting used while decoding one payload. */
export interface DecodeState {
  truncated: boolean;
  nodes: number;
  stringChars: number;
  bytes: number;
  readonly maxNodes: number;
  readonly maxStringChars: number;
  readonly maxBytes: number;
}

const MAX_DECODE_NODES = 1_000_000;
const MIN_DECODE_NODES = 64;
const MAX_DECODE_STRING_CHARS = 4_000_000;
const MAX_DECODE_BYTES = 32 * 1024 * 1024;
export const DECODE_NODE_BYTES = 16;

/** Saturating non-negative addition used by decode budgets. */
export function safeAdd(left: number, right: number) {
  return left > Number.MAX_SAFE_INTEGER - right
    ? Number.MAX_SAFE_INTEGER
    : left + right;
}

/** Saturating non-negative multiplication used by decode budgets. */
export function safeMultiply(left: number, right: number) {
  if (left === 0 || right === 0) {
    return 0;
  }

  return left > Math.floor(Number.MAX_SAFE_INTEGER / right)
    ? Number.MAX_SAFE_INTEGER
    : left * right;
}

/** Resolve decoding limits and derive the node/string/byte budgets. */
export function resolveLimits(limits: Partial<DecodeLimits> = {}) {
  const maxResultDepth =
    limits.maxResultDepth === undefined
      ? DEFAULT_LIMITS.maxResultDepth
      : normalizePositiveLimitNumber(limits.maxResultDepth, "maxResultDepth");
  const maxResultEntries =
    limits.maxResultEntries === undefined
      ? DEFAULT_LIMITS.maxResultEntries
      : normalizePositiveLimitNumber(
          limits.maxResultEntries,
          "maxResultEntries"
        );
  const maxStringLength =
    limits.maxStringLength === undefined
      ? DEFAULT_LIMITS.maxStringLength
      : normalizePositiveLimitNumber(limits.maxStringLength, "maxStringLength");
  const memoryLimitBytes =
    limits.memoryLimitBytes === undefined
      ? undefined
      : normalizeLimitNumber(limits.memoryLimitBytes, "memoryLimitBytes");
  const derivedNodes = safeMultiply(
    Math.max(1, safeMultiply(maxResultEntries, maxResultDepth + 1)),
    4
  );
  const maxNodes = Math.min(
    MAX_DECODE_NODES,
    Math.max(MIN_DECODE_NODES, derivedNodes)
  );
  const maxStringChars = Math.max(
    maxStringLength,
    Math.min(
      MAX_DECODE_STRING_CHARS,
      safeMultiply(maxStringLength, maxResultEntries)
    )
  );
  const derivedBytes = safeAdd(
    safeMultiply(maxStringChars, 2),
    safeMultiply(maxNodes, DECODE_NODE_BYTES)
  );
  const maxBytes =
    memoryLimitBytes === undefined
      ? Math.min(MAX_DECODE_BYTES, derivedBytes)
      : Math.min(MAX_DECODE_BYTES, derivedBytes, memoryLimitBytes);

  return {
    maxResultDepth,
    maxResultEntries,
    maxStringLength,
    maxNodes,
    maxStringChars,
    maxBytes,
  };
}

/** Create the mutable decode accounting state for resolved limits. */
export function createDecodeState(limits: ReturnType<typeof resolveLimits>) {
  return {
    truncated: false,
    nodes: 0,
    stringChars: 0,
    bytes: 0,
    maxNodes: limits.maxNodes,
    maxStringChars: limits.maxStringChars,
    maxBytes: limits.maxBytes,
  };
}
