import { hashJson, stableStringify } from "@cj/engine/hash.js";
import type { JsonObject, JsonSerializable } from "@cj/engine/hash.js";

export type { JsonObject } from "@cj/engine/hash.js";

export const DECISION_SCHEMA_VERSION = 1;

/** 序列化输出的默认上限；内存日志始终完整。 */
export const MAX_DECISIONS = 10_000;

const EVIDENCE_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
const VERDICTS = new Set(["accept", "reject", "defer"]);

/** Final verdict priority; reject is fail-closed highest priority. */
export type DecisionVerdict = "accept" | "reject" | "defer";

const VERDICT_PRIORITY: Readonly<Record<DecisionVerdict, number>> = {
  accept: 0,
  defer: 1,
  reject: 2,
};

/** Input accepted by recordDecision before normalization. */
export interface DecisionInput {
  pass: string;
  kind: string;
  nodeType: string;
  start?: number | null;
  end?: number | null;
  ordinal: number;
  path?: string | null;
  verdict: DecisionVerdict;
  check: string;
  code?: string | null;
  evidenceHash?: string;
  evidence?: JsonObject;
  scope?: JsonObject;
}

/** Normalized in-memory decision entry. */
export interface DecisionEntry {
  anchorId: string;
  pass: string;
  kind: string;
  nodeType: string;
  start: number | null;
  end: number | null;
  ordinal: number;
  path?: string;
  verdict: DecisionVerdict;
  check: string;
  code: string | null;
  evidenceHash?: string;
  evidence?: JsonObject;
  scope?: JsonObject;
}

/** Per-verdict counts kept alongside the in-memory log. */
export interface DecisionCounts {
  accept: number;
  reject: number;
  defer: number;
}

/** In-memory decision log shared by all passes. */
export interface DecisionLog {
  schemaVersion: number;
  entries: DecisionEntry[];
  byAnchor: Map<string, DecisionEntry>;
  counts: DecisionCounts;
  suppressed: number;
  conflicts: number;
  maxDecisions: number;
}

/** Serializable summary of a decision log. */
export interface DecisionSummary {
  total: number;
  accept: number;
  reject: number;
  defer: number;
  conflicts: number;
  suppressed: number;
  truncated: boolean;
}

/** Audit projection attached to rebuild / restore / clean results. */
export interface DecisionAudit {
  schemaVersion: number;
  summary: DecisionSummary;
  hash: string;
  decisions?: JsonSerializable[];
}

/** Options controlling the decision log capacity. */
export interface DecisionLogOptions {
  maxDecisions?: number;
}

/** Options controlling the audit projection. */
export interface DecisionAuditOptions {
  full?: boolean;
  binding?: JsonObject;
}

/** 创建一份空的裁决日志。 */
export function createDecisionLog({
  maxDecisions = MAX_DECISIONS,
}: DecisionLogOptions = {}) {
  if (!Number.isInteger(maxDecisions) || maxDecisions < 0) {
    throw new Error("maxDecisions must be a non-negative integer");
  }

  const log: DecisionLog = {
    schemaVersion: DECISION_SCHEMA_VERSION,
    entries: [],
    byAnchor: new Map(),
    counts: { accept: 0, reject: 0, defer: 0 },
    suppressed: 0,
    conflicts: 0,
    maxDecisions,
  };

  return log;
}

/** 记录一条裁决；同一 anchor 冲突时按 reject > defer > accept 收敛。 */
export function recordDecision(log: DecisionLog, decision: DecisionInput) {
  assertDecisionLog(log);

  const entry = normalizeDecision(decision);
  const existing = log.byAnchor.get(entry.anchorId);

  if (existing) {
    if (existing.verdict === entry.verdict) {
      mergeSameVerdictDecision(log, existing, entry);
      return;
    }

    log.conflicts += 1;

    if (VERDICT_PRIORITY[entry.verdict] > VERDICT_PRIORITY[existing.verdict]) {
      log.counts[existing.verdict] -= 1;
      log.counts[entry.verdict] += 1;
      replaceDecision(existing, entry);
    }

    refreshSuppressed(log);

    return;
  }

  log.byAnchor.set(entry.anchorId, entry);
  log.entries.push(entry);
  log.counts[entry.verdict] += 1;
  refreshSuppressed(log);
}

