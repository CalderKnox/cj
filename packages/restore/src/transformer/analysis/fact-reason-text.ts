/** 事实原因码到可读说明的映射。 */

import { FACT_REASONS } from "./fact-constants.js";

/** 将稳定原因码转换为审计可读说明。 */
export function reasonText(reasonCode: string) {
  switch (reasonCode) {
    case FACT_REASONS.SOURCE_FINGERPRINT_MISMATCH: {
      return "源码指纹与快照不匹配";
    }

    case FACT_REASONS.STALE_SNAPSHOT: {
      return "事实来自已失效的旧快照";
    }

    case FACT_REASONS.MISSING_BINDING: {
      return "读取点没有可解析的绑定";
    }

    case FACT_REASONS.MISSING_DEPENDENCY: {
      return "所需的数据流 / 抽象解释层不可用";
    }

    case FACT_REASONS.UNMAPPED_READ: {
      return "读取点不在引用索引中";
    }

    case FACT_REASONS.AMBIGUOUS_LOCATION: {
      return "位置对应多个读取点";
    }

    case FACT_REASONS.MISSING_LOCATION: {
      return "位置没有对应读取点";
    }

    case FACT_REASONS.DYNAMIC_SCOPE: {
      return "直接 eval / with 使结论不可靠";
    }

    case FACT_REASONS.CLASS_EFFECT: {
      return "读取点之前存在 class 求值效果";
    }

    case FACT_REASONS.NOT_CONVERGED: {
      return "抽象解释未收敛";
    }

    case FACT_REASONS.BUDGET_EXHAUSTED: {
      return "分析预算耗尽";
    }

    case FACT_REASONS.UNSUPPORTED_CONTROL: {
      return "try / with 等控制结构未精确建模";
    }

    case FACT_REASONS.CLOSURE_WRITE: {
      return "闭包写入使绑定值不可证明";
    }

    case FACT_REASONS.NON_WRITABLE_GLOBAL: {
      return "程序作用域的内建只读全局绑定不会被初始化器改写";
    }

    case FACT_REASONS.DYNAMIC_CODE_GLOBAL_WRITE: {
      return "动态代码入口可能改写程序作用域绑定";
    }

    case FACT_REASONS.GLOBAL_ALIAS_WRITE: {
      return "脚本顶层绑定可能被全局对象成员写入改写";
    }

    case FACT_REASONS.UNINITIALIZED: {
      return "读取可能处于 TDZ / 未初始化";
    }

    case FACT_REASONS.NON_CONSTANT_JOIN: {
      return "汇合后的值不是单一常量";
    }

    case FACT_REASONS.SIGNED_ZERO_AMBIGUITY: {
      return "汇合丢失了正零 / 负零符号";
    }

    case FACT_REASONS.SAME_NODE_WRITE: {
      return "同一 CFG 节点内先于读取存在绑定写入";
    }

    case FACT_REASONS.NOT_PROVEN: {
      return "分析未能在当前快照上证明该读取点是常量";
    }

    case FACT_REASONS.CONTRADICTED: {
      return "同一前提下独立证据相互矛盾";
    }

    default: {
      return "当前快照无法证明该读取点是常量";
    }
  }
}
