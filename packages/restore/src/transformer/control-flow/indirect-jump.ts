/**
 * 间接跳转 resolver 的稳定公共入口。
 *
 * 实现按阶段拆分到 `./indirect-jump/` 子模块（形态 / 状态 / 表 / 分支 /
 * 控制流重建 / guard / evidence）；本文件只保留既有导出面，保证
 * `resolveIndirectJump` 的签名与语义不变。
 */

export {
  JUMP_CODES,
  JUMP_REASONS,
  resolveIndirectJump,
} from "./indirect-jump/index.js";
