/**
 * `audit.adjudication` 证据契约的共享断言（restore-spec R4.1 /
 * verification-validation §5.3.1）。
 *
 * 这些辅助只读审计对象，不参与放行；任何形状或确定性违约都返回
 * `{ severity: "error" }` finding，由 lane 汇总为失败。
 */

import { hashJson, stableStringify } from "../harness/stable.js";
import type { LaneFinding } from "../lanes.js";

const SUMMARY_FIELDS = [
  "total",
  "accept",
  "reject",
  "defer",
  "conflicts",
  "suppressed",
  "truncated",
] as const;

const ENTRY_FIELDS = [
  "pass",
  "kind",
  "nodeType",
  "start",
  "end",
  "ordinal",
  "verdict",
  "check",
  "code",
] as const;

const VERDICTS = new Set(["accept", "reject", "defer"]);

const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

/** 审计对象的字段视图；值由守卫逐项检查。 */
interface AdjudicationFields {
  schemaVersion?: unknown;
  hash?: unknown;
  summary?: unknown;
  decisions?: unknown;
}

/** summary 聚合的字段视图。 */
interface SummaryFields {
  total?: unknown;
  accept?: unknown;
  reject?: unknown;
  defer?: unknown;
  conflicts?: unknown;
  suppressed?: unknown;
  truncated?: unknown;
}

/** 单条裁决记录的字段视图。 */
interface DecisionFields {
  anchorId?: unknown;
  pass?: unknown;
  kind?: unknown;
  nodeType?: unknown;
  start?: unknown;
  end?: unknown;
  ordinal?: unknown;
  path?: unknown;
  verdict?: unknown;
  check?: unknown;
  code?: unknown;
  evidenceHash?: unknown;
  evidence?: unknown;
  scope?: unknown;
}

const finding: <E>(
  file: string,
  code: string,
  message: string,
  evidence?: E
) => LaneFinding = (file, code, message, evidence) => ({
  severity: "error",
  code,
  file,
  message,
  ...(evidence === undefined ? {} : { evidence }),
});

function isAdjudication<T>(value: T): value is T & AdjudicationFields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSummary<T>(value: T): value is T & SummaryFields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isDecision<T>(value: T): value is T & DecisionFields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPlainObject<T>(value: T): value is T & object {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- evidence is untrusted JSON
function isJsonValue<T>(value: T, seen = new Set<object>()): boolean {
  if (value === null) {
    return true;
  }

  switch (typeof value) {
    case "string":
    case "boolean": {
      return true;
    }
    case "number": {
      return Number.isFinite(value);
    }
    case "object": {
      break;
    }
    default: {
      return false;
    }
  }

  if (seen.has(value)) {
    return false;
  }

  seen.add(value);

  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value) || !isJsonValue(value[index], seen)) {
          return false;
        }
      }

      return true;
    }

    if (
      !isPlainObject(value) ||
      Object.getOwnPropertySymbols(value).length > 0
    ) {
      return false;
    }

    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);

      if (
        !descriptor ||
        !("value" in descriptor) ||
        !isJsonValue(descriptor.value, seen)
      ) {
        return false;
      }
    }

    return true;
  } finally {
    seen.delete(value);
  }
}

function isCount<T>(value: T) {
  return Number.isInteger(value) && Number(value) >= 0;
}

function isSpan<S, E>(start: S, end: E) {
  if (start === null && end === null) {
    return true;
  }

  if (typeof start !== "number" || typeof end !== "number") {
    return false;
  }

  return (
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    start >= 0 &&
    end >= 0 &&
    end >= start
  );
}

