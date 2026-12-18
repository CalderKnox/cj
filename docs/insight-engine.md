# 洞察引擎（Insight Engine）

**`investigate()` 用一次只读分析回答三个问题：哪些结论有依据，哪些证据相互矛盾，下一步该验证什么。** 它不执行输入，也不授权改写。先检查顶层 `complete` 和 `limitations`，再读总体 `judgement`，最后复核具体分支。

## 1. 按问题选择输出

| 需要判断 | 入口或选项 | 判断依据 |
| --- | --- | --- |
| 程序有哪些静态事实？ | `analyzeProgram()` | 稳定的分层报告；同进程需要中间结果时用 `runAnalysis()` |
| 哪些结论值得复核？ | `investigate(source)` | 对照 `insights` 的证据和 `judgement` 的理由 |
| 哪个分支缺少证据？ | `insight.branches: true` | 检查已排入计划的探针、分歧和 `nextCheck` |
| 条件依赖什么，如何寻找反例？ | `insight.understanding: true` | 追溯定义，区分预测与实测反例；同时返回分支证据 |

```js
import { investigate } from "cj";

const result = investigate(
  "function f(x){let y=x;if(y===1)return 1;return 0}",
  {
    insight: { understanding: true },
  }
);
const question = result.understanding?.questions[0];
const probe = result.branches?.find((b) => b.probeId === question?.probeId);
```

### 分支证据：这个条件只会走一边吗？

`investigate("if (true) {}", { insight: { branches: true } }).branches` 返回按探针计划排序的分支证据，不需要 `includeReport`。默认省略此字段。每项通过 `cfgId + nodeId` 定位同一次分析的测试，并以 `probeId` 指向实际计划。只覆盖已排入 `maxProbes` 预算的分支；截断时检查 `probe-budget` 和总裁决，不可视为完整枚举。

- `static.abstract` 是可行方向；`constantPruned` 和 `pathPruned` 是被排除的方向。后者仅在特定路径成立，不能单独支持全局结论。
- `dynamic.observed` 仅采纳指纹绑定、完整且定位唯一的观察。`trusted` 表示有采纳的观察，不保证覆盖全部输入。未观察不等于不可达。
- 本例中抽象层报告 `true`，符号层排除 `false`，因此为 `supported / medium`。若另有可信的 `true` 观察则升至 `high`；若观察到 `false`，则为 `contradictory / low`。缺少支持或证据不完整时为 `unresolved / low`。置信度是局部规则等级，不是概率。
- `evidence` 和 `limitations` 给出依据与缺口，`nextCheck` 建议下一步反证或补证。投影不执行输入、不重复计入总体裁决，也不授权删除分支。

### 来源与反证：什么输入能推翻假设？

`investigate(code, { insight: { understanding: true, maxOrigins: 500 } })` 同时返回 `branches` 与 `understanding`，默认均不启用。以 `function f(x){let y=x;if(y===1)return 1;return 0}` 为例：

- `origins` 从有 CFG 坐标的洞察和计划内测试回溯到达定义。沿同一 `cfgId` 的 `to → from` 可从测试找到 `y` 再找到参数 `x`。`sharedOrigins` 列出直接共享定义的探针。节点级可能依赖不证明因果，也不跨函数推断。
- `questions` 用 `probeId` 关联证据，`outcomes` 是直接 CFG 后继，不代表必然可达。`hypotheses` 分别问是否只走真边或只走假边。例中 `probePlan.seeds[0]` 的参数 `[1]` 预测真边，挑战“只走假边”（`challenged`），并非实测反例。只有可信反向观察才标记 `refuted`。`supported` 是有条件支持，`open` 是未决。
- `revision` 优先复核模型冲突，其次标明双向实测、建议验证种子或继续取证。观察是去重集合，不能据此推断时间趋势。种子不自动执行。
- `maxOrigins` 是全局输出边数预算（默认 500，正整数），不是底层数据流构建的内存上限。实际遗漏时报告 `origin-budget`，投影及顶层 `complete` 降级；`judgement` 仍只裁决原洞察。完整不表示所有假设已解决。