/** 汇总完整内存日志；suppressed 只描述序列化预算。 */
export function summarizeDecisions(log: DecisionLog) {
  assertDecisionLog(log);

  const { accept, reject, defer } = log.counts;
  const suppressed = Math.max(0, log.entries.length - log.maxDecisions);
  const summary: DecisionSummary = {
    total: accept + reject + defer,
    accept,
    reject,
    defer,
    conflicts: log.conflicts,
    suppressed,
    truncated: suppressed > 0,
  };

  return summary;
}

/** 计算绑定上下文的裁决哈希。 */
export function decisionHash(log: DecisionLog, binding: JsonObject = {}) {
  assertDecisionLog(log);

  const summary = summarizeDecisions(log);
  const payload: JsonObject = {
    schemaVersion: DECISION_SCHEMA_VERSION,
    summary: {
      total: summary.total,
      accept: summary.accept,
      reject: summary.reject,
      defer: summary.defer,
      conflicts: summary.conflicts,
      suppressed: summary.suppressed,
      truncated: summary.truncated,
    },
    decisions: serializedDecisions(log),
    binding: clonePureData(binding, "binding"),
  };

  return `sha256:${hashJson(payload)}`;
}

/** 生成审计输出。 */
export function toAudit(
  log: DecisionLog,
  { full = false, binding }: DecisionAuditOptions = {}
) {
  assertDecisionLog(log);

  const audit: DecisionAudit = {
    schemaVersion: DECISION_SCHEMA_VERSION,
    summary: summarizeDecisions(log),
    hash: decisionHash(log, binding ?? {}),
  };

  if (full) {
    audit.decisions = serializedDecisions(log);
  }

  // Non-enumerable proof metadata lets in-process V&V independently recompute
  // summary-mode hashes without changing the serialized public audit schema.
  Object.defineProperty(audit, Symbol.for("cj.restore.decision-audit-proof"), {
    value: {
      decisions: serializedDecisions(log),
      binding: clonePureData(binding ?? {}, "binding"),
    },
    enumerable: false,
  });

  return audit;
}

function assertDecisionLog(log: DecisionLog | null | undefined) {
  if (
    !log ||
    typeof log !== "object" ||
    !Array.isArray(log.entries) ||
    !(log.byAnchor instanceof Map) ||
    !log.counts ||
    typeof log.counts !== "object"
  ) {
    throw new TypeError("expected a decision log from createDecisionLog()");
  }
}

function normalizeDecision(decision: DecisionInput) {
  if (!decision || typeof decision !== "object" || Array.isArray(decision)) {
    throw new TypeError("decision must be a plain object");
  }

  const pass = requireNonEmptyString(decision.pass, "decision.pass");
  const kind = requireNonEmptyString(decision.kind, "decision.kind");
  const nodeType = requireNonEmptyString(
    decision.nodeType,
    "decision.nodeType"
  );
  const check = requireNonEmptyString(decision.check, "decision.check");
  const verdict = decision.verdict;

  if (!VERDICTS.has(verdict)) {
    throw new Error(
      `decision.verdict must be one of accept, reject, defer (received ${String(verdict)})`
    );
  }

  const { start, end } = normalizeSpan(decision.start, decision.end);
  const ordinal = decision.ordinal;

  if (!Number.isInteger(ordinal)) {
    throw new Error("decision.ordinal must be an integer");
  }

  const path = normalizePath(decision.path);

  if (start === null && end === null && path === null) {
    throw new Error(
      "decision.path is required when start/end are missing so the anchor stays stable"
    );
  }

  const code = normalizeNullableString(decision.code, "decision.code");
  const anchorId = hashJson({
    pass,
    kind,
    nodeType,
    start,
    end,
    ordinal,
    ...(path === null ? {} : { path }),
  });

  const entry: DecisionEntry = {
    anchorId,
    pass,
    kind,
    nodeType,
    start,
    end,
    ordinal,
    ...(path === null ? {} : { path }),
    verdict,
    check,
    code,
  };

  if (decision.evidence !== undefined) {
    entry.evidence = requirePlainObject(decision.evidence, "decision.evidence");

    if (decision.evidenceHash !== undefined) {
      // Validate caller-provided references, but derive the stored hash from
      // the evidence payload. Some producers use evidenceHash for a stable
      // profile/reference digest; the public decision schema stores the
      // canonical content hash and preserves the existing normalization
      // contract rather than rejecting an otherwise valid decision.
      requireEvidenceHash(decision.evidenceHash);
    }

    entry.evidenceHash = `sha256:${hashJson(entry.evidence)}`;
  } else if (decision.evidenceHash !== undefined) {
    entry.evidenceHash = requireEvidenceHash(decision.evidenceHash);
  }

  if (decision.scope !== undefined) {
    entry.scope = requirePlainObject(decision.scope, "decision.scope");
  }

  return entry;
}

