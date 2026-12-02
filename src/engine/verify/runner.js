import { hashJson } from "../hash.js";
import { describeValue } from "../runtime/serialize.js";
import { PROBES, PROBE_SET_HASH } from "./probes/index.js";

/**
 * 在一个 sandbox 上执行探针集合，产出可哈希的证据。
 *
 * 每个探针可以是一段 `code`，也可以是若干 `steps`；step 的
 * `advanceMs` 在求值 **之前** 推进虚拟时钟。
 *
 * @param {object} sandbox `createSandbox()` 的返回值
 * @param {{ probes?: object[], filter?: (probe: object) => boolean }} [options]
 * @returns {object}
 */
export function runProbes(sandbox, options = {}) {
  const probes = options.probes ?? PROBES;
  const started = Date.now();
  const results = [];

  for (const probe of probes) {
    if (options.filter && !options.filter(probe)) {
      continue;
    }

    results.push(runProbe(sandbox, probe));
  }

  const passed = results.filter((entry) => entry.status === "pass").length;
  const failed = results.length - passed;
  const groups = {};

  for (const entry of results) {
    if (!groups[entry.category]) {
      groups[entry.category] = { total: 0, passed: 0, failed: 0 };
    }

    groups[entry.category].total++;

    if (entry.status === "pass") {
      groups[entry.category].passed++;
    } else {
      groups[entry.category].failed++;
    }
  }

  return {
    runtime: sandbox.runtime,
    configHash: sandbox.configHash,
    environmentHash: sandbox.environmentHash,
    probeSetHash: PROBE_SET_HASH,
    total: results.length,
    passed,
    failed,
    status: failed === 0 ? "pass" : "fail",
    durationMs: Date.now() - started,
    groups,
    results,
    digest: hashJson(
      results.map(({ id, status, actual, reason }) => ({
        id,
        status,
        actual,
        reason,
      }))
    ),
  };
}

function runProbe(sandbox, probe) {
  const steps = probe.steps ?? [{ code: probe.code }];
  const values = [];
  const logs = [];
  let last = null;
  let failure = null;
  const started = Date.now();

  for (const step of steps) {
    if (step.advanceMs) {
      sandbox.advance(step.advanceMs);
    }

    const outcome = sandbox.evaluate(step.code, step.options);

    for (const entry of outcome.logs ?? []) {
      logs.push(entry);
    }

    last = outcome;

    if (!outcome.ok) {
      failure = outcome.error;
      values.push(undefined);
      break;
    }

    values.push(outcome.value);
  }

  let status = "fail";
  let reason = null;

  if (failure) {
    reason = `${failure.name}: ${failure.message}`;
  } else {
    try {
      const passed = probe.check(last.value, {
        config: sandbox.config,
        runtime: sandbox.runtime,
        values,
        logs,
        last,
      });

      if (passed) {
        status = "pass";
      } else {
        reason = "oracle rejected the observed value";
      }
    } catch (error) {
      reason = error?.message ?? String(error);
    }
  }

  return {
    id: probe.id,
    category: probe.category,
    description: probe.description ?? "",
    status,
    expected: probe.expected ?? probe.description ?? "",
    actual: describeValue(last ? last.value : undefined),
    valuesHash: hashJson(values.map((value) => describeValue(value))),
    reason,
    durationMs: Date.now() - started,
  };
}
