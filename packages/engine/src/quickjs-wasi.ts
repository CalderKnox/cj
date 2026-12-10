/** 兼容入口：WASM 加载器位于 `runtime/quickjs-wasi.ts`。 */
export {
  MAX_STACK_SIZE,
  createQuickJSVM,
  loadQuickJSWasm,
} from "./runtime/quickjs-wasi.js";
