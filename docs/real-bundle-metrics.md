# 真实 bundle 语料与还原深度度量（L0）

**先看哪些样本进入分母，再分别判断行为验证率和结构恢复程度。候选通过重放不意味着恢复了目标结构；接受次数也不等于成功的样本数。**

```text
交付目标：在真实 bundle 上分别度量行为验证率与结构恢复程度，不把有限样本外推为通用能力
│
├── 1. 语料口径  未配对 npm dist 文件，manifest 固定版本 / 许可 / 字节哈希；ES module 单列 excludedModule
├── 2. 核心指标  eligible、verifiedRate、reconstructionRate、accepts 深度与 family 覆盖
└── 3. 验证边界  verified 只代表封闭运行时观测内等价且发生改变；无 canonical 真值，不声称恢复原文
```

> 状态：现行基线。语料与脚本由 L0 建立，指标只新增、不替代任何既有 oracle。§8 另定义 P2-G 的合成 / 真实语料性能实验、opt-in 能力门禁与 RSS / 超时协议；完整 heavy 真实语料基准尚未执行，`opFacts` / Cut3 默认启用 / CFG frontier 保持 `not-measured`，且不改变默认语义。
> 相关规格：[restore-spec](restore-spec.md) §R3/§R4、[reconstruction-closed-scope](reconstruction-closed-scope.md) §1.3、[verification-validation](verification-validation.md)。

## 1. 目的

既有 `packages/verification/src/reconstruction/` 基准使用**成对**的 `(original, obfuscated)` 合成语料，可以计算 canonical exact，但样本量小、
形态可控。它回答“已知规范形能否被精确恢复”，不回答“真实世界产物能被还原
到什么程度”。

本语料补上第二个问题：从 npm 公开发布的 dist 文件取**未配对**的真实 bundle，测量：

1. **真实 bundle 还原率**：在封闭运行时中验证通过、且输出确实被改变的比例；
2. **支持的打包器 / 混淆器种类**：按内容签名分类后，至少有一个 bundle 被还原（verified 且 changed）的 family 数量；
3. **verified 占比**：可执行为 script 的 bundle 中，`restoreProgram()` 返回 `verified` 且 `equivalence.status === "equivalent"` 的比例。

第四项 `accepts`（裁决日志中的 accept 事件数）作为**深度**指标：它区分 “只改了一个逗号”与“真正消除了若干编码 / 间接 / 语法层”，是三个主指标
之外的优先排序依据。

未配对语料**不能**计算 canonical exact：没有已知规范形。因此本基准不声称 “恢复正确”，只声称“在封闭运行时中等价且发生改变”。行为正确性仍由 `restoreProgram` 的 O1（闭环境差分）单独证明。

## 2. 语料与来源

- 清单位于 `corpus/real/manifest.json`，由 `corpus/real/packages.json` 驱动；抓取脚本为 `scripts/fetch-real-corpus.mjs`。
- 格式化与 lint 跳过 `corpus/real/bundles/`，保留清单校验所需的上游原始字节。格式化也跳过 `corpus/real/baseline*.json`；请使用下文的测量命令更新快照。
- 每个条目记录：npm 包名、精确版本、registry 元数据 URL、CDN URL、
  抓取时间、SPDX 许可表达式中选定的宽松许可、文件路径、字节数与 sha256。
