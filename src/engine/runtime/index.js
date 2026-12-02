import { quickjsRuntime } from "./quickjs.js";
import { vmRuntime } from "./vm.js";

/** 可用运行时注册表。 */
export const RUNTIMES = Object.freeze({
  quickjs: quickjsRuntime,
  vm: vmRuntime,
});

/** 默认运行时：WASM 隔离，适合不可信样本。 */
export const DEFAULT_RUNTIME = "quickjs";

/**
 * 列出运行时 id。
 *
 * @returns {string[]}
 */
export function listRuntimes() {
  return Object.keys(RUNTIMES);
}

/**
 * 按 id 取运行时描述，未知 id 立即报错。
 *
 * @param {string} id
 * @returns {object}
 */
export function getRuntime(id) {
  const runtime = RUNTIMES[id];

  if (!runtime) {
    throw new Error(`unknown runtime: ${id}`);
  }

  return runtime;
}