function normalizeSpan(
  start: number | null | undefined,
  end: number | null | undefined
) {
  const startMissing = start === null || start === undefined;
  const endMissing = end === null || end === undefined;

  if (startMissing !== endMissing) {
    throw new Error("decision.start and decision.end must both be set or null");
  }

  if (startMissing) {
    return { start: null, end: null };
  }

  if (typeof start !== "number" || typeof end !== "number") {
    throw new Error("decision.start and decision.end must be numbers");
  }

  if (
    !Number.isInteger(start) ||
    start < 0 ||
    !Number.isInteger(end) ||
    end < 0
  ) {
    throw new Error(
      "decision.start and decision.end must be non-negative integers"
    );
  }

  if (end < start) {
    throw new Error("decision.end must be greater than or equal to start");
  }

  return { start: start === 0 ? 0 : start, end: end === 0 ? 0 : end };
}

function requireEvidenceHash(value: string) {
  if (typeof value !== "string" || !EVIDENCE_HASH_PATTERN.test(value)) {
    throw new Error(
      "decision.evidenceHash must be a sha256:<64 lowercase hex> string"
    );
  }

  return value;
}

function normalizePath(path: string | null | undefined) {
  if (typeof path === "string") {
    return requireNonEmptyString(path, "decision.path");
  }

  if (path === undefined || path === null) {
    return null;
  }

  throw new Error("decision.path must be a non-empty string");
}

function requireNonEmptyString(value: string, field: string) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }

  return value;
}

function normalizeNullableString(
  value: string | null | undefined,
  field: string
) {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== "string") {
    throw new Error(`${field} must be a string or null`);
  }

  return value;
}

function requirePlainObject(
  value: JsonObject | null | undefined,
  field: string
) {
  if (!isPlainObject(value)) {
    throw new Error(`${field} must be a plain JSON object`);
  }

  const cloned = clonePureData(value, field);

  if (!isPlainObject(cloned)) {
    throw new Error(`${field} must be a plain JSON object`);
  }

  return cloned;
}

type IsPlainObject = (
  value: JsonSerializable | undefined
) => value is JsonObject;

// SAFETY: the predicate checks both runtime object shape and prototype origin.
const isPlainObject = ((value: JsonSerializable | undefined) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
}) as IsPlainObject;

type ClonePureData = (
  value: JsonSerializable | undefined,
  field: string
) => JsonSerializable;

const clonePureData: ClonePureData = (value, field) => {
  if (value === undefined) {
    throw new Error(`${field} must contain only plain JSON data`);
  }

  if (value === null) {
    return null;
  }

  const type = typeof value;

  if (type === "string" || type === "boolean") {
    return value;
  }

  if (type === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`${field} must contain only finite numbers`);
    }

    return value;
  }

  if (Array.isArray(value)) {
    const result: JsonSerializable[] = [];

    for (let index = 0; index < value.length; index++) {
      if (!(index in value)) {
        throw new Error(`${field}[${index}] must contain only plain JSON data`);
      }

      result.push(clonePureData(value[index], `${field}[${index}]`));
    }

    return result;
  }

  if (type === "object" && isPlainObject(value)) {
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new Error(`${field} must contain only plain JSON data`);
    }

    const result: JsonObject = {};

    for (const key of Object.keys(value)) {
      const entry = value[key];

      if (entry === undefined) {
        continue;
      }

      Object.defineProperty(result, key, {
        value: clonePureData(entry, `${field}.${key}`),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }

    return result;
  }

  throw new Error(`${field} must contain only plain JSON data`);
};

function refreshSuppressed(log: DecisionLog) {
  log.suppressed = Math.max(0, log.entries.length - log.maxDecisions);
}

