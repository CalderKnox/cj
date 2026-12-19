# cj 迭代验收报告 · 95/100（第二轮）

**本轮复核以原始反例能否被拒绝为准。先看修复和入口级回归，再读评分；不可复现的性能变化不计为收益。**

```text
结论：第二轮复评 95.05/100，严格 V&V ACCEPTED；试验路径保持 opt-in
│
├── 语义修复    同节点先写后读 / 闭包与 getter 写 / arguments 参数别名三类读取点；首轮 12 项失败 → 24/24
├── 独立复核    40 656 次固定 / 穷举 / 随机执行 0 不匹配；反例进入冻结语料与本体事实
├── 验收证据    六阶段全 PASS，accept ACCEPTED 16/16 criteria；2228/2228 tests；本体 12/12 ASK invariants
└── 发布边界    冷 p95 ×1.327、热 p95 ×1.963 未达 ≤1.10 门限，trialRecommended: false；CFA -8.4% 收益已撤回
```

> 本报告记录当时的验收结果、工具版本和基线；数字不是当前运行结果。当前验证步骤见 [V&V 规范](verification-validation.md)。

本报告记录 2026-12-08 第二轮续迭代。工作树从 `9e5489db0dd7` 的未提交改动继续，
保留用户既有修改；本轮只追加语义修复、入口级回归、对抗复评与重新评分。

## 1. 第一轮复核结论与本轮修正

第一轮报告自评 95.05，但复核发现原始反例仍能通过静态入口：

```js
function f(p) {
  let x = 1;
  return (p ? (x = 9) : (x = 8)) + x;
}
```

启用 `transforms.scalarPropagation` 后，`rebuildBundle` 把末尾 `x` 替换为 `1` 并标记 `verified`；原函数返回 18 / 16，候选返回 10 / 9。按计划的硬规则“所有已知错误改写和已知
反例仍通过的情况归零”，第一轮的语义维度应为 **0**，其 95.05 不成立。

本轮修复了三类读取点不可靠的情况，并把它们固化为入口级回归：

| 类别 | 根因 | 修复 |
| --- | --- | --- |
| 同节点先写后读 | 节点入口的 reaching definitions / `before` 状态看不到同节点内先执行的赋值 | 事实层新增 `same-node-write`：同一 CFG 节点内、源码位置不晚于读取的 `assignment` / `update` 一律拒绝 |
| 闭包 / getter / IIFE 写 | 抽象解释不建模嵌套函数在调用或 getter 中改写外层绑定 | 被嵌套函数捕获的绑定即使当前证明为常量也不提交（`closure-write`） |
| `arguments` 参数别名 | sloppy 模式下 `arguments[i]` 按索引别名简单参数列表 | 函数内出现 `arguments` 时，参数读取点拒绝（`arguments-alias`） |

修复位于 `packages/restore/src/transformer/analysis/facts.ts`（读取点可靠性）与 `packages/restore/src/transformer/expression/scalar-propagation.ts`（替换策略），未改变默认入口；
试验路径仍为 opt-in。

## 2. 会话模式

本轮委托明确“无额外模式要求”，因此按普通单代理执行，不使用子代理或辅助 worker。

## 3. 基准身份与工具版本

| 项目 | 值 |
| --- | --- |
| Git 提交 | `9e5489db0dd7f41486681c02b6df92d49df253fd`（dirty） |
| 最终严格 V&V | `.vv/reports/2026-12-08T07-54-47-720Z/`（ACCEPTED） |
| V&V 运行时工作树 | `9a9c79ff0aecf8684b254f795274476634936c0694fe1fbe0d819dfef712b7e3`（517 文件） |
| Node / pnpm | v24.23.0 / 12.26.0 |
| QuickJS | 2026-06-04（`quickjs-wasi`，真实运行时） |
| Open Ontologies | 2.0.1 |

## 4. 入口级回归：修复前失败，修复后通过

`packages/verification/src/optimization/known-counterexamples.test.ts` 对 6 个反例（三元、`||`、`&&`、getter、IIFE、`arguments`）分别验证四条路径：

1. 静态入口 `rebuildBundle(code, { transforms: { scalarPropagation: true } })`；
2. `restoreProgram` 未配置 fuzz；
3. `restoreProgram` 显式 fuzz；
4. `cleanBundle` 显式 fuzz。

修复前的证据：

- 首轮 3 个反例 × 4 条路径共 **12 项全部失败**（错误替换仍为 `+1`）；
- getter 由独立探针在修复前复现：`o.v+x` 原值 9，候选 1；IIFE 在修复前的探针输出已把末尾读取替换为 `1`（`... + 1`），修复后 `iifeRead` 原值 / 候选均为 9；
- `arguments` 由独立探针在修复前复现：`f(5)` 原返回 9，候选返回 1。

