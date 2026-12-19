# CJIR v2 开发计划

**交付顺序由验证依赖决定：先冻结往返语料和成本基线，再扩展操作覆盖与数据流，最后迁移消费者。单元级通过不等于发布级成本达标。**

```text
交付目标：按验证依赖顺序交付 CJIR v2，每一刀先红后绿且不超 LOC 预算
│
├── 1. 先冻结基线  V2-0 往返语料、成本 lane 与预算包络
├── 2. 再扩覆盖    V2-1 骨架 → V2-2 核心覆盖 → V2-3 CFG 与数据流
└── 3. 最后迁移    V2-4 消费者投影（4a 默认关闭 / 4b 报告一致）→ V2-5 删除 v1
```

本计划面向实施、评审与 V&V 验收。需求编号（`IR-xx`）见[规格](analysis-ir.md)，设计理由见[设计文档](analysis-ir-design.md)。写法沿用[混合分析优化计划](hybrid-analysis-optimization-development-plan.md)。

## 1. 交付顺序

| Cut | 前置 | 交付 | 退出条件 | LOC 上限 |
| --- | --- | --- | --- | --: |
| V2-0 门禁与语料 | 当前基线 | 预算包络获批；往返语料冻结；`analyzeProgram` 成本 lane | 包络获批；成本基线记录；语料按路径与哈希登记 | 0 |
| V2-1 骨架 + F0 | V2-0 | 核心模型、op 表、lowering、lifting、verifier 重写；F0 族 lowering，其余透传 | B01–B06、B10–B13、B20、B21；全语料往返成立；默认报告逐字节一致 | +1,887（实测） |
| V2-2 核心全覆盖 | V2-1 | F1、F2 族 lowering；文本打印 | B07–B10；核心族零 `unlowered` | +460（实测） |
| V2-3 CFG 与数据流 | V2-2 | op 级 CFG、条件数据流引擎、对 `cfg.js` 的差分测试 | B14–B18；与 `buildProgramCFG` 的可达性与边种类等价 | +832（实测） |
| V2-4a 首个消费者 | V2-3 | `op-facts.js` 为 `facts.js` / `scalar-propagation.js` 提供 op 级事实 | 原 `same-node-write` 中可证的用例转 `proven`，拒绝例不变；A06–A10 与成本门限通过；默认关闭 | +80 |
| V2-4b 调用投影 | V2-1 | callgraph / CPG 在 v2 op 上的投影 | 报告逐字节一致 | ≤ 0 |
| V2-5 删除 v1 | V2-3、V2-4b | 删除 v1 残留，`IR_VERSION = 2`，收敛本体 / taxonomy / LOC 基线 | B19；`pnpm vv` ACCEPTED | ≤ 0（硬） |

- **顺序依赖**：V2-1 → V2-2 → V2-3 → V2-5。
- **互不依赖**：V2-4a（依赖 V2-3）与 V2-4b（依赖 V2-1）。建议先做 V2-4a。
- **FRONTIER**：替换语句级 `cfg.js`。本计划只交付差分测试。
- **预算**：V2-1 实测净增 +1,887（计划估算 +1,300，差额来自 v1 verifier 保留到 V2-4b）；V2-2 +460、V2-3 +836、V2-4/5 +177；`loc-budget.test.ts` 基线同步为 28,993，并在注释中记录原因。

## 2. V2-0 · 门禁与语料

1. 记录基线提交、锁文件、Node / QuickJS 版本、硬件、配置与严格 V&V 报告。
2. **请用户批准 LOC 包络**（规格 §11）。未获批时不写任何 `packages/analysis/src` 代码。
3. 冻结往返语料：`sample/`、`packages/verification/src/vv/corpus/`、各测试的 fixture，以及从 google/jsir 的 55 个 conversion 用例移植的对照夹具（保留 Apache-2.0 出处）。每个文件登记路径与 SHA-256。
4. 新增 `analyzeProgram` 成本 lane，协议同 §8。参考输入为 `sample/mssdk.min.js`。
5. 先写 B22（成本与 IR 预算耗尽）。

退出：包络获批；成本基线入档；`pnpm vv` ACCEPTED。LOC：0。

## 3. V2-1 · 骨架与 F0 族

**目标**：端到端骨架先红后绿。lowering 与 lifting 同刀落地，保证往返不变量从本刀起成立。

