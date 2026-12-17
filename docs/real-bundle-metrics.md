# 真实 bundle 语料与还原深度度量（L0）

**先看哪些样本进入分母，再分别判断行为验证率和结构恢复程度。候选通过重放不意味着恢复了目标结构；接受次数也不等于成功的样本数。**

> 状态：现行基线。语料与脚本由 L0 建立，指标只新增、不替代任何既有 oracle。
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

## 5. 基线（2026-12-12）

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
保存在 `corpus/real/baseline-before.json`（三个 ES6 加宽提交之前的状态）与 `corpus/real/baseline.json`（当前）。两份由同一份测量代码产出，因此可以直接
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
