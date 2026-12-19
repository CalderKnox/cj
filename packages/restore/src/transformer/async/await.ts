/**
 * Async/await reconstruction（P3-G，受限子集）。
 *
 * 只把**原生 Promise 链**还原成 `async` / `await`：
 *
 *     function f() {
 *       return Promise.resolve(1).then(cb1).catch(cb2).finally(cb3);
 *     }
 *     // ->
 *     async function f() {
 *       var __v;
 *       try { __v = await Promise.resolve(1); __v = await cb1(__v); }
 *       catch (__e) { __v = await cb2(__e); }
 *       finally { await cb3(); }
 *       return __v;
 *     }
 *
 * 接受条件（全部满足）：
 * - 函数体是 directive prologue + 单个 `return <chain>;`；
 * - 函数不是 generator / async，caller 只把它当普通函数**直接调用**，
 *   不读取 `prototype` / `name` / `length`，不 `new`，不作值逃逸；
 * - 链的根是未被遮蔽的 `Promise.resolve/reject/all/race/allSettled/any`
 *   调用，实参是纯字面量（求值不会同步抛错）；
 * - `Promise` / `Promise.prototype.then/catch/finally` 未被改写；
 * - 程序里没有自定义 thenable（对象 / class 定义 `then`）；
 * - 程序里没有其它 Promise / microtask 使用（消除 await 与 `.then` 的
 *   交错顺序差异）；tick 敏感形态一律拒绝；
 * - 链的每个 link 都是非计算属性 `.then` / `.catch` / `.finally`，恰好
 *   一个非 spread 回调，回调是内联函数表达式且不含 `this` / `arguments` /
 *   `new.target` / `super` / generator / async。
 *
 * 每个候选记录一条纯 JSON 裁决：pass `"asyncAwait"`，`check` 是守卫族，
 * `code` 是具体原因。未命中候选时不做任何修改；任何守卫失败都保持原样
 * （fail-closed）。本 pass 由 `rebuild.js` 的 `REBUILD_PASSES` 注册。
 *
 * 实现按职责拆分在 `async/` 下：
 * - `constants.js`：pass / check / 守卫常量；
 * - `ast.js`：共享 AST 辅助；
 * - `chain.js`：候选收集与 Promise 链解析；
 * - `promise-safety.js`：Promise 改写 / 遮蔽 / thenable / 根 / 词法守卫；
 * - `usage.js`：函数值形态守卫；
 * - `microtasks.js`：tick 敏感守卫；
 * - `rewrite.js`：`async` / `await` 发射；
 * - `run.js`：编排与裁决记录。
 *
 * 本文件只保留公共导出，保持既有导入路径与行为不变。
 */

export {
  ASYNC_AWAIT_CHECKS,
  ASYNC_AWAIT_PASS,
  ASYNC_AWAIT_PLUGIN_NAME,
} from "./constants.js";
export { asyncAwaitPass, runAsyncAwait } from "./run.js";