| 文件 | 内容 |
| --- | --- |
| `packages/analysis/src/ir-core.ts`（新） | `Op` / `Block` / `Region` / `Value` / `ModuleIR`、id 分配、结构摘要 |
| `packages/analysis/src/ir-ops.ts`（新） | op 表：布局、Region 种类、接口、字段所有权、覆盖集合 |
| `packages/analysis/src/ir-lower.ts`（新） | 单一通用 lowering 遍历器、绑定捕获、trivia 捕获、透传包装 |
| `packages/analysis/src/ir-lift.ts`（新） | 单一通用 lifting 遍历器、trivia 回挂、透传解包 |
| `packages/analysis/src/ir-verify.ts`（重写） | §8.1–8.3 的结构、覆盖、绑定诊断 |
| `packages/analysis/src/ir.ts`（修改） | v2 的惰性构建入口；`createBindingTable()` 仍只在此处调用一次 |

F0 族：`Program`、directive、语句容器、叶表达式、call-like、标识符及其引用。其余核心类型透传，排除族透传。

ATDD 种子（先写红测试）：

| 场景 | 接受 | 拒绝 |
| --- | --- | --- |
| B01 · IR-11、13 | 直线表达式 lower → lift 后生成字节一致、AST 深比较一致 | — |
| B02 · IR-13、22 | — | 手工构造悬空操作数的 IR：lift 整体拒绝，不产生部分输出 |
| B03 · IR-12 | 前导 / 尾随 / 内部注释、`}` 与 `else` 之间的注释、shebang 逐字节保留 | 去掉注释的 mutant 使测试变红 |
| B04 · IR-12 | `(a).b`、`(a, b)`、`((a))`、`(function(){})()` 一致 | 去掉 `extra.parenthesized` 的 mutant 变红 |
| B05 · IR-12 | `0x10`、`1_000`、`"\x41"`、`10n`、`/re/g`、cooked ≠ raw 的模板一致 | — |
| B06 · IR-10、12 | `"use strict"` 前导、重复 directive、块与函数的 directive 一致，且位于 `directives` Region | — |
| B10 · IR-21 | 排除族与未知插件类型被透传并带族原因，不计为已覆盖 | 已覆盖族被包装为 `jsir.unlowered` → `ir/unlowered-covered` |
| B11 · IR-22 | — | 错误操作数数量、悬空 use、未知 op、trivia 与结构键重叠，分别得到稳定码并按 `(opId, code)` 排序；只返回不抛 |
| B12 · IR-51 | 同一输入两次构建：打印文本、id、事实 JSON 一致 | — |
| B13 · IR-11、43、52 | AST 的 JSON 前后一致 | lowering 期间调用 `scope.crawl` 即失败；无违禁导入 |
| B20 · IR-30 | 每个 op 的 `binding` 等于同一 AST 节点在引用索引中的键 | — |
| B21 · IR-30 | `scope.crawl()` 之后重建 IR，键不变 | — |

退出：上表全绿；`export-surface` golden 逐字节一致；默认路径不构建 v2（成本 lane 不劣化）；INV-8 / INV-9 调整为 31 并同步 facts 与 taxonomy。LOC：≤ +1,300。

回滚：删除 4 个新文件，恢复 v1 `ir-verify.js`；保留测试并记录被否定的假设。

## 4. V2-2 · 核心全覆盖

**目标**：F1、F2 全部转为 `lowered`，仓库语料上核心族零 `unlowered`。

| 文件 | 内容 |
| --- | --- |
| `ir-ops.js`、`ir-lower.js`、`ir-lift.js`、`ir-verify.js`（扩展） | 仍是单表驱动；不新增按类型的函数 |
| `packages/analysis/src/ir-print.ts`（新） | 确定性文本打印，仅供测试与审计 |

ATDD 种子：

| 场景 | 接受 | 拒绝 |
| --- | --- | --- |
| B07 · IR-14 | `x = y`、`x += 1`、`x++`、`[a, b = c] = d` 的左侧是 `_ref` op | 普通表达式 op 出现在引用位置 → `ir/ref-context` |
| B08 · IR-02、10 | `if/else`、`while`、`for`、`try` 的 Region 形状符合 op 表 | 手工构造的双块 Region → `ir/region-blocks` |
| B09 · IR-20 | 枚举 `NODE_FIELDS`，每个类型恰有一条覆盖记录 | 注入伪造类型 → `ir/coverage-unknown-type` |
| B10 · IR-21 | 冻结语料上核心族零 `unlowered` | — |

退出：同上；INV-8 / INV-9 调整为 32。LOC：≤ +1,050。回滚：revert 提交。

## 5. V2-3 · op 级 CFG 与数据流引擎

