# CJIR v2：设计 / 规格 / 计划（参考 google/jsir）

**结论：这是 2026-12-09 的用户派工说明，只交付三份 CJIR v2 文档（设计、规格、开发计划）及其同步改动；不作为当前架构或进度证据。**

阅读顺序：先看交付范围与已拍板决策，再按步骤核对三份文档与同步改动，最后看验证命令。

```text
结论：一次文档交付任务——用三份文档定义 CJIR v2（历史派工说明）
│
├── 交付物      analysis-ir-design.md（设计）、analysis-ir.md（v2 规格）、analysis-ir-development-plan.md（计划）
├── 已拍板      可逆设计先分析后变换；原地替换 v1；Op 全覆盖分 Cut；本次只改文档与同步改动
└── 不做什么    不改历史快照中的 src / tests / ontology；文档阶段不加未落地的本体词汇；不提交除非用户要求
```

## Context

- 仓库已有 **CJIR v1**（`docs/analysis-ir.md` + 历史快照中的 src/insights/ir.js / ir-verify.js / call-op.js）：MLIR 形状的**只读投影式** IR，只有 `js.call` 与 `js.tagged_template` 两个 op，绑定到 `cfg.js` 的语句级 CFG；SSA / Region / lowering 明确列为 NO-GO。
- v1 的结构性缺口（设计文档 §1 要带出处）：① 250 个 Babel 节点类型里只有 2 个有 op；② 数据流是语句粒度，语句内求值顺序不可见，造成 `facts.js` 的 `same-node-write` 与 `hybrid-analysis.js#uniqueDefinition` 的同节点拒绝；③ 没有表达式级 use-def、Region、SSA；④ 源码保真不保留（`source-text-not-preserved`）。
- google/jsir（Apache-2.0，`main` 于 2026-12-09 抓取）可借鉴的核心：每个 AST 节点一个 op（后序）、SSA value、l-value / r-value 拆分、Region 表达结构化控制流（`expr_region_end` / `exprs_region_end`）、流敏感 + 条件数据流、可无损提升回源码。
- **本次交付只有三份文档**，落在 `docs/`，不改历史快照中的 `src/`、`tests/`、`ontology/`。

## 已拍板的决策（用户，2026-12-09）

| 决策 | 取值 |
| --- | --- |
| 定位 | 可逆设计，先分析后变换：第一天起机器验证「AST→IR→AST 无损往返」；首批消费者是数据流分析；restore 变换仍改 Babel AST，变换 pass 另立规格 |
| 代码落点 | 原地替换 v1：`packages/analysis/src/` 顶层，`IR_VERSION → 2`，迁移 CPG / callgraph / taint / type-system / dug / `index.js` |
| Op 覆盖 | 全覆盖为目标，分 Cut 交付；中间 Cut 的未覆盖节点用不透明透传 op 保底 |
| 本次范围 | 三份文档；按 AGENTS.md 复核本体事实并更新 CHANGELOG |

## 执行步骤

### 1. 新建 `docs/analysis-ir-design.md`（设计）

回答「为什么这样设计」。章节与必须写进去的内容：