### 实现边界

[洞察入口](../packages/analysis/src/insight.ts) 复用十个分析层的结果。下文先说明证据归属和分析方法，再给出裁决、集成与预算契约。

## 2. 与 MECE 分析层的关系

| 视角 | 问题 | 所有者 |
| --- | --- | --- |
| 程序分析层 | 证据从哪来、由哪个算法负责 | `taxonomy.ts` + `ANALYSIS_LAYERS` |
| 洞察能力 | 洞察链路的哪一问、由哪些模块支撑 | `insight-taxonomy.ts` + `INSIGHT_CAPABILITIES` |
| CPG / CJIR | 程序如何被统一表示与查询 | `ir.ts` / `cpg.ts` / `cpg-query.ts` |

洞察能力**不新增** `ANALYSIS_IDS`、不改变默认报告、不改变 `analyzeProgram()` 的 golden。缺少某一层时，对应能力标记为 `available:false` 或 `complete:false`，而不是静默给出空结论。

## 3. 八个动词与能力

| 动词 | 回答的问题 | 代表能力 |
| --- | --- | --- |
| investigate | 哪些不确定点值得在运行时观察？ | 动态 trace / 动态污点 / 探针计划 / 模糊测试计划 / concolic |
| explore | 控制流与依赖允许走到哪里？ | 支配 / 循环 / SCC / 调用可达；may 切片；调用图 |
| analyze | 现有静态近似能推出什么？ | DFA、抽象解释、符号执行、约束求解、类型与作用、污点 |
| mine | 哪些模式与异常值得注意？ | 不可达函数、递归环、不可约控制流、动态代码、敏感流 |
| model | 程序如何表示为统一图？ | CJIR（`js.call` / `js.tagged_template`）与 CPG 七类边 |
| verify | 证据之间是否一致、完整、可绑定？ | 抽象 × 符号、CPG verifier、约束矛盾、运行时证据 |
| deduce | 从证据必然推出什么，如何解释？ | 约束推论（值 / 类型 / 区间 / truthiness）与证据链 |
| judge | 置信度、严重度与最终裁决是什么？ | 每条洞察的 verdict + 总体 judgement |

能力条目的完整列表、依赖与状态见 `INSIGHT_CAPABILITIES`；`validateInsightTaxonomy()` 检查 id 唯一、动词合法、依赖存在且无环。

## 4. 程序表示：CJIR + CPG

- **CJIR**：MLIR 形状的只读 IR，`Op` / `Dialect` / `Interface` / `Verifier` 按 MLIR 语义建模。v2（`IR_VERSION = 2`）已实现表达式的 SSA 结果、Region 与 lowering / lifting，规格与设计见 [`analysis-ir.md`](analysis-ir.md)；`js.call` 与 `js.tagged_template` 是 call op 记录的投影标签，变换 pass 与 planner 不在其内。
- **CPG**：在 CJIR 与每函数 CFG 之上投影节点与边，节点 / 边种类以 `packages/analysis/src/cpg-graph.ts` 的 `CPG_NODE_TYPES` / `CPG_EDGE_KINDS` 为准，schema 与算法见 [`cpg.md`](cpg.md)。
- 对应关系：CFG → `CFG`；PDG → `CDG ∪ REACHING_DEF`；DUG/DFG → `REACHING_DEF`；Reference Graph → `REF`；Call Graph → `CALL`；AST 包含 → `CONTAINS`。本仓库的 CFG 是语句级，因此没有单独的 AST 表达式边层。
- 查询：邻接查询、可达性、may 切片、def-use 链与 callers / callees 由 `packages/analysis/src/cpg-query.ts` 提供。
- MLIR 文本投影：`renderCPG(cpg)` 把节点 / 边渲染成确定性的 MLIR-like 文本（`module @"cj.cpg"`、`cpg.function`、`cpg.edge`、`!cpg.*`、属性）；`investigate(..., { insight: { mlir: true } })` 会在 `model.mlir` 中返回该文本。它是 surface 投影，不是原生 MLIR 运行时。