function mergeSameVerdictDecision(
  log: DecisionLog,
  existing: DecisionEntry,
  entry: DecisionEntry
) {
  if (
    stableStringify(decisionDetails(existing)) ===
    stableStringify(decisionDetails(entry))
  ) {
    return;
  }

  if (
    stableStringify(substantiveDetails(existing)) !==
    stableStringify(substantiveDetails(entry))
  ) {
    log.conflicts += 1;
  }

  replaceDecision(existing, mergeDecisionFields(existing, entry));
  refreshSuppressed(log);
}

function decisionDetails(entry: DecisionEntry) {
  return {
    check: entry.check,
    code: entry.code,
    evidenceHash: entry.evidenceHash ?? null,
    evidence: entry.evidence ?? null,
    scope: entry.scope ?? null,
  };
}

function substantiveDetails(entry: DecisionEntry) {
  return {
    code: entry.code,
    evidenceHash: entry.evidenceHash ?? null,
    evidence: entry.evidence ?? null,
    scope: entry.scope ?? null,
  };
}

function mergeDecisionFields(existing: DecisionEntry, entry: DecisionEntry) {
  const evidence = mergeOptionalObjects(existing.evidence, entry.evidence);
  const scope = mergeOptionalObjects(existing.scope, entry.scope);
  const merged: DecisionEntry = {
    anchorId: existing.anchorId,
    pass: existing.pass,
    kind: existing.kind,
    nodeType: existing.nodeType,
    start: existing.start,
    end: existing.end,
    ordinal: existing.ordinal,
    ...(existing.path === undefined ? {} : { path: existing.path }),
    verdict: existing.verdict,
    check: existing.check >= entry.check ? existing.check : entry.check,
    code: maxNullableCode(existing.code, entry.code),
    ...(evidence === undefined ? {} : { evidence }),
    ...(scope === undefined ? {} : { scope }),
  };
  const evidenceHash =
    evidence === undefined
      ? maxOptionalString(existing.evidenceHash, entry.evidenceHash)
      : `sha256:${hashJson(evidence)}`;

  if (evidenceHash !== undefined) {
    merged.evidenceHash = evidenceHash;
  }

  return merged;
}

function maxNullableCode(left: string | null, right: string | null) {
  if (left === right) {
    return left;
  }

  if (left === null) {
    return right;
  }

  if (right === null) {
    return left;
  }

  return left >= right ? left : right;
}

function maxOptionalString(
  left: string | undefined,
  right: string | undefined
) {
  if (left === undefined) {
    return right;
  }

  if (right === undefined) {
    return left;
  }

  return left >= right ? left : right;
}

function mergeOptionalObjects(
  left: JsonObject | undefined,
  right: JsonObject | undefined
) {
  if (left === undefined) {
    return right;
  }

  if (right === undefined) {
    return left;
  }

  return mergeJsonObjects(left, right);
}

function mergeJsonObjects(left: JsonObject, right: JsonObject) {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  const result: JsonObject = {};

  for (const key of [...keys].sort()) {
    const hasLeft = Object.hasOwn(left, key);
    const hasRight = Object.hasOwn(right, key);
    const value =
      hasLeft && hasRight
        ? mergeJsonValues(left[key], right[key])
        : hasLeft
          ? left[key]
          : right[key];

    if (value !== undefined) {
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  return result;
}

function mergeJsonValues(
  left: JsonSerializable | undefined,
  right: JsonSerializable | undefined
) {
  if (left === undefined) {
    return right;
  }

  if (right === undefined) {
    return left;
  }

  if (stableStringify(left) === stableStringify(right)) {
    return left;
  }

  if (isPlainObject(left) && isPlainObject(right)) {
    return mergeJsonObjects(left, right);
  }

  return stableStringify(left) > stableStringify(right) ? left : right;
}

function replaceDecision(target: DecisionEntry, source: DecisionEntry) {
  for (const key of Object.keys(target)) {
    Reflect.deleteProperty(target, key);
  }

  Object.assign(target, source);
}

function compareAnchorIds(left: string, right: string) {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

function serializedDecisions(log: DecisionLog) {
  return [...log.entries]
    .sort((left, right) => compareAnchorIds(left.anchorId, right.anchorId))
    .slice(0, log.maxDecisions)
    .map((entry) => clonePureData({ ...entry }, "decision"));
}
