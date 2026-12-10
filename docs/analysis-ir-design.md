# CJIR v2 设计

- 状态：**V2-1–V2-5 已实现**；V2-0 的往返语料与单元级成本测试已落地；发布级冷 / 热测量仍待完成。`ProgramIR` 现为 v2 `ModuleIR` 之上的投影，`IR_VERSION = 2`。
- 规范性合同见 [CJIR v2 规格](analysis-ir.md)；交付顺序、门禁与预算见 [开发计划](analysis-ir-development-plan.md)。
- 参考：[google/jsir](https://github.com/google/jsir)（Apache-2.0）的 IR 设计文档、数据流分析文档与 op 定义，取自其 `main` 分支 2026-12-09 的快照。
- 原则不变：**采用 MLIR 的契约，不采用 MLIR 的运行时**。保持 ESM；当前仓库以 strict TypeScript 编写并通过 `pnpm build` 构建。

## 0. 摘要

CJIR v1 是只读投影式 IR：只有 `js.call` 与 `js.tagged_template` 两个 op，绑在语句级 CFG 上。v2 把它升级为**与 Babel AST 近似一一对应、可无损往返的结构化 IR**：

1. 每个 AST 节点（按角色）对应一个 op；直线代码是 AST 的后序遍历。
2. 表达式的值是 SSA 结果，控制流结构用 Region 表达，每个 Region 恰好一个 Block。
3. l-value 与 r-value 用不同的 op 表示，标识符 op 携带 lowering 时解析的绑定键。
4. 从第一天起，`generate(lift(lower(parse(src))))` 与 `generate(parse(src))` 逐字节一致，并由机器验证。
5. 数据流分析在每个 op 前后设程序点，支持流敏感与条件分析；它取代 v1 的语句粒度，是 v2 的第一批消费者。
6. restore 的变换 pass 继续修改 Babel AST。在 IR 上做变换属于另一份规格。

## 1. v1 为什么不够

以下记录 v2 设计前的 v1 基线，不代表当前实现；当前状态见[开发计划](analysis-ir-development-plan.md#10-实施状态2026-12-09)。

| 缺口 | 出处 | 后果 |
| --- | --- | --- |
| 250 个 Babel 节点类型中只有 2 个有 op | `packages/analysis/src/call-op.ts#buildCallOps` | 分析层对调用以外的表达式没有统一表示，各层各自遍历 AST |
| 数据流是语句粒度 | `packages/analysis/src/cfg.ts` 的 `CFGNode` 是语句；`packages/analysis/src/dataflow-types.ts` 的 `DefUseRecord` 只有 `nodeId` | 语句内的求值顺序不可见 |
| 同语句先写后读必须拒绝 | `packages/restore/src/transformer/analysis/facts.ts` 的 `same-node-write`；`packages/restore/src/transformer/expression/hybrid-analysis.ts` 的 `uniqueDefinition` | `(p ? x=9 : x=8)+x` 这类读取点整条放弃，可证与不可证的用例无法区分 |
| 没有表达式级 use-def、SSA、Region | 不存在 | 无法在读取点精度上回答「这个值从哪里来」 |
| 三套支配者实现 | `packages/analysis/src/cfa.ts`、`packages/analysis/src/cdg.ts`、`packages/restore/src/transformer/control-flow/dominator-tree.ts` | 采用不同算法与预算，结论无法互证 |
| 跨轮不承诺身份 | `analysis-ir.md` 附录 A | 每轮固定点重新 parse，节点身份在轮次边界失效 |
| 源码保真不保留 | `packages/restore/src/rebuild.ts` 始终记录 `source-text-not-preserved` | 没有「变换前后等价」的结构化证明载体 |

节点类型数字来自 `@babel/types` 8.1.5 的 `NODE_FIELDS`：共 250 个，其中核心 89 个、JSX 15 个、TS 79 个、Flow 57 个、实验性 10 个。

## 2. 目标与非目标

### 目标

1. **可逆。** AST → IR → AST 的往返在仓库生成器选项下逐字节一致，并且是每一刀都成立的不变量。
2. **可分析。** 每个 op 前后有程序点；控制流由 Region 结构派生；分析结果满足现有事实合同（`proven` / `unknown` / `contradicted` 与稳定原因码）。
3. **单一权威。** 绑定身份仍由 `packages/analysis/src/references.ts` 的 `createBindingTable` 与 `packages/analysis/src/op-symbol.ts` 拥有；效果仍由 `eff.ts` 与 `effect-model.ts` 拥有；求值仍用 `packages/core/src/shared/constant-eval.ts` 与 `packages/analysis/src/abstract-value.ts`。
4. **原地替换。** v2 位于 `packages/analysis/src` 顶层，最终取代 v1 的 `packages/analysis/src/ir.ts` / `packages/analysis/src/ir-verify.ts` / `call-op.ts` 中的 op 构造。
5. **确定、有界、fail-closed。** 与现有分析层相同的边界。

### 非目标

- 变换 pass、Pattern Rewrite、PassManager：另立规格。
- 嵌入 MLIR 运行时、TableGen 代码生成、Bazel。
- 替换语句级 `packages/analysis/src/cfg.ts`：列为 FRONTIER（§9）。
- IR 内置动态求值：`packages/analysis/src**` 不得导入 `engine/`，动态证据仍由 trace / fuzz 层提供。
- 公开 API 或 CLI 变化，包括 `--ir`。

## 3. 从 google/jsir 借鉴什么

| 关系 | 内容 | 说明 |
| --- | --- | --- |
| 采纳 | 每个节点一个 op，直线代码为后序遍历 | 提升时沿 use-def 链重建表达式树，不需要临时变量 |
| 采纳 | 表达式的 SSA 结果 | 单赋值；变量仍是符号（§5） |
| 采纳 | l-value / r-value 拆分（`identifier_ref` 与 `identifier`） | 显式表达「引用」与「值」 |
| 采纳 | Region 表达结构化控制流；`expr_region_end` / `exprs_region_end` 终结符 | 嵌套结构完整保留，提升是结构递归 |
| 采纳 | 接口即 trait | 表达式 / 语句 / 声明 / 字面量 / 引用 / 函数 |
| 采纳 | 流敏感、条件数据流：程序点 + 值状态 + 工作列表 + join | 见 JSIR 仓库的数据流分析文档 |
| 调整 | 标识符身份：JSIR 只有 `name`；v2 带解析后的 `binding` | 见 §6 |
| 调整 | 无损的定义：JSIR 追求源码文本一致；v2 追求生成字节一致 | 见 §8 |
| 调整 | 覆盖性：JSIR 无机器检查；v2 有节点覆盖不变量 | 见 §7 |
| 调整 | 单一 dialect `jsir.*`；JSIR 分 `jsir.*` 与 `jshir.*` | 见 §5 |
| 调整 | trivia 独立成面，按字段所有权表搬运 | JSIR 的 `jsir.file {comments}` 与 trivia 实现只保留注释 |
| 不采纳 | `!jsir.any` 之外的类型系统、dialect 级 QuickJS 运行时、TableGen | 见 §2 |

## 4. 三个平面

把每个 op 携带的信息分成互不重叠的三类，是 v2 最重要的结构决定。v1 把它们混在一条 op 记录里（`attributes`、`effects`、`resolution`、`targets` 并列），所以「结构是否合法」与「分析是否完成」无法分开校验。

| 平面 | 内容 | 谁写 | 谁读 | 生命周期 |
| --- | --- | --- | --- | --- |
| **结构** | op 名、操作数、Region、语义属性（`name`、`operator`、`value`、`kind`、`binding`） | lowering | verifier、提升、分析 | 与 IR 相同 |
| **trivia** | Babel 节点上除结构字段以外的一切：`extra`（`parenthesized`、`raw` 等）、注释列表、`loc` / `start` / `end`、`interpreter` | lowering 原样复制 | 只有提升 | 与 IR 相同；分析不得读取 |
| **注解** | 分析派生的结果：效果、调用解析与目标、常量状态、事实记录 | 各分析 pass | 消费者 | 绑定快照版本；改写后失效 |

这样做的直接收益：

- 无损往返只依赖结构 + trivia，与分析是否运行无关，所以往返测试可以在没有任何分析 pass 的情况下先红后绿。
- v1 的 `ir/resolution`、`ir/targets`、`ir/effects` 等诊断码继续有效，只是校验对象从结构字段变为注解。
- 分析只读合同变成可检查的规则：分析 pass 只能写注解平面。

## 5. Op 模型

```text
ModuleIR
  version: 2
  sourceHash, astVersion                 # 快照身份
  root: jsir.file
  table                                 # 唯一的 binding table
  ops: Op[]                             # id 在 ModuleIR 内连续
  values: Value[]                       # id 在 ModuleIR 内连续

Op     = { name, id, block, index, operands[], results[], regions[], attributes, span, trivia, annotations }
Block  = { region, ops[] }              # 每个块恰好属于一个 Region
Region = { parent op, 字段名, kind, block }
Value  = { id, def: Op }                # 单赋值：def 唯一
```

### Region 种类

种类由块的终结符决定，与 JSIR 相同：

| kind | 终结符 | 用途 |
| --- | --- | --- |
| `stmts` | 无（最后一个 op 即末尾） | 语句列表：程序体、块体、`switch` 的 case 列表 |
| `stmt` | 无 | 单条语句：`if` 的分支、循环体、`try` 的块 |
| `expr` | `jsir.expr_region_end (%e)` | 求值时机受控的单个表达式：循环条件、逻辑右操作数 |
| `exprs` | `jsir.exprs_region_end (%e1, %e2, …)` | 表达式列表：函数参数、变量声明符、对象字面量 |

### 为什么只有一个 dialect

JSIR 把平铺 op 放在 `jsir`，把带 Region 的结构 op 放在后加的 `jshir`。这个区分是增量开发的产物：`function_expression`、`class_declaration` 同样带 Region，却属于 `jsir`。v2 用一个 dialect，结构化程度由 Region 种类和角色表达。

### 变量不是 SSA

与 JSIR 一致：SSA 只用于表达式的值。变量是按绑定键索引的符号，数据流状态是 `Map<bindingKey, AbstractValue>`。原因是 JavaScript 的变量可被闭包、`eval`、`arguments` 从非语法位置写入，强行做变量 SSA 需要一套别名模型，而仓库已有的拒绝原因码（事实层的 `dynamic-scope`，标量传播 pass 的 `scalar-closure-write` 与 `scalar-arguments-alias`）正是在表达这些边界。

## 6. l-value、r-value 与绑定身份

### 引用与值

```js
a = b;
```

```text
%0 = jsir.identifier_ref {name: "a", binding: "b0"}
%1 = jsir.identifier     {name: "b", binding: "b1"}
%2 = jsir.assignment_expression {operator: "="} (%0, %1)
jsir.expression_statement (%2)
```

赋值目标、更新表达式的参数、解构模式里的位置用 `*_ref` op。verifier 拒绝把普通表达式 op 用在要求引用的位置（`ir/ref-context`）。

### 绑定键在 lowering 时捕获

JSIR 的 `identifier` 只有名字，所以同名遮蔽需要分析层自己借助作用域信息解决。v2 在 lowering 时通过现有 binding table 把 `name` 解析成 `binding` 属性：

- 绑定键形如 `bN` 或 `global:x`，由 `createBindingTable().keyOf()` 产生，权威所有者不变；带名字的访问路径 `x#bN` 由 `packages/analysis/src/op-symbol.ts` 组合。
- 键的编号取决于 `keyOf` 的首次调用顺序，因此 **lowering 不得抢在 `extractReferences` 之前调用 `keyOf`**；中间阶段由差分测试保证 op 的 `binding` 与同一 AST 节点的引用记录键一致。
- `scope.crawl()` 会给作用域自己的 Binding 换新对象身份（`packages/restore/src/transformer/analysis/facts.ts` 已记录这一点）。lowering 只读 `path.scope.getBinding()`，不 `crawl`，不发起独立 `traverse()`，把键作为字符串写入 op。
- 函数处于 `with` 或直接 `eval` 的影响范围内时，其中的标识符 op 带 `scope: "dynamic"`，分析一律返回 `unknown` / `dynamic-scope`。

## 7. 覆盖与透传

`parserPlugins` 可由 CLI 配置，所以任意 Babel 节点类型都可能出现在输入里。覆盖性因此必须是机器检查的不变量，而不是文档里的清单：

```text
NodeCoverage：对 Object.keys(NODE_FIELDS) 的每个类型恰好一条记录
  status = "lowered" | "passthrough"
  family = core | jsx | typescript | flow | experimental | auxiliary
  reason = null | 稳定原因码
```

- 被排除的族（JSX、TS、Flow、实验性）永久透传，并带族原因。
- 核心族按 V2-1、V2-2 逐步转为 `lowered`。尚未覆盖的核心类型用 `jsir.unlowered` 透传：它把 AST 节点原样保存在不可序列化的 `origin` 里，提升时原样返回。
- 一旦某个类型被声明为 `lowered`，IR 中出现它的 `jsir.unlowered` 即为 `ir/unlowered-covered`。
- 覆盖记录里出现 `NODE_FIELDS` 不认识的类型触发 `ir/coverage-unknown-type`；`NODE_FIELDS` 中 op 表尚未覆盖的类型只是带族原因的 `passthrough` 记录。

这让「全覆盖为目标、分 Cut 交付」与「往返不变量每刀成立」同时成立：任何一刀，未覆盖的语法只是分析看不见，不会被改坏。

## 8. 「无损」的定义与 oracle

JSIR 的目标是往返后源码文本一致（Google 报告 99.9%+）。cj 的重建入口本来就重新打印整份源码并声明 `source-text-not-preserved`，所以 v2 采用一个更强、也更容易自动验证的定义：

| oracle | 断言 | 独立性 |
| --- | --- | --- |
| 生成字节 | `generate(lift(lower(ast))) === generate(ast)`，使用仓库现有的 generator 选项 | 不依赖 v2 自己的比较逻辑 |
| AST 等价 | 归一化（去掉位置与 `__clone`）后深比较 | 定位失败时区分结构差异与 trivia 差异 |
| 行为等价 | 封闭运行时中对原程序与往返程序做 QuickJS 等价重放 | 第三方 oracle，按语料抽样 |

目标：仓库语料上生成字节一致率为 100%。任何不一致都必须带稳定原因码报告，不得静默通过。

无损的前提是 trivia 的范围有明确定义。规格要求 `NODE_FIELDS` 的每个字段恰好有一个所有者（结构或 trivia），其余自有属性（注释、位置、`extra`）全部属于 trivia，由 verifier 检查两个键集合不相交。

## 9. Region 到 op 级 CFG

数据流分析不直接遍历 Region，而是先从 Region 结构派生 op 级程序点与控制流边：

| 结构 | 边 |
| --- | --- |
| 直线 | 每个 op 的出口 → 下一个 op 的入口 |
| `if_statement` | 条件出口 → 两个分支的入口；分支出口 → 汇合点 |
| `while` / `do_while` / `for` | 条件出口 → 体入口与出口；体出口 → 条件入口（回边） |
| `for_in` / `for_of` | 右值出口 → 体入口与出口；体出口 → 迭代点 |
| `switch_statement` | 判别式出口 → 各 case；case 间贯穿 |
| `try_statement` | 块内每个可能抛出的 op → handler 入口；各出口 → finalizer |
| `break` / `continue` / `return` / `throw` | 到对应目标的突变边 |
| `logical_expression` / `conditional_expression` / 可选链 | 短路边 |
| 函数与类的体 | 不连边；属于另一个函数的 `ModuleIR` 子图 |

### 与语句级 `cfg.js` 的关系

`packages/analysis/src/cfg.ts` 的 `buildProgramCFG` 被多个文件引用，其 `nodeId` 出现在公开报告与动态观察匹配中。v2 的 op 级 CFG 是新的权威，但**替换语句级 CFG 是 FRONTIER**：本计划只交付一份差分测试（把 op 级边收缩到语句粒度后，与 `buildProgramCFG` 的可达性与边种类比较）。触发条件是出现第二个需要 op 程序点进入公开报告的消费者。

## 10. 数据流引擎

| 概念 | v2 的取法 | 复用 |
| --- | --- | --- |
| 程序点 | 每个 op 的入口与出口 | 新增 |
| 状态 | `Map<bindingKey, AbstractValue>` | `abstract-state.ts` 的 `joinStates` / `sameState` / `widenState` |
| 值格 | 现有 `AbstractValue`（`bottom` / `constant` / `interval` / `unknown` 等） | `lattice.js` 的 `joinValues` / `valuesEqual` |
| 转移函数 | 按 op 名分派；没有转移函数的 op 把被写绑定置为 `unknown` 并记 `unmodeled-op` | `abstract-value.ts#abstractBinary`、`packages/core/src/shared/constant-eval.ts` |
| 驱动 | 工作列表；状态变化时把依赖的程序点重新入队 | 终止语义沿用 `packages/core/src/shared/fixpoint.ts`：状态相等即收敛，回环即停止 |
| 条件 | 条件被证明为常量时只走可行边；不可达分支的状态保持 bottom | 与抽象解释层相同的 `REACHABLE` 约定 |
| 预算 | 确定性上限（访问次数、状态键数）；超限记 `budget-exhausted` / `not-converged`，结果为 `unknown` | `packages/core/src/shared/budgets.ts` |

设计约束来自 JSIR 数据流文档的单调性与有限高度要求：转移函数必须保序，格高有限，循环才能终止。

**关于 `same-node-write`。** op 级精度让 `x = 1; if (p) { x = 1 } return x` 这类读取点可以被证明，但不会让 `packages/verification/src/optimization/known-counterexamples.test.ts` 的三个反例变得可证——它们在读取点的 join 本来就非常量。计划保留 `same-node-write` 给「同一语句内先写后读且 join 不是单一常量」的读取点，被钉住的拒绝断言保持不变；只有可证用例从 `unknown` 变为 `proven`。

**关于成本。** 试验性的 `transforms.scalarPropagation` 因为 p95 超出 +10% 门限而默认关闭。op 级 IR 对成本的影响是一个待测假设：它减少了按 pass 重复建分析的开销，但增加了 lowering 与对象数量。V2-0 先建立 `analyzeProgram` 成本 lane，V2-4a 用同一协议测量，不达标就保持关闭。

## 11. 消费者如何迁移

默认 `analyzeProgram` 路径经 `buildProgramIR()` 已构建 `ModuleIR`，但公开报告不暴露它。迁移一律通过投影，而不是改写消费者：

| v1 表面 | v2 投影 | 时点 |
| --- | --- | --- |
| `js.call` / `js.tagged_template` op 记录 | `call-op.ts` 的 `CALL_LIKE` 所列 v2 op（`jsir.call_expression` / `new_expression` / `optional_call_expression` / `tagged_template_expression`）上的投影 | V2-4b |
| `callGraphFieldsOf` / `abstractUnresolvedOf` | 签名不变，内部改为读取投影 | V2-4b |
| `report.cpg` 中的 `opName` | 继续输出 `js.call` / `js.tagged_template` 作为投影标签 | 不变 |
| `packages/restore/src/transformer/analysis/facts.ts#queryConstant` 的语句粒度到达定义 | op 级到达定义与常量状态（`packages/restore/src/transformer/analysis/op-facts.ts`） | V2-4a |

公开报告逐字节一致是每一刀的退出条件。

## 12. 被否决的方案

| 方案 | 否决原因 |
| --- | --- |
| 新顶层目录 `src/cjir` 或子目录 `packages/analysis/src/ir` | 用户决定原地替换；此外子目录会躲开三道门禁——LOC 统计与 taxonomy 登记都是非递归的 `readdirSync`，INV-8 只检查前缀 |
| 把 op 表做成 JSON | 同上：LOC 门禁只统计 `.js` / `.ts` |
| 双 dialect `jsir` / `jshir` | §5 |
| 把原始 AST 节点整体放进 trivia | 这样往返永远通过，但分析会失去结构；只允许排除族与声明的原子类型进入 trivia |
| 深冻结的 IR | 与后续变换规格冲突；只读改为合同 + 结构摘要校验 |
| 在本计划内替换语句级 CFG | §9 |
| 变量 SSA / phi | §5 |

## 13. 风险与开放问题

| # | 风险 | 应对 |
| --- | --- | --- |
| R1 | 设计时 LOC 门禁：25,633 行，上限 25,750；v2 估算净增约 2,600 行 | 当时需批准预算包络；实际增量与后续 TypeScript 迁移理由记录在 `packages/verification/src/analysis/loc-budget.test.ts`，当前上限为 35,144。 |
| R2 | 通过子目录或非 `.js` 文件绕过门禁 | 规格明文禁止（规格 §11） |
| R3 | `same-node-write` 的取舍改变已钉住的拒绝断言 | 保留原因码，只让可证用例转 `proven`；需用户确认（计划 V2-4a） |
| R4 | 绑定键编号依赖首次调用顺序 | lowering 不先于 `extractReferences` 调用 `keyOf`；差分测试 B20 |
| R5 | `scope.crawl()` 换 Binding 身份 | lowering 不 `crawl`，键以字符串捕获；测试 B13、B21 |
| R6 | 默认路径成本上升 | 默认路径已经构建 `ModuleIR`；V2-0 起有成本 lane |
| R7 | trivia 范围不清导致无损不可证 | 字段所有权表 + verifier 的不相交检查 |
| R8 | lowering 与 lifting 分刀会让往返不变量在中间刀不成立 | 二者同刀落地（V2-1） |
| R9 | 替换 `cfg.js` 需要逐字复现公开报告中的 `nodeId` | FRONTIER，只交付差分测试 |
| R10 | 每新增一个顶层文件都要改 INV-8 / INV-9、facts 与 taxonomy 集合 | 文件数控制在 8 个以内，本体编辑按刀批量进行 |
| R11 | dead-code lane 把导出视为已使用，没有消费者的 v2 模块也能通过 | 规则：没有测试覆盖的 v2 模块不得合入；没有生产消费者不得声称能力 |
| R12 | 每类型一对 `lowerX` / `liftX` 函数会触发重复代码门禁（60 节点、>2 组），百分支 `switch` 会超过圈复杂度 50 | 两个通用遍历器由同一张表驱动，不写按类型的函数 |
| R13 | v1 规格承诺但未实现的 `ir/coverage-*` 与跨层诊断码 | 在 v2 中列为「计划中」延续，不静默丢弃 |
| R14 | `packages/analysis/src**` 不得导入 `engine/` | IR 不内置动态求值 |
| R15 | 估算与门禁数字均为评审估计（约 ±40%），非实测 | 每刀开工时以实测替换 |

开放问题（不阻塞文档）：

- op 级 IR 是否真的能让标量传播回到成本门限之内——V2-4a 测量后回答。
- 跨轮稳定身份是否值得引入持久 ID——保持 FRONTIER。

## 14. 已拍板（2026-12-09）

1. 定位为「可逆设计，先分析后变换」。
2. 代码原地替换 v1：`packages/analysis/src` 顶层，`IR_VERSION` 最终升到 2。
3. Op 覆盖以全集为目标，分 Cut 交付，中间阶段用透传 op 保底。
4. 变换 pass 另立规格；本设计只保证 IR 不妨碍它（可变结构、op 级 use-def、可提升）。