详细 schema 与算法见 [`cpg.md`](cpg.md) 与 [`analysis-ir.md`](analysis-ir.md)。

## 5. 证据的生成与校验

### 5.1 控制流分析（CFA，`cfa.ts`）

回答“控制流结构允许什么”：

- 每个函数：支配集、直接支配者、支配深度；自然循环的 header / latch / body；SCC；可归约性；能到达出口的节点。
- 程序级：沿**已解析调用边**的函数可达性、不可达函数、递归调用环、最大调用深度。
- 边界：不可达函数只是“静态解析不可达”，动态派发仍可能触达（`cfa-unreachable-static-only`）；支配迭代有预算，超限 `complete=false`。
- 复杂度：只保存 O(V) 的 immediate dominator（Cooper–Harvey–Kennedy），支配查询用支配树区间编号做到 O(1)，支配深度用记忆化做到 O(V)，因此默认预算下不再因“初始支配集平方级”而不可达；CHK 固定点由 `packages/core/src/shared/dominators.ts` 提供，CFA 只拥有 CFG 域与预算，未收敛仍记 `cfa-dominator-budget`。
- 规模证据：`node packages/verification/dist/optimization/cfa-scale-benchmark.js` 在确定性菱形链 CFG 上复现前后延迟 / 峰值 RSS；语义用 `packages/verification/src/analysis/cfa.test.ts` 的参考实现差分验证。

### 5.2 基于约束的分析（`constraints.ts`）

把事实写成约束并求解：

- 来源：符号路径约束（按 `cfgId + pathId` 隔离）、抽象解释的 may 事实、类型系统的确定性类型。
- 求解：等式 / 不等式 / truthiness / typeof / 区间；路径内的矛盾进入 `contradictions`，全局 may 事实只有在全部观察一致时才产生 `deductions`。
- 未支持的项计入 `opaque` 并令 `complete=false`；不做 SMT，不把“不知道”当作“已求解”。
- 完整性贯通：`collectConstraints()` 触顶（`constraints-budget`）或输入不完整（`constraints-input-incomplete`）会透传为 `solveConstraints({ collectionTruncated: true })`，令 `complete=false`、`analyze/constraint-solving` 与 `deduce/constraints` 能力为 `false`，总体 `judgement.reasons` 记 `constraint-solving-incomplete`。缺失观察会让“全部收集到的观察一致”可能为假，因此 `collectionTruncated === true` 时求解器停止生成全局 `deductions`（`deductions: []`、`stats.deductions: 0`），但保留原始约束统计、路径内 `contradictions`、`opaque` 与 limitations；洞察报告同样不输出 `proven-*`，只保留 `constraint-budget` 的 `low` / `inconclusive` 说明。仅达到推论输出数量上限（`maxDeductions`）时保留已可靠建立的推论子集，求解器标记 `truncated=true`、`complete=false` 与 `constraints-deduction-budget`，洞察继续输出对应的 `proven-*`，并由 limitations 与降级的 `complete` / `judgement` 披露截断。直接调用 `collectConstraints()` 与 `solveConstraints()` 的外部调用方需传入 `collectionTruncated: !collected.complete`（契约见 `packages/analysis/src/constraints.ts` 的 JSDoc）。
- 输入不完整：抽象解释未收敛 / 含 `eval`/`with` 等不精确作用域、符号结果不完整或截断、或类型结果 `complete !== true` 时，不把部分状态当作普通 may 事实：相关绑定只输出 `unknown` 观察、跳过不完整类型结果，并记 `constraints-input-incomplete` 与 `complete=false`（`investigate()` 以 `collectionTruncated: !collected.complete` 贯通）。不受支持的符号约束不再静默丢弃，而是计入 `opaque` 并令 `complete=false`。推论要求同绑定的常量、区间、类型、truthiness 等跨类别观察彼此一致才输出；数值边界参与类型 / truthiness 一致性检查，严格关系界（`<` / `>`）与 `typeof` 参与冲突检测，`=== 0` 与 `=== -0` 归一为同一等式键，NaN / 反向区间关系约束降级为 opaque 而不进入数值区间。

