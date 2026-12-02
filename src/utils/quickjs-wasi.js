import { readFile } from "node:fs/promises";

import { MAX_STACK_SIZE, QuickJS } from "quickjs-wasi";

let wasmModulePromise = null;

/**
 * 加载并编译一次 `quickjs-wasi` 的 WASM 模块。
 *
 * `quickjs-wasi` 不在内部做隐式文件 / 网络 IO，调用方必须显式提供二进制；
 * 编译后的 `WebAssembly.Module` 可以跨多个 VM 复用，避免每次执行都重新
 * 编译约 620KB 的二进制。
 *
 * @returns {Promise<WebAssembly.Module>}
 */
export function loadQuickJSWasm() {
  wasmModulePromise ??= readFile(
    new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm"))
  ).then((bytes) => WebAssembly.compile(bytes));

  return wasmModulePromise;
}

/**
 * 创建一个新的 QuickJS VM 实例。
 *
 * `maxStackSize` 会被限制在 `quickjs-wasi` 支持的上限内；其余选项
 * （`memoryLimit` / `interruptHandler` / `intrinsics` 等）原样透传。
 *
 * @param {{
 *   memoryLimit?: number,
 *   maxStackSize?: number,
 *   interruptHandler?: () => boolean,
 * } & Record<string, unknown>} [options]
 * @returns {Promise<import("quickjs-wasi").QuickJS>}
 */
export async function createQuickJSVM(options = {}) {
  const wasm = await loadQuickJSWasm();
  const { maxStackSize, ...rest } = options;

  return QuickJS.create({
    ...rest,
    wasm,
    ...(maxStackSize == null
      ? {}
      : {
          maxStackSize: Math.min(
            Math.max(0, Math.floor(maxStackSize)),
            MAX_STACK_SIZE
          ),
        }),
  });
}

export { MAX_STACK_SIZE };
