import { hashJson, sha256 } from "./hash.js";
import type { JsonObject } from "./hash.js";
import type {
  EngineEvalOptions,
  EngineEvaluation,
  EngineHandle,
  EngineSandbox,
  RuntimeConfigView,
  RuntimeInstance,
} from "./runtime/contracts.js";
import { getRuntime, DEFAULT_RUNTIME } from "./runtime/index.js";
import type { RuntimeId } from "./runtime/index.js";
import { normalizeLimits } from "./runtime/limits.js";
import type { RuntimeLimits } from "./runtime/limits.js";
import { resolveConfig } from "./shim/config.js";
import type { ShimConfigInput } from "./shim/config.js";
import { buildEnvironmentSource } from "./shim/environment.js";

interface EngineCounters {
  sandboxCreations: number;
}

/** 运行时可观测计数器；只记录实例创建次数。 */
export const engineCounters: EngineCounters = { sandboxCreations: 0 };

/** 沙箱允许的代码生成能力开关。 */
export interface SandboxCodeGeneration {
  strings: boolean;
  wasm: boolean;
}

/** 创建沙箱时接受的选项。 */
export type SandboxOptions = ShimConfigInput & {
  runtime?: RuntimeId;
  profile?: string;
  seed?: number | string;
  shims?: string[];
  limits?: Partial<RuntimeLimits>;
  overrides?: JsonObject;
  codeGeneration?: SandboxCodeGeneration;
  name?: string;
  clock?: {
    mode?: string;
    startEpochMs?: number;
    performanceOriginMs?: number;
  };
  locale?: string;
};

type ResolvedShimConfig = RuntimeConfigView & JsonObject;

/** 创建一个统一的运行时封装：隔离引擎 + 补环境。 */
export async function createSandbox(options: SandboxOptions = {}) {
  engineCounters.sandboxCreations += 1;

  // SAFETY: resolveConfig() returns a cloned plain JSON configuration whose
  // shape is validated before any runtime is created.
  const config = resolveConfig(options) as ResolvedShimConfig;
  const limits = normalizeLimits(options.limits);
  const runtimeId = options.runtime ?? DEFAULT_RUNTIME;
  const runtime = getRuntime(runtimeId);
  const shims = options.shims ?? config.shims ?? [];

  const environmentSource = buildEnvironmentSource(config, limits, { shims });
  const environmentHash = sha256(environmentSource);
  const configHash = hashJson({ config, limits: { ...limits } });
  // SAFETY: every runtime adapter's create() resolves to RuntimeInstance; the
  // engine V&V probes exercise every method consumed by this facade.
  const instance = (await runtime.create({
    config,
    limits,
    shims,
    environmentSource,
    name: options.name,
    codeGeneration:
      options.codeGeneration ??
      (runtimeId === "vm" ? { strings: false, wasm: false } : undefined),
  })) as RuntimeInstance;

  let disposed = false;
  const sandbox: EngineSandbox = {
    runtime: runtimeId,
    isolation: runtime.isolation,
    capabilities: instance.capabilities,
    config,
    limits,
    shims: [...shims],
    environmentHash,
    configHash,
    profile: options.profile ?? "chrome-120-macos",
    seed: config.seed ?? 0,

    environmentSource() {
      return environmentSource;
    },

    evaluate(code: string, evalOptions: EngineEvalOptions = {}) {
      if (disposed) {
        const failure: EngineEvaluation = {
          ok: false,
          value: undefined,
          truncated: false,
          logs: [],
          droppedLogs: 0,
          error: { name: "SandboxError", message: "sandbox disposed" },
          timedOut: false,
          durationMs: 0,
          sourceHash: null,
          runtime: runtimeId,
          configHash,
          environmentHash,
        };

        return failure;
      }

      const result = instance.evaluate(code, evalOptions);

      return { ...result, runtime: runtimeId, configHash, environmentHash };
    },

    captureGlobal(name: string) {
      if (typeof instance.captureGlobal !== "function") {
        throw new Error(`${runtimeId} runtime does not support captureGlobal`);
      }

      return instance.captureGlobal(name);
    },

    invokeCaptured(handle: EngineHandle) {
      if (disposed) {
        const failure: EngineEvaluation = {
          ok: false,
          value: undefined,
          truncated: true,
          logs: [],
          droppedLogs: 0,
          error: { name: "SandboxError", message: "sandbox disposed" },
          timedOut: false,
          durationMs: 0,
          sourceHash: null,
          runtime: runtimeId,
          configHash,
          environmentHash,
        };

        return failure;
      }

      if (typeof instance.invokeCaptured !== "function") {
        throw new Error(`${runtimeId} runtime does not support invokeCaptured`);
      }

      const result = instance.invokeCaptured(handle);

      return { ...result, runtime: runtimeId, configHash, environmentHash };
    },

    advance(ms: number) {
      return instance.advance(ms);
    },

    drain(horizonMs: number, maxCallbacks: number) {
      if (disposed) {
        return { fired: 0, truncated: true, pending: 0 };
      }

      return instance.drain(horizonMs, maxCallbacks);
    },

    now() {
      return instance.now();
    },

    takeAsyncError() {
      return typeof instance.takeAsyncError === "function"
        ? instance.takeAsyncError()
        : null;
    },

    async dispose() {
      if (disposed) {
        return;
      }

      disposed = true;
      await instance.dispose();
    },
  };

  return sandbox;
}