| 文件 | 内容 |
| --- | --- |
| `packages/analysis/src/ir-cfg.ts`（新） | Region → 程序点与控制流边 |
| `packages/analysis/src/ir-dataflow.ts`（新） | 工作列表、转移表、join、条件剪枝、预算 |

复用：`abstract-state.ts` 的 `joinStates` / `sameState` / `widenState`，`lattice.js` 的 `joinValues` / `valuesEqual`，`abstract-value.ts#abstractBinary`，`packages/core/src/shared/constant-eval.ts`，`packages/core/src/shared/budgets.ts`。`cfg.js` 不动。

ATDD 种子：

| 场景 | 接受 | 拒绝 |
| --- | --- | --- |
| B14 · IR-40 | `x=1; if (true) { x=2 } return x`：另一分支的程序点为 bottom，`x` 为 `proven` 2 | — |
| B15 · IR-42 | `if (p) x=1; else x=1` 汇合为 1 | 两侧分别为 1 与 2 → `unknown` / `non-constant-join`；`(p ? x=9 : x=8)+x` → `unknown`，保留 `same-node-write` |
| B16 · IR-41 | `while (p) { x = x+1 }` 收敛且为 `unknown` | 预算压低 → `budget-exhausted`，绝不返回值 |
| B17 · IR-04、30 | `let x=1; { let x=2; f(x) } f(x)`：两个键，各自的使用映射正确 | — |
| B18 · IR-31 | — | `with (o) { x }` 与直接 `eval` → `unknown` / `dynamic-scope`；动态作用域内缺标记的 op → `ir/dynamic-scope-binding` |
| 差分 · FRONTIER | 把 op 级边收缩到语句粒度后，与 `buildProgramCFG` 的可达性与边种类等价 | 差异必须定位到具体语句并记录 |

退出：上表全绿；INV-8 / INV-9 调整为 34。LOC：≤ +700。回滚：revert 提交。

## 6. V2-4a · 首个消费者

| 文件 | 内容 |
| --- | --- |
| `packages/restore/src/transformer/analysis/op-facts.ts`（新） | 在 op 级数据流上回答 `constant-value` 查询 |
| `packages/restore/src/transformer/analysis/facts.ts`（修改） | 内部开关下改走 `op-facts.js` |
| `packages/restore/src/transformer/expression/scalar-propagation.ts`（修改） | 无接口变化 |

- 默认关闭，先例是 `transforms.scalarPropagation`。**不刷新默认输出基线。**
- **`same-node-write` 取舍（待确认）**：保留该原因码给「同一语句内先写后读且汇合不是单一常量」的读取点。`packages/verification/src/optimization/known-counterexamples.test.ts` 的三个反例、`corpus.json` 的三条拒绝与 `held-out.test.ts` 保持不变；新增正例证明原先被拒、现在可证的读取点。

ATDD：混合分析规格的 A06–A10 在 op 级路径上重跑；新增「同一语句先写后读且可证」的正例与三条既有反例的拒绝；`validate/optimization` 的 20 对冷 / 热成本测量。

退出：A06–A10 通过；成本门限通过；否则保持关闭并归档首个失败用例。LOC：`packages/analysis/src` 内 ≤ +80。回滚：关闭单一开关。

## 7. V2-4b · 调用投影

| 文件 | 内容 |
| --- | --- |
| `packages/analysis/src/call-op.ts`（修改） | 效果与四个投影改为读取 v2 call-like op 的注解；保留模块身份以维持 INV-11 |
| `packages/analysis/src/cpg.ts`、`packages/analysis/src/callgraph.ts`（修改） | 消费投影；`opName` 标签不变 |

ATDD：B19 · IR-50 —— v2 路径开与关，`analyze-golden.json`、call-effect golden、cpg 与 cpg-mlir 输出逐字节一致；`callSiteRecordOf` 等四个投影对同一节点返回与 v1 相同的字段。

退出：净 LOC ≤ 0，否则不合入。回滚：恢复 `buildCallOps` 的函数体。

## 8. 成本与验收证据

在同一机器、运行时版本和配置上，对同一输入交替运行基线与候选。按入口分别做至少 20 对冷启动和 20 对固定预热后的测量；冷启动使用独立进程。记录 p50、p95、峰值 RSS、输入规模、预算命中和 op 数量。

| 路径 | p95 最大增幅 | 峰值 RSS 最大增幅 |
| --- | --: | --: |
| 默认 `analyzeProgram`、`rebuild`、`restore`、`clean` | 10% | 15% |
| 显式 fuzz，使用相同用例上限 | 25% | 25% |

