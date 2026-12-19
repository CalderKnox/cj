/**
 * Browserify unpacking pass（P3-E，受限子集，已由 `rebuild.js` 的 `REBUILD_PASSES` 注册）。
 *
 * 实现按职责拆分为 `./browserify/` 下的子模块：
 * - `constants.js`：公开常量、内部绑定前缀、宿主模块清单；
 * - `ast.js`：纯 AST 辅助；
 * - `shim.js`：惰性 cache shim 的结构识别；
 * - `guards.js`：factory 静态守卫与 require 边分析；
 * - `analysis.ts`：候选识别、envelope 分类与静态模块表；
 * - `types.ts`：analyzer / emitter 共享的稳定 TypeScript 契约；
 * - `emit.js`：顶层 const 内部绑定 + 重建的 require shim；
 * - `decisions.js`：pass 入口、裁决记录与 P3-J 注册包装。
 *
 * 本文件只保留原有公共导出，行为与拆分前完全一致。P3-D 负责的
 * `bundler/factory-graph.js` 未创建/修改；若后续复用共享解析器，需要
 * 它提供 `parseBundlerModuleTable`、`classifyBundlerEnvelope` 与统一
 * 拒绝原因枚举，shim 语义检查仍保留在 `./browserify/shim.ts`。
 */

export {
  BROWSERIFY_PASS,
  BROWSERIFY_BUNDLE_KIND,
  BROWSERIFY_MODULE_KIND,
  BROWSERIFY_LIMITS,
} from "./browserify/constants.js";
export { analyzeBrowserifyBundle } from "./browserify/analysis.js";
export { applyBrowserifyUnpack } from "./browserify/emit.js";
export {
  runBrowserifyUnpack,
  browserifyUnpackPass,
} from "./browserify/decisions.js";
