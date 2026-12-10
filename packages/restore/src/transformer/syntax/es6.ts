/**
 * ES6+ syntax recovery pass（P3-F）公开入口。
 *
 * 实现按语法类别拆分在 `./es6/` 下；本文件只保留稳定的公共导出，避免调用方
 * 依赖内部文件布局。类别顺序与 decision 契约由 `./es6/index.js` 维护。
 */

export {
  es6SyntaxPass,
  runEs6SyntaxPass,
  shorthandPrePass,
  templateLiteralPrePass,
} from "./es6/index.js";
