# Insights 成熟度复评（2026-12-08）

**本次复评为 4.63/5。判断这项历史评分是否适用于当前任务，先核对当时的分析边界、输入规模和测量环境。**

- 基线：`main` @ `9e5489d`，工作树在启动时已有用户改动（restore / 文档 / 本体），本任务全部保留、未提交。
- 环境：Node v24.23.0 · darwin/arm64 · pnpm。
- 前次同口径评级：3/5（静态分析底座、洞察与裁决、动静态闭环、大输入表现）。
- 本次结论：四维等权 **4.63/5**；两个已知缺口均已关闭，大输入已有量化证据，`pnpm vv` 为 **ACCEPTED**。

```text
结论：四维等权 4.63/5（前次 3/5）；两个已知缺口关闭，大输入已有量化证据，pnpm vv ACCEPTED
│
├── 缺口一      constraints-budget 与 complete:true 不再并存
├── 缺口二      过期 sourceHash 不再进入类型层
├── 规模证据    真实仓库 bundle、CFA 新旧节点规模对比与合成规模上限
└── 证据边界    历史评分绑定 main @ 9e5489d 与当时环境；历史复跑命令注明迁移前路径不可直接对当前 HEAD 执行
```

## 1. 改动范围

本任务新增/修改的文件（其余工作树改动是启动前的用户改动）：

| 主题 | 路径 |
| --- | --- |
| 约束完整性 | `packages/analysis/src/constraints.ts`、`packages/analysis/src/insight.ts` |
| 动态证据校验 | `packages/analysis/src/index.ts`、`packages/analysis/src/type-system.ts`、`packages/analysis/src/insight.ts` |
| 公开契约 | `packages/cj/src/index.ts`、`packages/analysis/src/insight.ts`、`packages/analysis/src/insight-taxonomy.ts` |
| 大输入 | `packages/analysis/src/cfa.ts`、`packages/verification/src/optimization/cfa-scale-benchmark.ts`、`packages/verification/src/optimization/investigate-bundle-benchmark.ts`、`packages/verification/src/optimization/cfa-scale.test.ts` |
| 验收 | `packages/verification/src/analysis/*`、`packages/verification/src/restore/runtime-instrument.test.ts`、`packages/verification/src/vv/baselines/api.json` |
| 文档 / 本体 | `README.md`、`docs/insight-engine.md`、`docs/program-analysis.md`、`ontology/facts/cj-facts.ttl` |

## 2. 缺口一：`constraints-budget` 与 `complete:true` 并存

复现（真实包级入口）：

```js
import { investigate } from "cj";

const result = investigate("function f(x){if(x===1)return 2;return 3;}", {
  insight: { maxConstraints: 1 },
});
```

修复前：`judgement.assessment = "sound-within-bounds"`、`complete = true`、能力 `analyze/constraint-solving.complete = true`，但 `limitations` 同时含 `constraints-budget`。

修复后：

- `collectConstraints()` 返回 `complete: !truncated`；
- `investigate()` 把 `collected.truncated` 透传为 `solveConstraints({ collectionTruncated: true })`；
- 求解器 `complete=false`、新增 `constraints-collection-incomplete` 与 `stats.collectionComplete=false`；
- 能力 `analyze/constraint-solving` / `deduce/constraints` 为 `false`；
- 总体 `judgement.assessment="degraded"`、`reasons=["constraint-solving-incomplete"]`、`complete=false`；
- `createRestoreEvidence()` 的 `complete` 与 `judgement.reasons` 同步降级；
- 收集触顶时缺失观察可能让“全部收集到的观察一致”为假，因此不再输出 `proven-*`，只保留 `constraint-budget`（`low` / `inconclusive`）。

验收：`packages/verification/src/analysis/constraints.test.ts`（正常 / 精确触顶边界 / 触顶 / 拒绝）、 `packages/verification/src/analysis/insight.test.ts`（能力、裁决、部分证据）、 `packages/verification/src/analysis/restore-evidence.test.ts`（下游审计）。
同时复核了 CPG / probe / pattern / fuzz / trace 的 `complete` 均由截断或缺失推导，未发现同类不一致。

## 3. 缺口二：过期 `sourceHash` 仍进入类型层

复现：

```js
investigate("function f() { return flag; }", {
  dynamic: {
    sourceHash: "0000000000000000",
    complete: true,
    inputs: { globals: { flag: true } },
  },
});
```

