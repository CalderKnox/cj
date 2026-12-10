# 洞察引擎（`packages/analysis/src`）

本目录为代码清理器（`rebuild` / `restore` / `clean`）提供**只读、可审计、
有预算上限**的程序分析与洞察。程序混合分析是它的子集：分析层产出证据，
洞察层把证据组织成问题、解释与裁决。分析永远不执行输入、不修改 AST，
也不替转换 pass 做决定；它只把“可证明的事实 / 不可判定的未知”交给调用方。

## 洞察层

`insight.ts` 是洞察入口；八个动词构成 MECE 能力链： **investigate/probe → explore → analyze → mine → model → verify → deduce/explain → judge**。能力分类、依赖与状态在 `insight-taxonomy.ts`，
完整契约见 [`docs/insight-engine.md`](../../../docs/insight-engine.md)。

新增内核：

- `cfa.ts`：支配、自然循环、SCC、可归约性与沿已解析调用的函数可达性；
- `constraints.ts`：符号 / 抽象 / 类型约束的收集与有界求解（路径内矛盾、
  全局 may 推论、opaque 披露）；
- `type-system.ts`：绑定级抽象类型、函数效果摘要与不可调用调用的诊断；
- `probe-plan.ts`：探针、确定性模糊测试语料、concolic 种子与路径预言；
- `cpg-mlir.ts`：CPG 的 MLIR 形状文本投影（`module @"cj.cpg"`，无原生 MLIR 依赖）；
- `restore-evidence.ts`：restore 面向的洞察证据门面（`audit.insight`）；
- `program-analysis.ts`：restore 混合分析的共享 CFG / binding table / 惰性分层缓存；
- `patterns.ts`：轻量 AST 模式匹配（动态代码、原型 / 反射写入、危险调用、ReDoS 等）；
- `trace.ts`：运行时调用 / 值 / 污点 trace 归一化与静态交叉验证；
- `fuzz.ts`：有界 concolic 模糊测试战役（确定性语料、边界变异、预测覆盖）；
- `insight-taxonomy.ts`：八动词能力分类与结构校验；
- `insight.ts`：一次分析运行之上的洞察、证据、解释与总体裁决。

洞察能力不新增 `ANALYSIS_IDS`、不改变默认 `analyzeProgram()` 报告；缺少某一
层时对应能力标记 `available:false` / `complete:false`。动态侧仍然只消费注入的
纯数据观察，probe / fuzz / concolic 输出计划，不执行输入。

## MECE 划分

按“回答的问题”划分职责，而不是按算法名字划分。每个模块只回答一个问题，
互不重复，合起来覆盖清理器需要的全部静态证据：

| 层 | 模块 | 唯一回答的问题 | 不负责 |
| --- | --- | --- | --- |
| 结构层 | `cfg.ts` | 哪些点可达？控制流如何连接？ | 值、污点、可行性 |
| 效果层 | `effect-model.ts` | 求值会产生哪些可观测效果？是否可安全删除？ | 数据流、路径、信息流 |
| 引用层 | `references.ts` | 名字在何处被定义 / 读取 / 写入 / 调用？ | 定义是否到达、值是什么 |
| 数据流层 | `dataflow.ts` | 哪些定义到达某点？哪些变量在该点活跃？ | 值的具体范围、路径可行性 |
| 抽象解释层 | `abstract-interpretation.ts` | 每个点上变量的可能抽象值（常量 / 区间 / truthiness） | 路径约束、source→sink 信息流 |
| 符号执行层 | `symbolic.ts` | 哪些路径可行？路径约束与符号返回值是什么？ | 全程序污点、过程间摘要 |
| 过程间层 | `callgraph.ts` | 调用点解析到哪些函数？函数摘要是什么？ | 数据流 / 污点传播本身 |
| 信息流层 | `taint.ts` | 敏感 source 能否到达 sink？经过哪些点？ | 数值范围、路径条件求解 |
| 动态证据层 | `dynamic.ts` | 运行时实际执行了哪些分支 / 触达了哪些 sink？与静态证明是否一致？ | 执行输入、创建 VM、完整覆盖证明 |
| 编排层 | `index.ts` | 如何按需组合以上分析并输出稳定报告？ | 任何具体分析算法 |

`lattice.ts` 是共享的格运算与不动点原语，`report.ts` 负责报告稳定化， `cross-validate.ts` 负责集合内静态证据合并；`symbolic-concolic.ts` 是符号
执行的具体输入桥（helper，不单独构成分析层）。它们都属于实现基础设施。

Cut 0 之后，调用相关的共享基础设施进一步收敛到：

