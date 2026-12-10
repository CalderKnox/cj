/**
 * 间接 callee 解析器（Phase 2 P2-A）—— 公共薄导出。
 *
 * 实现位于同级目录 `./indirect-callee/`，按 facts / 表分类 / callee 解析 /
 * 守卫 / 证据拆分，避免单文件超过仓库 V&V 的硬上限。本文件名与导出保持
 * 不变，`indirect-call-pass.js` 与测试无需改动。
 *
 * 重要：函数池的只读证明复用 `resolve-function.js` 的 `resolvePoolMethod`
 * （其内部使用 `isReadOnlyPool`）。数组 / 工厂 / 别名 / 非常量键这些
 * `resolvePoolMethod` 不覆盖的形态在 `table-classification.js` 实现等价扫描；
 * 不使用 `analyzeSafeLiteralTable` 判断函数池（它会把 `T.f(...)` 判为
 * 不安全）。`facts.resolveTable` 仅保留给原始值跳转表使用。
 */
export {
  DEFAULT_INDIRECT_BUDGETS,
  INDIRECT_REASONS,
} from "./indirect-callee/constants.js";
export { createIndirectFacts } from "./indirect-callee/facts.js";
export { resolveIndirectCallee } from "./indirect-callee/callee-resolution.js";