### 5.3 类型与作用系统（`type-system.ts`）

- 类型域：`unknown`、`null`、`undefined`、`boolean`、`number`、`bigint`、`string`、`symbol`、`function`、`object`、`array`、`class`、`regexp`、`promise` 的联合。
- 证据：抽象值 + 定义种类；`unknown` 表示精度损失，不表示失败。置信度：单一确定类型 `high`，联合 / 含 unknown `medium`，只有 unknown `low`。
- 作用：复用 `effect-model.ts` 为每个函数生成效果摘要。
- 动态辅助静态：只有通过 `normalizeDynamicObservations()` 校验（`sourceHash` 绑定、`complete === true`、未截断）的 `dynamic.inputs` 才作为 `runtime:global` / `runtime:argument` 证据；过期指纹、缺失指纹与不完整数据一律拒绝，`stats.runtimeRejected=1`、类型层 `complete=false`，并披露 `types-dynamic-stale` / `types-dynamic-evidence-incomplete`。单次观察不冒充完整类型证明，置信度仍由静态证据与观察一致性共同决定。
- 诊断：解析不到且绑定类型明确不可调用的裸标识符调用（`type/call-non-function`）。

### 5.4 探针 / 模糊测试 / concolic 计划（`probe-plan.ts`）

- `probes`：分支、未解析调用、污点 sink、疑似死定义；每条带问题、静态预期、观察字段与优先级。
- `seeds`：从符号路径的 `eq(symbol, constant)` 提取具体实参 / 全局值；参数按 name 回退匹配（符号执行的 binding key 是路径局部的）。
- `prediction`：对每个 seed 调用 `executeConcolically()` 得到符号模型预测路径；仍然不执行输入。
- `fuzz`：确定性边界语料（`null/false/true/0/1/-1/""/"a"/0.5`）与 oracle 列表；不是随机模糊测试执行器。
- 第九轮加固：计划校验 pruned 分支的 `pathId` / `visit`、把 `reason` 限定为 `constant-test` / `infeasible-constraint`、把 path `feasibility` 限定为 `feasible` / `infeasible` / `unknown` 并校验符号约束形状；缺失 `branchFeasibility` / `prunedBranches` 按可选处理，畸形 seed 预测令计划标记 malformed / partial，缺失或 `null` 预测仍被接受。

动态执行器消费这些计划并回传观察；`dynamic.ts` 负责绑定源码指纹、交叉验证与矛盾披露。

### 5.5 静态模式匹配（`patterns.ts`）

`scanPatterns()` 直接在 AST 上匹配轻量规则：`eval` / `Function` / `with`、原型与 `__proto__` 写入、`Object.*` / `Reflect.set` 反射写入、`child_process` 危险调用、嵌套量词 ReDoS、`debugger` 与空 `catch`。它不建 CFG、不执行输入；命中位置会尽量绑定到 `cfgId + nodeId`，并进入洞察 `mine` 与 `audit.insight.candidates.patterns`。

### 5.6 运行时 trace（`trace.ts`）

`normalizeTrace()` 归一化调用方注入的 `calls` / `values` / `taint`，`crossValidateTrace()` 做三向交叉验证：

- 调用序列 × 静态调用图：`matched` / `ambiguous` / `unmatched`；静态未观察只记 `unobserved`，不是反证；
- 运行时值类型 × 类型系统：`confirmed` / `refined` / `contradicted`；矛盾失败关闭；
- 动态污点 × 静态 taint finding：`corroborated` / `dynamicOnly` / `unobservedStatic`。

CLI 入口是 `--analyze --insight --trace <file>`；`rebuild` / `restore` / `clean` 也可通过库选项 `trace`（同时启用 `--insight`）把 trace 摘要写入 `audit.insight.trace`。若需要**自动采集**而不是注入，见 §5.9 的 `runtime-instrument.ts`。

