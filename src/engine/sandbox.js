import { hashJson, sha256 } from "./hash.js";
import { getRuntime, DEFAULT_RUNTIME } from "./runtime/index.js";
import { normalizeLimits } from "./runtime/limits.js";
import { resolveConfig } from "./shim/config.js";
import { buildEnvironmentSource } from "./shim/environment.js";

/**
 * 创建一个统一的运行时封装：隔离引擎 + 补环境。
 *
 * @param {{
 *   runtime?: "quickjs" | "vm",
 *   profile?: string,
 *   seed?: number | string,
 *   shims?: string[],
 *   limits?: object,
 *   overrides?: object,
 *   codeGeneration?: { strings: boolean, wasm: boolean },
 *   name?: string,
 * }} [options]
 * @returns {Promise<object>}
 */
export async function createSandbox(options = {}) {
  const config = resolveConfig(options);
  const limits = normalizeLimits(options.limits);
  const runtimeId = options.runtime ?? DEFAULT_RUNTIME;
  const runtime = getRuntime(runtimeId);
  const shims = options.shims ?? config.shims;

  const environmentSource = buildEnvironmentSource(config, limits, { shims });
  const environmentHash = sha256(environmentSource);
  const configHash = hashJson(config);

  const instance = await runtime.create({
    config,
    limits,
    shims,
    environmentSource,
    name: options.name,
    codeGeneration:
      options.codeGeneration ?? (runtimeId === "vm" ? { strings: false, wasm: false } : undefined),
  });

  let disposed = false;

  return {
    runtime: runtimeId,
    isolation: runtime.isolation,
    capabilities: instance.capabilities,
    config,
    limits,
    shims: [...shims],
    environmentHash,
    configHash,

    /**
     * 返回本次 sandbox 使用的完整环境源码，便于注入到外部引擎。
     *
     * @returns {string}
     */
    environmentSource() {
      return environmentSource;
    },

    /**
     * 在隔离环境中执行一段源码。
     *
     * @param {string} code
     * @param {{ filename?: string }} [evalOptions]
     * @returns {object}
     */
    evaluate(code, evalOptions = {}) {
      if (disposed) {
        return {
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
      }
      const result = instance.evaluate(code, evalOptions);
      return { ...result, runtime: runtimeId, configHash, environmentHash };
    },

    /**
     * 推进虚拟时钟并执行到期定时器。
     *
     * @param {number} ms
     * @returns {number} 实际触发的回调数量
     */
    advance(ms) {
      return instance.advance(ms);
    },

    /**
     * 当前虚拟时钟（毫秒时间戳）。
     *
     * @returns {number}
     */
    now() {
      return instance.now();
    },

    /**
     * 释放底层 Runtime / Context。
     *
     * @returns {Promise<void>}
     */
    async dispose() {
      if (disposed) return;
      disposed = true;
      await instance.dispose();
    },
  };
}
