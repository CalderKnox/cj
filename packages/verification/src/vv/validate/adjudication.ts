/**
 * `audit.adjudication` 证据契约的共享断言（restore-spec R4.1 /
 * verification-validation §5.3.1）。
 *
 * 这些辅助只读审计对象，不参与放行；任何形状或确定性违约都返回
 * `{ severity: "error" }` finding，由 lane 汇总为失败。
 */

const SUMMARY_FIELDS = [
  "total",
  "accept",
  "reject",
  "defer",
  "conflicts",
  "suppressed",
  "truncated",
];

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
];

const VERDICTS = new Set(["accept", "reject", "defer"]);

const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

function finding(file, code, message, evidence) {
  return {
    severity: "error",
    code,
    file,
    message,
    ...(evidence === undefined ? {} : { evidence }),
  };
}

function isCount(value) {
  return Number.isInteger(value) && value >= 0;
}

function isSpan(value) {
  return value === null || (Number.isInteger(value) && value >= 0);
}

/**
 * 校验 summary 形状（`summary` / `full` 模式都适用）。
 *
 * @param {object} adjudication
 * @param {{ id?: string, mode?: "summary" | "full" }} [options]
 * @returns {object[]} findings
 */
export function adjudicationFindings(adjudication, options = {}) {
  const { id = "adjudication", mode = "summary" } = options;
  const findings = [];

  if (!adjudication || typeof adjudication !== "object") {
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

  if (!HASH_PATTERN.test(adjudication.hash ?? "")) {
    findings.push(
      finding(
        id,
        "adjudication-hash",
        "adjudication.hash 必须是 sha256:<64 hex>"
      )
    );
  }

  const { summary } = adjudication;

  if (!summary || typeof summary !== "object") {
    findings.push(
      finding(id, "adjudication-summary", "缺少 adjudication.summary")
    );
  } else {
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
  }

  if (mode === "full") {
    findings.push(...checkFullDecisions(adjudication, id));
  }

  return findings;
}

function summaryFindings(summary, id) {
  const findings = [];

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

  const { total, accept, reject, defer, suppressed, truncated } = summary;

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

function checkFullDecisions(adjudication, id) {
  const findings = [];

  if (!Array.isArray(adjudication.decisions)) {
    return [
      finding(
        id,
        "adjudication-full-missing",
        "full 模式必须输出 decisions 数组"
      ),
    ];
  }

  const ids = [];

  for (const [index, entry] of adjudication.decisions.entries()) {
    if (!entry || typeof entry !== "object") {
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

    if (!isSpan(entry.start) || !isSpan(entry.end)) {
      findings.push(
        finding(id, "adjudication-span", `decisions[${index}] span 非法`)
      );
    }

    if (!Number.isInteger(entry.ordinal)) {
      findings.push(
        finding(id, "adjudication-ordinal", `decisions[${index}].ordinal 非法`)
      );
    }

    if (!VERDICTS.has(entry.verdict)) {
      findings.push(
        finding(id, "adjudication-verdict", `decisions[${index}].verdict 非法`)
      );
    }

    if (
      entry.evidenceHash !== undefined &&
      !/^sha256:[0-9a-f]{64}$/.test(entry.evidenceHash)
    ) {
      findings.push(
        finding(
          id,
          "adjudication-evidence-hash",
          `decisions[${index}].evidenceHash 必须是 sha256:<64 hex>`
        )
      );
    }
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
 * @param {object} summaryAudit
 * @param {object} fullAudit
 * @param {string} id
 * @returns {object[]} findings
 */
export function adjudicationModeFindings(summaryAudit, fullAudit, id) {
  const findings = [];

  if (summaryAudit.summary === undefined || fullAudit.summary === undefined) {
    return [finding(id, "adjudication-mode-missing", "缺少 summary 聚合")];
  }

  if (
    JSON.stringify(summaryAudit.summary) !== JSON.stringify(fullAudit.summary)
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
 * @param {object} adjudication
 * @returns {{ hash: string, summary: object, anchors: string[] }}
 */
export function adjudicationFingerprint(adjudication) {
  return {
    hash: adjudication?.hash ?? null,
    summary: adjudication?.summary ?? null,
    anchors: Array.isArray(adjudication?.decisions)
      ? adjudication.decisions.map((entry) => entry.anchorId)
      : [],
  };
}
