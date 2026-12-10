import { quickjsRuntime } from "./quickjs.js";
import { vmRuntime } from "./vm.js";

/** 可用运行时注册表。 */
export const RUNTIMES = Object.freeze({
  quickjs: quickjsRuntime,
  vm: vmRuntime,
} as const);

/** Supported runtime identifier. */
export type RuntimeId = keyof typeof RUNTIMES;
/** Runtime descriptor returned by getRuntime(). */
export type Runtime = (typeof RUNTIMES)[RuntimeId];

const RUNTIME_IDS = Object.freeze(["quickjs", "vm"] as const);

/** 默认运行时：WASM 隔离，适合不可信样本。 */
export const DEFAULT_RUNTIME: RuntimeId = "quickjs";

/** 列出运行时 id。 */
export function listRuntimes() {
  return [...RUNTIME_IDS];
}

/** 按 id 取运行时描述，未知 id 立即报错。 */
export function getRuntime(id: string) {
  switch (id) {
    case "quickjs": {
      return RUNTIMES.quickjs;
    }

    case "vm": {
      return RUNTIMES.vm;
    }

    default: {
      throw new Error(`unknown runtime: ${id}`);
    }
  }
}
