import { performance } from "node:perf_hooks";

import { roundNumber } from "./stages/helpers.js";

/**
 * 统一的 lane 执行器。
 *
 * check / test / validate 三类能力都实现为 lane：
 * `{ id, label, category, run(ctx) }`。lane 返回：
 * `{ status: "pass"|"fail"|"skip", summary, findings?, checks? }`。
 *
 * catch 住异常并转成 fail 产物，保证一个 lane 崩溃不会吞掉其他 lane。
 */
export async function runLane(lane, ctx) {
  const started = performance.now();
  let body;

  try {
    body = await lane.run(ctx);
  } catch (error) {
    body = {
      status: "fail",
      summary: {},
      findings: [
        {
          severity: "error",
          code: "lane-crashed",
          message: error?.message ?? String(error),
        },
      ],
      error: {
        name: error?.name ?? "Error",
        message: error?.message ?? String(error),
      },
    };
  }

  return {
    id: lane.id,
    label: lane.label,
    category: lane.category,
    status: normalizeStatus(body.status),
    durationMs: roundNumber(performance.now() - started, 3),
    summary: body.summary ?? {},
    findings: Array.isArray(body.findings) ? body.findings : [],
    ...(body.checks ? { checks: body.checks } : {}),
    ...(body.error ? { error: body.error } : {}),
  };
}

/**
 * 按配置的 enabled id 执行 lane 集合。
 * `missing` 表示配置里声明了但注册表不存在的 lane——严格模式下应失败。
 */
export async function runLaneSet(lanes, ctx, { enabled = null } = {}) {
  const expected = enabled == null ? lanes.map((lane) => lane.id) : enabled;
  const known = new Set(lanes.map((lane) => lane.id));
  const missing = expected.filter((id) => !known.has(id));
  const wanted = new Set(expected.filter((id) => known.has(id)));
  const selected = lanes.filter((lane) => wanted.has(lane.id));

  const results = [];

  for (const lane of selected) {
    results.push(await runLane(lane, ctx));
  }

  return {
    lanes: results,
    missing,
    summary: summarizeLaneResults(results, missing),
  };
}

export function summarizeLaneResults(results, missing = []) {
  const findings = { error: 0, warn: 0, info: 0 };

  for (const lane of results) {
    for (const finding of lane.findings ?? []) {
      if (findings[finding.severity] !== undefined) {
        findings[finding.severity]++;
      }
    }
  }

  return {
    total: results.length + missing.length,
    passed: results.filter((lane) => lane.status === "pass").length,
    failed: results.filter((lane) => lane.status === "fail").length,
    skipped: results.filter((lane) => lane.status === "skip").length,
    missing: missing.length,
    findings,
  };
}

export function laneHasFailures(summary) {
  return (summary?.failed ?? 0) > 0 || (summary?.missing ?? 0) > 0;
}

export function emptyLaneRun() {
  return {
    lanes: [],
    missing: [],
    summary: {
      total: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      missing: 0,
      findings: { error: 0, warn: 0, info: 0 },
    },
  };
}

function normalizeStatus(status) {
  return status === "pass" || status === "fail" || status === "skip"
    ? status
    : "fail";
}