- 只接收宽松许可：MIT / ISC / Apache-2.0 / BSD-2-Clause / BSD-3-Clause / 0BSD / CC0-1.0 / Unlicense。`MIT OR WTFPL` 一类表达式按选定分支记录为 `MIT`，原始表达式保留在 `licenseExpression`。
- 抓取失败不静默丢弃，按原因写入 `manifest.json.failures`：`too-large:<bytes>`（超过 400 KiB 上限）、`too-small:<bytes>`（占位 stub）、`invalid-spec` / `registry:*`（含 `registry:invalid-metadata`、名称 / 版本不匹配）、`unsafe-path`、`no-js-entry`、`redirect-missing` / `redirect-rejected` / `too-many-redirects`、`not-found`、`http-<status>`、`disallowed-url`、`fetch-failed`、`download:*`、`unparseable`、`license-not-admitted:<expr>`（无宽松分支可选）。入口是 ES module 的包**不算失败**：它照常入库，在测量时计入 `excludedModule`，因为封闭运行时按 script 执行。
- 语料字节是**不可信输入**。`rebuildBundle()` 只解析、不执行； `restoreProgram()` 只在 quickjs-wasi 封闭运行时中执行。宿主从不直接 `eval` / `require` 语料。
- 重新抓取：`node scripts/fetch-real-corpus.mjs`。`--force` 会重新下载；默认在 sha256 匹配时复用本地文件，只刷新许可元数据。需要走环境变量代理时，Node ≥ 24 可在命令前加 `NODE_USE_ENV_PROXY=1`（该变量由 Node 自身读取，脚本不解析它）。

## 3. 指标算法

以下定义由 `packages/verification/src/reconstruction/real-corpus.ts` 实现，
并由 `real-corpus.test.ts` 锁定。第六轮加固：manifest 路径限制在 `corpus/real` 内，条目 bytes / sha256 与去重 / failures 严格校验，读取源文件前重新核对大小与 SHA-256；输出排序使用 UTF-16 码元而非 locale，非 eligible bundle 不计入族级 verified / recovered，execute 需要 `replays >= 2`，CLI 未知参数与非法数值失败关闭。

### 3.1 eligible

一个条目 eligible，当且仅当：

- Babel `unambiguous` 解析成功；且
- `program.sourceType === "script"`（ES module 被排除，因为当前封闭运行时
  以 script 执行，模块输入必然 `module-source-not-executable`）。

`excludedModule` 与 `excludedUnparseable` 分别计数被排除的原因。

### 3.2 verifiedRate

```text
verified      = count(eligible ∧ runtime.status === "verified")
verifiedRate  = verified / eligible
```

`runtime.status` 是 `restoreProgram({ replays: 2 })` 的最终 `audit.status`； strict 模式下失败会回退输入并标记 `reverted` / `unverified`。

### 3.3 reconstructionRate

```text
recovered          = count(verified ∧ runtime.code !== input)
reconstructionRate = recovered / eligible
```

注意：`changed` 只能证明“至少一个 pass 接受了改写”，**不是深度**。
缩小 / 解码 / 展开的深度由 `accepts` 与各 pass 的 accept 直方图补充。

### 3.4 深度：accepts

```text
acceptsPerBundle = Σ static.accepts / eligible
acceptHistogram  = 按 pass 聚合的 accept 事件数
```

`static.accepts` 来自 `rebuildBundle(..., { adjudication: "full" })` 的
完整裁决日志。它是**每轮裁决事件数**，不是去重后的唯一节点数（与 restore-spec §R4.1 的跨轮 anchor 语义一致）。

### 3.5 family 覆盖

`classifyBundle()` 按内容签名给出 family 假设，并记录命中的 `signals` 以便审计。当前 family：

- 打包器：`webpack`、`browserify`、`rollup`、`esbuild`、`vite`；
- 混淆器：`obfuscator-io`、`sojson`、`jsconfuser`、`jsfuck`；
- `vm-bytecode`（保留；当前语料没有可靠公开样本）；
- `unknown`（没有命中任何签名，通常是手写 UMD/IIFE/CJS）。

`supportedFamilyCount` 只统计**至少一个 bundle recovered** 的已知 family； `unknown` 不计入覆盖数，但仍单独列出。签名分类是启发式，报告同时输出每个 family 的 bundles / eligible / verified / recovered，避免用单一分类掩盖误判。

### 3.6 打包形态（packaging）

family 是“谁生成的”假设；packaging 是“产物如何封装”，两者独立：

- `esm`：Babel 解析为 module；
- `umd`：含 `define.amd` 或 `typeof exports === "object"` / `typeof module !== "undefined"`；
- `cjs`：含 `module.exports` / `exports.__esModule` 等；
- `iife`：源码以 `(function` / `!function` / `(async function` 开头；
- `unknown`：以上都不命中。

