# 代码属性图（CPG）

**结论：CPG 是已有分析事实的只读投影与查询基础设施，不是新的分析层；显式请求才构建，完整性不足时必须保守暴露而不是补造事实。**

阅读顺序：先确认它与 CJIR / 分析层的边界，再看节点与边的来源，最后使用查询和切片接口。

`packages/analysis/src/cpg.ts` 把已有的结构层、引用层、数据流层与过程间层投影成 **一张**带类型的节点 / 边图，并提供 `cpg-query.ts` 的只读邻接查询与 may 切片。它不执行输入、不修改 AST、不新增分析层，也不重复推导任何层已经给出
的事实；它是编排 / 基础设施，与 [`ProgramIR`](analysis-ir.md) 同级，而不是
第 11 个 MECE 分析层。

CPG 默认不进入 `analyzeProgram()` 的报告。只有显式请求时才构建：

```js
import { analyzeProgram } from "@cj/analysis";

const report = analyzeProgram(source, { cpg: true });

report.cpg.nodes; // 节点
report.cpg.edges; // 边
report.cpg.stats; // 计数
report.cpg.complete; // fail-closed 完整性
```

命令行等价入口（先运行 `pnpm build`）：

```bash
node packages/cj/dist/cli.js target.js --analyze --cpg -o analysis.json
```

`--cpg` 只能与 `--analyze` 组合；`--analyses cpg` 仍然是非法的层名。

## 节点

节点类型（`Function` / `CfgNode` / `Binding` / `Definition` / `Use` / `Call`）以 `packages/analysis/src/cpg-graph.ts` 的 `CPG_NODE_TYPES` 为准；各类型的字段在 `cpg.ts`（`Function` / `CfgNode` / `Call`）与 `dug.ts`（`Binding` / `Definition` / `Use`）的 `addNode()` 调用处构造。`Call` 对应 `js.call` / `js.tagged_template` op；`Binding` 的 `key` 是 `bN` / `global:name` / `this`。

节点 id 由构建顺序决定（`n0`、`n1`…），一次构建内稳定；不承诺跨 `analyzeProgram` 调用的持久身份（Babel 重新 parse 后节点会重建）。定义 id `dN` / `wN` 在每个函数内重新开始，因此 CPG 用节点 id 命名空间隔离，绝不把
不同函数的 `d0` 混成一个节点。

## 边

边类型（`CONTAINS` / `CFG` / `CDG` / `FLOWS_TO` / `REF` / `REACHING_DEF` / `CALL`）及其端点与属性以 `packages/analysis/src/cpg-graph.ts` 的 `CPG_EDGE_KINDS` 与 `packages/analysis/src/cpg.ts`、`packages/analysis/src/dug.ts` 为准；控制依赖边由 `packages/analysis/src/cdg.ts` 计算。`REACHING_DEF` 是 **may** 关系，`FLOWS_TO` 是语句内部的保守补充，见下文定义-使用一节。

派生视图（不重复存储边）：

- **CFG**：`kind === "CFG"`；
- **Reference Graph**：`Binding` 节点 + `REF` 边；
- **Call Graph**：`Call` 节点 + `CALL` 边；
- **DUG / DDG**：`REACHING_DEF`；
- **DFG**：`REACHING_DEF` 的语句级投影（`cpgDataFlowEdges()`）；
- **CDG**：`CDG`；
- **PDG**：`CDG ∪ REACHING_DEF`（`cpgProgramDependenceEdges()`）。

## 控制依赖（CDG）

`cdg.ts` 只在结构层上计算：

1. 计算域 `D = 从入口可达 ∩ 能到达出口`；入口不可达的死代码不参与， `for (;;) {}` 一类“可达但无法到达出口”的节点记 `cdg-no-exit-path` 并令 CDG 不完整。
2. 在反向 CFG（根为 `exit`）上复用 `packages/core/src/shared/dominators.ts` 的 immediate-dominator 求解器，按逆后序运行 Cooper–Harvey–Kennedy，得到直接后支配者 `ipdom`；反向可达与逆后序由 `packages/core/src/shared/graph-traversal.ts` 的共享图原语构造。
3. 对每条 CFG 边 `(Y, Z)`，若 `Z` 不后支配 `Y`，从 `Z` 沿 `ipdom` 上溯到 `ipdom(Y)`（不含）之间的节点控制依赖于 `Y`。

`try/catch/finally` 的异常地点在本仓库的 CFG 中本就是保守过近似（只有显式 `throw` 建异常边）；CPG 继承该过近似并记 `cpg-cdg-exception-approximate`，第八轮起该近似同时令 `cdgComplete=false` 与上层 `complete=false`。CDG 不是路径
可行性或等价性证明。

## 定义-使用（DUG / DFG）

`REACHING_DEF` 只来自数据流层的 `defUse`，是 **may** 关系（汇合点取并集），
不是 must 定义。约束：

- 字段写入在当前数据流中不进入 gen/kill，因此只有定义节点、没有 `REACHING_DEF` 出边，并记 `cpg-field-write`；
- 闭包 / 跨函数绑定保留 `REF` 身份，但不发射跨函数 `REACHING_DEF`；记 `cpg-closure-cross-function` 并令 `dugComplete=false`；
- `FLOWS_TO` 是语句内部“读取 → 定义”的保守补充，用于 `x = x + 1` / `x++` 一类切片精度；它不是 Joern 的 AST/DDG 边。

