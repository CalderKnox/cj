import { hashJson } from "../../engine/hash.js";

/**
 * 精细化裁决日志的稳定契约。
 *
 * 每个变换 pass 在做出「接受 / 拒绝 / 延后」判断时记录一条纯数据裁决。
 * 日志本身只做聚合，不参与放行：`toAudit()` 输出的是既有 status /
 * rejection 的镜像，任何 `reject` 都不会被静默丢弃。
 *
 * 确定性要求：
 * - `anchorId` 只由 anchor 字段的 canonical JSON 哈希得到；
 * - 冲突按 fail-closed 顺序收敛为 `reject > defer > accept`；
 * - 聚合始终基于内存中的完整日志，预算只截断序列化输出；
 * - 审计输出按 `anchorId` 字典序排序。
 */

export const DECISION_SCHEMA_VERSION = 1;

/** 序列化输出的默认上限；`entries` 与计数始终保留完整内存日志。 */
export const MAX_DECISIONS = 10_000;

const EVIDENCE_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

const VERDICTS = new Set(["accept", "reject", "defer"]);

const VERDICT_PRIORITY = {
  accept: 0,
  defer: 1,
  reject: 2,
};

/**
 * 创建一份空的裁决日志。
 *
 * @param {{ maxDecisions?: number }} [options]
 * @returns {{
 *   schemaVersion: number,
 *   entries: object[],
 *   byAnchor: Map<string, object>,
 *   counts: { accept: number, reject: number, defer: number },
 *   suppressed: number,
 *   conflicts: number,
 *   maxDecisions: number,
 * }}
 */
export function createDecisionLog({ maxDecisions = MAX_DECISIONS } = {}) {
  if (!Number.isInteger(maxDecisions) || maxDecisions < 0) {
    throw new Error("maxDecisions must be a non-negative integer");
  }

  return {
    schemaVersion: DECISION_SCHEMA_VERSION,
    entries: [],
    byAnchor: new Map(),
    counts: { accept: 0, reject: 0, defer: 0 },
    suppressed: 0,
    conflicts: 0,
    maxDecisions,
  };
}

/**
 * 记录一条裁决。
 *
 * 同一 `anchorId` 重复记录时：
 * - verdict 相同则忽略；
 * - verdict 冲突时按 `reject > defer > accept` 收敛，并累加 `conflicts`。
 *
 * @param {ReturnType<typeof createDecisionLog>} log
 * @param {object} decision
 * @returns {void}
 */