| § | 内容 |
| --- | --- |
| 0 | 状态、摘要、到规格与计划的链接 |
| 1 | v1 缺口及实测出处（2/250 个 op；`facts.js:50` 的 `same-node-write`；`hybrid-analysis.js#uniqueDefinition`；三套支配者实现：`packages/analysis/src/cfa.ts` / `packages/analysis/src/cdg.ts` / `packages/restore/src/transformer/control-flow/dominator-tree.ts`） |
| 2 | 目标与非目标（可逆、先分析后变换） |
| 3 | google/jsir 借鉴矩阵：**采纳**（op-per-node 后序、SSA 结果、l-value/r-value、Region 种类与 `*_region_end`、接口即 trait、流敏感条件数据流）；**调整**（见下表）；**不采纳**（MLIR 运行时 / Bazel / TableGen、`!jsir.any` 之外的类型系统、IR 内置 QuickJS 动态常量、变换 pass） |
| 4 | 三个平面：**结构**（分析用的语义属性）/ **trivia**（Babel `extra`、注释、位置，原样搬运）/ **注解**（分析派生、按快照版本化、可失效，对齐 `program-analysis.md` 的事实合同） |
| 5 | Op 模型：`Op / Block / Region / Value / ModuleIR`，纯 JS 对象；每个 Region 恰好一个 Block；块种类由终结符决定 |
| 6 | l-value / r-value 与绑定身份 |
| 7 | 按语法族覆盖 + 透传 op |
| 8 | 「无损」的定义与三重 oracle（见下） |
| 9 | Region → op 级 CFG；与 `cfg.js` 的关系（FRONTIER） |
| 10 | 数据流引擎：每个 op 前后一个程序点、工作列表、join、条件剪枝、预算、fail-closed |
| 11 | 消费者经投影迁移 |
| 12 | 被否决的方案（双 dialect、把 AST 节点塞进 trivia、子目录、替换 `cfg.js`、深冻结 IR） |
| 13 | 风险与开放问题（R1–R13，见下） |
| 14 | 已拍板 |

**相对 JSIR 的 cj 专属调整**（设计文档 §3 表格的核心）：

| 项 | JSIR | CJIR v2 | 理由 |
| --- | --- | --- | --- |
| 标识符身份 | 只有 `name` 字符串 | `identifier` op 带 lowering 时解析的 `binding` 属性（`x#bN` / `global:x`），`with` / 直接 `eval` 下带 `dynamic-scope` 标记 | 同名遮蔽成为结构事实；绑定身份的唯一所有者仍是 `references.js#createBindingTable` 与 `op-symbol.js` |
| 无损的定义 | 源码文本一致（99.9%） | `generate(lift(lower(parse(src))))` 与 `generate(parse(src))` **逐字节一致**（仓库现有 generator 选项）+ 归一化 AST 深比较 + 封闭运行时 QuickJS 行为等价 | cj 本来就声明 `source-text-not-preserved`；生成字节一致连带覆盖注释、括号、字面量原始拼写、directive |
| 覆盖性 | 无机器检查 | **节点覆盖不变量**：`Object.keys(@babel/types NODE_FIELDS)` 的每个类型要么被 lowering，要么带稳定的族原因（JSX / TS / Flow / experimental）被排除 | `parserPlugins` 可由 CLI 配置，任意节点类型都可能出现 |
| 中间阶段的完整性 | — | `jsir.unlowered` 透传 op；已声明覆盖的族里出现它即 `ir/unlowered-covered` | 让往返不变量在每一刀都成立 |
| dialect | `jsir.*` + `jshir.*` | **单一 dialect `jsir.*`**；mnemonic = snake_case(Babel 类型) + 角色后缀（`_ref`） | 结构 vs 平铺已由 Region 种类与接口表达；op 表保留一列「JSIR 对应 op」以便移植其 55 个 conversion 用例作对照夹具 |
| 变量 | 按名字的符号 | 同 JSIR：变量是符号，不是 SSA | 与 v1 `Value` 模型及抽象状态 `Map<bindingKey, AbstractValue>` 连续 |

### 2. 原地重写 `docs/analysis-ir.md` 为 v2 规格

规范性合同。**状态头必须如实写明：代码仍是 v1（IR-0a/0b/1/3 已实现），v2 尚未落地**。章节：