### 5.7 Concolic 模糊测试战役（`fuzz.ts`）

`createFuzzCampaign()` 以 `probe-plan` 的符号种子为起点，生成确定性边界变异、目标路径与预测覆盖（`coverage.uniqueDirections`）。它是**语料与 oracle 生成器**；`--restore/--clean --fuzz` 会把 campaign 交给 `packages/restore/src/runtime-fuzz.ts` 的 `runFuzzing()` 在 quickjs 中真实执行，监控异常并记录真实分支覆盖。探针计划在符号结果不完整 / 截断或预测不可用 / 不完整 / 截断时降级 `complete` 并记录 `probe-symbolic-incomplete` / `probe-symbolic-truncated` / `probe-prediction-unavailable` / `probe-prediction-incomplete` / `probe-prediction-truncated`；fuzz 战役消费提供的或不完整 / 截断预测时同样降级并记录 `fuzz-prediction-unavailable` / `fuzz-prediction-incomplete` / `fuzz-prediction-truncated`。第九轮起 fuzz 把 seed 预测解析的 `malformed` 传播到计划 malformed / partial 与 `predictionPartial`，而缺失或 `null` 预测不被视为畸形。类型系统按 AST 参数槽位映射实参（直接参数标识符与赋值模式标识符），解构参数不扁平占位。

### 5.8 证据感知的 reduction 排序（restore）

`restoreProgram({ insight: true, reduce: true })` 会把 `audit.insight.candidates` 传入 `verified-reduction`，只调整候选**尝试顺序**（不可达函数、死绑定、不可调用调用优先）。静态守卫与 quickjs 重放等价仍是唯一接受条件。

### 5.9 真实运行时执行（`packages/restore/src/runtime-instrument.ts`）

`--restore/--clean` 可选 `--runtime-trace` / `--fuzz`；插桩、trace 采集、fuzz 战役执行与未插桩差分的实现以 `packages/restore/src/runtime-instrument.ts` 与 `packages/restore/src/runtime-fuzz.ts` 为准。边界不变：

- 插桩只改写**内存副本**，在 quickjs 封闭 sandbox 执行；探针预算耗尽时仍保留 helper 前导，避免生成调用未定义函数的代码；
- trace 污点只接受 source 先于 sink 的事件，避免执行顺序之外的同值误报；方法式 source（如 `localStorage.getItem`）记录调用返回值且只求值一次；
- 预算是事件数 / 用例数，超限 fail-closed：`complete` 只在没有任何截断、插桩失败、超时、反馈预算耗尽、差分反例与未应用实参时为 true，trace 还必须通过 `sourceHash` 绑定输入；
- 差分只在相同输入、环境与观测面下分别**未插桩**执行原程序与候选，且两侧完整、出现首个可观测差异时才记为可重放反例（`differential.counterexamples`，含实参 / globals、两侧指纹与首个差异字段）；超时 / 截断 / 实参注入失败 / 插桩干扰归为 `differential.incomplete`；
- 结果写入 `audit.runtimeTrace` / `audit.fuzz`；磁盘文件与输出代码不变。

动态污点限制：当前是值流匹配（字符串 sink 包含 source，非字符串要求同值），不是跨任意变换的完备传播证明；`runtime-taint-value-flow` 会常驻 limitations。静态污点对间接 / 成员 / 可选 `eval` 与 `Function` 构造器、闭包捕获和 `arguments` 使用标记 `indirect-eval` / `function-constructor` / `closure-capture-not-modeled` / `arguments-not-modeled` 并令 `complete=false`；不完整 concolic 结果记 `concolic-incomplete`，可行性不可判定记 `concolic-indeterminate`，畸形输入以 `concolic-no-inputs` 失败关闭为不可用；trace 未绑定源码记 `trace-unbound`，畸形 trace 字段记 `trace-malformed`，输入截断传播为 `trace-truncated`（失败关闭）；动态事件预算在类别间共享并去重且截断与输入顺序无关，畸形结果记 `dynamic-malformed`。第九轮起 dynamic 对畸形 symbolic 条目（非数组 `prunedBranches`、非整数 `nodeId`、非 `"true"` / `"false"` 的 `taken`）记畸形并失败关闭；cross-validation 容忍缺失 `branchFeasibility` / `prunedBranches` 并校验 `pathId` / `visit`。实时插桩 / fuzz 差分纳入错误 code、async rejection 与 droppedLogs；差分预算跳过时置 `runtime-fuzz-differential-budget` 且 complete=false。