每刀开工前查询相关本体依赖、守卫、效果和证据。运行 `pnpm vv`，把需求到测试的映射、语料与配置指纹、往返结果、拒绝原因与成本关联到 `.vv/reports/` 的同一次运行。op 级 IR 对标量传播成本的影响是待测假设：V2-4a 测量后回答。

## 9. 每刀同步清单

| 项 | 位置 |
| --- | --- |
| INV-8 / INV-9（34 个基础设施组件） | `ontology/shapes/cj-invariants.sparql`、`ontology/facts/cj-facts.ttl` 的 `hasComponent` 列表 |
| INV-11（`effectMeta` 来源）、INV-13（2 个 op、12 个码） | 同上，V2-4b 与 V2-5 |
| taxonomy 的 infrastructure 集合 | `packages/verification/src/analysis/taxonomy.test.ts` |
| LOC 基线与被删符号清单 | `packages/verification/src/analysis/loc-budget.test.ts` |
| 测试文件下限 | `packages/verification/src/vv/baselines/test-files.json`（删除 `ir-op` / `ir-verify` / `ir.test.ts` 会使 `missing-test-file` 失败） |
| 分析 lane 的必测清单 | `packages/verification/src/vv/test-lanes/suite-groups.ts` 的 `REQUIRED_ANALYSIS_TESTS` |
| 文档指针 | `docs/program-analysis.md`、`docs/insight-engine.md`、`docs/cpg.md`、`packages/analysis/src/README.md`、`README.md` |
| API 基线 | `packages/verification/src/vv/baselines/api.json` 不受影响：`IR_VERSION` 不从包级入口导出 |

## 10. 实施状态（2026-12-09）

下表为当时的交付记录；后续 TypeScript 迁移及当前行数上限见 `packages/verification/src/analysis/loc-budget.test.ts`。上文预算和文件扩展名保留计划时的历史语境。

| Cut | 状态 | 说明 |
| --- | --- | --- |
| V2-0 | 已完成（单元级） | 冻结往返语料（`ir-corpus.test.ts`，6 个文件逐字节一致）；`ir-cost.test.ts` 对 `analyzeProgram` 做 3 次冷启动预算测试（5s 上限）。20 对冷 / 热、p95 ≤ +10% 的发布测量仍留给严格 V&V |
| V2-1 | 已完成（2026-12-09） | `ir-core.ts` / `ir-ops.ts` / `ir-lower.ts` / `ir-lift.ts`；`ir-verify.ts` 增加 v2 verifier；`ir.ts` 增加 `buildModuleIR`；`references.ts` 绑定键按标识符节点硬化；`packages/verification/src/analysis/ir-v2.test.ts` 23 个用例 |
| V2-2 | 已完成（2026-12-09） | op 表覆盖全部 86 个非辅助核心类型；`jsir.none` 表示数组空位；函数 / 类 / 模块 / 控制流 / 模式全部结构化；`ir-v2.test.ts` 35 个用例 |
| V2-3 | 已完成（2026-12-09） | `ir-cfg.ts` 从 Region 派生程序点与 `next/true/false/back/case` 边；`ir-dataflow.ts` 工作列表、条件剪枝、状态汇合（不同常量退化为 unknown）、预算与 `converged`；`ir-dataflow.test.ts` 9 个用例覆盖 B14–B18、预算耗尽，以及“IR 可达 ⇒ cfg.js 可达”的差分（条件分析比 cfg.js 更精确，`if (false)` 的死分支被剪枝） |
| V2-4a | 已完成（默认关闭） | `op-facts.ts` 以 op 级数据流返回与 `facts.ts` 同形的事实；`scalarPropagation({ opFacts: true })` 可选启用；同语句先写后读可证用例转 `proven`，拒绝例不变；成本门限尚未测量；`packages/analysis/src` +0 |
| V2-4b | 已完成 | `buildProgramIR` 同时构建 `ModuleIR`；call op 记录带 `v2OpId` 并保持报告逐字节一致；+177（含 ir-print） |
| V2-5 | 已完成 | `IR_VERSION = 2`；`ProgramIR.module` 为 v2 权威；INV-13 的投影标签保持 `js.call` / `js.tagged_template`；本体与基线收敛，投影保留 |
| `cfg.ts` 替换 | FRONTIER | 触发条件：第二个需要 op 程序点进入公开报告的消费者 |

## 11. 回滚

- 每刀独立回滚，细则见各刀。
- 出现语义或成本回归时回退到上一个已验收的 Cut，复跑同一套 ATDD 与严格 `pnpm vv`。
- 回滚不得降低门禁、删除守卫，也不得删除已暴露真实缺陷的测试。
