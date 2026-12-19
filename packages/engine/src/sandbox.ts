import { hashJson, sha256 } from "./hash.js";
import type { JsonObject } from "./hash.js";
import {
  resolveTrustBoundary,
  runtimeBoundaryContract,
} from "./runtime/boundary.js";
import type { ExternalIsolationDescriptor } from "./runtime/boundary.js";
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
import { buildFailure } from "./runtime/result.js";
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
  /** `"hostile"` 要求外部进程 / 容器隔离声明；进程内运行时不是安全沙箱。 */
  trust?: "trusted" | "hostile";
  /** 调用方提供的 `{ kind: "process" | "container", verified: true }` 外部隔离声明。 */
  externalIsolation?: ExternalIsolationDescriptor;
};

type ResolvedShimConfig = RuntimeConfigView & JsonObject;

/** 创建一个统一的运行时封装：隔离引擎 + 补环境。 */
export async function createSandbox(options: SandboxOptions = {}) {
  const trustBoundary = resolveTrustBoundary(
    options.trust,
    options.externalIsolation
  );
  engineCounters.sandboxCreations += 1;

  // SAFETY: resolveConfig() returns a cloned plain JSON configuration whose
  // shape is validated before any runtime is created.
  const config = resolveConfig(options) as ResolvedShimConfig;
  const limits = normalizeLimits(options.limits);
  const runtimeId = options.runtime ?? DEFAULT_RUNTIME;
  const boundary = runtimeBoundaryContract(runtimeId);

  if (!boundary) {
    throw new Error(`unknown runtime boundary: ${String(runtimeId)}`);
  }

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
  let disposePromise: Promise<void> | null = null;
  const startDispose = () => {
    try {
      return Promise.resolve(instance.dispose());
    } catch (error) {
      // oxlint-disable-next-line anti-slop/no-unknown-parameters -- preserve the original rejection
      return Promise.reject(error);
    }
  };

  // Disposed invocations are incomplete observations: both runtime adapters
  // fail closed with `truncated: true` and an explicit `code` field.
  const disposedFailure = () =>
    ({
      ...buildFailure("SandboxError", "sandbox disposed", { truncated: true }),
      runtime: runtimeId,
      configHash,
      environmentHash,
    }) satisfies EngineEvaluation;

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
    boundary,
    externalIsolation: trustBoundary.externalIsolation,
    trust: trustBoundary.trust,

    environmentSource() {
      return environmentSource;
    },

    evaluate(code: string, evalOptions: EngineEvalOptions = {}) {
      if (disposed) {
        return disposedFailure();
      }

      const result = instance.evaluate(code, evalOptions);

      return { ...result, runtime: runtimeId, configHash, environmentHash };
    },

    captureGlobal(name: string) {
      if (disposed) {
        throw new Error("sandbox disposed");
      }

      if (typeof instance.captureGlobal !== "function") {
        throw new Error(`${runtimeId} runtime does not support captureGlobal`);
      }

      return instance.captureGlobal(name);
    },

    invokeCaptured(handle: EngineHandle) {
      if (disposed) {
        return disposedFailure();
      }

      if (typeof instance.invokeCaptured !== "function") {
        throw new Error(`${runtimeId} runtime does not support invokeCaptured`);
      }

      const result = instance.invokeCaptured(handle);

      return { ...result, runtime: runtimeId, configHash, environmentHash };
    },

    advance(ms: number) {
      if (disposed) {
        return 0;
      }

      if (!Number.isFinite(ms) || ms < 0) {
        return 0;
      }

      return instance.advance(ms);
    },

    drain(horizonMs: number, maxCallbacks: number) {
      if (disposed) {
        return { fired: 0, truncated: true, pending: 0 };
      }

      if (
        !Number.isFinite(horizonMs) ||
        horizonMs < 0 ||
        !Number.isSafeInteger(maxCallbacks) ||
        maxCallbacks < 0
      ) {
        return { fired: 0, truncated: true, pending: 0 };
      }

      return instance.drain(horizonMs, maxCallbacks);
    },

    now() {
      if (disposed) {
        return 0;
      }

      return instance.now();
    },

    takeAsyncError() {
      if (disposed) {
        return null;
      }

      return typeof instance.takeAsyncError === "function"
        ? instance.takeAsyncError()
        : null;
    },

    dispose() {
      if (!disposePromise) {
        disposed = true;
        disposePromise = startDispose();
      }

      return disposePromise;
    },
  };

  return sandbox;
}
