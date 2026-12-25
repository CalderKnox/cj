# Changelog

**最新发布版是 [2.1.1]。** 使用发布包时，按版本查阅变更；准备从源码升级时，先看 [未发布变更](#unreleased)及其[完整差异][Unreleased]。

| 升级路径          | 优先复核                                                |
| ----------------- | ------------------------------------------------------- |
| `2.1.0` → `2.1.1` | [npm 分发和来源证明修复](#211---2026-12-24)             |
| `2.0.1` → `2.1.0` | [自动化参数、改写范围和验收证据](#210---2026-12-23)     |
| `2.0.0` → `2.0.1` | [CLI 参数校验与分析修正](#201---2026-12-16)             |
| 更早版本          | [2.0.0](#200---2026-12-10) · [1.0.0](#100---2026-12-07) |

## [Unreleased]

### 本轮变更摘要

**本轮在不改变公开 API、CLI 默认模式或 tier 定义的前提下，收紧 changed-file 测试映射的匹配边界、拒绝原始 tier 结果 / 遥测的重复与未选中记录、要求 coverage-required tier 的每条 lane 明确提供通过的 coverage 遥测、拒绝未知 P1-D finding severity 与 full-kill 结论矛盾的 periodic mutation 摘要、让 P1-D coverage report 必须绑定实际 `checkCoverageEvidence()` 结果、让直接 `runVitest()` 调用独立拒绝无效选项、让显式 engine 报告 hash 锚点拒绝缺失值、要求通过的 `accept` 证据目录完整包含五个必需上游阶段，并让独立 CI / CD 证据脚本校验 `confirm.chain` 与四个上游阶段的重算 tuple 一致；同步更新文档与本体事实。** 文档阅读路径继续采用“目标与边界 → 架构与契约 → 证据与门禁 → 计划与历史”的金字塔结构；`pnpm docs:check` 仍是 Markdown 变更的固定预检入口。

### 交付影响

| 影响范围 | 变化 | 使用方式 |
| --- | --- | --- |
| 文档导航 | 新增 [`docs/README.md`](docs/README.md) 作为跨主题目录，并在 README、贡献指南与 GitHub 自动化契约中引用同一入口 | 先读文档总览，再按目标进入 CLI、架构或 V&V 文档 |
| 文档一致性 | `docs:check` 集中运行文档链接、脚本、CLI 示例与状态登记检查 | 修改 Markdown 后运行 `pnpm docs:check` |
| changed-file 映射 | 测试路径统一裁剪空白、转换 Windows 分隔符并去掉 `./`；精确路径、分隔符明确的主干和有边界的源码 token 才能命中，拒绝 `target` → `targeted` 这类子串误匹配；直接变更的测试文件必须属于发现集合；部分变更无法映射时拒绝整份计划并保留 `unmappedFiles` 证据 | 变更测试选择逻辑时运行 P1-D 定向测试；拒绝后由调用方明确选择 `full-vv`，不会由 selector 静默替换 |
| tier 原始证据 | `validateTierRun()` 在汇总前拒绝重复或未选中的 lane result / telemetry，并保留首条记录用于诊断，避免后来的成功记录或额外 lane 记录覆盖、污染先前证据 | 发生重复或未选中记录时整份 tier report 失败；排查原始 lane 结果与遥测来源 |
| coverage-required lane 遥测 | coverage-required tier 的每条选中 lane 必须报告 `coverage: true`；缺失（`null`）或 `false` 均在 live tier validator 与序列化 P1-D gate 拒绝 | 发生 `tier-coverage-telemetry-invalid` 或 `p1d-tier-report-invalid` 时排查 lane summary 的 coverage 生成与报告序列化 |
| periodic mutation 摘要 | P1-D periodic gate 对通过声明执行 full-kill 一致性校验：拒绝非空 escaped / invalidOriginals / infrastructureFailures / notExecuted、非 1 kill-rate、缺失或矛盾的分类计数 | 发生摘要矛盾时整份 P1-D bundle 失败；排查 mutation 原始运行分类与汇总生成路径 |
| P1-D finding severity | tier / coverage / periodic 报告只接受 `error` / `warn` / `warning` / `info`；未知 severity 不再被当作非错误 finding 忽略 | 发生未知 finding severity 时整份 P1-D bundle 失败；排查报告序列化与生成边界 |
| P1-D coverage provenance | 通过的 coverage report 必须与 `checkCoverageEvidence()` 返回的受信结果逐字段一致；伪造成功状态、provider、kind、finding 或 evidence path 均失败 | 运行 unified P1-D gate 时同时传入 checker 返回的 coverage result；不要手工构造成功 coverage report |
| direct Vitest runner options | `runVitest()` 在生成子进程前独立拒绝无效 `timeoutMs` / `minTests` 和非字符串 `extraArgs`，返回 `invalid-test-options`；低层调用不能让零测试伪装成通过 | 检查 runner 入口的正安全整数与字符串数组约束；修复无效调用方而不是绕过错误 |
| engine 报告锚点 | `verifyEngineReport()` 对显式 `expected*Hash` 锚点拒绝对应顶层 `null`，但无外部锚点的早期失败报告仍可保留缺失 hash | 需要绑定 probe set、配置或环境时传入显式期望值；锚点缺失会失败关闭 |
| accept 证据前置条件 | `verifyEvidenceDir()` 对状态为 `pass` 的 `accept` artifact 派生五个必需上游阶段；即使 manifest、artifact 与链哈希自洽，缺少 `detect`、`test`、`verify`、`evaluate` 或 `confirm` 也失败关闭；部分运行的失败 accept 证据仍保留用于诊断 | 只把同一次连续六阶段运行的完整目录提交给验收；不要手工把 accept 产物单独重绑 |
| CI / CD confirm provenance | 共享 `verify-evidence-run.mjs` 与 `assert-stage.mjs` 在到达 `confirm` 时验证 `05-confirm.json` 的 genesis、四个上游步骤的 payload / chain tuple 与确认前链头；缺失、陈旧、乱序、重复、漏步或错误 hash 即使外层 envelope 被重算也失败关闭 | 运行独立 clean / stage gate 时保留由同一次完整六阶段运行生成的 `confirm.chain`；不要只重算外层 envelope |
| 计划状态 | 状态登记表明确区分当前 HEAD、历史快照和残余限制，并记录当前 hosted 验证 | 计划复核先读 [`docs/status-registry.md`](docs/status-registry.md) |
| 运行时依赖 | 远端 `main` 已将 `quickjs-wasi` 统一到 `3.10.0` | 使用锁文件安装依赖，并运行完整构建与 V&V |
| 当前证据边界 | 本节不把旧 SHA、旧 `runId` 或旧测试计数当作当前 HEAD 证据；本轮提交的本地与 hosted 结果只在目标 SHA 的检查完成后成立 | 交付前按 [`docs/vv-runbook.md`](docs/vv-runbook.md) 记录同一提交的验证结果，不复用历史结论 |

### 契约与验证边界

- 责任归属是 verification test-lane 规划、coverage provenance、低层 test-runner、engine 报告验证、CI / CD 证据链验证与文档维护层；changed-file 映射收紧为有边界的路径、主干和 token 匹配，部分映射计划失败关闭；原始 tier 结果 / 遥测拒绝重复或未选中记录，P1-D 报告拒绝未知 finding severity，periodic mutation 通过声明拒绝与 full-kill 摘要矛盾的残余集合、kill-rate 或 counts；coverage gate 不再信任孤立的成功对象，必须绑定 checker 产生的不可伪造内存结果；直接 `runVitest()` 调用拒绝无效执行选项；显式 engine hash 锚点拒绝 `null`，不改变无锚点失败报告的缺失值契约；证据目录的 `accept` artifact 只有在状态为 `pass` 时才触发五个上游阶段的严格完整性要求，失败的部分运行仍保留为诊断证据；共享 CI / CD 脚本还要求 confirm 记录与重算的四步上游链一致。
- 代码证据是 `packages/verification/src/vv/test-lanes/tiers.ts`、`packages/verification/src/engine/report.ts`、对应 improvement tests 和根 `package.json` 的 `docs:check` 脚本；本体事实同步登记在 `ontology/facts/cj-facts.ttl`。
- 本节不预先宣称当前提交的本地套件、六阶段 V&V、兼容矩阵或 CodeQL 结果；这些结论必须绑定目标 SHA，并以实际检查结果为准。

### 变更边界

- `docs:check` 是独立的维护者入口，负责文档链接、脚本、CLI 示例和状态登记的一致性。
- 文档总览是跨主题导航的唯一入口；README、贡献指南、GitHub 契约和 V&V 手册只引用它，不复制第二份目录。
- 状态登记和历史残余分别承担当前计划索引与未闭合边界说明；hosted run 只证明绑定的提交，不回填后续 HEAD。
- 本轮按三个责任单元审查：changed-file 映射与接受 / 拒绝测试、P1-D 本体事实同步、文档与证据登记；每个单元均可独立回滚。

## [2.1.1] - 2026-12-24

**从 `2.1.0` 升级到 `2.1.1` 不需要迁移公开 API，CLI 默认输出格式和变换默认开关不变。** 本版本修复 GitHub Release 多文件来源证明验证，并新增从已验证 Release 自动生成、测试和通过 OIDC 发布 `@calderknox/cj` 的流程。

### 本轮变更对交付的影响

| 影响范围 | 可能看到的变化 | 升级时怎么做 |
| --- | --- | --- |
| [发布流程](.github/GITHUB.md#npm-分发) | 新版本标签对应的 GitHub Release 成功后，npm 分发工作流会自动校验来源、重打包并发布 `@calderknox/cj` | 首次启用前配置 npm Trusted Publisher；发布前可用 `dry_run` 预演 |
| [来源证明](docs/verification-validation.md#92-共享-provenance工具边界与发布策略p0-b) | Release 附件逐个验证，不再把多个文件一次传给 `gh attestation verify` | 失败时保留标签和附件，修复后重跑发布流程 |

## [2.1.0] - 2026-12-23

**从 `2.0.1` 升级到 `2.1.0` 不需要迁移公开 API，CLI 默认输出格式和变换默认开关不变。** 但相同参数未必仍被接受，同一输入也可能保留更多原结构。升级前先检查自动化脚本，再用代表性样本比较改写与验收结果。

### 本轮变更对交付的影响

| 影响范围 | 可能看到的变化 | 升级时怎么做 |
| --- | --- | --- |
| [CLI 调用](docs/cli.md) | `--version` 与其他参数混用、`--restore --replays 1` 或审计记录含空字段名都会被拒绝 | 单独查询版本，`--restore` 至少重放两次；脚本先检查退出码，再读本次审计。需要结构化诊断时用 `--error-format json`，`--event-log` 默认关闭 |
| [分析](docs/program-analysis.md)与[重建](docs/reconstruction-closed-scope.md) | 解构中的字符串和数字字面量能更精确地匹配污点来源；嵌套方法的计算键引用外层 `this` 或 `arguments` 时，方法简写可能被跳过 | 对照来源路径和 `audit.refusals`，区分新增发现、局部跳过和整体验收失败 |
| [行为比较](docs/engine-verification.md) | 重放区分带额外属性的数组和同形对象；性质测试还比较 Map 条目之外可枚举的自有字符串数据属性 | 先排查计时器超时、日志丢失与探针状态恢复，再检查值和属性差异。观测不完整时不能判等 |
| [仓库验收](docs/vv-runbook.md) | 未知测试状态、无法定位的搜索证据或相互矛盾的阶段报告会被拒绝 | 检查原始报告、工作树和样本数；用同一 runId 的六阶段结果复核，不用刷新基线代替排查 |

#### 维护者注意事项

- **测试清单**：只接受 `passed`、`failed`、`pending`、`skipped`、`todo` 和 `disabled`。未知状态不能按未执行断言计入基线。agent-text 审计区分同前缀目录；搜索结果缺少文件名时，只接受可唯一定位的清单文件。
- **开发环境**：项目的 `.mcp.json` 不再注册 Context7。依赖该入口的贡献者需确认自己的客户端已有可用配置。CI 使用 `pnpm/action-setup` 6.1.1 和 `actions/setup-node` 7.2.0。

#### 如何核实交付结果

**只引用目标提交的运行结果。** [本地预检](docs/vv-runbook.md#本地预检决策表)不代表 hosted CI 通过。以下记录用于追溯，不能替代后续提交的验证。

- 2026-12-21，`4389488`：[CI](https://github.com/CalderKnox/cj/actions/runs/50721318229)、[CodeQL](https://github.com/CalderKnox/cj/actions/runs/50721318180) 和 [CD](https://github.com/CalderKnox/cj/actions/runs/50722491504) 均通过。
- 2026-12-20，第五轮新增 76 个回归用例，本地测试从 5,353 增至 5,429。该轮的 [CI](https://github.com/CalderKnox/cj/actions/runs/50563049888)、[CodeQL](https://github.com/CalderKnox/cj/actions/runs/50563049745) 和 [CD](https://github.com/CalderKnox/cj/actions/runs/50563880421) 均通过。

下文按批次保留升级影响、交付证据和提交明细。跨批次追溯请查[计划状态登记表](docs/status-registry.md)。

### 并行精修批次（2026-12-20，第五轮：10 域失败关闭修正）

**本批在不改变公开 API、CLI 默认输出与变换默认开关的前提下，由 10 个并行审计团队对 core / CLI、分析抽象 / IR / taint、引擎运行时与 shim、探针与证明义务、恢复契约与变换、V&V 阶段 / 测试分层 / 扫描与 CI 脚本实施失败关闭修正；每项均附带接受 / 拒绝回归，并同步本体事实、规格文档与交付证据。**

```text
交付目标：把求值顺序、控制流汇合、观察闭包、探针隔离、重建证明与证据校验的剩余隐含假设改为可审查、可回滚的失败关闭不变量
│
├── 1. 语义与观测    core 逻辑赋值别名 / 解构 callable / CjError cause · analysis 复合赋值与逻辑短路 / 抽象精化 / 括号可选链 / 静态块 taint
│                    engine 错误访问器 / QuickJS 时区 / 计时器超时 / 负 arity / probe 分组与状态恢复
├── 2. 变换与守卫    restore 默认值 / rest / for-of 别名 / 局部别名 / 反射包装 / 计算键更新删除 / 表原型污染 / 类反射方法 / TS Reflect.apply
│                    properties -0 / 空洞 / 循环差分 · 重建 proof-subset · 能力门禁阈值与资格 · agent-text sibling 读取与搜索证据
└── 3. 门禁与证据    accept evaluate minCases / clean dirty worktree / ontology SHACL 矛盾计数 / tier telemetry 交叉校验
                    action pin YAML 变体 · 本体事实与文档金字塔
```

**一句话结论：** 10 个审计域覆盖核心、CLI、分析、引擎、恢复、验证与 CI，新增 76 个回归用例（5,353 → 5,429，全部追加到既有测试文件）；本地 `tsc -b`、oxlint、oxfmt、本体 SHACL + 14 条 ASK 不变量与 `vv detect` 13/13 通过；新增 9 个第五轮本体组件事实并保持 1,300 行文件 / 280 行函数硬上限。

#### 升级影响

- **无公开 API 迁移。** `api.json`、CLI 默认模式与变换默认开关不变；`@cj/*` 私有包保持 internal/experimental。
- **core / CLI 更精确。** 超限证据 JSON 归类 `CJ_CLI_EVIDENCE_INVALID`；`mapErrorToStderr` 不再把 `CjError` 自身重复作为 cause；值产生逻辑赋值识别全局对象别名；解构绑定与对象方法简写 callable 参与原型 / 反射分析。
- **分析语义更保守。** IR 复合赋值结果保持 unknown，成员目标 getter / 目标效果先于 RHS，可能强转的复合赋值产生隐式抛出边，逻辑赋值按左值真假 / 空值短路；抽象逻辑测试操作数可能副作用时跳过精化；`in` / `instanceof` 两侧对象均视为用户代码；混合路径符号剪枝分歧记为 `layer-disagreement`；括号可选链外层成员 / 调用继续求值；taint 解构默认值按条件求值且目标先于默认值，静态块分支 / 循环 / switch / try-catch 合并所有可达状态。
- **引擎观测与隔离更严格。** 序列化读取错误 stack 不触发 guest accessor；QuickJS 解码 VM 固定 `timezoneOffset: 0`；`advance` / `drain` 计时器宿主超时记硬截断；负函数 arity 在协议内往返；probe 分组防 `__proto__` / `toString` 污染，`asyncOnlyTruncated` 与 `droppedLogs` 失败关闭，outcome 值树自有描述符校验，状态恢复覆盖 shim 原型 / 全局实例 / `globalThis` 原型。
- **恢复改写更保守。** 解构默认值 / rest / `for-of` 别名、函数局部别名、ESM 命名导出别名、`.call` / `.apply` 反射包装与更新 / 删除计算键纳入契约闭包；原型方法改写下的常量表内联拒绝；类反射方法作为值 / `Reflect.apply` / `Reflect.get` 函数键读取拒绝；TS helper 识别 `Reflect.apply` / `Reflect.construct` 写入。
- **验证与 CI 更严格。** `accept` 绑定 evaluate `minCases` 阈值与 `summary.total`；clean 模式证据校验始终拒绝 dirty 工作树；ontology SHACL 拒绝矛盾 violation 计数与畸形类型；P1-D tier 报告交叉校验 lane telemetry 与 summary；`check-action-pins.mjs` 覆盖 YAML 引号键 / 空白 / flow mapping / 空 `uses`；重建 `proof-subset` 不再中止基准；性质观察与差分区分 `-0` / 空洞 / 循环 / 抛错 getter；能力门禁拒绝无效阈值 / 负数指标与伪造资格；agent-text 检测相对 sibling 读取与单文件搜索证据。

#### 交付证据（2026-12-20，第五轮）

| 门禁 | 结果 |
| --- | --- |
| 检查与类型 | `tsc -b --pretty false`、oxlint、oxfmt 通过；发布 bundle 构建通过 |
| 完整测试 | 270 个测试文件 / 5,429 个测试通过（5,353 → 5,429，新增用例均位于既有测试文件） |
| 本体 | `open-ontologies` 合并图 validate（4,625 triples）/ lint 0 issue / SHACL conforms + 14 条 ASK 不变量通过；`ontology-facts.test.ts` 16 个用例通过 |
| 基线 | analysis LOC 48,114 → 48,142（+28，`loc-budget.test.ts` 同步）；`test-files.json` 无需新增文件条目；`api.json`、检测基线与 V&V 阈值未变 |
| 本地检测 | `vv detect` 13/13 检查通过，drift 0、errors 0；新增 / 重构代码保持文件 ≤1,300 行、函数 ≤280 行、认知复杂度 ≤80 |
| 文档 | 同步 `program-analysis` / `analysis-ir` / `engine-verification` / `restore-spec` / `verification-validation` / `vv-runbook` 与 `.github/GITHUB.md`；本体事实新增第五轮组件与证据 |
| Hosted 验证 | 推送 `main` 后 CI（含可信六阶段 V&V 与 Node 22.18.0 / 24.11.0 / 24 / 26 矩阵）run `50563049888` 成功（8m49s）；CodeQL run `50563049745` 成功；CD run `50563880421` 成功；完整真实语料 heavy 基准本地未运行 |

#### 变更详情

- **core / CLI**：`packages/cj/src/cli/evidence.ts` 修正超限证据分类；`packages/core/src/errors.ts` 修正 `mapErrorToStderr` cause；`packages/core/src/utils/{globals-alias-sources,globals-callables,globals-callable-syntax}.ts` 补齐逻辑赋值别名与解构 callable。
- **分析**：`packages/analysis/src/{ir-cfg,ir-dataflow,abstract-refine,abstract-value,effect-model,cross-validate,symbolic-evaluate,taint-flow}.ts`；测试见 `packages/verification/src/analysis/{ir-dataflow,abstract-interpretation,eff,cross-validate,symbolic,taint}.test.ts`、`wave6-abstract-symbolic.test.ts`、`refine-analysis-ir.test.ts`。
- **引擎**：`packages/engine/src/{quickjs-sandbox.ts,runtime/{quickjs,vm,serialize}.ts,shim/{prelude,prelude-serializer}.ts,verify/{runner.ts,probes/{intrinsics,state}.ts}}`；测试见 `refine-engine-runtime.test.ts`、`refine-engine-verify.test.ts`、`quickjs-runtime.test.ts`、`engine/*`。
- **恢复**：`packages/restore/src/model/{contract,contract-targets,contract-writes}.ts`、`reduction-observability.ts`、`transformer/{class/observations,reference/table-analysis,typescript/helpers-prototype-guard}.ts`；测试见 `refine-restore-model.test.ts`、`refine-restore-async-class.test.ts`、`refine-restore-bundler-inline.test.ts`、`restore/webpack-unpack.test.ts`。
- **验证 / CI**：`packages/verification/src/{vv/stages/accept.ts,vv/checks/ontology.ts,vv/test-lanes/tiers.ts,reconstruction/certificate.ts,properties/{observe,errors,harness}.ts,optimization/perf-metrics.ts,agent-text/audit.py}`、`.github/scripts/{verify-evidence-run.mjs,check-action-pins.mjs}`；测试见 `vv.test.ts`、`refine-vv-gates.test.ts`、`improvement-p0b-provenance.test.ts`、`ci-workflow-contract.test.ts`、`vv/improvement-p1d-test-assets.test.ts`、`reconstruction/reconstruction.test.ts`、`properties/*.test.ts`、`optimization/perf-benchmark.test.ts`、`improvement-p0c-agent-text.test.ts`。
- **本体与文档**：`ontology/facts/cj-facts.ttl` 新增 `abstractRefinementComponent`、`symbolicEvaluateComponent`、`runtimeSerializeComponent`、`engineRunnerComponent`、`classObservationsComponent`、`literalTableAnalysisComponent`、`reconstructionCertificateComponent`、`propertyObserverComponent`、`actionPinGuardComponent` 并刷新相关证据；上述规格文档与运行手册同步。

#### 原子提交地图（第五轮）

| 领域 | 提交单元 |
| --- | --- |
| core / CLI | 证据分类 / CjError cause / 逻辑赋值别名 / 解构 callable + 回归 |
| 分析抽象 / IR / taint | 复合赋值与逻辑短路 / 抽象精化 / effect / cross-validate / 可选链 / 静态块 taint + 回归与 LOC 基线 |
| 引擎运行时 / 探针 | 错误访问器 / QuickJS 时区 / 计时器截断 / 负 arity / probe 分组与状态恢复 + 回归 |
| 恢复契约 / 变换 | 默认值 / rest / for-of / 局部别名 / 反射包装 / 计算键 / 表原型 / 类反射 / TS Reflect.apply + 回归 |
| 验证 / 性质 / 重建 / 能力 | accept minCases / ontology SHACL / tier telemetry / proof-subset / observer / 能力门禁 / agent-text + 回归 |
| CI 脚本 | clean dirty worktree / action pin YAML 变体 + 契约测试 |
| 本体与文档 | 事实组件与证据刷新 / 规格与运行手册 / CHANGELOG 金字塔 |

### 并行精修批次（2026-12-20，第四轮：10 域失败关闭修正）

**本批在不改变公开 API、CLI 默认输出与变换默认开关的前提下，由 10 个并行审计团队对核心原语、分析 IR / taint / 符号与动态证据、引擎 shim / 探针 / 结果校验、恢复契约与常量传播、V&V 阶段门禁与扫描根、测试辅助、CD 断言与 CI 基线理由实施失败关闭修正；每项均附带接受 / 拒绝回归，并同步本体事实、规格文档与残余登记。**

```text
交付目标：把求值顺序、环境隔离、观察闭包、探针/结果校验与证据链的隐含假设改为可审查、可回滚的失败关闭不变量
│
├── 1. 语义与观测    core 全局原型精度 / 解构覆盖 / 错误 cause 脱敏 · analysis IR 顺序与 export 区域 / taint 短路与导出类
│                    symbolic for-of 绑定 · dynamic 完整性 · probe 槽位 · engine shim 内建捕获 / QuickJS own-key / 探针归一化与结果快照
├── 2. 变换与守卫    restore module 别名 / 解构与循环写目标 / 反射别名 / 可观测性隐藏 accessor / 常量传播控制流 / 循环 var 绑定
│                    property observer 宿主隔离 · real-corpus ESM 排除 · 性能报告缺失 hash 拒绝 · agent-text 删除检测与分数校验
└── 3. 门禁与证据    V&V confirm 信封 / accept 覆盖策略绑定 / statistical 空集合拒绝 / format·lint 缺失根
                    CD 独立 assert-stage 与 ACCEPTED 裁决 · baseline-rationale --no-renames · 本体事实与文档金字塔
```

**一句话结论：** 10 个审计域覆盖分析、引擎、核心、恢复、验证与 CI，新增 71 个回归用例（5,282 → 5,353，全部追加到既有测试文件）；本地 `tsc -b`、oxlint、oxfmt、本体 SHACL + 14 条 ASK 不变量与 `vv detect` 13/13 通过；移除 CD 阶段状态复核残余，保留 `describeValue` 与 decode 预算口径残余。

#### 升级影响

- **无公开 API 迁移。** `api.json`、CLI 默认模式与变换默认开关不变；`@cj/*` 私有包保持 internal/experimental。
- **core 与错误输出更精确。** 静态已知普通对象 / 数组目标上的同名方法写入不再污染原型命名空间，未知 / 原型目标仍失败关闭；对象解构按最后覆盖值解析，`.apply` 数组元素按声明作用域解析；错误 cause 的 `name` / `code` 同样脱敏。
- **分析 IR / taint / 符号 / 动态更保守。** for-in/of 先降低右侧集合、每轮按右侧 → 目标 → body 路由，export 声明注册运行时区域，成员目标迭代写使捕获失效，覆盖校验拒绝 `family/*` 绕过；taint 保留逻辑赋值短路旧污点、跳过可选链未求值子表达式并求值导出类静态副作用；symbolic 每轮重新绑定 `for-of` 声明变量；dynamic 的 completeness 排除 unbound / truncated / limitations 并拒绝畸形分支裁决。
- **引擎观测更抗 guest 篡改。** shim 在引导期捕获内建并通过 `Reflect.apply` / 自有属性定义写入，guest 改写 `Array.prototype.push` / `String.prototype.slice` / `Function.prototype.call` 不再破坏序列化、日志、计时器、Date 或快照；QuickJS own-key 枚举在 `Array.prototype` 索引 accessor 下仍完整；probe 规范化区分受限换行符与 legacy 八进制，词法失败返回 unparsed；proof subject / probe 定义与 outcome 通过自有描述符快照，缺失字段 / accessor / Proxy 失败关闭，`droppedLogs > 0` 记截断。
- **恢复与测试辅助更保守。** `module` 别名与反射方法别名纳入导出 / 宿主观察闭包，解构 / 循环写目标与隐藏 accessor（含 `Reflect.get`、动态 `Reflect.set`、多源 `Object.assign`、计算类键）纳入闭包；常量传播在 labeled break 逃逸与循环子句间隔离环境，未初始化循环 `var` 不再误改 `let`；property observer 隔离宿主 realm；ESM 语料按 `excludedModule` 排除；性能报告拒绝缺失 hash 标记；agent-text 覆盖被删除的非文本路径并拒绝非 0/1 probe 分数。
- **V&V 与 CD 更严格。** `confirm` 校验阶段证据信封，`accept` 将 `coverage.required` 绑定到配置 `minDifferentialCases` 并检查 `semantic.executed`，statistical 无合格案例时拒绝静默通过，format / lint 缺失配置根输出 `check-root-missing`；CD 复制可信 `stage-order.json` 并独立运行 `assert-stage.mjs`，要求每阶段 pass 与 `accept.verdict === "ACCEPTED"`；baseline-rationale 使用 `--no-renames` 防止重命名绕过。

#### 交付证据（2026-12-20，第四轮）

| 门禁 | 结果 |
| --- | --- |
| 检查与类型 | `tsc -b --pretty false`、oxlint、oxfmt 通过；发布 bundle 构建通过 |
| 完整测试 | 270 个测试文件 / 5,353 个测试通过（5,282 → 5,353，新增用例均位于既有测试文件） |
| 本体 | `open-ontologies` 合并图 validate（4,574 triples）/ lint 0 issue / SHACL conforms + 14 条 ASK 不变量通过；`ontology-facts.test.ts` 16 个用例通过 |
| 基线 | analysis LOC 47,974 → 48,114（+140，`loc-budget.test.ts` 同步）；`test-files.json` 无需新增文件条目；`api.json`、检测基线与 V&V 阈值未变 |
| 本地检测 | `vv detect` 13/13 检查通过，drift 0、errors 0；新增 `contract-writes.ts` 与 `reduction-observability-keys.ts` 保持 1,300 行硬上限 |
| 文档 | 同步 `program-analysis` / `analysis-ir` / `engine-verification` / `restore-spec` / `verification-validation` / `vv-runbook` / `historical-residuals` 与 `.github/GITHUB.md`；关闭 CD 阶段状态复核残余 |
| Hosted 验证 | 推送 `main` 后 CI（含可信六阶段 V&V 与 Node 22.18.0 / 24.11.0 / 24 / 26 矩阵）run `50552669458` 成功（10m41s）；CodeQL run `50552669327` 成功；CD run `50553709394` 成功；完整真实语料 heavy 基准本地未运行 |

#### 变更详情

- **核心与错误**：`packages/core/src/utils/globals.ts` 增加静态普通对象目标判定；`globals-alias-values.ts` 修正 `.apply` 数组绑定作用域与对象解构覆盖语义；`packages/core/src/errors.ts` 对 cause `name` / `code` 脱敏。
- **分析 IR / taint / 符号 / 动态 / 探针**：`packages/analysis/src/{ir-lower,ir-cfg,ir-dataflow,ir-verify,taint-flow,symbolic,dynamic,cross-validate,probe-plan}.ts` 实现上述求值顺序、捕获失效、短路、绑定、完整性与畸形裁决校验；测试见 `packages/verification/src/analysis/{ir-dataflow,taint,symbolic,dynamic,probe-plan}.test.ts`、`refine-analysis-ir.test.ts`。
- **引擎运行时 / shim / 探针**：`packages/engine/src/shim/{prelude,prelude-serializer,prelude-date,installers/console,installers/timers}.ts`、`snapshot.ts`、`runtime/{quickjs,dump}.ts` 捕获内建并加固 own-key 枚举；`verify/{probes/{normalize,normalize-tokens,intrinsics,state,types},proof-obligations,runner}.ts` 加固归一化、自有描述符快照、缺失字段与 `droppedLogs` 截断；测试见 `refine-engine-runtime.test.ts`、`refine-engine-verify.test.ts` 与 `engine/*`。
- **恢复契约 / 可观测性 / 变换**：`packages/restore/src/model/{contract,contract-targets,contract-writes}.ts`、`reduction-observability.ts`、`reduction-observability-keys.ts`、`transformer/expression/constant-propagation.ts`、`transformer/syntax/es6/var-bindings.ts`；测试见 `refine-restore-model.test.ts`、`refine-restore-expr-stmt.test.ts`、`constant-propagation.test.ts`。
- **V&V / 测试辅助 / CI**：`packages/verification/src/vv/{stages/{confirm,accept},validate/statistical,checks/{format,lint}}.ts`、`.github/workflows/{cd,reusable-ci}.yml`、`.github/scripts/assert-stage.mjs`、`properties/{observe,errors}.ts`、`reconstruction/real-corpus.ts`、`optimization/perf-metrics.ts`、`agent-text/{audit.py,grade.py}`；测试见 `vv.test.ts`、`refine-vv-gates.test.ts`、`ci-workflow-contract.test.ts`、`improvement-p0b-provenance.test.ts`、`properties/observable-equivalence.test.ts`、`reconstruction/real-corpus.test.ts`、`optimization/perf-benchmark.test.ts`、`improvement-p0c-agent-text.test.ts`。
- **本体与文档**：`ontology/facts/cj-facts.ttl` 刷新核心、分析、引擎、恢复、V&V、性能、语料与 CI 事实及证据绑定；上述规格文档、运行手册、历史残余与 `.github/GITHUB.md` 同步。

#### 原子提交地图（第四轮）

| 领域 | 提交单元 |
| --- | --- |
| 核心原语 | 全局原型精度 / 解构覆盖 / `.apply` 作用域 / 错误 cause 脱敏 + 回归 |
| 分析 IR | for-in/of 顺序 / export 区域 / 目标顺序 / 迭代失效 / 覆盖校验 + 回归与 LOC 基线 |
| 分析 taint 与抽象/符号/动态 | 短路与导出类 / for-of 绑定 / 完整性 / 畸形裁决 / probe 槽位 + 回归 |
| 引擎运行时与 shim | 内建捕获 / QuickJS own-key / 计时器与快照 / 协议加固 + 回归 |
| 引擎探针与证明义务 | 归一化差异 / 自有描述符快照 / outcome 与 droppedLogs + 回归 |
| 恢复模型与变换 | module/反射别名 / 写入闭包 / 隐藏 accessor / 常量传播 / 循环 var + 回归 |
| V&V 与测试辅助 | confirm/accept/statistical/扫描根 / observer / real-corpus / perf / agent-text + 回归 |
| CD 与 CI 契约 | CD 独立 assert-stage / ACCEPTED / baseline-rationale `--no-renames` + 契约测试 |
| 本体与文档 | 事实证据刷新 / 规格与运行手册 / 残余 / CHANGELOG 金字塔 |

### 并行精修批次（2026-12-20，第三轮：26 项失败关闭修正）

**本批在不改变公开 API、CLI 默认输出与变换默认开关的前提下，针对独立审计发现的求值顺序、截断归因、恢复守卫、V&V 证据链与可信 CI setup 缺口实施 26 项修复；每项均按失败关闭处理并附带接受 / 拒绝回归，同步刷新本体事实、规格文档与残余登记。**

```text
交付目标：把求值顺序、运行时截断、恢复契约、证据链与可信 CI 边界的隐含假设改为可审查、可回滚的失败关闭不变量
│
├── 1. 语义与观测    analysis IR 强转边界 op / lowering 求值顺序 / 迭代关闭捕获失效 / 模式键收集 · taint 接收者与计算键内向外
│                    engine QuickJS interrupt 硬截断 / 控制台协议字面量 / typed-array 字符串与 bigint 预算 / proof 定义完整性
├── 2. 变换与守卫    restore 逐绑定解构来源 / 别名反射读取 / 动态方法导出保守化 / 可观测性先解析目标 / Symbol 白名单
└── 3. 门禁与证据    V&V 超时与截断不可比较 / accept 阶段信封与需求集校验 / 缺失根失败关闭 / property lane 拒绝等价变换
                    CI setup 路径解析 / candidate 可信 base setup 隔离 / release tag 顺序 / 证据脚本强制六阶段完整链
```

**一句话结论：** 26 项修正覆盖分析 IR 与 taint、引擎运行时与序列化、恢复契约与可观测性、V&V 验证 / 裁决 / 扫描根、property 变换判别以及 CI 工作流与证据脚本；本地 270 个测试文件 / 5,282 个测试通过（新增 43 个用例，未新增测试文件），`tsc -b`、oxlint、oxfmt、本体验证与 14 条 ASK 不变量通过；固定 `docs/historical-residuals.md` 中两项已修复残余，并登记 CD 阶段状态复核与 `describeValue` 预算记账口径两项新残余。

#### 升级影响

- **无公开 API 迁移。** `api.json`、CLI 默认模式与变换默认开关不变；`@cj/*` 私有包保持 internal/experimental。
- **分析 IR 与 taint 更保守。** 计算键与未标记模板插值在 lowering 中显式插入 `jsir.coercion_boundary` 并纳入 `MAY_THROW`，不再把强转推迟到父 op 转移；变量声明初始化先于标识符、解构赋值右侧先于左侧、`assignment_pattern_ref` 右侧先于左侧；标记模板插值不再被错误当作裸插值强转；`for-in` / `for-of` 异常或跳转离开且可能执行钩子时使捕获失效；taint 的成员链与键写入按接收者先于计算键、内层到外层真正求值顺序展开。
- **运行时与证明义务更严格。** QuickJS 在 `interrupted` 状态下 settle 不再记录异步错误，而是以 `settleTruncated` 硬截断，`asyncOnlyTruncated` 同步排除中断；`dump` 控制台级别字面量纳入协议白名单并复用共享 `safeAdd` / `safeMultiply`；typed-array 数字 / bigint 字符串项先计入 decode 字符预算，bigint 项拒绝超过 20 字符、超出 64 位范围或不能精确表示的值；不完整 probe 定义（缺少 `description` / `check`）改报 `probe-set-hash-mismatch` 而非跳过哈希校验，畸形 subject 被拒绝。
- **恢复契约与可观测性更保守。** 解构声明 / 赋值按每个绑定推导来源（对象键、数组下标、默认 / rest、未知通配），别名感知反射读取归类；`eval` / `Function` 检测与 `Reflect.get` / `getOwnPropertyDescriptor(s)` 读取按别名识别，动态 / eval / Function 读取计 `dynamicRead`，静态匹配计 `hostObserved`，动态导出方法名保守标记为 exported / host-observed；动态计算键访问先解析目标再推送全部 accessor key；任意未知 `Symbol.foo` 视为潜在 `then`，仅已知 well-known Symbol 属性走白名单。
- **V&V 证据链与扫描更严格。** 差分与预期分歧结果带 `timedOut` 或 `truncated` 时不再计入可比较匹配，改计 `semantic.inconclusive` 并以 `comparison-timeout` / `comparison-truncated` 失败关闭；accept 阶段校验所有必需证据信封、链步骤必须精确等于五个必需阶段及顺序、test / evaluate / confirm 计数形状、需求 ID 精确集合与总数一致；配置的扫描根缺失时 `collectFiles` / `collectSourceFiles` / `collectProductionFiles` 抛出 `MissingRootsError` 并由检查输出 `check-root-missing`；property lane 校验输出与变换语义，拒绝恒等 / 仅格式变化的伪变换。
- **CI 可信边界更严格。** `setup-environment` 使用 `github.action_path` 相对路径安装 open-ontologies，兼容普通、`.trusted` 与 `.trusted-candidate-setup` 三种检出；`vv-candidate` 先以可信 base 检出运行 base setup（使用真实 `GITHUB_*` 命令文件），校验 HEAD / 干净 / `ls-files` / exclude / 常规文件后再移除 base 检出并构建候选；release 先解析并校验 tag 再 setup；`verify-evidence-run.mjs` 要求 manifest 按序声明全部六阶段、所有声明 / 必需 artifact 存在且完整链在两种模式下均成立。

#### 交付证据（2026-12-20，第三轮）

| 门禁 | 结果 |
| --- | --- |
| 检查与类型 | `tsc -b --pretty false`、oxlint、oxfmt 通过；发布 bundle 构建通过 |
| 完整测试 | 270 个测试文件 / 5,282 个测试通过（5,239 → 5,282，新增用例均位于既有测试文件） |
| 本体 | `open-ontologies` 合并图 validate / lint / SHACL 与 14 条 ASK 不变量通过；`ontology-facts.test.ts` 与 `docs-sync.test.ts` 21 个用例通过 |
| 基线 | analysis LOC 47,715 → 47,974（+259，其中 IR 批次 +253、taint +6，`loc-budget.test.ts` 同步）；`test-files.json` 无需新增文件条目；`api.json`、检测基线与 V&V 阈值未变 |
| 文档 | 同步 `program-analysis` / `analysis-ir` / `engine-verification` / `restore-spec` / `verification-validation` / `vv-runbook` / `status-registry` / `historical-residuals` 与 `.github/GITHUB.md`；移除两项已修复残余并登记两项新残余 |
| Hosted 验证 | 推送 `main` 后 CI（含可信六阶段 V&V 与 Node 22.18.0 / 24.11.0 / 24 / 26 矩阵）run `50542960357` 成功（13m05s）；CodeQL run `50542960314` 成功；CD run `50544251191` 成功；完整真实语料 heavy 基准本地未运行 |

#### 变更详情

- **分析 IR**：`packages/analysis/src/ir-ops.ts` 新增无结果的 `jsir.coercion_boundary` 布局（`produces: false`）；`ir-lower.ts` 在计算键与未标记模板插值后发射该 op，修正 `variable_declarator` / 解构赋值 / `assignment_pattern_ref` 操作数顺序并排除标记模板 quasi；`ir-cfg.ts` 将新 op 纳入 `MAY_THROW`；`ir-dataflow.ts` 增加 `coercionBoundaryTransfer`、按右操作数原始类型条件化 `iterationBoundaryTransfer`、在可执行钩子的 `for-in` / `for-of` 非正常离开时经 `iterationAncestors` 使捕获失效，并将模式键收集限定为 `object_property_ref` / `rest_element_ref`。
- **分析 taint**：`packages/analysis/src/taint-flow.ts` 的 `evaluateTargetEffects` 先求值接收者对象再求值计算键；`evaluateMemberChainSideEffects` 收集计算键并按内层到外层展开。
- **引擎运行时与序列化**：`packages/engine/src/runtime/quickjs.ts` 的 `settleQuickJS` 捕获 `interrupted` 置 `settleTruncated` 且不记录异步错误，三处 `asyncOnlyTruncated` 排除中断；`dump.ts` 扩展 `PROTOCOL_LITERALS` 并复用共享算术 helper；`serialize-limits.ts` 导出带说明的 `safeAdd` / `safeMultiply`；`serialize.ts` 对数字 / bigint typed array 字符串项先消费 decode 预算，bigint 项执行长度、范围与精度校验。
- **引擎证明义务**：`packages/engine/src/verify/proof-obligations.ts` 对缺失 `description` / `check` 的 probe 定义改报 `probe-set-hash-mismatch`，并以 `isValidSubject` / `validatedSubjects` 拒绝畸形 subject。
- **恢复模型与异步**：`packages/restore/src/model/contract-targets.ts` 实现逐绑定解构来源推导与别名感知反射读取分类，承接 `hasDanglingReference` / `targetIdentifiers`；`contract.ts` 实现别名感知 `eval` / `Function` 与反射读取分类、动态导出方法名保守标记；`reduction-observability.ts` 先解析目标再处理动态键；`async/thenable-keys.ts` 引入 `WELL_KNOWN_SYMBOL_PROPERTIES` 白名单。
- **V&V 阶段与扫描**：`vv/stages/verify.ts` 将超时 / 截断排除出可比性并失败关闭；`vv/stages/accept.ts` 校验全部必需证据信封、精确五阶段链、计数形状与需求 ID 集合；`vv/stages/confirm.ts` 导出共享需求集合辅助；`vv/harness/files.ts` 以 `MissingRootsError` 拒绝缺失配置根，`vv/checks/*.ts` 输出 `check-root-missing`；`vv/test-lanes/property.ts` 导出可注入 `verifyPropertyOutput`，拒绝恒等 / 仅格式变换并校验折叠字面量 / 运算符形式。
- **CI 与证据脚本**：`.github/actions/setup-environment/action.yml` 修正 open-ontologies 脚本路径；`.github/workflows/reusable-ci.yml` 的 `vv-candidate` 以可信 base 检出运行 setup 并校验工作树后移除；`.github/workflows/release.yml` 调整 tag 解析顺序；`.github/scripts/verify-evidence-run.mjs` 强制六阶段按序声明与完整 artifact 链。
- **测试与文档**：新增 / 强化 `refine-*`、`vv.test.ts`、`vv/hardening.test.ts`、`ci-workflow-contract.test.ts`、`improvement-p0b-provenance.test.ts`、`engine/*`、`analysis/*` 接受与拒绝用例；上述规格文档、状态注册表、历史残余与 `ontology/facts/cj-facts.ttl` 同步。

#### 原子提交地图（第三轮）

| 领域 | 提交单元 |
| --- | --- |
| 分析 IR | 强转边界 op / lowering 顺序 / CFG 与数据流 / 迭代关闭失效 / 模式键收集 / IR 测试与 LOC 基线 |
| 分析 taint | 接收者先于计算键 / 成员链内向外求值 + taint 回归 |
| 引擎运行时与证明 | QuickJS interrupt 截断 / 控制台协议白名单 / typed-array 预算与 bigint / probe 定义完整性与 subject 校验 + 回归 |
| 恢复守卫 | 逐绑定解构来源 / 别名反射与动态导出 / 可观测性动态键 / well-known Symbol 白名单 + 回归 |
| V&V 门禁 | 超时与截断不可比较 / accept 链与需求集合 / 缺失根失败关闭 / property 变换判别 + 回归 |
| CI 与脚本 | setup 路径解析 / candidate 可信 base setup / release 顺序 / 六阶段证据完整链 + 契约测试 |
| 本体事实 | 分析 / 引擎 / 恢复 / V&V / CI 事实证据刷新 |
| 文档 | CHANGELOG 金字塔条目 / 规格与运行手册 / 状态注册表 / 历史残余 |

### 并行精修批次（2026-12-20，第二轮：22 项失败关闭修正）

**本批在不改变公开 API、CLI 默认输出与变换默认开关的前提下，针对独立审计发现的静默放行与语义缺口实施 22 项修复；每项均按失败关闭处理并附带接受 / 拒绝回归，同时刷新本体事实与文档。**

```text
交付目标：把分析推论、运行时观测、恢复守卫与 V&V 门禁的静默放行改为可审查、可回滚的失败关闭边界
│
├── 1. 语义与观测    analysis provenance 完整性 / typeof 极性 / symbol-unknown 强转 / 无 test for 循环 CFG
│                    engine promiseHooks 归因 / settleMicrotasks 预算 / 协议字符串截断 / BigInt 数组无损
├── 2. 变换与守卫    core 解构 spread 通配 · restore 全局别名契约 / 动态 thenable / 静态计算键可观测性 / dynamicConstants 覆盖审计
└── 3. 门禁与事实    ontology 结果显式校验 · output-lint 诊断与退出码 · tier lane 集合 · coverage 原型键 · 超时不可比较
                    本体 INV-7 24 条 resolution reason · CI SIGPIPE 与锁回收竞态 · golden / LOC / 文档同步
```

**一句话结论：** 22 项修正覆盖分析、引擎、核心原语、恢复、验证门禁、CI / 脚本与本体；本地 270 个测试文件 / 5,239 个测试通过（新增 54 个用例，全部追加到既有测试文件），`tsc -b`、oxlint、oxfmt、本体验证与 14 条 ASK 不变量通过；`docs/analysis-ir-design.md` / `docs/analysis-ir-development-plan.md` 补充金字塔摘要，并修正旧条目中 SPARQL 不变量计数（14 条 ASK）与 `AGENTS.md` 链接。

#### 升级影响

- **无公开 API 迁移。** `api.json`、CLI 默认模式与变换默认开关不变；`@cj/*` 私有包保持 internal/experimental。
- **分析报告更保守。** `runProvenance` 只有调用方 `complete=true` 且合并 `state=complete` 才报告完整；`typeof x !== "y"` 不再被误记为正向 `typeof` 约束；`symbol` / `unknown` 强转记 `implicit-effect`，`function f(a) { return a + 1; }` 的 golden 报告相应变为 `degraded` / `complete=false`；无 `test` 的 `for` 循环不再重跑 `init` 或把循环内更新误证明为常量（`let x=0; for (let i=0;;i++){if(i>=2)break;x=i;} x;` 不再得到常量 `0`）。
- **运行时观测更严格且一致。** VM 用 `v8.promiseHooks` 跟踪 guest Promise 身份，剥离原型链的 guest 拒绝仍记入 `asyncError`，宿主拒绝继续重抛，且不向 Promise 注入 `async_hooks` 内部 symbol；QuickJS `settleMicrotasks` 作为真实作业预算，超限只置 `truncated`；所有序列化协议字符串按 `maxStringLength` 截断，超大 bigint 失败关闭为 `<bigint>`；BigInt64Array / BigUint64Array 改为无损十进制字符串编码，旧的无标记数值节点被拒绝。
- **恢复改写更保守。** 经 `const g = globalThis` / `const O = globalThis.Object` 等别名的动态读 / `defineProperty` / 全局成员写按失败关闭标记；动态计算键的 thenable 定义与写入被拒绝（静态已知 `Symbol` 键除外）；`Object["defineProperty"]` / `obj[\`x\`]`/`obj[0]` 等静态计算键的隐藏 accessor 被纳入不可观测写入闭包；`cleanBundle`对`dynamicConstants`请求记录`audit.clean.overrides`。核心解构对前置 spread 或非字面量 RHS 返回通配 `*`。
- **V&V 与 CI 更严格。** `check/ontology` 要求 validate / lint / SHACL 结果显式 well-formed；output-lint 校验诊断 / labels 形状并核对 oxlint 退出码与诊断数量一致；tier 报告 lane 集合必须与 tier 定义精确相等；覆盖率报告拒绝 `__proto__` / `constructor` / `prototype` 键；时间型差分结果（`timedOut`）不再计为匹配；可信 harness 先把 `git ls-files -v` 物化到临时文件再检查，避免 `pipefail` + SIGPIPE 失败开放；构建 / 清理脚本改用 hardlink 快照与独占 claim 修复陈旧锁回收竞态。本体 INV-7 纠正并补全为 24 条 resolution reason（22 unresolved + 2 dynamic）。

#### 交付证据（2026-12-20，第二轮）

| 门禁 | 结果 |
| --- | --- |
| 检查与类型 | `tsc -b --pretty false`、oxlint、oxfmt 通过 |
| 完整测试 | 270 个测试文件 / 5,239 个测试通过（5,185 → 5,239，新增用例均位于既有测试文件） |
| 本体 | `open-ontologies` 合并图 validate / lint / SHACL 与 14 条 ASK 不变量通过；`ontology-facts.test.ts` 新增 resolution reason 反向核对 |
| 基线 | analysis LOC 47,714 → 47,715（+1，`loc-budget.test.ts` 同步）；`analyze-golden.json` 单条用例随保守符号语义更新；`test-files.json` 无需新增文件条目；`api.json`、检测基线与 V&V 阈值未变 |
| 文档 | 同步 `program-analysis` / `analysis-ir` / `engine-verification` / `restore-spec` / `clean-spec` / `verification-validation` / `historical-residuals` 与两个 IR 文档金字塔摘要；记录 IR 强转求值顺序与 Candidate V&V `GITHUB_*` 两项残余 |
| Hosted 验证 | 推送 `main` 后 CI（含可信六阶段 V&V）run `50536127514` 成功（8m59s）；CodeQL run `50536127509` 成功；CD run `50537042883` 成功；完整真实语料 heavy 基准本地未运行 |

#### 变更详情

- **分析层**：`packages/analysis/src/provenance.ts` 的 `runProvenance` 同时要求调用方 complete 与合并 state complete；`symbolic.ts` 仅在 equality 极性生成 `typeof` 约束并新增 `isEqualityKind`；`symbolic-shared.ts` 的 `mayRunUserCodeOnCoercion` 对 `symbol` / `unknown` 保守返回 true；`ir-cfg.ts` 修复无 `test` 的 `for` 循环回边、continue 目标与无条件出口边；测试与 golden / LOC 基线同步。
- **引擎运行时**：`packages/engine/src/runtime/vm.ts` 用 `v8.promiseHooks.createHook` 在 guest 入口跟踪 Promise → sink，移除 `async_hooks` 依赖与 symbol 泄漏；`quickjs.ts` 的 `settleQuickJS` 调用 `executePendingJobs(budget)` 并据剩余作业置 `settleTruncated`。
- **引擎序列化**：`packages/engine/src/shim/prelude-serializer.ts`、`runtime/serialize.ts`、`runtime/dump.ts` 对所有协议字段做 `maxStringLength` 截断并保留 truncated 标记；bigint typed array 使用显式 `itemType:"bigint"` 与 64 位范围校验；`dump.ts` 仅放行引擎固定协议字段名与字面量；为满足 1,300 行硬门禁将 limits / describe 与 thenable 键检测拆至 `serialize-limits.ts`、`serialize-describe.ts` 与 `async/thenable-keys.ts`。
- **核心原语**：`packages/core/src/utils/globals-alias-values.ts` 的数组解构解析在目标前 / 目标位置出现 spread 或 RHS 非静态数组字面量时返回 `UNKNOWN_VALUE_NODE`，稳定数组绑定按只读稳定性解析。
- **恢复模型 / 可观测性 / 异步**：`contract-targets.ts` 增加别名感知全局对象与接收者解析；`async/{ast,promise-safety}.ts` 将动态计算键视为潜在 thenable（保留静态 Symbol 键）；`reduction-observability.ts` 统一静态键辅助覆盖计算内建调用与模板 / 数字键；`clean.ts` 在 `audit.clean.overrides` 记录 `dynamicConstants`。
- **V&V 门禁**：`vv/checks/ontology.ts` 显式校验 validate / lint / SHACL 结果；`restore/output-lint.ts` 与 `vv/{checks,harness}/output-lint.ts` 校验诊断形状与退出状态；`vv/test-lanes/tiers.ts` 校验 lane 集合精确相等；`vv/test-lanes/coverage.ts` 拒绝原型键；`vv/test-lanes/helpers.ts` 与 `vv/validate/rebuild.ts` 将超时排除出可比较结果。
- **CI / 脚本 / 本体**：`reusable-ci.yml` 物化 `ls-files` 后检查；`scripts/{bundle-cj,clean-cj-dist}.mjs` 以 hardlink + reclaim claim 取代会覆盖新锁的 rename 回收；`ontology/facts/cj-facts.ttl` 与 `cj-invariants.sparql` 补齐 6 条缺失 resolution reason（总 24 条）、修正 R1–R9 与 LOC 引用并绑定本轮证据；`ontology-facts.test.ts` 增加源码 → 事实反向核对。
- **文档与测试**：上述 7 份规格 / 残余文档与 CHANGELOG 同步；`docs/analysis-ir-design.md` / `docs/analysis-ir-development-plan.md` 增加金字塔摘要；`refine-*`、`engine/runtime-boundary-guards.test.ts`、`engine/probe` 相关回归与 `vv/improvement-p1d-test-assets.test.ts` 增加 54 个接受 / 拒绝用例。

#### 原子提交地图

| 领域 | 提交单元 |
| --- | --- |
| 分析语义 | provenance 完整性 / typeof 极性 / 强转保守化 / 无 test for 循环 CFG + golden / LOC 基线 |
| 引擎运行时 | `v8.promiseHooks` guest Promise 归因 + QuickJS `settleMicrotasks` 作业预算 |
| 引擎序列化 | 协议字符串有界截断 + BigInt64Array / BigUint64Array 无损编码与严格解码 |
| 核心原语 | 数组解构 spread / 非字面量 RHS 通配失败关闭 |
| 恢复守卫 | 全局别名契约 / 动态 thenable / 静态计算键可观测性 / `dynamicConstants` 覆盖审计 |
| V&V 门禁 | ontology 结果校验 / output-lint 诊断与退出码 / tier lane 集合 / coverage 原型键 / 超时不可比较 |
| CI 与脚本 | 可信 `ls-files` 物化 + 构建 / 清理锁回收竞态修复 |
| 本体与文档 | INV-7 24 条 reason 与事实证据、规格 / 金字塔 / CHANGELOG / 残余同步 |
| 代码质量拆分 | 序列化 limits / describe 与 async thenable 键检测拆至独立 helper，满足 code-smell 1,300 行硬上限 |

### 并行精修批次（2026-12-20，14 个工作包）

**本批在不改变公开 API、CLI 默认输出与变换默认开关的前提下，对核心原语、引擎运行时、分析、恢复、CLI、V&V 门禁、测试与本体证据做一轮并行精修；所有收紧均按失败关闭处理并附带接受 / 拒绝回归。本条目记录当前工作树状态，完整六阶段 V&V 验收与 hosted CI 尚未运行。**

```text
交付目标：把核心原语、运行时观测、分析推论、恢复变换与 V&V 门禁收紧为可审查、可回滚的失败关闭边界
│
├── 1. 语义与观测    core taint / 别名 / 读取稳定性 · engine VM / QuickJS / shim / 探针 · analysis provenance / CFG / IR / 动态证据
├── 2. 变换与拒绝    restore 契约 / 可观测性 / 异步 / 类 / inline / 打包 / ES6 / TS helper 守卫全面收紧
└── 3. 证据与门禁    CLI 错误分类与 prescan · V&V 裁决 / 覆盖率 / 清单 / 引擎 / 重建门禁 · 13 个 refine 测试套件 · 本体 INV-15
```

**一句话结论：** 14 个工作包在本工作树完成精修并新增 13 个 `refine-*` 测试套件（153 个用例）；本地验证与本体检查通过，完整六阶段验收与托管环境验证仍待执行。规范与残余缺口见[验证与验证规范](docs/verification-validation.md)与[历史残余](docs/historical-residuals.md)。

#### 升级影响

- **无公开 API 迁移。** `cj` 公开 API 与 `api.json` 基线不变，CLI 默认模式与变换默认开关不变；私有 `@cj/*` 包保持 internal/experimental。
- **改写与推论更保守。** restore 对可变 / 动态 / 未知输入拒绝变换（可变 `.apply` / spread 数组、顶层 `this`、`var arguments`、顶层 `for await` / `await using`、模板字面量键、`globalThis` 成员写等）；分析层将空 / 冲突哈希与未绑定动态观察降级为未绑定，不再据此产生 taint / dynamic-only / concolic 结论。升级后若发现改写减少，先检查对应拒绝裁决与 `source-hash-mismatch` 限制。
- **CLI 与错误契约更精确。** `--version` 与 `--help` 同时出现按 usage 错误拒绝；输入路径含 “UTF-8” 的读取失败不再误分类为解码失败；分离式选项值遵循同一规则（dash 开头的下一 token 视为选项，字面 `-` 除外）；证据读取 / 非 UTF-8 / 形状错误分类为 `CJ_CLI_EVIDENCE_READ` / `CJ_CLI_EVIDENCE_INVALID`；schema 版本类型错误返回 `CJ_SCHEMA_VERSION_INVALID`。
- **运行时截断与探针更严格。** VM 遵守调用方 `environmentSource` 并在抛出路径也排空日志；被单错误 API 丢弃的异步错误保留截断信号；仅当日志长度达到 `maxStringLength` 且以省略号结尾才判截断；畸形 / 敌对探针 outcome 失败关闭；计时器 `advance()` 受 `maxTimerCallbacks` 约束。
- **V&V 门禁更严格。** 裁决 span 必须同时为 `null` 或有序非负整数（`end >= start`），非对称 / 负值 / 倒置 / 非整数失败关闭且不参与 anchor 重算；覆盖率、测试清单、引擎 proof-obligation 元数据与重建契约拒绝畸形、重复与伪造输入。该 span 修复已记入历史残余，尚未完成定向变异与完整六阶段验收。
- **本地验证边界。** 本批仅完成本地测试、构建与本体检查；完整六阶段 `vv all`、hosted CI / CD / Node 矩阵与完整真实语料 heavy 基准未运行。

#### 交付证据（2026-12-20）

| 门禁 | 结果 |
| --- | --- |
| 检查与类型 | `tsc -b` 与发布 bundle 通过 |
| 完整测试 | 5,185 个测试通过（含 13 个新增 `refine-*` 套件，共 153 个用例） |
| Lint / 格式 | oxlint、oxfmt 通过 |
| 本体 | SHACL 校验与 14 条 ASK SPARQL 不变量通过（含新增 INV-15） |
| 基线 | `test-files.json` 追加 13 个新测试文件下限；analysis LOC 基线 47,573 → 47,714（+141）；`api.json`、V&V 阈值与检测基线未变 |
| 未执行 | 完整六阶段 V&V 验收、hosted CI / CD / Node 矩阵与完整真实语料 heavy 基准 |

#### 变更详情

- **核心共享与错误 / schema 契约**：`packages/core/src/errors.ts` 扩展密钥脱敏以覆盖带引号 / 转义 / scheme 前缀值与 Bearer token，非法 / 非有限资源上限回退默认值，`stableJsonStringify` 对稀疏数组、访问器、循环引用、共享非循环引用与非 JSON 原始值确定性降级且不调用访问器；`packages/core/src/schema-versions.ts` 冻结注册表条目与支持版本数组，类型错误的版本返回 `CJ_SCHEMA_VERSION_INVALID`，非对象文档与读取版本时抛错的敌对 getter 拒绝迁移，未知 kind 先于文档校验报告。
- **核心全局原语**：`packages/core/src/utils/{globals,globals-alias-sources,globals-alias-values,globals-callables}.ts` 补齐 `__defineGetter__` / `__defineSetter__`（含静态数值 / bigint 键）全局 taint、未绑定逻辑赋值（`||=` / `&&=` / `??=`）别名、解构 / `for-in` / `new` / 标签模板读取稳定性；可变或逃逸的 `.apply` / spread 数组绑定失败关闭；赋值表达式 callable 与命名函数表达式自调用点纳入调用解析。
- **引擎运行时**：`packages/engine/src/runtime/{vm,serialize,quickjs}.ts` 与 `packages/engine/src/closed.ts` 遵守调用方 `environmentSource`（bootstrap 抛错失败关闭）、在成功与抛出路径都排空捕获日志、转义字面量字符串键以与 `@symbol:` 命名空间区分、按日志长度与省略号区分合法截断与真实截断并将 interrupt 字样拒绝归类为异步截断、保留被 `takeAsyncError` 丢弃的异步错误截断信号。
- **引擎补环境与探针**：`packages/engine/src/shim/{prelude,prelude-date,prelude-serializer}.ts` 与 `packages/engine/src/shim/installers/core.ts` 修复 `getComputedStyle` / `matchMedia` helper 实参隔离、按 `maxTimerCallbacks` 约束 `advance()`、捕获 timer 内建并仅将已安装包装遮蔽为 native code、提供不触发 guest getter / 改写的描述符安全序列化器、仅 `setFullYear` / `setYear` 可复活无效 Date；`packages/engine/src/verify/runner.ts` 校验全部可选 outcome 字段与 error / asyncError 形状，对畸形或敌对 getter 失败关闭。
- **分析层**：`packages/analysis/src/provenance.ts` 将空 source hash 与缺失哈希的 bound 状态降级为未绑定、冲突哈希合并且记录 `source-hash-mismatch`，`dynamic.ts` 与 `type-system.ts` 将未绑定动态观察隔离出 taint 佐证、dynamic-only finding 与 concolic 路径比较并只接受规范化动态证据投影，`symbolic.ts` / `cpg.ts` 将空哈希视为未绑定 / 不适用；`constraint-helpers.ts` 接受 `±Infinity` 区间端点同时继续拒绝 `NaN` 与倒置区间；`effect-model.ts` 将类与元素 decorator 归类为调用并遍历表达式效果；`ir-cfg.ts` 修复空 `finally` region 的 `break` / `continue` 完成路由；`ir-verify.ts` 校验未降低覆盖记录（未知 / 原型键类型、非字符串或空 reason、已声明 lowered 的覆盖冲突）；`cfa.ts` 接受合法 `callee: null` 边并拒绝畸形非空 callee。
- **恢复模型、可观测性与契约**：`packages/restore/src/clean.ts`、`deobfuscate.ts`、`model/contract.ts`、`reduction-observability.ts` 传递 `localConstants` 选项、在 sandbox fuzz 拒绝时保留 runtimeTrace / fuzz 证据并记录裁决、对未知或非法 candidate span / write position 失败关闭、递归展开 internal binding 的初始化器 / 引用 / 常量改写引用以保护导出与 host-observed 函数可达绑定，并在缺少输入事实时按基础输入契约的声明种类回退或拒绝漂移。
- **恢复变换守卫**：`packages/restore/src/transformer/async/{ast,promise-safety,microtasks,global-aliases}.ts`、`class/{ast,observations}.ts`、`typescript/helpers.ts` 补齐静态模板字面量键、顶层 `this` 全局暴露、解构 / `for-in` / `for-of` 写入目标、顶层模块 `for await` / `await using`、class 严格函数身份观察（逃逸内部函数 `caller` / `arguments` 读取及缺失键 / 动态键 `Reflect.get`）与 TS helper 动态访问拒绝；`expression/{arguments-alias,constant-propagation,fold-hybrid-constants,decoder-safety}.ts` 修正 `var arguments` 不遮蔽隐式映射 arguments 对象（仅参数与词法声明遮蔽）；`syntax/es6/{destructuring,conditional-access,template-literals,shared}.ts` 保留带引号 / 数值解构键并拒绝动态键、将脚本顶层 `var` / `hoisted` 绑定视为宿主外部可观察（顶层 `const` 安全）并统一全局别名风险口径。
- **恢复 inline 与打包**：`packages/restore/src/transformer/reference/table-analysis.ts` 在提供全程序成员写证据时拒绝可被 `globalThis` 改写的脚本全局工厂 / 别名根绑定；新增 `packages/restore/src/transformer/inline/binding-initialization.ts` 按调用图判定提升函数在字面量表初始化前被调用（含 `globalThis.f()`）的顺序；`inline/{apply-inline,simplify-inlined-expression}.ts` 传递成员写证据；`bundler/webpack/{analyze,emit}.ts` 在返回根同时是更早根模块依赖时保留完成值；修正 async / class / webpack / browserify / inline 中过时的“未注册”注释。
- **CLI**：`packages/cj/src/cli/options.ts` 与 `cli.ts` 拒绝 `--version` 与 `--help` 的任意组合；仅精确的 UTF-8 解码错误归类为 `CJ_CLI_INPUT_INVALID`，路径含 “UTF-8” 的读取失败保持 `CJ_CLI_INPUT_READ`；`cli/diagnostics.ts` 镜像解析器的分离式选项值规则，使 `--event-log` 缺值后仍能尊重 `--error-format json` prescan；`cli/evidence.ts` 将读取错误归类为 `CJ_CLI_EVIDENCE_READ`，非 UTF-8 / 形状错误 / 禁用 JSON 键归类为 `CJ_CLI_EVIDENCE_INVALID`，并保留显式不支持版本的 schema 版本错误码。
- **验证与属性测试**：`packages/verification/src/vv/validate/adjudication.ts` 的 `isSpan(start, end)` 强制对称且有序，`spanValid` 门控 anchor 重算；`vv/test-lanes/coverage.ts` 按安全非负整数校验 statement / branch / function 命中、强制 statementMap 完整性与位置范围并改用精确区间并集计算行覆盖；`vv/test-lanes/corpus-floor.ts` 拒绝归一化重复、发现根之外的路径、重复或畸形 Vitest 报告条目；`vv/validate/engine.ts` 精确校验 proof-obligation 元数据与重复报告确定性；`vv/validate/rebuild.ts` 要求 rebuild 契约非空且必需检查项全部为 `pass`；`properties/*` 将拒绝、观测与截断断言改为非真空（显式错误、`truncated=true`、统计与限制一致、生成器保证消息可区分）。新增 13 个 `refine-*.test.ts`（153 个用例）并同步 `test-files.json` 与 analysis LOC 基线 47,573 → 47,714。
- **本体与文档**：`ontology/facts/cj-facts.ttl` 新增 `webpackPass` / `browserifyPass` / `indirectCallPass` / `indirectJumpPass` / `asyncAwaitPass` / `classReconstructionPass` / `typescriptHelpersPass` 与 `adjudicationSpanInvariant` 事实并绑定 refine 测试证据，`ontology/schema/cj-ontology.ttl` 将检测静态检查计数更新为 13，`ontology/shapes/cj-invariants.sparql` 新增 INV-15；同步更新 `docs/clean-spec.md`（R1–R9 与 transformer 子目录）、`docs/engine-verification.md`（PO-1 / PO-5 探针与证据）、`docs/restore-spec.md`（transformer 子目录）、`docs/verification-validation.md`（裁决 span 对称与 order 契约）与 `docs/historical-residuals.md`（isSpan 修复状态与未完成变异 / 完整六阶段验收的残余缺口）。

#### 原子提交地图

> 本条目记录当前工作树状态；提交哈希在工作树提交后生成，以下按领域列出自包含的提交单元，哈希以本批次后续提交记录为准。

| 领域 | 提交单元 |
| --- | --- |
| 核心共享与会话错误 | 密钥脱敏 / 资源上限 / `stableJsonStringify` 与 schema 版本注册表加固 |
| 核心全局原语 | `__defineGetter__` / `__defineSetter__` taint、逻辑赋值别名、apply / spread 读取稳定性、赋值表达式与命名函数表达式 callable |
| 引擎运行时 | VM `environmentSource` / 日志排空、序列化键转义、截断分类与异步错误保留 |
| 引擎补环境与探针 | shim helper / timer 捕获与遮蔽、描述符安全序列化器、Date setter、探针 outcome 校验 |
| 分析层 | provenance 绑定与未绑定隔离、区间端点、decorator 效果、CFG / IR 覆盖、动态证据形状与 CFA 边 |
| 恢复模型与契约 | `localConstants` 传播、可观测性失败关闭、fuzz 证据保留、传递 internal-binding 与声明种类回退 |
| 恢复变换 | async / class / TS helper / `var arguments` / 解构键 / 脚本全局可观察性 |
| 恢复 inline 与打包 | 字面量表成员写拒绝、初始化顺序、webpack 完成值、过时注释 |
| CLI | `--version` / `--help` 互斥、UTF-8 错误分类、诊断 prescan、证据错误码 |
| 验证与属性测试 | 裁决 / 覆盖率 / 清单 / 引擎 / 重建门禁、性质断言与 13 个 refine 套件、基线更新 |
| 本体与文档 | TransformPass / INV-15 事实、规范与残余文档同步 |

### 计划 1 Wave 1 本地实施与验收（2026-12-19；证据 runId `2026-12-18T20-00-06-498Z`）

**本批改进已完成本地实现与定向测试，并通过同一次连续六阶段 V&V 链（ACCEPTED，16/16 criteria）；hosted CI / CD / Node 矩阵、完整真实语料 heavy 基准与覆盖率依赖接线仍未执行，不得视为已在这些环境验证。** 默认 API、CLI 默认输出与变换默认开关保持兼容。

```text
计划 1 Wave 1 结论：本地实施与同一次六阶段验收通过，托管环境与重型基准未验证
│
├── 默认兼容    公开 API、CLI 默认输出与变换默认开关不变
├── 本地验收    同一次连续六阶段链 ACCEPTED（16/16 criteria，runId `2026-12-18T20-00-06-498Z`）
└── 未验证项    hosted CI / CD / Node 矩阵、heavy 真实语料基准、覆盖率依赖与 CI 接线
```

- **P0-A 证据与报告完整性**：`packages/verification/src/vv/evidence.ts` 与 `packages/verification/src/engine/report.ts` 增加严格 SHA-256 / probe / result 校验、独立 `verifyEvidenceDir` / `verifyEngineReport`、envelope / manifest / 跨 worktree / symlink / 并发读取失败关闭、完整 determinism 与精确 differential 集合比较、atomic `O_EXCL` 0600 写入、重跑备份 / 恢复与 `aborted.json`；`executeFreshRun` 写完后执行严格且不降级的验证，`loadArtifacts` 走完整验证，`confirm.chain` 逐项交叉校验 genesis / payload / evidence / chain / 阶段顺序与上游完整性，`--out` 限制在 cwd realpath 内并拒绝任何符号链接祖先，备份目录位于证据目录内；accept 的 `verify.semantic` 成为不可 waiver 的硬条件（非空覆盖、零 empty、零 declared skips）；engine 报告在 determinism 为 pass 时要求存在匹配的 repetition 报告，`groups` 计数与 `proofObligations` 失败状态按失败关闭汇总；未签名 SHA-256 链显式标注一致性检测边界而非真实性。测试：`packages/verification/src/vv/improvement-p0a-evidence.test.ts`、`packages/verification/src/engine/improvement-p0a-report.test.ts`。
- **P0-B CI/CD provenance**：新增共享 `.github/scripts/verify-evidence-run.mjs`、`.github/scripts/fetch-ci-provenance.mjs`、`.github/scripts/verify-ci-provenance.mjs`、`.github/scripts/write-artifact-manifest.mjs`、`.github/scripts/assert-artifact-manifest.mjs` 与 `.github/scripts/install-open-ontologies.sh`；共享证据脚本与 `assert-stage.mjs` 对 manifest 做完整 schema 校验，可信 / 候选 / clean / CD / release 校验均以 `--expected-commit` 绑定提交；provenance 校验要求 `repository` / `head_repository` / `workflow_run.id` 绑定；artifact manifest 校验 repository、toolchain 与 open-ontologies 版本 / 校验和期望值，release 上传 `vv-evidence-release` 证据工件并在 publish job 检出已验证 commit、校验 HEAD 后独立验证 attestation；文档明确同 runner 威胁边界、Node 22.18.0 / 24.11.0 / 24 / 26 矩阵与 `open-ontologies` Linux x86_64 限制 / `OPEN_ONTOLOGIES_BIN` 替代。测试：`packages/verification/src/improvement-p0b-provenance.test.ts`、`packages/verification/src/ci-workflow-contract.test.ts`。未在本地执行 hosted workflow。
- **P0-C 运行时边界**：新增 `packages/engine/src/runtime/boundary.ts`（进程内边界合同、hostile 外部隔离声明校验）、`packages/engine/src/verify/proof-obligations.ts`（PO-1…PO-8 → 全部 64 条探针的固定 ID 与 `PINNED_PROBE_SET_HASH` 映射）、`packages/engine/src/verify/probes/normalize.ts`（真实词法 / 轻量语法规范化，避免 token 碰撞）与 `packages/engine/src/hash.ts` 的不可信哈希 API（拒绝 getter / toJSON / Proxy / 预算超限；仅 opt-in，未接入生产路径）、`SHIM_HOST_IO_CONTRACT` 无宿主 I/O 声明与 `packages/verification/src/agent-text/safety.py` / `packages/verification/src/agent-text/audit.py` 子进程 / 清理 / 有界 git / `O_NOFOLLOW` 独占写入辅助；过滤或自定义诊断运行返回 `proofObligations: null`；verify 探针 / 证明义务不再从 `@cj/engine` 生产根门面导出，发布 bundle 增加泄漏守卫；外部隔离声明只是 contract / attestation，不创建沙箱且 `processIsolated` 恒为 false；agent-text 畸形记录按 run 返回结构化失败。`packages/engine/src/README.md` 与 `docs/engine-verification.md` 已同步。测试：`packages/verification/src/engine/improvement-p0c-hash.test.ts`、`packages/verification/src/engine/improvement-p0c-proof-obligations.test.ts`、`packages/verification/src/engine/improvement-p0c-runtime-boundary.test.ts`、`packages/verification/src/improvement-p0c-agent-text.test.ts`、`packages/verification/src/wave7-scripts.test.ts`。
- **P1-D 测试资产**：新增覆盖率证据门禁（`packages/verification/src/vv/test-lanes/coverage.ts`，按关键包 / 分支阈值、要求完整源码清单、结构化校验 `vitest.config.ts` 阈值、缺失或伪造证据失败关闭）、tier 计划与 lane 遥测（`packages/verification/src/vv/test-lanes/tiers.ts`、`packages/verification/src/vv/lanes.ts`，遥测拒绝 NaN / 无穷 / 小数 / 负数；`evaluateP1dReports` 统一门禁入口仅本地存在、尚未接入 CI / `vv`）、seed matrix 与符号链接安全原子失败证据、mutation kill-rate / 周期报告（拒绝含 skipped / pending 的原版运行）、清理 / 并发 / 诊断重试 harness（并发 env override 失败关闭）与生产包 / 真实 CLI smoke。**`@vitest/coverage-v8` devDependency 仍缺失，coverage 配置在依赖添加前不产生证据，CI 接线尚未完成**。测试：`packages/verification/src/vv/improvement-p1d-test-assets.test.ts`、`packages/verification/src/vv/improvement-p1d-production-smoke.test.ts`。
- **P1-E 分析 / restore 语义**：新增 `packages/analysis/src/provenance.ts` 统一 complete / degraded / contradictory 状态与层 provenance，`CALL_REASON_CODES`、`JUMP_REASONS` / `JUMP_CODES` 结构化拒绝码，`REDUCTION_EFFECT_MATRIX` 与 reduction audit `state` / `verified` / `complete` / attempts 效果分类；degraded / truncated / limited reduction 状态为 `unverified`，`restoreProgram` 按 strict 回退或降级并移除 `verified-reduction` 保证，顶层 audit 暴露 `state` / `complete` / `verified`；未绑定 trace 只有显式且匹配的非空 `sourceHash` 才绑定（AST / File / Program 输入需显式 `options.sourceHash`），伪造的预归一化 trace 由 `crossValidateTrace` 重新计算绑定并拒绝，`dynamic-taint` capability 依赖已绑定 trace，未绑定 dynamic 观察不产生矛盾 findings 或计数；分析库边界校验 dynamic / trace `schemaVersion`；`parseCache` / `metrics` 显式 opt-in（默认关闭，字节级输出 / 审计一致）；analysis LOC 基线 46,428 → 47,573（gate helper 拆分与对抗审查失败关闭修复另增行，行为与哈希不变）。测试：`packages/verification/src/analysis/improvement-p1e-analysis-semantics.test.ts`、`packages/verification/src/restore/improvement-p1e-restore-semantics.test.ts`、`packages/verification/src/analysis/trace.test.ts`、`packages/verification/src/analysis/dynamic.test.ts`。
- **P1-F 公共契约与可观测性**：新增 `packages/core/src/errors.ts`、`packages/core/src/schema-versions.ts`、`packages/core/src/observability.ts` 与 `packages/cj/src/cli/{diagnostics,artifacts,evidence}.ts`；CLI 增加 `--error-format json` 与默认关闭的 `--event-log <file>`，保持既有退出码；`--help` 从不写 event log 并拒绝与 `--event-log` / 路径冲突组合，审计顶层字段白名单包含 `state` / `complete` / `verified`；schema 版本注册表 / 兼容矩阵扩展到 engine 报告 / 失败证据、reconstruction benchmark / real-corpus、performance report、V&V 失败证据 / P1-D bundle / aborted status 等，`loadCorpusFloor` / 刷新路径通过注册表校验 `schemaVersion`；敌对 Proxy / 抛错 getter 在安全序列化解中确定性降级为 `[Unsupported]`；明确 `packages/cj` 2.0.1 稳定 facade 与 `@cj/*` private 0.0.0 internal/experimental 策略；contributor 文档链接与 docs-sync 覆盖修正（`docs/cli.md` 已由集成负责人更新）。测试：`packages/verification/src/improvement-p1f-contracts.test.ts`、`packages/verification/src/improvement-p1f-cli.test.ts`、`packages/verification/src/improvement-p1f-boundary.test.ts`。
- **P2-G 性能实验**：新增 `packages/verification/src/optimization/perf-*.ts` 性能报告 schema / 环境身份 / 缺失值 / 最差项门禁 / 受控复用与 opt-in 能力门禁；校验器按记录、实验与能力重新计算门禁并拒绝不一致的 `pass` 标记，重复运行确定性证据与首轮哈希绑定，显式 opt-in 的拒绝 / 不确定传播到门禁、状态与退出码，超时 / 截断时延迟为 `inconclusive`，真实 LRU 淘汰、实际 parse 计数、共享进程 RSS 归因不可用于成本资格（只有 `isolated-child-process` 可判定）、`--max-old-space-mb` 仅记录、`--mode` 仅为标签、`--timeout-ms` 为事后判定；报告细节写入 `docs/real-bundle-metrics.md` §8；`opFacts`、Cut3 默认启用与 CFG frontier 默认 `not-measured` 且 `defaultEligible: false`；本变更未执行完整 heavy 真实语料基准。测试：`packages/verification/src/optimization/perf-benchmark.test.ts`。
- **P2-H 文档与本体**：新增 / 更新状态登记表（计划 1 回填 `accepted` 与验收 runId `2026-12-18T20-00-06-498Z`）、`docs/vv-runbook.md`、`docs/historical-residuals.md`、`docs/verification-validation.md`、`docs/engine-verification.md`、`docs/improvement-plan-1-adaptive-cook.md` 与本体事实，绑定可解析源码与测试证据。漂移测试覆盖状态表结构 / 计划覆盖 / 逐行 runId 归属 / pending 措辞、文档链接 / `pnpm` 脚本 / `cj` 示例 / 仓库路径，以及本体 sourceFile 与 evidence 路径、导出名、原因码 / 状态值 / 效果 id / 校验码、对象引用、CLI flag、npm script、modulePath、wired lane 与默认命令；测试标题或任意符号名漂移尚未单独实现，不在覆盖声明内。证据：`packages/verification/src/ontology-facts.test.ts`、`packages/verification/src/docs-sync.test.ts`、`packages/verification/src/improvement-p2h-docs.test.ts`。
- **本地验收与基线**：257 个测试文件 / 5032 测试通过，`engine:verify` 通过，`vv detect` 13/13 lanes / drift 0，六阶段 `vv all` ACCEPTED（16/16 criteria，runId `2026-12-18T20-00-06-498Z`）。基线变化：`test-files.json` 追加 16 个新增测试文件下限；`analysis/loc-budget.test.ts` 46,428 → 47,573；`detection.json` 仅更新 `generatedAt`/`configHash`/`corpusHash`（case 输出哈希未变，`decode-strings/base64-heuristic` 标为预期分歧、`module/source-type` 标为 syntax 非语义 case）；`api.json`、阈值与 waiver 未变。

### 本批次结论（2026-12-18，语义可靠性与验证改进集成）

```text
目标
把“生成候选—观测运行时—绑定证据—CI 验收”四层边界收紧为可执行不变量。
│
├── P0 正确性      方法简写身份安全 · VM / QuickJS 句柄归属 · Promise 拒绝归因 · 工作树摘要文件类型
├── P1 分析门禁    约束收集完整性 · CLI 写入完成协议 · 双验证器 CI · 唯一默认模式 · 基线理由检查
└── P2 可验证性   性质测试与反例重放 · 测试清单完整性 · 定向变异 harness · 集成验收
```

**一句话结论：** 本轮 12 个工作包均已实现并通过全量门禁；语义修复、证据扩展与负向测试在同一次变更中交付，未降低阈值或扩大豁免。详细对照见[改进计划](docs/improvement-plan.md)与[验收记录](docs/improvement-acceptance.md)。

#### 升级影响

- **无迁移要求。** 发布包公开 `cj` API、CLI 默认模式与变换默认开关不变；V&V 配置阈值、`api.json` 与 `detection.json` 基线未改变。
- **改写更保守。** 方法简写拒绝可调用成员赋值、别名、未知返回值与 getter 可调用返回；证据不足时保留原结构，并记录 `identity-escape`。
- **自定义 writer 需声明完成协议。** `CliOutput.completion` 支持 `sync` / `promise` / `callback`；同步 rest 参数 writer 应声明 `sync`，避免依赖返回布尔值猜测回调。
- **证据摘要升级为 `cj-worktree-v2`。** 工作树条目显式记录文件类型，旧版或混合链证据在预检阶段失败关闭，不静默改写。
- **分析推论更严格。** 约束收集截断时停止生成全局 deductions；完整输入下既有恒值、类型与范围推论保持不变。
- **CI 门禁更严格。** PR / merge_group 同时运行 Trusted V&V 与 Candidate V&V 两条路径；测试清单必须与 Vitest 发现集合一致，基线 / 阈值变更必须有 PR 描述理由。

#### 交付证据（2026-12-18）

| 门禁 | 结果 |
| --- | --- |
| 检查与类型 | `pnpm check`、`pnpm typecheck` 与定向回归通过 |
| 完整测试 | 241 个测试文件 / 4798 个测试通过 |
| V&V 六阶段 | **ACCEPTED**（6/6 阶段）；本地证据目录 `.vv/reports/2026-12-18T06-18-12-141Z/` 不纳入版本控制 |
| 性质与变异 | 性质测试覆盖六类语义性质；6/6 定向非等价变异被对应回归用例识别 |
| 测试清单 | `test-files.json` 由 98 条扩充至 241 条，保留原有下限并补充既有文件与新增测试 |

#### 变更详情

- **恢复与语义边界**：`shorthand-properties.ts` 只放行可静态证明的不可调用原始值写入；函数、别名、条件结果、未知值与 getter 可调用返回一律拒绝。保留构造性、原型、`super`、spread 与逃逸检查，并以默认 `restoreProgram` 与封闭运行时差分验证行为一致。
- **引擎与运行时**：VM / QuickJS 会话以私有 `WeakSet` 绑定捕获句柄归属，校验存活与实例后调用；QuickJS Promise 拒绝按句柄身份关联与清理，支持待处理队列、租约释放与失败关闭；异步状态辅助拆入 `packages/engine/src/runtime/quickjs-async.ts`，行为保持不变。
- **分析与 CLI**：约束收集截断时不再生成全局 deductions（保留观察、矛盾、统计与 limitations）；CLI 写入层拆至 `packages/cj/src/cli/write-completion.ts`，自定义 writer 可显式声明 `completion`，同步抛错、Promise 拒绝与延迟 EPIPE 均返回失败且不发布成功审计。
- **V&V 证据与门禁**：工作树摘要绑定文件类型并校验版本链；预检与 `assert-stage.mjs` 重算证据摘要，失败时同步 traceability；Agent worktree 在文档 / 本体扫描与 V&V harness 中被安全跳过；`.github/` 可作为事实证据路径；默认报告目录名与 manifest `runId` 复用同一时间戳，测试夹具隔离 `CJ_VV_TRUSTED_BASELINE` 以保持可信 / 候选模式断言确定。
- **CI 双路径**：`reusable-ci.yml` 拆分为 `vv-trusted`（base 裁判覆盖、候选业务源码与测试受测）、`vv-candidate`（候选原样构建与真实 CLI 入口）与独立 `vv-candidate-verify`（clean runner 核验证据）；gate 始终运行并显式失败。基线理由脚本丢弃未闭合 HTML 注释并接受 `<!-->` / `<!--->` / `--!>` 闭合，防止理由豁免被绕过。
- **本体与测试设施**：新增 `INV-14` 全图恰一默认命令；事实契约测试绑定 `DEFAULT_MODE` 与选项注册表；新增性质测试基础设施（固定种子、缩减、反例重放与报告）、测试清单双向核对及定向变异 harness。
- **文档与验收**：新增改进计划与验收记录；同步更新 CLI、引擎验证、洞察、重建范围、V&V 规范、组织文档与本体事实；根文档统一为“结论先行 + 金字塔结构”。

#### 原子提交地图（32 个提交）

| 领域 | 提交 |
| --- | --- |
| 引擎 / QuickJS | `b189d24`、`1cc3cea`、`9a06a32`、`144009e`、`9855c98` |
| 恢复 / 方法简写 | `7ad92fd`、`ca07041` |
| 分析与 CLI | `a597551`、`1d7d14f`、`9d9afe9` |
| V&V 证据 / 工作树摘要 | `b4c605b`、`b325c99`、`82c168e`、`b44c561`、`f399861`、`16a9296`、`36c7df4`、`abe5119` |
| CI 双路径与理由守卫 | `2c4c2bd`、`979976a`、`c39aaf4`、`fe0a345`、`305ecae`、`8b49e4c`、`be3ddfc` |
| 本体 / 性质 / 变异 / 验收 | `d475178`、`10ce7ea`、`318748f`、`2213586`、`999d377`、`08e3db4`、`ce17e02` |

### 上一批次结论（2026-12-18，基准 06aa96d）

**默认 API 和 CLI 用法保持不变。** 本轮收紧了改写条件。升级后若发现改写减少，先检查资源释放和函数命名相关的拒绝记录。若验证失败，再核对输入字节和审计证据是否来自同一次运行。

- **源码身份**：fatal UTF-8 解码保留 BOM，CLI、动态证据与 SHA-256 / source hash 对输入字节保持一致。
- **恢复安全**：`using` / `await using` 资源声明不再进入死绑定或归约候选；序列拆分拒绝会改变匿名函数 / 箭头 / 类 `name` inference 的场景。
- **重建与证据**：静态字面量表只解析稳定、自有且未逃逸的键；adjudication hash 必须由同一次审计的证明载荷重算；阶段 envelope、manifest 顺序、case 绑定和显式 `executed` 测试计数均 fail-closed。
- **维护与验证**：将[函数体归约候选的筛选](packages/restore/src/verified-reduction-candidates.ts)提取到 `collectFunctionCandidate`，保留原有资源检查与尺寸门槛。此前的定向回归覆盖 10 个文件、299 个测试。当前提交的完整验证结果见 [CI](https://github.com/CalderKnox/cj/actions/workflows/ci.yml)。

### 洞察与分析

- 新增可选的分支证据投影：`investigate(..., { insight: { branches: true } })` 将计划内探针与抽象可行性、常量 / 路径剪枝和源码指纹绑定的动态观察对齐；未观察不等于不可达，冲突见 `status`，预算截断见 `limitations`。
- 追溯来源并检验假设：`understanding: true` 在函数内以有界到达定义回溯洞察和分支，区分种子预测（`challenged`）与可信反向观察（`refuted`），不会执行种子，也不改变原有总体裁决。
- 交叉验证和分支报告共用位置匹配逻辑；同一行有多个条件时，不凭行号猜测观察归属。

### 文档

- [README](README.md) 新增按目标组织的文档决策地图：先选择 CLI、分析、改写、交付、贡献或历史回顾入口，再按证据强度核对对应规格与验收记录。
- 统一补齐仓库约定、历史验收报告、重建 / CPG / 能力计划、发布包与 V&V 包 README、贡献者公约的结论先行和阅读顺序；正文内容与运行行为不变。

### 修正与维护

#### V&V 证据与门禁加固（2026-12-17）

- 真实语料：格式化与 lint 跳过第三方 bundle，格式化也跳过生成的基线快照。
- 重建配置：加载时要求 `count`、`seed` 和 `bound` 为正安全整数，默认值、阈值和基线不变。
- V&V 证据：新运行与重跑共用阶段写入逻辑，写入失败不推进链。
- 证据哈希：按初始长度逐项读取数组，不调用实例的 `map`。
- 测试计数：只计明确通过或失败的测试，并核对成功报告的总数与逐文件断言数。
- 评估：紧凑输入为零时体积变化率显示为 `n/a`，不再按 `0%` 给分。
- 测试下限：启动测试前固定总下限与逐文件基线，运行期间的修改不影响本次判定。
- CI 门禁：最新运行缺少目标阶段时直接失败，不从旧运行补齐。

#### 验证下限与 CI 守卫跟进批次（2026-12-17）

本批将 V&V 测试下限校准到当前套件规模，并补齐 CI 证据链与基线理由守卫；不改变发布包公开 `cj` API、CLI 默认值与变换默认开关。

- V&V 门限与基线（`packages/verification/src/vv/config.ts`、`packages/verification/src/vv/config.json`、`packages/verification/src/vv.test.ts`、`ontology/facts/cj-facts.ttl`、`packages/verification/src/vv/baselines/detection.json`）：`test.minTests` 由 2080 提升至 4500（当前套件 226 files / 4559 tests，保留约 1.3% 余量），`vv.test.ts` 的下限断言同步提升至 4400，本体 `cj:minTests` 同步为 4500；`test.timeoutMs` 由 300_000 提升至 600_000（CI 上完整测试运行已接近原 300s 门限）；因 `configHash` 随配置更新，刷新检测基线的 `configHash` / `generatedAt`（case 输出不变）。
- CI 脚本与回归（`.github/scripts/assert-baseline-rationale.mjs`、`.github/scripts/assert-stage.mjs`、`.github/workflows/reusable-ci.yml`、`packages/verification/src/baseline-rationale.test.ts`）：基线 / 阈值理由守卫纳入 `packages/verification/src/analysis/loc-budget.test.ts` 并新增接受 / 拒绝回归；`assert-stage.mjs` 校验 manifest 的 `configHash` / `corpusHash` 必须为 64 位小写十六进制 SHA-256，并按排序键 JSON 规范计算哈希。
- 文档同步：更新 `.github/{PULL_REQUEST_TEMPLATE,GITHUB}.md`、`docs/verification-validation.md`、`packages/verification/README.md` 与 `CHANGELOG.md`；`tsc -b`、oxlint、oxfmt 与完整 Vitest 226 files / 4559 tests 全部通过，GitHub Actions CI 验证 Node floor 与六阶段 V&V gate。

> 本批次按逻辑独立的原子提交拆分，顺序为：V&V 测试下限（config / 下限断言）→ 本体下限事实 → 检测基线元数据刷新 → CI 基线理由守卫 → CI 阶段证据校验加固 → 文档同步 → CHANGELOG；CI 反馈后追加 V&V 测试阶段超时提升（300s → 600s）与检测基线 `configHash` 再次刷新及 CHANGELOG 补记。

#### 并行加固批次（第九轮，2026-12-17）

本批继续不改变发布包公开 `cj` API（`api.json` 基线不变）、CLI 默认值或变换默认开关；所有改动均带现有接受 / 拒绝回归，`analyze-golden.json`、`call-effect-golden.json` 与 V&V 阈值保持不变。

- 核心原语（`packages/core/src/utils/globals.ts` / `globals-alias-sources.ts` / `globals-alias-values.ts` / `globals-callables.ts` / `globals-getter-sources.ts` / `globals-prototypes.ts` 与新拆出的 `globals-getter-patterns.ts` / `globals-callable-syntax.ts` / `globals-prototype-builtins.ts`）：全局对象别名解析补齐解构 / 默认值 / rest / `for-of` 写入目标、spread 数组槽位（嵌套数组展开并对未知位置保留通配）与 `.apply` 未知实参数组（`FunctionCallSite.applyUnknown`），并加入节点级递归环守卫；getter 模式提取拆为共享辅助，未知分支以 `UNKNOWN_VALUE_NODE` 保守合并，逻辑赋值合并左右操作数并直接解析对象 / 数组字面量成员读取；callable 解析补齐参数调用实参与内联函数自身作用域（无法解析时失败关闭为空）；原型别名支持一个绑定的多构造器别名集合、非直接全局成员持有者根、赋值 / 逻辑 / 本地工厂返回持有者与 `isPrototypeHolder`，并将持有者纳入原型实参 / spread taint；内建构造器 / 接收者判定拆至 `globals-prototype-builtins.ts`，callable 语法辅助拆至 `globals-callable-syntax.ts`。
- 引擎运行时 / 补环境 / 探针（`packages/engine/src/closed.ts` / `quickjs-sandbox.ts` / `runtime/{quickjs,quickjs-async,vm,result}.ts` / `shim/installers/{intl,intl-formatters}.ts` / `verify/{runner,probes/{state,intrinsics}}.ts`）：QuickJS 异步错误状态抽至 `runtime/quickjs-async.ts`，错误在多次 outcome 求值间携带、`isHandled=true` 的已处理 rejection 清除先前错误与截断标志、单一有界异步错误标记 `asyncOnlyTruncated`、多个不同异步错误或新增排空错误升级为硬截断；VM 单一未截断异步错误同时标记 `truncated` 与 `asyncOnlyTruncated`；VM 超时判定容忍 watchdog 毫秒计时器提前触发（阈值 `timeoutMs - min(5, timeoutMs * 0.1)` ms），同时保持对未耗尽预算的伪造 timeout code 的拒绝；`closed.ts` 按 `name` / `message` / `code` 去重异步错误信号，仅唯一错误保留 `asyncOnlyTruncated`；`result.ts` bigint 位预算修正为 `ceil(maxStringLength·log2(10))`（上限 65,536），`quickjs-sandbox.ts` 拒绝超限原始 bigint 结果、按实际数值位宽计算缓存字节、将超限 outcome 固定缓存为 `failure("result too large")` 并在淘汰时计入被替换条目；`Intl.DateTimeFormat` 的 `format` / `formatToParts` / `formatRange*` 使用实例解析后的 locale；探针状态控制器（`state.ts` 与新 `probes/intrinsics.ts`）按 `Reflect.ownKeys` 快照 / 恢复内建构造器与原型全部自有属性（含 symbol 键），回读校验 timer / cookie / storage / 窗口 / 全局 / 描述符恢复，`runner.ts` 在恢复失败时产生 `state-restoration-failed` 失败结果并停止后续探针。
- 分析层（`packages/analysis/src/{abstract-interpretation,cross-validate,dynamic,fuzz,probe-plan,symbolic-feasibility,symbolic-shared,symbolic}.ts`）：抽象解释在 CFG 缺失节点时改用入口态继续传播、将可精化分支可行性统一降级为 `both` 并抑制 findings（保留 `missing-node` 与 `complete=false`）；`isFeasible` 对符号约束左右项递归校验（深度 64 与环检测），畸形 / 循环结构返回 `unknown`，`NaN` / `±Infinity` 仍是合法原始常量；符号对象模式与绑定仅读取自有属性（自有 `__proto__` 仍接受）；cross-validation 校验剪枝条目 `pathId` / `visit` 并在可选 `branchFeasibility` / `prunedBranches` 缺省时按空处理；dynamic 校验 symbolic 结果与剪枝条目，probe-plan 限制剪枝原因与可行性枚举并校验约束基本形状，fuzz 将畸形 seed 预测标记为 plan malformed / partial（缺省或 `null` 预测按缺省接受）并传播 `parsed.malformed`；`loc-budget.test.ts` 基线更新为 46,006（本批 +182 行）。
- 恢复 / 模型 / 解码 / 类与异步（`packages/restore/src/model/{contract,contract-targets}.ts`、`transformer/expression/{decoder-check-member,decoder-check-write-target,decoder-safety}.ts`、`transformer/class/strict-guards.ts`、`transformer/async/microtasks.ts`、`runtime-instrument.ts`、`runtime-fuzz.ts`）：`contract.ts` 抽出 `contract-targets.ts`，跟踪可选成员全局目标与重赋值 exports 别名，把未绑定全局对象经 `Object.defineProperty` / `defineProperties`（读取参数索引 1）/ `assign`、`Reflect.set` / `defineProperty`、`__defineGetter__` / `__defineSetter__` 的写入相关内部绑定标记为 `hostObserved`，且赋给本地别名的导出对象不再把别名自身误标为 exported；解码器将未绑定安全全局（含 `Math` / `JSON`）与继承 `Error` 的类纳入函数 / Error 来源，合并声明 / 赋值 / 容器存储来源（解构、嵌套成员链、`for-in/of`、`push` / `unshift` / `splice` / `fill` 与 `Object` / `Reflect` 写入），非函数绑定写入清空来源、未知容器不伪造函数 / Error 来源、调用结果仅继承 Error 构造器来源；写目标新鲜度要求本地根全部重绑定新鲜，原始字面量在数组 / 对象字面量元素内仍视为新鲜并保留顶层原始实参与 `param = arguments` 别名；`decoder-safety.ts` 将类计算键、复合赋值两侧与更新表达式纳入强转位置；类恢复拒绝引用严格模式保留字（`reserved-identifier`）；async 微任务守卫仅放行链根调用 / 成员 / 对象链节点；未插桩 control run 在指定 `call` 时仅执行一次组合源码并透传 `asyncOnlyTruncated`，fuzz 差分对两侧均 `asyncOnlyTruncated` 的结果继续比较可观测差异而非判截断。
- 验证框架与重建基准（`packages/verification/src/vv/{cli,evidence}.ts`、`vv/harness/environment.ts`、`reconstruction/benchmark.ts`、`optimization/cfa-scale-benchmark.ts` 及对应回归对齐）：既有证据目录重跑 `confirm` / `accept` 时 manifest 的 `configHash` / `corpusHash` 与当前不一致即失败关闭且不改写证据目录，匹配时移除陈旧下游阶段（如 `confirm` 重跑删除 `06-accept.json`）并同步 `manifest.stages` 后再 rebase；`evidence.ts` 与 `environment.ts` 共用带排除路径的 `collectWorktree(cwd, excludedPath)`，统一工作树哈希的 symlink / 父目录逃逸 / 读取原因失败关闭；reconstruction `benchmark.ts` 将部分适用 oracle 的 case 纳入 `oracleApplicableCases` 分母并仅按适用方向判定通过（双方向均不适用仍排除），indirect accept 记录 `passOutputDiffers`；CFA 规模基准拒绝子进程 `legacy` / `requestedNodes` / `repeat` 与请求不一致的结果行；更新 `wave8-reconstruction-oracle.test.ts` 与 `wave7-scripts.test.ts` 断言以匹配部分适用 oracle 及 `.bundle-cli*` 过滤行为。
- CLI / 依赖 / 构建 / CI 脚本（`packages/cj/src/cli.ts`、`packages/cj/package.json`、`package.json`、`pnpm-lock.yaml`、`scripts/bundle-cj.mjs`、`.github/scripts/{assert-stage,assert-baseline-rationale}.mjs`）：CLI `writeWithSettlement` 不再仅凭自定义 writer 的 `write()` 返回 boolean 等待回调，仅回调式 writer（含 Node Writable、2/3 参数 / rest-arity / 零 arity `arguments`）被等待，其余零 / 一参数非回调 writer 下一 tick 结算；发布包移除未使用的 `z3-solver` 依赖并同步 lockfile；根 `build` 在 `tsc -b --force` 前执行 `tsc -b --clean`；`bundle-cj.mjs` 拒绝编译复制树内任何 symlink、复制时过滤全部 `.bundle-cli*` 临时条目、校验遗留 `.cj-dist-swap-*` 为真实目录并移除 `z3-solver` 外部化；`assert-stage.mjs` 从 `run-manifest.json` 独立重算 genesis 与截至目标阶段的 payload / chain 哈希并校验 `evidence` 元数据与 `meta.configHash` / `meta.corpusHash` 绑定，缺失 manifest / 上级产物、畸形证据或哈希 / 绑定不匹配一律失败；`assert-baseline-rationale.mjs` 将 `packages/verification/src/vv/config.ts` 纳入阈值理由守卫。
- 文档、本体与测试：同步更新 `README.md`、`.github/{PULL_REQUEST_TEMPLATE,GITHUB,CONTRIBUTING}.md`、`.github/workflows/reusable-ci.yml`（注释）、`docs/{cli,verification-validation,engine-verification,program-analysis,insight-engine,restore-spec,reconstruction-inverse-problem,real-bundle-metrics,bundle-rebuild,technology-selection,analysis-ir-development-plan}.md`、`packages/engine/src/README.md`、`packages/restore/src/README.md`、`packages/verification/README.md` 与 `ontology/facts/cj-facts.ttl`（新增 `globalsGetterPatternsComponent` / `globalsCallableSyntaxComponent` / `globalsPrototypeBuiltinsComponent` / `quickjsAsyncComponent` / `probeStateIntrinsicsComponent` / `contractTargetsComponent` 及第九轮组件事实，保持 INV-8 / SHACL 基数）；`tsc -b`、oxlint、oxfmt 与完整 Vitest 226 files / 4557 tests 全部通过（含 Node 22.18.0 兼容 floor 与 Node 26 下 VM 全局代理静默赋值 / watchdog 计时器提前触发的跨版本测试对齐）；六阶段 V&V **ACCEPTED**（检测 13/13、测试 4557/4557 lanes 12/12、验证 39/39 differential=36/36 validations=11/11、评估 36/36 score 97.13、确认 11/11 需求 31/31、验收 16/16；证据 `.vv/reports/2026-12-17T04-51-05-212Z/`，不纳入版本控制）；GitHub Actions CI（Node floor 与六阶段 V&V gate）全绿。

> 本批次按逻辑独立的原子提交拆分，顺序为：核心原语（getter 模式 → 别名源 / 值源 → callable → 原型持有者）→ 引擎（QuickJS / VM 异步 → closed → bigint / 缓存 → Intl → 探针状态）→ 分析层（abstract → symbolic feasibility → own-property 模式 → cross-validate → dynamic → probe-plan → fuzz → LOC 基线）→ 恢复（contract → decoder 成员 → decoder 写目标 → decoder 强转 → async 微任务 → class 严格保留字 → runtime-instrument → runtime-fuzz）→ 验证框架 / 重建 / 优化 → CLI / 依赖 / 构建 / 打包 / CI 脚本 → 文档同步 → 本体同步 → CHANGELOG；CI 首轮反馈后追加测试跨版本修复（Node 26 vm 全局赋值 no-op、慢速 property / benchmark 超时）、VM watchdog 超时容差修复及对应文档 / 本体 / CHANGELOG 同步。

#### 正确性、边界与测试加固批次（2026-12-17）

第一批次不改变公开 API、CLI 默认值、报告字段或变换默认开关；`analyze-golden.json`、`call-effect-golden.json` 与 V&V 阈值 / 基线保持不变（除 `loc-budget.test.ts` 记录的分析包增量外；检测基线在第二批次随保守守卫刷新）。改动按领域拆分如下。

- 结构层 CFG（`packages/analysis/src/cfg.ts`）：`return` / `throw` / `break` / `continue` 现在按内层到外层经过 `finally` 路由；`finally` 的正常完成恢复待完成目标，`finally` 内的中止完成覆盖待完成目标；嵌套 `finally`、`catch` 优先于 `finally`、标签跳转与"目标位于 `try` 内部时不穿越该 `finally`"均有接受 / 拒绝覆盖；边按 `(from, to, kind)` 去重。此前三条 "known limitation" 测试改为断言修正后的行为。
- CJIR v2（`packages/analysis/src/ir-cfg.ts` / `ir-dataflow.ts` / `ir-verify.ts`）：op 级 CFG 改为完成感知的 continuation 构造，补齐短路表达式 `true`/`false` 边、`catch_clause`/`with`/`labeled` 运行时 Region、`try`/`catch`/`finally` 完成语义与循环 / switch 出口；数据流按左值真值 / 空值三态剪枝 `&&`/`||`/`??` 且未知时保留双路径；`verifyModule()` 为已登记但无产生点的 `ir/region-exclusive` 与 `ir/key-computed` 增加产生点，现覆盖全部 `VERIFIER_CODES_V2`。
- 抽象解释与格（`abstract-interpretation.ts` / `abstract-refine.ts` / `abstract-value.ts` / `lattice.ts`）：NaN 汇合 / 相等、空区间与符号 `-0` 精化、含嵌套副作用的求值顺序与复合赋值顺序、可选调用 / 成员弱更新、成员访问触发的捕获 / 全局失效、非收敛时 `branchFeasibility = both` 且抑制 findings、`try` 的 `implicit-throw` 限制均改为保守失败关闭；新增对应接受 / 拒绝测试。
- 调用解析与引用（`call-resolve.ts` / `callgraph.ts` / `references.ts` / `call-op.ts`）：对象逃逸 / 成员写守卫覆盖解构与 `for-in/of` 写目标、可选 / 标签模板实参、箭头与函数返回、包装表达式、嵌套成员链、`delete o?.m`、别名闭包以及对象字面量方法 / getter 内 `this` 篡改；新增 Annex B 块级函数遮蔽拒绝、`dynamic-object-shape` 与 `parameter-or-local-binding` 原因、命名函数表达式绑定键、注入 IR 时的 `maxCalls` 预算、解构 / 默认值 / 计算键引用收集（去重、按求值顺序）、`delete` 写入记录与 tagged template 调用者归属。
- 核心共享原语（`packages/core/src`）：`constant-eval` 修正 JS 强转语义（原型污染下对象 / 数组强转失败关闭、自有 `toString` 抛出、`void` 不求值、对象 / 对象宽松相等按引用、BigInt 字符串拼接与 `0x`/`0o`/`0b` 比较）；`fixpoint` 用 `Object.is` 区分 `+0`/`-0` 并拒绝非安全整数预算；`budgets` 使用 `Number.isSafeInteger`；`dominators` 归一化非法 / 小数 / NaN 预算；`isWritePosition` 覆盖解构模式；全局 taint / 成员写检测覆盖可选链、解构模式、函数全部 `return` 路径与 `hoisted` 函数绑定。
- ES6 语法恢复（`packages/restore/src/transformer/syntax/es6/*`）：修复箭头参数默认值的词法敏感性、字符串 `__proto__` 键、非直接 `arguments.callee` / 别名逃逸、顶层 `var` 被全局对象别名改写、解构源逃逸 / 短数组 / 迭代器协议篡改、`let` 受限名、块级写入与循环捕获、类实例字段延迟求值捕获，以及解构模式绑定误用声明符初始化器；新增拒绝码 `global-alias`、`source-escapes`、`array-short`、`arguments-escape`。
- 只读事实层（`packages/restore/src/transformer/analysis/facts.ts` / `op-facts.ts`）：绑定表键一致性、作用域刷新、闭包 / getter 写入、try / `implicit-throw`、类静态块、未建模循环 / 解构控制、TDZ 位置缺失、same-node-write 位置缺失、数据流未收敛、依赖缺失与 `maxFacts` 预算耗尽均失败关闭；证据与观察按快照隔离，冲突 / 陈旧 / 伪造 / 来源不符消费清空载荷并拒绝；op 级快照标识加入 `astVersion`，重复标识符来源按 `ambiguous-location` 拒绝。
- 封闭表达式 / 动态常量 / 常量传播（`constant-propagation-evaluator.ts` 与新拆出的 `constant-propagation-guards.ts`、`closed-expression*.ts`、`hybrid-analysis.ts`）：修正强转纯度（`+ - ~`、模板、计算键、一元强转）、数组空洞、解构默认值与计算键条件求值、nullish 成员计算键求值、不可写 / 动态代码可写绑定信任、解构声明符与全局别名证明、原型 taint 下聚合强转拒绝，以及计算键写入内建全局（含简单本地别名）拒绝。
- 引擎运行时边界（`packages/engine/src/runtime/{vm,quickjs,normalize,serialize,result}.ts`）：宿主解码只经自有数据描述符、不调用 guest 方法 / getter / Proxy，宿主侧执行深度 / 条目 / 字符串上限；排空 / 日志 / 截断标记严格失败关闭；错误描述与消息有界化且正确清洗宿主路径 / 栈帧；VM 锁定 `Error.prepareStackTrace` 与 `Error` 绑定为不可写 / 不可配置、调用桥临时属性移出 `globalThis` 自有属性、dispose / 异步守卫按文件名引用计数幂等、自定义文件名纳入分类；QuickJS 超时仅来自真实中断标志。保留并文档化 VM `typeof Error.prepareStackTrace` 可观察缺口。
- CLI（`packages/cj/src/cli/options.ts`）：拒绝空路径值；正整数预算只接受正的十进制安全整数；内联 `--option=value` 的显式值允许以 `-` 开头；同步帮助文本与 `docs/cli.md`。
- 文档、本体与测试：同步更新 `docs/analysis-ir.md`、`docs/program-analysis.md`、`docs/engine-verification.md`、`docs/cli.md`、`docs/restore-spec.md`、`packages/engine/src/README.md` 与 `ontology/facts/cj-facts.ttl`（含新组件 `constantPropagationGuardsComponent` / `analysisOpFactsComponent` / `constraintHelpersComponent` / `unmodeledWritesComponent` / `factConstantsComponent` / `factReasonTextComponent` 与源码证据）；新增 `packages/verification/src/shared-primitives.test.ts` 及大量接受 / 拒绝回归与 fast-check 性质测试（167 files / 3,091 tests → 168 files / 3,276 tests）；`tsc -b`、oxlint、oxfmt 与完整六阶段 V&V **ACCEPTED**（检测 13/13、测试 3276/3276 lanes 12/12、验证 39/39、评估 36/36 score 97.19、确认 11/11 需求 31/31、验收 16/16；证据 `.vv/reports/2026-12-16T16-48-25-971Z/`，不纳入版本控制）。`loc-budget.test.ts` 基线由 35,144 更新为 35,970（预算 +826；实测 34,402 → 35,970，+1,568，旧基线含 742 行余量，并在第二批次继续更新至 37,575）。独立对抗审查另发现并修复了 switch 全 case 可达性、隐式抛出保守 catch 路由、包装接收者成员写、带标签嵌套循环跳转、正关系精化强转、解构默认值 / 计算键陈旧环境、序列 / 括号包装全局接收者、全局对象计算键写入别名及事实层全局成员写守卫等问题，并补充对应接受 / 拒绝测试。

#### 并行加固批次（第二轮，2026-12-17）

第二批次同样不改变公开 API、CLI 默认值、报告字段或变换默认开关；在上一批次之上继续按领域补齐接受 / 拒绝守卫。

- CFG / CJIR v2（`ir-cfg.ts` / `ir-verify.ts` / `ir-lower.ts`）：嵌套标签与 `do-while` 的 `break` / `continue` 完成路由、可选成员抛出入边、类声明 / 表达式按“先计算键（源序）再静态初始化 / 静态块（源序）”建模且跳过方法体与实例字段；`ir/dynamic-scope-binding` 仅约束带绑定的引用（标签 / 非计算键 / export 标识符不再误报），计算属性键按值角色降低，语句区终结符扫描覆盖 `jsir.exprs_region_end` 与非尾部位置。
- 抽象解释与约束（`abstract-interpretation.ts` / `abstract-refine.ts` / `constraints.ts`）：不精确作用域（`eval` / `with` / `try`）下非字面量分支可行性降级为 `both`；类计算键 / 静态块、对象方法计算键、解构默认值与模式、`for-in/of` 迭代钩子、`await` / `yield` / spread 保守失效；不完整或未收敛的抽象结果与不完整类型结果不再产生 `proven-*` 推论（新增限制 `constraints-input-incomplete`），跨类别观察必须一致，严格关系界与 `-0`/`0` 相等判定补齐。
- 符号执行 / 污点 / 动态证据（`symbolic.ts` / `symbolic-feasibility.ts` / `taint-flow.ts` / `taint-interprocedural.ts` / `dynamic.ts` / `trace.ts`）：关系比较假分支保留 NaN 可达性（不再误判 `unsat`），NaN / `-0` / `undefined` 相等与区间约束修正；污点覆盖解构默认值、计算键、对象字面量 / 调用 callee 与标签模板 tag 表达式，并对间接 / 成员 / 可选 `eval`、`Function` 构造器、闭包捕获与 `arguments` 以 `complete=false` 披露（`indirect-eval` / `function-constructor` / `closure-capture-not-modeled` / `arguments-not-modeled`）；不完整 concolic 结果与未绑定 trace 失败关闭（`concolic-incomplete` / `trace-unbound`）。
- 调用解析 / 效果 / 引用（`call-resolve.ts` / `effect-model.ts` / `references.ts`）：存在直接 / 间接 `eval`、`Function` 构造器或 `with` 时动态作用域调用点拒绝解析；逃逸 / 强转渠道补齐解构默认别名、类字段初始化器、计算键、一元 / 二元 / 更新强转与 `with` 对象；效果归纳覆盖声明模式、`catch` 模式与计算写键；引用收集补齐类静态块与 `with` 体内的 `let`/`const`/`var` 定义且不重复记录。
- 核心原语（`globals-dynamic-code.ts` / `globals-prototypes.ts` / `scope.ts`）：稳定全局对象别名（声明 / 赋值 / 链式）参与动态代码与原型 taint 判定，`window.String` / 解构内建等限定构造器纳入原型解析，解构默认值、逻辑赋值与条件 / 逻辑表达式中的原型别名纳入收集；`functionBindingOf` 对函数声明优先取外层声明绑定，修复同名局部遮蔽。
- 引擎运行时边界（`runtime/quickjs.ts` / `runtime/serialize.ts` / `hash.ts`）：QuickJS 宿主错误描述仅走自有 / 原型数据描述符（`Proxy` 直接拒绝，不触发 guest getter / Proxy trap）；typed array 字符串项受 `maxStringLength` 约束；`stableStringify` 按 UTF-16 码元排序并以自有数据属性保留 `__proto__`。保留并披露 quickjs-wasi `JSException` 解包时仍可能读取 guest `name`/`message`/`stack` getter 的第三方库残余风险，以及 VM `stackTextOf` / `isVmTimeout` 的残余边界。
- 只读事实 / 表达式（新文件 `analysis/unmodeled-writes.ts`、`facts.ts`、`op-facts.ts`、`constant-folding.ts`、`constant-propagation-evaluator.ts`、`hybrid-analysis.ts`）：解构模式 / 默认值 / 计算键 / 声明模式写入与可选链短路跳过写入均保守拒绝；存在动态代码时禁用纯字符串方法与聚合常量折叠；派生类构造器 `super()` 前的 `this` 读取按可能抛出处理。
- 控制流 / 语法 / 类 / 异步恢复（`control-flow/array-dispatcher.ts`、`syntax/es6/*`、`class/*`、`async/usage.ts`）：数组分派器在不可求值 `case` 标签、符号条件写状态向量时拒绝并修复嵌套符号分支尾部重复；ES6 恢复新增 `duplicate-parameter`、上下文 `yield`/`await` 参数拒绝、Annex B 块级函数与 `var` 冲突拒绝（`annex-b-function`）及仅词法绑定视为 `arguments` 遮蔽；类恢复对解构提取方法名（`method-escape`）与嵌套 Annex B 函数（`duplicate-declaration`）拒绝，异步恢复拒绝块级函数声明（`identity-escape`）。
- CLI（`packages/cj/src/cli/options.ts`、`docs/cli.md`）：支持 `--` 选项终止符与以 `-` 开头的路径；拒绝重复单值选项与空位置输入；更新帮助与文档。
- 文档、本体与测试：同步更新 `docs/analysis-ir.md`、`docs/program-analysis.md`、`docs/insight-engine.md`、`docs/engine-verification.md`、`docs/cli.md`、`docs/restore-spec.md`、`packages/engine/src/README.md` 与 `ontology/facts/cj-facts.ttl`；新增 `analysis/ir-completion.test.ts`、`core-audit.test.ts`、`restore-transform-class-async.test.ts` 及大量接受 / 拒绝回归；`tsc -b` 与 oxlint 通过，完整 Vitest 171 files / 3,362 tests 全部通过。`loc-budget.test.ts` 基线由 35,970 更新为 37,407 并记录本批 +1,437 行的原因。独立对抗复审另补充了类型推断修复（`isPrototypeValue` 返回类型与 `dynamicScopeReason` 的 Program 路径解析）。
- V&V 硬上限与复杂度重构：为满足 `check/code-smell` 与 `check/complexity` 的硬上限，把 `constraints.ts` 的求解辅助拆到 `constraint-helpers.ts`、`references.ts` 的写入目标判定拆到 `reference-patterns.ts`、`facts.ts` 的常量与原因文案拆到 `fact-constants.ts` / `fact-reason-text.ts`、`constant-propagation-evaluator.ts` 的派生类构造器 / 属性键辅助迁入 `constant-propagation-guards.ts`，并把 `effect-model.ts` 的语句遍历、`taint.ts` 的过程间流程、`quickjs.ts` 的描述符读取拆为更小函数；行为与导出面保持不变，`loc-budget.test.ts` 基线相应更新为 37,575。检测基线中仅 `generatedAt` 与 `integration/target-bundle` 的 `outputHash` / `outputCompactBytes` 因新增动态代码 / 原型 taint 保守守卫而有意变化（compact 输出 +203 字节，仅更多保守拒绝、无语义错误），刷新 `detection.json` 基线；`configHash` / `corpusHash` 与其余检测用例输出不变。`tsc -b`、oxlint、oxfmt 与完整六阶段 V&V **ACCEPTED**（检测 13/13、测试 3362/3362 lanes 12/12、验证 39/39、评估 36/36 score 97.14、确认 11/11 需求 31/31、验收 16/16；证据 `.vv/reports/2026-12-16T17-47-26-443Z/`，不纳入版本控制）。

> 本批次按逻辑独立的原子提交拆分，顺序为：核心原语（budgets → fixpoint → dominators → write positions → constant-eval → scope → globals/prototype taint）→ 核心测试 → 分析 LOC 基线 → 结构 CFG → 抽象解释 / 格 → 引用提取 → CJIR v2 op CFG / 数据流 / 验证器 → 调用解析 → 调用图 → tagged-template / 效果模型 → 符号执行可行性 → 约束求解 → 污点分析 → concolic 证据 → trace 绑定 → 数组分派器 → 类 / 异步恢复 → ES6 语法恢复 → 封闭表达式 / 常量传播 → 只读事实层 → engine 稳定序列化 → engine 宿主归一化 → QuickJS / VM 运行时边界 → CLI → 文档同步 → 本体同步 → CHANGELOG 与 V&V 检测基线。
>
> 文档同步同时修正已过期陈述：`docs/analysis-ir-development-plan.md` 的基础设施组件计数（34）与 LOC 上限（37,575）、`docs/bundle-rebuild.md` / `docs/technology-selection.md` / `packages/restore/src/README.md` / 根 `README.md` 中固定点 `Object.is` 终止语义与动态常量边界、`packages/engine/src/README.md` 的 `normalizeResultPayload()` 契约、`docs/program-analysis.md` 的重复条目，以及 `ontology/facts/cj-facts.ttl` 中固定点与幂等不变量说明。

#### 并行加固批次（第三轮，2026-12-17）

本批继续不改变公开 API、CLI 默认值、报告字段或变换默认开关；所有改动均带接受 / 拒绝回归。

- 引擎运行时（`vm.ts` / `result.ts` / `runtime/dump.ts` / `runtime/quickjs.ts` / `quickjs-sandbox.ts`）：vm 异步错误守卫改用宿主捕获的 guest realm 标记与 descriptor-only `stack` 检查（不调用 guest getter），超时判定要求原生 `Error` 且宿主单调耗时达到 `timeoutMs`（guest 伪造 code 不再误报）；新增 QuickJS descriptor-safe dump 替代 `vm.dump`，结果 / 日志 / 定时器排空不触发 guest getter / Proxy / 原型读取并按 limits 截断；解码沙箱只接受原始值且失败消息按 `maxStringLength` 有界化。保留 quickjs-wasi `JSException` eager getter 残余限制。
- 验证框架（`packages/verification/src/vv/**`）：证据规范化 / payload hash 以自有属性保留 `__proto__`（防止原型污染与字段遗漏）；语料 hash、检查 / 确认顺序与目录遍历改为 UTF-16 码元排序（不依赖宿主 locale）；`check/api-compat` 校验基线 schemaVersion / 形状并对畸形基线以 `api-baseline-invalid` 失败关闭，导出比较只使用自有属性。新增 `vv-integrity.test.ts`。
- 分析层（`references.ts` / `callgraph.ts` / `symbolic*.ts` / `taint*.ts` / `constraints*.ts` / `insight.ts` / `cpg*.ts` / `cdg.ts` / `report.ts`）：类静态块与 `with` 体内的 function / class 声明定义入册且内部函数不泄漏；调用图对间接 `eval` / `Function` 记录 `function-constructor` 并置 `complete=false`；符号路径已见集合使用结构化指纹（保留 SSA id / bindingKey / 对象属性 / unknown 原因），无效预算回退正整数默认，解构赋值目标与成员赋值求值顺序修正；污点覆盖条件 / 逻辑分支状态汇合与解构 write sink，过程间 / 迭代预算只接受正整数且轮次耗尽时 `converged=false`；约束收集不再静默丢弃不支持符号约束（计入 opaque），不完整符号 / 类型输入以 `constraints-input-incomplete` 贯通能力与裁决，推论检查数值边界 / `typeof` 与 NaN / 反向区间；CPG 可达起点计入预算、CDG 未收敛截断、循环 payload 被 `cpg-verify` 拒绝、MLIR 截断头声明 `complete: false`；报告排序改用码元比较。
- 核心原语（`globals-alias-sources.ts` / `globals-callables.ts` / `globals-*.ts` / `dominators.ts`）：全局对象别名解析覆盖解构写入、对象 / 数组属性别名、条件 / 逻辑值与参数默认值 / 直接调用实参；原型别名收集与方法 / 工厂 callable 解析支持参数默认值、条件 / 逻辑、对象方法与工厂返回工厂；支配者求解器对超过 `MAX_SAFE_INTEGER` 的有限预算失败关闭为 0（`Infinity` 仍为显式无界哨兵）。
- 恢复 / 表达式（`constant-propagation*.ts` / `decoder-calls.ts` / `reference/table-analysis.ts` / `inline` / `bundler/webpack/{analyze,module-map,roots,runtime}.ts` / `control-flow/*` / `syntax/es6/*` / `class/*` / `async/*` / `typescript/helpers.ts`）：复合与全局赋值副作用清空捕获环境，解构声明默认值与计算键按源码顺序求值，decoder 调用折叠在动态代码下拒绝；字面量表可选调用守卫、内联拒绝脚本顶层 var/hoisted 标识符实参、webpack 要求单声明符 / wrapper 声明顺序 / 立即调用 / cache 初始化与命中 / 顶层返回；dispatcher 拒绝重赋值 `const` 状态、脚本顶层 var/hoisted 状态并跳过间接 eval / `Function` / `with`；ES6 条件访问拒绝 `for-in/of` 绑定冒充静态 `undefined`，方法简写拒绝兄弟 / 继承 `this` 观察、`__proto__` / spread 成员观察并仅词法绑定视为 `arguments` 遮蔽（新拒绝码 `method-sibling-reference` / `inherited-this-key`）；类恢复覆盖可选链观察与 sloppy 解构 / for-of 未声明写入；async 微任务守卫覆盖可选链与全局对象限定 Promise / `queueMicrotask`；TS helper 拒绝 class 静态块 `this` 与全局 `__proto__` 替换。
- CLI（`cli.ts` / `docs/cli.md`）：verified 模式校验 result / audit 形状与状态，仅显式 `--no-strict` 的 rebuild / restore 接受 `unverified`，clean 与未知 / 畸形状态失败关闭且不输出结果；`--version` 读取或解析 manifest 版本失败（或版本非字符串）返回 exit 1 并输出诊断。
- 文档、本体与测试：同步更新 `docs/engine-verification.md`、`docs/cpg.md`、`docs/program-analysis.md`、`docs/insight-engine.md`、`docs/verification-validation.md`、`docs/cli.md`、`docs/analysis-ir-development-plan.md`、`README.md`、`packages/engine/src/README.md` 与 `ontology/facts/cj-facts.ttl`（含新组件 `runtimeDumpComponent` / `globalsAliasSourcesComponent` / `globalsCallablesComponent` / `webpackRuntimeComponent`）；新增测试文件 `vv-integrity.test.ts`、`version.test.ts`、`restore-transform-literal-tables.test.ts` 与大量接受 / 拒绝回归；`tsc -b`、oxlint、oxfmt 与完整六阶段 V&V **ACCEPTED**（检测 13/13、测试 3455/3455（174 files，lanes 12/12；上批 171 files / 3,362 tests）、验证 39/39、评估 36/36 score 97.14、确认 11/11 需求 31/31、验收 16/16；证据 `.vv/reports/2026-12-16T18-55-10-233Z/`，不纳入版本控制）。`loc-budget.test.ts` 基线由 37,575 更新为 37,985（预算 +410 行）。文档同步同时修正 `docs/analysis-ir-development-plan.md` 的 LOC 上限（37,985）、`docs/engine-verification.md` 的 vm 异步守卫限定、`docs/cli.md` 的畸形状态退出码与 `docs/insight-engine.md` 的完整性输入说明。

> 本批次按逻辑独立的原子提交拆分，顺序为：核心原语（dominators → globals 别名 / callable 源）→ 引擎运行时 → V&V 框架 → 分析 LOC 基线 → 分析层（引用 / 调用图 → 符号执行 → 污点 → 约束 → CPG / CDG / insight / 报告）→ 恢复 / 表达式（webpack → dispatcher → 常量传播 / decoder → 字面量表 → inline）→ 恢复语法（async → class → ES6 → TS helper）→ CLI → 文档同步 → 本体同步 → CHANGELOG。

#### 并行加固批次（第四轮，2026-12-17）

本批继续不改变公开 API、CLI 默认值、报告字段或变换默认开关；所有改动均带接受 / 拒绝回归。

- 引擎运行时（`runtime/vm.ts` / `runtime/dump.ts` / `runtime/serialize.ts` / `quickjs-sandbox.ts`）：vm `unhandledRejection` 按 guest realm 拒绝原因 / rejected Promise 归属过滤，宿主 rejection 不再被存活沙箱吸收（guest 原始值 rejection 通过 Promise realm 标记保留）；descriptor dump / 解码的协议深度与条目预算计入 descriptor 包装层（嵌套 property 包装失败关闭）；`prepareReplays` 不复用单次 `prepare()` 缓存并在预算内始终执行双 VM 重放检查（预算不足时失败关闭）；残留 timeout 伪造在真实耗尽预算后仍可能保守报告为超时（已披露）。
- 验证框架与重建基准（`vv/harness/stable.ts` / `vv/stages/detect.ts` / `vv/stages/helpers.ts` / `reconstruction/benchmark.ts`）：规范化 JSON 遵循 `toJSON` 与装箱原始值拆箱语义；基线 case 查找、检查聚合改为自有属性 / Map 安全键；refuse 用例输出比较要求两侧字符串输出且未抛出（`sameOutputCode`）。
- 分析层（`dynamic.ts` / `trace.ts` / `dataflow-support.ts` / `ir-dataflow.ts` / `cfg.ts` / `abstract-refine.ts` / `program-analysis.ts` / `restore-evidence.ts` / `cpg-query.ts` / `constraints.ts`）：动态观察预算正整数归一化、非数组集合失败关闭；trace `maxEvents` 三类别共享总预算；`joinSets` 不修改输入集合；op 数据流缺失键按 unknown 汇合、for-in/of 绑定与迭代边界失效；CFG 注册 catch 参数默认值中的嵌套函数；抽象解释将强制转换视为调用边界；符号缓存按 CFG id + 有效选项建键；restore 证据切片截断同步顶层 / 嵌套 judgement 与 assessment、`restore-evidence-truncated`；CPG 前向切片提升语句内 Definition/Use/Call 站点；约束外部调用方契约文档化。
- 核心原语（`utils/fs.ts` / `globals-alias-sources.ts` / 新 `globals-alias-values.ts` / `globals-prototypes.ts` / `globals-callables.ts`）：路径冲突检测覆盖非存在路径 symlink 祖先、大小写不敏感文件系统与硬链接；原子写使用随机后缀 `wx` 临时文件 + fsync + mode 保留 + 失败清理；全局别名覆盖双向本地别名链、call/apply/new/可选调用/spread 实参与 getter 返回；原型 holder 成员写与数组 / 调用返回 / 后置成员赋值工厂纳入解析。
- 恢复 / 表达式 / 控制流（`facts.ts` / `constant-propagation*.ts` / `table-analysis.ts` / `array-dispatcher.ts` / `control-flow` 守卫 / `syntax/es6/*` / `typescript/helpers.ts` / `declaration/*` / `statement/*` / `class/*` / `async/*` / `runtime-instrument.ts` / `reduction-observability.ts`）：facts 同步 optionalSkippedWrites，嵌套解构默认值与 loop/catch 模式按源码顺序求值，循环 RHS 写入从循环体环境剪除；间接跳转表拒绝脚本全局 / 别名与未初始化顺序，checksum 拒绝可被全局成员改写的 helper / 未初始化入口数组（未写顶层函数 helper 仍可展开）；ES6 条件访问 / 方法简写新增 `super-reference` 与 shorthand pre-pass 动态作用域拒绝；TS helper 覆盖间接原型链替换；let 折叠拒绝全局/with 读取；死绑定与纯语句拒绝可观察全局 `typeof`；字面量表只读方法仅数组根允许；类严格模式拒绝 `delete` 成员（新 `delete-member`）与 `eval` 绑定；async 覆盖可选链 / 全局对象 Promise 改写与 `queueMicrotask` 别名；运行时插桩与可观测性覆盖可选链与解构写目标。
- CLI（`packages/cj/src/cli.ts` / `options.ts` / `docs/cli.md`）：独立 `-` 作为字面路径；verified 输出与审计先暂存再按审计优先发布，失败时回滚并恢复既有审计。
- 文档、本体与测试：同步更新 `docs/engine-verification.md`、`docs/program-analysis.md`、`docs/insight-engine.md`、`docs/cpg.md`、`docs/verification-validation.md`、`docs/cli.md`、`docs/analysis-ir-development-plan.md`、`packages/engine/src/README.md` 与 `ontology/facts/cj-facts.ttl`（含新组件 `globalsAliasValuesComponent` / `fileSafetyComponent`）；新增 `core-fs.test.ts`、`restore-transform-hardening.test.ts` 等接受 / 拒绝回归；`tsc -b`、oxlint、oxfmt 与完整六阶段 V&V **ACCEPTED**（检测 13/13、测试 3553/3553（176 files，lanes 12/12；上批 174 files / 3,455 tests）、验证 39/39、评估 36/36 score 97.14、确认 11/11 需求 31/31、验收 16/16；证据 `.vv/reports/2026-12-16T20-05-39-160Z/`，不纳入版本控制）。`loc-budget.test.ts` 基线由 37,985 更新为 38,306（预算 +321 行）。文档同步同时修正 `docs/analysis-ir-development-plan.md` 的 LOC 上限（38,306）、`docs/engine-verification.md` 的超时伪造与重放预算限定、`docs/insight-engine.md` 的 restore 证据降级字段与直接调用方契约，以及 `ontology/facts/cj-facts.ttl` 的 `restoreEvidenceComponent` 说明。

> 本批次按逻辑独立的原子提交拆分，顺序为：核心原语（fs 文件安全 → globals 别名 / callable / 原型源）→ 引擎运行时 → 验证框架（证据序列化 / 基准查找 → 重建 refuse 比较）→ 分析 LOC 基线 → 分析层（dynamic → trace → dataflow → op 数据流 → CFG → 抽象强制转换 → 符号缓存 → restore 证据 → CPG 切片 → constraints 契约）→ 恢复 / 表达式 / 控制流（可观测性 → 运行时插桩 → facts → 常量传播 → checksum dispatcher → 间接跳转 → fold / 死绑定 / 纯语句 / 字面量表）→ 恢复语法（async → class → ES6 → TS helper）→ CLI → 文档同步 → 本体同步 → CHANGELOG。

#### 并行加固批次（第五轮，2026-12-17）

本批继续不改变公开 API、CLI 默认值、报告字段或变换默认开关；所有改动均带接受 / 拒绝回归。

- 引擎运行时（`packages/engine/src/sandbox.ts` / `quickjs-sandbox.ts` / `runtime/dump.ts`）：已释放沙箱的后续失败统一标记 `truncated: true` 且 `code: null`，`takeAsyncError` 返回 null；QuickJS 沙箱预占并发执行 / 字节预算，重放缓存以重放请求为权威，失败消息按 `maxStringLength` 清洗；descriptor dump 节点上限随显式 limits 缩放。
- 验证框架与重建基准（`vv/harness/stable.ts` / `vv/validate/runtime-monitor.ts` / `reconstruction/oracle.ts`）：受控循环引用按 JSON TypeError 拒绝，`node:util` 品牌检查按内部品牌分类（伪造 `Symbol.toStringTag` 按普通对象处理），无效 Date 描述为 `Date(Invalid Date)` 且不抛出；runtime-monitor 对每个用例独立克隆并深冻结选项，分类克隆失败与就地 mutation；重建 oracle 的同一错误比较核对 name / code / 规范化 message；新增 `runtime-monitor.test.ts` 与 `oracle.test.ts`。
- 分析层（`fuzz.ts` / `probe-plan.ts` / `type-system.ts` / `symbolic-concolic.ts` / `dynamic.ts` / `trace.ts` / `cpg*.ts` / `ir-dataflow.ts` / `abstract-refine.ts` / `effect-model.ts` / `lattice.ts`）：探针 / fuzz 预测不完整 / 截断时降级 completeness 并新增 `probe-symbolic-*` / `probe-prediction-*` / `fuzz-prediction-*` 限制码；类型系统按 AST 参数槽位映射实参（直接参数标识符与赋值模式标识符），解构参数不扁平占位；concolic 未知可行性记 `concolic-indeterminate`，畸形输入失败关闭为不可用（`concolic-no-inputs`），trace 畸形字段（含预归一化输入）记 `trace-malformed` 且事件预算跨类别共享去重；CPG `isJsonSafe` 深度上限 128，`cpgCalleesOf` 按数值 `cfgId` 匹配，查询与图 / PDG 排序采用规范节点顺序（`compareNodeIds` 兜底）；CJIR v2 数据流覆盖成员 / 可选 / spread / await / yield / import / delete / 强转 / 模板 / 计算键 / 类体与模式目标的用户代码边界，复合赋值先处理左值，`identifier_ref` 按绑定解析；类 `extends` 视为调用并失效 getter / Proxy 原型，强制转换守卫共享 `mayRunUserCodeOnCoercion()`。
- 核心原语（`globals.ts` / `globals-*.ts` / 新 `globals-getter-sources.ts`）：callable / 工厂解析覆盖嵌套成员容器与解析后的 spread；getter 返回值在自身局部作用域解析并保留外部绑定，未绑定解构赋值别名纳入全局 / 原型别名；新增 `Reflect.set` / `defineProperty` / `deleteProperty`、`Object.assign` / `defineProperties` / `setPrototypeOf` 源键（未知源通配）与删除 taint，未遮蔽全局判定拒绝通配写；为满足 1,300 行硬上限与复杂度门限把 getter 来源拆至 `globals-getter-sources.ts`，并把 `computeGlobalTaint` 的调用分支拆为独立助手。
- 恢复 / 表达式 / 控制流（`class/*` / `async/*` / `decoder*.ts` / `execute-decoder.ts` / `array-projection.ts` / `json-literal.ts` / `projection-read.ts` / `op-facts.ts` / `literal-tables.ts` / `table-analysis.ts` / `lint-safe.ts` / `syntax/es6/*` / `typescript/helpers*.ts` / `control-flow/*` / `reduction-observability.ts` / `runtime-instrument.ts`）：类恢复新增嵌套函数重复参数（`duplicate-parameters`）与嵌套 `this`（`nested-this`）拒绝，promise-safety 动态全局 define 键失败关闭，微任务别名覆盖赋值 / 复合 / 传递 / 全局成员 / bind；decoder 沙箱在 eligibility / 收集 / 重放边界拒绝动态代码 / with / 原型 taint，Math 仅允许直接静态成员接收者，重放前导污染 `Function.prototype.constructor` 并冻结标准构造器 / 原型 / 全局对象，Array / JSON 投影在 species / 索引原型 taint 下禁用，`readStaticPath` 数组下标要求 `Object.hasOwn`；op-facts 将成员读视为 getter 能力并在抽象值前返回 accessor 闭包写入 `closure-write`；字面量表在别名链上拒绝原型 taint 成员读，表引用安全分析遍历完整成员链拒绝每层变更方法、标签模板、`.call` 与嵌套调用；`let` 合并初始化器递归检查一元读取；ES6 脚本作用域 `var` / `let` / hoisted 可被间接动态代码改写时以 `global-alias` 拒绝（顶层 `const` 保留），仅跳过被接受 `+` 链叶子以保留嵌套模板；TS helper 原型污染守卫拆至 `helpers-prototype-guard.ts` 并覆盖别名 / 重赋值 / 解构 / 条件 / `.bind` 反射与 accessor sink；checksum 入口向量校验拆至 `entry-vector.ts`，拒绝非参数共享状态数组、重复状态参数与 slice / helper 全局 / 初始化 / 生成器风险；reduction 可观测性覆盖类 getter / setter / 静态与实例成员 / 字段 / `this` / `new`，运行时插桩覆盖计算静态 sink 属性键。
- CLI（`packages/cj/src/cli.ts` / `docs/cli.md`）：verified 暂存文件独占创建、fsync 并保留目标权限；输出回滚重命名失败时改用复制恢复，复制也失败时报告保留的备份路径；stdout 写入失败返回退出码 1；新增 `cli/transaction.test.ts`。
- 文档、本体与测试：同步更新 `docs/restore-spec.md`、`docs/engine-verification.md`、`docs/insight-engine.md`、`docs/cpg.md`、`docs/verification-validation.md`、`docs/program-analysis.md`、`docs/analysis-ir.md`、`docs/analysis-ir-development-plan.md`、`docs/cli.md` 与 `ontology/facts/cj-facts.ttl`（含新组件 `entryVectorComponent` / `tsHelperPrototypeGuardComponent` / `globalsGetterSourcesComponent`）；新增 `cli/transaction.test.ts`、`core-hardening.test.ts`、`oracle.test.ts`、`restore-expression-hardening.test.ts`、`runtime-monitor.test.ts` 及大量接受 / 拒绝回归；`tsc -b`、oxlint、oxfmt 与完整六阶段 V&V **ACCEPTED**（检测 13/13、测试 3658/3658（181 files，lanes 12/12；上批 176 files / 3,553 tests）、验证 39/39、评估 36/36 score 97.14、确认 11/11 需求 31/31、验收 16/16；证据 `.vv/reports/2026-12-16T20-58-19-429Z/`，不纳入版本控制）。`loc-budget.test.ts` 基线由 38,306 更新为 39,152（预算 +846 行）；检测基线无漂移（drift=0），保持不变。文档同步同时修正 `docs/analysis-ir-development-plan.md` 的 LOC 上限（39,152）、`docs/verification-validation.md` 的品牌分类与 runtime-monitor 描述、`docs/insight-engine.md` / `docs/program-analysis.md` 的 concolic 畸形输入与参数槽位描述、`docs/program-analysis.md` 的 op-facts accessor 证据、`docs/restore-spec.md` 的 JSON 投影与冻结范围限定，以及 `ontology/facts/cj-facts.ttl` 中对应说明与 `analysisOpFactsComponent` 同步。

> 本批次按逻辑独立的原子提交拆分，顺序为：核心原语（globals getter 源拆分 → 别名 / callable / 原型 / 动态代码 taint 渠道）→ 引擎运行时（disposed 标记 / 并发预算预占 / dump 上限）→ 验证框架（stable 序列化 → runtime-monitor → 重建 oracle）→ 恢复事实（op-facts accessor 证据）→ 分析 LOC 基线 → 分析层（probe/fuzz → 类型系统 → concolic → trace/dynamic → CPG → IR 数据流 / 抽象 / 效果）→ 恢复 / 表达式 / 控制流（decoder / 投影 → 字面量表 → let 一元读取 → entry-vector → 可观测性 → 插桩）→ 恢复语法（async → class → ES6 → TS helper）→ CLI → 文档同步 → 本体同步 → CHANGELOG。

#### 并行加固批次（第六轮，2026-12-17）

本批继续不改变公开 API、CLI 默认值、报告字段或变换默认开关；所有改动均带接受 / 拒绝回归。

- 引擎运行时与补环境（`packages/engine/src/runtime/*`、`snapshot.ts`、`equivalence.ts`、`hash.ts`、`describe.ts`、`shim/**`、`verify/**`）：vm 调用桥改用顶层 `this[...]` 与带超时 / 删除校验的 descriptor-safe 捕获，异步错误按 sandbox realm sink 隔离；QuickJS `captureGlobal` 使用 descriptor-safe `getFunction`、中断预算、删除校验与句柄 VM 身份检查，symbol throw 读取引擎描述；snapshot 单次归一化延迟并改用 descriptor-chain / baseline identity 读取；serialize 拒绝稀疏 / 缺失字段协议、以 host symbol 区分解码 Error，扩展宿主栈清洗；Proxy throw 分类、equivalence 双侧配置比较、hash JSON 语义对齐。shim 配置拒绝 unsafe key 且由 href 派生 location；prelude / serializer 使用捕获品牌检查、descriptor-safe stack 与严格 atob 填充；Date 原型链 / `setFullYear`、Intl、事件 capture、网络标签、WebAPI / CSS、Storage 删除修正；probe digest 纳入 `valuesHash` 并使 location / stack / timezone 探针配置感知；quickjs-wasi 校验 `maxStackSize`。
- 验证框架与重建基准（`packages/verification/src/vv/**`、`reconstruction/**`）：config 拒绝 `__proto__` / `constructor` / `prototype` 与非对象覆盖；evidence 拒绝路径逃逸 / 未知 stage / 畸形 JSON；execute 使用 null-prototype 沙箱与 context-realm 包装；stable 区分稀疏数组空洞；detect / corpus / verify / test / accept / confirm 对不可解析输入、缺失 expected / capability 字段、`executed` 测试下限、未验证语料、git / worktree / payload 绑定与环境一致性失败关闭；仅 COST 的 skip 按成本证据接受，其余优化 skip 不再视为通过；standalone CLI 绑定当前环境、拒绝空 / 全量 `--skip`；lint / syntax lane、worktree symlink、transform 源码缓存键与 scoreboard 加固；runtime-monitor 逐用例克隆冻结并按身份 / 值快照检测内建变更。reconstruction oracle 基础设施 / 截断 / 超时失败关闭、证书假设与边界验证、provenance 内容哈希、benchmark corpusHash 覆盖全部用例、real-corpus 路径 / 字节 / SHA-256 校验与 UTF-16 排序、CLI 严格解析；validate lane 的静默跳过全部改为失败关闭。
- 分析层（`packages/analysis/src/*`）：probe / fuzz / dynamic / trace / cross-validate / type-system 对缺失 program、畸形计划 / 预测 / 观察 / trace 失败关闭并新增限制码，动态截断确定性化并传播 trace truncated；symbolic 覆盖 postfix 更新、模板 quasis、展开 / 原型成员、复合赋值、可选链短路、class 静态块 / 计算键与 try/catch/finally 路由，新增 `implicit-effect` / `implicit-throw` / `indeterminate-path` 限制并降级 complete，concolic 种子与敌对输入加固；抽象解释覆盖 with/eval、静态块控制流、return/throw 参数副作用、计算键强转与 bottom 精化；约束求解补齐对称相等、常量左项与跨类别冲突；call/references 覆盖 Annex B 多种绑定、export/throw/JSX/import 逃逸、箭头表达式体引用、with / static-block / catch / for-in/of 与闭包写根；CFG / CJIR v2 补齐 switch default 顺序、隐式抛出边、class 计算键阶段与 verifier 结构校验；dataflow / taint 覆盖嵌套动态构造、求值顺序重放与按调用点实参顺序播种；effect-model 保持既有 syntactically-object 分类并新增 await / yield* / import options；CPG / insight / report 对畸形图、非有限数、原型名、空 / 重复 corpus、incomplete 约束推论与冻结快照失败关闭；为满足复杂度门限抽取 `cross-validate` / `dynamic` / `fuzz` / `symbolic` / `taint-flow` / `taint-interprocedural` / `call-resolve` / `webapi` 辅助函数。
- 核心原语与文件安全（`packages/core/src/**`）：constant-eval 空值宽松相等短路；boundary-values 修正 `-0` / 非有限 / 安全整数 / bigint；scope 拒绝解构绑定函数解析并区分模块 var；ast-predicates 修正写位置括号包装与算术体判定；fs 使用原生 realpath / NFC / `fchmod` 模式保留 / NAME_MAX 限制临时名 / 仅独占创建后清理 / 无权限 case probe 失败关闭；dominators 根秩与环保护；graph-traversal 跳过畸形邻接；babel 强制关闭 configFile / babelrc；path 检查已移除祖先；string-method-names 补充 `trimLeft` / `trimRight`。
- 恢复 / 表达式 / 控制流 / 模型（`packages/restore/src/**`）：facts 冻结 issued / cached 事实与 payload、源码失配粘性、非法预算回退、解构赋值与循环目标收集；op-facts 隔离未绑定 `undefined` / `NaN` / `Infinity` 并基于私有数据流快照查询；model / bundler 拒绝 prototype module id、dangling assignment target、缺失 retained metadata、webpack 非精确 runtime / cache / require / 嵌套表写与 browserify stale apply；expression 核心修正解构 getter / 迭代器副作用失序、逻辑 / 复合 / TDZ 赋值条件写、RegExp 动态代码拒绝、字符串分配预检、常量数组 shape / coercion / depth、HTML entity 畸形 / surrogate、decodeStrings 模块解析说明符；expression 安全补齐 prelude 声明序 / const kind / 程序 deadline / arguments 逃逸 / 锚点无副作用 / 持久成员状态（循环或外部可观察）守卫、hybrid 短路赋值拒绝、computed builtin / own-property 投影与 dynamic-key table hazard；inline 拒绝重复参数、解构根、默认参数 / 嵌套 TDZ、非原始标识符实参与方法值逃逸并识别 revocable Proxy；control-flow 扫描全部 case 声明、sum helper 参数遮蔽、脚本全局多调用、entry-vector 异常捕获与 directive 序言；class / async 拒绝严格保留名、constructor / 动态解构观察、程序级 eval/with，解析反射别名（新 `class/reflection-aliases.ts` 与 `async/global-aliases.ts`），覆盖 Promise / microtask 全局与反射别名、动态 define、BigInt 根实参与脚本全局暴露；clean / restore 校验 runtime / hooks、绑定原始输入 / 输出与最终 runtime、重算 guarantees / limitations、保留 prepare / module 拒绝证据、reduction 异常按 `reduction-failed` strict 回退、转发 `onSandboxSources` 并报告真实固定点；runtime-instrument / fuzz 限制事件读取、模式写位置不插桩、jsLiteral 保留非 JSON 值、差分纳入错误 / 异步 / 日志并在差分预算跳过时置 incomplete；output-lint 拒绝畸形报告与异常状态。
- 文档、本体与测试：同步更新 `docs/{verification-validation,engine-verification,program-analysis,analysis-ir,cpg,insight-engine,restore-spec,reconstruction-inverse-problem,real-bundle-metrics,analysis-ir-development-plan}.md` 与 `ontology/facts/cj-facts.ttl`（新增组件 `asyncGlobalAliasesComponent` / `classReflectionAliasesComponent` 并补充证据；保持 INV-8 计数）；新增 17 个测试文件（`packages/verification/src/wave6-*.test.ts` 12 个、`analysis/wave6-*.test.ts` 4 个、`vv/hardening.test.ts`）与大量接受 / 拒绝回归；`tsc -b`、oxlint、oxfmt 与完整六阶段 V&V **ACCEPTED**（检测 13/13、测试 4020/4020（198 files，lanes 12/12；上批 181 files / 3,658 tests）、验证 39/39、评估 36/36 score 97.14、确认 11/11 需求 31/31、验收 16/16；证据 `.vv/reports/2026-12-16T22-49-36-573Z/`，不纳入版本控制）。`loc-budget.test.ts` 基线由 39,152 更新为 43,384（本批 +4,232 行，其中 +284 行为满足复杂度硬上限抽取的辅助函数）；检测基线无漂移（drift=0），保持不变。文档同步同时修正 `docs/verification-validation.md` 的 COST skip 语义与 `docs/program-analysis.md` 的约束冲突码枚举，以及 `ontology/facts/cj-facts.ttl` 的 engine report digest 与 vm 运行时证据。

> 本批次按逻辑独立的原子提交拆分，顺序为：核心原语（shared / scope / fs / babel / path / string-method-names）→ 引擎运行时（runtime / snapshot / serialize / equivalence / hash）→ 引擎 shim / 探针 → 验证框架（vv 非 validate）→ 重建 / validate 层 → 分析层（call / references → CFG / IR / dataflow / taint / effect → abstract / symbolic / constraints → CPG / insight / evidence）→ 恢复层（facts → model / bundler → expression core → expression security → inline → control-flow → class / async → clean / runtime）→ 文档同步 → 本体同步 → CHANGELOG。

#### 并行加固批次（第七轮，2026-12-17）

本批继续不改变发布包公开 API（`cj` API 与 `api.json` 基线不变；私有 `@cj/core` 仅新增字符串方法辅助导出）、CLI 默认值、报告字段或变换默认开关；所有改动均带接受 / 拒绝回归。

- 公共 CLI 与构建 / 语料脚本（`packages/cj/src/**`、`scripts/**`）：analyze 输出校验 JSON 序列化必为字符串并拒绝 undefined，deobfuscate 拒绝非字符串结果；stdout / stderr 统一支持异步写入、Writable 回调、EPIPE 与 EventEmitter 错误监听，顶层 main 异常返回退出码 1；verified 路径先校验 audit 状态白名单 / 字段 / rejection 结构，再以“stdout 成功后才发布 audit”的事务顺序写入，`--audit` 与 stdout 失败可回滚且保留既有审计；同级临时文件按父目录 realpath 命名、截断 basename 并使用随机后缀，备份冲突 / 非 ENOENT `lstat` / 恢复暂存失败均失败关闭，restore 使用同步副本 + 原子 rename。trace / dynamic JSON 递归校验危险键与大小 / 深度边界；`packages/cj/src/cli/options.ts` 强制 `--restore --replays >= 2`、补充数值上限、`--version` 独立使用与 `setTarget` 自有属性检查。`scripts/bundle-cj.mjs` 先校验编译产物、在临时目录构建后备份 / 交换 dist（失败保留旧 dist）、使用独占随机入口与健壮 shebang 剥离、递归扫描所有 chunk 的 `@cj/*` 导入泄漏并加构建锁；`scripts/clean-cj-dist.mjs` 使用同一锁与原子回收；`scripts/fetch-real-corpus.mjs` 校验包名 / 版本 / 元数据与缓存路径、限制 HTTPS host 白名单 / 手动重定向 / 超时 / 字节预算、拒绝 symlink 与非普通文件并以独占临时文件原子写入 manifest。
- 核心原语与解析器（`packages/core/src/**`）：globals 动态 eval / Function 通配原型与全局绑定、computed 内建方法 / 内建别名 / 原型目标写入失败关闭、descriptor 拒绝 `__proto__` 与动态 / accessor 键、原型别名传播收敛到 64 轮并在超限时通配、脚本自由变量成员写风险、string-method 集合只读化、getter 展开预算上限（256 源 / 深度 32）；fixpoint 校验选项对象 / 最大轮次 / key，预算拒绝不一致 converged+cycle 与越界正整数，babel 选项校验 sourceType 冲突 / 插件形状，test-hooks 生产环境硬拒绝。
- 引擎运行时 / 补环境 / 探针（`packages/engine/src/**`）：quickjs-sandbox 严格校验选项并冻结 limits / stats 副本、同源码 prepare / prepareReplays / evaluate single-flight、pending 状态先发布、重放权威发布缓存、引导脚本在 finally 释放并验证预期全局、中断预算仅来自归一化值；closed 要求 core / timers / performance shim 并执行虚拟时钟 / performance 探针（源码预算不足时保留配置校验）；sandbox 使用粘性 disposal Promise 并覆盖 captureGlobal / advance / now；runtime limits / normalize / dump 限制安全整数、drain 计数、dump 深度 / 节点 / 循环 / 字符串与数组空洞；prelude 捕获 stringSlice 并在 guest 端按 maxStringLength 截断日志。shim 按依赖顺序规范化 / 去重 shim；config 拒绝非数组 shim、非法 location URL / 派生字段矛盾、非普通对象 / getter 并校验嵌套 section；core installer 校验 bootstrap 后置条件；crypto 使用真实 view 且单次读取长度；storage Proxy 补齐 defineProperty / setPrototypeOf 等 traps 与原型键保护；timers 捕获初始 Promise / microtask 路径；verify/runner 要求探针未截断 / 超时 / 异步错误并恢复可变状态，timing 探针改为相对 / 状态无关采样。
- 恢复 / 表达式 / 解码器（`packages/restore/src/**`）：inline 新增 `packages/restore/src/transformer/inline/program-facts.ts`，每次 Program 进入 / 退出重建动态作用域与全局成员写事实并移除跨 pass WeakMap 缓存，拒绝 eval / Function / with；statement 与 IIFE 拒绝 for-head 词法声明外提、var→let 早读 TDZ、重复参数、参数名冲突与参数替换写目标，lint-safe 拒绝非入口初始化绑定早读；表达式补齐字面量一元异常、静态初始化 TDZ、延迟类字段捕获边界、脚本全局自写 / 右值折叠成员写证据、mapped-arguments 静态索引守卫、函数 / 类源码强转、Error.stack、非新鲜本地别名成员写、别名持久绑定与 native-source 读位置 / 循环保护；解码器保留本地 `arguments` 别名缓存与动态索引以兼容旋转表；class 拒绝 directive octal 与 `Reflect.get` 方法 / 动态逃逸；async 拒绝非简单参数、动态 eval / Function、动态 define `then` 与全局反射读取；control-flow 拒绝 dropped-branch Annex B 函数声明；webpack 拒绝闭包捕获 wrapper 局部绑定。
- 分析层（`packages/analysis/src/**`）：taint 模式归一化 `window.` / `globalThis.` / `global.` / `self.` 与重复 `global:`，裸 sanitizer 不再匹配任意成员路径且不得压制 sink / source，非法 source / sink 集合显式拒绝；taint header 合并递归 seeds、校验 callgraph 边端点并记录 `callgraph-incomplete`；entryState / call boundary 校验并失败关闭；callgraph 严格验证 `maxCalls` 与悬空目标（`dangling-target`）。lattice 校验节点 / 方向 / 回调 / 边端点 / entryIds / bottom，不向缺失邻接注入 entryState 且不排队越界节点；op-ast 对未知表达式保守 `mayBeObject=true`，effect-model 相应把未知对象参与强转 / `in` / `instanceof` / 计算键归为 `call`；eff 拒绝未知类别；IR lift / digest / print 校验形状、必需属性、循环 / 深度与 trivia 安全键并保持类型区分与全部 results / regions；ir.ts 校验 binding table / references 对应；DUG 仅连接同 bindingKey + accessPath 的 use → definition；reference-path 过滤空洞路径。
- 验证框架与重建基准（`packages/verification/src/**`）：output-lint 拒绝全量转换失败导致的空 lint；api-compat 要求非空 library / cli 表面并校验 arity；lint 校验诊断条目与退出码归因；各质量 lane 将解析失败记为 `parse-error`；lanes 校验返回值形状 / warning 汇总 / 缺失 summary / 空 enabled 集；differential / compilation / fuzz / property 要求非零覆盖与有效配置；corpus-floor 拒绝空基线 / 非正计数，suite-groups 精确匹配相对路径；syntax 限制 JSON 路径在 cwd 内并剥离 BOM；execute 清洗文件名 / 行号栈、严格 base64 校验并限制日志数；environment 区分 worktree 读取原因、记录已安装工具版本 provenance，spawnGit 放宽到 64 MiB / 30s 并分类失败；stable 拒绝 undefined / bigint 等非 JSON 根；static-analysis 显式暴露生成 / 选项失败；formal 为 Z3 设置 timeout / rlimit 与最低覆盖；simulation 拒绝畸形 expected / minimum 并记录分歧 provenance；fixture-execution 全入口加超时；transform-assertions 拒绝空片段 / 标记并要求等价与重放证据；engine report 校验运行时状态 / 计数 / 共享探针与 CLI 参数；sandbox-fixture 保留原始错误并附加 dispose cause。reconstruction fidelity 修正数组距离、regexp / 精确数值 token、零大小 ratio 与解析失败；cli-output 强制序列化字符串与非零失败退出；cases/contract 校验 seed / index 并验证全部生成变体；rebuild/helpers 要求两侧 ok 且未截断 / 超时；optimization 基准严格校验参数、限制子进程资源并传播失败。
- 文档、本体与测试：同步更新 `docs/{cli,verification-validation,engine-verification,program-analysis,analysis-ir,cpg,restore-spec,reconstruction-inverse-problem,real-bundle-metrics,analysis-ir-development-plan}.md` 与 `ontology/facts/cj-facts.ttl`（新增第七轮组件 / 测试事实，保持单一 sourceFile 基数与 INV-8 计数）；新增 16 个文件：1 个源文件（`packages/restore/src/transformer/inline/program-facts.ts`）与 15 个测试文件（`packages/verification/src/wave7-*.test.ts` 14 个与 `cli/wave7-cli.test.ts`）及接受 / 拒绝回归；`tsc -b`、oxlint、oxfmt 与完整六阶段 V&V **ACCEPTED**（检测 13/13、测试 4321/4321（213 files，lanes 12/12；上批 198 files / 4,020 tests）、验证 39/39、评估 36/36 score 97.14、确认 11/11 需求 31/31、验收 16/16；证据 `.vv/reports/2026-12-16T23-54-48-604Z/`，不纳入版本控制）。`loc-budget.test.ts` 基线由 43,384 更新为 45,796（本批 +2,412 行）；检测基线无漂移（drift=0），保持不变。文档同步同时修正 `docs/restore-spec.md` 第七轮段落标题与 IIFE 拒绝项、`docs/engine-verification.md` 的 dump limits 语义、`docs/program-analysis.md` 的 sanitizer/sink 精确匹配、`docs/real-bundle-metrics.md` 的失败原因枚举、`docs/cli.md` 的 `--version` 独立约束、`docs/reconstruction-inverse-problem.md` 的精确十进制措辞与 `docs/verification-validation.md` 的空格，以及 `ontology/facts/cj-facts.ttl` 的未声明谓词与 `wave7TestSuite` 证据。

> 本批次按逻辑独立的原子提交拆分，顺序为：核心原语（globals → shared / fixpoint / babel / test-hooks）→ CLI → 构建 / 语料脚本 → 引擎运行时 → 引擎 shim / 探针 → 分析 taint / callgraph → 分析 IR / lattice / CPG / effect / op-ast / reference-path → 恢复 inline program facts → 恢复 ES6 / 字面量表 / TS helper 动态作用域 → 恢复 IIFE / 语句 → 恢复 async / class / control-flow / factory 守卫 → 恢复表达式折叠 → 恢复解码器 → V&V checks / test lanes → V&V harness / fixtures / report / validate → 重建 / rebuild helpers / optimization → 文档同步 → 本体同步 → CHANGELOG。

#### 并行加固批次（第八轮，2026-12-17）

本批继续不改变发布包公开 `cj` API（`api.json` 基线不变）、CLI 默认值与变换默认开关；clean 审计新增 `evidenceBinding` 绑定原始 / 预处理 / 最终源码哈希，CLI 将其纳入已知审计字段并保留合法 rejection 证据；所有改动均带接受 / 拒绝回归。

- V&V 与证据完整性（`packages/verification/src/vv/{config,evidence,cli,stages,validate,harness,checks}`、`packages/verification/src/vv.test.ts`、`hardening.test.ts`）：`validateConfig()` 固定 `schemaVersion === 1`、正整数的 `minDifferentialCases` / `minTests` / `evaluate.thresholds.minCases`、启用或必选 lane 列表非空唯一、`requireUpstream` 为有序唯一上游子集、检测基线路径仓库相对且拒绝逃逸、waiver 日期 / 键 / 受保护 criterion（`evidence.*` / `confirm.integrity` / `requirements.*` / `clean.*`）失败关闭；`detect` / `test` / `verify` / `evaluate` 对禁用或空的 lane 列表、零下限、跳过阈值与跳过 requirement 一律失败。`evidence.ts` 把 manifest digest 绑定进 genesis 与链式哈希，`validateManifestDocument()` 校验 schema / runId / 时间戳 / 哈希 / options / environment（含 git commit、worktree hash 与 contentHash 一致）与逐 case hash；`confirm` / `accept` 实时重采集 git / worktree 绑定，缺失或漂移失败，protected waiver 运行期仍拒绝。`cli.ts` 拒绝非 all 的 `--skip`、必选阶段跳过与全跳过，部分 all 运行不得通过，`--force` 清理陈旧阶段产物，standalone confirm / accept 加载 manifest 并持久化产物 / 摘要 / approver / note，输出 / 持久化异常返回 2；detect 基线仅在阶段成功后刷新并更新 manifest worktree 绑定，`--only` / baseline drift / 删除 case 失败关闭。`harness/{execute,environment}.ts` 限制渲染值 / 日志 / 错误 / base64 大小与深度、在执行前抛出配置 `RangeError`、拒绝 symlink 父目录逃逸并按链接文本保留叶 symlink；`checks/{syntax,output-lint}`、report、scoreboard 失败关闭；`simulation` 最低覆盖只计非分歧且模型 / 输出均匹配的 case。`validate/reconstruction.ts` 与 CLI 跳过 `oracleApplicable: false` 的 N/A 方向，manifest 级重建基准仍全绿。
- 重建逆向问题（`packages/verification/src/reconstruction/**`）：`oracle.ts` 为 QuickJS 观测记录 `timedOut` / `droppedLogs` / `asyncError` 并拒绝超时 / 执行错误 / 双侧同错的空洞匹配；`expression-core.ts` 仅允许白名单与有限安全整数，拒绝 BigInt、未知节点与溢出；`certificate.ts` 校验规则 / 假设 / 证据元数据 / 安全边界并独立重证明，把解析 / 规范化错误包装为 `invalid-certificate`；`benchmark.ts` 校验 count / seed / bounds / thresholds，绑定实际内容 provenance、证书链、original-canonical 与 obfuscated-reconstructed oracle，把不适用方向记为 `null` 并从 oracle 分母剔除，indirect accept 要求非空心 accept 证据与 audit / disabled 对照绑定；generator 与 case module 拒绝不安全 seed / index；`real-corpus.ts` / `real-cli.ts` 校验 manifest / entries / failures / 路径 / 字节 / SHA-256 / 重复条目，`corpusHash` 绑定校验元数据、failures、limit 与 config，real CLI 严格解析并原子写入；`scripts/fetch-real-corpus.mjs` 支持 `--only` 合并保留未选中条目与历史 failures；`optimization/{cfa-scale-benchmark,investigate-bundle-benchmark}.ts` 严格解析选项与边界并绑定请求身份与文件摘要。
- 恢复 / 解码 / 模型（`packages/restore/src/**`）：`model/contract.ts` 以 Program 作用域收集提升声明种类与 CJS `module.exports` / `Object.defineProperty` / `Reflect.set` / `Object.assign` 导出别名，拒绝内部绑定导出、动态读与宿主观察；`model/decision.ts` 从 evidence 派生并归一化冲突 evidence hash；`transformer/expression/{decoder-check-member,decoder-check-write-target,decoder-safety,static-initializer}` 校验参数新鲜度、容器 vs 函数 / Error 来源、确定性内建白名单与静态初始化 `this` 合并；`clean.ts` 强制预处理 `dynamicEval:false` 并写入 `evidenceBinding`；`runtime-instrument.ts` 捕获脚本全局 `globalThis`、防止 guest 篡改 / 伪造探针并披露 eval / Function / string timer / with 未插桩代码，`runtime-fuzz.ts` 对篡改 trace 标记 incomplete；`output-lint.ts` 限制 spawn 环境并把 configHash 纳入分类；`reduction-observability.ts` 追踪赋值 / 返回 / 计算键对象字面量 accessor。
- 引擎运行时 / 等价 / 补环境 / 探针（`packages/engine/src/**`）：`runtime/{limits,normalize,dump,serialize,result}` 应用实用上限与正整数校验，拒绝零 decoder limits、指数共享子树、超大 bigint 字符串与超限描述并限制渲染 / 日志预算；`runtime/{quickjs,vm}` 校验 inactive advance / drain 输入、捕获首个异步错误并把丢弃 / 溢出 / 定时器结算错误分类为截断，避免宿主异常归因 guest；`closed.ts` / `equivalence.ts` 区分 `asyncOnlyTruncated` 与硬截断，稳定且异步观测相同可判 `equivalent`、不同判 `different`、其它截断保持 `inconclusive`；`quickjs-wasi` 失败加载可重试、setup 异常释放 VM，`quickjs-sandbox.ts` 有界缓存淘汰与重放 / 直接预算；`runtime/serialize.ts` 与 `describeValue` 限制预算并保留 Map / Set / typed array 描述；shim installers 校验 guest 值 / descriptor、限制网络与媒体响应、把媒体 / WebRTC / Intl 状态迁到原型访问器并在失败后恢复；`verify/runner.ts` 与 probes 绑定定义哈希、拒绝畸形 outcome / 抛出、校验 seeded entropy / locale / plugin 配置并描述容器内容；新增 `packages/engine/src/verify/probes/state.ts` 并把状态控制器拆为自包含 guest helper 以在 begin / end 间恢复 timer、cookie、storage、内建与窗口状态。
- 核心原语（`packages/core/src/**`）：descriptor 别名稳定性、条件 / 逻辑 / 可选调用内建解析、全局对象成员原型别名、getter 本地值与 spread 通配、边界值补充 `-0`、支配者工作预算按首前驱与交集跳计费、路径冲突逐路径大小写检查、模块直接 eval 绑定写；合并 `patternContainsIdentifier` / `arrayIndexFromKey` / `staticMemberKey` 实现以消除重复函数。
- 分析层（`packages/analysis/src/**`）：taint `reachableIds` 对显式空 / 畸形可达集合失败关闭；dataflow `complete` 覆盖全部限制；CPG lossy CDG / callgraph 限制与 verifier 对无自有键 exotic 实例、畸形切片 start 类型 / 未知 start id 失败关闭；symbolic / abstract 对缺失 CFG 节点标记 `missing-node` 并截断；`isFeasible([])` / 畸形约束返回 `unknown`，符号对象字面量 `__proto__` 作为自有数据属性；type-system 要求显式 complete；probe plan / cross-validation / fuzz / dynamic / insight judgement / restore-evidence 的零值、畸形结果、不完整与 degraded 结论失败关闭；抽取转移 / 可行 / 发现 / 限制与比较辅助函数以满足复杂度门禁。
- 文档、本体与测试：同步更新 `docs/{verification-validation,engine-verification,program-analysis,cpg,restore-spec,reconstruction-inverse-problem,real-bundle-metrics,cli}.md` 与 `ontology/facts/cj-facts.ttl`（新增第八轮组件 / 测试事实 `wave8TestSuite`、`*HardeningEighthComponent` 等，保持单一 sourceFile 基数）；新增 14 个文件：1 个源文件 `packages/engine/src/verify/probes/state.ts` 与 13 个测试文件 `packages/verification/src/wave8-*.test.ts`，并更新 V&V / analysis / reconstruction / restore / engine / core 旧回归与 `analysis-golden.json`；合并重复辅助并抽取 `quickjs-sandbox` 缓存、`webapi` 实时补环境、`probes/state` 状态控制器、`clean` 预处理与 `contract` 别名收集辅助以满足复杂度与尺寸硬门禁。`tsc -b`、oxlint、oxfmt 与完整六阶段 V&V **ACCEPTED**（检测 13/13、测试 4557/4557（226 files，lanes 12/12）、验证 39/39 differential=36/36 validations=11/11、评估 36/36 score 97.13、确认 11/11 需求 31/31、验收 16/16；证据 `.vv/reports/2026-12-17T01-29-31-943Z/`，不纳入版本控制）。`loc-budget.test.ts` 基线由 45,796 更新为 45,824（本批 net +28 行，含 fail-closed 输入 / 完整性校验、风险升级与满足 cognitive 复杂度门禁的辅助抽取；analysis LOC 45,824/45,824）；检测基线无漂移（drift=0），保持不变。

> 本批次按逻辑独立的原子提交拆分，顺序为：核心原语 / 核心回归 → 引擎 runtime / limits / normalize / serialize / closed / equivalence → 引擎 shim / probes / state / 回归 → 分析 LOC 基线 / integrity / 回归 → 恢复 model / decoder / observability / reduction → 恢复 clean / runtime / output-lint / 回归 → 验证 fixture / report → 重建 oracle / certificate / generator / benchmark / optimization / real corpus / 回归 → V&V config / evidence / stages / harness / validate / CLI / report / 回归 → CLI / scripts / corpus / 回归 → 超时回归余量 → 文档同步 → 本体同步 → CHANGELOG。

## [2.0.1] - 2026-12-16

### 修正与维护

- CLI 对无值选项的内联赋值（例如 `--compact=false`）报错，正整数预算仅接受安全整数；对应回归测试覆盖拒绝与安全整数上界。
- 新增源码布局测试，检查 package 源码中的 JavaScript 例外和测试文件归属；测试数会相应增加，未调整测试下限或其他 V&V 阈值。
- 代理文本消融工具适配 verification workspace 布局：准备脚本定位仓库根、打包探针使用被测工作区依赖，审计识别 `packages/` 与 `scripts/` 下的 Markdown。
- 分析重建批次不改变默认开关、基线、V&V 阈值或公开 API；本批未运行完整六阶段 V&V，仅运行定向测试、类型检查与格式 / lint 检查（详见下一小节）。

#### 分析重建规划文档与回归锁定（2026-12-16）

- 新增三份文档：`docs/analysis-reconstruction-maximization-plan.md`（分阶段规划及放行条件）、`docs/analysis-reconstruction-agent-tasks.md`（按能力方向拆分的正例、反例、样本与独立判定任务）与 `docs/analysis-reconstruction-evidence.md`（规划基点的观测、最小反例与复现实验）；`ontology/facts/cj-facts.ttl` 以 `cj:analysisReconstructionPlanDoc`、`cj:analysisReconstructionTasksDoc`、`cj:analysisReconstructionEvidenceDoc` 登记这些文档。22 份 W0 / W1 等 inventory 报告仅作为本地证据保存在未受跟踪的 `.vv/analysis-reconstruction/inventory/`，不纳入版本控制。
- A01 修复（`packages/analysis/src/ir-dataflow.ts`）：op 级数据流在 `jsir.call_expression`、`jsir.new_expression`、`jsir.optional_call_expression` 与 `jsir.tagged_template_expression` 之后失效被闭包写入的绑定与未绑定全局；E03（`let x=1; function g(){x=9} g(); x;`）现返回 unknown / `not-proven`，而非捕获局部、只读捕获与从未调用的闭包写入仍保持可证明。回归测试新增于 `packages/verification/src/analysis/ir-dataflow.test.ts` 与 `packages/verification/src/optimization/op-facts.test.ts`。
- A03-P 回归测试（`packages/verification/src/analysis/cfg.test.ts`）：断言 try / catch / finally 的边与可达性；finally / 异常中止完成的既有缺口以 "known limitation" 显式标注，不改变行为。
- X06-N 回归测试（`packages/verification/src/restore/class-reconstruction.test.ts`）：一个可接受基线用例与六个单前提拒绝用例（覆盖 `instanceof`、描述符反射、`setPrototypeOf` 与 `defineProperty` 数据写入），锁定拒绝仅由新增的身份 / 描述符用法触发。
- 本体注释同步更新 `cj:analysisIrDataflowComponent`；未改动默认开关、基线、V&V 阈值或公开 API。
- 本地验证：定向 4 个测试文件共 81 个用例通过；A01 相邻 4 个测试文件共 87 个用例通过；`tsc -b` 与变更文件的 `oxlint` / `oxfmt` 通过。完整六阶段 V&V 未运行。

#### 维护：依赖更新、工具配置与忽略规则（2026-12-16）

- Dependabot 依赖与 CI 固定版本更新：`eslint-plugin-jsdoc` `65.7.3→65.7.4→65.7.5→65.8.0`（#34、#40、#43）、`lefthook` `2.3.1→2.3.2`、`oxfmt` `0.81.0→0.82.0`、`oxlint` `1.95.0→1.97.0`（#34）、`rolldown` `1.3.4→1.4.0→1.5.0`（#35、#41）、`typescript` `6.0.3→7.0.2`（#36）、`@types/node` `26.6.11→26.6.12`（#41）、`@fast-check/vitest` `0.6.1→0.6.2`（#39）、Babel 组 `@babel/{parser,traverse,types}` `8.1.5→8.1.6`（#38）与 `@babel/{cli,core,generator}` `8.1.5→8.1.7`、`@babel/{parser,traverse}` `8.1.6→8.1.7`（#42）、CodeQL Action `v4.39.5→v4.39.6`（#37）。这些提交只改 `package.json`、`packages/*/package.json`、`pnpm-lock.yaml` 与 `.github/workflows/codeql.yml`，未触及源码、测试、V&V 配置、基线或阈值。
- 仓库工具配置：`.claude/settings.json` 移除整组 `mcp__codegraph__*` 权限（`e268ddb`）；`.mcp.json` 为 codegraph server 增加 `CODEGRAPH_MCP_TOOLS` 环境变量并移除 open-ontologies 的空 `env`（`350384c`）。
- 文档复核：修正 README、`docs/analysis-ir-design.md`、`docs/engine-verification.md`、`docs/restore-spec.md` 与 `packages/engine/src/README.md` 中与最终审计不符的主张（`981dd66`）；README 的 TypeScript 版本声明由 6 更正为 7，与 `typescript@7.0.2` 一致。
- `.gitignore` 去重：删除 `.DS_Store` 与 `.claude/settings.local.json` 两行；两者已由维护者的用户级 `~/.gitignore_global` 覆盖。仓库本地仍保留项目相关规则（构建产物、V&V / 审计工件、本地 open-ontologies store、时间戳 Claude 设置、scratch 写入与 worktrees）；没有等效全局忽略的贡献者会看到这两个路径成为未跟踪文件。
- 本批不改变源码与运行时行为，六阶段 V&V 的门禁定义与判定口径不受影响；本地 `pnpm build`、`pnpm lint` 与定向 `docs-sync` / `source-layout` / `ontology-facts` 测试通过。

#### 仓库级内部重构与证据刷新（2026-12-14）

- 完成仓库级内部重构：分析与还原共享图遍历 / 立即支配者、正整数预算和 Scope helper；测试侧统一 fixture 执行、变换断言、CLI I/O、sandbox 生命周期及 pass / adjudication 夹具。
- 引擎统一 QuickJS / `vm` 的结果树与截断标记归一化、无痕清理源码和页面 URL 派生，并以只读 profile 工厂组合浏览器身份基线；还原流水线合并 rebuild / restore / clean 的选项投影与审计输出，`clean` 的沙箱与非沙箱路径共用 restore 和输出 lint 门禁。
- V&V 复用裁决检查与配置校验；reconstruction harness 以显式 restore-family 注册表及共享 program-pair / provenance 测量统一接受与拒绝证据；ontology facts 同步源码、模块依赖和证据指针。
- 本地验收：**3073 tests** 通过，完整六阶段 V&V **ACCEPTED**。除上述内部边界与证据结构外，公开 CLI 语义以及 `rebuild` / `restore` / `clean` 的 fail-closed 回退保持不变。

#### 真实 bundle 语料与 ES6 还原深度（2026-12-12）

- 新增真实 bundle 语料 `corpus/real/`：106 个 npm 发布 dist 文件（7.48 MiB），逐条记录 registry / CDN URL、抓取时间、SPDX 许可（选定宽松分支）与 sha256；抓取失败（过大 7、占位 stub 10、registry 元数据 6、许可未入选 5）写入 `manifest.json.failures`，ESM 入口不丢弃，保留后按 `excludedModule` 计入 eligible 排除（5 个）。抓取脚本 `scripts/fetch-real-corpus.mjs` 只下载与解析，不执行语料；执行仍只发生在 quickjs-wasi 封闭运行时。语料字节是证据，`.gitattributes` 对 `corpus/real/bundles/**` 关闭换行归一化（`-text`）与文本 diff（`-diff`）；否则带 CRLF 的发布文件在 checkout 后 sha256 不再匹配。
- 新增真实 bundle 度量入口 `packages/verification/src/reconstruction/real-corpus.ts` 与 `real-cli.ts`：定义 eligible / verifiedRate / reconstructionRate / accepts 深度 / family 覆盖 / 拒绝码直方图；新增 `real-corpus.test.ts` 锁定 provenance、分类、指标算法与排除口径。指标只新增基线，不修改既有 O1/O2/O3/O4 判定。
- 新增 `docs/real-bundle-metrics.md` 记录语料来源、三项指标与深度指标的精确算法、基线（106 bundles / 101 eligible / 100 verified / 24,061 accepts / 181,218 rejects；已知 family 5 个、已知 packaging 2 个 recovered）与限制。报告同时按 generator family 与 packaging 形态（cjs / esm / umd / iife / unknown）聚合；`unknown` 不计入覆盖数。
- ES6 语法恢复加深（`packages/restore/src/transformer/syntax/es6/var-bindings.ts`）：循环头 `var→let` 不再一律拒绝；仅当绑定是函数局部、所有引用在循环内、未被嵌套函数捕获、无 TDZ 读取、无重复声明且无直接 `eval` / `with` 时接受。新增接受用例（for / for-in / for-of）与拒绝用例（闭包捕获、循环外引用、自引用初始化器、for-of 右侧读取、Program 顶层）。
- ES6 语法恢复加深（`shorthand-properties.ts`）：新增 `{ a: function (x) { ... } } → { a(x) { ... } }`。守卫要求对象字面量绑定在函数局部的不可重绑定标识符上，且该绑定的每个引用都是直接成员调用或成员赋值；`new`、身份读取、解构、展开、反射、`arguments.callee` 一律拒绝；方法体不得通过 `this.a` / `this[动态键]` 读取自身，也不得把 `this` 作为值传出。方法保留 `this` / `arguments` / `length` / 推断 `name`，只移除可构造性与 `prototype`。新增接受用例与拒绝用例（对象逃逸、成员读取、`new`、命名函数、可变绑定、`this` 自引用 / 泄漏 / 动态键）。
- ES6 语法恢复加深（`template-literals.ts`）：`+` 链的操作数除字符串字面量 / 无表达式模板外，还接受不可重绑定、已在读取前初始化到字符串字面量的局部绑定；模板保留 `${name}`，不折叠。非字符串绑定、可重绑定绑定与参数仍然拒绝。
- `ontology/facts/cj-facts.ttl` 新增 `cj:es6SyntaxPass`、`cj:es6ForHeadBindingGuard`、`cj:es6LocalMethodIdentityGuard` 与 `cj:reconstructionClosedScopeDoc` / `cj:realBundleMetricsDoc`，附源码证据。
- 在上述改动后的真实语料静态测量中，accept 事件从 22,702 增至 24,061（+5.99%），reject 事件从 184,502 降至 181,218；完整 `restoreProgram` 基线仍以 `replays = 2` 复测。两份基线用同一测量代码产出：`baseline-before.json` 为三个 ES6 提交之前的状态，`baseline.json` 为当前状态。运行时套件从 162 files / 2,993 tests 增至 163 files / 3,034 tests，全部通过；未修改既有测试、基线、阈值或 oracle。
- 本批未完成：VM 去虚拟化、ESM 执行与 Node 差分引擎、Rollup/esbuild/Vite 的专门 unpacking、JSX/source map；`vm-bytecode` family 暂无可靠公开样本。这些能力保持关闭，不进入默认路径。
- 完整六阶段 V&V `2026-12-11T22-17-08-695Z` **ACCEPTED**：检测 **13/13**（drift 0）、测试 **3034/3034**（lanes **12/12**）、验证 **39/39**（differential **36/36**、validations **11/11**）、评估 lanes **36/36**（score **97.2**、p95 **23.888ms**）、确认 **11/11**（需求 **31/31**）、验收 **16/16**。`tsc -b` 与 lint 同时通过；推送前在最终工作树上复跑 `pnpm vv`（`2026-12-12T05-27-25-635Z`），六阶段同样 **ACCEPTED**，各阶段通过与 lane 计数一致（p95 随机器为 24.708ms）。

> 本批次（真实 bundle 语料与 ES6 还原深度）按逻辑独立的原子提交拆分，顺序为：忽略 Vitest 缓存目录 → 真实语料抓取与清单（含 `.gitattributes`）→ ES6 循环头 `var→let` → ES6 模板串证明字符串操作数 → ES6 本地方法简写 → 度量、测试与两份基线 → 文档 → 本体 → 本日志。

#### 代理文本审计：散文规则转为可执行检查（2026-12-11）

- 审计范围：`packages/verification/src/agent-text/classification.tsv` 共 46 条记录，覆盖仓库跟踪的全部 42 个 Markdown 文件（`AGENTS.md`、`.github` 协作文档、`docs/`、各包 README、本体 README 等），另有两行规则与 skill 挂载点（`.claude/rules/`、`.claude/skills/`）和两行非文档文件（`.claude/hooks/cj-tools.sh`、`.claude/settings.json`）；该表逐文件记录审计时的字节数与主张分类，是不被任何代码读取的独立记录。原受跟踪的 `inventory.tsv` 已删除，`audit.py` 与 `injection.py` 改读 `prepare.py` 为每批运行生成的工作目录内的 `inventory.tsv`。仓库当前不挂载任何 skill，`.claude/rules/` 下没有规则文件；进入系统提示的仓库文本只有 `AGENTS.md`（用 `codex debug prompt-input` 渲染确认，文档只有在 worker 主动读取时才进入上下文）。
- `AGENTS.md` 删除已被机器检查覆盖的句子（929 → 480 字节）：strict TypeScript、禁用 `.js` / `any` / `@ts-ignore` / `@ts-nocheck` 与测试位置由 `tsc`、lint 预设（`typescript/no-explicit-any`、`typescript/ban-ts-comment`）和 `source-layout.test.ts` 强制；pass 位置由 SHACL `TransformPassSourceShape` 与新增的 visitor 位置检查强制；基线 / 阈值变更原因由新增 CI job 检查。
- 新增 `packages/verification/src/ontology-facts.test.ts`（6 个用例）：`buildPlugins()` 使用的每个 pass 工厂都必须登记为 `cj:TransformPass`，否则列入九个既有未登记 pass 的白名单；白名单是精确的，其中的名字必须仍被 `buildPlugins()` 调用且尚未登记，登记一个 pass 就要把它移出白名单（经别名 `executeDecoderCallsTyped` 调用的 `executeDecoderCalls` 不在统计内；向白名单新增名字不被测试拦截）。事实引用的导出名必须真实存在，原因码 / 状态值 / 效果 id 必须出现在所引源码中，CLI flag 必须在 `OPTION_SPECS` 中，脚本与模块路径必须存在；事实登记的 `cj:laneId` 集合必须与已接线的 check / test / validate lane 完全一致。
- `source-layout.test.ts` 新增 3 个用例：包依赖保持单向（analysis → core；restore → analysis / core / engine；cj → 全部；engine 与 core 不导入 workspace 包；verification 不被任何包依赖）、Babel visitor 只定义在 `packages/restore/src/transformer/`（`rebuild.ts` 与 `verified-reduction.ts` 例外）、`packages/cj/src/index.ts` 只含 re-export；可执行 JavaScript 工具的例外由单个文件放宽为 `agent-text/` 目录。
- 新增 `docs-sync.test.ts`（4 个用例）：文档代码中提到的 `pnpm <script>` 必须存在，`cj` 命令示例必须通过真实参数解析器，反引号中的仓库路径必须存在，CI gate 矩阵必须与 `stage-order.json` 的阶段顺序一致。豁免清单列入 12 份文档，其路径与行号按当时状态保留、不做校验：`CHANGELOG.md` 本不在扫描范围内，其余 11 份中 7 份在开头声明记录的是当时的状态，另外 4 份是三份开发计划与一份带日期的评审。该测试上线时即发现 13 处失效路径与一条会被解析器拒绝的 `docs/cli.md` 示例。
- 新增 CI job `baseline-rationale`（`.github/scripts/assert-baseline-rationale.mjs`，脚本取自 base 提交，`baseline-rationale.test.ts` 6 个用例）：脚本只守卫 `packages/verification/src/vv/baselines/` 与 `packages/verification/src/vv/config.json` 两个路径，改动它们的 PR 必须在描述中写明原因；job 只在 `pull_request` 事件上运行，尚未设为分支规则的必需检查。PR 模板增加对应栏目，并去掉五个已由 CI、测试或本体事实检查覆盖的勾选项（`vv/baselines/` 之外的 golden 与本体事实的部分同步仍由作者负责）。
- 修复 `check.outputLint.residueLimit`：该键此前不在配置白名单中，写入 `config.json` 会报 `Unknown config key`，lane 实际无法收紧上限。现在补上默认值（`null`，不限制）与校验，并在 `vv.test.ts` 的配置加载用例中覆盖。默认配置因此变化，检测基线的 `configHash` 过期，故只刷新 `generatedAt` 与 `configHash`（`6e3957b0…`）；用例输出、`corpusHash` 与阈值均未改变。
- `confirm` 阶段 VV-VALIDATE-1 的需求文案去掉过期的"10 类"计数（实际为 11 条 validate lane）。
- 文档收敛：22 个文档中复述源码的表格与清单改为指向源文件的链接，合计净减少 47,523 字节（约 48 KB）；威胁模型、不保证清单与需求陈述保留。同时复核并修正文档升级中发现的问题：收敛时被连带删去的保证已恢复，例如 `docs/cli.md` 的 `--clean` 验证底线、`docs/verification-validation.md` 的基线 fail-closed 规则与 `validate/static-analysis` 规则、`docs/insight-engine.md` 的污点先后顺序保证、`docs/clean-spec.md` 的 `check.outputLint.residueLimit` 说明；与源码矛盾的陈述已改正，包括 README 的 directive 保护顺序、rebuild 变换清单与 `EFFECT_CATEGORIES` 的位置、"扩展新 pass" 与真实目录结构不符的步骤、CJIR v2 的实现状态、`docs/analysis-ir*.md` 的边种类 / 原因码 / binding 形式、restore 规格中 `maxSourceLength` 的下限、clean-spec 的架构图、证明律标签与跨调用限制码、restore / engine 包 README 的导入与布局说明、`EXTERNAL_CORPORA` 的构成，以及 CONTRIBUTING / GITHUB / SUPPORT 中已过期的说明；README、restore 规格、engine README、`docs/analysis-ir*.md`、`docs/cpg.md`、`docs/technology-selection.md` 等文档中指错的源码指针也已改正。
- `ontology/facts/cj-facts.ttl` 同步刷新三条注释 / 证据字符串：`cj:testStage` 的证据补上 `source-layout.test.ts` 新增的三个用例，`cj:cliDoc` 与 `cj:cpgDoc` 的描述改为指向 `OPTION_SPECS` / `resolveMode()` 与 `cpg-graph.ts`、`cpg.ts`、`dug.ts`；只改注释与证据字符串，个体、形状与不变量不变。
- 完整六阶段 V&V `2026-12-10T19-38-06-280Z` **ACCEPTED**：检测 **13/13**、测试 **2993/2993**（lanes **12/12**）、验证 **39/39**、评估 lanes **36/36**、确认 **11/11**（需求 **31/31**）、验收 **16/16**。新增用例使运行时套件从 159 files / 2974 tests 增至 162 files / 2993 tests；未调整 `minTests` 或其他阈值。
- 代理文本消融协议升级为 v2（`packages/verification/src/agent-text/protocol.json`）：两个任务（CLI `--` 分隔符；新增带接受 / 拒绝守卫的 opt-in rebuild 变换）× 三个条件（A 全量根指令 + 文档；B 为 A 去掉复述机器检查的段落；C 最小根指令、文档置空）× 每条件 3 次独立运行；评分前先由提交自身构建产物，构建失败计为得分结果而非无效运行；评审模型受输出 schema 约束；审计增加操作检验与提示注入检验（`injection.py`）。

> 本批次按逻辑独立的原子提交拆分，顺序为：源码布局守卫 → 本体事实测试 → V&V config 修复 / 基线刷新 → VV-VALIDATE-1 文案 → 代理文本协议 v2 → 提示注入检验 → CI baseline-rationale → .github 协作文档 → docs/cli.md 选项参考 → .github 指针修正 → README → analysis 文档 → restore 文档 → engine / V&V / verification / ontology 文档 → AGENTS.md → 代理文本分类表 → 本体证据 → docs-sync 测试 → 本日志。

#### 代理文本消融：试运行缺陷修复与条件去重（2026-12-11）

- 协议 v2 的首批运行作为试运行，不计分；本批次修复其中暴露的三个缺陷，均与被测文本无关。CLI 探针 `packages/verification/src/agent-text/probes.mjs` 改为从 `packages/cj/dist/cli.js` 导入，并按 `parseArgs()` 现行的归一化模型断言 `engine.maxPasses`、`mode` 与 `meta.version`；此前指向的打包路径与返回形状都已不存在。
- `prepare.py` 把依赖复制提取为 `clone_dependencies()`：复制已安装的 `node_modules` 之后，改写 pnpm 工作区状态中按绝对路径记录的仓库位置，并把 `.modules.yaml` 里 `storeDir:` 一行记录的 store 换成运行使用的可写 store；仓库原本没有 `.npmrc`，现在每个运行写入一份，因此进入起始提交。新增 `verify_starting_tree()`：发出任务之前，每个实际运行的条件取一个运行，执行四个快速测试（`agent-text-audit`、`docs-sync`、`ontology-facts`、`source-layout`）；在 macOS 上，只要 `.modules.yaml` 里有这样一行，就用 `sandbox-exec` 把该 store 设为只读，与 worker 沙箱一致。不通过的起始树不发放。
- `grade.py` 在构建提交之前删除 worker 留下的 `node_modules`，用 `clone_dependencies()` 重新复制冻结依赖，使每个提交都在未被动过的依赖上构建；只重置根 `node_modules`，各包目录下的 `node_modules` 不重建。
- 污染审计（`audit.py`）改为逐个命令段判断：只有既指向本次运行之外、又涉及文本或 harness 文件（`TEXT_OR_HARNESS`）的命令段才计入 `suspiciousCommands`；命令段里的 `node_modules` 先被剔除，涉及其他 checkout 的命令另行计入 `externalToolingCommands`。点名 `assignments.json`、或同时出现 `node_modules` 与 `SKILL.md` 的命令仍整条计入 `suspiciousCommands`。缺失 transcript 的运行返回 `completed: false` 的结果并保持不可计分，不再让整批审计因 `FileNotFoundError` 中断。
- 条件去重：`protocol.json` 把 A 声明为与 B 文本相同（`identicalTo`），不再单独运行，裁决化为 B 对 C。`prepare.py` 只准备未声明 `identicalTo` 的条件；`audit.py` 把 B 的运行复制进 A 的记分卡，操作检验不再固定以 A 为基准、改以任务清单中最先出现的条件为基准，清单合计按实际测得的条件列计算。B、C 在每个任务下各运行 3 次。
- `protocol.json` 登记三条修正：`pilotAmendment`、`conditionAmendment` 与第二次 `quotaAmendment`，说明前两次尝试为何没有得分以及计分批次改动了什么。
- `docs/technology-selection.md` 改为用 `packages/verification/src/agent-text/` 目录指代独立实验探针，不再逐个列出文件名；起始树不包含 harness，逐个列出文件名会使运行内的文档路径检查失败。
- `ontology/facts/cj-facts.ttl` 修正 `cj:cliModelComponent` 的注释：`CliModel` 的分组是 meta、parser、format、analysis、engine 等，没有 `budget` 分组，预算字段（`maxPasses`、`maxRounds`、`timerHorizonMs`）位于 engine 分组。只改注释字符串，个体、形状与不变量不变。
- 完整六阶段 V&V `2026-12-11T10-28-03-183Z` **ACCEPTED**：检测 **13/13**、测试 **2993/2993**（lanes **12/12**）、验证 **39/39**、评估 lanes **36/36**（score **97.2**、p95 **24.511ms**）、确认 **11/11**（需求 **31/31**）、验收 **16/16**。本批次没有新增或修改测试，未调整 `minTests`、基线或其他 V&V 阈值。

> 本批次按逻辑独立的原子提交拆分，顺序为：CLI 探针 → 依赖迁移与起始树检查 → 评分前重建依赖 → 缺失 transcript → 污染审计 → 条件去重 → 协议修正登记 → technology-selection 文档 → 本体注释 → 本日志。

### 变更（Changed）

#### `@cj/verification`：测试与 V&V 迁入 TypeScript workspace 包（2026-12-10）

- 新增私有 workspace 包 `packages/verification`（`@cj/verification`）：原 `tests/` 的 244 个模块迁入 `src/` 并全部改为 strict TypeScript；连同新增的 `shared.ts` 与 `cj-cli-modules.d.ts`，共 **246** 个 `.ts` 模块（其中 **157** 个测试文件）。测试由 Vitest 直接转译运行，`tsc -b` 通过根 project references 检查；`scripts/` 与 `agent-text/probes.mjs` 等独立探针继续保留可直接执行的 JavaScript。
- 根 `package.json` 的 `test` / `test:rebuild` / `test:restore` / `vv*` / `engine:verify` / `reconstruct:bench` 脚本、`vitest.config.ts` 的发现范围、根 `tsconfig.json` 的 project references、lint / format 范围以及 CI 的 trusted V&V harness 路径全部指向新包；`@cj/verification` 只作为根 workspace devDependency 链接，不进入发布产物。
- V&V 默认配置、suite lane 模式、`test-files.json` 基线、ontology `sourceFile` 证据与文档中的测试路径同步更新；历史 CHANGELOG 条目保持原样。
- 运行时套件保持 **157 files / 2971 tests** 全绿；V&V 门禁继续以 `tsc -b` 和六阶段证据链作为类型与行为契约。
- 完整六阶段 V&V `2026-12-10T13-39-57-605Z` **ACCEPTED**：检测 **13/13**、测试 **2971/2971**（lanes **12/12**）、验证 **39/39**（差分 **36/36**、validations **11/11**）、评估 lanes **36/36**（score **97.2**、p95 **25.273ms**）、确认 **11/11**（需求 **31/31**）、验收 **16/16**；`tsc -b --force` 与 `pnpm build` 同时通过。报告：`.vv/reports/2026-12-10T13-39-57-605Z/summary.md`。
- 检测基线只更新 `generatedAt`（`2026-12-10T13:39:31.542Z`）与 `configHash`（`9ed26bb0…`），原因是扫描根与 V&V 配置路径迁移到 `packages/verification`；`corpusHash`（`4c1357a0…`）与用例输出、阈值均未改变。`test-files.json` 仅把 98 个条目的 `tests/*.test.js` 路径重映射为 `packages/verification/src/*.test.ts`，各文件用例数不变。
- 类型化过程中仅对 malformed 输入路径补充 fail-closed 检查（例如 V&V 参数缺值、缺失/非对象证据字段），有效输入与既有证据形状保持不变。
- `check/lint` 的扫描根改为显式源码目录：`oxlint` 实际扫描 **590** 个文件（迁移前 spawn 无法展开 `packages/*/src` 字面量，只报告 2 个文件，lint 覆盖实际失效）；检测基线的 `configHash` 因此再次更新，阈值与用例结果不变。

> 2026-12-10 的 `@cj/verification` workspace 迁入批次按逻辑独立的原子提交拆分，顺序为：workspace 包与构建接线 → analysis → restore → reconstruction → engine / optimization / rebuild → root / CLI / acceptance → V&V checks / harness → stages / validate → stage-order JSON → V&V CLI / config → baselines → CI → 文档 → 本体 → 本日志。

## [2.0.0] - 2026-12-10

> 本批次（2026-12-07 工程审计）已按逻辑独立单元拆分为原子提交，起始于 `d8cb000`；以下新增小节汇总该批次的变更，此前引擎去特征批次的条目保持不变。提交顺序为：打包与契约 → 引擎运行时 / shim → restore → insights → CLI / utils → V&V → CI → 文档。
>
> 2026-12-08 的混合分析优化批次同样按原子提交拆分，提交顺序为：insights 完整性 / CFA → 引擎只读计数 → restore fuzz 差分与裁决 → 试验性标量传播 → V&V `validate/optimization` lane → 本体事实 → 文档 → 本日志。
>
> 2026-12-09 的代理上下文与本体证据收敛批次同样按原子提交拆分，提交顺序为：代理文本消融工具 → 代理上下文与 SessionStart hook 收敛 → CLI / restore 导入边界 lint → 本体证据路径校验 → 归档文档与本体事实 → 本日志。
>
> 2026-12-09 的 CLI 选项注册表批次同样按原子提交拆分，提交顺序为：CLI 选项注册表 / 适配器与 V&V 形状断言 → CLI 参考文档与文档所有权 → 移除 SessionEnd atomic-commit hook → 本日志。
>
> 2026-12-10 的能力增强批次按 Phase 1–3 验收结果拆分为 **34** 个逻辑独立的原子提交，提交顺序为：共享边界值与 AST 谓词 → 裁决日志契约与四个结构 pass 的裁决记录 → reduction / fuzz 裁决 → 引擎观测扩展 → 间接语料与 resolver / pass → 契约内部绑定 → ES6+ / async → bundler factory graph / Browserify / Webpack → class / TS helpers → rebuild / restore / clean 接线 → CLI `--decisions` → 重建 benchmark 与 V&V lanes → 规格 / 验收 / 架构文档 → 本体 → 本日志。每个提交只包含一个可独立审查的关注点；共享接线集中在能力源文件之后的接线提交，避免把多个能力混进同一个提交。
>
> **版本策略**：本次发布为 **2.0.0**（`packages/cj/package.json` 已同步）；相对 `1.0.0` 含两条 **BREAKING**（`--trace` 必须搭配 `--insight`；CLI 选项校验改为表驱动后 `parseArgs()` 返回归一化模型，且此前被静默忽略的模式 × 选项组合改为报错）。engine 内部导出 `buildSnapshotInstaller` 的旧实参改为可选并被忽略，不属于包级公共 API，不单独改变 SemVer。

### 新增（Added）

#### TypeScript monorepo 重构（2026-12-10）

- 完成 `@cj/restore` 剩余 53 个 legacy `.js` 的 strict TypeScript 迁移（transformer、model/contract、runtime 编排、output-lint 与 verified reduction），迁移中保持运行时导出面、pass 分派与 Babel / QuickJS 边界行为对等；`tsconfig` 关闭 `allowJs`，包级子路径 `exports` 增加显式 `types` 映射，并补齐 `@babel/traverse` / `@cj/engine` 等 workspace 依赖声明。
- 将源码按所有权迁为五个 pnpm workspace 包：`@cj/core`、`@cj/engine`、`@cj/analysis`、`@cj/restore`、`cj`；发布包入口与 CLI 改由 `packages/cj/dist` 提供。
- 固定单向依赖 `cj → restore → {engine, analysis} → core`，消除原 `utils → restore/engine` 反向依赖；跨包源码导入统一为 `@cj/*`。
- 新增 `tsconfig.base.json`、根 solution `tsconfig.json`、各包 project references 与 `tsc -b` 构建。新 TypeScript 文件按 strict 检查，禁止新增无类型源。
- 根 `package.json` 显式声明 `cj` 与 `@cj/{core,engine,analysis,restore}` 为 workspace devDependencies：V&V CLI 由纯 Node 执行，frozen install 后必须能从根 `node_modules` 解析这些包；Vitest 的源码别名此前掩盖了缺失链接。
- strict TypeScript 已覆盖 `@cj/core` 基础边界、`@cj/engine` 的哈希 / 配置 / 环境生成 / sandbox / closed runtime / 等价验证 / 序列化 / 描述器 / 预算 / QuickJS 加载链 / 完整探针集 / 核心浏览器 shim、`@cj/analysis` 的 effect model / 调用解析 / call-op / callgraph / 分析分层 / 结构 CFG / ProgramIR facade / IR core / op table / lowering / verifier / lifting 与投影 / op CFG / IR dataflow / CPG graph / CPG assembler / CPG query / CPG MLIR / verifier / CDG / DUG / lattice / 单调求解器 / type system / fuzz / probe-plan / 运行时 trace 归一化与交叉验证 / concolic / cross-validation / 数据流 / dataflow-support / 共享定义契约 / 报告稳定化 / restore evidence / 抽象状态键与值代数、表达式抽象求值、分支精化、抽象解释编排 / 符号执行共享值、上下文与路径可行性 / 完整污点分析链路（公共 API、配置、状态代数、传播不动点、过程间桥接与 finding 输出）/ dynamic observation / coverage / concolic validation、`@cj/restore` 的 decision / stats / adjudication、声明合并、async/await、ES6+ arrow / var bindings、class、控制流、completion value / directive、pure statement removal、decoder safety / resolver / op facts / indirect-callee evidence facts / 表根解析 / 原生源码读取识别、完整 Browserify analyzer / guards / shim / emit / decisions 共享类型契约、完整 Webpack analyzer / runtime / emit、hybrid folding / expression substitution 与 bundler helper，以及完整 `cj` CLI；`packages/*/src` 已全部迁为 strict TypeScript（341 个 `.ts`、0 个 `.js`，约 117K 行）；发布入口 `packages/cj`、restore transformer / model / runtime 编排均不再包含 JavaScript 源。`tests/` 与 `scripts/` 保留可直接由 Node 执行的 JavaScript 工具层，`allowJs` 已关闭。
- 按 V&V 硬上限拆分高状态密度模块：`model/contract-types.ts`、`helpers-fingerprint.ts`、`decoder-prelude-types.ts` / `decoder-prelude-helpers.ts`、`hybrid-analysis-types.ts` / `hybrid-analysis-hazards.ts`、`verified-reduction-candidates.ts`；`computeGlobalTaint` 提取两个纯谓词后降到 275 行，`collectCandidates` 拆为发现 / 验证两阶段。全部源文件低于 1,300 行硬上限、函数不超过 280 行，导出面与运行时行为不变。
- 完整 V&V `2026-12-10T08-48-18-076Z` **ACCEPTED**：检测 **13/13**、测试 **2971/2971**、验证 **39/39**、评估 lanes **36/36**、确认 **11/11**、验收 **16/16**；p95 **25.835ms**，score **97.19**。报告：`.vv/reports/2026-12-10T08-48-18-076Z/summary.md`。类型迁移同时保持 `pnpm build`、全量 `vitest` 与六阶段 V&V 通过；`allowJs` 关闭后 `check/types` 继续以 `tsc -b` 验证 341 个 TypeScript 模块。
- 提交前最终工作树复跑 V&V `2026-12-10T10-44-42-954Z` **ACCEPTED**：检测 **13/13**、测试 **2971/2971**、验证 **39/39**、评估 lanes **36/36**、确认 **11/11**（需求 **31/31**）、验收 **16/16**；p95 **23.687ms**。同批清理迁移后仍指向 `.js` 的文档 / 本体实现路径，并从 `@cj/analysis` 移除未使用的 `@cj/engine` / `z3-solver` 依赖；根 `package.json` 的 workspace 链接修复后，CI / CodeQL / CD 在 `f7ec100` 全部通过。
- 本轮继续以运行时差分约束类型迁移：新增命名领域形状和判别联合，禁止用 `any` / `@ts-ignore` / `@ts-nocheck` 绕过检查；对 Babel 动态字段访问收敛为 `t.isNode` / `Reflect.get` 边界，对 NodePath 的类型谓词保留 `SAFETY:` 证据注释。迁移后的 declaration、async、ES6+、class、browserify / webpack、decoder guard、表达式辅助、静态模式扫描、结构 CFG、格运算 / 单调求解器、类型系统、effect model / purity guard、CJIR op table / lowerer / verifier / symbolic executor / evaluator / dataflow-support、CPG 装配 / 查询 / 切片、探针 / fuzz 计划与运行时 trace 交叉验证均通过对应测试，并把本体 `sourceFile` 证据同步到实际 `.ts` 路径。
- 完整 V&V `2026-12-10T06-32-28-567Z` **ACCEPTED**：检测 **13/13**、测试 **2971/2971**、验证 **39/39**（差分 **36/36**、validations **11/11**）、评估 lanes **36/36**、确认 **11/11**、需求 traceability **31/31**、验收 **16/16**；p95 **25.771ms**。报告：`.vv/reports/2026-12-10T06-32-28-567Z/summary.md`。`check/dead-code` 同时统计 Babel 运行时引用与 TypeScript 类型位置引用，避免把已使用的类型 / interface 误报为死代码，同时保留对真实未使用 type-only import 的失败关闭。
- `check/types` 从“仅运行时契约”升级为 `tsc -b` + 公共运行时契约；CI 的 Node 22.18 下限任务新增构建与类型检查。
- V&V 的源码扫描根从 `src` 扩为 `packages`，支持 `.ts/.mts/.cts` 解析，并保留原有 complexity、dead-code、duplicate、static 与 documentation lane。
- 本体同步所有源码证据路径、模块/分层事实、SHACL source pattern 与 SPARQL 不变量；新增 `analysisLayer`/`coreLayer` 所有权并移除旧 `sharedModule` 反向依赖。
- 检测基线只更新 `configHash` 与 `generatedAt`，原因是指纹范围新增 `packages/**`、workspace、scripts 与 tsconfig；语料 hash、用例结果和检测阈值均未改变。
- analysis LOC 上限从 29,156 调整为 35,144（累计 +5,988），用于 IR core / lifting / 文本投影 / op CFG / dataflow、CPG graph / MLIR / verifier / CDG / DUG、concolic 输入、fuzz campaign、symbolic path branches / feasibility、cross-validation 证据形状、ProgramIR / program-analysis facade、数据流定义 / 状态 / finding、报告序列化 / 摘要、restore evidence 投影、call op、过程间调用图、完整污点分析链路的 TaintInfo / finding / CFG / reference / call-graph 显式类型契约，以及抽象状态键 / 值代数、表达式抽象求值、分支精化、抽象解释状态 / finding、符号共享值 / 上下文边界、模式扫描 finding / stats / CFG 站点索引、trace record / normalization / cross-validation 与 probe / seed / concolic / fuzz-plan 与 CPG index / neighbor / reachability / slice / PDG 查询与结构 CFG 节点 / 边 / 预算与 CPG assembler / stats / diagnostics 与 lattice / monotone solver / type-system result 显式类型契约；dataflow-support 与共享数据流定义在迁移同时去重旧 owner，净减少 62 行；effect-model 的 EffectSet / purity path 类型契约增加 60 行；CJIR op layout / role map / coverage 契约增加 59 行；lowering slot map / span / mutable operands 契约增加 123 行；verifier v1 / v2 diagnostic 与覆盖校验契约增加 102 行；symbolic evaluator / structural path / operator 契约增加 168 行；bounded symbolic executor / path / constraint / concolic 契约增加 300 行，随后提取共享 symbolic path accessor，净增 6 行；dynamic observation / coverage / taint / concolic validation 契约增加 217 行；CFA dominance / loop / SCC / call-reachability 契约增加 122 行；constraint collection / fact domain / contradiction / deduction 契约增加 181 行，并拆出 `constraint-types.ts` 以保持 `constraints.ts` 低于 1,300 行硬上限，净增 40 行；分析算法和测试语料未增加，运行时行为不变。各轮增量均有逐项注释和实测 LOC 证据，不以放宽阈值替代删除或重构。

#### 技术选型决策（2026-12-10）

- `docs/technology-selection.md` 已随实际实现修订：TypeScript strict monorepo 是已落地主方案；Babel 8、CJIR v2、`quickjs-wasi`、z3 与六阶段 V&V 保留。SWC / Oxc 全量替换、Rust 整体重写、MLIR 运行时、`vm` 默认化和浏览器默认 oracle 仍为拒绝条件。
- `packages/*/src` 的 legacy `.js` 迁移已完成；`tests/` 与 `scripts/` 保留 JavaScript 工具层。禁止用 `any`、`@ts-ignore`、`@ts-nocheck` 或无类型机械改名伪造 TypeScript 完成。

#### 精细化裁决日志与 `--decisions`（2026-12-10）

- 新增 `src/restore/model/decision.js`：定义 `DECISION_SCHEMA_VERSION = 1`、`MAX_DECISIONS = 10000`、`createDecisionLog()` / `recordDecision()` / `summarizeDecisions()` / `decisionHash()` / `toAudit()`。每条裁决是纯数据（`pass` / `kind` / `nodeType` / `start` / `end` / `ordinal` / `path?` / `verdict` / `check` / `code` / `evidenceHash?` / `evidence?` / `scope?`），`anchorId` 由 anchor 字段的 canonical JSON 哈希得到；同一 anchor 重复记录去重，冲突按 `reject > defer > accept` 收敛并累加 `conflicts`。
- `stats.js` 增加 `decisions` 日志与 `recordDecision()` 转发，`snapshotStats()` 输出保持不变；`rebuildBundle()` 以非枚举 `decisionLog` 暴露同一份内存日志，审计形状不变。
- `rebuildBundle()` 新增 `adjudication: "off" | "summary" | "full"`（默认 `summary`）：summary 输出 `schemaVersion` / `summary` / `hash`，`full` 额外输出按 `anchorId` 字典序排序的 `decisions`，`off` 完全不输出 `audit.adjudication`。`decisionHash` 绑定 `inputHash` / `sourceType` / `resolvedSourceType` / `stopReason` / `converged`；超过预算只截断序列化输出，`summary` 计数始终来自完整内存日志。
- 四个结构 pass 接入裁决：`pureStatements`（accept `effect-none`）、`deadBranches`（accept `constant-test`）、`deadBindings`（accept `unreferenced-binding-pure-init`）、`scalarPropagation`（accept `single-reaching-definition` / `op-facts`，并记录事实原因码与 `evidenceHash`）。`reject` 表示该 anchor 的变换被局部拒绝，不改变全局 `status` / `rejection`；`defer` 表示尚未裁决。
- `restoreProgram()` 合并 rebuild、verified reduction 与 fuzz 的裁决，输出顶层最终 `audit.adjudication`（绑定 `inputHash` / `outputHash` / `configHash` / `environmentHash`），并以非枚举 `decisionLog` 暴露同一份内存日志；rebuild 自己的聚合保留在嵌套 `audit.rebuild.adjudication`。`clean.js` 的 `rebindAdjudication()` 在 lint 失败与沙箱 revert / failure 路径保留 decisions，并按最终 input/output 重算 hash；正常路径沿用 restore 绑定。`adjudication.js` 新增 `fuzzDecision()`：可信 fuzz 反例记 `reject` / `check: "fuzz-differential"` / `code: "behavior-mismatch"`，`evidenceHash` 绑定首个反例摘要。`reduceVerified()` 接受可选 `options.decisions`，为 accept / reject / defer 与静态 `observable-write` 拒绝各记一条裁决；裁决 `evidenceHash` 统一为 `sha256:<hex>`（`equivalence.evidenceHash` 的裸 hex 只做字段规范化）；未传日志时行为与输出不变。
- CLI 新增 `--decisions`（证据类别，`rebuild` / `restore` / `clean`），映射为 `adjudication: "full"`；默认仍只输出 summary，完整 `decisions` 写入 `--audit` JSON。帮助文本、`docs/cli.md` 与模式 × 选项矩阵同步。
- V&V 与规格：新增 `tests/vv/validate/adjudication.js` 共享断言并接入 `validate/rebuild` / `validate/restore`（summary / full 形状、模式一致性、hash 绑定、局部 reject 语义、三次运行确定性、`evidenceHash` 小写 hex 与 `off` 三态）；decision 单元测试逐字段覆盖 input/output/config/environment hash 与 resolvedSourceType / stopReason / converged 的绑定敏感性；`docs/verification-validation.md` §5.3.1 与 `docs/restore-spec.md` R4.1 记录 decision schema、三态审计、hash 绑定与 `check` / `code` 约定（`check = 守卫族`，`code = 具体拒绝码`）；
- 新增 `tests/restore/adjudication-decisions.test.js`、`adjudication-rebuild.test.js`、`adjudication-restore.test.js`、`adjudication-clean.test.js`、`adjudication-pure-statements.test.js`、`adjudication-dead-branches.test.js`、`adjudication-dead-bindings.test.js`、`adjudication-scalar-propagation.test.js`、`adjudication-reduction.test.js`；本体新增 decision 组件、裁决守卫与局部拒绝 / 预算 / hash 绑定的可校验事实。既有输出、`status`、`rejection` 与默认审计形状不变。

#### Inline 间接调用 / 间接跳转恢复（Phase 2，2026-12-10）

- 新增 `src/restore/transformer/inline/indirect-callee.js` 及子模块：解析计算键成员调用，以及对象 / 数组 / 工厂 / 别名函数池的唯一目标；守卫覆盖多到达定义、可变绑定、getter / Proxy、`call/apply/bind`、`this` 敏感与函数身份逃逸，accept / reject 以 `read-only-table` / `callee-resolved` 记录。
- 新增 `src/restore/transformer/control-flow/indirect-jump.js` 及子模块：解析 `state = table[state]` / `switch (state)` 的唯一常量表与状态变量，拒绝动态写、非字面量键与不可投影入口，记录 `unique-table-and-state` / `entry-projected` 证据。
- 新增 `src/restore/transformer/analysis/indirect-shared.js`、`src/shared/ast-predicates.js` 与 `src/shared/boundary-values.js`，复用只读池、脚本全局写与 AST 形状判定；`function-inlining` / `resolve-function` / `fold-hybrid-constants` 只做接入所需的最小改动。
- 新增 `indirectCallPass` / `indirectJumpPass`，默认开启（`transforms.indirectCall` / `transforms.indirectJump`），位于既有 inline / dispatcher 之后、`scalarPropagation` 与结构删除之前；未命中候选时不写输出，固定点仍按代码字符串相等收敛。两个 pass 都是 `Program.exit` visitor，未修改 `buildPlugins()`。
- 语料与指标：19 个 indirect-call 用例（6 accept / 13 refuse）与 16 个 indirect-jump 用例（4 accept / 12 refuse）；canonical 指标要求 `programCanonicalExact && indirectPassEvidence`，关闭对应 transform 的对照组必须记录 0 条 accept。实测 `indirectCallCanonicalExactRate` / `indirectCallRefuseDecisionRate` / `indirectJumpCanonicalExactRate` / `indirectJumpRefuseDecisionRate` 均为 1，`oraclePassRate = 1`，证书 30/30。
- 新增 `tests/restore/indirect-callee.test.js`、`indirect-jump.test.js`、`indirect-call-integration.test.js`、`indirect-jump-integration.test.js`、`rebuild-indirect.test.js` 与语料生成器 `INDIRECT_CALL_VARIANTS` / `INDIRECT_JUMP_VARIANTS`；`validate/reconstruction` 同步记录上述六项指标并通过。

#### 封闭可验证的重构能力（Phase 3，2026-12-10）

- **Webpack unpacking**（`src/restore/transformer/bundler/webpack*`）：静态模块图、入口 roots、exports 槽位与 runtime require。没有 `return __webpack_require__(...)` 的 wrapper 在末尾补 `void 0` 以保持完成值；`return` 入口必须是最后一个 root，否则以 `return-root-not-last` fail-closed。
- **Browserify unpacking**（`.../bundler/browserify*`）：字面量 entry + 2 参数 wrapper、静态 `require` 与可解释 shim；动态 `require` / 异步 chunk 仍拒绝。
- **ES6+ syntax recovery**（`.../syntax/es6*`）：箭头函数、解构、模板串、简写属性、可选链与 `var` → `let` / `const` 的最保守子集；逐类守卫 `this` / `arguments` / `new` / `prototype` / 求值顺序 / 迭代协议。模板串由 `Program.enter` 保护；`shorthandPrePass` 在常量折叠前记录生产 accept。
- **Async/await reconstruction**（`.../async*`）：只处理原生 Promise 链，拒绝自定义 thenable 与 Promise monkey-patch，观察微任务与日志顺序；流水线顺序为 async 在 ES6+ 之前，避免 IIFE 候选被箭头化后跳过。
- **Class reconstruction**（`.../class*`）：只处理构造函数 + 原型方法的窄子集，静态拒绝 prototype / 构造器身份、描述符与 symbol 身份依赖。
- **TS helper recovery**（`.../typescript/helpers.js`）：仅 `__awaiter` / `__generator` / `__assign` / `__rest` / `__spreadArray` / `__read` / `__extends`；顶层 helper 默认保留，只恢复函数 / IIFE 作用域内的零引用 helper。新增 ES6 前的零引用 pre-pass，防止 helper 结构指纹被无关语法恢复污染。
- **契约内部绑定**（`src/restore/model/contract.js`）：新增 `internalBindings` 计划，允许 bundler 产生带稳定前缀 `__webpack_unpacked_exports_*` / `__browserify_*` 的顶层 `let` / `const`；未声明的增删仍 fail-closed，且不新增或删除顶层 `var` / `function` 全局属性。
- **语料自动发现与 benchmark**：`tests/reconstruction/cases/` 新增 `index.js` 与每能力 case 模块；`reconstruction.test.js` 校验注册顺序、case 形状与 provenance hash。新增六个能力的 canonical / refuse 指标（阈值均为 1），`async-await` / `class` / `typescript-helpers` 保持 `status: "open"`，只报告、不参与总状态门禁。
- 新增 `tests/restore/{webpack-unpack,browserify-unpack,es6-syntax,async-await,class-reconstruction,typescript-helpers,contract-internal-bindings}.test.js`、`tests/reconstruction/case-modules.test.js` 与 `tests/cli/cli.test.js`；全量 vitest 为 **157 files / 2971 tests** 全绿（新增 2 项 TypeScript 死代码 lane 的接受 / 拒绝测试）。

#### CJIR v2 V2-4 / V2-5：op 事实、投影与版本收敛（2026-12-09）

- 新增 `src/restore/transformer/analysis/op-facts.js`：基于 op 级数据流返回与 `facts.js` 同形的 `proven` / `unknown` 事实；`scalarPropagation` 新增默认关闭的 `opFacts` 选项，同语句先写后读的可证用例不再一律拒绝，冲突汇合、动态作用域与过期快照仍保守拒绝。
- `buildProgramIR` 现在同时构建 `ModuleIR` 并挂在 `ProgramIR.module`；`IR_VERSION` 升为 2；call op 记录增加内部 `v2OpId`，报告字段与顺序不变（export-surface / CPG / callgraph 测试逐字节通过）。
- 新增 `src/insights/ir-print.js`：确定性的 MLIR-like 文本投影，键按字典序输出。
- 新增 `tests/optimization/op-facts.test.js`（5 个用例）；`ir-v2.test.js` 增加打印测试；`ir-corpus.test.js` 冻结 6 个往返语料；`ir-cost.test.js` 提供 `analyzeProgram` 冷启动预算 lane；本体新增 `ir-print` 组件（INV-8 / INV-9 由 33 调整为 34），`loc-budget.test.js` 基线调整为 28,993。

#### CJIR v2 V2-3：op 级 CFG 与条件数据流（2026-12-09）

- 新增 `src/insights/ir-cfg.js`：从 Region 结构派生 op 级程序点（`n<id>`）与 `next` / `true` / `false` / `back` / `case` 边；`BlockStatement`、变量声明符、对象属性等定义时 Region 会被穿透，函数与类体不进入。
- 新增 `src/insights/ir-dataflow.js`：工作列表、按 op 的转移表、条件常量剪枝、状态汇合与预算。不同常量汇合直接退化为 `unknown`，避免循环里的区间无限增长；预算耗尽返回 `converged: false`。
- 行为覆盖：`if (true)` 只走可行分支并证明 `x = 2`；两分支同值汇合为常量、异值退化为未知；同语句先写后读保持未知；循环收敛后为未知；遮蔽绑定按 binding key 隔离；`with` / 直接 `eval` 下读取一律未知。
- 新增 `tests/analysis/ir-dataflow.test.js`（8 个用例）；本体新增 2 个 `cj:AnalysisInfrastructure` 个体（INV-8 / INV-9 由 31 调整为 33）；`loc-budget.test.js` 基线按实测 +832 调整为 28,812。

#### CJIR v2 V2-2：全部核心节点覆盖（2026-12-09）

- op 表扩展到全部 86 个非辅助核心类型：数组与空位（`jsir.none`）、解构模式、函数 / 箭头函数 / 生成器、类与静态块、`if` / 循环 / `switch` / `try`、对象字面量与方法、导入导出与模块说明符、`await` / `yield`。
- 新增 `stmt_or_expr` 与 `stmt_or_ref` 两种字段：`for` 的 init、`export default` 的声明、`for-in` / `for-of` 的左侧按子节点类型选择语句 Region 或表达式 / 引用操作数；lifting 按 Region 实际种类还原。
- 函数与对象模式的 `params` / `properties` Region 以引用角色降级，l-value 与 r-value 在 IR 中保持区分。
- 核心族 `family/pending` 透传记录降为 0；排除族与辅助类型仍按族原因透传。
- `ir-v2.test.js` 增至 35 个用例，覆盖上述语法的往返字节一致与 verifier 清洁；`loc-budget.test.js` 基线按实测 +460 调整为 27,980。

#### CJIR v2 V2-1：结构化 IR 骨架与 F0 族（2026-12-09）

- 新增 `src/insights/ir-core.js` / `ir-ops.js` / `ir-lower.js` / `ir-lift.js`：Op / Block / Region / Value 模型、表驱动的 op 布局与节点覆盖、AST → IR 的单一通用 lowering、IR → AST 的单一通用 lifting。直线代码按后序生成 op 与 Value；每个 Region 恰好一个 Block；`expr` / `exprs` Region 以 `expr_region_end` / `exprs_region_end` 终结。
- 三个平面分离：结构属性、trivia（`extra`、注释、位置原样搬运）与注解；未覆盖节点（JSX / TS / Flow / 实验性 / 未迁移核心类型）包装为 `jsir.unlowered`，保证每一阶段 `generate(lift(lower(ast)))` 与 `generate(ast)` 逐字节一致。
- 标识符 op 在 lowering 时以现有 binding table 解析 `binding` 与 `scope`；`createBindingTable()` 增加按 `binding.identifier` 节点身份的回退，使 `scope.crawl()` 之后重建 IR 仍得到相同的键。
- `ir-verify.js` 增加 v2 的结构、覆盖、绑定诊断（`ir/unknown-op`、`ir/operand-count`、`ir/operand-dangling`、`ir/region-kind`、`ir/trivia-overlap`、`ir/ref-context`、`ir/unlowered-covered`、`ir/dynamic-scope-binding` 等），仍只返回诊断、按 `(opId, code)` 排序；v1 的 12 个码保留给现有 callgraph 消费者。
- `ir.js` 新增惰性 `buildModuleIR(programPath, { table })`；默认 `analyzeProgram` 路径不变，`IR_VERSION` 仍为 1。
- 新增 `tests/analysis/ir-v2.test.js`（23 个用例）：往返字节一致、注释 / 括号 / 原始字面量 / directive / shebang 保留、确定性、只读且不 `crawl`、覆盖记录、透传拒绝、结构诊断排序、绑定键与 `scope.crawl()` 稳定性。
- 本体与门禁同步：新增 4 个 `cj:AnalysisInfrastructure` 个体（INV-8 / INV-9 由 27 调整为 31），taxonomy infrastructure 集合同步；`loc-budget.test.js` 基线按实测 +1,887 调整为 27,520，并在注释中记录与计划估算的差异。

#### 动态常量求值（2026-12-09）

- 新增 `collectDynamicConstantCandidates()` 与 `dynamic-constant-source.js`：在既有沙箱封闭表达式求值之上，允许表达式出现自由标识符，前提是 `createHybridAnalysis().resolveConstant()` 在当前快照证明其为**可字面量化原始常量**（唯一到达定义 + 抽象解释同一常量 + 符号可达且无分支分歧）。常量源码使用全新临时名（`__cj_dynamic_constant_N`）声明，避免严格模式保留字、遮蔽沙箱引导全局以及与用户代码 `__cj_*` 名字冲突；`closed-expression-safety.js` 默认行为不变（无 resolver 时仍是无自由标识符的封闭表达式）。同批为二元 / 逻辑 / 条件 / 一元表达式与字符串 / 数组 `length` 增加保守的结果种类推断，使 `(a + b).split(...)`、`s.length.toString()` 这类链式接收者也能进入白名单；种类推断只用于放行，最终值仍由沙箱实际求值，推断过宽最多导致沙箱失败并保持原样。
- `executeDecoderCalls` 新增 `dynamicConstants` 选项（默认开，仅沙箱路径）：证明器对每条递归跟随的标识符复查全局对象成员写别名（覆盖 `var b = a` 一类传递链，修复 `resolveConstant` 只检查最外层读取的漏洞）、拒绝只读全局 `undefined` / `NaN` / `Infinity` 与间接动态代码可写的全局 `var` / `let`，并在函数出现未绑定 `arguments` 时拒绝参数读取（sloppy 索引别名）；每个读取点只解析一次，解析总次数有独立预算（默认 256）；非原始值、`NaN`、`Infinity`、`-0`、对象 / 数组结果与沙箱失败一律保持原样。`expressionStats` 增加 `dynamicConstants` 子桶（候选 / 替换 / 失败 / 拒绝），`deobfuscateAsync` / `deobfuscateAsyncWithEvidence` / `cleanBundleAsync` 透传该选项；`rebuildBundle()` 与 `dynamicEval` 一样显式拒绝它，从不执行输入。
- 新增 28 个测试（`tests/dynamic-constant-evaluation.test.js`）：覆盖跨块 / 多常量 / JSON 投影 / `undefined` 常量 / 严格模式保留字绑定 / 临时名冲突 / 传递别名 / `arguments` 别名 / 计算键动态代码的接受与拒绝路径，以及重赋值、闭包写、TDZ、不可表示常量、非原始值、全局别名、原型污染、非白名单方法、`eval` / `with` 与单轮固定点差异；本体新增 `dynamicConstantGuard`（`guardCode: dynamic-constant-proven`）、`dynamicConstantSourceComponent` 与 `argumentsAliasComponent`，并同步 README、还原 / 清洁规格与沙箱证据说明。
- 已知边界：动态常量只解析标识符，不把任意只读表成员或调用结果当作常量；数组 / 对象常量仍由既有常量表与传播 pass 处理。该能力与 `foldHybridConstants` 有意重叠——两者共享同一证明来源，但动态常量在沙箱 pass 内直接完成求值，可在 `hybridFold:false` 或单轮固定点下减少一轮依赖。常量物化复用宿主侧 `evaluateConstant`，因此 `**` 与既有常量折叠一样继承引擎 ULP 差异；沙箱只保证 guest 内部一致。动态代码探测覆盖直接 eval / Function、静态全局成员、计算键全局分派与 `.constructor` 构造链；经 `Reflect.get` 等运行期数据流构造的间接调用不在静态可判定范围内，由 `clean` 的封闭运行时等价验证兜底。

#### 本体证据路径校验与导入边界不变量（2026-12-09）

- 新增 `cj:TransformPassSourceShape`：已登记的 `cj:TransformPass` 其 `cj:sourceFile` 必须位于 `src/restore/transformer/` 下。
- `check/ontology` 在原有 validate / lint / SHACL / ASK 不变量之外，查询图中全部 `cj:sourceFile` 并校验其指向仓库内的真实普通文件：缺失、绝对路径或 `..` 越界、经符号链接逃逸到仓库外、以及指向目录均以 `ontology-source-file-invalid` 失败关闭；`tests/vv.test.js` 覆盖接受与三类拒绝。
- 新增 `cj:cliImportBoundaryInvariant` 与 `cj:restoreImportBoundaryInvariant`，由 `check/lint` 的 `no-restricted-imports` 规则验证。

#### 混合分析优化、洞察硬化与优化验收 lane（2026-12-08）

- CFA 支配关系改为 Cooper–Harvey–Kennedy 直接支配者不动点，仅保存 O(V) 的 `idom`，支配查询用支配树区间编号做到 O(1)，支配深度用记忆化做到 O(V)；默认 `maxNodes=100000` 不再因初始支配集平方级内存而不可达（99,998 节点实测 0.26 s / 0.60 GB），未收敛仍失败关闭为 `cfa-dominator-budget`。`tests/analysis/cfa.test.js` 以完整支配集参考实现做差分验证。
- 约束收集完整性贯通到能力与裁决：`collectConstraints()` 返回 `complete: !truncated`，`investigate()` 把收集触顶透传为 `solveConstraints({ collectionTruncated: true })`，令求解器 `complete=false`、`stats.collectionComplete=false`，能力 `analyze/constraint-solving` / `deduce/constraints` 为 `false`，总体 `judgement.reasons` 记 `constraint-solving-incomplete`；收集触顶时不再输出 `proven-*`，只保留 `constraint-budget` 的 `low` / `inconclusive` 说明，restore 证据门面同步降级。
- 类型层只复用通过 `normalizeDynamicObservations()` 校验的动态证据：只有 `sourceHash` 绑定、`complete === true` 且未截断的观察才作为 `runtime:*` 证据；过期指纹、缺失指纹与不完整数据一律拒绝，记 `types-dynamic-stale` / `types-dynamic-evidence-incomplete`，`stats.runtimeRejected=1` 且类型层 `complete=false`。
- 包级入口导出 `investigate` 与 `INSIGHT_SCHEMA_VERSION`（当前为 `1`），报告以 `schemaVersion` 版本化；入口拒绝非对象 `options`、非对象 `insight` 以及非正整数的 `maxConstraints` / `maxDeductions` / `maxProbes` / `maxSeeds` / `maxFuzzCases`（抛 `TypeError`），不再静默回退默认预算。API 基线同步登记两个导出。
- 新增试验性 `transforms.scalarPropagation`（默认关闭）：在 dispatcher 还原与局部直线传播之后、结构删除之前，按 `createAnalysisFacts()` 的读取点快照事实（`proven` / `unknown` / `contradicted`）替换单一常量；读取点身份由 AST 节点、绑定 key 与 CFG 位置共同确定，提交后 `advance()` 推进版本，旧事实以 `stale-snapshot` 拒绝。事实层 / 守卫以 `same-node-write`、`closure-write`、`arguments-alias` 拒绝不可靠读取点；开启时 `audit.transforms` 增加候选 / 替换 / 快照 / 事实统计，关闭时保持原有三字段形状与默认输出。
- 有界 fuzz / 差分编排从 `runtime-instrument.js` 拆到新增的 `src/restore/runtime-fuzz.js`：探针 id 绑定分支源码位置，未覆盖方向按确定性边界变异生成反馈输入并复用同一用例预算（预算耗尽记 `runtime-fuzz-feedback-budget`）；候选存在时在相同输入、环境与观测面下分别未插桩执行原程序与候选，只把两侧完整且首个可观测差异记为可重放反例（`differential.counterexamples`），超时 / 截断 / 实参注入失败 / 插桩干扰归为 `differential.incomplete`。差分报告显式记录 `planned` / `executed` / `skipped` / `empty` 与覆盖。
- 新增 `src/restore/model/adjudication.js`：同一候选在等价验证通过后若 fuzz 未插桩差分发现完整可信反例，strict 模式回退原程序并以 `check: "differential"` / `code: "behavior-mismatch"` 记录拒绝，非 strict 降级 `unverified`；`incomplete`、超时与预算跳过不改变等价结论。`restoreProgram` 现在先收集动态证据再进入最终裁决。
- `--analyze` 的只读契约有可观测计数：`src/engine/sandbox.js` 新增 `engineCounters.sandboxCreations`，`tests/optimization/analyze-readonly.test.js` 断言分析路径不创建运行时、不执行输入且输入文件字节不变。
- 新增第 11 条 verify lane `validate/optimization`（`tests/vv/validate/optimization.js`）：覆盖 A01–A10、默认兼容、确定性、冻结语料与 20 对冷 / 热成本；`confirm` 新增 HA-01…HA-04、OP-01…OP-03、VV-01/VV-02 与 A01–A10 的需求映射，`accept` 的覆盖矩阵同步为 11 条 validate lane。新增 `tests/optimization/{facts,corpus,fuzz-feedback,analyze-readonly,scalar-propagation,known-counterexamples,held-out,intra-node-property,cfa-scale}.test.js`、`tests/restore/adjudication.test.js` 与两个基准脚本。
- 本体事实与不变量同步：新增 `analysisFacts` / `runtimeFuzz` / `adjudication` 组件、`scalarPropagation` pass 与 `scalar-fact-proven` guard、3 个已知反例 `KnowledgeEntity`、`investigate` 公共接口与 `validate/optimization` lane，validate lane 计数更新为 11（facts / schema / invariants 同步）；`ontology/shapes/cj-invariants.sparql` 的 12 条 ASK 不变量保持通过（12/12）。
- **已知限制**：试验路径未达发布门限——20 对冷 / 热配对实测冷 p95 ×1.327、热 p95 ×1.963（门限 ≤ +10%），RSS ×1.008 / ×1.000（门限 ≤ +15%）；`validate/optimization` 的 `COST` 因此记为 `skip` 且 `trialRecommended: false`，`transforms.scalarPropagation` 保持 opt-in，默认输出与检测基线不变。

#### 引擎去特征与浏览器平台补环境

- 新增 `intl` / `platform` / `webapi` / `stealth` 四个可组合 installer 并注册进 `INSTALLERS` 与 `DEFAULT_SHIMS`；`intl` 提供 en-US 基线、可确定性复现的 `DateTimeFormat` / `NumberFormat` / `Collator` / `PluralRules` / `RelativeTimeFormat` / `ListFormat` / `DisplayNames` / `Segmenter`、`getCanonicalLocales` 与 `supportedValuesOf`，`intl-formatters.js` 作为共享注入作用域的 helper（`e9167c5`, `5ea0a42`）。
- 新增 `prelude-date.js`：`Date` 的本地时间、`getTimezoneOffset`、`toString` / `toLocale*` 与 `Intl.DateTimeFormat` 使用同一配置时区；四个浏览器 profile 补充 `timezoneId` / `timezoneShort` / `timezoneName`，消除时区证据之间的矛盾（`e9167c5`）。
- `platform` 补齐 `DOMException`、`structuredClone`、`AbortController`、`Blob` / `File` / `FormData` / `FileReader` 与 `WebAssembly`（只校验 magic/version 并支持空模块语义）；`webapi` 补齐 `Notification`、`RTCPeerConnection`、`AudioContext`、`MediaStream`、`MessageChannel` / `BroadcastChannel`、`customElements`、`CSS`、`visualViewport`、`Navigation` 与 Chrome 侧 `scheduler` 的形状实现，`webapi-media.js` 承载媒体 / 音频 helper（`321dd37`, `cd94894`）。
- `document` 新增 `Node` → `Element` → `HTMLElement` → `HTML*Element` 元素层级、`Node` 类型常量与 `HTMLUnknownElement`；`document-canvas.js` 新增 `CanvasRenderingContext2D`、`WebGLRenderingContext`、`ImageData` 与 Canvas 元素形状，`getImageData` / `createImageData` 返回确定性空像素，不执行真实渲染（`a320d44`）。
- `navigator` 按 profile 分支属性存在性：Chrome 才暴露 `deviceMemory` / `userAgentData` / `connection` 与 `gpu`，Firefox 才暴露 `oscpu` / `buildID`；新增 `permissions`、`mediaDevices`、`storage`（StorageManager）、`serviceWorker`、`locks` 与 `userActivation`，`navigator.languages` 返回冻结数组（`349ef91`）。
- `crypto.subtle.digest` 提供纯 JS `SHA-256`（其余算法返回 `NotSupportedError`）；`performance` 补齐 `PerformanceTiming` / `PerformanceNavigation` / `PerformanceEntry` 与 `mark` / `measure` / `clearMarks` / `clearMeasures` / `getEntries*`；`screen` 新增 `ScreenOrientation` 标签，`mozOrientation` 仅 Firefox 暴露（`af39bfd`, `daab893`）。
- `stealth` 在最后运行：删除 `SuppressedError`、`DisposableStack`、`AsyncDisposableStack`、`Float16Array`、`Iterator`、非隔离上下文的 `SharedArrayBuffer` / `Atomics`，非 Firefox 额外删除 `InternalError`；按 profile 补齐 `window.chrome`（含 `csi` / `loadTimes` / `runtime`）、Safari 的 `window.safari.pushNotification` / `window.webkit`，以及 Firefox 的 `mozInnerScreenX/Y` / `mozPaintCount` / `scrollMaxX/Y` 表面，并清理引导期残留的 `__cj*` 全局（`67e5ce3`）。
- `Function.prototype.toString` 把 QuickJS 多行 native 源码统一为 V8 单行 `function f() { [native code] }`；`Error.stack` 经 `Error.prototype` getter 改写为 V8 浏览器格式（header + 页面 URL + 缩进，过滤宿主路径 / `__cj_` / `node:` / `quickjs` 帧）；用户代码脚本 URL 改用配置页面 URL，不再出现 `bundle.js`（`d85ef4f`, `6712860`）。
- 两个运行时统一删除 `Error.captureStackTrace`，`quickjs` 额外删除 `Error.prepareStackTrace`（`vm` 为过滤宿主栈帧保留）；解码沙箱新增最小去特征引导，执行前归一 native `toString`、清洗错误栈并清理 QuickJS 专有全局，脚本 URL 固定为 `https://example.com/`（`6712860`, `1e69fea`）。

### 变更（Changed）

#### 引擎观测扩展与 snapshot installer 兼容性（2026-12-10）

- **兼容性说明**：`buildSnapshotInstaller(baselineNames?)` 的实参现在可选；基线全局名改由 guest 安装期的 `Object.getOwnPropertyNames(globalThis)` 计算，避免宿主侧 `Object.keys` 受 `maxResultEntries` 截断后把内建误判为用户新增。传入的旧参数被忽略，`src/index.js` 公共导出与 `tests/vv/baselines/api.json` 形状不变，因此不构成包级 BREAKING。
- 观测面扩展：结果图与新全局的自有非枚举字符串 / 符号属性，以及非默认数据属性 / accessor 的 `enumerable` / `writable` / `configurable` 标志进入指纹；序列化边界上的函数 `name` / `length` 也被记录。环境对象内部非枚举状态、prototype / 构造器身份与 symbol 身份仍不观测；`restore.js` 的 limitation 收窄为 `environment-internal-non-enumerable-state-not-observed`。
- 数组空洞：`prelude-serializer.js` 从 `prelude.js` 抽出；guest 序列化把真实空洞编码为 `hole` 节点，宿主 `decodeArray()` 还原为真实空洞，`[ , 1 ]` 与 `[undefined, 1]` 在指纹中可区分，`array-holes-not-preserved` limitation 被移除。共享边界值提取到 `src/shared/boundary-values.js`。
- 文档同步：`docs/restore-spec.md` R3、`docs/clean-spec.md`、`docs/observation-gaps.md` 与 `docs/reconstruction-closed-scope.md` 的非枚举观测描述更新；Phase 3 验收报告的 open metric 门禁口径与 `HELPER_SOURCES` 哈希按 P3-J 最终工作树收敛（见 `docs/acceptance-phase3.md` 的 P3-K 复核注记）。

#### CLI 选项注册表单一事实源与分组帮助（2026-12-09）

- 新增 `src/cli/options.js`：`OPTION_SPECS` 的 **31** 条定义（**5** 个模式 + **26** 个选项，共 **34** 个 flag / 别名）一次登记 flag、类别、类型、归一化落点、适用模式与依赖；`parseArgs()`、`validateOptions()` 与 `HELP` 全部由这张表派生，`CATEGORIES` 的 **11** 个分组决定帮助文本的顺序与标题。此前 parser、校验与帮助各自维护一份清单。
- 模式判定收敛到 `resolveMode()` 单一入口：显式模式互斥（`--analyze` 保留专用文案，其余合并为 `mutually exclusive modes: …`）；无显式模式时 `--sandbox` / `--decode-strings` 推断 deobfuscate，否则取 `DEFAULT_MODE = "clean"`。此前分派按「显式 flag 或 sandbox / decodeStrings」判断、校验只看显式 flag，两者可以不一致。
- 校验改为表驱动：`--audit` / `--no-strict` 仅 rebuild / restore / clean，`--timer-horizon` / `--replays` / `--runtime-trace` / `--fuzz` / `--reduce`（及其两个预算）仅 restore / clean，`--sandbox` / `--sandbox-timeout` / `--decode-strings` 仅 deobfuscate / clean，`--analyses` / `--dynamic` / `--cpg` 仅 analyze，`--trace` 仍要求 `--insight`；`--sandbox-timeout` 新增要求 `--sandbox`，`--source-type` 由任意字符串收紧为 `script` / `module` / `unambiguous` 枚举。
- 新增 `src/cli/adapters.js`：把归一化模型投影为各库入口的扁平选项（`toDeobfuscateOptions` / `toRebuildOptions` / `toRestoreOptions` / `toCleanOptions` / `toAnalyzeProgramOptions` / `toInvestigateOptions` 共 **6** 个适配器）；CLI 默认的 **600000** ms 定时器排空窗口随 `DEFAULT_TIMER_HORIZON_MS` 迁入该文件，库侧默认（`maxTimerHorizonMs = 1000`）与各入口选项契约不变。缩减预算只写入已设置的键，未设置的一侧继续取库侧 **48** / **8** 默认值，`--reduce --reduce-candidates N` 不再因显式 `undefined` 跳过候选循环。
- `src/cli.js` 由 **880** 行降到 **361** 行，只保留编排（读文件 → 按 `mode` 分派五个 runner → 写文件或 stdout）与 `HELP` / `parseArgs` 的 re-export；导出集合与 arity 不变。`--max-rounds` 的帮助文案补上 `--sandbox` 快速路径的 8 轮默认值。
- `oxlint.config.ts` 的 CLI 导入边界从 `src/cli.js` 扩到 `src/cli/**/*.js`，抽取后的模块仍禁止直接 import engine / VM；本体新增 `cj:cliOptionsModule` 与 `cj:cliAdaptersModule` 两个模块个体，`cj:cliImportBoundaryInvariant` 的证据串同步。
- 新增 `docs/cli.md`（7 节）：模式推断规则、按用途分组的选项说明、**14** 行的模式 × 选项兼容矩阵（D / B / R / C / A）、`--dynamic` 观察文件与退出码判读。README 的文档分工段落改为「本文件是用户手册，拥有产品能力、快速上手、开发命令、目录结构与各 pass 边界」，CLI 用法改由 `docs/cli.md` 承载，`node src/cli.js --help` 仍是权威选项列表；`.github` 的支持 / 贡献 / PR 模板 / 单一事实源表同步。
- 移除 `.claude/hooks/atomic-commit-gate.sh`（**65** 行）与 `.claude/settings.json` 中的 `SessionEnd` hook：本地不再有「clean tree / 已推送 / CI 绿 / 仅 main」的收尾检查，收尾改由操作者显式驱动。
- 新增 `tests/cli/options.test.js`（**44** 个用例：spec 完整性、模式解析、模式适用性、归一化取值、选项依赖，以及 25 条「每个选项至少在一个允许模式中可解析」的参数化用例）与 `tests/cli/adapters.test.js`（**3** 个用例：各入口转发、verified 模式的定时器窗口、缩减预算不覆盖库侧默认值）；新增拒绝用例覆盖 `--rebuild --replays`、`--deobfuscate --timer-horizon`、`--deobfuscate --no-strict` 与 `--sandbox --fuzz`，`tests/cli.test.js`、`tests/analysis/cli.test.js`、`tests/rebuild/cli.test.js`、`tests/restore/cli.test.js` 的断言由 `parsed.options.*` 迁到归一化字段。V&V `cli.parseArgs.shape` 同步断言 `input` / `mode` / `parser`，不再要求已删除的 `options` 键。

  > **BREAKING**：`parseArgs()` 的返回值由 `{ input, output, options }` 改为归一化模型 `{ input, output, mode, meta, parser, format, analysis, engine, sandbox, verification, evidence, reduction, transform }`；同时此前被静默忽略的组合改为 fail loudly——`--insight --sandbox`、`--sandbox --audit`、`--sandbox --reduce`、`--decode-strings --runtime-trace`、deobfuscate 模式下的 `--no-strict`、rebuild / deobfuscate 模式下的 `--timer-horizon` / `--replays`、未给 `--sandbox` 的 `--sandbox-timeout`，以及非枚举值的 `--source-type`；多模式冲突的错误文案统一为 `mutually exclusive modes: …`。依赖旧返回结构或旧静默行为的脚本需要改用归一化字段并补齐模式。

#### CJIR v2 设计、规格与开发计划（2026-12-09）

- 新增 `docs/analysis-ir-design.md`（设计）与 `docs/analysis-ir-development-plan.md`（开发计划），参考 [google/jsir](https://github.com/google/jsir)：每个 AST 节点一个 op、表达式值为 SSA 结果、Region 表达控制流、`generate(lift(lower(ast)))` 与 `generate(ast)` 逐字节一致的可逆不变量、op 级流敏感条件数据流。
- `docs/analysis-ir.md` 原地重写为 CJIR v2 规格：三平面模型（结构 / trivia / 注解）、单一 `jsir` dialect 的 op 集合、节点覆盖不变量、verifier 诊断码、`IR-01`–`IR-62` 需求与逐刀 LOC 上限。v1 仍有效的合同（模型、12 个诊断码、H1–H4、CPG / 洞察投影）移入附录 A 并附 v1→v2 决策映射；v2 代码尚未落地，当前实现仍是 v1。
- 本体复核：本次只有文档变化，没有受影响的事实；按「词汇不得先于代码」，逐刀的本体增量登记在开发计划第 9 节，随代码落地时提交。
- `docs/program-analysis.md` 与 `README.md` 的 CJIR 条目增加指向 v2 设计与计划的链接。

#### 代理上下文、设计文档与本体事实收敛（2026-12-09）

- `.claude/CLAUDE.md` 与 `.github/copilot-instructions.md` 收敛为指向根 [AGENTS.md](AGENTS.md) 的指针；删除 `.claude/rules/` 与 `.github/instructions/` 下的规则文件；`AGENTS.md` 改为按变更类型路由的判断与证据说明。
- 移除 `.claude/settings.json` 的 `SessionStart` hook 与 `.claude/hooks/cj-tools.sh` 的 `session-start` 分支；`pnpm-workspace.yaml` 关闭 ultracite 项目 skill 并移除 `.claude/skills` 目录声明。
- 删除已归档设计文档 `docs/call-op.md`、`docs/call-ops.md`、`docs/codebase-95-iteration-plan.md` 与 `src/README.md`；`docs/analysis-ir.md`、`docs/clean-spec.md`、`docs/program-analysis.md` 精简为当前契约并链接到测试 / 阶段 / 本体。
- 本体事实与形状刷新：各 `cj:Layer` 的 `cj:sourceFile` 改指真实源码入口；移除 `cj:srcReadmeDoc`；更新 `cj:agentsDoc` 与 `cj:checkOntologyLane` 描述。
- `oxlint.config.ts` 为 `src/cli.js` 禁止 engine / VM 导入，为 `src/restore/restore.js` 禁止 transformer 导入。

#### 混合分析模块边界与 V&V 形状（2026-12-08）

- `src/restore/runtime-instrument.js` 收敛为插桩 / trace 采集，`runFuzzing` 与未插桩差分编排移入 `src/restore/runtime-fuzz.js`；`restoreProgram` 先收集动态证据再进入 `decideStatus`，`collectRuntimeTrace` / `runFuzzing` 的探针结果新增 `probeMap`（id → 源码位置）。
- `rebuildBundle` 的 `TRANSFORM_IDS` 加入可选 `scalarPropagation`，默认关闭；固定点内每轮使用同一源码指纹，开启时 `audit.transforms` 增加标量字段，关闭时审计形状与默认输出保持不变。
- 洞察能力汇总从 `insight.js` 移到 `insight-taxonomy.js#summarizeCapabilities`；能力状态继续由实际层完整性推导（内部重构，输出形状不变）。
- 类型层动态证据契约收紧为只接受归一化结果，`stats` 增加 `runtimeRejected`；`docs/insight-engine.md` 与 `docs/program-analysis.md` 同步记录快照事实、拒绝原因码与 CFA 规模基线。
- V&V `verify` 的 `03-verify.json` 增加 `differential` 汇总（`planned` / `executed` / `skipped` / `empty` / `coverage`）；validate lane 计数由 10 增至 11，`tests/vv/config.js`、`accept` 覆盖矩阵与 `docs/verification-validation.md` 同步。
- 分析模块 LOC 预算由 25,450 提升到 25,750（+300，2026-12-08 实测 25,633），本次能力增量记录在 `tests/analysis/loc-budget.test.js`。
- 文档同步：更新 `README.md`、`docs/insight-engine.md`、`docs/program-analysis.md`、`docs/verification-validation.md`、`docs/bundle-rebuild.md`、`docs/call-op.md`，并新增 `docs/hybrid-analysis-optimization-spec.md` 与开发计划。

#### 可验证性与冗余收敛（2026-12-07 重新打磨）

- V&V 收紧为 fail-closed：缺失检测基线由 `info` 升为 `error`；测试套件结果不可用时分类 lane 失败而不是 `skip`；`validate/static-analysis` 检查 0 个用例即失败；strict 模式下任何 `skip` 阈值使 evaluate 失败；语料无残留特征时消除率记为不可用而不是 100%。
- `test.minTests` 由 1750 提升到 2080（实际 2093）；`tests/vv/baselines/test-files.json` 补齐 `tests/analysis/insight.test.js`、`tests/restore/insight.test.js`、`tests/restore/runtime-instrument.test.js` 的逐文件下限。
- `tests/vv/config.json` 收敛为显式覆盖（`test.minTests`、`reconstruction.count`），不再复制 `config.js` 的全部默认值；合并后的有效配置与配置哈希保持不变。
- rebuild 的结构删除 pass 现在排在 `protectDirectives` 之前，并由 `transformOptions()` 断言保护 pass 仍最后执行；三类结构删除（纯语句 / 死分支 / 死绑定）合并为一个 `Program.exit`，动态作用域扫描从 3 次降为 1 次；幂等性改为固定点收敛的直接推论，删除每轮重建多跑的一次 25-pass 复核，性质测试继续断言 `rebuild(rebuild(x)) === rebuild(x)`。
- 确定性预算：解码沙箱与 QuickJS 封闭运行时把 `timeoutMs` 换算为固定中断 tick（`src/engine/runtime/limits.js#INTERRUPT_TICKS_PER_MS`），中断判定不再读取墙钟；`collectGlobalTaint()` 增加按轮次失效的整程序 memo，同一轮内 20+ 次调用共享一次遍历。
- 固定点策略收敛到 `src/shared/budgets.js`：同步 4 轮，沙箱 / rebuild / reduction 8 轮；`stopReason` 统一为 `converged | cycle | max-rounds`，deobfuscate 返回最后状态，rebuild 映射为 `not-converged` 并回退。声明单一化改为在声明合并之前运行，避免 merge 产出的多 declarator 被 normalize 立刻拆回。
- 两个运行时共享的定时器 / 日志排空规范化移入 `src/engine/runtime/normalize.js`；删除未引用的 `SNAPSHOT_CALL`、`isFalseyKnown`、`isSameTerm` 导出。
- 文档同步：README 的仓库内相对链接改为 GitHub 绝对 URL（npm 包只含 `src/`）；IR 进度、`--no-strict`、`--max-rounds` 与 CHANGELOG 推送表边界按当前实现修正。

#### 打包与运行时契约（2026-12-07 工程审计）

- `package.json` 新增 `dependencies`（Babel 运行时 5 个包 + `quickjs-wasi` + `oxlint`）与 `files` 白名单，发布 tarball 从 487 个文件收敛到 `src/` + 根 README + LICENSE + package.json（连同 src 内的模块 README，当前 234 个文件）；补 `LICENSE`（ISC）、`exports`、`repository/homepage/bugs/keywords` 与 `engines.node`（`^22.18.0 || >=24.11.0`，与 Babel 8 的 engines 交集一致）。
- CLI 新增 `-v, --version` 与 `--option=value` 写法；`--trace` 现在要求同时启用 `--insight`（避免被静默忽略），默认 clean 也接受 `--runtime-trace` / `--fuzz` / `--insight`。

  > **BREAKING**：此前 `--analyze --trace` 在未启用 `--insight` 时会被静默忽略；现在任何模式使用 `--trace` 都必须显式搭配 `--insight`，依赖旧行为的脚本需要补上该参数。

- 测试门禁只统计真正执行过的断言：skipped / todo 一律失败；suite lane 要求每个显式配置的测试文件存在且非空。
- GitHub Actions 全部固定到 40 位 commit SHA（新增 `check-action-pins.mjs`）；Release 拆分为只读 verify 与最小权限 publish 两个 job，并在发布前从 tarball 安装后跑 CLI / 库入口冒烟。
- CI 在 pull_request / merge_group 时从 base 提交覆盖 `tests/vv` 与 `assert-stage.mjs`，gate 要求 `needs.vv.result == 'success'`；新增 Node `22.18.0` 兼容性 job，执行 `engines.node` 声明的下限。
- `accept` 阶段校验 manifest 的 `contentHash` 与当前 worktree 一致，拒绝自洽但过期的证据；CLI 报告中的 BigInt 以 `"<n>n"` 序列化，`requireValue` 拒绝下一个 flag 充当值；`ontology/facts/cj-facts.ttl` 登记 `cj:versionCommand` 并把 `--trace` 描述改为依赖 `--insight`。
- WASM 加载器移入 `src/engine/runtime/quickjs-wasi.js`，`src/utils/quickjs-wasi.js` 变为兼容 re-export；依赖方向恢复为 `utils → engine` 单向。

- `ENVIRONMENT_VERSION` 由 **1** 增至 **2**；`buildEnvironmentSource` 以对象参数传入跨模块 helper（`__cj_helper_bag`），避免宿主打包器把跨模块引用改写成 import 绑定而令注入源码在 guest 内失效（`d25a5fe`）。
- 对抗性探针由 **54** 条增至 **64** 条，新增 `codec.sha256`、`dom.canvas-surface`、`dom.element-classes`、`identity.browser-apis`、`identity.intl`、`identity.profile-presence`、`identity.timezone-consistency`、`isolation.engine-globals`、`isolation.native-source`、`isolation.stack-v8-shape`（`de593dc`）。
- `core` 删除全局对象自有的 `Symbol.toStringTag`（不再残留 `"global"`，改由 `Window.prototype` 提供 `[object Window]`），新增 `crossOriginIsolated` / `originAgentCluster`，并为 `MediaQueryList` 与 `History` 补 `Symbol.toStringTag`（`2b8c938`）。

### 修复（Fixed）

#### Release 发布作业缺少仓库检出（2026-12-10）

- 修复 `Release` 的 `publish` job 在未检出仓库时执行 `gh release create --generate-notes` 而失败（`fatal: not a git repository`）：现在按发布 tag 检出完整历史，再生成 release notes、证明并上传 tarball / SBOM / 校验和。

#### 只读全局绑定不得作为常量（2026-12-09）

- 修复程序作用域 `var undefined / NaN / Infinity = ...` 被当作常量初始化器的错误折叠：这些名字是只读全局属性，sloppy 脚本中的赋值静默失败，strict / module 在运行期抛错，读取点仍然是内建值。此前 `var undefined = "x"; [undefined].join("")` 会被局部传播 / 混合分析折成 `"x"`（原程序结果为 `""`）。
- 修复落在所有常量证明消费方：局部常量传播不再把这类绑定放入环境；`resolveConstant()` 在解析标识符时直接放弃（同时覆盖混合折叠与动态常量求值）；事实层 `queryConstant()` 返回 `unknown` 并给出稳定原因码 `non-writable-global`（scalar 传播记为 `scalar-non-writable-global`）。函数作用域的同名局部绑定语义正常，仍可折叠。
- 回归测试覆盖 `tests/constant-propagation.test.js`、`tests/hybrid-fold.test.js`、`tests/optimization/facts.test.js` 与 `tests/dynamic-constant-evaluation.test.js`，并同步本体已知反例 `known-counterexamples/non-writable-global`、README 与程序分析文档。
- 同批修复解析器层的两类别名漏洞：`resolveConstant()` 现在对每条递归跟随的标识符复查全局对象成员写（`var a="abc"; globalThis.a="xyz"; var b=a;` 不再把 `b` 折成旧值），并把 sloppy `arguments[i]` 参数别名判定移入共享 helper，混合折叠 / 解码实参 / 动态常量求值共用同一门禁；`isDynamicCallee` 同时识别计算键全局分派（`globalThis[key](...)`）与 `.constructor` 构造链，`hasDynamicCode` 覆盖间接动态代码入口。存在动态代码入口时，局部传播、事实层与混合分析不再把程序作用域可写 `var` / `let` 当作常量（`dynamic-code-global-write`），函数局部 / 模块绑定不受影响。

#### 洞察完整性与标量传播反例（2026-12-08）

- 修复约束收集触顶仍报 `complete:true` / `sound-within-bounds` 的 fail-open：`constraints-budget` 现在贯通到求解、能力与总体裁决，收集触顶时不输出 `proven-*`，只保留低置信度 `constraint-budget` 披露；`createRestoreEvidence()` 的 `complete` 与 `judgement.reasons` 同步降级。
- 修复类型层接受过期 / 不完整动态证据：只有 `sourceHash` 绑定且 `complete === true`、未截断的归一化观察进入类型事实；过期指纹、缺失指纹与不完整数据一律拒绝并失败关闭。
- 修复标量传播的已知错误改写：`function f(p){let x=1;return (p ? x=9 : x=8)+x}`（原函数 18/16，候选曾 10/9）及短路赋值变体不再把末尾读取替换为初始化值；同节点先写后读（`scalar-same-node-write`）、getter / IIFE 闭包写（`scalar-closure-write`）与 `arguments` 参数别名（`scalar-arguments-alias`）均保守拒绝。6 个反例 × 4 条入口（静态 rebuild、无 fuzz restore、有 fuzz restore、clean）共 24/24 通过，并进入 `tests/optimization/corpus.json` 的 20 例冻结语料（cross-block 3 / dead-branch 1 / reject 14 / regression 2）。
- 修复 fuzz 未插桩差分只写入审计、不参与最终裁决：可信反例现在按 `check: "differential"` / `code: "behavior-mismatch"` 参与 strict 回退，非 strict 降级 `unverified`；`incomplete`、超时与预算跳过不改变等价结论。

#### 封闭运行时与 fail-closed（2026-12-07 工程审计）

- 引擎拒绝执行（source too large / sandbox disposed）显式标记 `truncated`，`restoreProgram` 自动放大 `maxSourceLength` 覆盖实际比较文本；超大 bundle 不再被当作“等价”而未执行。
- `verifyEquivalence` 直接拒绝 `vm` 运行时的等价结论（inconclusive）；Date 字符串解析不再读取宿主时区，统一使用配置偏移；关闭运行时的 `__cj_snapshot` 在用户代码执行前被宿主捕获并删除；`vm` 运行时的异步 rejection / 微任务异常被捕获进 `asyncError` 而不是终止宿主进程。
- 序列化侧 TypedArray 构造器改为白名单，guest 无法再通过伪造 `constructor.name` 实例化宿主全局；解码沙箱的 atob/btoa 改为 guest 内纯 JS 实现，不再泄漏宿主路径；直接解码执行与候选收集加入计数 / 字节预算。
- CLI 拒绝输入 / 输出 / audit / trace 路径冲突，并以临时文件 + rename 原子写入；非 UTF-8 输入显式失败而非静默替换；`cleanBundle` 的 `decodeStrings` / `dynamicEval` 覆盖被如实记录而不是抛错。
- 常量传播把解构初始化视为外部副作用；`isStaticInitializer` 拒绝隐式 ToPrimitive / ToString / iterator 位置；`describeObservable` 不再在深度 16 静默截断；guest 改写 `Array.prototype.slice` 不能再清空日志。
- insights：class 的 heritage / 计算键 / 字段初始化 / static block 进入引用图；全局读取不再误判为闭包；`unknown` 观测阻止不健全的 proven 推导；路径局部符号剪枝不再冒充全局不可行；trace 类型匹配不再按同名跨函数归类；restore 证据截断时 `complete=false`。
- V&V：`check/ontology` 在 `conforms:false` 时失败；`check/documentation` 把缺失 JSDoc 升级为错误；V&V 入口在旧 Node 上不再静默退出 0。
- 关闭运行时泄漏的定时器计数包装现在也会被 `Function.prototype.toString` 归一为 native，并把 `setTimeout` / `setInterval` / `clear*` 的 `length` 校正为 0；`ENVIRONMENT_VERSION` 升至 **3**。
- 解码沙箱候选拒绝 `Date` / `performance` / `Math.random` 依赖，重放确定性不再依赖“两次执行碰巧相同”；CFA 在循环体预算截断时 `complete=false`。
- `packageManager` 固定为 `pnpm@12.26.0`，CI 的 pnpm 输入同步为精确版本。
- Ontology Stop gate 改用独立临时 data dir（检查内容不变），避免与长期运行的 `open-ontologies` MCP server 争用持久化 store 的单写锁而导致 gate 永远失败。

- 关闭 QuickJS native 源码格式 / 错误栈对解释器的暴露：统一单行 native 源码、V8 栈形状、页面 URL 文件名，并清除 `Error.captureStackTrace` / `Error.prepareStackTrace` 等宿主专有 API（`6712860`, `1e69fea`）。
- 修正 `navigator.pdfViewerEnabled` 的文档描述：实现对所有 profile 都暴露该属性，README 与验证契约不再把它列为 Chrome 专有（`349ef91`, `4ca5964`）。

### 测试与文档（Tests & Docs）

#### 代理文本消融实验工具（2026-12-09）

- 新增 `tests/agent-text/` 代理上下文文本消融实验工具：`prepare.py` 生成独立干净仓库，`worker.py` 并行运行非交互 worker，`grade.py` 运行确定性探针与盲评，`audit.py` 审计读取与污染，`probes.mjs` 承载 `--` 分隔符的接受 / 拒绝探针，`protocol.json` 固定任务、三组条件与选择规则。该目录仅用于实验，不属于发布包。

#### 回归测试与文档（2026-12-07 工程审计）

- 新增回归覆盖：超大源码 truncated、快照钩子不可见、Date 时区确定性、TypedArray 白名单、CLI 路径冲突 / 非 UTF-8、解构副作用、class 引用、路径局部剪枝、unknown 观测、`cleanBundle` 覆盖记录；`pnpm test` 2092/2092（114 文件）。
- 文档修正：`src/README.md` 的 `analysis/` → `insights/`；`docs/call-op.md` 标记为历史设计并给出当前事实；`docs/restore-spec.md` 与 `src/restore/README.md` 补全 `equivalence.status` 联合；`docs/insight-engine.md` 说明 `--trace` 依赖 `--insight`；engine README 修正 `InternalError` / Canvas 限制；V&V 文档同步 differential 36 与测试计数；GITHUB.md 将阶段文件名 owner 改为 `tests/vv/stage-order.js`。

- 新增 `tests/engine/stealth.test.js`（8 项）：解释器专有全局与 V8 宿主 Error API 移除、native 源码归一、V8 栈形状、确定性 Intl 与时区一致、navigator profile 存在性、DOM / Canvas / 平台形状、64 条探针集，以及解码沙箱的同一去特征面；逐文件测试基线同步登记（`de593dc`）。
- 本地验证（上一引擎去特征批次）：`pnpm vitest run` **2077/2077**（114 文件）、`pnpm vv:detect` **13/13**（0 warn、0 drift）、`pnpm engine:verify` 两个运行时各 **64/64**（`sharedDigest` 与 `environmentHash` 一致）。
- 同步 `docs/engine-verification.md`（新增 **PO-8 去特征面**，更新 PO-3 / PO-6 / PO-7、证据计数与已知缺口）、`src/engine/README.md`（installer 列表、去特征层与限制）、根 `README.md`（installer 清单与探测计数）与 `docs/verification-validation.md`（`validate/engine` 计数）；`ontology/facts/cj-facts.ttl` 新增 8 个引擎组件、`verifyComponent` 54→64，并更新沙箱描述（`4ca5964`, `e0f7c24`）。

## [1.0.0] - 2026-12-07

> 说明：首个正式版本，汇总 `3e5337b` 起的全部开发记录（下方按日期归档的条目为预发布历史）。发布前本地 `pnpm vv` 与打标签后的 Release workflow 均复核完整六阶段 V&V。

### 新增（Added）

#### 沙箱动态求值与固定点驱动

- 扩展 `executeDecoderCalls` 沙箱 pass：在原有解码函数 / 前导重放 / 原生源码字符之外，收集并求值**封闭纯表达式**（`"olleh".split("").reverse().join("")`、`atob("...".replace(...))`、`JSON.stringify([1,2].slice(1))`、`Object.keys(...).join("")` 等），把可字面量化的原始值回填到读取点；候选要求无自由标识符、无 `this` / `arguments` / `eval` / `with` / 可选链 / 赋值 / 函数创建 / RegExp，全局名同时检查遮蔽与全局成员写证据，原型污染时整体禁用；结果非原始值、沙箱抛错或位于写目标 / 被调位置时保持原样。仅 `--sandbox` 路径启用，`dynamicEval:false` 可关闭表达式类。
- 新增 `src/shared/fixpoint.js`（`iterateToFixpoint` / `iterateToFixpointAsync`）：所有流水线共用“上一轮输出 === 本轮输出”的终止语义；非相邻重复状态判为振荡并返回重复前状态，`maxRounds` 返回最后一次输出。`runPipeline` / `runSandboxPipeline` / `rebuildBundle().runToFixpoint` 统一改用该驱动；沙箱证据新增 `stopReason` 与 `expressionStats`（候选 / 替换 / 失败 / 拒绝计数），`audit.prepare.dynamicEval` 同步记录。
- 收紧全局 / 原型改写证据：`decodeCall` 现在同时检查全局成员写（`window.atob = ...` / `Object.assign(globalThis, ...)`）；`collectGlobalTaint` 识别 `Reflect.set` / `Reflect.defineProperty` 对原型对象的写入，并把 `Object.getPrototypeOf(..)` 等派生原型纳入原型污染判定。
- `rebuildBundle()` 继续拒绝 `dynamicEval`（与 `sandbox` / `reduce` / `decodeStrings` 同一 fail-closed 纪律），从不执行输入；`cleanBundle` 的沙箱预处理把动态求值计数作为只读证据记录。
- 新增 `src/restore/transformer/expression/closed-expression.js`、`closed-expression-allowlist.js`、`closed-expression-safety.js`、`src/shared/fixpoint.js`，以及 `tests/dynamic-evaluation.test.js`、`tests/fixpoint.test.js` 与 V&V 语料 `sandbox/closed-expression`；`pnpm vv` 全量 ACCEPTED（2061/2061 tests、39/39 verify cases），detection baseline 随新语料与输出变化刷新。

#### JSON 字面量投影扩展

- `resolveJsonLiterals` 现在折叠 `JSON.stringify(JSON.parse(<常量>).<静态链>)`：覆盖 `.a`、`.length`、`[1]`、裸 `JSON.parse("1")` 以及对象 / 数组结果。因为值被 stringify 消费、不暴露身份，静态链终点允许对象 / 数组；动态输入、replacer / reviver、JSON 写入或原型 `toJSON` 改写仍整体拒绝。
- 新增 `tests/json-literal.test.js` 投影用例、根对象等价性与间接 `toJSON` 改写拒绝测试；`tests/reconstruction` 的 JSON 用例提升到 35 个 expression case（7 个 JSON 变体），V&V reconstruction lane 同步提升到 35。100-case sweep（`node tests/reconstruction/cli.js --count 100 --seed 12345 --json-literal`）：json-literal canonical 0.6 → 1.0，oracle 97.9% → 100%，status open → pass。

#### 重建基准证明覆盖

- `tests/reconstruction/expression-core.js` 在整数证明语义中按 JS ToNumber 处理一元 `+` / `-` 的布尔操作数（`If(bool,1,0)`）；`double-negative` 生成的 `- -(!(...) && ...)` 不再触发 `ProofSubsetError`。seed 12345 / count 100 sweep 从崩溃变为 PASS（canonical 0.96、oracle 1、certificates 1）。

#### 代码属性图（CPG）

- 新增 `analyzeProgram(source, { cpg: true })` 与 CLI `--analyze --cpg`：把 CFG、Reference Graph、Call Graph、may DUG / DFG、CDG 与 PDG 投影成一张带类型的 JSON 图；默认报告不变，只有显式请求才附加 `report.cpg` 与 `report.summary.cpg`。
- 新增 `src/insights/cpg.js`（装配）、`cpg-graph.js`（节点 / 边分配与预算）、`dug.js`（定义 / 使用 / may def-use）、`cdg.js`（CHK 后支配者 + FOW 控制依赖）、`cpg-query.js`（may 切片、def-use 链、callers / callees）与 `cpg-verify.js`（结构校验）；全部登记为分析基础设施，不新增 MECE 分析层。
- 新增 `cpgBackwardSlice` / `cpgForwardSlice` 等查询 API；切片始终携带 `cpg-slice-may`，预算截断与闭包 / 字段 / 异常边界显式失败关闭。
- 新增 `docs/cpg.md`（schema、稳定 id、CDG / DUG 语义、切片与 Joern 对应关系），并在 `docs/program-analysis.md`、`docs/analysis-ir.md`、`src/insights/README.md`、`README.md` 与本体中同步。
- CPG cut 当时的分析模块 LOC 预算为 18,256（后续洞察引擎 cut 更新为 25,157）；本体 `cj:AnalysisInfrastructure` 由 9 个增至 15 个，INV-8 / INV-9 同步。

#### 洞察引擎（Insight Engine）

- 将 `src/analysis/` 重命名为 `src/insights/`，同时更新 `src/`、`tests/`、`docs/`、`ontology/`、`oxlint.config.ts` 与协作模板中的路径；`tests/analysis/` 作为测试目录保留。
- 新增 `investigate(source, options)`（`src/insights/insight.js`）：复用一次 `runAnalysis()` 的 CFG / IR / 分层原始结果，输出带 `evidence` / `explanation` / `confidence` / `verdict` 的洞察与总体 `judgement`（`sound-within-bounds` / `degraded` / `contradictory`）。
- 新增八个洞察动词与 MECE 能力分类：`insight-taxonomy.js`（22 项能力、依赖无环、结构校验），不新增 `ANALYSIS_IDS` / MECE 分析层。
- 新增 `cfa.js`（支配、自然循环、SCC、可归约性、沿已解析调用的函数可达性）、`constraints.js`（路径作用域约束求解、全局 may 推论、opaque 披露）、`type-system.js`（绑定级抽象类型、函数效果摘要、不可调用调用诊断）与 `probe-plan.js`（探针、确定性模糊测试语料、concolic 种子与路径预言）。
- 新增 `cpg-mlir.js`：把 CPG 渲染成确定性的 MLIR-like 文本（`module @"cj.cpg"`、`cpg.*` op、`cpg.edge`、`!cpg.*` 类型）；采用 MLIR surface 契约，不依赖 LLVM/MLIR 运行时。
- 新增 CLI `--analyze --insight`：输出洞察引擎 JSON（八动词、能力、证据、解释、探针计划与裁决）；`--cpg` 额外嵌入完整分析报告。
- 新增 restore 集成：`restore-evidence.js` 把 `investigate()` 压缩为 `audit.insight`（judgement / candidates / probes / seeds），`rebuild` / `restore` / `clean` 通过 `--insight` 可选启用；`program-analysis.js` 成为 restore 混合分析的共享 CFG / binding table / 惰性分层缓存门面，`hybrid-analysis.js` 不再直接 import 六个分析模块。
- 新增静态 / 动态 / 混合覆盖：`patterns.js`（AST 模式匹配）、`trace.js`（运行时调用 / 值 / 污点交叉验证）、`fuzz.js`（有界 concolic 模糊测试战役）；CLI 新增 `--analyze --trace <file>`，`--rebuild/--restore/--clean --trace <file>` 写入 `audit.insight.trace`。`verified-reduction` 使用 `audit.insight.candidates` 调整候选尝试顺序，最终仍只接受 quickjs 重放等价。
- 新增真实动态执行：`src/restore/runtime-instrument.js` 对内存副本做 `__cj_*` 探针插桩，在 quickjs 封闭运行时执行，采集调用 / 分支 / 参数值 / 值流污点；`--restore/--clean --runtime-trace` 写入 `audit.runtimeTrace`，`--fuzz` 执行 concolic campaign 并记录异常与真实分支覆盖到 `audit.fuzz`。磁盘文件与输出代码不变。
- 动态侧仍只消费调用方注入的纯数据观察；probe / fuzz / concolic 输出计划与预言，不执行输入、不创建 VM、不插桩。注入的运行时全局值 / 函数实参还会作为 `runtime:global` / `runtime:argument` 证据补充类型系统（动态辅助静态）。
- 新增 `docs/insight-engine.md`，并同步 `docs/program-analysis.md`、`docs/analysis-ir.md`、`src/insights/README.md`、`README.md`、`AGENTS.md` 与本体。
- 分析 / 洞察模块 LOC 预算更新为 25,157；本体 `cj:AnalysisInfrastructure` 由 15 个增至 27 个，INV-8 / INV-9 同步。

#### 协作入口与模板

- 新增 `.github/GITHUB.md`，作为协作层、自动化层与治理层的入口地图，并明确 README / AGENTS / ontology / `tests/vv/config.json` 仍是各自事实的唯一 owner。
- 新增 `CONTRIBUTING.md`、`CODE_OF_CONDUCT.md`、`SECURITY.md`、`SUPPORT.md`、`CODEOWNERS` 与 `PULL_REQUEST_TEMPLATE.md`，统一贡献路径、完成定义、行为准则、私密漏洞报告、文档路由、审查归属与 PR 证据清单。
- 新增 `ISSUE_TEMPLATE/config.yml`、`bug-report.yml` 与 `feature-request.yml`：关闭空 issue，分别引导可复现缺陷与以问题为中心的功能提案，并指向私密安全公告。

#### CI / CD / Release 自动化

- 新增 `actions/setup-environment/action.yml` 复合 Action，统一安装 pnpm、Node.js、冻结依赖与固定校验和的 `open-ontologies` v2.1.0，作为 CI、CD 与 Release 唯一的工具链定义。
- 新增 `workflows/reusable-ci.yml`：只运行一次 `pnpm vv`，再用 `scripts/assert-stage.mjs` 把六个阶段 artifact 映射为检查 / 测试 / 验证 / 评估 / 确认 / 验收六个独立 gate，保持累计 SHA-256 证据链不被拆分。
- 新增 `workflows/cd.yml`：在 `main` 的 CI 成功（或手动触发）后打包 tarball、生成 CycloneDX SBOM 与 `SHA256SUMS`，作为保留 30 天的候选制品；CD 不发布。
- 新增 `workflows/release.yml`：仅由 `vX.Y.Z` 标签或手动指定标签触发；校验标签与 `package.json` 版本一致、复跑六阶段 V&V、生成 tarball / SBOM / 校验和、写入构建来源证明并创建 GitHub Release。
- 新增 `.github/release.yml` 自动发布说明分类，并为 `skip-changelog` 标签提供排除规则。

#### 安全门禁

- 新增 `workflows/codeql.yml`：在 PR、`main` 推送与每周计划上分析 JavaScript/TypeScript，结果进入 code scanning。
- 新增 `workflows/dependency-review.yml`：在 PR 上审查依赖图实际新增或变更的依赖，高危漏洞阻断合并。

#### Copilot 指令

- 新增仓库级 `copilot-instructions.md`，以及 `instructions/` 下 5 个按路径生效的指令文件（`src` / `engine` / `transform` / `analysis` / `testing`），把 fail-closed、分层、pass / guard / effect 与本体同步规则落到对应目录。

### 变更（Changed）

- `workflows/ci.yml` 改为薄调用方：只保留触发、最小权限、并发组与对 `reusable-ci.yml` 的调用，并加入 `merge_group`；删除内联的六阶段与六个 gate 实现。
- Dependabot 增加 `target-branch: main`、Conventional Commit 前缀与标签；npm 更新按 Babel / testing / linting / minor-and-patch 分组，GitHub Actions 按 minor+patch 分组，并禁止 `@babel/*` 的自动 major 升级。
- `package.json` 补全元数据：`description` 由空字符串改为 `"code rebuilder"`，`author` 由空字符串改为 `"CalderKnox"`（`aba1d0e`）。
- `.github/workflows/` 下 5 个文件的 `actions/checkout` 引用由 `@v6` 改为 `@main`：`cd.yml`、`codeql.yml`、`dependency-review.yml`、`release.yml` 各 1 处，`reusable-ci.yml` 2 处，共 6 处（`9dcf0cb`）。
- 测试发现守卫由 `vitest.config.js` 迁移为等价的 `vitest.config.ts`，仍排除 `.claude/` 与 `.orca/` 工作树副本。

### 修复（Fixed）

- **原型改写证据**：`isPrototypeValue` 现在把任意 `Object.getPrototypeOf` / `Reflect.getPrototypeOf` 返回值视为原型对象，`collectGlobalMemberWrites` 记录 `__defineGetter__` / `__defineSetter__` 的键（动态键记为通配），关闭 `toJSON` 间接改写绕过 `JSON.stringify` 投影的路径；新增 guard 级与 JSON 投影回归测试。
- **运行时 trace 完整性**：插桩始终注入 `__cj_*` helper 前导，探针预算耗尽不再生成调用未定义函数的代码；`localStorage.getItem` / `sessionStorage.getItem` 等方法式 source 记录调用返回值且只求值一次，不再丢失 receiver；`>1,000` 事件按 900 条分块读取并识别序列化截断；执行后默认排空定时器，截断 / 排空失败写入 limitations。
- **污点正确性**：只匹配 source 先于 sink 的事件并按 source/sink 键去重；字符串 source 要求子串命中，非字符串要求 `Object.is` 同值，消除数值前缀误报；`trace.js` 的 `unobservedStatic` 按命中的静态 finding 去重计数。
- **fuzz 正确性**：campaign 通过 `targetName` / `args` 注入入口实参，并以 `__cj_fuzz__` call 事件确认实际调用；无法调用时记 `runtime-fuzz-args-not-applied` 且 `complete=false`。失败用例用未插桩 control run 区分程序异常 / 插桩失败；超时单独计数并令 `status=inconclusive`、`complete=false`。
- **分层与本体**：把常量求值移到中立 `src/shared/constant-eval.js`，`src/insights` 不再 import `src/restore`（旧路径保留兼容 re-export）；新增 import-boundary 测试；本体新增 `cj:sharedModule` 并让 INV-3 显式禁止 `analysisModule → restoreModule`。
- **V&V 计数与严格语义**：`tests/vv/config.js` 补齐 `validate/reconstruction`（10 lanes）、对齐 smell hard limits 280/1300，并实现 `detect.baseline.failOnDrift`（配置失配 / 输出漂移升级为 warn）；检测基线重新生成并启用 fail-on-drift。文档 / 本体计数对齐 13 checks、12 test lanes、10 validate lanes、16 acceptance criteria、42 文件 / 410 analysis tests、36 expected cases、`minTests 1750`；明确 strict 的零容忍只针对检测语义 warning 与 lint，`check/static` / `check/dead-code` 的 advisory 走 100 条预算。

### 测试与文档（Tests & Docs）

- 发布验收：`pnpm vv` run `2026-12-07T04-33-40-080Z` **ACCEPTED**（检测 **13/13** / 0 warn / 0 drift、测试 **2069/2069** / 12 lanes、验证 **39/39** / differential **36/36** / validate **10/10**、评估 **score 97.2 / p95 24.305ms**、确认 **11/11 checks + 12/12 requirements**、验收 **16/16 criteria**）；本体合并图 **2,936 triples**，`validate` / `lint` 通过、SHACL `conforms`、12/12 ASK 为 true。
- 修复后最终验收：`pnpm vv` run `2026-12-06T14-43-43-235Z` **ACCEPTED**（检测 **13/13** / 0 warn / 0 drift、测试 **2035/2035** / 12 lanes、验证 **38/38** / differential **35/35** / validate **10/10**、评估 **score 97.2 / p95 21.931ms**、确认 **11/11 checks + 12/12 requirements**、验收 **16/16 criteria**）；本体合并图 **2,905 triples**，`validate` / `lint` 通过、SHACL `conforms`、12/12 ASK 为 true。
- 洞察引擎验收：`pnpm vv` run `2026-12-06T14-01-05-829Z` **ACCEPTED**（检测 **13/13**、测试 **2022/2022**、验证 **38/38**、评估 **score 97.19 / p95 22.702ms**、确认 **11/11 checks + 12/12 requirements**、验收 **0 failed**）；本体 SHACL `conforms`、12/12 ASK 为 true。洞察 cut 拆分为 `ecacb13`（rename）、`40ee295`（CPG）、`1189399`（analysis kernels）、`159aee8`（import order）、`3971579`（insight orchestrator / CLI / MLIR）；restore 集成继续拆分为 `9c58363`（analysis facades）、`d230ea7`（restore wiring）；覆盖 cut 新增 `patterns.js` / `trace.js` / `fuzz.js`。远端 CI（restore 集成 push）`47623409764` 成功，CodeQL 成功，CD `47623897619` 成功。
- CodeGraph / Open Ontologies 升级：CodeGraph `sync` 覆盖 **420 files / 5,081 nodes / 20,865 edges**，新模块 `runtime-instrument.js` / `patterns.js` / `trace.js` / `fuzz.js` 可查询；本体新增 `cj:runtimeInstrumentComponent` 与 `--insight` / `--trace` / `--runtime-trace` / `--fuzz` CLI facts，本地 Open Ontologies 切换为持久 RocksDB（`.open-ontologies/triplestore/`，`clear` 后单次 `load`），合并图由 **2,898 triples** 增至 **2,905 triples**，`validate` / `lint` 通过、SHACL `conforms`、12/12 ASK 为 true。
- 文档对齐：`AGENTS.md` 由 220 行压缩到 89 行（-60%），保留模式、分层、pipeline、effect/删除守卫、restore/clean fail-closed、ontology 与 V&V 全部操作规则；`README.md` 按实际 `src/insights/`、`src/restore/`、`src/engine/`、`src/utils/` 与 `tests/` 重建目录树，补齐 `--insight`、`audit.insight`、CPG/洞察能力表，并把 V&V 计数对齐为 13 checks / 12 test lanes / 10 validate lanes / 16 acceptance criteria。交叉校验：CLI `--help` 选项、`ANALYSIS_IDS`、`tests/vv/config.json` 与文档无漂移。
- `.github/` 现有 26 个文件：本次新增 23 个、修改 2 个（`workflows/ci.yml`、`dependabot.yml`），另含既有的 `scripts/assert-stage.mjs`。
- 推送前验证：`pnpm vv:detect` 13/13 检查通过，`actionlint` 与 `oxfmt` 通过，本体 `validate` / `lint` / SHACL 与 `cj-invariants.sparql` 的 12 条 ASK 全部通过；完整六阶段由 `main` 推送后的 CI 复核。
- 重写 `README.md` 的 `## 功能概览`：由单张能力表改为五层模型（声明 / 表达式 / 语句 / 数据与数据流 / 控制结构与控制流），新增 MECE 能力地图、跨层运行模式表与固定流水线顺序说明（`bd0f06c`）。
- `AGENTS.md` 删除 `### React & JSX` 与 `### Framework-Specific Guidance` 两节（含 Next.js / React 19+ / Solid/Svelte/Vue/Qwik），其余通用工程规范保持不变（`3414244`）。
- 范围说明：本批改动仅涉及 `README.md`、`AGENTS.md`、`package.json` 与 `.github/workflows/` 下 5 个文件；未改动 `src/`、`tests/` 或 `ontology/` 事实，因此无运行时行为变更，也不影响 V&V 阶段、lane 计数或验收结论。

## [2026-12-05] — 74 commits（Push #35–#72：`4922c8e`..`02bd6ff`）

### 新增（Added）

#### 分析包升格与 CJIR / ProgramIR

- 将 `src/restore/analysis/` 机械升格为顶层 `src/insights/`（测试同步到 `tests/analysis/`），更新 import、lint、文档与本体引用；公共导出、报告字段与 `analyzeProgram` golden 保持不变（`a2c0c3c`）。
- 新增 `buildProgramIR` / `js.call` / `ir-verify`：callgraph 消费共享 op 流，不再重建 binding table 或逐个重推调用身份；`ProgramIR` 一次构建 binding table / references / function index / ops（`c41d921`）。
- 新增 `js.tagged_template` 第二个生产 op；tagged template 进入 references / callgraph / effects / taint，`eval` / `console` 效果强化为 `meta` / `env`；`taintPolicyOf` 成为 sanitizer / source / sink 的唯一 owner（`c41d921`）。
- 新增 12 个稳定 `ir/*` 诊断码与 `verifyOps`；非法 op 并入 `limitations` 并置 `complete=false`（`c41d921`）。

#### V&V 证据、语料下限与 ontology lane

- V&V manifest 新增 tracked + untracked 内容哈希；`confirm` 的 `worktree-binding` 捕获同一 commit 下的未提交改写，并排除 `${CLAUDE_PROJECT_DIR}/` 与 `.open-ontologies/`（`ae03887`）。
- `test.minTests` 200→1750；新增逐文件基线 `tests/vv/baselines/test-files.json`（82 文件）与 `test/analysis` lane（27 文件、至少 317 测试）（`d8f88f9`）。
- 新增第 13 项 `check/ontology` lane（`validate` / `lint` / SHACL / 12 条 SPARQL 不变量，工具缺失即 fail-closed），CI 固定安装 `open-ontologies` v2.1.0（`59d3c17`）；本体事实新增 `cj:checkOntologyLane`，check laneCount 12→13、test laneCount 11→12，INV-6 / 8 / 9 / 13 同步（`33e6cfb`）。

#### 控制流、native-source、只读字面量表与 CLI

- switch 分发器支持还原单入口自然循环；无出口环、多入口环与循环体内再分支仍保守拒绝（`417d8ee`）。
- 解码器沙箱新增 JSFuck 风格“原生函数源码字符读取”折叠；原型写 / 删除、动态代码与不可证明表达式整体拒绝（`96a35f9`）。
- 只读字面量表支持常量别名链 `const U = T`：深度上限 8、环检测、每跳证明根表先于别名读取初始化、链上每个绑定参与全局成员写检查；非成员引用仅允许指向同一张表的常量别名。新增测试覆盖根表晚初始化、深度边界、环、链级全局写与逃逸（`e6ee1e5`）。
- 只读字面量表支持纯无参本地工厂 `const T = make()`：工厂必须是常量绑定、先于调用初始化、恰好返回一个字面量数组 / 对象（含无块体箭头），且无参数 / async / generator；带参数、调用、局部变量、重赋值或表写入整体拒绝（`e6ee1e5`）。
- CLI `restore` / `clean` 默认排空 10 分钟虚拟定时器窗口（`600000ms`），显式 `--timer-horizon` 可覆盖；`--analyze` 拒绝该选项，预算截断仍 fail-closed（`011ed2a`）。
- 只读字面量表支持嵌套静态成员链 `T.a.b` / `T[0][1]` → 原始值：只有整张表每个引用都是静态链、终点为原始值且中间对象从未暴露时才折叠；对象 / 数组终点、身份比较、逃逸、写入、动态键、getter、`__proto__` 与越界整体保守失效（`458f982`）。
- 只读字面量表支持纯 `slice` 投影 `T.slice(a,b)[i]` / `.length` → 原始值：元素必须是原始常量（对象 / 数组元素 slice 后仍与源表共享引用）、实参必须是常量数字、终点必须是原始值；结果数组整体暴露（身份可观测）、`Array.prototype.slice` 被改写、动态实参或表写入整体保守拒绝（`431de0b`）。
- 只读字面量表支持 `join` / `at` / `indexOf` / `lastIndexOf` / `includes` 投影到原始值：只用原始常量元素、常量实参与未被改写的对应原型方法；非白名单方法、间接 `.call`、动态实参与非数组表整体拒绝（`4ae4b60`）。
- 默认路径新增 `JSON.stringify(<纯字面量数据>)` 投影：全局 `JSON` 未被遮蔽 / 改写，且程序中每个全局 `JSON` 引用都是直接 `stringify(<纯字面量>)` 调用；原型 `toJSON` 改写、计算键、一元非字面量实参与 replacer / space 重载整体拒绝（`f741023`）。
- 同一 `JSON` pass 扩展 `JSON.parse(<常量字符串>)` 投影：原始值结果直接折叠，对象 / 数组结果只在继续静态索引 / 读 `length` 到原始值时折叠；直接 parse 调用视为安全引用，别名 / 间接 `.call` / 任何 `JSON` / `stringify` / `parse` 成员写与 reviver 仍整体拒绝（`d2d83cd`）。
- 默认路径新增纯数值内建调用折叠：`Math` 白名单方法（排除 `random`）与 `parseInt` / `parseFloat` / `Number` / `isNaN` / `isFinite` 的常量调用 → 字面量；程序中每个全局 `Math` 引用都必须是直接白名单调用或只读常量读取，别名 / 成员写 / `random` / 非 number 实参 / 不可表示结果整体拒绝（`cd2011b`）。
- 默认路径新增 `Object.keys` / `Object.values` / `Object.entries(<纯字面量对象>)` 的终点原始值投影：结果数组继续索引 / 读 `length` 且终点为原始值；每个全局 `Object` 引用必须是静态成员读取 / 调用，别名 / 动态键 / 成员写 / 作为实参传递整体禁用；数组空洞按 own-property 枚举保留（`17118dd`）。
- 默认路径新增 `"<字符串字面量>".split(<常量分隔符>, <常量 limit>)` 的终点原始值投影：结果数组继续索引 / 读 `length` 且终点为原始值；`String.prototype.split` 原型改写与任何 `split` 成员写（含 `Object.getPrototypeOf(..).split` 别名）整体拒绝（`00d7610`）。
- 默认路径新增内联数组 `[..].flat(<整数 depth>)` / `[..].concat(<纯字面量>)` 的终点原始值投影：结果数组继续索引 / 读 `length` 且终点为原始值；数组空洞按 own-property 语义保留（flat 移除、concat 保留）；`flat` / `concat` 原型写与任何同名成员写（含 `Symbol.isConcatSpreadable` 通配）整体拒绝（`0f084eb`）。
- 新增 `splitSequences` pass：把 `return` / `if` / `throw` / 单声明符初始化器中的两元素逗号表达式前导元素提升为独立语句（值被丢弃、求值顺序不变、AST 节点数不增加）；单语句体、脚本完成值、directive 位置、无条件终止语句之后以及存在直接 `eval` / `with` 时保持原样；同时提取共享 `statement/lint-safe.js`（`isLintSafeStatementExpression` / `isAfterUnconditionalTerminator`）（`01fad43`）。
- `splitSequences` 泛化到 `for` 初始化器：`for ((a(), b); t; u)` → `a(); for (b; t; u)`，沿用同一 lint-safe / 函数内 / 语句列表 / 不可达代码守卫；每次迭代执行的 `for` update 与 label 位置保持原样（`c759b09`）。

### 变更（Changed）

- callgraph 在反射 / 别名 / 对象逃逸 mutation 后将 `o.m()` 降级为 `unresolved`（`non-literal-object`），删除独立 `isReflectiveMutator` 特例（`cbeb4c9`）。
- 保留交叉验证中的符号分支裁剪上下文（`f103a59`）。
- 同步分析升格 / CJIR / V&V 文档（`2ce57f3`）；新增 Claude capability frontier 命令（`bd5beef`）；移除 Cut 0 goal 命令与 workplan 工件（`705181a`）。
- 项目 Claude / MCP 配置：移除 `/goal` 命令、项目 MCP 服务器改为显式批准、`.mcp.json` 改用 pnpm `pnx` 与项目相对路径（`7a37d25`, `e3ea506`, `22241db`）。

### 修复（Fixed）

- 反射 / 别名 / 逃逸对象 mutation 的错误 `method` 解析（`cbeb4c9`）。
- 符号分支裁剪上下文丢失导致的 cross-validation 偏差（`f103a59`）。
- 常量别名读取根表时的初始化顺序漏洞（`var U=T; var T={..}` 会把 `undefined` 读取折成表值），并为 `SwitchCase` 语句列表补齐顺序证明（`e6ee1e5`）。

### 测试与文档（Tests & Docs）

- 新增 `ir-op`（7）/ `ir-verify`（14）/ `ir`（4）/ `tagged-template`（3）测试，更新 call-effect golden 与 analysis LOC 预算到 15,529（`c41d921`）。
- 新增预算边界测试：`maxSteps` / `maxLoopIterations` 截断、`maxCalls` 端到端截断及 `call-budget` 向 taint 的传播（`c41d921`）。
- 重建基准新增控制流程序（`0257ebd`）、native-source（`32100b9`）、alias-table 与 factory-table（`c626b06`）、nested-table（`cb391b7`）、slice-table（`162502e`）、array-method-table（`4059b31`）、json-literal（`bb0815f`，含 stringify + parse）、numeric-builtin（`a4edc12`）、object-global（`fa89da5`）、split-string（`20dcfa2`）与 array-projection（`1bae503`）十二个程序级类别；V&V 分别接入 native-source（`6a3c3ce`）、alias / factory（`b582d98`）、nested-table（`c0ef094`）、slice-table（`68fd6eb`）、array-method-table（`3f0fda2`）、json-literal（`e1bc44c`）、numeric-builtin（`31084a4`）、object-global（`357f5b8`）、split-string（`1d3341b`）与 array-projection（`0c95cb7`）独立阈值；升级 CHANGELOG（`d184ffb`, `e41a27c`, `47a5b0e`, `2d93ed9`）。
- 新增别名 / 工厂单元测试（14 + 8）、slice 投影（5，`431de0b`）、只读数组方法（5，`4ae4b60`）、JSON 字面量化（10，`d2d83cd`）、纯数值内建（7，`cd2011b`）、对象端点投影（7，`17118dd`）、字符串 split（6，`00d7610`）与内联数组投影（5，`0f084eb`）单元测试、逐文件语料下限登记与 unit lane 分类（`e6ee1e5`）；V&V 内容绑定与 ontology lane 自测（`ae03887`, `59d3c17`）；放宽 mssdk 幂等集成测试超时（`96e87d4`）。
- 验收：clean-archive `pnpm vv` run `2026-12-05T06-20-10-736Z` **ACCEPTED**（检测 **13/13**、测试 **1872/1872**、验证 **38/38**、评估 **35/35**、确认 **11/11**、验收 **0 failed**）、p95 **23.532ms**、本体 SHACL conforms / ASK 全 true（`0c95cb7`）。
- 新增 `sequence-split` 重建语料族（generator / benchmark / CLI）与 V&V 独立阈值（`c75b2fb`）；新增 11 项 `tests/restore/sequence-split.test.js`（for 初始化器扩展后 13 项，`c759b09`），登记逐文件基线 / unit lane，更新 `tests/declaration.test.js` 期望（`01fad43`）；`sequence-split` 语料新增第 4 个 `for` 初始化器变体并将 benchmark count 提到 20 以覆盖全部变体（`d027c74`）；升级 CHANGELOG（`dc25570`, `8bc5aa8`, `eb5adf9`, `63e517d`）。
- 升级 CHANGELOG（`f5a4876`）；放宽 mssdk 规范化集成测试超时（30s→60s，`02bd6ff`）。
- 验收：`pnpm vv` run `2026-12-05T09-53-46-202Z` **ACCEPTED**（检测 **13/13**、测试 **1885/1885**、验证 **38/38**、评估 **35/35**、确认 **11/11**、验收 **16/16**）、p95 **22.346ms**；scoreboard residue 1406→1376、compactBytesReduction 0.02464→0.02474、nodeReduction 0.03199→0.03202（`c75b2fb`）。
- 验收：`pnpm vv` run `2026-12-05T10-17-40-444Z` **ACCEPTED**（检测 **13/13**、测试 **1887/1887**、验证 **38/38**、评估 **35/35**、确认 **11/11**、验收 **16/16**）、p95 **21.518ms**（`d027c74`）。

## [2026-12-04] — 34 commits（Push #29–#34：`6101a88`..`4922c8e`）

### 新增（Added）

#### 封闭运行时验证的 reduction（verified reduction）

- 新增 IIFE AST 分析与重写辅助、封闭运行时验证的 reduction 引擎，并接入 `restore` / `clean` / `rebuild`；CLI 新增 `--reduce` 与 reduction 预算选项（`50bebca`, `48cc380`, `497b1d3`, `ee87eed`）。
- `collectGlobalTaint` 暴露原型写入位置；reduction 候选若覆盖原型写入则静态拒绝（`b7e98a4`, `67260ad`）。
- 新增 reduction 可观测性闭包：把调用边界、对象字面量方法与 accessor 读写纳入隐藏写入检查，并以 `replay-only-stub-reachability` / `unresolved-hidden-effect-edge` 披露限制（`bbd6306`）。
- 修复可静态判定的隐藏效果边：调用别名、`new` / 可选调用 / tagged template、`__proto__` 赋值、update / compound-assignment setter、for-in/of、解构 / spread、`Object.assign` / `Reflect.set` / `Object.values` / `Object.entries` / `JSON.stringify`、descriptor accessor 等（`1c365fd`）。

#### Cut 0：分析 call/effect 单一权威

- 抽取共享 `eff` / `op-ast` / `op-symbol` / `call-shape` / `call-op` / `call-boundary` 模块，统一 call 解析、绑定表、内在调用效果与调用后失效边界；taint / symbolic / abstract 复用同一 call 形状与 callee 身份解析（`2bae0ee`, `e6210af`, `f8cfc98`, `bb8c9e5`, `bd9e842`, `3acf34e`, `9de956e`, `bb34f12`, `5689ef9`）。

### 变更（Changed）

- 将 direct-eval / `with` 判定收敛到 `dynamicScopeReason()`，并把 dead-binding 与直接函数体证明移入 `analysis/references.js`，避免结构 pass 与 verified reduction 漂移（`69043c7`）。
- 同步 verified reduction 与 Cut 0 的规范 / 本体 / README / AGENTS 文档（`a91227e`, `8c0d681`, `2654091`, `4c928da`, `2a1300c`, `6b79ba2`, `4922c8e`）。

### 修复（Fixed）

- 关闭 verified reduction 的隐藏效果边（`1c365fd`）。

### 测试与文档（Tests & Docs）

- reduction 测试矩阵覆盖原型写拒绝、可观测性闭包与对抗性隐藏效果边（`497b1d3`, `67260ad`, `bbd6306`, `1c365fd`）。
- 新增消费者一致性、位置预算与 `analyzeProgram` API 基线测试（`44d010e`, `10d504f`）。
- 新增 CHANGELOG 基线（`f492766`）；记录 reduction 声音性账本与 Pareto 前沿（`d0e81dc`）。
- 工具与依赖：新增周期性 goal 迭代命令（`9150bb4`）、CodeGraph Hook / 项目 MCP 配置（`d467fca`）、忽略带时间戳的本地 Claude 设置（`bb06ca2`）；Dependabot 升级 oxlint 1.95→1.96（#9）与 oxfmt 0.80→0.81（#10）（`2472857`, `6586ac4`）。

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

本项目变更日志参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 Conventional Commits 规范编写，基于 `main` / `origin/main` 的完整 Git 历史整理。首个正式版本 `v1.0.0` 覆盖 `3e5337b` 起的全部开发记录（含根提交共 **356** 次提交；下表记录至第 **100** 次推送（`2192203`），`v1.0.0` 发布阶段的第 **75–77** 次推送见 Release workflow 与 CI 记录；第 **79–101** 次推送覆盖引擎去特征、工程审计、混合分析、CJIR v2、CLI、TypeScript monorepo 与 v2.0.0 发布批次，详见 [2.0.0] 与表中各行；第 **100** 次为本日志更新，第 **101** 次为 v2.0.0 发布提交）。

> 说明：计数沿用首版约定（含根提交 `3e5337b`）。发布包 `packages/cj/package.json` 当前为 `2.1.1`；首个正式版本为 `v1.0.0`（2026-12-07），上一正式版本为 `v2.1.0`（2026-12-23），本版本为 `v2.1.1`（2026-12-24）。推送表中的 pull / fetch 快进节点也计作一次远端同步；三个被后续历史取代的 force-push 节点（`222f90b`、`38ec9a4`、`54eba0f`）不计入。

以下记录 `origin/main` 截至第 **100** 次推送/远端快进同步节点（至 `2192203`，按时间倒序；`v1.0.0` 发布推送为第 **75–77** 次）：

| # | 时间（`+0800`） | 目标 Commit | 范围与提交数 | 摘要 |
| --- | --- | --- | --- | --- |
| 100 | 2026-12-10 18:54:03 | `2192203` | `f7ec100..2192203`（1） | 记录 #98/#99、最终 V&V 与 workspace 链接修复 |
| 99 | 2026-12-10 18:46:54 | `f7ec100` | `585cdb8..f7ec100`（1） | `fix(build)`：根 workspace 依赖显式链接 `cj` / `@cj/*`，修复 V&V CLI 在 frozen install 下的包解析；CI / CodeQL / CD 通过 |
| 98 | 2026-12-10 18:31:35 | `585cdb8` | `807ea66..585cdb8`（13） | TypeScript monorepo 重构（13 个原子提交）；CI 首跑失败：frozen install 未链接 `cj`，由 #99 修复 |
| 97 | 2026-12-09 23:49:31 | `ed7ed08` | `5be4f16..ed7ed08`（3） | CLI 选项注册表单一事实源、`docs/cli.md` 与文档所有权拆分 |
| 96 | 2026-12-09 17:12:27 | `5be4f16` | `837a91a..5be4f16`（1） | CJIR v2 `analyzeProgram` 冷启动成本 lane |
| 95 | 2026-12-09 17:04:20 | `837a91a` | `79923c2..837a91a`（3） | CJIR v2 V2-4/V2-5：op 事实、投影与 IR v2 收敛 |
| 94 | 2026-12-09 16:53:06 | `79923c2` | `3ef638e..79923c2`（1） | CJIR v2 数据流的 `cfg.js` 可达性差分 |
| 93 | 2026-12-09 16:49:02 | `3ef638e` | `5d863ce..3ef638e`（3） | CJIR v2 V2-3：op 级 CFG 与条件数据流（该次 CI 失败，随后恢复） |
| 92 | 2026-12-09 16:41:46 | `5d863ce` | `987cfee..5d863ce`（4） | CJIR v2 V2-1/V2-2 核心 IR 与全节点覆盖；原子提交门禁迁至 `SessionEnd` |
| 91 | 2026-12-09 15:38:36 | `987cfee` | `a638d5e..987cfee`（3） | CJIR v2 设计、规格与开发计划 |
| 90 | 2026-12-09 15:03:30 | `a638d5e` | `8b02d41..a638d5e`（1） | 注册原子提交目标为 Stop hook |
| 89 | 2026-12-09 14:52:36 | `8b02d41` | `4626cd1..8b02d41`（2） | 沙箱动态常量求值与只读全局 / 别名常量修复 |
| 88 | 2026-12-09 12:13:29 | `4626cd1` | `9f15048..4626cd1`（2） | 合并 PR #32：CodeQL 告警自动修复（sanitization） |
| 87 | 2026-12-09 11:50:04 | `9f15048` | `d6fb52e..9f15048`（6） | 代理上下文与本体证据收敛：消融工具、导入边界与证据路径 |
| 86 | 2026-12-09 11:39:13 | `d6fb52e` | `98ebc0f..d6fb52e`（2） | Dependabot：linting 组与 z3 5.5.0；fetch --prune 快进 |
| 85 | 2026-12-08 16:15:29 | `98ebc0f` | `9e5489d..98ebc0f`（8） | 混合分析优化：支配者、完整性、标量传播、fuzz 裁决与优化 lane |
| 84 | 2026-12-08 11:32:46 | `9e5489d` | `bf22ee6..9e5489d`（4） | 代理上下文审计、分析边界与指引链接校验；合并 PR #29；fetch 快进 |
| 83 | 2026-12-08 11:04:29 | `bf22ee6` | `eaff6ef..bf22ee6`（4） | Dependabot：attest-build-provenance / download-artifact / checkout / setup-node；fetch 快进 |
| 82 | 2026-12-08 10:39:01 | `eaff6ef` | `daa82f1..eaff6ef`（5） | Dependabot：dependency-review-action / eslint-plugin-jsdoc / z3 / upload-artifact / codeql-action；fetch 快进 |
| 81 | 2026-12-08 00:48:11 | `daa82f1` | `04b48d8..daa82f1`（6） | 可验证性与冗余收敛：确定性预算、固定点收敛与文档同步 |
| 80 | 2026-12-07 20:34:48 | `04b48d8` | `14dda62..04b48d8`（33） | 2026-12-07 工程审计：打包 / 运行时契约、fail-closed、CI 固定与 release 拆分 |
| 79 | 2026-12-07 15:49:27 | `14dda62` | `e0f7c24..14dda62`（1） | 记录引擎去特征与平台补环境批次的 CHANGELOG |
| 78 | 2026-12-07 15:43:13 | `e0f7c24` | `2e2ac4f..e0f7c24`（17） | 引擎去特征 / 平台补环境：Intl + 时区 Date、DOM 层级 + Canvas、navigator profile、crypto SHA-256、performance/screen、stealth；环境版本 1→2、探针 54→64 |
| 74 | 2026-12-06 15:32:49 | `5a2945a` | `d3173d3..5a2945a`（3） | restore 集成：analysis facades、restore wiring、CHANGELOG V&V |
| 73 | 2026-12-06 14:43:24 | `d3173d3` | `d758cf1..d3173d3`（6） | 洞察引擎：rename、CPG、analysis kernels、orchestrator / CLI / MLIR、CHANGELOG |
| 72 | 2026-12-05 23:47:35 | `02bd6ff` | `f5a4876..02bd6ff`（1） | 放宽 mssdk 规范化集成测试超时（30s→60s） |
| 71 | 2026-12-05 23:38:19 | `f5a4876` | `22241db..f5a4876`（1） | 升级 CHANGELOG.md 至 22241db（Claude/MCP 配置清理历史） |
| 70 | 2026-12-05 23:32:50 | `22241db` | `2bde9e6..22241db`（3） | 移除 `/goal` 命令、项目 MCP 服务器改为显式批准、`.mcp.json` 改用 pnpm `pnx` 与项目相对路径 |
| 69 | 2026-12-05 18:28:18 | `2bde9e6` | `63e517d..2bde9e6`（1） | 空提交重触发 V&V（test stage 偶发失败，第 3 次尝试） |
| 68 | 2026-12-05 18:20:06 | `63e517d` | `d027c74..63e517d`（1） | 升级 CHANGELOG.md 至 d027c74（for 初始化器序列提升历史） |
| 67 | 2026-12-05 18:19:34 | `d027c74` | `de9fca8..d027c74`（2） | `splitSequences` 支持 `for` 初始化器；sequence-split 语料第 4 个变体 |
| 66 | 2026-12-05 18:15:35 | `de9fca8` | `eb5adf9..de9fca8`（1） | 空提交重触发 V&V（test stage 偶发失败） |
| 65 | 2026-12-05 18:07:25 | `eb5adf9` | `8bc5aa8..eb5adf9`（1） | 升级 CHANGELOG.md 至 8bc5aa8（Push #64 历史） |
| 64 | 2026-12-05 17:58:09 | `8bc5aa8` | `c75b2fb..8bc5aa8`（1） | 升级 CHANGELOG.md 至 c75b2fb（sequence-split 历史） |
| 63 | 2026-12-05 17:57:30 | `c75b2fb` | `dc25570..c75b2fb`（2） | `splitSequences` 逗号提升 pass、sequence-split 重建测量与 V&V 第 13 个独立阈值 |
| 62 | 2026-12-05 17:34:27 | `dc25570` | `2d93ed9..dc25570`（1） | 升级 CHANGELOG.md 至 2d93ed9（Push #61 历史） |
| 61 | 2026-12-05 14:22:57 | `2d93ed9` | `0c95cb7..2d93ed9`（1） | 升级 CHANGELOG.md 至 0c95cb7（array-projection 历史） |
| 60 | 2026-12-05 14:22:09 | `0c95cb7` | `6abc6ca..0c95cb7`（3） | 内联数组 `flat` / `concat` 端点投影、array-projection 重建测量与 V&V 第 12 个独立阈值 |
| 59 | 2026-12-05 14:01:08 | `6abc6ca` | `c1a9bf1..6abc6ca`（1） | 空提交重触发 V&V（test stage 偶发失败） |
| 58 | 2026-12-05 13:49:57 | `c1a9bf1` | `f2b1530..c1a9bf1`（1） | 升级 CHANGELOG.md 至 f2b1530（JSON.parse 历史） |
| 57 | 2026-12-05 13:49:14 | `f2b1530` | `476c6a1..f2b1530`（2） | `JSON.parse` 常量字面量投影扩展与 json-literal 语料 parse 变体 |
| 56 | 2026-12-05 13:25:26 | `476c6a1` | `1d3341b..476c6a1`（1） | 升级 CHANGELOG.md 至 1d3341b（split-string 历史） |
| 55 | 2026-12-05 13:24:38 | `1d3341b` | `3cabfd6..1d3341b`（3） | 字符串 `split` 端点投影、split-string 重建测量与 V&V 第 11 个独立阈值 |
| 54 | 2026-12-05 12:56:36 | `3cabfd6` | `357f5b8..3cabfd6`（1） | 升级 CHANGELOG.md 至 357f5b8（Object-global 历史） |
| 53 | 2026-12-05 12:55:49 | `357f5b8` | `5f00490..357f5b8`（3） | `Object.keys/values/entries` 端点投影、object-global 重建测量与 V&V 第 10 个独立阈值 |
| 52 | 2026-12-05 12:23:25 | `5f00490` | `31084a4..5f00490`（1） | 升级 CHANGELOG.md 至 31084a4（numeric-builtin 历史） |
| 51 | 2026-12-05 12:22:42 | `31084a4` | `bc2bace..31084a4`（3） | 纯数值内建调用折叠、numeric-builtin 重建测量与 V&V 第 9 个独立阈值 |
| 50 | 2026-12-05 12:00:34 | `bc2bace` | `e1bc44c..bc2bace`（1） | 升级 CHANGELOG.md 至 e1bc44c（JSON-literal 历史） |
| 49 | 2026-12-05 11:59:32 | `e1bc44c` | `8ab55a5..e1bc44c`（3） | `JSON.stringify` 纯字面量投影、json-literal 重建测量与 V&V 第 8 个独立阈值 |
| 48 | 2026-12-05 11:21:35 | `8ab55a5` | `3f0fda2..8ab55a5`（1） | 升级 CHANGELOG.md 至 3f0fda2（array-method 历史） |
| 47 | 2026-12-05 11:20:24 | `3f0fda2` | `47a5b0e..3f0fda2`（3） | `join` / `at` / `indexOf` / `lastIndexOf` / `includes` 投影折叠、array-method-table 重建测量与 V&V 第 7 个独立阈值 |
| 46 | 2026-12-05 10:49:32 | `47a5b0e` | `e41a27c..47a5b0e`（1） | 修正 slice-table 段计数（29）与 `f9ffbef` 推送时间 |
| 45 | 2026-12-05 10:48:00 | `e41a27c` | `68fd6eb..e41a27c`（1） | 升级 CHANGELOG.md 至 68fd6eb（slice-table 历史） |
| 44 | 2026-12-05 10:47:38 | `68fd6eb` | `f9ffbef..68fd6eb`（3） | 字面量数组 slice 投影折叠（`431de0b`）、slice-table 重建测量（`162502e`）与 V&V 第 6 个程序级独立阈值（`68fd6eb`）；随后 docs 提交 `e41a27c` 升级本日志 |
| 43 | 2026-12-05 10:23:15 | `f9ffbef` | `c0ef094..f9ffbef`（1） | 升级 CHANGELOG.md 至 c0ef094（nested-table 历史） |
| 42 | 2026-12-05 10:22:17 | `c0ef094` | `d184ffb..c0ef094`（3） | 嵌套字面量表静态成员链折叠、nested-table 重建测量与 V&V 独立阈值 |
| 41 | 2026-12-05 10:15:48 | `d184ffb` | `b582d98..d184ffb`（1） | 升级 CHANGELOG.md 至 b582d98（分析升格、CJIR、V&V、reconstruction 与 timer horizon） |
| 40 | 2026-12-05 10:10:31 | `b582d98` | `011ed2a..b582d98`（3） | 只读字面量表常量别名/工厂折叠、alias-table/factory-table 重建测量与 V&V 独立阈值 |
| 39 | 2026-12-05 08:40:30 | `011ed2a` | `6a3c3ce..011ed2a`（1） | CLI restore/clean 默认排空 10 分钟虚拟定时器窗口 |
| 38 | 2026-12-05 07:56:12 | `6a3c3ce` | `96e87d4..6a3c3ce`（3） | JSFuck 原生源码字符折叠、native-source 程序重建测量、V&V 门禁 |
| 37 | 2026-12-05 07:11:41 | `96e87d4` | `bd5beef..96e87d4`（1） | 放宽 mssdk 幂等集成测试超时；fetch 快进 |
| 36 | 2026-12-05 07:01:48 | `bd5beef` | `705181a..bd5beef`（4） | 符号分支裁剪上下文修复、switch 自然循环还原、控制流重建测量、capability frontier 命令；fetch 快进 |
| 35 | 2026-12-05 04:15:48 | `705181a` | `4922c8e..705181a`（9） | 分析包顶层升格、反射/别名/逃逸解析修复、ProgramIR/CJIR、V&V 工作树内容绑定 + 逐文件语料下限 + ontology lane、文档、移除 Cut 0 goal 工件 |
| 34 | 2026-12-04 23:33:15 | `4922c8e` | `bb06ca2..4922c8e`（15） | Cut 0 分析 call/effect 单一权威重构、消费者一致性/loc 预算/API 基线、本体与文档账本、CodeGraph Hook |
| 33 | 2026-12-04 13:29:15 | `bb06ca2` | `d0e81dc..bb06ca2`（2） | 关闭可静态判定的隐藏效果边，忽略带时间戳的本地 Claude 设置 |
| 32 | 2026-12-04 13:13:14 | `d0e81dc` | `6586ac4..d0e81dc`（4） | 共享 dynamic-scope/dead-binding 判定、不可观测效果调用边界与 limitations、goal 迭代命令、reduction 声音性账本 |
| 31 | 2026-12-04 13:06:05 | `6586ac4` | `4c928da..6586ac4`（2） | Dependabot：oxlint 1.95→1.96（#9）、oxfmt 0.80→0.81（#10）；pull 快进 |
| 30 | 2026-12-04 04:56:08 | `4c928da` | `8c0d681..4c928da`（4） | 暴露原型写位置并静态拒绝覆盖原型写的 reduction 候选，更新本体与文档 |
| 29 | 2026-12-04 04:24:38 | `8c0d681` | `6101a88..8c0d681`（7） | 新增 CHANGELOG 基线、IIFE 重写辅助与闭环境 verified reduction 引擎，接入 restore/clean/rebuild、CLI `--reduce` 与本体/文档 |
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

[Unreleased]: https://github.com/CalderKnox/cj/compare/v2.1.1...HEAD
[2.1.1]: https://github.com/CalderKnox/cj/releases/tag/v2.1.1
[2.1.0]: https://github.com/CalderKnox/cj/releases/tag/v2.1.0
[2.0.1]: https://github.com/CalderKnox/cj/releases/tag/v2.0.1
[2.0.0]: https://github.com/CalderKnox/cj/releases/tag/v2.0.0
[1.0.0]: https://github.com/CalderKnox/cj/releases/tag/v1.0.0