修复前：dynamic 报告不完整，但 `model.types.stats.runtime = 1` 且 `analyze/type-effect.complete = true`。

修复后：

- `runAnalysis()` 在 `internals.dynamicObservations` 暴露已归一化、已做 `sourceHash` 绑定与截断判断的证据；
- `inferTypes()` 只接受 `complete === true && unbound === false` 的证据；
- 过期指纹 → `stats.runtime=0`、`stats.runtimeRejected=1`、`types.complete=false`、 `types-dynamic-stale` + `types-dynamic-evidence-incomplete`；
- 缺失指纹 → `dynamic-unbound` 且拒绝；
- 正确指纹但 `complete:false` / 截断 → 拒绝（失败关闭）；
- 正确且完整 → `runtime>=1`、`runtimeRejected=0`。

入口覆盖：包级 `investigate`、CLI `--analyze --insight --dynamic`、 `createRestoreEvidence()` 下游审计，以及真实 QuickJS： `collectRuntimeTrace()` 产出的 trace 与 `investigate()` 绑定成功，篡改指纹后被拒绝； `restoreProgram({ replays: 2, insight: true })` 仍为 `verified` / `equivalent`，
重放与删除守卫未改变。

## 4. 大输入与规模证据

### 4.1 真实仓库 bundle（investigate 端到端，改前/改后）

样本：仓库自带 `sample/mssdk.min.js`（245,091 B，sha256 `6a0be4598a990e8e097f711c147cbcd02bc22b27035d4eac988ab5f4da387cbe`）与 `sample/sojson.v7.js`（101,730 B，sha256 `0910a02de0129052488c857bc5d437354ed95839b5d2589eff0ef08134e92e03`）。
只读 `investigate()` 直接消费源码，不执行输入；每个配置在独立子进程重复 3 次，
峰值 RSS 取 `process.resourceUsage().maxRSS`。配置 `default` = 全部分析层 + CPG， `no-cpg` = `{ cpg: false }`。

基线方法：`git archive HEAD`（9e5489d）只读导出到 `/private/tmp` 临时目录，
软链当前 `node_modules`；改前模块为临时目录的 `packages/analysis/src/insight.ts`，改后模块
为当前工作树的同路径。两侧使用相同的绝对 `import` 边界、同一文件、同一配置与 `repeat=3`。每子进程停机阈值：`timeout=300000 ms`、`--max-old-space-size=4096`；
退出结果见下表。

| bundle | 版本 | 配置 | 中位耗时 | 峰值 RSS | complete | judgement | 退出 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| mssdk (245091 B) | current | default | 2759.30 ms | 920.3 MB | false | degraded | exit=0 |
| mssdk (245091 B) | baseline | default | 2992.37 ms | 925.7 MB | false | degraded | exit=0 |
| mssdk (245091 B) | current | no-cpg | 2182.34 ms | 816.7 MB | false | degraded | exit=0 |
| mssdk (245091 B) | baseline | no-cpg | 2218.98 ms | 811.6 MB | false | degraded | exit=0 |
| sojson (101730 B) | current | default | 66.98 ms | 166.5 MB | false | degraded | exit=0 |
| sojson (101730 B) | baseline | default | 62.42 ms | 165.9 MB | false | degraded | exit=0 |
| sojson (101730 B) | current | no-cpg | 61.53 ms | 161.4 MB | false | degraded | exit=0 |
| sojson (101730 B) | baseline | no-cpg | 65.99 ms | 166.9 MB | false | degraded | exit=0 |

所有 8 个子进程均 `exit=0`、`stopped=null`，没有超时 / OOM。mssdk default 改后
比改前约快 7.8%，no-cpg 约快 1.7%；sojson 两组差值在 ±7% 噪声范围内。峰值 RSS 在 4 GB 堆上限下两侧接近；该上限会改变 V8 的堆增长策略，因此绝对值不能与未设
上限的单版本历史数据直接混用。

mssdk 结构：1304 个函数、6921 个 CFG 节点、单函数最大 101 节点；CPG 49,802 节点 / 339,657 边；约束 5000 条（默认上限）、opaque 3139、 `collectionComplete=false`。默认预算确实触发：`constraints-budget`、 `constraints-collection-incomplete`、`constraints-opaque`、`max-paths`、 `loop-bound`、`probe-budget`、`interprocedural-budget-exceeded` 等。按契约 `complete=false` / `degraded`，不是崩溃；`constraints-budget` 与 `constraint-solving-incomplete` 同时出现，正是缺口一修复后的真实世界表现。 sojson 结构：9 个函数、87 节点、单函数最大 22；约束 334 条、opaque 73，
因此 `constraint-solving-incomplete`（存在未支持项），types 也因 `types-abstract-incomplete` 不完整。

