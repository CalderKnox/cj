/**
 * 间接 callee 解析器公共入口。
 *
 * 实现按职责拆分为同级子模块：
 * - `facts.js`：`createIndirectFacts` 事实包；
 * - `callee-resolution.js`：标识符 / 别名链与总体编排；
 * - `member-resolution.js`：对象池 / 数组 / 工厂 / 别名表成员 callee；
 * - `table-root.js`、`table-classification.js`：表根解析与引用分类；
 * - `guards.js`：目标函数 / 实参 / directive 守卫；
 * - `evidence.js`、`constants.js`：纯证据辅助与公共常量。
 */
export { DEFAULT_INDIRECT_BUDGETS, INDIRECT_REASONS } from "./constants.js";
export { createIndirectFacts } from "./facts.js";
export { resolveIndirectCallee } from "./callee-resolution.js";