`supportedPackagingCount` 统计至少一个 bundle recovered 的打包形态。它对应 `reconstruction-closed-scope` 允许的 CJS / IIFE / UMD 子集，FAQ 中的“支持
多少种打包器”应以 family 与 packaging 两个维度同时报告，不能只取其一。

### 3.7 拒绝码直方图

`static.rejectionBuckets` 按 `check/code` 聚合 reject 事件，并按次数降序。
它是“下一个能力做哪里”的输入，不是质量分数；reject 是局部拒绝，不改变
程序的 `verified` 结论（restore-spec §R4.1）。

## 4. 运行

```bash
# 静态测量（不执行语料；聚合裁决与拒绝码）
node packages/verification/dist/reconstruction/real-cli.js

# 加入封闭运行时验证（replays = 2）
node packages/verification/dist/reconstruction/real-cli.js --execute \
  --out corpus/real/baseline.json --json

# 或使用根脚本（会先构建）
pnpm reconstruct:real
```

机器可读输出包含 `corpusHash`、`configHash`、`metrics` 与逐条 `results`； 第八轮起 `corpusHash` 绑定 manifest 的 schema / generatedAt / 字节范围、每个条目的规范化元数据与经重新校验的 sha256 / bytes、排序后的 failures、`limit` 与完整运行配置，`configHash` 绑定该配置（replays、timer horizon、timeout、execute 与 limit）。

### Marked 表格中断回归（2026-12-31 UTC）

针对 #20，使用 `node scripts/fetch-real-corpus.mjs --only marked` 将 12.0.2 换为 [18.4.5 官方发行包](https://registry.npmjs.org/marked/18.4.5)。核验 npm tarball 的 SHA-512 `dist.integrity` 后，逐字节比对包内 [UMD 文件](https://cdn.jsdelivr.net/npm/marked@18.4.5/lib/marked.umd.js) 与 jsDelivr 样本。原始 UMD 共 75,312 字节，SHA-256 为 `f87bccdf9b1d7003932eccc61bf8c1057ffa480122c341ef2daaa6c8c2bc21b3`，附[发行包许可](../corpus/real/marked-LICENSE.txt)。其余 105 项与 28 项抓取失败记录保持不变。

[语料测试](../packages/verification/src/reconstruction/real-corpus.test.ts) 在独立 QuickJS VM 中检查词法结果。旧版将行首大写或混合大小写的 script 标签计为 GFM 表格数据行。新版在三种大小写下都结束表格并产生 HTML token，单元格内带前缀的标签仍保留在数据行。该文件原有 21 项测试，新增 1 项后 Vitest JSON 实测 22 项，逐文件下限由 20 提至 22。