| § | 内容 |
| --- | --- |
| 0 | 状态与摘要 |
| 1 | 范围与非目标 |
| 2 | 术语 |
| 3 | 规范需求 `IR-01…IR-6x`（0x 模型与平面；1x lowering / lifting / 往返；2x 覆盖 / 透传 / verifier；3x 绑定与动态作用域；4x CFG 与数据流；5x 兼容 / 确定性 / 只读；6x 预算 / 成本 / 本体） |
| 4 | Op / Block / Region / Value / ModuleIR 与三平面的 schema |
| 5 | Op 集合与语法族（F0 语句容器 / 叶表达式 / call-like；F1 其余表达式、pattern、声明、模块；F2 控制流 Region、函数、类；排除族） |
| 6 | `binding` 属性与动态作用域 |
| 7 | lowering / lifting 合同；无损定义；**trivia 字段所有权**：`NODE_FIELDS` 的每个字段恰好一个所有者（结构 或 trivia），verifier 检查两集合不相交 |
| 8 | Verifier：稳定 `ir/` 码、fail-closed（返回诊断不抛异常、按 `(opId, code)` 排序）；v1 的 12 个码保留给投影；v1 规格里承诺但未实现的 `ir/coverage-*` 与跨层码作为「计划中」延续，不静默丢弃 |
| 9 | op 级 CFG 与数据流事实合同（`proven` / `unknown` / `contradicted` + 稳定原因码） |
| 10 | 兼容性与公共面：默认报告逐字节一致；`report.cpg` 里的 `js.call` / `js.tagged_template` 作为投影标签保持不变；不暴露 `--ir` |
| 11 | 预算与门禁 |
| 12 | 本体增量（按 Cut；代码落地前不加词汇） |
| 13 | 回滚 |
| 附录 A | v1 仍有效的合同（schema、12 个诊断码、H1–H4、CPG §13、INSIGHT §14）+ v1→v2 决策映射表 |
| 附录 B | 节点类型与字段覆盖清单 |
| 附录 C | 诊断码与原因码索引 |

**v1 → v2 决策映射**（附录 A 的核心）：保持 NO-GO 的有嵌入 MLIR 运行时、修改 AST / 执行输入 / 创建 VM、第二套效果模型或 oracle、新分析层、`--ir`；本规格内保持 NO-GO 的是变换 pass 与 planner；部分解除的有 SSA（仅表达式结果，变量仍是符号）、Region（解除，block arguments 仍 NO-GO）、lowering（解除）；仍为 FRONTIER 的有 IR-2 AnalysisManager / PassPipeline 与跨轮稳定身份；`cfg.js` 的替换新增为 FRONTIER。

### 3. 新建 `docs/analysis-ir-development-plan.md`（计划）

沿用 `hybrid-analysis-optimization-*` 的写法（Cut 表、每刀一节、成本证据、实施状态）。

| Cut | 交付 | 退出条件 | LOC 上限（待批准） |
| --- | --- | --- | --- |
| V2-0 | 批准预算包络；冻结往返语料（路径 + 哈希）；新增 `analyzeProgram` 成本 lane | 包络获批；成本基线记录；语料冻结 | 0 |
| V2-1 | 端到端骨架 + F0 族；其余透传；新增 `ir-core.js` / `ir-ops.js` / `ir-lower.js` / `ir-lift.js`，重写 `ir-verify.js`，改 `ir.js` | lowering 与 lifting 同刀落地；全语料往返成立；默认报告逐字节一致 | +1,300 |
| V2-2 | 核心全覆盖（F1、F2）+ `ir-print.js` | 核心族零 `unlowered` | +1,050 |
| V2-3 | op 级 CFG + 条件数据流引擎：`ir-cfg.js` / `ir-dataflow.js`；对 `cfg.js` 的差分测试 | 可达性与边种类等价；`cfg.js` 不动 | +700 |
| V2-4a | 首个消费者：`packages/restore/src/transformer/analysis/op-facts.ts`，接 `facts.ts` / `scalar-propagation.ts` | 原 `same-node-write` 中可证的用例转 `proven`，拒绝例不变；A06–A10 与成本门限通过；默认关闭 | +80 |
| V2-4b | callgraph / CPG 在 v2 op 上的投影：`call-op.js` / `cpg.js` / `callgraph.js` | 报告逐字节一致 | ≤ 0 |
| V2-5 | 删除 v1 残留，`IR_VERSION = 2`，收敛本体 / taxonomy / LOC 基线 | `pnpm vv` ACCEPTED | ≤ 0（硬） |

依赖：V2-1 → V2-2 → V2-3 → V2-5 顺序；V2-4a 依赖 V2-3，V2-4b 依赖 V2-1，二者互不依赖。计划里还要有：每刀的 ATDD 种子（接受 **与** 拒绝，按 AGENTS.md）、每刀同步清单（INV-8/9/11/13、taxonomy 集合、LOC 基线、`test-files.json`、`REQUIRED_ANALYSIS_TESTS`、文档指针）、成本协议（20 对冷 / 热，p95 ≤ +10%，RSS ≤ +15%）、实施状态表（全部未开始）。