默认 `investigate` 在 245 KB bundle 上峰值约 0.92 GB（4 GB 堆上限下；未设上限的
早期单版本运行约 1.49 GB），主要来自 CPG（49,802 节点 / 339,657 边）；关闭 CPG 后约 0.82 GB、耗时约 2.18 s。这是披露的剩余限制，不是本次 CFA 修复的目标。

两侧 `complete=false` / `degraded` 的原因相同：mssdk 的 `constraints-opaque=3139` 已使约束求解不完整；改后额外披露 `constraints-collection-incomplete`，改前的 `model.constraints` 没有 `collectionComplete` 字段。缺口一的 `constraints-budget` + `sound-within-bounds` 仍由专门的小程序复现测试覆盖。

### 4.2 CFA 新旧相同节点规模（本次同环境实测）

`--legacy` 从 `HEAD:packages/analysis/src/cfa.ts` 取旧实现到临时模块；同一输入、
同一环境、`--repeat 3` 中位数，全部 `complete`：

| 版本    | 节点 | 边   | 中位耗时   | 峰值 RSS  | 最大支配深度 |
| ------- | ---- | ---- | ---------- | --------- | ------------ |
| legacy  | 398  | 496  | 18.57 ms   | 97.8 MB   | 199          |
| current | 398  | 496  | 1.51 ms    | 55.0 MB   | 199          |
| legacy  | 798  | 996  | 108.51 ms  | 231.1 MB  | 399          |
| current | 798  | 996  | 2.71 ms    | 62.8 MB   | 399          |
| legacy  | 1598 | 1996 | 734.38 ms  | 482.5 MB  | 799          |
| current | 1598 | 1996 | 4.69 ms    | 71.6 MB   | 799          |
| legacy  | 3198 | 3996 | 5602.56 ms | 1479.5 MB | 1599         |
| current | 3198 | 3996 | 8.50 ms    | 82.5 MB   | 1599         |

真实 bundle 的 CFA 阶段（同一 CFG，6921 节点、单函数最大 101）：legacy 19.75 ms / 302.8 MB，current 19.63 ms / 300.1 MB，基本持平——该 bundle 的
函数规模小，未触发平方级路径；这组数据确认真实输入上没有回归。 sojson（87 节点）：legacy 1.19 ms，current 0.42 ms。

### 4.3 合成规模上限（实测 + 外推）

| 版本    | 节点  | 中位耗时  | 峰值 RSS | 状态     |
| ------- | ----- | --------- | -------- | -------- |
| current | 99998 | 261.46 ms | 599.4 MB | complete |

`99998` 是实测。旧版 100000 节点没有运行：按 3198 节点的实测峰值 1479.5 MB 做 O(V²) 内存外推，约 1.4–1.5 TB（外推，不是实测）；因此旧版默认上限在工程上
不可达。修复后在默认 `maxNodes=100000` 内 0.26 s / 0.60 GB 完成，重复运行一致。
该数据是 insights 专项基准，不是全项目 V&V 的 p95。

## 5. 透明评分

评分锚点：5 = 入口级、可复现且持续验证证据充分，无已知未披露限制； 4.5 = 入口级、可复现验收证据齐全，剩余限制有界且披露；4 = 有实现但关键路径
缺入口级证据或限制未量化；3 = 主要依赖代码阅读或单点测试。

| 维度 | 证据 | 扣分 | 分数 |
| --- | --- | --- | --: |
| 静态分析底座 | `analyzeProgram` golden 与 V&V 2166/2166；10 个 MECE 层；CFA 参考实现差分；预算失败关闭 | 无 SMT、无过程间 DUG、语句级 CFG（文档化非目标） | 4.6 |
| 洞察与裁决 | 约束收集完整性贯通能力 / 裁决 / restore；部分证据不输出 `proven-*`；可选层状态复核；包级入口、版本化报告、入口校验 | 裁决仍是启发式；约束不做 SMT | 4.7 |
| 动静态闭环 | 类型层复用已校验动态证据；过期 / 缺失 / 不完整契约齐全；CLI 与 restore 审计；真实 QuickJS 绑定 + 重放等价 | 动态污点是值流匹配；`investigate` 仍消费注入证据 | 4.6 |
| 大输入表现 | 真实 bundle 端到端改前/改后（HEAD 归档，同 import 边界）实测；同一 CFG 新旧 CFA 同节点实测；100000 节点 0.26 s / 0.60 GB 实测；O(V) 内存、O(1) 支配查询、O(V) 深度；差分语义 | 真实 bundle 单函数最大 101 节点，未触发平方级路径；默认 `investigate` 在 245 KB bundle 峰值 0.92 GB（4 GB 堆上限；未设上限约 1.49 GB，主要 CPG）；旧版 100k 为内存外推；病态图仍受 `maxIterations` 约束 | 4.6 |