- `eff.ts`：效果格与严重度排序；
- `op-ast.ts` / `op-symbol.ts`：函数 / 类判定、`mayBeObject`、三模式 `staticKeyOf`、`accessPathOf` / `rootSymbolOf`；
- `call-shape.ts`：`isCallNode`、`targetNameOf`、`calleeIdentityOf`、`callSiteOf`；
- `call-resolve.ts`：`resolveCall`；
- `call-op.ts`：调用内在效果（`intrinsicCallEffects`）；
- `call-boundary.ts`：调用后绑定失效；
- `ir.ts`：`ProgramIR` 一次构建 table / references / ops，callgraph 与 `analyzeProgram` 共用。

这些模块都由 `taxonomy.test.ts` 登记为基础设施。`js.call` op 已由 `buildCallOps` 构造并由 callgraph 消费；`ir-verify.ts` 在 build 时校验 12 个结构码，诊断并入 `limitations` 并置 `complete=false`。registry 仍延后到第二个 op/interface。

CPG 投影是另一组基础设施，不是第 11 个 MECE 层：

- `cpg.ts`：装配节点 / 边与报告（`Function`、`CfgNode`、`Binding`、 `Definition`、`Use`、`Call`；`CONTAINS`、`CFG`、`CDG`、`FLOWS_TO`、 `REF`、`REACHING_DEF`、`CALL`）；
- `cpg-graph.ts`：节点 / 边分配、预算、稳定 id 与排序键；
- `dug.ts`：定义 / 使用节点、Reference Graph、may Def-Use（`REACHING_DEF`）
  与闭包边界披露；
- `cdg.ts`：CHK 直接后支配者与 FOW 控制依赖；
- `cpg-query.ts`：只读邻接查询、may 切片、def-use 链与 callers / callees；
- `cpg-verify.ts`：CPG 结构校验，失败关闭但保留图。

洞察内核同样属于基础设施，不是新的 MECE 分析层：`cfa.ts`、`constraints.ts`、 `type-system.ts`、`probe-plan.ts`、`cpg-mlir.ts`、`restore-evidence.ts`、 `program-analysis.ts`、`patterns.ts`、`trace.ts`、`fuzz.ts`、`insight-taxonomy.ts`、 `insight.ts`。
它们由 `taxonomy.test.ts` 登记，并由 `docs/insight-engine.md` 给出契约。

只有显式 `cpg` 请求才构建；默认报告与 `ANALYSIS_IDS` 不变。Schema、
算法与切片语义见 [`docs/cpg.md`](../../../docs/cpg.md)。

“互斥”体现在：效果层只判断可观测效果；数据流只产出到达 / 活跃集合，
不判断值；抽象解释只产出值域，不做 source→sink；符号执行只探索路径，
不做全程序传播；污点只传播信息流，不做区间运算；动态层只消费运行时观察，
不执行输入、不新增静态语义。高层可以消费低层（`symbolic → references`， `taint → callgraph`，`dynamic → abstract + symbolic + taint`， `hybrid → abstract + symbolic`），但低层不得反向依赖。

## 混合交叉验证

默认同时请求 `abstract` 与 `symbolic` 时，编排层会把两者的分支结论放在
一起比较，输出 `hybrid` 段：

- `corroborated`：两层都证明同一分支方向不可行（高置信证据）；
- `abstractOnly` / `symbolicOnly`：只有一层给出结论（另一层更保守）；
- `disagreements`：两层证明相反方向不可行。这是**模型不健全的信号**，
  会计入 `findings`（`code: "layer-disagreement"`）并把 `complete` 置为 `false`，但绝不会据此删除或重写代码。

交叉验证只合并证据，不新增值域 / 路径 / 污点语义，因此仍属于编排层；
它只读，且结果确定、可哈希。

“穷尽”体现在清理器需要回答的七类问题：**能不能到达（结构）**、 **有没有可观测效果（效果）**、**用没用（引用/数据流）**、**值可能是什么
（抽象值）**、**这条路径可能吗（符号执行）**、**信息从哪来到哪去（污点）**、 **跨函数怎么连（调用图）**。动态证据层回答第八类问题：**实际运行时发生了什么
（分支 / sink / 具体输入）**，并用它检验前七类结论。编排层负责组合与报告，
不新增分析语义。

## 动态证据与 concolic

动态层**不执行输入**。调用方（引擎、测试或审计管线）把运行时观察以纯数据
注入 `analyzeProgram(input, { dynamic: observations })`：

```jsonc
{
  "runtime": "quickjs-wasi",
  "sourceHash": "9f2c…",
  "seed": 1,
  "complete": true,
  "branches": [
    { "line": 12, "column": 4, "taken": true }, // 也可用 nodeId
    { "line": 18, "taken": "false" },
  ],
  "taint": [
    {
      "sink": { "name": "eval", "line": 12 },
      "source": { "accessPath": "document.cookie" },
    },
  ],
  "inputs": {
    // 可选：驱动 concolic 的具体值
    "globals": { "flag": true },
    "functions": { "decoder": [42, "abc"] },
  },
}
```

交叉验证规则：

- **确认（confirmed）**：静态层（抽象解释 / 符号执行）已证明该方向可行；
- **精化（refined）**：静态层给出 `both` 或没有结论，运行时补充了“该方向
  可达”的证据；
