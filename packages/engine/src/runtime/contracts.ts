import type { JsonObject } from "../hash.js";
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
