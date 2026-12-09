import { DEFAULT_SEAL, createClosedRuntime } from "./closed.js";
import { hashJson, sha256 } from "./hash.js";

/**
 * 在封闭运行时中重复执行同一程序，返回稳定指纹。
 *
 * 每次重放都创建独立 sandbox，避免全局状态、日志与虚拟时钟互相污染。
 *
 * @param {string} code
 * @param {{
 *   replays?: number,
 *   runtime?: "quickjs" | "vm",
 *   profile?: string,
 *   seed?: number | string,
 *   clock?: object,
 *   limits?: object,
 *   evalOptions?: object,
 * }} [options]
 * @returns {Promise<{
 *   inputHash: string,
 *   replays: number,
 *   fingerprints: string[],
 *   stable: boolean,
 *   digest: string,
 *   runtime: object,
 * }>}
 */
export async function replayProgram(code, options = {}) {
  if (typeof code !== "string") {
    throw new TypeError("replayProgram() expects source code as a string");
  }

  const replays = options.replays ?? DEFAULT_SEAL.replays;

  if (!Number.isInteger(replays) || replays <= 0) {
    throw new TypeError("replays must be a positive integer");
  }

  const fingerprints = [];
  let runtimeMeta = null;
  let truncated = false;

  for (let index = 0; index < replays; index++) {
    const runtime = await createClosedRuntime(options);

    try {
      if (!runtimeMeta) {
        runtimeMeta = describeRuntime(runtime);
      }

      const measured = runtime.measure(code, options.evalOptions ?? {});
      fingerprints.push(measured.fingerprint);
      truncated = truncated || measured.truncated;
    } finally {
      await runtime.dispose();
    }
  }

  const stable = fingerprints.every((entry) => entry === fingerprints[0]);

  return {
    inputHash: sha256(code),
    replays,
    fingerprints,
    stable,
    truncated,
    digest: hashJson(fingerprints),
    runtime: runtimeMeta,
  };
}

/**
 * 验证两个程序在封闭运行时中行为相同。
 *
 * 判定：
 * - 任一侧配置不同或观测被截断 → `inconclusive`；
 * - 任一侧重放不稳定 → `unstable`；
 * - 两侧稳定且指纹相同 → `equivalent`；
 * - 否则 → `different`。
 *
 * @param {string} original
 * @param {string} restored
 * @param {{ replays?: number } & Record<string, unknown>} [options]
 * @returns {Promise<{
 *   status: "equivalent" | "different" | "unstable" | "inconclusive",
 *   replays: number,
 *   runtime: object,
 *   original: object,
 *   restored: object,
 *   configMatch: boolean,
 *   evidenceHash: string,
 * }>}
 */
export async function verifyEquivalence(original, restored, options = {}) {
  const [left, right] = await Promise.all([
    replayProgram(original, options),
    replayProgram(restored, options),
  ]);

  const configMatch =
    left.runtime?.configHash === right.runtime?.configHash &&
    left.runtime?.environmentHash === right.runtime?.environmentHash;

  // `vm` 与宿主共享 V8 堆，不能作为“封闭运行时等价”的证据（AGENTS:
  // vm / module 配置永远不算等价）。直接调用方也必须 fail closed。
  const runtimeAccepted = left.runtime?.runtime === "quickjs";

  const stable = left.stable && right.stable;
  const same = left.fingerprints[0] === right.fingerprints[0];

  let status;

  if (!configMatch || !runtimeAccepted || left.truncated || right.truncated) {
    status = "inconclusive";
  } else if (stable) {
    status = same ? "equivalent" : "different";
  } else {
    status = "unstable";
  }

  return {
    status,
    replays: left.replays,
    runtime: left.runtime,
    runtimeAccepted,
    original: left,
    restored: right,
    configMatch,
    stabilityChecked: left.replays >= 2,
    observable: {
      completion: "value",
      exceptions:
        "name+message+code; primitives typed; non-Error objects partial",
      logs: "preview; truncation heuristic",
      state:
        "added-globals(descriptors incl. non-enumerable)/env-watch/storage/location/cookie/window.name",
      snapshot: "bootstrap-captured-intrinsics",
      microtasks: "settled",
      timers:
        "bounded-virtual-drain(horizon+callback-budget): delay-0, delayed setTimeout, rAF and rIC settled within horizon; intervals and beyond-horizon/budget pending -> truncated",
      timeout: "host-wall-clock",
      functions:
        "name+length at serialization boundaries; bodies, closures and identity opaque",
      accessors:
        "own-property descriptor presence and flags observed; getter/setter name+length for non-default descriptors; return values and call order/count opaque",
      descriptors:
        "own string keys (enumerable and non-enumerable) plus symbol-keyed own properties; default data properties keep the legacy shape; symbol identity is not cross-process provable",
      stack: false,
    },
    evidenceHash: hashJson({
      original: left.digest,
      restored: right.digest,
      config: left.runtime,
      truncated: [left.truncated, right.truncated],
    }),
  };
}

function describeRuntime(runtime) {
  return {
    runtime: runtime.runtime,
    isolation: runtime.isolation,
    profile: runtime.profile,
    seed: runtime.seed,
    configHash: runtime.configHash,
    environmentHash: runtime.environmentHash,
  };
}
