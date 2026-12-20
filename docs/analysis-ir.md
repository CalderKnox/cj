# CJ Analysis IR（CJIR）规格

**CJIR v2 同时表示程序结构与求值顺序。验收需要两类证据。** 往返测试检查源码能否保真恢复，控制流和数据流测试检查分析能否正确解释程序。往返成功仍可能遗漏求值顺序错误。

- 状态：**V2-0（单元级）与 V2-1–V2-5 已实现**（冻结往返语料与冷启动成本 lane、骨架、全部核心节点覆盖、op 级 CFG 与条件数据流、op 事实与消费者投影）；`ProgramIR` 版本为 2；存在 Program NodePath 时附带 `ModuleIR`，否则为 `null`，call op 记录是 v2 call-like op 的投影。20 对冷 / 热、p95 ≤ +10% 的发布测量仍留给严格 V&V。v1 的注解合同（12 个诊断码、H1–H4）继续有效，见[附录 A](#附录-av1-现行合同与决策映射)。
- 当前基线：`packages/analysis/src` 的行数由 `packages/verification/src/analysis/loc-budget.test.ts` 的硬预算约束，当前上限与每次增量的原因记录在该测试里；各 Cut 的实际增量见[开发计划](analysis-ir-development-plan.md#10-实施状态2026-12-09)。
- 相关：[设计](analysis-ir-design.md)、[开发计划](analysis-ir-development-plan.md)、[程序分析](program-analysis.md)、[CPG](cpg.md)。
- 参考：[google/jsir](https://github.com/google/jsir)（Apache-2.0）。
- 原则：**采用 MLIR 的契约，不采用 MLIR 的运行时**。任何新增面必须由已证明的 split authority 或不可表达不变量驱动，并在同一 Cut 删除被替代的代码。

## 0. 结论摘要

1. CJIR v2 是与 Babel AST 近似一一对应的结构化 IR：每个节点（按角色）一个 op，直线代码是后序遍历，表达式的值是 SSA 结果，控制流用 Region 表达。
2. v2 可逆：`generate(lift(lower(ast)))` 与 `generate(ast)` 在仓库生成器选项下逐字节一致，是每一刀都成立的不变量。
3. 每个 op 分为结构、trivia、注解三个互不重叠的平面。
4. 数据流分析在每个 op 前后设程序点，支持流敏感与条件分析，遵守现有事实合同。
5. v2 原地替换 v1：位于 `packages/analysis/src` 顶层；消费者经投影迁移；默认报告逐字节不变。
6. 变换 pass 不在本规格内。

## 1. 范围与非目标

### 1.1 范围内

- 只读的 `ModuleIR` / `Op` / `Block` / `Region` / `Value` 模型与 op 表。
- AST → IR 的 lowering、IR → AST 的 lifting，以及往返不变量。
- 节点覆盖记录与透传 op。
- Verifier、确定性文本打印。
- op 级 CFG 与流敏感、条件数据流引擎。
- 既有消费者（`packages/restore/src/transformer/analysis/facts.ts`、callgraph、CPG）经投影迁移。

### 1.2 非目标

| 非目标 | 原因 |
| --- | --- |
| 变换 pass、Pattern Rewrite、PassManager、planner | 另立规格；本规格只保证 IR 不妨碍它 |
| 嵌入 LLVM / MLIR 运行时、TableGen、Bazel | 纯 ESM、无本地依赖、无构建步骤 |
| 修改 AST、执行输入、创建 VM | 与 `docs/program-analysis.md` 的只读合同冲突；lift 返回新节点 |
| 第二套效果模型、解析器、求值器或等价 oracle | 单一权威不变 |
| 新的分析层 | IR 是基础设施；`packages/analysis/src/taxonomy.ts` 的 MECE 层不变 |
| 变量 SSA、phi、block arguments | 见设计 §5 |
| 替换语句级 `packages/analysis/src/cfg.ts` | FRONTIER（设计 §9） |
| IR 内置动态求值 | `packages/analysis/src**` 不得导入 `engine/` |
| 公开 API 或 CLI 变化，包括 `--ir` | v1 决定延续：出现第二个消费者前不暴露 |
| 跨轮稳定身份 | FRONTIER：op 身份只在一次快照内稳定 |

## 2. 术语

| 术语 | 含义 |
| --- | --- |
| 快照 | 一次 `parse` 得到的 AST，由 `sourceHash` 与 `astVersion` 标识 |
| 角色 | 同一节点类型在不同字段位置上的语法角色，例如 `Identifier` 作为读取值与作为赋值目标 |
| 引用 op | `LayoutRole` 为 `ref` 的 op（名称以 `_ref` 结尾，集合见 `packages/analysis/src/ir-ops.ts` 的 `REF_OPS`） |
| 程序点 | 每个 op 的入口与出口 |
| 透传 | 未覆盖的节点被包装为 `jsir.unlowered`，提升时原样返回 |
| 投影 | 从 v2 op 派生 v1 形状记录的只读函数 |

## 3. 规范需求

| ID | 必须满足的行为 |
| --- | --- |
| IR-01 | 每个 op 的结构、trivia、注解三个平面的键集合两两不相交。结构属性可 JSON 序列化且不含 AST 节点；未覆盖节点的 AST 只存在于不可序列化的 `origin`。 |
| IR-02 | 每个 Region 恰好一个 Block。Region 的 kind 由其终结符决定。 |
| IR-03 | Value 单赋值。op id 与 value id 在 `ModuleIR` 内各自连续，按确定性的遍历顺序分配。 |
| IR-04 | 变量是按绑定键索引的符号，不是 SSA。`identifier` / `identifier_ref` op 的 `binding` 属性在 lowering 时由现有 binding table 解析。 |
| IR-10 | 节点到 op 的映射由 op 表驱动。lowering 与 lifting 各只有一个通用遍历器，不包含按节点类型分支的函数。 |
| IR-11 | lowering 是 `节点 + 角色 → op` 的纯函数：不修改输入 AST，不调用 `scope.crawl()`，不发起独立遍历，不先于 `extractReferences` 调用 `keyOf`。 |
| IR-12 | trivia 原样搬运：注释（前导、尾随、内部）、`extra`（含 `parenthesized`、`raw`）、位置、`interpreter`。分析不得读取 trivia。 |
| IR-13 | 往返不变量：对任何输入，`generate(lift(lower(ast)))` 与 `generate(ast)` 字节一致；不一致时必须报告稳定原因码，不得静默。 |
| IR-14 | 引用位置只接受引用 op；赋值目标、更新参数、解构模式中的绑定位置必须是 `_ref` op。 |
| IR-20 | 覆盖不变量：`Object.keys(NODE_FIELDS)` 的每个类型在 `NodeCoverage` 中恰好一条记录，状态为 `lowered` 或 `passthrough`，`passthrough` 必须带族原因。 |
| IR-21 | 透传策略：`jsir.unlowered` 只允许出现在 `passthrough` 类型上；已声明 `lowered` 的类型出现它即为错误。排除族的节点不得计为已覆盖。 |
| IR-22 | Verifier fail-closed：返回诊断而不抛异常；诊断码是稳定字符串；按 `(opId, code)` 确定性排序；非法 op 不得静默丢弃。 |
| IR-30 | 绑定键一致：op 的 `binding` 与同一 AST 节点在引用索引中的 `bindingKey` 相同；`scope.crawl()` 之后重建 IR 得到相同的键。 |
| IR-31 | 处于 `with` 或直接 `eval` 影响范围内的标识符 op 带 `scope: "dynamic"`；对其的常量查询返回 `unknown` / `dynamic-scope`。 |
| IR-40 | 条件分析：分支条件被证明为常量时，只沿可行边传播；不可达程序点的状态保持 bottom。 |
| IR-41 | 终止：转移函数单调，值格高度有限。预算耗尽或不收敛时结果为 `unknown`，并带 `budget-exhausted` 或 `not-converged`。 |
| IR-42 | 汇合覆盖所有可行前驱。同一语句内先写后读且汇合不是单一常量时，保留原因码 `same-node-write`。 |
| IR-43 | 分析只读：分析 pass 只写注解平面；运行前后 AST 的 JSON 与 IR 的结构摘要不变。 |
| IR-44 | 数据流事实遵守 `docs/program-analysis.md` 的事实合同：`proven` / `unknown` / `contradicted` 与稳定原因码；`truncated`、`complete: false`、`unknown` 都不是证明。 |
| IR-45 | 调用边界：`Call` / `New` / `OptionalCall` / `TaggedTemplate` 对应的 op 之后，被嵌套函数写入的绑定与未绑定全局（`global:` 前缀）的常量状态降为 `unknown`；非捕获局部常量与只读捕获绑定保持原值。 |
| IR-50 | 默认 `analyzeProgram` 报告逐字节一致；`packages/cj/src/index.ts` 与 `packages/cj/src/cli.ts` 的导出及 arity 不变；不暴露 `--ir`。`report.cpg` 中的 `opName` 词汇保持 `js.call` / `js.tagged_template`。 |
| IR-51 | 确定性：同一输入两次构建得到相同的打印文本、id 与事实 JSON；缓存命中只改变耗时。 |
| IR-52 | 导入边界：`packages/analysis/src**` 不导入 `node:vm`、`quickjs-wasi`、`engine/`、`restore/`、`packages/restore/src/deobfuscate.ts`、`packages/cj/src/cli.ts`；不构造代码。 |
| IR-60 | 预算：每个 Cut 的净 LOC 不超过已批准的上限；不得借助子目录或非 `.js` / `.ts` 文件绕过统计。 |
| IR-61 | 成本：默认路径 p95 增幅 ≤ 10%，峰值 RSS 增幅 ≤ 15%（20 对冷 / 热测量）。 |
| IR-62 | 本体：事实与源码或测试同批更新；代码落地之前不新增词汇。 |

## 4. 模型

### 4.1 单位层级

`ModuleIR` / `IROp` / `IRBlock` / `IRRegion` / `IRValue` 的字段以 `packages/analysis/src/ir-core.ts` 为准。根 op 是 `jsir.program`。`ModuleIR.table` 是共享的 binding table：由调用方经 `options.table` 注入，未注入时由 `packages/analysis/src/ir.ts` 的 `buildProgramIR()` 创建。

### 4.2 三个平面

| 平面 | 字段 | 约束 |
| --- | --- | --- |
| 结构 | `name`、`operands`、`results`、`regions`、`attributes`、`span` | `attributes` 可 JSON 序列化、不含 AST 节点；键集合由 op 表声明 |
| trivia | `trivia` | 原节点的其余自有属性；只允许出现排除族节点与声明的原子类型 |
| 注解 | `annotations` | 以分析 id 为键，带快照版本；分析 pass 的唯一写入面 |

op 表为每个 op 声明结构键。verifier 检查 `trivia` 的键与结构键不相交（`ir/trivia-overlap`）。

### 4.3 Region 种类

Region 的 kind 与终结符以 `packages/analysis/src/ir-ops.ts` 的 `LayoutFieldKind` / `TERMINATORS` 为准。

## 5. Op 集合

单一 dialect `jsir`。命名规则：mnemonic 是 Babel 节点类型的 snake_case，引用角色加 `_ref` 后缀。

### 5.1 语法族与交付

| 族 | 内容 | 交付 |
| --- | --- | --- |
| F0 | 程序与 directive、语句容器、叶表达式、call-like、标识符与其引用 | V2-1 |
| F1 | 其余表达式、pattern、声明、模块 | V2-2 |
| F2 | 控制流 Region、函数、类 | V2-2 |
| 排除 | JSX、TypeScript、Flow、实验性 | 永久透传 |

族的归属由 `ir-ops.ts` 的 `familyOf()` 判定。

### 5.2 Op 表

每个 op 的属性、操作数、Region、终结符与辅助 op 以 `packages/analysis/src/ir-ops.ts` 的 `LAYOUTS` 为准：lowering 与 lifting 都只读这张表。未覆盖的节点（排除族与辅助类型）是 `jsir.unlowered`，`origin` 保存 AST 节点。

### 5.3 与 google/jsir op 集的对应

| 差异 | JSIR | CJIR v2 | 原因 |
| --- | --- | --- | --- |
| dialect | `jsir.*` + `jshir.*` | 单一 `jsir.*` | 设计 §5 |
| 非计算键 | `literal_property` / `literal_key` 属性 | 键本身是 op（`identifier`、字符串 / 数值字面量、`private_name`） | 节点↔op 规则保持机械，lowering / lifting 才能单表驱动 |
| 动态导入 | `jsir.import` | `jsir.import_expression` | 与 Babel 8 节点类型一致 |
| 模块说明符 | 属性数组 | Region 中的 op | 同上 |
| 模板元素 | `template_element` + `template_element_value` | 单个 `template_element {value, tail}` | Babel 的 `value` 不是节点 |
| 文件 | `jsir.file {comments}` | 无；注释随各节点的注释属性进入对应 op 的 trivia | 入口都从 `ast.program` 出发 |
| 标识符 | 只有 `name` | 增加 `binding`、`scope` | 设计 §6 |
| 透传 | 无 | `jsir.unlowered` | 设计 §7 |

### 5.4 接口

接口是查询函数加 verifier 契约，不是行为继承。op 的角色（根、语句、值、引用、终结符）与字段种类由 `packages/analysis/src/ir-ops.ts` 的 `LayoutRole` / `LayoutFieldKind` 声明。

## 6. 绑定属性与动态作用域

- `binding` 是 `createBindingTable().keyOf()` 产生的键：`bN` 或 `global:名字`（访问路径形式 `名字#bN` 仍由 `packages/analysis/src/op-symbol.ts` 组合）；非引用角色（键、标签、成员属性、导入导出名）为 `null`。
- `scope` 取 `"lexical"`、`"dynamic"` 或 `"none"`（非引用角色）。
- 绑定键的编号取决于首次调用顺序。因此 IR 只在引用索引建立之后捕获绑定键，并由测试保证一致性（B20、B21）。`createBindingTable()` 同时按 `binding.identifier` 节点身份回退，使 `scope.crawl()` 之后重建 IR 仍得到相同的键。
- 改写 AST 之后必须重建 IR：旧 IR 上的注解按 `stale-snapshot` 失效，与 `packages/restore/src/transformer/analysis/facts.ts#advance()` 的语义一致。

## 7. Lowering、lifting 与无损

### 7.1 Lowering

1. 对 `ast.program` 做一次遍历。子节点按字段所有权表落为操作数、Region、结构属性或 trivia。
2. 表达式子树输出为后序 op 序列；父 op 通过 value 引用子 op 的结果。
3. `Identifier` 按角色映射：读取 → `identifier`；绑定或赋值目标 → `identifier_ref`；其余 → `binding` 为 `null` 的 `identifier`。
4. 未覆盖的节点包装为 `jsir.unlowered`。

### 7.2 Lifting

1. 结构递归。`stmts` / `stmt` Region 直接映射为语句或语句列表；`expr` / `exprs` Region 从终结符的操作数出发，沿 use-def 链重建表达式树。
2. trivia 原样挂回对应节点。
3. `jsir.unlowered` 返回 `origin` 中的节点。
4. 任何结构错误都使 lift 整体拒绝并返回诊断，不产生部分输出。

### 7.3 无损的定义

| oracle | 断言 |
| --- | --- |
| 生成字节 | `generate(lift(lower(ast))) === generate(ast)`，使用仓库现有 generator 选项 |
| AST 等价 | 去掉位置与 `__clone` 后深比较 |
| 行为等价 | 封闭运行时中对原程序与往返程序做 QuickJS 等价重放（按语料抽样） |

目标：仓库语料上生成字节一致率为 100%。不一致必须带原因码：`roundtrip/bytes`、`roundtrip/ast`、`roundtrip/comment`、`roundtrip/trivia`。

### 7.4 字段所有权

`NODE_FIELDS` 的每个字段恰好有一个所有者：结构（操作数、Region 或属性）或 trivia。不在 `NODE_FIELDS` 中的自有属性（注释、位置、`extra`）全部属于 trivia。字段级所有权由 `packages/analysis/src/ir-ops.ts` 的 op 表声明；类型级的覆盖记录由同一文件的 `coverageRecords()` 从 `NODE_FIELDS` 生成。

- 第七轮加固：`packages/analysis/src/ir-lift.ts` 对 op 容器 / 必需属性 / 属性类型 / segment / region / 子节点做结构校验与循环 / 深度拒绝，trivia 仅允许安全非结构键并以自有属性安装，拒绝 `__proto__` / `type` 改写；`ir-core.ts` 的 `structuralDigest` 对循环 / 过深属性失败关闭并使用带类型标签的规范编码（覆盖 region / block 归属）；`ir-print.ts` 拒绝未知布局与畸形结构、渲染全部 results / 额外 regions、使用类型保留编码；`ir.ts` 拒绝跨 table 的 references 与缺失 cfg 引用。

## 8. Verifier

诊断码是稳定字符串，前缀 `ir/`；按 `(opId, code)` 排序；只返回诊断，不抛异常。

### 8.1 结构、覆盖与绑定诊断（v2 新增）

已登记的码以 `packages/analysis/src/ir-verify.ts` 的 `VERIFIER_CODES_V2` 为准，全部由 `verifyModule()` 产生：`ir/region-exclusive` 拒绝互斥的 Region 与操作数形态同时出现，`ir/key-computed` 拒绝 `computed` 与键 op 种类不一致；`ir/dynamic-scope-binding` 只对带非空绑定的引用生效（标签名、非计算键与 export 标识符不误报），计算属性键按值角色降低以保留绑定与作用域；语句区终结符检查扫描区段内全部 op（含 `jsir.exprs_region_end` 与非尾部位置）而非只看尾部。

### 8.2 注解诊断（v1 的 12 个码延续）

校验对象从 v1 的结构字段变为注解；码集合以同一文件的 `VERIFIER_CODES`（`verifyOp()` / `verifyOps()`）为准。

### 8.3 计划中（v1 规格承诺、尚未实现）

`ir/coverage-op-missing`、`ir/target-not-function`、`ir/target-other-cfg`、`ir/effect-totality`、`ir/callgraph-edge`、`ir/taint-orphan`、`ir/branch-evidence`、`ir/dynamic-match`、`ir/no-transform`。它们随各自的消费者迁移（V2-4a、V2-4b）落地。

## 9. op 级 CFG 与数据流事实

### 9.1 边的派生

边的派生规则见设计 §9。op 级 CFG 由 `packages/analysis/src/ir-cfg.ts` 的 `buildOpCFG()` 从 Region 结构派生；程序点、边种类与输出形状以该文件为准。

- 短路表达式（`&&` / `||` / `??`）的右操作数 Region 与绕过边使用 `true` / `false` 类型：`&&` 右侧为 `true`、绕过为 `false`；`||` 与 `??` 右侧为 `false`、绕过为 `true`。
- `try` / `catch` / `finally` 按完成语义连接：正常完成跳过 `catch` 进入 `finally` / 后续代码；显式 `throw` 与可能隐式抛出的 op（调用类 / `await`、成员读写、标识符解析 / 赋值目标、更新、一元 / 二元强转、模板、spread、解构模式、类、导入、`for-in` / `for-of` 等）进入 `catch` 或经 `finally` 路由；`return` / `throw` / `break` / `continue` 按内层到外层依次经过 `finally`，`finalizer` 的正常完成恢复待完成目标，`finalizer` 内的中止完成覆盖待完成目标。`catch_clause`、`with_statement` 与 `labeled_statement` 的 body 作为运行时 Region 参与边派生。嵌套标签递归解包到目标循环；`do_while` 与带标签块的 `break`/`continue` 通过预计算的 `breakTargetIds`/`continueTargetIds` 参与“是否可正常完成”判定，避免丢失 `finally` 后的边；`jsir.optional_member_expression` 与成员表达式一样列入 `MAY_THROW`。
- 类声明 / 类表达式在 op 层作为运行时 Region：先按源码顺序求值全部计算键，再按源码顺序执行静态初始化器与静态块；方法体、实例字段初始化器与非计算键标识符不求值；静态块总是中止时不产生 `finally` 后的正常边。
- 简单标识符赋值 / 声明（无模式解构）不视为抛出点，以保留 `try { x = 2 } catch { x = 3 }` 这类路径的精度；其余未列出的隐式异常依旧保守视为已知边界。
- `switch` 的 `case` / `default` 全部直接从 `switch` op 可达，并保留 case 串行失败与 fallthrough 边；边按 `(from, to, kind)` 去重，保持确定性输出。
- 无 `test` 的 `for (init;; update)` 只从 `init` 进入 `body`，`body` 经 `update` 回边到 `body` 而不重跑 `init`，且不产生无条件的循环后出口边（仅 `break` 退出）；`refine-analysis-ir.test.ts` 覆盖该 CFG 与数据流回归。
- 计算键与未标签模板插值在 lowering 中紧邻产生无结果的 `jsir.coercion_boundary`（进入 `MAY_THROW` 并在数据流按是否可证明原始值条件化失效）；变量声明 / 解构赋值 / 默认值按运行期顺序先降低初始化器 / 右侧再降低模式；`ir-dataflow.test.ts`、`ir-v2.test.ts` 与 `wave6-cfg-ir-dataflow.test.ts` 覆盖接受 / 拒绝与 lift/verify 往返。

### 9.2 状态与转移

- 程序点状态：`Map<bindingKey, AbstractValue>`；格运算复用 `lattice.ts` 的 `joinValues` / `valuesEqual`。
- 值状态：复用 `lattice.ts` 的 `AbstractValue`。
- 转移函数按 op 名登记在 `packages/analysis/src/ir-dataflow.ts` 的 `TRANSFERS`；没有转移函数的 op 不改变状态，值为 `unknown`。
- 短路转移使用左值的抽象真值（`&&` / `||`）或空值三态（`??`）剪枝不可行边；左值未知或不可判定时保留两条路径。可证绕过时结果传播左值本身，否则结果为 `unknown`。
- 调用边界：`jsir.call_expression` / `jsir.new_expression` / `jsir.optional_call_expression` / `jsir.tagged_template_expression` 的转移返回 `unknown`，并把被嵌套函数写入的绑定与未绑定全局（`global:` 前缀）置为 `unknown`；未被闭包写入的绑定保持原值。无法从 `module.origin` / `module.table` 取得 Program NodePath 或 binding table 时不失效，保持旧行为。成员 / 可选成员 / spread / await / yield / import / delete / 强转 / 模板 / 计算键 / 类体与模式目标按可能执行用户代码处理边界（共享 `lattice.ts` 的 `mayRunUserCodeOnCoercion()`），复合赋值在 RHS 之前处理左值读写，`identifier_ref` 按绑定解析；类 `extends` 视为可能调用并失效由 getter / Proxy 影响的原型。

### 9.3 事实与原因码

事实原因码以 `packages/restore/src/transformer/analysis/facts.ts` 的 `FACT_REASONS` 为准；op 级事实由 `packages/restore/src/transformer/analysis/op-facts.ts` 返回同一形状的 `{ result, value, reasonCode }`。

- 事实层消费抽象解释的 `implicit-throw`（视同异常控制不精确）与 `with-statement` 限制；`dataflow.reachingDefinitions` 未收敛、依赖定义缺失或为空时返回 `unknown`（`not-converged` / `missing-dependency`）。第六轮起 issued / remembered facts 深度冻结，`checkSource()` 一旦失配保持粘性失败，`maxIterations` 经正整数归一化，contradicted / refused 原因计入统计；循环 / 解构赋值目标由 unmodeled-writes 收集。
- op 级事实对重复标识符来源按 `ambiguous-location` 拒绝，并把闭包写入、类静态块、只读全局、动态代码可写全局、脚本顶层变量被全局对象成员写（`global-alias-write`）、未建模的循环 / 解构写控制、解构模式 / 默认值 / 计算键 / 声明模式与可选链短路跳过区域中的写入保守降级为 `unknown`；成员读被视为可能触发 getter，accessor 闭包写入（getter / setter 赋值或更新）在抽象值查找前返回 `closure-write`。数据流隔离未绑定 `undefined` / `NaN` / `Infinity` 并校验 Program 输入；查询基于私有冻结副本，外部 mutation module / flow 不再伪造 proven。静态守卫（含 `hasControl`）先于数据流常量检查执行，保证控制结构返回稳定原因码。`snapshotId` 绑定 `sourceHash + astVersion + version`，`advance()` 返回推进后的快照标识。

## 10. 兼容性与公共面

- `analyzeProgram` 的输入、输出字段、顺序、值不变；`analyze-golden.json` 逐字节一致。
- `packages/cj/src/index.ts` / `packages/cj/src/cli.ts` 的导出不变；`packages/verification/src/vv/baselines/api.json` 不变。
- `ANALYSIS_IDS` 与 `ANALYSIS_LAYERS` 不变；IR 仍是基础设施，不是第 11 个分析层。
- `report.cpg` 中 `Call` 节点的 `opName` 保持 `js.call` / `js.tagged_template`，由投影产生。
- `buildProgramIR()` 在默认路径上总是构建 `ModuleIR`（缺少 Program NodePath 时为 `null`）；单独的构建入口 `buildModuleIR()` 要求调用方传入已建立的 binding table。

## 11. 预算与节俭门禁

每个 Cut 的净 LOC 上限与实际增量见[开发计划](analysis-ir-development-plan.md#10-实施状态2026-12-09)；之后 TypeScript 迁移的增量与当前基线见 `packages/verification/src/analysis/loc-budget.test.ts`，文件行数、复杂度与重复代码阈值见 `packages/verification/src/vv/config.ts` 的 `check` 段。不得通过降低门禁、删除守卫或移动文件绕过统计。

## 12. 本体增量

代码落地之前不新增词汇。每刀与源码同批提交；已落地的词汇、不变量数量与组件成员以 `ontology/facts/cj-facts.ttl` 为准。

## 13. 回滚

- 每刀独立可回滚。V2-1 至 V2-3 回滚不改变任何默认输出。
- V2-4a 通过单一开关回滚，回滚后审计形状与默认输出字节不变。
- V2-5 回滚把 `IR_VERSION` 恢复为 1 并恢复 v1 文件。
- 回滚不得删除已暴露真实缺陷的测试。

## 14. 验收门禁

每一刀都要满足：

1. **ATDD**：先写红测试；场景见[开发计划](analysis-ir-development-plan.md)各刀。
2. **报告 parity**：`packages/verification/src/analysis/export-surface.test.ts` 的 golden 逐字节一致。
3. **往返**：冻结语料上生成字节一致率 100%。
4. **确定性**：同一输入两次构建的打印文本、id、事实 JSON 一致。
5. **只读**：AST 的 JSON 前后一致；无违禁导入。
6. **反事实 mutant**：删除任一 verifier 码、让 lift 在结构错误时返回部分输出、去掉 trivia，必须打破测试。
7. **本体**：`validate` / `lint` / SHACL / ASK 全部通过；`cj:sourceFile` 指向真实文件。
8. **全量**：`pnpm vv` ACCEPTED。
9. **成本**：IR-61。
10. **LOC**：IR-60。

## 附录 A：v1 现行合同与决策映射

本附录是规范性的。

### A.1 call op 记录

call op 记录是 v2 call-like op 的投影，形状以 `packages/analysis/src/call-op.ts` 的 `CallOp` 为准；`v2OpId` 指向同一 AST 节点对应的 v2 op，其余字段取自引用层与调用解析。

- dialect `js`；op 为 `js.call`（`CallExpression` / `NewExpression` / `OptionalCallExpression`）与 `js.tagged_template`。
- `bindingKey` / `accessPath` 的唯一所有者是 `packages/analysis/src/op-symbol.ts`；IR 只包装，不重算。
- `opId` 在一次 `analyzeProgram` 内稳定；不承诺跨轮身份。

### A.2 Verifier

`verifyOp` / `verifyOps` 返回诊断，不抛异常，按 `(opId, code)` 排序。已实现 12 个码见 §8.2。v1 规格另列 `ir/key`、`ir/interface` 以及 §8.3 的语义与跨层码，均未实现。

### A.3 Pass 与 AnalysisManager

```text
Pass = { name, requires, provides, run(ir, ctx) }     # 只读
key  = sha256(sourceHash + ":" + irVersion + ":" + passName + ":" + stableOptionsJson)
```

`runPipeline` 先校验 `requires ⊆ provided`（`ir/pipeline-missing`）。AnalysisManager 为有界缓存（默认 `maxEntries = 64`），不跨进程持久化。IR-2 的 AnalysisManager / PassPipeline 仍是 FRONTIER；IR verifier 已实现，见 §8。

### A.4 混合分析不变量

- **H1（abstract ⊗ symbolic）**：同一条分支证据指向同一个 `cfgId + nodeId`。
- **H2（static ⊗ dynamic）**：动态观察优先按 `sourceSpan` 匹配 op；一个 span 命中多个 op 记 `ir/dynamic-match`。
- **H3（callgraph ⊗ abstract）**：`method` / `unresolved` 的差异由两个接口显式表达。
- **H4（effect ⊗ taint）**：taint sink 指向调用时，必须引用带 `call` / `env` / `write` 效果的 op。

### A.5 CPG 与洞察投影（CPG-1、INSIGHT-1）

`packages/analysis/src/cpg.ts` 在 CJIR 与每函数 CFG 之上做只读投影，节点 / 边种类以 `packages/analysis/src/cpg-graph.ts` 为准，`cpg-verify.ts` 校验结构。`packages/analysis/src/insight.ts` 在 CJIR / CPG / 分析层之上做洞察编排，不新增 MECE 层。两者边界与 IR 相同：只读、确定、有界、fail-closed；默认报告不变。这两节在 v2 下继续成立。

### A.6 v1→v2 决策映射

| v1 条目 | v1 状态 | v2 | 原因 |
| --- | --- | --- | --- |
| 嵌入 LLVM / MLIR 运行时 | NO-GO | 保持 NO-GO | 纯 JS 对象 |
| 修改 AST、执行输入、创建 VM | NO-GO | 保持 NO-GO | lift 返回新节点 |
| 第二套效果模型 / 解析器 / oracle；新分析层；`--ir` | NO-GO | 保持 NO-GO | 不变 |
| 变换 pass、planner | NO-GO | 本规格内保持 NO-GO | 另立规格 |
| SSA 构造 | NO-GO | 部分解除：仅表达式的值 | 设计 §5 |
| Region / block arguments | NO-GO | Region 解除；block arguments 保持 NO-GO | 程序点需要结构 |
| Lowering / conversion | NO-GO | 解除 | 可逆设计 |
| 以现有 CFG 基本块为 block，不建 Region 树 | v1 合同 | 替换 | op 级 block；`packages/analysis/src/cfg.ts` 为 FRONTIER |
| 第二个 op 之前不建 registry | NO-GO | 解除为常量 op 表 | 250 个类型需要一张表；不是动态 registry |
| IR-2 AnalysisManager / PassPipeline | FRONTIER | 保持 FRONTIER | 引擎被直接调用 |
| 跨轮稳定身份 | FRONTIER | 保持 FRONTIER | 身份只在快照内稳定 |
| `Value` 是符号身份 | v1 模型 | 扩展 | op 结果 + 符号身份；`packages/analysis/src/op-symbol.ts` 仍是所有者 |
| `ir/coverage-*` 与跨层诊断码 | 已规格、未实现 | 结构 / 覆盖码已实现，跨层诊断码计划中延续 | 不静默丢弃 |

### A.7 v1 已拍板（2026-12-05）

IR-0a 接受 +≤120；IR-1 / IR-2 的净 ≤ 0 是硬门禁；第二个 op 选 `js.tagged_template`；不暴露 `--ir`。

### A.8 第四轮并行精修批次（2026-12-20）

- **for-in/of 求值顺序**：`packages/analysis/src/ir-lower.ts` 将右侧集合字段排在左侧目标之前；`packages/analysis/src/ir-cfg.ts` 按每轮 right-last → loop op → left-segment → body 路由，避免目标写先于集合求值。
- **AssignmentPattern 顺序**：仅 `ObjectPattern` / `ArrayPattern` 左侧重排为右侧默认值先于模式；成员引用目标（`p[k] = default`）保持目标先于默认值求值。
- **export 声明区域**：`export_named_declaration` / `export_default_declaration` 的 `declaration` 注册为运行时区域，导出声明初始化与默认表达式的副作用不再在 op CFG / 数据流中丢失。
- **迭代边界**：`packages/analysis/src/ir-dataflow.ts` 将成员目标（及未知目标）视为可能调用 setter / 用户代码，在 `for-in/of` 离开时使捕获失效。
- **覆盖校验**：`packages/analysis/src/ir-verify.ts` 对覆盖状态为 lowered 的未降低 op 不再豁免 `family/*` 原因，统一报告 `ir/unlowered-covered`。
- **证据**：`packages/verification/src/analysis/ir-dataflow.test.ts`、`packages/verification/src/refine-analysis-ir.test.ts`；analysis LOC 基线 48,114（`packages/verification/src/analysis/loc-budget.test.ts`）。

### A.9 第五轮并行精修批次（2026-12-20）

- **复合赋值语义**：`packages/analysis/src/ir-dataflow.ts` 仅在简单 `=` 时把 RHS 抽象值作为赋值结果，复合赋值结果保守为 unknown；成员目标复合赋值在 RHS 前建模 getter / 目标引用效果并使捕获绑定失效。
- **隐式抛出与逻辑短路**：`packages/analysis/src/ir-cfg.ts` 为可能执行用户强转的复合赋值添加到 catch / finally 的隐式抛出边；`&&=` / `||=` / `??=` 从左引用产生条件 take / skip 边，跳过分支不执行 RHS 效果，`??=` 按空值性剪枝。
- **证据**：`packages/verification/src/analysis/ir-dataflow.test.ts`；analysis LOC 基线 48,191（解构来源路径、异常传播与未知接收者写入增加 37 行，抽取共享 AST 辅助模块及其文档增加 12 行）（`packages/verification/src/analysis/loc-budget.test.ts`）。