ATDD 场景 `B01–B22` 覆盖：往返一致、悬空操作数拒绝、注释 / 括号 / 原始字面量 / directive 保留（含让测试变红的 mutant）、l-value 误用、Region 形状、覆盖拒绝、透传拒绝、结构诊断、确定性、只读且不 `crawl`、条件数据流（`if (true)` 剪枝、join、循环不动点、预算耗尽）、遮蔽绑定、动态作用域、报告逐字节一致、绑定键差分、成本与预算。

**风险表 R1–R13 要进设计文档**，其中三条需要在计划里写成显式规则：

- **R1 LOC 门禁**：`loc-budget.test.js` 当前 25,633 / 25,750，只剩 117 行；估算净增约 +2,590（±40%，评审估计，非实测），即基线约 28,300。**在现行基线下这项工作是被阻断的**，V2-0 的第一件事就是请你批准包络。
- **R2 不得绕过门禁**：不用 `packages/analysis/src/<子目录>/`、也不把 op 表做成 JSON 来躲开非递归的 LOC 统计、taxonomy 登记与 INV-8 前缀检查。
- **R3 `same-node-write`**：op 级精度不会自动让 `packages/verification/src/optimization/known-counterexamples.test.ts` 的三个反例变可证；建议保留该原因码给仍不可证的同语句先写后读，只让可证用例从 `unknown` 转 `proven`。这是合同取舍，计划里标为「待你确认」。

其余：绑定键按首次调用顺序编号（lowering 不得抢在 `extractReferences` 之前调用 `keyOf`）；`scope.crawl()` 会换 Binding 对象身份（lowering 不 crawl，绑定以字符串捕获）；默认路径不构建 v2（惰性）；`ir.js` 必须恰好含一处 `createBindingTable()`；dead-code lane 把导出视为已使用（无测试的 v2 模块不得合入）；op 级 IR 对标量传播成本的影响是待测假设，不是承诺。

### 4. 同步改动（保持文档链一致）

| 文件 | 改动 |
| --- | --- |
| `CHANGELOG.md` | `## [Unreleased]` → `### 变更（Changed）` 下新增 `#### CJIR v2 设计、规格与开发计划（2026-12-09）`，并说明本体复核结论 |
| `docs/program-analysis.md:6` | 指针改为：v1 仍是现行实现合同，v2 规格与计划见新文档 |
| `README.md:842` | IR 状态行加同样的指针 |
| `docs/analysis-ir.md:4` | 顺手修正过期的基线数字（25,450 / 25,306 → 25,750 / 25,633） |

- **本体不新增事实**：按 v1 §10「词汇不得先于代码」，文档阶段不加 `OpDefinition` / `AnalysisInfrastructure` 个体；逐刀的本体增量写进计划。AGENTS.md 要求的复核结论（无受影响事实）记入 CHANGELOG 条目。
- `docs/insight-engine.md`、`docs/cpg.md`、`packages/analysis/src/README.md` 里对 v1 的描述在代码落地前仍然为真，不改。
- 调研快照中的 `tests/agent-text/inventory.tsv:30` 字节数已过期，且当前仓库没有该路径；它不属于现行门禁，不改。
- 不提交：除非你要求，否则只改工作区。当前工作区除 `s1.js` / `s2.js` 外是干净的。

## 验证

1. `git status --short`：只应出现三份文档、CHANGELOG、README、`docs/program-analysis.md` 的改动（外加已有的未跟踪文件）。
2. `pnpm exec oxfmt --check docs README.md CHANGELOG.md`：格式 lane。
3. `pnpm vv:detect`：`check/documentation`（相对链接全部可达）与 `check/ontology` 必须通过。
4. 人工核对：`docs/analysis-ir.md` 的状态头没有声称任何 v2 代码已实现；附录 A 覆盖了旧规格的全部规范性章节；三份文档之间的链接与 Cut 编号一致。
