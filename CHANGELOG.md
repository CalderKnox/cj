# Changelog

本项目变更日志参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 Conventional Commits 规范编写，基于 `main` / `origin/main` 已提交并推送的完整 Git 历史整理（`3e5337b`..`6101a88`，共 **192** 次提交、**28** 次推送/同步到远端 `origin/main`）。

> 说明：当前 `package.json` 版本为 `1.0.0`，仓库尚未创建 Git Release Tag；工作区中尚未提交与推送的本地改动不计入已推送历史（见 [Unreleased](#unreleased)）。

## [Unreleased]

### 工作区改动（未提交 / 未推送，2026-12-05）

> 以下改动存在于工作区，尚未 commit 或 push；不计入上方已推送历史，也没有 commit hash。

#### 新增（Added）

##### 程序分析机械升格

- 将 `src/restore/analysis/` 整体迁移到顶层 `src/analysis/`，测试目录同步迁移到 `tests/analysis/`；更新源码 import、`oxlint.config.ts`、文档、README 与本体 `sourceFile` / `modulePath` / `registeredIn`。公共导出、报告字段与 `analyzeProgram` golden 保持不变（机械升格专项 V&V ACCEPTED）。

##### CJIR：MLIR 形状的程序分析 IR

- 新增 `buildCallOps` / `buildProgramIR` / `ir-verify`：`js.call` 成为第一个生产 op，callgraph 从 op 读取 `resolution` / `targets` / `effects`，不再逐调用重推身份。
- 新增 12 个稳定 `ir/*` 结构诊断码与 `verifyOps`；callgraph 在 build 时校验并把诊断并入 `limitations`、置 `complete=false`，非法 op 不静默丢弃。
- `ProgramIR` 一次构建 binding table / references / function index / ops，`analyzeProgram` 与 `buildCallGraph` 共用同一上下文；删除 callgraph 的重复 table/references/ops 构建与死 `functionIdByNode`。
- 新增 `js.tagged_template` 第二个生产 op：`references` 记录 tagged templates，callgraph 将其作为 unresolved call site 消费；``eval`...` `` / ``console.log`...` `` 的 effects 强化为 `meta` / `env`。
- 新增 `taintPolicyOf` 作为 sanitizer / source / sink 匹配的唯一 owner；`countCalls` 改用共享 `references`，删除二次 `extractReferences`；taint 的 `isFunctionNode` / `isClassNode` 改用 `op-ast`。

#### 变更（Changed）

- `effect-model` 的 tagged-template 分支改为消费共享 `taggedTemplateEffects`；`eval` / `console` tagged template 由原来的 `call` 强化为 `call + meta` / `call + env`。
- `cfg.js` / `dataflow-support.js` / `abstract-interpretation.js` 的 `FUNCTION_TYPES` / `CLASS_TYPES` 本地副本去重，统一使用 `op-ast.js` 的 `isFunctionNode` / `isClassNode`。
- 本体新增 `cj:jsCallOp` / `cj:jsTaggedTemplateOp` / `cj:jsCallVerifier` / `cj:analysisIrComponent` / `cj:analysisIrVerifyComponent`；INV-8/9 infrastructure 计数更新为 9，INV-13 改为恰好 2 个生产 op。

##### V&V 证据绑定

- V&V manifest 新增 `contentHash`：tracked + untracked（遵守 `.gitignore`）文件的路径与内容摘要哈希；`git-binding` 只能发现 commit 变化，同一 commit 下的未提交改写现在由 `confirm` 的 `worktree-binding` 捕获，确认时重算不一致即失败。本地实时写入的 `${CLAUDE_PROJECT_DIR}/` 与 `.open-ontologies/` 明确排除，避免证据在运行中自行漂移。

##### 测试语料下限

- `test.minTests` 从 200 提到 **1750**（当前 1756）：此前删掉 1,500 个非分析测试仍能让 V&V 变绿；现在批量删测试会失败，任何下调都必须与配置改动一起评审。新增自测：真实配置的 `minTests ≥ 1700`，以及测试数低于下限时 `accept` 的 `test.green` 判失败。
- 新增逐文件测试基线 `tests/vv/baselines/test-files.json`（82 个文件）：文件消失或单文件测试数下降即让测试阶段失败（`missing-test-file` / `test-file-budget`），补上标量下限挡不住的 1–2 个测试删除。

- 新增第 13 项 check lane `check/ontology`：合并 `ontology/schema`、`facts`、`shapes` 后运行 `open-ontologies` 的 `validate` / `lint` / SHACL 与全部 12 条 SPARQL 不变量；工具缺失、加载失败或删减不变量（下限 12）都让检测阶段 fail-closed。
- CI 固定安装 `open-ontologies` `v2.1.0`（`open-ontologies-x86_64-unknown-linux-gnu`，SHA-256 校验）后再跑 `pnpm vv`。
- 本体事实新增 `cj:checkOntologyLane`；`cj:checkLaneSet` laneCount 12→13；INV-6 的 check 计数 12→13；`AGENTS.md`、`README.md`、`docs/verification-validation.md` 与 `tests/vv/config.*` 同步。

#### 修复（Fixed）

- 关闭 `tagged-template-not-a-call-record` split：tagged template 现在是 callgraph 可见的 call site，并进入 `unresolvedCalls`。
- 修复 tagged template 的 `eval` / host 调用效果漏报（`meta` / `env`）。
- 修复 abstract 在 `Function(...)` / 间接 / 成员 / 可选 `eval` 下仍产出 `infeasible-branch` 的 unsound 结论：新增 `dynamic-code` limitation，抑制非字面量分支 finding，并保持 `complete=false`。
- 修复 callgraph 在 `Object.assign` / `Object.defineProperty` / `Reflect.set` 或别名写入后仍把 `o.m()` 解析为 `method` 的问题：反射 / 别名 mutation 现在降级为 `unresolved`（`non-literal-object`）。
- 关闭对象逃逸 mutation 漏洞：对象绑定一旦作为调用 / 构造实参、赋值右值、`return`、数组 / 对象容器或 spread 离开本地可证明范围，后续 `o.m()` 不再声称 `method`，降级为 `unresolved`（`non-literal-object`）。反射 mutator 的特例被通用逃逸规则吸收（删除独立 `isReflectiveMutator`）；`sample/` 语料只有 1 个解析（mssdk）从 `method` 变为 `unresolved`。
- tagged template 作为 taint sink 仍未建模；现在出现 tagged template 时 taint 标记 `tagged-template-not-modeled` 并令 `complete=false`，不再静默返回 0 findings。
- 传播 `complete`：`dynamicOnly > 0` 现在令 `dynamic.complete` 与顶层 `complete` 为 false；请求的分析层抛错/无结果时，per-layer `complete` 不再默认为 true。

#### 测试与文档（Tests & Docs）

- 新增 `tests/analysis/ir-op.test.js`（7）、`ir-verify.test.js`（14）、`ir.test.js`（4）、`tagged-template.test.js`（3）；`call-effect-golden.json` 更新 tagged eval/console 的强化效果；`loc-budget.test.js` 上限按批准预算更新到 15,529。
- 新增预算边界测试：`maxSteps` / `maxLoopIterations` 截断（symbolic）、`maxCalls` 端到端截断及 `call-budget` 向 taint 的传播（integration）；`docs/program-analysis.md` 补上 `maxCalls` 与各截断 limitation 码。
- 新增 V&V 内容绑定测试（`tests/vv.test.js`）：工作树哈希确定性 / 编辑可见 / 非 git 目录降级 / `worktree-binding` 漂移即失败；以及 `check/ontology` 缺工具时失败关闭；`docs/verification-validation.md` 同步 manifest 字段、检查项与工具安装要求。
- 新增 `docs/analysis-ir.md`；同步 `docs/program-analysis.md`、`docs/call-ops.md`、`src/analysis/README.md`、`AGENTS.md` 与 `ontology/README.md`。
- 新增 `test/analysis` V&V lane：要求 27 个分析测试文件、至少 317 个测试；缺失或少于预算即失败。V&V config、lane 注册、本体 lane 计数（11→12）、AGENTS 与 verification-validation 文档同步。
- 验收：全量 **1756/1756**、analysis **321/321**、`pnpm vv` run `2026-12-04T20-08-25-663Z` **ACCEPTED**（check **13/13**、test lanes **12/12**、逐文件基线 **82 文件 0 缺失 0 下降**、confirm **11/11**、evaluate **35/35**）、p95 **22.659ms**、holdout `12345` / sensitivity `777` PASS、本体 **2,647 triples / 12 ASK / SHACL 454 focus**、analysis LOC **15,521**。

#### 边界与残留（Unreleased notes）

- IR-2（`verifyIR` + AnalysisManager / PassPipeline）判定为 **FRONTIER**：净正且无新不变量，未落地。
- IR-4（native MLIR / SSA / regions / lowering / planner）为显式 **NO-GO**。
- registry 延后（无按名查询消费者）；taint / abstract / symbolic 的 tagged-template 分支仍读 AST。
- 当前 `main` 与 `origin/main` 均位于 `6101a88`（尚未打版本 Tag）。

## [2026-12-03] — 102 commits（Push #4–#28：`54817f3`..`6101a88`）

### 新增（Added）

#### 混合分析、动态证据与 Concolic 执行

- 新增面向解码器解析的混合证明引擎（`hybrid-analysis`），并接入解码器实参/被调方数据流解析与混合常量折叠 pass（`54817f3`, `936f008`, `c392df1`）。
- 新增 Concolic 路径桥接器与静态 × 动态证据交叉验证层，支持 CLI `--analyze --dynamic <file>` 注入外部运行时观察而不执行输入代码（`d3d56bb`, `6d3cc3f`, `3a4fdca`）。
- 新增动态代码（直接 `eval` / `with` 等）与全局对象写操作检测，作为表折叠与常量池安全门禁（`de25256`）。

#### 沙箱重放确定性、前导重放与异步 Clean

- 解码器沙箱改为在两个全新 QuickJS VM 中双跑重放并校验结果一致性，同时将已证明依赖打包入沙箱闭包、暴露沙箱统计信息（`b4b4765`, `83c5cc5`, `883cc45`）。
- 证明依赖闭包内的至多一次调用并引入可选重放门禁选项，支持对旋转字符串表重放确定性前导代码（`95430f4`, `cb3b778`, `e273788`）。
- 新增 Stage-A 封闭运行时验证的异步沙箱清洁路径（`cleanBundleAsync` / `--clean --sandbox`）及对应 V&V `validate/clean` 通道（`dc5cc1f`）。
- 沙箱拒绝循环区域内的重放锚点，并将沙箱解码执行调整到控制流分发器展开之后，以覆盖展开后才变为字面量的参数（`8b2989c`, `8e64d8f`）。

#### 去混淆与重建 Pass 增强

- 表达式与字面量：支持折叠字面量数组/对象属性读取、展平静态计算属性键并合并相邻字符串连接、规范化数字字符串操作数（`7dbe441`, `4a445b1`, `76b418a`）。
- 声明与语句：支持拆分语句位置及 `return` 中的逗号序列表达式、合并 `var` 重复声明、移除未使用的 `catch` 绑定（`88e3828`, `763834a`, `9d5a7ef`, `5022d2e`）。
- 内联与引用：支持在显式启用时接受函数体内自记忆化绑定、跨同声明多 declarator 证明初始化、内联只读常量池上的纯方法以及恒等/纯偏移 call-through 包装函数，并在存在动态代码或全局写入时拒绝查表折叠（`98cee3c`, `31546d5`, `721e25e`, `3785e23`, `e37be9b`）。
- 控制流：支持展开 `sum(states)` 校验和数组分发器（`9b60eff`）。

#### 证明携带重构基准与工程自动化

- 新增证明携带重构反问题基准测试套件（`tests/reconstruction/`）、残留特征记分板（`vv:score` / `reconstruct:bench`）并接入第 10 条 V&V 验证通道 `validate/reconstruction`（`ce5f72f`, `660bb84`）。
- 新增 Dependabot 配置（GitHub Actions 与 npm 更新）、提交前 Ultracite 检查钩子（lefthook）、扩展 Ultracite Lint 预设以及 CodeGraph / Open Ontologies Agent 钩子（`9f4e00c`, `f0b1bd6`, `4fa2b43`, `ef931be`）。

### 变更与重构（Changed）

- 全仓采用 Ultracite（oxlint + oxfmt）代码与 Markdown 规范，完成源码、测试、文档与 CI 脚本的统一格式化与安全自动修复，并按格式化后的文件行数调整 code-smell 阈值及排除列表（`b181a70`, `dbedef8`, `1b88353`, `752e452`, `24c0d35`, `885383b`, `21930b7`, `0040821`, `17144e8`, `bef9639`, `55409be`, `f5bc8aa`, `a7ca36d`）。
- 提取 directive prologue 与不可变绑定公共辅助模块；打通解码器别名与查表解析的 options 透传（`c040019`, `466e2dc`）。
- 将集成测试 bundle 样例移至 `sample/` 目录，并补充多类常见混淆器（`jsconfuser`、`jsfuck`、`obfuscator-io`、`sojson.v7`）测试样例（`fba8d97`, `caf9b56`）。
- CI 升级至 pnpm 12 运行六阶段 V&V；优化 `.gitignore` 与 Vitest 配置以忽略 agent worktree 及生成产物（`07d814a`, `e2a99a5`, `957926b`, `954453a`, `6d3cb78`, `785409a`）。

### 修复（Fixed）

#### 程序分析健全性

- 修正循环/switch/参数的 CFG 边、补充闭包访问辅助并分离字段写入与到达定值（`7580e55`, `0e95eb9`, `338bbb3`）。
- 加固全局对象别名与常量池变更防护、修复调用与惰性求值边界的抽象解释、仅解析稳定的调用图目标、处理晶格中的非有限常量（`37682a3`, `e518cdb`, `aad32a3`, `8f03c51`）。
- 修正混合交叉验证判定、使符号求值具备变更与 `NaN` 感知、提升污点流与过程间分析健全性（`e415499`, `5e3e40c`, `443a043`）。

#### 变换、重建、引擎与工具链

- 修复常量传播在不可变绑定与解构写入下的边界问题；阻止将链式赋值合入声明初始化器；拒绝会意外生成 directive 的死绑定删除；跳过无条件终止语句后的逗号拆分；查表折叠前强制要求证明表初始化（`b4bdcf3`, `1863567`, `c2ed76e`, `b2da62b`, `2125191`）。
- 当沙箱预处理改变了 module 源码时自动回退 sandbox clean（`850b1cd`）。
- 防止 guest 超时中断 QuickJS 引导阶段；将输出 lint 检查与项目自身 oxlint 配置隔离；加固 Open Ontologies Hook 的错误处理（`49522c3`, `bda8900`, `4afa91c`）。

### 测试与文档（Tests & Docs）

- 新增逗号规范化与 directive 安全测试、clean 沙箱性质不变量、S9 沙箱预处理验收场景、V&V 预处理等价门禁以及新 pass 语料扩展，并提升慢速 CI 下的随机/属性/真实 bundle 测试超时预算（`f43a01c`, `47cd0a6`, `8e66c1c`, `e2aa614`, `9e05033`, `bb9033c`, `9b42daa`, `7c30850`）。
- 确立 `README.md` 为命令与目录结构的唯一出处，`AGENTS.md` 聚焦架构与工作流；持续同步语义本体（`ontology/`）与各类设计/规范文档（`9891af5`, `303a4c0`, `f20bb82`, `029ad5f`, `841cb43`, `720781d`, `317d28d`, `b7aac13`, `b75605c`, `813cdf9`, `8124892`, `9340f4d`, `f505e74`, `5ff2b30`, `2f040d1`, `ec149dc`, `6101a88`）。

## [2026-12-02] — 73 commits（Push #2–#3：`bfa830a`..`51d4682`）

### 破坏性变更（Breaking Changes）

- **引擎运行时迁移**：将 QuickJS 驱动从 `quickjs-emscripten` 迁移至 `quickjs-wasi`，同步更新 VM 适配器、虚拟定时器排空限制、沙箱配置哈希与引导垫片（`ab7b1cd`）。
- **Pass 目录结构调整**：将全部去混淆 pass 迁至 `src/restore/transformer/`，解码器沙箱辅助并入 `expression/decoder-*`，旧 `src/transformer/sandbox/` 由 `src/engine/quickjs-sandbox.js` 替代（`0111b93`）。

### 新增（Added）

#### 封闭确定性运行时与行为等价验证

- 新增可观测值指纹、执行状态快照引导、固定时钟/种子的封闭确定性运行时、多轮重放与差分等价验证引擎，以及预编译 QuickJS 解码器沙箱并对外暴露引擎 API（`bfa830a`, `5a29444`, `09860a6`, `5831b71`, `5315d4e`, `fa9b133`）。

#### MECE 分层程序分析引擎

- 在 `src/restore/analysis/` 完整构建分层分析平台：抽象值晶格与 CFG 基础、绑定与引用索引、MECE 副作用分类模型、到达定值与活跃变量数据流、有界抽象解释、有界符号执行、过程间污点分析、调用图构建、分类法/报告稳定化/混合交叉验证及统一报告编排入口（`f180928`, `c83bd44`, `268650a`, `a47cca1`, `665b71d`, `8234f34`, `4e503e8`, `bb83d3f`, `c286172`, `39afd2c`）。

#### 重建、还原与一站式 Clean 平台

- 新增结构化契约与变换统计（`src/restore/model/`）、无副作用固定点重建（`rebuildBundle`）、封闭运行时行为等价编排（`restoreProgram`）、带只读 oxlint 差分门禁的 fail-closed 清洁流水线（`cleanBundle`）以及统一平台入口（`6315698`, `21b6e1d`, `65d1cc7`, `8512190`, `8eb8c70`, `0458479`, `bb6da00`, `f1b3463`）。
- CLI 与库入口（`src/cli.js`、`src/index.js`）正式暴露 `--rebuild`、`--restore`、`--clean`（默认）与 `--analyze` 模式及相关公共 API（`b501c0b`, `1fb31dc`）。

#### 新增变换 Pass 与语义本体

- 新增局部常量传播与字符串方法折叠、自包含右值赋值折叠、完成值保留辅助、单绑定声明规范化、条件中赋值表达式加括号、常量条件分支折叠、未引用纯绑定删除、纯表达式/空语句删除，以及基于支配树的条件 switch 菱形控制流还原（`b87f66b`, `038c787`, `f9497e1`, `a5187da`, `6266309`, `b3f6bc0`, `bfe3e47`, `a78830c`, `8208921`）。
- 新增代码验证的语义知识库（`ontology/`，含 OWL Schema、事实图谱、SHACL Shapes 与 SPARQL ASK 不变量）及项目 MCP 服务器配置（`ccf6bad`, `86dbbd2`）。

### 变更与修复（Changed & Fixed）

- 将新增 restore pass 与 QuickJS 解码器沙箱接入主流水线；更新本地生成产物与工具状态忽略规则（`63832a9`, `ddb84bd`）。
- 修复解码结果中 `__proto__` 等原型键属性丢失以及抛出值类型与错误码未保留的问题（`bc4f7bf`, `cfae2ed`）。

### 测试、V&V 与文档（Tests, V&V & Docs）

- 补全 `quickjs-wasi`、各变换 pass、程序分析各层与 CLI、rebuild（含 Z3 形式化证明、语法差分搜索与对抗测试）、restore/clean（含决策律证明、性质测试、输出 lint 门禁与 S1–S8 ATDD 验收场景）的完整测试矩阵（`0fae9a9`..`ea6db05`）。
- 在 V&V 中接入 `check/output-lint`、`validate/rebuild`、`validate/restore` 与验收通道，并刷新公共 API 兼容性基线（`50eb9a4`, `1543bbe`, `333ced7`, `0422feb`）。
- 编写 `quickjs-wasi` 运行时与封闭验证文档、重建/还原/清洁/分析与 V&V 契约文档及文档所有权说明（`2dacdef`, `8fd81d7`, `51d4682`）。

## [2026-12-01] — 17 commits（Push #1：`3e5337b`..`c75fcc0`）

### 新增（Added）

- 初始化纯 ESM pnpm 项目与基础工具层（Babel 辅助、作用域分析、全局污点跟踪与文件 IO）（`3e5337b`, `e69b1ed`）。
- 实现核心去混淆流水线与 CLI：常量折叠、字面量/成员/解码 pass、语句降糖与 directive prologue 保护、声明与赋值安全合并、字面量数组/对象查表、单返回纯函数内联、QuickJS 沙箱自包含解码执行与线性 switch 状态机还原（`e2c50b9`, `d0cddca`, `ee2870a`, `be8c3b2`, `969e2c2`, `6ec7e58`, `2a28693`, `9ed2f7a`）。
- 新增隔离执行引擎、浏览器/运行环境垫片与对抗探针（`0cb40ad`）。
- 引入 245KB 真实混淆 bundle 集成样例，建设单元测试/语义差分/引擎形式化与性质测试，并建立六阶段严格 V&V 框架（检测、测试、验证、评估、确认、验收）、文档与 GitHub Actions CI 门禁（`79310f4`, `f86652d`, `f2914d7`, `f02ab93`, `59d1d0d`, `c75fcc0`）。

## 推送时间线（`origin/main` Push Log）

以下记录 `origin/main` 全部 28 次推送/远端快进同步节点（按时间倒序）：

| # | 时间（`+0800`） | 目标 Commit | 范围与提交数 | 摘要 |
| --- | --- | --- | --- | --- |
| 28 | 2026-12-03 23:21:21 | `6101a88` | `ef931be..6101a88`（2） | 加固 Open Ontologies Hook 错误处理并修正 CLI store 语义文档 |
| 27 | 2026-12-03 23:19:07 | `ef931be` | `2f040d1..ef931be`（2） | AGENTS 标注 reconstruction 通道并新增 CodeGraph / Open Ontologies Hook |
| 26 | 2026-12-03 23:14:11 | `2f040d1` | `7c30850..2f040d1`（3） | 新增证明携带重构基准、第 10 条 `validate/reconstruction` 通道及本体事实 |
| 25 | 2026-12-03 22:35:16 | `7c30850` | `5ff2b30..7c30850`（1） | 提升真实 bundle 重建测试超时预算 |
| 24 | 2026-12-03 22:26:30 | `5ff2b30` | `8e64d8f..5ff2b30`（4） | 新增 call-through 内联、数字字符串操作数规范化、`return` 逗号拆分与文档 |
| 23 | 2026-12-03 21:13:44 | `8e64d8f` | `f505e74..8e64d8f`（1） | 将沙箱解码执行调整至控制流分发器展开之后 |
| 22 | 2026-12-03 20:46:42 | `f505e74` | `bb9033c..f505e74`（9） | 动态代码/全局写检测、未使用 catch 清理、常量池纯方法内联、循环重放守卫与语料/本体更新 |
| 21 | 2026-12-03 17:14:05 | `bb9033c` | `e2aa614..bb9033c`（2） | 新增 S9 沙箱预处理验收场景并提升随机性质测试超时 |
| 20 | 2026-12-03 16:14:53 | `e2aa614` | `6d3cb78..e2aa614`（3） | 修复 module 源码预处理回退、新增 clean 沙箱性质不变量与 V&V 预处理等价门禁 |
| 19 | 2026-12-03 15:17:26 | `6d3cb78` | `9340f4d..6d3cb78`（1） | 合并生成产物忽略规则 |
| 18 | 2026-12-03 15:13:33 | `9340f4d` | `31546d5..9340f4d`（5） | 沙箱直接源双跑、闭包至多一次证明、旋转表前导重放、Stage-A 异步沙箱 clean 与本体更新 |
| 17 | 2026-12-03 11:25:28 | `31546d5` | `47cd0a6..31546d5`（1） | 跨同声明多 declarator 证明初始化 |
| 16 | 2026-12-03 10:28:53 | `47cd0a6` | `785409a..47cd0a6`（1） | 提升慢速 CI 下 rebuild 性质测试超时 |
| 15 | 2026-12-03 10:20:59 | `785409a` | `466e2dc..785409a`（1） | 偶发测试失败后重新触发 V&V CI |
| 14 | 2026-12-03 10:13:50 | `466e2dc` | `9f4e00c..466e2dc`（3） | 函数体内自记忆化绑定内联选项、沙箱可选重放门禁与解析器选项透传 |
| 13 | 2026-12-03 09:40:57 | `9f4e00c` | `8124892..9f4e00c`（1） | 新增 Dependabot（GitHub Actions / npm）配置 |
| 12 | 2026-12-03 09:35:12 | `8124892` | `caf9b56..8124892`（8） | 字面量属性折叠、校验和分发器展开、解码器闭包打包、双 VM 重放与安全修复 |
| 11 | 2026-12-03 07:45:40 | `caf9b56` | `4fa2b43..caf9b56`（1） | 新增多混淆器测试样例（`sample/`） |
| 10 | 2026-12-03 07:19:46 | `4fa2b43` | `49522c3..4fa2b43`（10） | 语句位置逗号拆分、directive/常量传播加固、便携本体配置与 Ultracite 提交钩子/预设 |
| 9 | 2026-12-03 05:48:41 | `49522c3` | `a7ca36d..49522c3`（1） | 修复 guest 超时中断 QuickJS 引导的问题 |
| 8 | 2026-12-03 05:32:08 | `a7ca36d` | `55409be..a7ca36d`（2） | 从 Ultracite 检查中排除 fixture/工具配置并格式化本体 README |
| 7 | 2026-12-03 05:30:26 | `55409be` | `954453a..55409be`（16） | 引入 Ultracite（oxlint + oxfmt）、隔离 output-lint、升级 CI pnpm 12 并全仓格式化 |
| 6 | 2026-12-03 05:02:35 | `954453a` | `841cb43..954453a`（2） | 迁移集成测试样例至 `sample/` 并忽略 worktree 与生成产物 |
| 5 | 2026-12-03 03:22:03 | `841cb43` | `957926b..841cb43`（2） | 明确 README 为命令与目录结构唯一出处 |
| 4 | 2026-12-03 02:38:56 | `957926b` | `51d4682..957926b`（20） | 混合证明与常量折叠、分析层多项健全性修复、Concolic 桥接与 `--analyze --dynamic` |
| 3 | 2026-12-02 23:28:24 | `51d4682` | `8fd81d7..51d4682`（5） | 支配树菱形 switch 还原、代码验证语义本体（`ontology/`）与文档所有权整理 |
| 2 | 2026-12-02 19:24:49 | `8fd81d7` | `c75fcc0..8fd81d7`（68） | 迁移 `quickjs-wasi`、MECE 分析引擎、rebuild/restore/clean 平台、全量测试与 V&V 扩展 |
| 1 | 2026-12-01 21:18:44 | `c75fcc0` | `3e5337b..c75fcc0`（17） | 项目初始化、核心 Babel 去混淆流水线、隔离执行引擎、六阶段 V&V 与 CI 门禁 |
