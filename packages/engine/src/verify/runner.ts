import { hashJson } from "../hash.js";
import type { JsonSerializable } from "../hash.js";
import type { EngineEvaluation, EngineSandbox } from "../runtime/contracts.js";
import { describeValue } from "../runtime/serialize.js";
import { PROBES, PROBE_SET_HASH } from "./probes/index.js";
import type {
  Probe,
  ProbeConfig,
  ProbeContext,
  ProbeStep,
  ProbeValue,
} from "./probes/types.js";

interface RunProbeOptions {
  readonly probes?: readonly Probe[];
  readonly filter?: (probe: Probe) => boolean;
}

interface ProbeResult {
  readonly id: string;
  readonly category: string;
  readonly description: string;
  readonly status: "pass" | "fail";
  readonly expected: string;
  readonly actual: string;
  readonly valuesHash: string;
  readonly reason: string | null;
  readonly durationMs: number;
}

interface ProbeGroup {
  total: number;
  passed: number;
  failed: number;
}

/**
 * 在一个 sandbox 上执行探针集合，产出可哈希的证据。
 *
 * 每个探针可以是一段 `code`，也可以是若干 `steps`；step 的
 * `advanceMs` 在求值 **之前** 推进虚拟时钟。
 *
 */
export function runProbes(
  sandbox: EngineSandbox,
  options: RunProbeOptions = {}
) {
  const probes = options.probes ?? PROBES;
  const started = Date.now();
  const results: ProbeResult[] = [];

  for (const probe of probes) {
    if (options.filter && !options.filter(probe)) {
      continue;
    }

    results.push(runProbe(sandbox, probe));
  }

  const passed = results.filter((entry) => entry.status === "pass").length;
  const failed = results.length - passed;
  const groups: Record<string, ProbeGroup> = {};

  for (const entry of results) {
    const group = (groups[entry.category] ??= {
      total: 0,
      passed: 0,
      failed: 0,
    });

    group.total++;

    if (entry.status === "pass") {
      group.passed++;
    } else {
      group.failed++;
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
      results.map(({ id, status, actual, reason, valuesHash }) => ({
        id,
        status,
        actual,
        reason,
        valuesHash,
      }))
    ),
  };
}

function runProbe(sandbox: EngineSandbox, probe: Probe) {
  const steps: readonly ProbeStep[] =
    probe.steps ?? (probe.code ? [{ code: probe.code }] : []);
  const values: ProbeValue[] = [];
  const logs: JsonSerializable[] = [];
  let last: EngineEvaluation | null = null;
  let failure: EngineEvaluation["error"] = null;
  const started = Date.now();

  for (const step of steps) {
    if (step.advanceMs) {
      sandbox.advance(step.advanceMs);
    }

    const outcome = sandbox.evaluate(step.code);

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

  let status: ProbeResult["status"] = "fail";
  let reason: string | null = null;

  if (failure) {
    reason = `${failure.name}: ${failure.message}`;
  } else if (last) {
    try {
      // SAFETY: createSandbox() validates and materializes the full shim config before probes run.
      const config = sandbox.config as ProbeConfig;
      const context: ProbeContext = {
        config,
        runtime: sandbox.runtime,
        values,
        logs,
        last,
      };
      const passed = probe.check(last.value, context);

      if (passed) {
        status = "pass";
      } else {
        reason = "oracle rejected the observed value";
      }
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
  } else {
    reason = "probe produced no evaluation";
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
