import { hashJson, sha256 } from "./hash.js";
import { getRuntime, DEFAULT_RUNTIME } from "./runtime/index.js";
import { normalizeLimits } from "./runtime/limits.js";
import { resolveConfig } from "./shim/config.js";
import { buildEnvironmentSource } from "./shim/environment.js";

/**
 * 运行时可观测计数器：只记录引擎实例创建次数，不改变行为。
 * 供只读分析验收（`--analyze` 的执行器调用必须为零）使用。
 */
export const engineCounters = { sandboxCreations: 0 };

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
  engineCounters.sandboxCreations += 1;

  const config = resolveConfig(options);
  const limits = normalizeLimits(options.limits);
  const runtimeId = options.runtime ?? DEFAULT_RUNTIME;
  const runtime = getRuntime(runtimeId);
  const shims = options.shims ?? config.shims;

  const environmentSource = buildEnvironmentSource(config, limits, { shims });
  const environmentHash = sha256(environmentSource);
  // limits（超时、日志上限、定时器窗口/预算等）会改变可观测行为，必须绑定。
  const configHash = hashJson({ config, limits });

  const instance = await runtime.create({
    config,
    limits,
    shims,
    environmentSource,
    name: options.name,
    codeGeneration:
      options.codeGeneration ??
      (runtimeId === "vm" ? { strings: false, wasm: false } : undefined),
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
     * 取走一个 guest 全局函数并立即从 globalThis 删除。
     *
     * 引导期钩子（如状态快照）不应在用户代码执行期间可见；宿主持有句柄，
     * 通过 `invokeCaptured()` 调用。
     *
     * @param {string} name
     * @returns {unknown}
     */
    captureGlobal(name) {
      if (typeof instance.captureGlobal !== "function") {
        throw new Error(`${runtimeId} runtime does not support captureGlobal`);
      }

      return instance.captureGlobal(name);
    },

    /**
     * 通过句柄调用被捕获的 guest 函数。
     *
     * @param {unknown} handle
     * @returns {object}
     */
    invokeCaptured(handle) {
      if (disposed) {
        return {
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
      }

      if (typeof instance.invokeCaptured !== "function") {
        throw new Error(`${runtimeId} runtime does not support invokeCaptured`);
      }

      const result = instance.invokeCaptured(handle);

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
     * 有界排空到期定时器。
     *
     * 只推进到 `horizonMs` 窗口内的到期时刻；返回 `{ fired, truncated,
     * pending }`。窗口外或预算外仍待执行的回调由调用方根据快照判定截断。
     *
     * @param {number} horizonMs
     * @param {number} maxCallbacks
     * @returns {{ fired: number, truncated: boolean, pending: number }}
     */
    drain(horizonMs, maxCallbacks) {
      if (disposed) {
        return { fired: 0, truncated: true, pending: 0 };
      }

      return instance.drain(horizonMs, maxCallbacks);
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
     * 取出并清空最近一次异步结算（微任务 / 定时器回调）产生的异常。
     *
     * @returns {null | { name: string, message: string, code: string | null }}
     */
    takeAsyncError() {
      return typeof instance.takeAsyncError === "function"
        ? instance.takeAsyncError()
        : null;
    },

    /**
     * 释放底层运行时（QuickJS VM 或 Node vm context）。
     *
     * @returns {Promise<void>}
     */
    async dispose() {
      if (disposed) {
        return;
      }

      disposed = true;
      await instance.dispose();
    },
  };
}
