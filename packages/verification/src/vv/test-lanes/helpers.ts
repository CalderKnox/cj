import { execute } from "../harness/execute.js";

/** 在相同的 vm 限制下执行原程序与输出，并给出可比较结论。 */
export function compareBehavior(
  ctx,
  originalCode,
  outputCode,
  filename = "vv-lane.js"
) {
  const options = {
    timeoutMs: ctx.config.execute.timeoutMs,
    maxDepth: ctx.config.execute.maxDepth,
    maxEntries: ctx.config.execute.maxEntries,
    filename,
  };

  const original = execute(originalCode, options);
  const transformed = execute(outputCode, options);
  const comparable = !original.truncated && !transformed.truncated;

  return {
    comparable,
    matched: comparable && original.fingerprint === transformed.fingerprint,
    original,
    transformed,
  };
}

export function executionSnapshot(result) {
  return {
    ok: result.ok,
    timedOut: result.timedOut,
    truncated: result.truncated,
    value: result.ok ? result.value : null,
    error: result.error ?? null,
  };
}