修复后同一文件 **24/24 通过**；每个反例同时断言拒绝原因码、原程序行为与候选行为。
反例随后写入 `packages/verification/src/optimization/corpus.json`，成为 `validate/optimization` 的冻结语料
（20 例：cross-block 3、dead-branch 1、reject 14、regression 2），因此严格 V&V 会在回归时失败。

## 5. 独立对抗复评

除固定反例外，本轮用三组独立执行做复核，全部以原程序在隔离 vm 中的真实行为为参考：

| 复核                                               | 样本数 | 不匹配 |
| -------------------------------------------------- | -----: | -----: |
| 穷举小域同节点写（8 值 × 10 模板 × 7 输入）        | 35 840 |      0 |
| 穷举闭包 / `arguments`（8 值 × 7 模板 × 6 组输入） |    336 |      0 |
| 固定种子随机（同节点 + 闭包 / `arguments`）        |  4 480 |      0 |

其中一组固化为可重复检查：`packages/verification/src/optimization/intra-node-property.test.ts` 以固定种子生成 40 + 35 个程序（265 次调用）并逐调用比较；`packages/verification/src/optimization/known-counterexamples.test.ts` 提供精确反例与拒绝原因码。安全正例仍保留：同值 `if/else`、`switch` 汇合仍折叠为 `return 8`， `validate/optimization` 的默认恢复 1 → 试验恢复 3。

## 6. 逐阶段验收证据

| 阶段     | 本轮结果                                                 |
| -------- | -------------------------------------------------------- |
| detect   | PASS · 13/13 checks · errors 0 · drift 0                 |
| test     | PASS · 2228/2228 tests · 124 files · 12/12 lanes         |
| verify   | PASS · 39/39 cases · differential 36/36 · validate 11/11 |
| evaluate | PASS · score 97.2 · Δ 4.13% · p95 23.3 ms                |
| confirm  | PASS · 11/11 checks · requirements 31/31 · replay 3/3    |
| accept   | **ACCEPTED** · 16/16 criteria · failed 0 · waived 0      |

差分报告：`planned 39 / executed 36 / skipped 3 / empty 0 / coverage.ok true`。
本体：3073 triples，563 focus nodes，SHACL conforms，0 violations，**12/12 ASK invariants** 通过；新增 3 个已知反例 `KnowledgeEntity` 事实，记录源码与原因码。

## 7. 性能、规模与恢复收益（只使用本轮数据）

| 指标   |     默认 |     试验 |  比值 | 门限     |
| ------ | -------: | -------: | ----: | -------- |
| 冷 p95 | 20.56 ms | 27.29 ms | 1.327 | ≤ 1.10 ✗ |
| 热 p95 | 1.170 ms | 2.297 ms | 1.963 | ≤ 1.10 ✗ |
| 冷 RSS |        — |        — | 1.008 | ≤ 1.15 ✓ |
| 热 RSS |        — |        — | 1.000 | ≤ 1.15 ✓ |

试验路径未达默认发布门限，`trialRecommended: false`，按计划保持 opt-in。

规模梯度（合成菱形链，3 次重复）：998 节点 3.39 ms / 66 MB；9 998 节点 32.66 ms / 137 MB； 49 998 节点 107.71 ms / 383 MB；99 998 节点 234.05 ms / 615 MB；全部收敛。

真实 bundle `sample/mssdk.min.js`（245 091 B，1 304 函数）：默认 2 815 ms / 913 MB、 `complete=false`（degraded）；`no-cpg` 2 223 ms / 828 MB；CFA 阶段当前 17.52 ms、
改前 17.54 ms（差异在噪声内）。

**更正**：第一轮报告曾引用 CFA “-8.4%”，本轮复测不可复现，按噪声处理；本报告的
性能分数不依赖该收益声明。上一轮与本轮数据不再混用。

产物：`.vv/bench/round2-cfa-scale.json`、`.vv/bench/round2-investigate-bundle.json`。

## 8. 八维重新评分

口径不变：每维 0–100，按证据子项扣分；沿用原权重；未取整加权。第一轮语义维度按硬规则记 0；
本轮只按新增证据恢复，其他维度没有因“新增测试数量”或复用旧绿色门禁而上调。

