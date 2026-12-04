# cj Pareto Frontier Report

日期：2026-12-04 触发：D9 与 D10 连续两次 `FRONTIER`（`src/restore` 审计层，随后 `src/utils` + `src/restore/analysis` + transformer 辅助层）
结论：**主动重构停止**。以下边界均为「继续修改会在至少一个 Pareto 轴上劣化」的已测量结论，不是未完成事项。

## 已关闭的缺陷（ACCEPT 轮次）

| ID | 类型 | 内容 | 关键证据 |
| --- | --- | --- | --- |
| D1 | reframe | 直接 `eval` / `with` 存在时验证驱动删除整体 skip | 3 个对抗测试；重放无法证明动态名称解析 |
| D2 | 测量 | `stub-function-body` 的可达性收紧会拒绝 flagship 的 Program 作用域桩化 | sojson 82 bytes 依赖 2 个 Program 作用域桩化 |
| D3 | reframe/redefine | 原型写入、非枚举 / accessor 描述符、原型链替换、调用边、对象字面量方法、accessor 读写、静态别名逐层纳入静态拒绝 | 每层都有先红后绿的对抗测试；`audit.staticRefused` |
| D4 | redefine | 条件写入在不可观测目标上不再被无条件展开 | setter / getter / 别名反例 |
| D5 | redefine | `converged` / `stopReason` 不再虚报不动点 | 预算耗尽反例 |
| D6 | redefine | `audit.limitations` 披露 replay-only 可达性与未解析隐藏效应边，并合并进顶层审计 | sojson 输出不变，limitations 如实披露 |
| D7 | redesign | 动态作用域判定 5 处 → 1 处（`dynamicScopeReason`） | 3 个单元测试；输出不变 |
| D8 | redesign | 死绑定 / 直接函数体判定 → 共享 `isDeadBinding` / `isDirectFunctionBody` | 3 个单元测试；输出不变 |

## Frontier 边界（继续修改会劣化的轴）

### F1. 可达性收紧（D2）— 轴：Canonical Fidelity

- 事实：`stub-function-body` 的 6 个 flagship 接受候选中 2 个是 Program 作用域混淆辅助函数（`_0x3f14`、`_0x2c4c`）。
- 原因：`dead-bindings` 按设计拒绝 Program 作用域；以零引用静态死代码收紧会拒绝这两个候选并使 82-byte 输出膨胀。
- 穿越条件：改变 closed-runtime 合同（承认外部可达性），或引入完整全局名覆盖的动态名称检测——两者都不是局部修改。
- 现状：以 `replay-only-stub-reachability` 披露。

### F2. 静态解析器族（D3）— 轴：Parsimony

- 测量：语料中 accessor 定义仅 mssdk 1 处（对临时 `{}` 的特性探测 getter，目标未绑定）；对象解构 0；`Reflect.set/get` 0；`Proxy` 0。
- 剩余边类（函数返回别名、解构、holder、Proxy/Reflect、动态代码）没有实际消费者；继续添加解析器只增表面。
- 穿越条件：出现带反例的真实样本。
- 现状：以 `unresolved-hidden-effect-edge` 披露。

### F3. `staticRefused` 去重（D9）— 轴：证据准确性 / Parsimony

- 证明：同一拒绝候选在接受改写位于其之前时计数 1、位于其后时计数 2；Babel 再生改变偏移与格式，节点每轮重建 → 无稳定跨轮身份。
- 替代键：偏移（不稳定）、label（通用标签低估）、片段结构哈希（每次拒绝重新 parse）。
- 穿越条件：为候选引入稳定的跨轮身份（源码映射 / 持久 ID），成本高于计数器本身。
- 现状：语义已在 `docs/restore-spec.md` R5.1 明确为「每轮拒绝事件数」。

### F4. 静态 key 辅助函数合并（D10）— 轴：Parsimony

- 测量：11 处本地实现，按规范化函数体分组仅 2 对完全重复，其余 9 处语义不同（`NumericLiteral`、`PrivateName`、`computed` 处理各异）。
- 合并两对完全重复需为 transformer / utils 新建共享模块并同步本体，净表面收益约为 0，且增加跨层耦合。
- 穿越条件：该类辅助函数数量或变体继续增长时，再引入统一的 `static key` 工具模块。

## 保持不变的不变量

- 所有破坏性 / 结构性改写仍绑定效果模型；不可观测通道静态拒绝。
- 仅接受 quickjs 封闭运行时 `equivalent`，`replays >= 2`，确定性 / 幂等性未变。
- 最严格 oxlint、`pnpm vv` ACCEPTED、本体 validate/lint/SHACL/6 ASK 全绿。
- 最近一次完整验证：run `2026-12-04T01-14-06-475Z`（1596/1596，drift 0）。

## 残留不确定性（已披露，未证明）

- replay-only 的 Program 作用域桩化可达性。
- 未解析调用 / accessor 边触达隐藏写入的可能（`unresolved-hidden-effect-edge`）。
- `staticRefused` 为事件计数而非去重候选数。
- 闭包外的通道：`Reflect.set`、Proxy trap、`this` 分派、动态代码、非静态描述符。

## 重启主动重构的条件

1. 出现新的已证明反例（对抗样本或真实 bundle）。
2. 合同或引擎能力变化（例如把原型 / 描述符状态纳入指纹，或引入稳定跨轮身份）。
3. 语料中出现 F2 列出的未解析边类。

在此之前，定时 `/loop` 目标循环应停止；可改为低频健康检查（仅跑 `pnpm vv`）。
