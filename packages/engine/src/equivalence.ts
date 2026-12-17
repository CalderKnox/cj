import { DEFAULT_SEAL, createClosedRuntime } from "./closed.js";
import type {
  ClosedMeasurement,
  ClosedRuntime,
  ClosedRuntimeOptions,
} from "./closed.js";
import { hashJson, sha256 } from "./hash.js";
import type { JsonObject } from "./hash.js";
import type {
  EngineEvalOptions,
  RuntimeMetadata,
} from "./runtime/contracts.js";

/** 重放选项：封闭运行时配置加上重放次数与求值选项。 */
export interface ReplayOptions extends ClosedRuntimeOptions {
  replays?: number;
  evalOptions?: EngineEvalOptions;
}

/** 单个程序多次重放后的稳定指纹证据。 */
export interface ReplayResult {
  inputHash: string;
  replays: number;
  fingerprints: string[];
  stable: boolean;
  truncated: boolean;
  asyncOnlyTruncated: boolean;
  digest: string;
  runtime: RuntimeMetadata;
}

/** 等价性判定结果。 */
export type EquivalenceStatus =
  | "equivalent"
  | "different"
  | "unstable"
  | "inconclusive";

/** 等价性比较覆盖的可观测面契约说明。 */
export interface ObservableContract {
  completion: string;
  exceptions: string;
  logs: string;
  state: string;
  snapshot: string;
  microtasks: string;
  timers: string;
  timeout: string;
  functions: string;
  accessors: string;
  descriptors: string;
  stack: boolean;
}

/** 两个程序的完整等价性证据。 */
export interface EquivalenceResult {
  status: EquivalenceStatus;
  replays: number;
  runtime: RuntimeMetadata;
  runtimeAccepted: boolean;
  original: ReplayResult;
  restored: ReplayResult;
  configMatch: boolean;
  stabilityChecked: boolean;
  observable: ObservableContract;
  evidenceHash: string;
}

/** 在封闭运行时中重复执行同一程序，返回稳定指纹。 */
export async function replayProgram(code: string, options: ReplayOptions = {}) {
  if (typeof code !== "string") {
    throw new TypeError("replayProgram() expects source code as a string");
  }

  const replays = options.replays ?? DEFAULT_SEAL.replays;

  if (!Number.isInteger(replays) || replays <= 0) {
    throw new TypeError("replays must be a positive integer");
  }

  const fingerprints: string[] = [];
  let runtimeMeta: RuntimeMetadata | null = null;
  let truncated = false;
  let asyncOnly = true;
  let sawTruncated = false;

  for (let index = 0; index < replays; index++) {
    const runtime = await createClosedRuntime(options);

    try {
      runtimeMeta ??= describeRuntime(runtime);
      const measured: ClosedMeasurement = runtime.measure(
        code,
        options.evalOptions ?? {}
      );
      fingerprints.push(measured.fingerprint);
      truncated = truncated || measured.truncated;
      sawTruncated = sawTruncated || measured.truncated;
      asyncOnly =
        asyncOnly &&
        (!measured.truncated || measured.asyncOnlyTruncated === true);
    } finally {
      await runtime.dispose();
    }
  }

  if (!runtimeMeta) {
    throw new Error("closed runtime did not produce metadata");
  }

  const stable = fingerprints.every((entry) => entry === fingerprints[0]);
  const result: ReplayResult = {
    inputHash: sha256(code),
    replays,
    fingerprints,
    stable,
    truncated,
    asyncOnlyTruncated: sawTruncated && asyncOnly,
    digest: hashJson(fingerprints),
    runtime: runtimeMeta,
  };

  return result;
}

/** 验证两个程序在封闭运行时中行为相同。 */
export async function verifyEquivalence(
  original: string,
  restored: string,
  options: ReplayOptions = {}
) {
  const [left, right] = await Promise.all([
    replayProgram(original, options),
    replayProgram(restored, options),
  ]);

  const configMatch =
    left.runtime.runtime === right.runtime.runtime &&
    left.runtime.isolation === right.runtime.isolation &&
    left.runtime.profile === right.runtime.profile &&
    left.runtime.seed === right.runtime.seed &&
    left.runtime.configHash === right.runtime.configHash &&
    left.runtime.environmentHash === right.runtime.environmentHash;
  const runtimeAccepted =
    left.runtime.runtime === "quickjs" && right.runtime.runtime === "quickjs";
  const stable = left.stable && right.stable;
  const same = left.fingerprints[0] === right.fingerprints[0];

  let status: EquivalenceStatus;

  if (!configMatch || !runtimeAccepted) {
    status = "inconclusive";
  } else if (left.truncated || right.truncated) {
    status =
      stable && left.asyncOnlyTruncated && right.asyncOnlyTruncated
        ? same
          ? "equivalent"
          : "different"
        : "inconclusive";
  } else if (stable) {
    status = same ? "equivalent" : "different";
  } else {
    status = "unstable";
  }

  const observable: ObservableContract = {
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
  };
  const evidence: JsonObject = {
    original: left.digest,
    restored: right.digest,
    config: {
      runtime: left.runtime.runtime,
      isolation: left.runtime.isolation,
      profile: left.runtime.profile,
      seed: left.runtime.seed,
      configHash: left.runtime.configHash,
      environmentHash: left.runtime.environmentHash,
    },
    truncated: [left.truncated, right.truncated],
  };
  const result: EquivalenceResult = {
    status,
    replays: left.replays,
    runtime: left.runtime,
    runtimeAccepted,
    original: left,
    restored: right,
    configMatch,
    stabilityChecked: left.replays >= 2,
    observable,
    evidenceHash: hashJson(evidence),
  };

  return result;
}

function describeRuntime(runtime: ClosedRuntime) {
  const metadata: RuntimeMetadata = {
    runtime: runtime.runtime,
    isolation: runtime.isolation,
    profile: runtime.profile,
    seed: runtime.seed,
    configHash: runtime.configHash,
    environmentHash: runtime.environmentHash,
  };

  return metadata;
}
