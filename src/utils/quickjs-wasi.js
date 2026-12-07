/**
 * 兼容入口：WASM 加载器已归入 `src/engine/runtime/quickjs-wasi.js`。
 *
 * 依赖方向保持 `utils → engine` 单向；测试与外部代码仍可从这里导入。
 */
export {
  MAX_STACK_SIZE,
  createQuickJSVM,
  loadQuickJSWasm,
} from "../engine/runtime/quickjs-wasi.js";