function asNumber<T>(value: T) {
  return typeof value === "number" ? value : 0;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the validator reads untrusted audit objects
function auditProof(value: unknown) {
  if (!isAdjudication(value)) {
    return null;
  }

  const proof = Reflect.get(
    value,
    Symbol.for("cj.restore.decision-audit-proof")
  );

  return proof !== null && typeof proof === "object" ? proof : null;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- decisions and binding are untrusted JSON evidence
function adjudicationHashFindings(
  adjudication: AdjudicationFields,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- untrusted decisions are parsed by the caller
  decisions: unknown,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- untrusted binding is parsed by the caller
  binding: unknown,
  id: string
) {
  if (!Array.isArray(decisions)) {
    return [
      finding(
        id,
        "adjudication-hash-unverifiable",
        "缺少用于重算 adjudication.hash 的 decisions 证据"
      ),
    ];
  }

  if (binding === undefined || binding === null) {
    return [
      finding(
        id,
        "adjudication-hash-unverifiable",
        "缺少用于重算 adjudication.hash 的 binding 证据"
      ),
    ];
  }

  const summary = adjudication.summary;

  if (!isSummary(summary)) {
    return [];
  }

  let expected: string;

  try {
    expected = `sha256:${hashJson({
      schemaVersion: 1,
      summary: Object.fromEntries(
        SUMMARY_FIELDS.map((field) => [field, summary[field]])
      ),
      decisions,
      binding,
    })}`;
  } catch (error) {
    return [
      finding(
        id,
        "adjudication-hash-unverifiable",
        `无法重算 adjudication.hash: ${String(error)}`
      ),
    ];
  }

  return adjudication.hash === expected
    ? []
    : [
        finding(
          id,
          "adjudication-hash-mismatch",
          "adjudication.hash 与 summary / decisions / binding 重算值不一致",
          { expected, actual: adjudication.hash }
        ),
      ];
}

/**
 * 校验 summary 形状（`summary` / `full` 模式都适用）。
 *
 * @param adjudication - 审计对象
 * @param options - 审计 id 与模式
 * @returns findings
 */
export function adjudicationFindings<T>(
  adjudication: T,
  options: {
    id?: string;
    mode?: "summary" | "full";
    binding?: unknown;
    decisions?: unknown;
  } = {}
) {
  const {
    id = "adjudication",
    mode = "summary",
    binding: suppliedBinding,
    decisions: suppliedDecisions,
  } = options;
  const findings: LaneFinding[] = [];

  if (!isAdjudication(adjudication)) {
    return [finding(id, "adjudication-missing", "缺少 audit.adjudication")];
  }

  if (adjudication.schemaVersion !== 1) {
    findings.push(
      finding(
        id,
        "adjudication-schema",
        `adjudication.schemaVersion 应为 1，实际为 ${String(
          adjudication.schemaVersion
        )}`
      )
    );
  }

  if (!HASH_PATTERN.test(String(adjudication.hash ?? ""))) {
    findings.push(
      finding(
        id,
        "adjudication-hash",
        "adjudication.hash 必须是 sha256:<64 hex>"
      )
    );
  }

  const { summary } = adjudication;

  if (isSummary(summary)) {
    findings.push(...summaryFindings(summary, id));

    if (mode === "summary" && "decisions" in adjudication) {
      findings.push(
        finding(
          id,
          "adjudication-summary-decisions",
          "summary 模式不得输出 decisions 数组"
        )
      );
    }
  } else {
    findings.push(
      finding(id, "adjudication-summary", "缺少 adjudication.summary")
    );
  }

  if (mode === "full") {
    findings.push(...checkFullDecisions(adjudication, id));
  }

  const proof = auditProof(adjudication);
  const proofDecisions =
    suppliedDecisions ??
    proof?.decisions ??
    (mode === "full" ? adjudication.decisions : undefined);
  const proofBinding = suppliedBinding ?? proof?.binding;

  if (
    mode === "full" &&
    Array.isArray(adjudication.decisions) &&
    Array.isArray(proofDecisions) &&
    stableStringify(adjudication.decisions) !== stableStringify(proofDecisions)
  ) {
    findings.push(
      finding(
        id,
        "adjudication-decisions-content",
        "full decisions 与独立裁决证明载荷不一致"
      )
    );
  }

  if (
    mode === "summary" &&
    isSummary(summary) &&
    Array.isArray(proofDecisions)
  ) {
    findings.push(...summaryDecisionFindings(summary, proofDecisions, id));
  }

  findings.push(
    ...adjudicationHashFindings(adjudication, proofDecisions, proofBinding, id)
  );

  return findings;
}

function summaryFindings(summary: SummaryFields, id: string) {
  const findings: LaneFinding[] = [];

  for (const field of SUMMARY_FIELDS) {
    const value = summary[field];

    if (field === "truncated" ? typeof value !== "boolean" : !isCount(value)) {
      findings.push(
        finding(
          id,
          "adjudication-summary-field",
          `adjudication.summary.${field} 类型不合法`,
          { value }
        )
      );
    }
  }

  const total = asNumber(summary.total);
  const accept = asNumber(summary.accept);
  const reject = asNumber(summary.reject);
  const defer = asNumber(summary.defer);
  const suppressed = asNumber(summary.suppressed);
  const truncated = summary.truncated;

  if (total !== accept + reject + defer) {
    findings.push(
      finding(
        id,
        "adjudication-summary-total",
        "summary.total 必须等于 accept + reject + defer",
        { total, accept, reject, defer }
      )
    );
  }

  if (suppressed > 0 !== (truncated === true)) {
    findings.push(
      finding(
        id,
        "adjudication-summary-truncated",
        "summary.suppressed > 0 必须当且仅当 truncated === true",
        { suppressed, truncated }
      )
    );
  }

  return findings;
}

function summaryDecisionFindings(
  summary: SummaryFields,
  decisions: readonly unknown[],
  id: string
) {
  const fieldsAreValid =
    isCount(summary.total) &&
    isCount(summary.accept) &&
    isCount(summary.reject) &&
    isCount(summary.defer) &&
    isCount(summary.suppressed) &&
    typeof summary.truncated === "boolean";

  if (!fieldsAreValid) {
    return [];
  }

  const visible = { accept: 0, reject: 0, defer: 0 };
  let validVerdicts = 0;

  for (const decision of decisions) {
    if (!isDecision(decision) || !VERDICTS.has(String(decision.verdict))) {
      continue;
    }

    const verdict = decision.verdict;

    if (verdict === "accept" || verdict === "reject" || verdict === "defer") {
      visible[verdict] += 1;
      validVerdicts += 1;
    }
  }

  const total = asNumber(summary.total);
  const suppressed = asNumber(summary.suppressed);
  const visibleTotal = decisions.length;
  const exactCounts =
    visible.accept === asNumber(summary.accept) &&
    visible.reject === asNumber(summary.reject) &&
    visible.defer === asNumber(summary.defer);
  const boundedCounts =
    visible.accept <= asNumber(summary.accept) &&
    visible.reject <= asNumber(summary.reject) &&
    visible.defer <= asNumber(summary.defer);
  const consistent = summary.truncated
    ? visibleTotal + suppressed === total &&
      validVerdicts === visibleTotal &&
      boundedCounts
    : visibleTotal === total && validVerdicts === visibleTotal && exactCounts;

  return consistent
    ? []
    : [
        finding(
          id,
          "adjudication-summary-decisions",
          "summary 计数与 full decisions 载荷不一致",
          {
            summary: {
              total,
              accept: summary.accept,
              reject: summary.reject,
              defer: summary.defer,
              suppressed,
              truncated: summary.truncated,
            },
            decisions: {
              total: visibleTotal,
              accept: visible.accept,
              reject: visible.reject,
              defer: visible.defer,
            },
          }
        ),
      ];
}

function checkFullDecisions<T>(adjudication: T, id: string) {
  const findings: LaneFinding[] = [];

  if (!isAdjudication(adjudication)) {
    return [
      finding(
        id,
        "adjudication-full-missing",
        "full 模式必须输出 decisions 数组"
      ),
    ];
  }

  const decisions = adjudication.decisions;

  if (!Array.isArray(decisions)) {
    return [
      finding(
        id,
        "adjudication-full-missing",
        "full 模式必须输出 decisions 数组"
      ),
    ];
  }

  const ids: string[] = [];
  const seenIds = new Set<string>();

  for (const [index, entry] of decisions.entries()) {
    if (!isDecision(entry)) {
      findings.push(
        finding(id, "adjudication-entry", `decisions[${index}] 不是对象`)
      );
      continue;
    }

    for (const field of ENTRY_FIELDS) {
      if (!(field in entry)) {
        findings.push(
          finding(
            id,
            "adjudication-entry-field",
            `decisions[${index}] 缺少 ${field}`
          )
        );
      }
    }

    if (typeof entry.anchorId !== "string" || entry.anchorId.length === 0) {
      findings.push(
        finding(id, "adjudication-anchor", `decisions[${index}].anchorId 非法`)
      );
    } else {
      if (seenIds.has(entry.anchorId)) {
        findings.push(
          finding(
            id,
            "adjudication-anchor-duplicate",
            `decisions[${index}].anchorId 重复`
          )
        );
      }

      seenIds.add(entry.anchorId);
      ids.push(entry.anchorId);
    }

    if (typeof entry.pass !== "string" || entry.pass.length === 0) {
      findings.push(
        finding(id, "adjudication-pass", `decisions[${index}].pass 非法`)
      );
    }

    if (typeof entry.kind !== "string" || entry.kind.length === 0) {
      findings.push(
        finding(id, "adjudication-kind", `decisions[${index}].kind 非法`)
      );
    }

    if (typeof entry.nodeType !== "string" || entry.nodeType.length === 0) {
      findings.push(
        finding(
          id,
          "adjudication-node-type",
          `decisions[${index}].nodeType 非法`
        )
      );
    }

    if (typeof entry.check !== "string" || entry.check.length === 0) {
      findings.push(
        finding(id, "adjudication-check", `decisions[${index}].check 非法`)
      );
    }

    if (entry.code !== null && typeof entry.code !== "string") {
      findings.push(
        finding(id, "adjudication-code", `decisions[${index}].code 非法`)
      );
    }

    const spanValid = isSpan(entry.start, entry.end);

    if (!spanValid) {
      findings.push(
        finding(
          id,
          "adjudication-span",
          `decisions[${index}] span 非法（start / end 必须同时为 null 或非负整数且 end >= start）`,
          { start: entry.start ?? null, end: entry.end ?? null }
        )
      );
    }

    if (!Number.isInteger(entry.ordinal)) {
      findings.push(
        finding(id, "adjudication-ordinal", `decisions[${index}].ordinal 非法`)
      );
    }

    if (!VERDICTS.has(String(entry.verdict))) {
      findings.push(
        finding(id, "adjudication-verdict", `decisions[${index}].verdict 非法`)
      );
    }

    if (
      entry.path !== undefined &&
      entry.path !== null &&
      (typeof entry.path !== "string" || entry.path.length === 0)
    ) {
      findings.push(
        finding(id, "adjudication-path", `decisions[${index}].path 非法`)
      );
    }

    if (
      typeof entry.anchorId === "string" &&
      entry.anchorId.length > 0 &&
      typeof entry.pass === "string" &&
      entry.pass.length > 0 &&
      typeof entry.kind === "string" &&
      entry.kind.length > 0 &&
      typeof entry.nodeType === "string" &&
      entry.nodeType.length > 0 &&
      spanValid &&
      Number.isInteger(entry.ordinal) &&
      (entry.path === undefined ||
        entry.path === null ||
        (typeof entry.path === "string" && entry.path.length > 0))
    ) {
      const expectedAnchor = hashJson({
        pass: entry.pass,
        kind: entry.kind,
        nodeType: entry.nodeType,
        start: entry.start,
        end: entry.end,
        ordinal: entry.ordinal,
        ...(entry.path === undefined || entry.path === null
          ? {}
          : { path: entry.path }),
      });

      if (entry.anchorId !== expectedAnchor) {
        findings.push(
          finding(
            id,
            "adjudication-anchor-mismatch",
            `decisions[${index}].anchorId 与定位字段不一致`,
            { expected: expectedAnchor, actual: entry.anchorId }
          )
        );
      }
    }

    const hasEvidence = entry.evidence !== undefined;
    const validEvidence =
      !hasEvidence ||
      (isPlainObject(entry.evidence) && isJsonValue(entry.evidence));

    if (hasEvidence && !validEvidence) {
      findings.push(
        finding(
          id,
          "adjudication-evidence",
          `decisions[${index}].evidence 必须是 JSON 对象`
        )
      );
    }

    if (hasEvidence && entry.evidenceHash === undefined) {
      findings.push(
        finding(
          id,
          "adjudication-evidence-hash",
          `decisions[${index}] 有 evidence 时必须带 evidenceHash`
        )
      );
    }

    if (
      entry.evidenceHash !== undefined &&
      !/^sha256:[0-9a-f]{64}$/.test(String(entry.evidenceHash))
    ) {
      findings.push(
        finding(
          id,
          "adjudication-evidence-hash",
          `decisions[${index}].evidenceHash 必须是 sha256:<64 hex>`
        )
      );
    } else if (
      hasEvidence &&
      validEvidence &&
      entry.evidenceHash !== undefined
    ) {
      try {
        const expectedEvidenceHash = `sha256:${hashJson(entry.evidence)}`;

        if (entry.evidenceHash !== expectedEvidenceHash) {
          findings.push(
            finding(
              id,
              "adjudication-evidence-content",
              `decisions[${index}].evidenceHash 与 evidence 内容不一致`,
              { expected: expectedEvidenceHash, actual: entry.evidenceHash }
            )
          );
        }
      } catch (error) {
        findings.push(
          finding(
            id,
            "adjudication-evidence",
            `decisions[${index}].evidence 无法规范化: ${String(error)}`
          )
        );
      }
    }

    if (
      entry.scope !== undefined &&
      (!isPlainObject(entry.scope) || !isJsonValue(entry.scope))
    ) {
      findings.push(
        finding(id, "adjudication-scope", `decisions[${index}].scope 非法`)
      );
    }
  }

  if (isSummary(adjudication.summary)) {
    findings.push(
      ...summaryDecisionFindings(adjudication.summary, decisions, id)
    );
  }

  const sorted = [...ids].sort();

  if (ids.some((value, index) => value !== sorted[index])) {
    findings.push(
      finding(id, "adjudication-order", "decisions 必须按 anchorId 字典序排序")
    );
  }

  return findings;
}

/**
 * 比较 `summary` 与 `full` 两种模式：summary 与 hash 必须一致，full 才能
 * 带 decisions。
 *
 * @param summaryAudit - summary 模式审计对象
 * @param fullAudit - full 模式审计对象
 * @param id - 审计 id
 * @returns findings
 */
export function adjudicationModeFindings<S, F>(
  summaryAudit: S,
  fullAudit: F,
  id: string
) {
  const findings: LaneFinding[] = [];

  if (!isAdjudication(summaryAudit) || !isAdjudication(fullAudit)) {
    return [finding(id, "adjudication-mode-missing", "缺少 summary 聚合")];
  }

  if (summaryAudit.summary === undefined || fullAudit.summary === undefined) {
    return [finding(id, "adjudication-mode-missing", "缺少 summary 聚合")];
  }

  if (
    stableStringify(summaryAudit.summary) !== stableStringify(fullAudit.summary)
  ) {
    findings.push(
      finding(
        id,
        "adjudication-mode-summary",
        "summary 与 full 模式的 summary 不一致"
      )
    );
  }

  if (summaryAudit.hash !== fullAudit.hash) {
    findings.push(
      finding(
        id,
        "adjudication-mode-hash",
        "summary 与 full 模式的 hash 不一致"
      )
    );
  }

  return findings;
}

/**
 * 由一次审计结果生成确定性的比较指纹。
 *
 * @param adjudication - 审计对象
 * @returns 稳定指纹
 */
export function adjudicationFingerprint<T>(adjudication: T) {
  if (!isAdjudication(adjudication)) {
    return { hash: null, summary: null, anchors: [] };
  }

  const decisions = adjudication.decisions;

  return {
    hash: adjudication.hash ?? null,
    summary: adjudication.summary ?? null,
    anchors: Array.isArray(decisions)
      ? decisions.map((entry) => (isDecision(entry) ? entry.anchorId : null))
      : [],
  };
}

interface AuditRun {
  audit: { status: string; rejection?: unknown; adjudication?: unknown };
}

interface AdjudicationCheck {
  id: string;
  kind: string;
  status: string;
}

function bindingForAudit(audit: AuditRun["audit"]) {
  const sourceType = Reflect.get(audit, "sourceType");
  const resolvedSourceType = Reflect.get(audit, "resolvedSourceType");

  if (
    typeof sourceType === "string" ||
    typeof resolvedSourceType === "string"
  ) {
    return {
      inputHash: Reflect.get(audit, "inputHash"),
      sourceType,
      resolvedSourceType,
      stopReason: Reflect.get(audit, "stopReason"),
      converged: Reflect.get(audit, "converged"),
    };
  }

  const equivalence = Reflect.get(audit, "equivalence");
  const runtime =
    equivalence !== null && typeof equivalence === "object"
      ? Reflect.get(equivalence, "runtime")
      : undefined;

  if (runtime !== null && typeof runtime === "object") {
    return {
      inputHash: Reflect.get(audit, "inputHash"),
      outputHash: Reflect.get(audit, "outputHash"),
      configHash: Reflect.get(runtime, "configHash"),
      environmentHash: Reflect.get(runtime, "environmentHash"),
    };
  }

  return null;
}

/** 两条验证路径共用裁决证据检查，保留各自的 fixture 与 binding 诊断。 */
export function createAdjudicationChecks(
  lane: "restore" | "rebuild",
  checks: AdjudicationCheck[],
  findings: LaneFinding[]
) {
  function record(id: string, issues: LaneFinding[]) {
    checks.push({
      id,
      kind: "adjudication",
      status: issues.length ? "fail" : "pass",
    });
    findings.push(...issues);
  }

  function requireEvidence(
    id: string,
    check: string,
    passed: boolean,
    message: string
  ) {
    const code = check === "deterministic" ? "nondeterministic" : check;
    record(
      `${id}/${check}`,
      passed ? [] : [finding(id, `${lane}-adjudication-${code}`, message)]
    );
  }

  function checkCase(id: string, run: AuditRun, mode?: string) {
    const key = `${id}/adjudication`;
    record(
      key,
      adjudicationFindings(run.audit.adjudication, {
        id: key,
        mode: mode === "full" ? "full" : "summary",
        binding: bindingForAudit(run.audit),
      })
    );
  }

  function checkRuns(
    id: string,
    runs: readonly AuditRun[],
    summaryRun: AuditRun
  ) {
    const first = runs[0];

    if (!first) {
      throw new Error("adjudication fixture produced no runs");
    }

    const full = first.audit.adjudication;
    const binding = bindingForAudit(first.audit);
    record(
      `${id}/full`,
      adjudicationFindings(full, { id, mode: "full", binding })
    );
    const [base, second, third] = runs.map(({ audit }) =>
      adjudicationFingerprint(audit.adjudication)
    );
    const deterministic =
      base &&
      second &&
      third &&
      second.hash === base.hash &&
      third.hash === base.hash &&
      stableStringify(second.anchors) === stableStringify(base.anchors) &&
      stableStringify(second.summary) === stableStringify(base.summary);

    requireEvidence(
      id,
      "deterministic",
      Boolean(deterministic),
      `三次 ${lane} 的 adjudication hash / summary / anchors 不一致`
    );

    const summary = summaryRun.audit.adjudication;
    const fullDecisions = isAdjudication(full) ? full.decisions : undefined;
    record(`${id}/mode`, [
      ...adjudicationFindings(summary, {
        id: `${id}/summary`,
        mode: "summary",
        binding: bindingForAudit(summaryRun.audit),
        decisions: Array.isArray(fullDecisions) ? fullDecisions : undefined,
      }),
      ...adjudicationModeFindings(summary, full, `${id}/mode`),
    ]);
  }

  // pass 级 reject 不等于全局失败。
  function checkLocalReject(id: string, { audit }: AuditRun) {
    const { adjudication } = audit;
    const summary =
      adjudication && typeof adjudication === "object"
        ? Reflect.get(adjudication, "summary")
        : undefined;
    const ok =
      audit.status === "verified" &&
      audit.rejection === null &&
      summary !== null &&
      typeof summary === "object" &&
      asNumber(Reflect.get(summary, "reject")) > 0;
    requireEvidence(
      id,
      "local-reject",
      ok,
      "verified 结果的 pass 级 reject 被当成全局失败"
    );
  }

  return { checkCase, checkRuns, checkLocalReject };
}

/** 取裁决摘要绑定哈希。 */
export function adjudicationHashOf({ audit }: AuditRun) {
  return adjudicationFingerprint(audit.adjudication).hash;
}
