# 程序分析引擎（`src/restore/analysis/`）

本目录为代码清理器（`rebuild` / `restore` / `clean`）提供**只读、可审计、
有预算上限**的程序分析。分析永远不执行输入、不修改 AST，也不替转换 pass
做决定；它只把“可证明的事实 / 不可判定的未知”交给调用方。

## MECE 划分

按“回答的问题”划分职责，而不是按算法名字划分。每个模块只回答一个问题，
互不重复，合起来覆盖清理器需要的全部静态证据：

| 层         | 模块                         | 唯一回答的问题                                       | 不负责                       |
| ---------- | ---------------------------- | ---------------------------------------------------- | ---------------------------- |
| 结构层     | `cfg.js`                     | 哪些点可达？控制流如何连接？                         | 值、污点、可行性             |
| 效果层     | `effect-model.js`            | 求值会产生哪些可观测效果？是否可安全删除？           | 数据流、路径、信息流         |
| 引用层     | `references.js`              | 名字在何处被定义 / 读取 / 写入 / 调用？              | 定义是否到达、值是什么       |
| 数据流层   | `dataflow.js`                | 哪些定义到达某点？哪些变量在该点活跃？               | 值的具体范围、路径可行性     |
| 抽象解释层 | `abstract-interpretation.js` | 每个点上变量的可能抽象值（常量 / 区间 / truthiness） | 路径约束、source→sink 信息流 |
| 符号执行层 | `symbolic.js`                | 哪些路径可行？路径约束与符号返回值是什么？           | 全程序污点、过程间摘要       |
| 过程间层   | `callgraph.js`               | 调用点解析到哪些函数？函数摘要是什么？               | 数据流 / 污点传播本身        |
| 信息流层   | `taint.js`                   | 敏感 source 能否到达 sink？经过哪些点？              | 数值范围、路径条件求解       |
| 编排层     | `index.js`                   | 如何按需组合以上分析并输出稳定报告？                 | 任何具体分析算法             |

`lattice.js` 是共享的格运算与不动点原语，`report.js` 负责报告稳定化，
`cross-validate.js` 负责混合证据合并；三者是实现基础设施，不单独构成分析层。

“互斥”体现在：效果层只判断可观测效果；数据流只产出到达 / 活跃集合，
不判断值；抽象解释只产出值域，不做 source→sink；符号执行只探索路径，
不做全程序传播；污点只传播信息流，不做区间运算。高层可以消费低层
（`taint → callgraph`，`symbolic → cfg`，`hybrid → abstract + symbolic`），
但低层不得反向依赖。

## 混合交叉验证

默认同时请求 `abstract` 与 `symbolic` 时，编排层会把两者的分支结论放在
一起比较，输出 `hybrid` 段：

- `corroborated`：两层都证明同一分支方向不可行（高置信证据）；
- `abstractOnly` / `symbolicOnly`：只有一层给出结论（另一层更保守）；
- `disagreements`：两层证明相反方向不可行。这是**模型不健全的信号**，
  会计入 `findings`（`code: "layer-disagreement"`）并把 `complete` 置为
  `false`，但绝不会据此删除或重写代码。

交叉验证只合并证据，不新增值域 / 路径 / 污点语义，因此仍属于编排层；
它只读，且结果确定、可哈希。

“穷尽”体现在清理器需要回答的七类问题：**能不能到达（结构）**、
**有没有可观测效果（效果）**、**用没用（引用/数据流）**、**值可能是什么
（抽象值）**、**这条路径可能吗（符号执行）**、**信息从哪来到哪去（污点）**、
**跨函数怎么连（调用图）**。编排层负责组合与报告，不新增分析语义。

## 统一约定

- **只读**：所有模块接收 Babel `NodePath` / AST，绝不 `replaceWith` / `remove`。
- **fail-closed**：`unknown` 不等于安全。出现直接 `eval` / `with`、动态成员、
  未解析调用、超预算时，结论降级为 `inconclusive`，并记录 `limitations`。
- **有界**：循环、路径、状态数都有预算；超预算返回 `truncated: true`，
  调用方不得把截断结果当作完整证明。
- **确定性**：节点 id、绑定 key、finding 顺序都由遍历顺序决定；输出可直接
  写入审计并被哈希。
- **绑定身份**：局部绑定用 `name#bN`，全局用 `global:name`，字段用
  `root.prop` / `root[*]`。不同作用域的同名变量不会混淆。

## 消费方式

```js
import { analyzeProgram } from "./src/restore/analysis/index.js";

const report = analyzeProgram(astOrCode, {
  analyses: ["dataflow", "abstract", "symbolic", "taint", "callgraph"],
  budgets: { maxPaths: 32, maxSteps: 2000 },
});
```

单个模块也可以直接使用；它们只依赖 `cfg.js` / `references.js` / `lattice.js`，
不依赖编排层。`rebuildBundle(..., { analysis: true })` 会把摘要写入
`audit.analysis`（默认关闭，保证既有输出与基线不变）。

## 不变量与已知边界

- CFG 对 `try/catch`、`switch` 与循环是**保守过近似**：catch 入口视为可达，
  异常地点不精确；因此“数据流没有到达定义”只表示“在建模内没有”，
  不能单独作为删除依据，删除仍需 pass 自身的守卫。
- 符号执行是**有界**探索，不是完备验证；`infeasible` 只来自可证明矛盾的
  约束，`feasible` 可能包含未能求解的路径。
- 污点分析区分 source / sink / sanitizer，但不会自动把“未知调用”判为安全；
  未解析调用会传播 `unknown` 并降低置信度。
- 源码自省（`Function.prototype.toString`、栈行列）永远不在等价性保证内。