### 5.10 静态 / 动态 / 混合覆盖矩阵

| 类别 | 能力 | 实现 |
| --- | --- | --- |
| 静态 | DFA / CFA / 抽象解释 / 约束 / 类型与效果 / 符号执行 / 污点 / 切片 / 模式匹配 | `dataflow`、`cfa`、`abstract-interpretation`、`constraints`、`type-system`、`symbolic`、`taint`、`cpg-query`、`patterns` |
| 动态 | 追踪 / 模糊测试 / 插桩 / 动态污点 | `trace`（注入验证）、`fuzz`（campaign）、`probe-plan`、`dynamic`、`restore/runtime-instrument`（真实执行） |
| 混合 | 静态引导动态验证 / 动态辅助静态 / concolic | `probe-plan`、`trace`、`type-system` 运行时类型、`symbolic-concolic`、`fuzz`、`dynamic` |

## 6. 洞察与裁决模型

`Insight` 的字段以 `packages/analysis/src/insight-types.ts` 为准：每条洞察带 `severity`、`confidence`、`verdict`、位置与主体、证据链与 `contradictory` 标记。

- **confirmed**：至少一条完整证据直接支持（如字面量常量分支、运行时矛盾、语法确定的动态代码）。
- **probable**：单层证据或 may 分析支持，但缺少第二来源 / 完整性。
- **inconclusive**：层间矛盾、预算截断或证据无法绑定。
- **refuted**：保留给后续消费者明确反证；当前内核不主动产生。

总体 `judgement`：

| assessment            | 条件                                   |
| --------------------- | -------------------------------------- |
| `contradictory`       | 存在层间矛盾 / CPG 结构错误 / 约束矛盾 |
| `degraded`            | 任一必需能力不完整或预算截断           |
| `sound-within-bounds` | 所有已请求能力完整且无矛盾             |

`risk` 由最高严重度聚合：`error → high`，`warning → medium`，否则 `low`。

`complete` 要求所有已请求能力完整。约束**收集**触顶会经 `constraints-collection-incomplete` 让 `constraint-solving-incomplete` 进入 reasons，因此不会再出现 `constraints-budget` 与 `sound-within-bounds` / `complete:true` 并存，且此时求解结果与报告的 `deductions` 均为空；仅推论输出上限触顶时记 `constraints-deduction-budget`，保留已可靠建立的推论子集并使能力与裁决降级。restore 证据门面 `createRestoreEvidence()` 的 `complete` 与 `judgement.reasons` 同步降级；restore 级输出切片（`maxInsights` / `maxProbes` / `maxSeeds`）截断时，顶层 `complete` 与嵌套 `judgement.complete` 均为 false，顶层 `assessment` 与 `judgement.assessment` 降级为 `degraded`，reasons 记 `restore-evidence-truncated`。

## 7. restore 集成（高内聚、低耦合）

`packages/restore/src` 只通过两个门面消费洞察，不直接依赖 CFA / CPG / 约束 / 类型 / probe 等内部模块：

| 门面 | 职责 |
| --- | --- |
| `packages/analysis/src/restore-evidence.ts` | `createRestoreEvidence()`：把 `investigate()` 压缩成纯 JSON 审计证据（judgement、候选、probe/seed、limitations） |
| `packages/analysis/src/program-analysis.ts` | `createProgramAnalysis()`：为 restore 的混合分析提供共享 CFG / binding table 与惰性 references / dataflow / abstract / symbolic 缓存；符号缓存按 CFG id + 有效选项稳定键区分，不因 seed / capturedKeys / budgets 不同而复用旧结果 |