官方 UMD 已压缩。[CodeQL 作业](../.github/workflows/codeql.yml) 启用[提取器的压缩文件选项](https://github.com/github/codeql/blob/main/javascript/extractor/src/com/semmle/js/extractor/EnvironmentVariables.java) `CODEQL_EXTRACTOR_JAVASCRIPT_ALLOW_MINIFIED_FILES`。核验合并预览时，应检查提取日志中该文件未被跳过。

该结论只覆盖表格中断。普通段落和 GFM 段落在 18.4.5 仍会吞入行首大写标签（#19、#21）。Marked 的内联注释（#22）和 markdown-it 14.5.0、15.3.0 的块注释（#23）仍只按 `-->` 结束。Moment 2.31.0 的 `unescapeFormat` 仍只替换第一个反斜杠（#28）。Zepto 1.2.0（#24、#25、#29）、Bluebird 3.7.2（#26）、Numeral 2.0.6（#27）已是 npm 最新稳定版。不得从告警路径变化推断这些行为已修复。

### Chartist 语料更新（2026-12-26 UTC）

针对 #18，仅将 Chartist 0.11.4 换为 [2.4.0 官方发布包](https://registry.npmjs.org/chartist/2.4.0)。上游 `extend` 在递归与赋值前跳过目标原型链上的键。使用 `node scripts/fetch-real-corpus.mjs --only chartist` 取得原始 UMD，并比对 npm 包的 SHA-512 `dist.integrity` 及包内 `dist/index.umd.js` 的逐字节内容。选用 MIT，见[上游许可](../corpus/real/chartist-LICENSE-MIT.txt)。样本从 178,767 降至 78,310 字节，SHA-256 为 `4d2daaaf12d3d8020d699cb1806bf3a30270f2022b1851b8ffb229f61e5dd0a3`；原始文件未经改写。其余 105 条及 28 条抓取失败记录不变。

同一实现 `e8d97d2b` 分别读取原清单和新清单，按上面的 `--execute` 命令写入两个独立输出文件（不覆盖历史快照）。两次均通过，`configHash` 均为 `dfb6febc62fc759635a60e93c63bc032a5c8076294cf6349baa02043b31ac6bf`。`corpusHash` 从 `9c37ea47afb1c86cc38f67401b6f162022a6336213ef6fa9b36572d8a9c6501f` 变为 `992607abda7619723e4eadc33bb5788905571b276bebe11f6e9ca1a9bfdfce13`。

- 两侧 106 个样本均通过大小与 SHA-256 校验，101 个可执行、5 个 ES 模块、0 个解析失败、0 个运行时错误；6 类 family、4 类包装。两侧 verified 与 recovered 均为 99/101，PrismJS 与 Turbolinks 均为 `reverted/inconclusive`。
- 105 条非 Chartist 结果完全一致。Chartist 仍为 `jsconfuser/umd`、`verified/equivalent` 且输出有变化。静态 accepts 从 24,019 变为 23,706，rejects 从 179,218 变为 180,185，差异全部来自替换样本，不能解释为引擎性能变化。

本次未更新的告警：Marked 18.4.4 仍有无 `i` 标志的段落中断规则（#19–21）及仅匹配 `-->` 的注释终止规则（#22），markdown-it 15.2.1 仍按 `-->` 终止注释（#23），Moment 2.31.0 的 `unescapeFormat` 仍只替换首个反斜杠（#28）。Zepto 1.2.0（#24、#25、#29）、Bluebird 3.7.2（#26）与 Numeral 2.0.6（#27）均已是核查时 npm 的最新稳定版。保留这些版本并不表示它们适合作为应用的输入清理器。

## 5. 基线（2026-12-12）

以下两个快照均为历史 ES6 对照，使用 Chartist 0.11.4。复现该对照时请使用提交 `e8d97d2b` 的语料和清单；不要把仅更换一侧语料产生的差异归因于改写能力。

下表的时间标签取本地日期；产物的 `generatedAt` 是 UTC（`2026-12-11T22:15:44.650Z`）。

语料：106 个 bundle，7.48 MiB，101 个 script-eligible，5 个 ES module 被排除。
执行配置：`replays = 2`，`maxTimerHorizonMs = 600000`，`timeoutMs = 5000`。

| 指标                             | 基线                |
| -------------------------------- | ------------------- |
| verified / eligible              | 100 / 101（99.01%） |
| recovered / eligible             | 100 / 101（99.01%） |
| accepts（静态裁决）              | 24,061              |
| rejects（静态裁决）              | 181,218             |
| 识别到的 family（含 unknown）    | 6                   |
| 已知 family 中 recovered         | 5                   |
| 识别到的 packaging（含 unknown） | 4                   |
| 已知 packaging 中 recovered      | 2（cjs / umd）      |

`verified` 高并不表示还原深度高：真实 bundle 的绝大多数输入已经能在封闭
运行时中等价；本基准的区分度来自 `accepts`、accept 直方图与拒绝码。逐条结果
保存在 `corpus/real/baseline-before.json`（三个 ES6 加宽提交之前的状态）与 `corpus/real/baseline.json`（当时加宽后）。两份由同一份测量代码产出，因此可以直接
对比；只回退实现而不回退测量入口才不会把 schema 差异误认为指标差异：

```bash
# 复现 baseline-before.json：先回退三个 ES6 提交的实现，再测、再恢复
ES6=packages/restore/src/transformer/syntax/es6
git checkout <before-commit> -- $ES6/var-bindings.ts $ES6/template-literals.ts $ES6/shorthand-properties.ts
pnpm build && node packages/verification/dist/reconstruction/real-cli.js \
  --execute --out corpus/real/baseline-before.json --json
git checkout HEAD -- $ES6/var-bindings.ts $ES6/template-literals.ts $ES6/shorthand-properties.ts
pnpm build
```

### 5.1 优先排序（改动前拒绝码）

| 次数 | check / code | 说明 |
| --- | --- | --- |
| 43,393 | `descriptor-difference/non-identifier-value` | 属性值不是标识符；多数不是简写候选 |
| 32,754 | `dynamic-scope-clean/function-constructor` | 间接调用 / 跳转遇到 `Function` 构造器 |
| 14,277 | `identity/identity-escape` | 函数值身份可能被观察 |
| 10,803 | `lexical-this/this` | 箭头函数会改变 `this` |
| 8,609 | `descriptor-difference/key-value-differ` | `{a: b}`，不是 `{a: a}` |
| 8,057 | `supported-shape/not-a-table` | 间接调用目标不是静态表 |
| 6,816 | `descriptor-difference/non-identifier-key` | 计算键 / 非标识符键 |
| 5,995 | `supported-shape/member-callee-this` | 成员调用依赖 `this` |
| 5,196 | `hoisting/redeclaration` | 重复 `var` 声明 |
| 4,399 | `string-operand/non-string-operand` | 模板串操作数未证明是字符串 |
| 4,186 | `loop-binding/for-head-binding` | 循环头 `var` 未做闭包证明 |
| 4,176 | `tdz/use-before-declaration` | `var` 提升读取 |

## 6. 已知限制

1. 未配对语料无法计算 canonical exact；`recovered` 只证明“等价且改变”。
2. 语料是 npm dist，不是浏览器实际发布的站点 bundle；它覆盖打包器与混淆器
   的典型产物，但不覆盖 source map、动态 chunk、运行时拼接等形态。
3. family 检测是签名启发式；`unknown` 不代表没有打包器，只代表未命中签名。
4. `vm-bytecode` 目前没有可复现的公开样本，指标保留但不声称覆盖。
5. 指标不参与既有六阶段 V&V 的 oracle；它是新增基线，门禁只检查清单完整性、
   许可、sha256 与指标算法本身。

## 7. 同步清单

改动语料、分类或指标时必须同步：

- `corpus/real/packages.json` / `manifest.json`（由脚本生成）；
- `packages/verification/src/reconstruction/real-corpus.ts` 的类型、算法与注释；
- `packages/verification/src/reconstruction/real-corpus.test.ts` 的接受/拒绝用例；
- 本文件的基线与限制；
- `CHANGELOG.md` 与 `ontology/facts/cj-facts.ttl`（若新增可执行能力或观测面）。

第七轮加固：`scripts/fetch-real-corpus.mjs` 校验包名 / 版本 / 元数据路径与 manifest 条目，限制 HTTPS host 白名单、手动重定向跳数与字节预算，拒绝符号链接 / 非普通缓存文件，并以独占临时文件原子写入 bundle 与 manifest；`scripts/bundle-cj.mjs` 在临时目录构建后整体交换 dist、拒绝并发构建与固定路径 symlink，并递归扫描所有 chunk 的 `@cj/*` 泄漏；`scripts/clean-cj-dist.mjs` 使用同一构建锁与原子回收。

第八轮加固：`packages/verification/src/reconstruction/real-corpus.ts` 对 manifest / entries / failures / 路径 / 字节范围 / 重复条目做严格校验并重新核对源文件 SHA-256 与字节数，`corpusHash` 绑定条目验证结果、failures、limit 与 config，`real-cli.ts` 未知参数 / 缺失值 / 非法数值失败关闭并以独占临时文件原子写入结果；`scripts/{bundle-cj,clean-cj-dist}.mjs` 在构建锁内拒绝过新或不可读锁误删、回收遗留旧 dist、过滤临时 / 隐藏条目并拒绝编译树中的意外 symlink；`scripts/fetch-real-corpus.mjs` 严格解析选项、`--only` 合并保留未选中条目与历史 failures、原子写入保留文件模式并限制响应体与临时文件大小；`packages/verification/src/optimization/{cfa-scale-benchmark,investigate-bundle-benchmark}.ts` 严格解析选项与边界并把请求身份和文件摘要绑定进结果行。

第九轮加固：`scripts/bundle-cj.mjs` 拒绝复制后编译树中的任意 symlink（不再豁免 `.bundle-cli.js`），过滤所有 `.bundle-cli*` 条目，并把遗留 `.cj-dist-swap-*` 校验为真实目录而非 symlink；`z3-solver` 不再作为 bundle external，`packages/cj/package.json` 移除未使用的 `z3-solver` 依赖，根 `pnpm build` 在 `tsc -b --force` 前先执行 `tsc -b --clean`；`packages/verification/src/optimization/cfa-scale-benchmark.ts` 校验子进程测量行的 `legacy` / `requestedNodes` / `repeat` 与父请求身份一致，否则记为失败行。

## 8. 性能与可扩展性实验（P2-G）

> 状态：实验协议与失败关闭的报告校验已落地；默认语义未改变。**完整 heavy 真实语料基准未在本变更中执行**，`opFacts`、Cut3 默认启用与 CFG frontier 的默认状态仍为 `not-measured`（`defaultEligible: false`）。任何性能结论都必须绑定
> 机器 / Node / heap 身份，并与语义正确性、拒绝、证据完整性、输出大小、延迟、内存分别报告。
> 没有测量的值只能写 `n/a` 或 `inconclusive`，不得补零或取平均掩盖。

实现位于 `packages/verification/src/optimization/perf-metrics.ts`（报告 schema、环境身份、
门禁与校验）、`packages/verification/src/optimization/perf-workloads.ts`（workload 测量）、 `packages/verification/src/optimization/perf-experiments.ts`（受控复用实验）、 `packages/verification/src/optimization/perf-capabilities.ts`（opt-in 能力门禁实验）与 `packages/verification/src/optimization/perf-benchmark.ts`（CLI 编排）。测试在 `packages/verification/src/optimization/perf-benchmark.test.ts`。

### 8.1 测量对象与字段

- 合成语料（`corpus.synthetic`）：`rebuild`、`analysis`、`equivalence-replay`、`quickjs-cache`；
  快速模式 `analysis` 选择完全可收敛的 `dataflow` / `abstract` / `symbolic` 层；
  可选 `--cfa` 复用 `packages/verification/src/optimization/cfa-scale-benchmark.ts` 的 `buildDiamondChain` / `loadAnalyzer`。
- 真实语料（`corpus.real`）：`real-corpus-loader` 测量 `loadRealCorpus()`、manifest 校验与 `readBundleSource()`；`--real-bundles` 额外在选定 bundle 上运行 rebuild / analysis； `--investigate-bundle` 复用 `packages/verification/src/optimization/investigate-bundle-benchmark.ts` 的 `measureInvestigateFile` 框架。两类语料在报告中分开存放，不混合聚合。
- 每条记录分开报告：
  - `counters.parse` / `counters.pass` / `counters.round`：可观测的解析尝试、分析/变换 pass、
    固定点轮次或重放次数；内部未暴露的计数为 `n/a`（例如 rebuild 的 parse、analysis 的 round）。 `real-corpus-loader` 的 parse 按重复次数实际累计：`repeat × (1 次 manifest JSON 解析 + 每个选中 bundle 1 次 classify Babel 解析)`， `round` 记录重复的 loader pass 数。
  - `counters.hits` / `counters.evictions`：命中与淘汰。QuickJS 缓存命中由重复 `prepare` 不增加执行次数推断，淘汰由收窄缓存字节上限后重新 `prepare` 旧源码观察到重新执行推断；
    不修改引擎内部缓存。真实语料 loader 与只读缓存实验使用真正的 LRU 只读缓存（命中刷新最近使用顺序，淘汰最久未用条目）。
  - `latency`：每次运行的 p50 / p95 / min / max（ms）；空样本为 `n/a`；已知超时 / 截断（包括事后判定超预算或 symbolic/decision 截断）时四个分位数为 `inconclusive`，校验器拒绝数值分位数。
  - `memory`：峰值 RSS（KB）、采样范围（`process-cumulative` / `child-process` / `n/a`）、超时标记、墙钟时间与吞吐量；
    吞吐量在时长为 0 或缺失时为 `inconclusive`。当前 in-process workload 的 `peakRssKb` 是进程累计 `maxRSS`，不是单 workload 独立归因。
  - `outputSize`、`correctness`（`correct` / `incorrect` / `inconclusive` / `n/a`）、 `refusals`（状态、计数、去重码）、`evidence`（完整/不完整/不确定、截断、缺失原因）与 `determinism`（逐次 `outputHash`、`auditHash`、`status`、`decisionOrderHash`）。
    证据状态一致性：`complete` 要求 `complete: true`、`truncated: "none"`、`missing: []`；`incomplete` 要求 `complete: false` 且给出截断或缺失原因；`inconclusive` 要求 `complete` 与 `truncated` 为 `inconclusive`/`n/a` 且 `missing` 非空。
- 受控复用实验记录 `baselineOutputHash` / `candidateOutputHash`、`baselineAuditHash` / `candidateAuditHash`、`baselineDecisionOrderHash` / `candidateDecisionOrderHash`、`baselineStatus` / `candidateStatus`、`identityPreserved` 与 `orderPreserved`；通过要求两侧输出、audit、status、decision order 一致且各侧重复运行稳定，并保持输入顺序。受控 snapshot 复用与受控 runtime 复用仍保留证据所需的重复执行（runtime 复用仍为每个源码在两个全新 VM 中各执行一次）。
- 环境身份包含 platform / arch / osRelease / cpuModel / cpuCount / totalMemoryBytes、 Node 与 V8 版本、实际 `heapSizeLimitBytes`、`execArgv` 与 `NODE_OPTIONS`，并写入 `environmentHash`；配置写入 `configHash`；整份载荷写入 `reportHash`。`config.maxOldSpaceMb` 只是记录的声明预算，不会修改当前进程 V8 heap 上限。

### 8.2 门禁与接受 / 拒绝证据

- `gates.semanticCorrectness`、`determinism`、`evidenceCompleteness`、 `resourceDegradation` 与 `overall` 均取最差项（任一 `fail` 即 `fail`，否则任一 `inconclusive` 即 `inconclusive`），不使用平均分；校验器按记录、受控实验与显式 opt-in 能力检查重新计算每个门禁的最差状态，要求报告中的门禁状态与之精确一致。
- 确定性证据要求同输入重复运行输出 hash、audit hash、status 与 decision order hash 完全一致：全部 run 完整时 `identical` 必须为布尔值且与逐次记录一致；run 不完整且完全相同只能为 `inconclusive`；任一 run 不同时必须为 `false`，否则拒绝。`status: pass` 还要求所有记录 `correctness: correct`、证据 `complete`、`timeout: false`、`identical: true`、成功解析数值延迟与峰值 RSS、无误差，以及所有受控实验通过。
- 超时（`--timeout-ms` 预算）是**事后**判定：workload 完成后再比较墙钟时间，不会抢占或中断挂起任务；超预算后记录 `timeout: true`、证据不完整、延迟置为 `inconclusive` 并阻止 `pass`。截断、证据不完整、语义不正确、`inconclusive`/未知标记或非确定性同样阻止 `status: pass`；设置 `--rss-budget-kb` 后按进程累计 `peakRssKb` 对照预算，任一记录超预算会使资源门禁失败；该预算不是单 workload 独立 RSS 测量。
- opt-in 能力（`opFacts`、Cut3 的默认启用、CFG frontier）默认列为 `not-measured` 且 `defaultEligible: false`；未列入 `config.optIn` 的能力必须保持 `not-measured`。显式 `--opt-in` 实验的质量门禁包括语义正确性、确定性、证据完整性、refusal 策略与重复运行证据：确定性证据要求每侧至少 2 次完整且一致的输出 / audit / decision order hash，并与报告中的首轮 hash 字段绑定，缺失或不一致拒绝或降级为不确定；成本门禁为 p95 <= +10%、峰值 RSS <= +15%（无超时/截断）。
- 峰值 RSS 成本比较只有在 baseline 与 candidate 分别在独立子进程归因（`rssAttribution: "isolated-child-process"`）时才可判定；当前能力实验在单进程内运行，只能标记 `"shared-process"`，因此 `peak-rss` 检查为 `inconclusive`，能力永远不能进入 `eligible-for-default-review`。这防止进程累计 `maxRSS` 伪造成约 1.0 的比例。
- Cut3 的 refusal 策略在能力声明中显式禁用（`policy: "not-required"`、`disabled: true`）：候选 scalar pass 在拒绝语料上预期新增 scalar refusal，拒绝期望由语料语义断言检查；因此 Cut3 不把 refusal 计数列为默认资格审查门禁，文档与 capability check 消息都明确说明该禁用。opFacts 使用 `no-new` refusal 策略。
- 显式 opt-in 的门禁结果会并入报告门禁与 `status`：opt-in 能力为 `rejected` 时报告必须 `fail`，为 `inconclusive`/`not-measured` 时报告不能 `pass`；CLI 对任何非 `pass` 状态设置非零退出码。默认无 opt-in 报告保持 `not-measured`、`defaultEligible: false` 且 `status: pass`。CFG frontier 尚无替换消费者，保持 `not-measured`。
- 显式 `--opt-in` 的 `cut3` 仍受上述成本/质量门禁与共享进程 RSS 限制；报告校验拒绝伪造的 `eligible-for-default-review`、非 `complete`/`correct` 的 `pass` 标记、不一致确定性证据、非法 `rssBudgetKb` 与未知字段。

### 8.3 运行

```bash
# 快速确定性模式：合成语料 + 真实语料 loader（默认 limit 2，不执行真实 bundle）
node packages/verification/dist/optimization/perf-benchmark.js --mode fast --json

# 重基准：显式提高重复次数并按需包含真实 bundle（--heavy 只是报告标签，需显式给参数）
node packages/verification/dist/optimization/perf-benchmark.js --mode heavy --repeat 5 \
  --corpora synthetic,real --limit 5 --real-bundles --json

# 显式能力门禁实验（不改变默认开关；当前共享进程 RSS 使能力保持非 eligible）
node packages/verification/dist/optimization/perf-benchmark.js --mode heavy \
  --opt-in opFacts,cut3,cfgFrontier --json
```

`--mode fast|heavy`（及 `--heavy` / `--fast`）只记录为报告标签，不改变默认语料、repeat、limit 或 workload 选择；重基准、真实 bundle 与能力实验需要显式参数，不在默认慢路径中运行。`--max-old-space-mb` 只写入配置，不改变当前进程 V8 heap 上限；`--rss-budget-kb` 比较进程累计峰值 RSS；`--timeout-ms` 是事后超预算判定而非提前抢占。快速模式的报告 schema / 身份 / 失败关闭行为由上述测试锁定；测试中的门禁样例覆盖接受与拒绝：身份失配、确定性证据篡改（含 `identical` 为 `inconclusive` 但 run 不同）、伪造 pass 标记、伪造能力资格、非法预算、平均分掩盖单项超时/截断、缺失测量伪造数字均失败关闭。

本文件不固化新的绝对延迟基线：绝对数值依赖机器 / Node / heap 与语料抽样，每次实验的 `environmentHash`、`configHash`、`reportHash` 与逐条记录才是可比较证据。

### 8.4 同步清单（P2-G）

改动性能协议、workload、门禁或 opt-in 能力时同步：

- `packages/verification/src/optimization/perf-metrics.ts` 的 schema / 门禁 / 校验；
- `packages/verification/src/optimization/perf-benchmark.test.ts` 的接受与拒绝样例；
- `packages/verification/src/vv/baselines/test-files.json` 的测试文件下限（新增测试文件时）；
- 本文件的字段、门禁与命令；
- `CHANGELOG.md` 与 `ontology/facts/cj-facts.ttl`（若新增可执行能力或观测面）。