- **矛盾（dynamic-contradiction）**：静态层证明某方向不可行，运行时却走了
  该方向。这是模型不健全的信号，写入 findings 并令 `complete=false`；
- **未观察到 ≠ 不可行**：未出现的分支 / taint finding 只记为未覆盖，不反证；
- **无法归属**：观察位置匹配不到 CFG（或同一行有多个 test）时，记 `dynamic-unmatched-branch` / `dynamic-branch-ambiguous` 并失败关闭；
- **必须可绑定**：`sourceHash` 必须与 `sourceHash(source)` 一致且 `complete === true`；未绑定、过期或“程序有 test 却零事件”分别记 `dynamic-unbound` / `dynamic-stale` / `dynamic-no-events`，并失败关闭。

`inputs` 会触发 **concolic** 执行（`symbolic-concolic.ts`）：把具体实参 / 全局值灌入符号状态，让原本未知的分支坍缩为一条具体路径。这条路径与运行时
分支逐节点比对；不一致记为 `concolic-disagreement`，同样失败关闭。

动态层默认不运行（避免把“没有观察”误报成一层空结果）；只有显式请求 `--analyses dynamic` 或传入 `dynamic` 观察时才出现。CLI 用 `--analyze --dynamic observations.json` 注入，仍然只读、不执行输入。

## 统一约定

- **只读**：所有模块接收 Babel `NodePath` / AST，绝不 `replaceWith` / `remove`。
- **fail-closed**：`unknown` 不等于安全。出现直接 `eval` / `with`、动态成员、
  未解析调用、超预算时，结论降级为 `inconclusive`，并记录 `limitations`。
- **有界**：循环、路径、状态数都有预算；超预算返回 `truncated: true`，
  调用方不得把截断结果当作完整证明。
- **确定性**：节点 id、绑定 key、finding 顺序都由遍历顺序决定；输出可直接
  写入审计并被哈希。
- **绑定身份**：局部绑定用 `name#bN`，全局用 `global:name`，字段用 `root.prop` / `root[*]`。不同作用域的同名变量不会混淆。

## 消费方式

```js
import { analyzeProgram, sourceHash } from "@cj/analysis";

const report = analyzeProgram(astOrCode, {
  analyses: ["dataflow", "abstract", "symbolic", "taint", "callgraph"],
  budgets: { maxPaths: 32, maxSteps: 2000 },
});

// 有运行时观察时（由调用方收集，分析器只读消费）：
const hybrid = analyzeProgram(code, {
  dynamic: {
    sourceHash: sourceHash(code), // 观察必须来自同一份源码
    complete: true, // 仅在观察采集完整时设为 true
    branches: [{ line: 12, taken: true }],
    inputs: { globals: { flag: true } },
  },
});
```

单个模块也可以直接使用；它们只依赖 `cfg.ts` / `references.ts` / `lattice.ts`，
不依赖编排层。`rebuildBundle(..., { analysis: true })` 会把摘要写入 `audit.analysis`（默认关闭，保证既有输出与基线不变）。

## 不变量与已知边界

- CFG 对 `try/catch`、`switch` 与循环是**保守过近似**：catch 入口视为可达，
  异常地点不精确；因此“数据流没有到达定义”只表示“在建模内没有”，
  不能单独作为删除依据，删除仍需 pass 自身的守卫。
- 符号执行是**有界**探索，不是完备验证；`infeasible` 只来自可证明矛盾的
  约束，`feasible` 可能包含未能求解的路径。
- 污点分析区分 source / sink / sanitizer，但不会自动把“未知调用”判为安全；
  未解析调用会传播 `unknown` 并降低置信度。
- 调用是不透明边界：被嵌套函数写入的外层绑定（以及未绑定全局）在调用后会
  被抽象解释置为 unknown、被符号执行换成新符号。只读闭包不会触发该降级，
  因此常见常量折叠不受影响。
- 字段写入不 kill 根绑定的到达定义；闭包读取 / 写入与动态成员（`[*]`）
  对数据流不可见时 `complete=false`。
- 符号执行只在可证明未被改写时保留对象字面量属性：成员写入 / 更新 / delete、
  别名共享、调用逃逸都会让根绑定失效；getter / setter 视为不透明。
- 严格相等按 `===`（NaN 不等于自身、-0 等于 0），宽松 `==`/`!=` 单独建模；
  同一符号的反射性比较不再被当作矛盾证明。
- CFG 对 labeled break、for 循环体顺序与 switch case 谓词采用标准形状， case 值不会被误当成 boolean truthiness 精化。
- 动态证据只是**输入**：未观察到的分支 / sink 不构成反证；观察无法匹配 CFG、
  被截断、未绑定源码指纹或与静态证明矛盾时，`complete=false`。
- 源码自省（`Function.prototype.toString`、栈行列）永远不在等价性保证内。
