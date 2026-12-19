/**
 * Webpack unpacking 公共入口（P3-D，受限子集，已由 `rebuild.js` 的 `REBUILD_PASSES` 注册）。
 *
 * 实现拆分在 `./webpack/` 子模块（analyze / module-map / runtime / roots /
 * emit / decisions / guards / constants）；本文件只保留稳定的公共导入路径，
 * 避免调用方因内部拆分而改变 import。
 */

export {
  MAX_WEBPACK_EDGES,
  MAX_WEBPACK_MODULES,
  WEBPACK_INTERNAL_PREFIX,
  WEBPACK_KIND,
  WEBPACK_PASS,
} from "./webpack/index.js";
export { runWebpackPass, webpackPass } from "./webpack/pass.js";
