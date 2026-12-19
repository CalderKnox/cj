# 洞察引擎（`packages/analysis/src`）

**结论：本目录只读、可审计、有预算上限地产出程序证据与洞察；它不执行输入、不修改 AST，也不替转换 pass 做决定，只把“可证明的事实 / 不可判定的未知”交给调用方。**

```text
交付目标：为代码清理器提供只读、可审计、有预算上限的程序分析与洞察证据
│
├── 1. MECE 分析层     按“回答的问题”划分的静态证据层，层间依赖单向
├── 2. 混合交叉验证   只在编排层合并静态与动态证据，不新增分析语义
└── 3. 洞察与边界     八个动词的洞察能力链、concolic 输入与 fail-closed 统一约定
```

本目录为代码清理器（`rebuild` / `restore` / `clean`）提供**只读、可审计、
有预算上限**的程序分析与洞察。程序混合分析是它的子集：分析层产出证据，
洞察层把证据组织成问题、解释与裁决。分析永远不执行输入、不修改 AST，
也不替转换 pass 做决定；它只把“可证明的事实 / 不可判定的未知”交给调用方。

## 洞察层

**按证据来源定位实现。** `insight-branches.ts` 复用 `dynamic.ts` 的位置匹配，把计划内探针与静态结论、实测方向对齐。`insight-understanding.ts` 在函数内回溯到达定义，并区分种子预测与可信反证。两者均由 `investigate()` 按需生成，不新增分析层。

`insight.ts` 是洞察入口；八个动词构成 MECE 能力链： **investigate/probe → explore → analyze → mine → model → verify → deduce/explain → judge**。能力分类、依赖与状态在 `insight-taxonomy.ts`，
完整契约见 [`docs/insight-engine.md`](../../../docs/insight-engine.md)。

洞察内核的清单与各自职责以本体和 `packages/verification/src/analysis/taxonomy.test.ts` 的 infrastructure 集合为准。

洞察能力不新增 `ANALYSIS_IDS`、不改变默认 `analyzeProgram()` 报告；缺少某一
层时对应能力标记 `available:false` / `complete:false`。动态侧仍然只消费注入的
纯数据观察，probe / fuzz / concolic 输出计划，不执行输入。

## MECE 划分

按“回答的问题”划分职责，而不是按算法名称划分。每个模块只回答一个问题，
互不重复，合起来覆盖清理器需要的全部静态证据。层、模块与每层唯一回答的问题以 `taxonomy.ts` 的 `ANALYSIS_LAYERS` 为准，模块归属由 `packages/verification/src/analysis/taxonomy.test.ts` 校验。

`lattice.ts` 是共享的格运算与不动点原语，`report.ts` 负责报告稳定化， `cross-validate.ts` 负责集合内静态证据合并；`symbolic-concolic.ts` 是符号
执行的具体输入桥（helper，不单独构成分析层）。它们都属于实现基础设施。

`@cj/core/shared/graph-traversal.ts` 与 `@cj/core/shared/dominators.ts` 拥有通用可达性、逆后序、环和立即支配者求解；分析层只提供 CFG / 调用图的节点与边语义、域约束和预算，不复制图算法。公共文档中的 CDG、CFA、支配树与依赖环结果都是这些共享原语的领域实例。

Cut 0 之后，调用相关的共享基础设施（效果格、调用形状、调用解析、内在效果、调用边界与调用 op）同样由 `taxonomy.test.ts` 登记为基础设施。`js.call` 与 `js.tagged_template` op 记录由 `buildCallOps` 从 v2 call-like op 投影，callgraph 消费并在构建时运行 `verifyOps`；失败的 `ir/*` 结构诊断并入 `limitations` 并置 `complete=false`。按 op 名查询的 registry 仍延后到出现需要它的消费者时。

CPG 投影是另一组基础设施，不是第 11 个 MECE 层，模块清单同样由 `taxonomy.test.ts` 登记。

只有显式 `cpg` 请求才构建；默认报告与 `ANALYSIS_IDS` 不变。Schema、
算法与切片语义见 [`docs/cpg.md`](../../../docs/cpg.md)。

洞察内核同样属于基础设施，不是新的 MECE 分析层，由 `taxonomy.test.ts` 登记，契约见 [`docs/insight-engine.md`](../../../docs/insight-engine.md)。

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
- **绑定身份**：绑定 key 局部用 `bN`，全局用 `global:name`；访问路径用 `name#bN`，字段用 `root.prop` / `root[*]`。不同作用域的同名变量不会混淆。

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

单个模块也可以直接使用；它们不依赖编排层，层间依赖方向由 `ANALYSIS_LAYERS` 的 `dependsOn` 约束。`rebuildBundle(..., { analysis: true })` 会把摘要写入 `audit.analysis`（默认关闭，保证既有输出与基线不变）。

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