- 第七轮加固：同节点 `FLOWS_TO` 仅为相同 `bindingKey` 与 `accessPath` 的 use → definition 发射，避免多变量语句产生伪流边；dug / reference-path 过滤空洞路径与错误绑定。
- 第八轮加固：CPG 的 CDG / callgraph / def-use dataflow limitations（含 `cpg-dataflow-incomplete`）会令上层 `complete=false`；CPG verifier 拒绝非普通原型对象 / 数组（内置 exotic 与自定义类实例；数组须 `Array.prototype`、对象须 `Object.prototype` 或 `null` 原型）；查询切片区分畸形 start 类型（`cpg-slice-malformed`）与未知 start id（`cpg-slice-start-unknown`），缺失节点 / 空可达集合不再被当作全图。

## 查询与切片

`cpg-query.ts` 提供：

```js
import {
  cpgBackwardSlice,
  cpgForwardSlice,
  cpgDefUseChain,
  cpgDefinitionsOf,
  cpgCallersOf,
  cpgCalleesOf,
  cpgDataFlowEdges,
} from "@cj/analysis";

const slice = cpgBackwardSlice(report.cpg, useNodeId, { maxNodes: 5000 });
```

切片是 **may 切片**：数据方向走 `REACHING_DEF` / `FLOWS_TO`，控制方向走 `CDG`，并通过 `CONTAINS` 把站点提升到语句（前向切片从语句 / Call 起点提升其中包含的 Definition / Use / Call 站点，后向切片先提升 Use 再回溯定义）；不沿原始 `CFG`、`REF` 或 `CALL` 当数据边，也不跨函数。结果始终带 `cpg-slice-may`；截断时 `truncated=true`、`complete=false`。切片外的节点不构成“不会执行”或 “值无影响”的证明。

`cpgCallersOf` / `cpgCalleesOf` 只返回已解析的 `CALL` 边；未解析 / 动态调用
保留在 `Call` 节点的 `resolution` / `reason` 中，绝不猜测被调。

## 预算与 fail-closed

默认预算不在 `DEFAULT_BUDGETS` 中，避免改变默认报告；节点 / 边上限与单函数 CDG 边 / 节点上限的数值以 `packages/analysis/src/cpg-graph.ts` 的 `CPG_BUDGETS` 与 `normalizeBudgets()` 为准。

可通过 `analyzeProgram(source, { cpg: { maxNodes, maxEdges, ... } })` 覆盖。
超预算时 `truncated=true`、`complete=false`，并写入稳定 code（`cpg-node-budget`、 `cpg-edge-budget`、`cdg-node-budget`、`cdg-edge-budget`、`cpg-cdg-edge-budget` 等）；绝不静默丢证据。`cpgReachable` 把起点计入 `maxNodes`，起点超预算时截断并置 `truncated=true`；CDG 工作/迭代预算未收敛同样置 `truncated=true`。

`cpg-verify.ts` 在构建结束时检查 id 唯一性、端点存在、重复边、作用域
（CFG / CDG / REACHING_DEF 不跨函数）、REF 绑定一致性与 JSON 安全（祖先环被拒绝，非环共享引用允许，JSON 深度上限 `MAX_JSON_DEPTH = 128`；null / 非对象 / 非数组 / null 条目 / 非有限数字失败关闭，边去重键涵盖 labels / role / resolution / bindingKey）；任何结构
诊断都会并入 `limitations` 并令 `complete=false`，但图仍返回。`cpg-query.ts` 的 `cpgCalleesOf` 按数值 `cfgId` 匹配并拒绝非 Function / NaN target，畸形图返回 `cpg-slice-malformed`、未知 start id 返回 `cpg-slice-start-unknown` 且 complete=false；PDG 控制边与查询节点排序使用确定性规范顺序（`compareNodeIds` 兜底），不依赖宿主 locale 或插入顺序；`cpg-mlir.ts` 对 `constructor` / `__proto__` 等原型名按 `cpg.unknown` 渲染，report 序列化不会把 CPG 节点误判为 Babel AST。

报告里的 `cpg` 对象包含 `structureComplete`、`callComplete`、`dugComplete`、 `cdgComplete`、`complete`、`truncated`、`limitations` 与 `diagnostics`。这些
标志只描述 CPG 自身，不改变 pass 的删除 / 等价判断；`pnpm vv` 仍是完成定义。

## MLIR 文本投影

`renderCPG(cpg)`（`packages/analysis/src/cpg-mlir.ts`）把同一张图渲染成确定性的 MLIR-like 文本：`module @"cj.cpg"` 下每个节点是一个 `cpg.*` op，每条边是带 `kind` 属性的 `cpg.edge`，类型为 `!cpg.*`（op 名对照表以该文件为准）。它只采用 MLIR 的表面契约，不依赖 LLVM/MLIR 运行时、不实现 SSA / Region / lowering；
节点 / 边顺序与 CPG 数组一致，属性键顺序固定，因此文本可直接 diff。
渲染器有自己的节点 / 边预算，截断时输出 `renderer budget` 注释并在模块头声明 `complete: false`，端点缺失
时以 `!cpg.unknown` 标注，不静默丢边。

```js
import { renderCPG } from "@cj/analysis/cpg-mlir.js";

const text = renderCPG(cpg); // deterministic MLIR-like module
```

## 与 Joern 的对应

| Joern | 本仓库 |
| --- | --- |
| `METHOD` / `CALL` / `LOCAL` | `Function` / `Call` / `Binding` |
| CFG | `CFG`（保留语义边标签） |
| CDG / PDG | `CDG` / `CDG ∪ REACHING_DEF` |
| REACHES / reaching-def DDG | `REACHING_DEF`（may） |
| REF | `REF` |
| CALL | `CALL` |
| AST / `ARGUMENT` / `RECEIVER` / `METHOD_RETURN` | 未建模：本仓库的 CFG 是语句级；`CONTAINS` 只是粗粒度包含，参数访问路径保留在 `Call` 节点属性上 |

没有 CPGQL 解析器、图数据库或本地依赖；查询是纯 JavaScript 函数，图本身是
纯 JSON。
