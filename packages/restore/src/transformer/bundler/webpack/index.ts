/**
 * Webpack unpacking（P3-D，受限子集）。
 *
 * 识别自包含的 webpack runtime（webpack 4 的 IIFE + `modules` 参数，
 * 以及 webpack 5 的 IIFE + `__webpack_modules__` 绑定），把静态 factory
 * 图按依赖先序展开成普通 script：
 *
 *     let __webpack_unpacked_exports_1__;
 *     { let module = { exports: {} }; ...; __webpack_unpacked_exports_1__ = module.exports; }
 *
 * 关键边界：
 * - 只处理 **script**；ESM / UMD 宿主分支一律拒绝；
 * - `require` 必须是唯一绑定的本地函数，实参必须是字面量 id；任何动态
 *   require、`require.e`、`require.context`、动态 `import()` 都拒绝；
 * - factory 表必须是无 getter / spread / 计算键 / `__proto__` 的对象字面量；
 * - 图必须无环；展开顺序是 DFS 后序，与 webpack 对顶层 require 的
 *   执行顺序一致。为保持副作用顺序，模块体内的 require 必须位于其余
 *   语句之前（见 `factory-graph.js` 的 leading-require 守卫）；
 * - 解包只在块级作用域内引入绑定；新增的顶层内部绑定使用 `let`，并在
 *   应用前用 P3-A 的 `buildContract` / `checkContract` 的 `internalBindings`
 *   路径自证：名字集合、声明种类与静态观测面都必须通过。
 *
 * 本模块不做全局注册；接线由 P3-J 负责。P3-J 在 rebuild 级契约校验时，可将
 * 输出中所有以 `WEBPACK_INTERNAL_PREFIX` 开头的顶层绑定作为
 * `internalBindings: { added: [...] }` 传入 `buildContract` / `checkContract`。
 *
 * 关于复用现有只读表证明：`analyzeSafeLiteralTable` / `isReadOnlyPool`
 * 针对的是「表成员被静态键调用」的形态；webpack 运行时是
 * `modules[moduleId](...)`（动态键 + 成员调用），两者都会把这些引用判为
 * 不安全（见 `reference/table-analysis.js` 的 `isSafeTableReference`）。
 * 因此这里没有重写通用弱点扫描，只复用 `isWritePosition` 等共享谓词，并对
 * 模块表施加更窄的专用守卫：唯一绑定、只读成员访问、id 字面量且无别名。
 *
 * 目录职责：
 * - `analyze.js`：wrapper / runtime 识别与整图分析；
 * - `module-map.js`：模块表与 cache 定位、只读证明；
 * - `runtime.js`：`__webpack_require__` 形态与 factory 调用匹配；
 * - `roots.js`：入口 require 与 wrapper 语句白名单；
 * - `emit.js`：解包输出与 P3-A internalBindings 契约自证；
 * - `decisions.js` / `guards.js` / `constants.js`：稳定裁决词汇与共享守卫。
 */

export {
  MAX_WEBPACK_EDGES,
  MAX_WEBPACK_MODULES,
  WEBPACK_INTERNAL_PREFIX,
  WEBPACK_KIND,
  WEBPACK_PASS,
} from "./constants.js";
export { runWebpackPass, webpackPass } from "./pass.js";