| 维度 | 权重 | 第一轮 | 本轮 | 本轮新增证据 | 扣分 / 剩余边界 |
| --- | --: | --: | --: | --- | --- |
| 语义正确性与回退 | 25% | 0（硬规则） | 97 | 3 类事实 / 守卫修复；6 反例 × 4 入口；首轮 12 项失败 → 24/24；40 656 次独立复核 0 不匹配；安全正例保留 | -3：试验 opt-in；真实 bundle 分析 degraded；语料仍以小函数为主；restore 无 fuzz 时对未调用函数只有顶层观测面 |
| V&V 与证据治理 | 20% | 97 | 97 | 反例进入 `validate/optimization` 冻结语料；失败前 / 通过后可复现；2228 测试、ACCEPTED 16/16 | -3：成本 lane 按设计 skip；无外部审计；证据绑定 dirty 工作树 |
| 运行时隔离与证明边界 | 15% | 96 | 96 | 真实 QuickJS fuzz 在修复前抓到 2 条反例，修复后 0；restore / clean 两条路径均验证；runtime monitor 不变 | -4：vm 非安全沙箱；定时器 / 深状态观测有界；fuzz 预算有限 |
| 架构与模块边界 | 12% | 94 | 94 | 读取点可靠性留在 facts，替换策略留在 pass；无新增模块或依赖边；分层不变量通过 | -6：`restore.js` / `facts.js` 体积偏大；复杂度贴近阈值 |
| 性能与规模 | 10% | 88 | 88 | 本轮配对冷 +32.7% / 热 +96.3%、RSS 合规；100k 节点收敛；真实 bundle 2.8 s / 913 MB；CFA 收益不可复现已撤回 | -12：试验未达 +10% 门限；真实 bundle degraded；CFA 无已证收益 |
| 可维护性 | 8% | 92 | 92 | 3 个局部 helper + 1 个原因码；属性测试固化；0 lint / 0 dead-code / 0 complexity 违规；JSDoc 0 缺失；code-smell 133 | -8：cyclomatic 50、cognitive 79/80；重复组 2/2；新增逐读取 definitions 扫描 |
| API、CLI 与交付 | 7% | 95 | 95 | api-compat 14 exports / 0 breaking / 0 additions；回归直接覆盖 `rebuildBundle` / `restoreProgram` / `cleanBundle`；默认入口不变 | -5：试验仍仅 API 选项，无 CLI flag |
| 文档与可追溯性 | 3% | 97 | 97 | 文档记录两类新守卫；3 个反例本体事实；39 markdown / 128 链接 0 断链 / 484 导出函数 0 缺 JSDoc | -3：部分历史计划文档未同步 |
| **合计** | **100%** | — | **95.05** |  |  |

加权复算：`24.25 + 19.40 + 14.40 + 11.28 + 8.80 + 7.36 + 6.65 + 2.91 = 95.05`。

## 9. 硬门槛

| 门槛 | 结果 |
| --- | --- |
| 严格 `pnpm vv` ACCEPTED、零失败、零豁免 | ✓（16/16，failed 0，waived 0） |
| 已知错误改写 / 已知反例不再通过 | ✓（首轮 12 项失败；反例进入冻结语料；24/24 通过） |
| 留出样本独立对抗复评 | ✓（40 656 次执行，0 不匹配；属性测试固化） |
| 未取整加权 ≥ 95.00 | ✓ 95.05（余量 0.05） |
| 试验成本门限 p95 +10% / RSS +15% | ✗ 冷 +32.7% / 热 +96.3%；按计划保持 opt-in |

## 10. 缺口与下一轮

1. **性能余量最薄。** 加权 95.05 只比门限高 0.05，且几乎全部压力在性能维度。小成本 fixture 上完整 CFG / 数据流 / 抽象解释无法压到 +10%；建议下一轮明确：维持 opt-in，或为大输入
   定义按规模归一化的发布门限。任何门限调整都须记录测量影响。
2. **真实 bundle 仍 degraded。** 913 MB、`complete=false`；当前通过 limitations 暴露，
   未伪装为 complete。
3. **语料仍以小函数为主。** 固定反例与属性测试覆盖了同节点 / 闭包 / `arguments` 三类，
   但真实 bundle 片段的标量收益尚未量化；下一轮应加入真实片段并记录候选数 / 拒绝率。
4. **维护成本。** 复杂度贴近阈值；继续增加判据前应先拆分 `facts.js` / `restore.js`。

## 11. 产物索引

- 严格 V&V：`.vv/reports/2026-12-08T07-54-47-720Z/`（`summary.md`、`01-detect.json` … `06-accept.json`）
- 规模梯度：`.vv/bench/round2-cfa-scale.json`
- 真实 bundle：`.vv/bench/round2-investigate-bundle.json`
- 测试：`pnpm test`（124 files / 2228 tests）
- 反例：`packages/verification/src/optimization/known-counterexamples.test.ts`、`packages/verification/src/optimization/corpus.json`
- 属性复评：`packages/verification/src/optimization/intra-node-property.test.ts`
- 本体：`ontology/{schema,facts,shapes}/*.ttl`，`check/ontology` 12/12 invariants
