export { createSandbox } from "./sandbox.js";

export {
  DEFAULT_SEAL,
  createClosedRuntime,
  fingerprintResult,
  sourceHash,
} from "./closed.js";

export { replayProgram, verifyEquivalence } from "./equivalence.js";

export { createQuickJSSandbox, loadQuickJSWasm } from "./quickjs-sandbox.js";

export { describeObservable } from "./describe.js";

export {
  DEFAULT_RUNTIME,
  RUNTIMES,
  getRuntime,
  listRuntimes,
} from "./runtime/index.js";

export { DEFAULT_LIMITS, normalizeLimits } from "./runtime/limits.js";

export { decodeValue, describeValue } from "./runtime/serialize.js";

export {
  DEFAULT_PROFILE,
  DEFAULT_SHIMS,
  PROFILES,
  resolveConfig,
  validateConfig,
} from "./shim/config.js";

export {
  ENVIRONMENT_VERSION,
  SHIM_HOST_IO_CONTRACT,
  buildEnvironmentSource,
  fingerprintEnvironment,
} from "./shim/environment.js";

export { INSTALLERS, INSTALLER_NAMES } from "./shim/installers/index.js";

export {
  DEFAULT_SEED,
  mulberry32,
  normalizeSeed,
  seededHex,
} from "./shim/identity.js";

export {
  hashJson,
  hashUntrustedJson,
  sha256,
  stableStringify,
  stableStringifyUntrusted,
  DEFAULT_UNTRUSTED_HASH_LIMITS,
  UntrustedHashError,
} from "./hash.js";

export {
  SandboxIsolationError,
  listRuntimeBoundaryContracts,
  parseExternalIsolation,
  resolveTrustBoundary,
  runtimeBoundaryContract,
} from "./runtime/boundary.js";

// 验证探针 / 证明义务 / 探针运行器属于 V&V 设施，不在生产根门面导出；
// 调用方必须显式从 `@cj/engine/verify/index.js` 导入，确保生产 bundle
// 不会包含探针与证明义务模块。