等权平均：`(4.6 + 4.7 + 4.6 + 4.6) / 4 = 4.625 → 4.63/5`。

达标条件核对：两个已知缺口均已关闭；大输入有量化证据；`pnpm vv` ACCEPTED。

## 6. V&V

```text
pnpm vv
检测 detect    PASS   checks=13/13
测试 test      PASS   2166/2166 passed  lanes=12/12
验证 verify    PASS   39/39 cases, differential=36/36, validations=11/11
评估 evaluate  PASS   score=97.2 lanes=36/36
确认 confirm   PASS   checks=11/11 requirements=31/31
验收 accept    PASS   verdict=ACCEPTED failed=0 waived=0
```

证据：`.vv/reports/2026-12-08T05-44-35-534Z/summary.md`（本工作树运行结果 ACCEPTED）。

## 7. 可重跑命令

```bash
pnpm vv

pnpm exec vitest run packages/verification/src/analysis packages/verification/src/optimization \
  packages/verification/src/restore/runtime-instrument.test.ts packages/verification/src/restore/insight.test.ts

node packages/verification/dist/optimization/cfa-scale-benchmark.js \
  --sizes 1000,10000,30000,100000 --repeat 3
node packages/verification/dist/optimization/cfa-scale-benchmark.js \
  --sizes 400,800,1600,3200 --repeat 3
node packages/verification/dist/optimization/cfa-scale-benchmark.js --legacy \
  --sizes 400,800,1600,3200 --repeat 3

node packages/verification/dist/optimization/investigate-bundle-benchmark.js \
  --file sample/mssdk.min.js --repeat 3 --config default,no-cpg --cfa
node packages/verification/dist/optimization/investigate-bundle-benchmark.js \
  --file sample/sojson.v7.js --repeat 3 --config default,no-cpg --cfa

# 历史改前 / 改后端到端命令：当时的 HEAD 只读导出，软链当时的 node_modules。
# 下方 src/insights/insight.js 是迁移前路径，不能直接对当前 HEAD 复跑。
headdir=$(mktemp -d)
git archive HEAD | tar -x -C "$headdir"
ln -s "$PWD/node_modules" "$headdir/node_modules"
node packages/verification/dist/optimization/investigate-bundle-benchmark.js \
  --file sample/mssdk.min.js --repeat 3 --config default,no-cpg \
  --baseline-module "$headdir/src/insights/insight.js"
```

## 8. 剩余限制

- CFG 是语句级；不做 SMT、过程间 DUG / 完整切片；这些是既有非目标。
- 动态污点是值流匹配（字符串子串 / 非字符串同值），不是跨任意变换的传播证明。
- 大输入基准是确定性合成 CFG；100000 是单函数节点上限，多个大函数仍会叠加成本。
  支配迭代保留 `maxIterations`，未收敛时失败关闭为 `cfa-dominator-budget`。
- 真实 bundle 数据的局限：mssdk 单函数最大 101 节点，未触发 CFA 平方级路径；
  默认 `investigate` 在 4 GB 堆上限下峰值约 0.92 GB（未设上限的早期运行约 1.49 GB），主要来自 CPG，关闭 CPG 后约 0.82 GB。大函数路径的结论仍由可控
  合成样本提供。旧版 100000 节点为 O(V²) 内存外推，未实际运行；实测范围止于 3198 节点（1.48 GB）。改前基线是 `/private/tmp` 下的 HEAD 归档，不进入仓库。
- 分析模块 LOC 预算从 25,450 调整到 25,750（+300，已写入 `packages/verification/src/analysis/loc-budget.test.ts` 的增量记录）；这是本次能力增量的显式记录，
  不是降低质量门槛。
- 未提交、未推送、未合并；工作树保留给协调者复核。
