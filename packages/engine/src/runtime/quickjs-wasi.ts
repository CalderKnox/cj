import { readFile } from "node:fs/promises";

import { MAX_STACK_SIZE, QuickJS } from "quickjs-wasi";
import type { QuickJSOptions } from "quickjs-wasi";

interface CreateQuickJSVMOptions extends Omit<QuickJSOptions, "wasm"> {
  maxStackSize?: number;
}

let wasmModulePromise: Promise<WebAssembly.Module> | null = null;

/** 加载并编译一次 quickjs-wasi 的 WASM 模块。 */
export function loadQuickJSWasm() {
  if (wasmModulePromise === null) {
    const pending = readFile(
      new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm"))
    ).then((bytes) => WebAssembly.compile(bytes));
    wasmModulePromise = pending;
    void pending.catch(() => {
      if (wasmModulePromise === pending) {
        wasmModulePromise = null;
      }
    });
  }

  return wasmModulePromise;
}

/** 创建一个新的 QuickJS VM 实例，并收敛栈上限。 */
export async function createQuickJSVM(options: CreateQuickJSVMOptions = {}) {
  const { maxStackSize, ...rest } = options;

  if (maxStackSize != null) {
    if (
      typeof maxStackSize !== "number" ||
      !Number.isFinite(maxStackSize) ||
      maxStackSize < 0
    ) {
      throw new TypeError("maxStackSize must be a non-negative finite number");
    }
  }

  const wasm = await loadQuickJSWasm();

  return QuickJS.create({
    ...rest,
    wasm,
    ...(maxStackSize == null
      ? {}
      : {
          maxStackSize: Math.min(Math.floor(maxStackSize), MAX_STACK_SIZE),
        }),
  });
}

export { MAX_STACK_SIZE };