接入点：

- `rebuildBundle(code, { insight: true })` → `audit.insight`；`restoreProgram()` / `cleanBundle()` 透传后出现在 `audit.rebuild.insight`；
- `packages/restore/src/transformer/expression/hybrid-analysis.ts` 只 import `createProgramAnalysis`，不再各自创建 binding table / CFG；`fold-hybrid-constants` 与解码器资格判定因此共享同一分析上下文；
- CLI：`--rebuild/--restore/--clean --insight` 附加审计证据；`--analyze --insight` 仍输出洞察 JSON。

边界：证据不改变删除 / 重建 / 等价判定；`audit.insight.complete=false` 与 limitations 必须由调用方降级消费。`rebuild` 仍从不执行输入。

## 8. 使用

```js
import { investigate, INSIGHT_SCHEMA_VERSION } from "cj";

const result = investigate(source, {
  // 默认运行全部静态层；显式子集会被补齐，避免缺失层静默变成“无发现”。
  analyses: ["dataflow", "abstract", "symbolic", "callgraph", "taint"],
  cpg: true,
  dynamic: observations, // 可选：运行时分支 / sink 观察
  trace: runtimeTrace, // 可选：calls / values / taint
  insight: {
    maxConstraints: 5000,
    maxDeductions: 1000,
    maxProbes: 500,
    maxSeeds: 32,
    maxFuzzCases: 64,
    includeReport: true, // 需要完整分析报告时
    mlir: true, // 在 model.mlir 中附上 MLIR-like CPG 文本
  },
});

result.insights; // 带 evidence / explanation / verdict
result.probePlan.probes;
result.probePlan.seeds;
result.fuzz; // concolic fuzz campaign（确定性语料 + 预测覆盖）
result.trace; // 注入 trace 时的调用 / 值 / 污点交叉验证
result.deductions;
result.contradictions;
result.capabilities;
result.judgement;
```

只取稳定分析报告时继续使用 `analyzeProgram()`；需要原始分层结果时使用 `runAnalysis()`（同进程，`internals` 不进入 JSON）。

入口契约：`options` 必须是对象，`options.insight` 必须是对象；`insight.maxConstraints` / `maxDeductions` / `maxProbes` / `maxSeeds` / `maxFuzzCases` / `maxOrigins` 必须是正整数，否则抛 `TypeError`，不会静默回退成默认预算。报告 `schemaVersion` 等于 `INSIGHT_SCHEMA_VERSION`。

## 9. 预算与边界

默认预算以各自的所有者为准：约束 / 推论上限在 `packages/analysis/src/constraints.ts`（`DEFAULT_MAX_CONSTRAINTS` / `DEFAULT_MAX_DEDUCTIONS`），探针 / concolic 种子上限在 `packages/analysis/src/probe-plan.ts`（`DEFAULT_MAX_PROBES` / `DEFAULT_MAX_SEEDS`），CFA 的单函数 CFG 节点与支配迭代上限在 `packages/analysis/src/cfa.ts`，单条污点洞察的 may 切片上限在 `packages/analysis/src/insight.ts`。

### 9.1 CFA 与真实 bundle 规模基线（洞察专项，可重跑）

历史测量环境：Node v24.23.0 · darwin/arm64。先运行 `pnpm build` 才能执行下列当前版本的基准命令。每个配置 / 规模在独立子进程中测量，`--repeat 3` 取中位数，峰值内存取 `process.resourceUsage().maxRSS`。

```bash
node packages/verification/dist/optimization/cfa-scale-benchmark.js --sizes 400,800,1600,3200 --repeat 3
node packages/verification/dist/optimization/cfa-scale-benchmark.js --sizes 100000 --repeat 3
node packages/verification/dist/optimization/investigate-bundle-benchmark.js \
  --file sample/mssdk.min.js --repeat 3 --config default,no-cpg --cfa
```

