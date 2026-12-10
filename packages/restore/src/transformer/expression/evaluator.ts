/**
 * 兼容入口：纯常量求值已上移到 `src/shared/constant-eval.js`，使 `insights`
 * 不再依赖 `restore`。restore 内部消费者可继续从本文件导入。
 */

export {
  applyBinaryOperator,
  applyUnaryOperator,
  evaluateConstant,
} from "@cj/core/shared/constant-eval.js";
