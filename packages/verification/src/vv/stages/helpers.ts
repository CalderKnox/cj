/** 统一的 check / finding 记录构造器，保证阶段产物结构稳定。 */

export function check(name, status, detail) {
  const record = { name, status };

  if (detail !== undefined) {
    record.detail = detail;
  }

  return record;
}

export const pass = (name, detail) => check(name, "pass", detail);
export const fail = (name, detail) => check(name, "fail", detail);
export const skip = (name, reason) => check(name, "skip", { reason });

export function finding({ caseId, code, severity, message, evidence }) {
  const record = {
    id: `${caseId}:${code}`,
    caseId,
    code,
    severity,
    message,
  };

  if (evidence !== undefined) {
    record.evidence = evidence;
  }

  return record;
}

export function countBy(list, key) {
  const counts = {};

  for (const entry of list) {
    const value = entry[key];
    counts[value] = (counts[value] ?? 0) + 1;
  }

  return counts;
}

/** 按 check.name 聚合 pass / fail / skip。 */
export function summarizeChecks(cases) {
  const byName = {};

  for (const testCase of cases) {
    for (const record of testCase.checks ?? []) {
      const bucket = (byName[record.name] ??= { pass: 0, fail: 0, skip: 0 });

      if (bucket[record.status] !== undefined) {
        bucket[record.status]++;
      }
    }
  }

  const totals = { pass: 0, fail: 0, skip: 0 };

  for (const bucket of Object.values(byName)) {
    for (const status of Object.keys(totals)) {
      totals[status] += bucket[status];
    }
  }

  return { totals, byName };
}

export function rate(passed, total) {
  if (!total) {
    return null;
  }

  return roundRatio(passed / total);
}

export function roundRatio(value) {
  return Math.round(value * 10_000) / 10_000;
}

export function roundNumber(value, digits = 2) {
  const factor = 10 ** digits;

  return Math.round(value * factor) / factor;
}