真实仓库 bundle（只读 `investigate()`，配置 `default` = 全部分析层 + CPG， `no-cpg` = `{ cpg: false }`）。以下改前基线是历史测量，依赖当时的源码布局和基线版本，当前 `HEAD` 不能替代该基线；两侧同文件、同配置、同 import 边界、`repeat=3`。
子进程停机阈值 `timeout=300000 ms`、`--max-old-space-size=4096`，全部 `exit=0`：

| bundle         | 版本     | 配置    | 中位耗时   | 峰值 RSS | complete |
| -------------- | -------- | ------- | ---------- | -------- | -------- |
| `mssdk.min.js` | current  | default | 2759.30 ms | 920.3 MB | false    |
| `mssdk.min.js` | baseline | default | 2992.37 ms | 925.7 MB | false    |
| `mssdk.min.js` | current  | no-cpg  | 2182.34 ms | 816.7 MB | false    |
| `mssdk.min.js` | baseline | no-cpg  | 2218.98 ms | 811.6 MB | false    |
| `sojson.v7.js` | current  | default | 66.98 ms   | 166.5 MB | false    |
| `sojson.v7.js` | baseline | default | 62.42 ms   | 165.9 MB | false    |
| `sojson.v7.js` | current  | no-cpg  | 61.53 ms   | 161.4 MB | false    |
| `sojson.v7.js` | baseline | no-cpg  | 65.99 ms   | 166.9 MB | false    |

`mssdk` 为 1304 个函数、6921 个 CFG 节点、单函数最大 101 节点；默认约束预算 5000 触顶（`constraints-budget`、`constraints-collection-incomplete`、 `constraints-opaque`），因此按契约 `complete=false`。mssdk default 改后比改前
约快 7.8%；峰值 RSS 受 4 GB 堆上限影响（未设上限的早期单版本运行约 1.49 GB，
本表约 0.92 GB），不能与未设阈值的数据混用。完整原因与两次运行见 [insights 成熟度复评](insights-maturity-review-2026-12-08.md)。

CFA 新旧相同节点规模（历史 `--legacy` 对照依赖当时的 HEAD 与源码布局；当前 HEAD 不保证指向旧实现，也不能直接作为该历史对照；
确定性菱形链 CFG；全部 `complete`）：

| 版本    | 节点 | 中位耗时   | 峰值 RSS  |
| ------- | ---- | ---------- | --------- |
| legacy  | 398  | 18.57 ms   | 97.8 MB   |
| current | 398  | 1.51 ms    | 55.0 MB   |
| legacy  | 798  | 108.51 ms  | 231.1 MB  |
| current | 798  | 2.71 ms    | 62.8 MB   |
| legacy  | 1598 | 734.38 ms  | 482.5 MB  |
| current | 1598 | 4.69 ms    | 71.6 MB   |
| legacy  | 3198 | 5602.56 ms | 1479.5 MB |
| current | 3198 | 8.50 ms    | 82.5 MB   |

`current` 99998 节点实测 261.46 ms / 599.4 MB；旧版 100000 节点为 O(V²) 内存
外推（约 1.4–1.5 TB），未实际运行。修复前 3198 节点已到 1.48 GB，因此旧版默认 `maxNodes=100000` 在工程上不可达。语义由 `packages/verification/src/analysis/cfa.test.ts` 的完整
支配集参考实现做差分验证。

明确非目标：

- 不嵌入 LLVM/MLIR、图数据库或本地依赖；不实现 CPGQL 解析器。
- 不执行输入、不创建 VM、不插桩、不运行真实 fuzzer；动态侧只消费注入观察。
- 不做 SMT / 完整约束理论组合；不做跨函数 DUG / 过程间切片。
- 语句级 DUG 不含 AST 表达式层；字段写入只有定义节点，没有 `REACHING_DEF`。
- `try/catch/finally` 的控制依赖继承 CFG 过近似（`cpg-cdg-exception-approximate`）。

未知不等于安全：`complete=false`、`truncated=true`、`inconclusive` 都要求调用方降级，不能作为删除、等价或“无漏洞”的证明。
