import type { JsonObject } from "../hash.js";
import type {
  ExternalIsolationDescriptor,
  RuntimeBoundaryContract,
} from "./boundary.js";
import type { RuntimeLimits } from "./limits.js";
import type { ThrownDescription } from "./result.js";
import type { DecodedValue } from "./serialize.js";

/** Options accepted by a single evaluation. */
export interface EngineEvalOptions {
  readonly filename?: string;
}

/** Log entry returned from the guest log drain. */
// oxlint-disable-next-line typescript/consistent-type-definitions -- type aliases receive the structural JSON-object compatibility used by reports
export type EngineLog = {
  level: string;
  text: string;
};

/** Error shape exposed by both runtimes. */
export interface EngineError {
  name: string;
  message: string;
  code?: string | null;
  stack?: string;
}

/** Stable evaluation result shared by QuickJS and vm. */
export interface EngineEvaluation {
  ok: boolean;
  value: DecodedValue;
  truncated: boolean;
  asyncOnlyTruncated?: boolean;
  logs: EngineLog[];
  droppedLogs: number;
  error: EngineError | null;
  timedOut: boolean;
  durationMs: number;
  sourceHash: string | null;
  asyncError?: ThrownDescription | null;
  runtime?: string;
  configHash?: string;
  environmentHash?: string;
}

/** Bounded virtual-timer drain result. */
export interface DrainResult {
  fired: number;
  truncated: boolean;
  pending: number;
}

/** Opaque host-side guest function handle. */
export interface EngineHandle {
  readonly __engineHandleBrand?: never;
}

/** Runtime capability claims that must remain explicit and testable. */
export interface RuntimeCapabilities {
  hostIsolation: "strong" | "weak";
  memoryLimit: boolean;
  deterministicTimers: boolean;
  strongIsolation: boolean;
  codeGeneration?: "blocked" | "allowed";
  /** In-process runtimes are never a hostile-code security boundary. */
  hostileCodeSafe?: false;
  /** Whether the runtime executes behind an external process/container boundary. */
  processIsolated?: false;
}

/** Options passed by the sandbox facade to a runtime adapter. */
export interface RuntimeCreateOptions {
  readonly config: JsonObject;
  readonly limits?: Partial<RuntimeLimits>;
  readonly shims?: readonly string[];
  readonly environmentSource?: string;
  readonly name?: string;
  readonly codeGeneration?: {
    readonly strings: boolean;
    readonly wasm: boolean;
  };
}

/** Runtime adapter registered by the engine. */
export interface RuntimeDescriptor {
  readonly id: string;
  readonly isolation: string;
  readonly capabilities: RuntimeCapabilities;
  readonly create: (options: RuntimeCreateOptions) => Promise<RuntimeInstance>;
}

/** Common runtime metadata attached to sandbox evidence. */
export interface RuntimeMetadata {
  runtime: string;
  isolation: string;
  profile: string;
  seed: number;
  configHash: string;
  environmentHash: string;
}

/** Structural runtime instance produced by quickjs or vm adapters. */
export interface RuntimeInstance {
  readonly runtime?: string;
  readonly isolation?: string;
  capabilities: RuntimeCapabilities;
  readonly evaluate: (
    code: string,
    options?: EngineEvalOptions
  ) => EngineEvaluation;
  readonly environmentHash?: string;
  readonly captureGlobal?: (name: string) => EngineHandle;
  readonly invokeCaptured?: (handle: EngineHandle) => EngineEvaluation;
  readonly advance: (ms: number) => number;
  readonly drain: (horizonMs: number, maxCallbacks: number) => DrainResult;
  readonly now: () => number;
  readonly takeAsyncError?: () => ThrownDescription | null;
  readonly dispose: () => Promise<void>;
}

/** Minimal config view required by the closed-runtime preconditions. */
export interface RuntimeConfigView {
  readonly seed?: number;
  readonly shims?: string[];
  readonly random?: {
    readonly deterministic?: boolean;
  };
  readonly clock?: {
    readonly mode?: string;
    readonly startEpochMs?: number;
    readonly performanceOriginMs?: number;
  };
}

/** Structural sandbox surface consumed by closed runtime and equivalence. */
export interface EngineSandbox extends RuntimeMetadata {
  capabilities: RuntimeCapabilities;
  config: RuntimeConfigView;
  limits: RuntimeLimits;
  shims: string[];
  /** 进程内隔离边界合同；默认沙箱始终为 in-process，不可用于敌对代码。 */
  readonly boundary?: RuntimeBoundaryContract;
  /**
   * 调用方声明的外部进程 / 容器隔离（仅 hostile 信任模式下存在）。
   * 这是调用方 attestation，不代表当前进程内运行时已创建外部隔离。
   */
  readonly externalIsolation?: ExternalIsolationDescriptor | null;
  readonly trust?: "trusted" | "hostile";
  readonly environmentSource: () => string;
  readonly evaluate: (
    code: string,
    options?: EngineEvalOptions
  ) => EngineEvaluation;
  readonly captureGlobal: (name: string) => EngineHandle;
  readonly invokeCaptured: (handle: EngineHandle) => EngineEvaluation;
  readonly advance: (ms: number) => number;
  readonly drain: (horizonMs: number, maxCallbacks: number) => DrainResult;
  readonly now: () => number;
  readonly takeAsyncError: () => ThrownDescription | null;
  readonly dispose: () => Promise<void>;
}