export function recordDecision(log, decision) {
  assertDecisionLog(log);

  const entry = normalizeDecision(decision);
  const existing = log.byAnchor.get(entry.anchorId);

  if (existing) {
    if (existing.verdict === entry.verdict) {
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

/**
 * 汇总完整内存日志。`suppressed` / `truncated` 只描述序列化预算。
 *
 * @param {ReturnType<typeof createDecisionLog>} log
 * @returns {{
 *   total: number,
 *   accept: number,
 *   reject: number,
 *   defer: number,
 *   conflicts: number,
 *   suppressed: number,
 *   truncated: boolean,
 * }}
 */
export function summarizeDecisions(log) {
  assertDecisionLog(log);

  const { accept, reject, defer } = log.counts;
  const suppressed = Math.max(0, log.entries.length - log.maxDecisions);

  return {
    total: accept + reject + defer,
    accept,
    reject,
    defer,
    conflicts: log.conflicts,
    suppressed,
    truncated: suppressed > 0,
  };
}

/**
 * 计算绑定上下文的裁决哈希。
 *
 * `binding` 由调用方提供（rebuild 使用 inputHash / sourceType 等；
 * restore 再绑定 outputHash / configHash / environmentHash），因此同一份
 * 日志在不同输入或配置下不会得到相同哈希。
 *
 * @param {ReturnType<typeof createDecisionLog>} log
 * @param {object} [binding]
 * @returns {string} `sha256:<hex>`
 */
export function decisionHash(log, binding = {}) {
  assertDecisionLog(log);

  const payload = {
    schemaVersion: DECISION_SCHEMA_VERSION,
    summary: summarizeDecisions(log),
    decisions: serializedDecisions(log),
    binding: clonePureData(binding ?? {}, "binding"),
  };

  return `sha256:${hashJson(payload)}`;
}

/**
 * 生成审计输出。`full=false` 时只输出 summary 与 hash。
 *
 * @param {ReturnType<typeof createDecisionLog>} log
 * @param {{ full?: boolean, binding?: object }} [options]
 * @returns {{ schemaVersion: number, summary: object, hash: string, decisions?: object[] }}
 */
export function toAudit(log, { full = false, binding } = {}) {
  assertDecisionLog(log);

  const audit = {
    schemaVersion: DECISION_SCHEMA_VERSION,
    summary: summarizeDecisions(log),
    hash: decisionHash(log, binding ?? {}),
  };

  if (full) {
    audit.decisions = serializedDecisions(log);
  }

  return audit;
}

function assertDecisionLog(log) {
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

function normalizeDecision(decision) {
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

  const entry = {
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

  if (decision.evidenceHash !== undefined) {
    entry.evidenceHash = requireEvidenceHash(decision.evidenceHash);
  }

  if (decision.evidence !== undefined) {
    entry.evidence = requirePlainObject(decision.evidence, "decision.evidence");
  }

  if (decision.scope !== undefined) {
    entry.scope = requirePlainObject(decision.scope, "decision.scope");
  }

  return entry;
}

function normalizeSpan(start, end) {
  const startMissing = start === null || start === undefined;
  const endMissing = end === null || end === undefined;

  if (startMissing !== endMissing) {
    throw new Error("decision.start and decision.end must both be set or null");
  }

  if (startMissing) {
    return { start: null, end: null };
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

  // `-0` 在 canonical JSON 中就是 `0`；显式归一化，避免 anchorId 受
  // 调用方符号位影响。
  return { start: start === 0 ? 0 : start, end: end === 0 ? 0 : end };
}

/**
 * 证据摘要必须是 `sha256:<64 hex>`，与 `decisionHash` / fuzz / reduction /
 * scalar 裁决的格式一致；裸 hex 或任意字符串会被拒绝，避免证据链混入
 * 不可复现的摘要。
 */
function requireEvidenceHash(value) {
  if (typeof value !== "string" || !EVIDENCE_HASH_PATTERN.test(value)) {
    throw new Error(
      "decision.evidenceHash must be a sha256:<64 lowercase hex> string"
    );
  }

  return value;
}

function normalizePath(path) {
  if (typeof path === "string") {
    return requireNonEmptyString(path, "decision.path");
  }

  if (path === undefined || path === null) {
    return null;
  }

  throw new Error("decision.path must be a non-empty string");
}

function requireNonEmptyString(value, field) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }

  return value;
}

function normalizeNullableString(value, field) {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== "string") {
    throw new Error(`${field} must be a string or null`);
  }

  return value;
}

function requirePlainObject(value, field) {
  if (!isPlainObject(value)) {
    throw new Error(`${field} must be a plain JSON object`);
  }

  return clonePureData(value, field);
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
}

/**
 * 深拷贝并校验纯数据：拒绝函数、symbol、bigint、非有限数字和非普通对象，
 * 避免把 Babel AST / NodePath 等带原型或行为的对象写进裁决。
 */
function clonePureData(value, field) {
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
    return value.map((item, index) =>
      clonePureData(item, `${field}[${index}]`)
    );
  }

  if (type === "object") {
    if (!isPlainObject(value)) {
      throw new Error(`${field} must contain only plain JSON data`);
    }

    const result = {};

    for (const key of Object.keys(value)) {
      if (value[key] === undefined) {
        continue;
      }

      result[key] = clonePureData(value[key], `${field}.${key}`);
    }

    return result;
  }

  throw new Error(`${field} must contain only plain JSON data`);
}

function refreshSuppressed(log) {
  log.suppressed = Math.max(0, log.entries.length - log.maxDecisions);
}

function replaceDecision(target, source) {
  for (const key of Object.keys(target)) {
    delete target[key];
  }

  Object.assign(target, source);
}

function compareAnchorIds(left, right) {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

function serializedDecisions(log) {
  return [...log.entries]
    .sort((left, right) => compareAnchorIds(left.anchorId, right.anchorId))
    .slice(0, log.maxDecisions)
    .map((entry) => clonePureData(entry, "decision"));
}
