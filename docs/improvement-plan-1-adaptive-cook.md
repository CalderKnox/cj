# 全仓库改进计划：证据可信性、语义保守性与可运营交付

> 状态：`accepted`（Wave 1 已本地实施并通过同一次连续六阶段 V&V，ACCEPTED，16/16 criteria）；证据 runId：`2026-12-18T20-00-06-498Z`。当前登记、负责人、新鲜度策略与历史残余见[状态登记表](status-registry.md)与[历史残余与重新进入条件](historical-residuals.md)。托管 CI / CD / Node 矩阵、heavy 真实语料基准与覆盖率依赖接线仍为残余限制，后续 HEAD 改动需重新执行完整六阶段链。

**金字塔结论：Wave 1 工作包已在本地实施并通过同一次连续六阶段 V&V（ACCEPTED，16/16 criteria）；尚未在托管环境或重型基准中验证的事项单列为残余，不得视为已验证。**

```text
结论：本地交付与同一次六阶段验收通过，残余限制保持显式
│
├── 交付      P0-A…P2-H 本地实现、定向接受 / 拒绝测试、本体与文档同步
├── 验收      同一次 detect → test → verify → evaluate → confirm → accept（ACCEPTED，16/16 criteria，runId `2026-12-18T20-00-06-498Z`）
└── 残余      hosted CI / CD / Node 矩阵、heavy 真实语料基准、覆盖率依赖与 CI 接线
```

本地验收摘要：257 测试文件 / 5032 测试通过，`engine:verify` 通过，`vv detect` 13/13 lanes / drift 0，六阶段 `vv all` ACCEPTED（16/16 criteria）；逐工作包源码证据、测试与残余限制见“Wave 1 本地实施与验收记录”一节。

## Context

本计划面向当前 `main` 的全仓库，而不是重复实施已经完成的语义可靠性批次。当前仓库已经具备清晰的六包单向边界、候选生成与独立验证分离、QuickJS 封闭运行时、六阶段累计 V&V 证据链，以及接受/拒绝正反测试。最近提交已修复 manifest `runId` 绑定和 trusted baseline fixture 隔离；`docs/improvement-plan.md` 与 `docs/improvement-acceptance.md` 记录了上一批 12 个工作包的本地验收结果。

本轮审查通过多组独立子代理完成架构、verification、engine、analysis、测试、CI/release、API、性能、文档和安全扫描，并对结论进行了对抗性复核。计划只保留仍有证据价值且尚未被当前实现明确解决的事项：

- verification 报告/证据写入和重跑路径仍有结构化失败、完整哈希校验、原子性和回滚风险；
- engine report、runtime monitor、test-runner 的边界校验可以更严格，避免 forged digest、重复 probe、skipped lane 或采样遗漏变成误通过；
- QuickJS/VM 是进程内隔离，不是恶意代码安全边界；网络型 shim、benchmark 子进程和 agent grader 需要明确威胁模型；
- analysis/restore 有若干高价值但必须先测量的完整性、不可观测副作用和重复解析问题；
- 测试数量基线很强，但尚无代码覆盖率、seed matrix、全量 mutation 和统一 flakiness/slow-test 证据；
- CI 手动 CD、Node 支持范围、公共 API/错误契约、文档状态和 contributor 链接仍需运营化。

目标是：任何改进都能在正确所有权边界内并行实施；每个结论都有可重放的接受与拒绝证据；最终仍以同一次 `detect → test → verify → evaluate → confirm → accept` 链为唯一裁判。

## 设计约束与交付协议

1. 遵守 `AGENTS.md` 三根支柱：正确包边界、ontology/source evidence 同步、接受与拒绝证据成对出现。
2. 先冻结当前基线；不得用刷新 baseline、降低 threshold、扩大 waiver 或删除失败样本隐藏回归。
3. 每个工作包拥有独占文件范围、负责人、目标测试、正/反例、风险和交接摘要；共享 schema、`ontology/facts/cj-facts.ttl`、V&V config、公共 audit 类型由集成负责人单写。
4. 并行只用于独立实现、静态检查、报告消费和测试准备；六阶段证据链不得拆成可拼接的独立裁判。
5. 所有新证据目录必须带唯一 runId、config/corpus/worktree 绑定；不得跨运行复制阶段产物。
6. “已确认缺陷”“需实验的风险”“产品/威胁模型决策”分开记录；没有实验结果的性能或隔离建议不得写成已修复事实。

## Wave 0：基线冻结与计划校准（集成负责人，P0）

**范围**：只读记录，不改生产代码。

**关键文件**：`AGENTS.md`、`package.json`、`pnpm-lock.yaml`、`.github/workflows/reusable-ci.yml`、`.github/workflows/cd.yml`、`docs/improvement-acceptance.md`、`packages/verification/src/vv/config.ts`、`packages/verification/src/vv/baselines/`。

**动作**：记录 git 状态、Node/pnpm/open-ontologies 版本、依赖锁定、`pnpm build`、`pnpm check`、`pnpm test`、`pnpm engine:verify`、`pnpm vv:detect`、完整 `pnpm vv`；保存报告 runId、配置/语料/工作树摘要和现有残余限制。把历史计划标为 `accepted / experiment / frontier / excluded`，禁止把已完成 WP01–WP12 重新列为本轮任务。

**退出条件**：失败可归因；基线可重复；所有后续工作包知道不得修改的共享文件。

## Wave 1：可并行工作包

### P0-A 证据与报告完整性（verification / engine）

**独占范围**：`packages/verification/src/engine/report.ts`、`packages/verification/src/vv/evidence.ts`、`packages/verification/src/vv/cli.ts`、`packages/verification/src/vv/harness/test-runner.ts` 及专属测试。

**改进**：

- 对 probe digest、environment/config/probe-set hash 做严格 SHA-256 格式和可重算校验；拒绝重复 ID、未知/畸形字段、计数小数或负数。
- determinism 比较规范化完整结果集合；differential 比较共享 probe 的精确 ID/category 集合，缺失 runtime 不得被 `skipped` 消费成通过；accept 明确要求 semantic coverage 非空且 `declaredSkips`/`semantic.empty` 按策略拒绝或显式降级。
- 提供独立的 fail-closed report verifier；将 `loadUntrustedArtifacts` 与 `verifyEvidenceDir`（或等价 API）分开，report/render/JSON success 前必须明确调用验证器。渲染/解析不是验证。对 payload mutation、完整重算伪造目录、缺失/重复 stage、旧链和跨 worktree 目录增加测试。
- 明确当前未签名 SHA-256 链只能检测不一致，不能声称抵御能够重写全部文件的攻击者；若需要真实性，另行绑定签名或外部 provenance。
- 将 semantic-empty 与 declared differential skips 纳入 accept policy：若目标是“全部语义验证”，则非空 semantic coverage 且 zero declared skips 必须成为硬条件；否则报告必须明确降级为 partial/inconclusive，不能标记为完整通过。
- 将 sandbox 创建、repeat runtime 创建和异常退出纳入结构化失败报告；`closePartialRun` 至少写出机器可读 aborted 状态。
- `writeSummary`/`writeText` 采用随机 `O_EXCL` 临时文件、限制权限、同目录 rename 与必要的 fsync；重跑使用 copy-on-write/备份，成功前不删除旧证据。
- `loadArtifacts` 的所有独立消费者在展示或判断前都执行 payload/chain 完整验证；路径、symlink、并发写入和损坏旧证据均 fail-closed。

**接受/拒绝证据**：合法 v1 报告可通过；伪造 digest、重复 probe、缺 runtime、非法数字、被中断写入、symlink/路径逃逸、旧链篡改和重跑失败均拒绝且保留原证据。

### P0-B CI/CD provenance 与执行边界（CI / release）

**独占范围**：`.github/workflows/reusable-ci.yml`、`.github/workflows/cd.yml`、`.github/workflows/release.yml`、`.github/actions/setup-environment/`、相关 workflow contract tests。

**改进**：

- 手动 CD 必须绑定明确 SHA 和成功的 CI run/artifact；校验 `workflow_run.head_sha`、main tip/发布 ref，禁止仅凭 `github.sha` 打包未验证提交。
- 抽取 trusted evidence freshness/manifest 校验的共享可信脚本，减少 workflow 内联逻辑漂移，但保留 base-controlled gate。
- 明确同 runner candidate V&V 不是恶意代码沙箱；若威胁模型要求 hostile PR，增加容器/隔离 runner 方案，否则在 runbook 中明确边界。
- 补 Node 24.x/声明支持范围的兼容矩阵，记录 Linux x86_64 open-ontologies 工具限制与替代安装策略。
- release/CD 增加 artifact manifest，绑定 commit/tag/package version/lockfile、tarball/SBOM hashes、toolchain、V&V runId；双次 clean build/pack 比较稳定性，或明确“CD artifact promotion”与“release rebuild”政策，不能把仅生成 attestation 当作已验证真实性。

**接受/拒绝证据**：无成功 CI 证明的手动 CD、错误 SHA、伪造/缺失候选证据、工具架构不匹配必须拒绝；两次可复现打包的字节/文件清单一致，或不一致时明确列出允许的非确定字段；workflow contract test 覆盖 trusted/candidate 不越界。

### P0-C 运行时安全边界与资源契约（engine / verification）

**独占范围**：`packages/engine/src/sandbox.ts`、`packages/engine/src/runtime/{quickjs,vm,quickjs-async,serialize}.ts`、`packages/engine/src/hash.ts`、benchmark/agent-text 执行器及安全测试。

**改进**：

- 文档化并测试 QuickJS/VM 的进程内边界；对 hostile input 提供可选进程/container 隔离，而不是暗示 VM 为安全沙箱。
- 明确 Worker/XHR/fetch/WebSocket 等 shim 的 no-host-I/O 保证，加入全局逃逸、网络、文件、原型污染、深度/大小/typed-array 资源耗尽测试。
- 审计 hash 的 `toJSON`/getter 副作用，限制 untrusted data hashing 的深度、节点数和可调用行为。
- 为 PO-1…PO-8 建立 proof-obligation → probe ID → test lane 的机器可验证映射；删除、改名、改 category 或让 probe 不执行都必须使 engine lane 失败。
- benchmark 子进程、worker.py/grade.py 使用 canonical allowlisted path、最小环境、输出/时间/内存限制；清理操作不得越出 run root。

**接受/拒绝证据**：合法代码在预算内结果稳定；跨实例/跨后端/销毁后 handle、网络/文件访问、恶意 getter、超深序列化、路径逃逸和超预算输入均不产生副作用并返回明确失败。

### P1-D 测试资产与回归强度（verification / CI）

**独占范围**：`vitest.config.ts`、`packages/verification/src/vv/{config.ts,lanes.ts,test-lanes,mutations,harness}`、CI test jobs。

**改进**：

- 保留 test-files manifest 作为防删辅助，另建 V8 coverage（按关键包/关键分支设阈值，不以总覆盖率掩盖语义缺口）。
- fast smoke / changed-file / full V&V / nightly real-corpus 分层；输出每 lane 的 duration、seed、case、skipped、coverage 和 RSS。
- property/fuzz 增加 seed matrix，失败时保存 seed、shrink path、最小 corpus；mutation 从 6 个定向变异扩展为周期性 kill-rate 与 escaped-mutant 报告。
- 统一 temp/env cleanup harness，增加并发重复运行和 slow/flaky 诊断；诊断重试不得把失败变成通过。
- 为 `engine`、`analysis`、`restore`、`cj` 增加贴近生产包的单元/导出/真实 CLI smoke，保持 verification 的最终集成测试。

**接受/拒绝证据**：新增文件漏登记、登记文件缺失、空 lane、未执行 case、非等价 mutation、coverage/seed/cleanup 证据缺失均失败；稳定重复运行结果相同。

### P1-E 分析与 restore 语义完整性（analysis / restore）

**独占范围**：`packages/analysis/src/{constraints,insight,symbolic,call-resolve}.ts`、`packages/restore/src/verified-reduction.ts`、`packages/restore/src/transformer/control-flow/`、对应 verification fixtures。

**改进**：

- 统一 `collectionTruncated`、budget cap、upstream incomplete、contradictory、unsupported effect 到 `unknown/degraded` 的传播；不完整证据不得产生全局 proven deduction。
- 将 `limitations`、capability flags 和 `complete/degraded/contradictory` 状态接入实际 run metadata；不能仅写 limitation 后仍返回 `verified`。对 dynamic trace、CPG、symbolic、insight merge 保留 source hash、绑定状态、截断和冲突 provenance；未绑定 external trace 不得支持强语义结论。
- 建立 reduction kind × unobservable effect 矩阵；每类候选明确 observed/partial/opaque/static-guard-required，避免 limitation 文案代替门禁。
- 将 indirect call/jump 解析收敛为结构化 reason code 的保守模块，明确拒绝多定义、可变绑定、getter/Proxy、call/apply/bind、逃逸、动态 key、递归/超预算。
- 先测量再优化重复 AST/CFG/analysis 遍历；只有输出、hash、错误和审计完全相同才允许共享 parse/cache。

**接受/拒绝证据**：完整正例保留可靠推论/变换；缺观察、动态作用域、不可观测写入、身份逃逸、超预算和矛盾输入保留原结构或明确 unverified/reverted；定向 mutation 必须被回归捕获。

### P1-F 公共契约、错误模型与可观测性（cj / core / verification）

**独占范围**：`packages/cj/src/index.ts`、`packages/cj/src/cli/{options,model}.ts`、`packages/core` 错误基础设施、`packages/verification/src/vv/baselines/api.json`、`docs/cli.md`。

**改进**：

- 盘点 analysis/restore/engine/V&V 分散的 schemaVersion，建立版本注册表和兼容矩阵；旧证据明确 reject 或迁移，任何 bump 都附基线理由。
- 引入稳定领域错误码、details/cause 和安全 stderr 映射，保持既有数值退出码；增加可选、默认关闭、脱敏且确定排序的 event/metrics sink。
- 明确 `packages/cj` 是稳定 facade，`@cj/*` wildcard exports 是 internal/experimental 或收紧 exports；记录 `2.0.1` 与内部 `0.0.0` 的版本策略。
- 修复 `.github/CONTRIBUTING.md` 对不存在 SECURITY/CODE_OF_CONDUCT 文件的链接，并让 docs-sync 覆盖 contributor 文档。

**接受/拒绝证据**：旧 CLI 输出/退出码保持兼容；新 JSON error envelope 结构可解析；未知 schema、错误码、API 变更和 public/internal 越界均有明确拒绝或迁移测试。

### P2-G 性能与可扩展性实验（独占 benchmark/metrics，不先改默认语义）

**独占范围**：`packages/verification/src/optimization/`、`docs/real-bundle-metrics.md`、性能报告/专属 fixtures。

**改进**：

- 对 rebuild、analysis、equivalence replay、QuickJS cache、real corpus loader 记录 parse/pass/round、命中/淘汰、p50/p95、峰值 RSS、throughput、truncation。
- 复用现有 `cfa-scale-benchmark.ts` 与 `investigate-bundle-benchmark.ts` 框架；研究受控 runtime/snapshot reuse、只读 hash/read cache、bounded corpus concurrency，但不改变证据所需重复执行。
- 将 synthetic 与 real corpus 分开；semantic correctness、refusal、evidence completeness、output size、latency、memory 各自报告，缺失值为 `n/a/inconclusive`。
- `opFacts`、optimization Cut3、CFG frontier 等 opt-in 能力只有在 cost/quality gate 测量后才考虑默认开启。

**接受/拒绝证据**：同输入输出 hash/audit/status/decision order 不变；性能改进有机器/Node/heap 标识；超时/RSS/完整性退化不被平均 score 隐藏。

### P2-H 文档、ontology 与当前路线图（docs / ontology）

**独占范围**：`docs/`、`README.md`、`CHANGELOG.md`、`ontology/facts/`、`ontology/shapes/`、`packages/verification/src/ontology-facts.test.ts`。

**改进**：

- 增加当前状态 registry，标注每份计划为 accepted/experiment/frontier/excluded，包含 owner、证据 runId、日期和 freshness policy。
- 建立 drift 检查：事实 sourceFile / evidence 中可解析的仓库与测试路径、导出名、原因码 / 状态值 / 效果 id / 校验码、对象引用、CLI flag、npm script、modulePath、wired lane 与默认命令，以及文档链接、`pnpm` 脚本、`cj` 示例与仓库路径；测试标题或任意符号名漂移不在当前自动检查范围内。
- 更新 runbook：本地与 hosted CI 差异、clean/dirty worktree、证据保留、版本、失败归因、不能复用旧链规则。
- 明确历史残余：span 对称/范围校验、`-1 → null` changelog、synthetic-only 行为比较、real bundle 重放、ESM/JSX/source maps、class/global/async tick 等能力的重新进入条件；不把它们伪装成当前支持。

**接受/拒绝证据**：删除/重命名事实来源、破坏默认 mode/lane/API 关系、过期计划状态、断链文档均在 docs/ontology lane 失败。

## Wave 2：多轮对抗审查

每个工作包交付后由独立 reviewer 按以下顺序重复执行，不能由实现者自证结束：

1. **静态边界**：包依赖、exports、ontology source evidence、共享文件 ownership。
2. **双向行为**：最小接受样例与最小拒绝样例；拒绝必须是原结构、unverified/reverted 或结构化失败。
3. **边界变体**：别名/重复 ID/不同 runtime/不同文件类型/异常顺序/路径和 symlink/空输入/超预算。
4. **证据篡改**：改 config、corpus、manifest、stage payload、chain、source hash、decision order，确认无法通过。
5. **重复与并行**：同 checkout、不同临时目录、并行分片、一个 lane 崩溃时的记录和清理。
6. **资源与安全**：timeout、RSS、内存、日志、序列化深度、host I/O、子进程环境和取消路径。
7. **定向 mutation**：先证明原版通过，再证明每个非等价变异被正确回归捕获；构建失败/未执行不计入 kill。
8. **发布复核**：API/退出码/schema/文档/facts/baseline 兼容性；确认没有把历史快照或未在 hosted runner 执行的路径写成已证明。

对抗审查输出必须列出：结论、反例输入/状态、期望结果、实际结果、源码/测试路径、是否已确认、残余限制。任何 reviewer 发现已完成或不成立的建议，应从计划中删除或降为实验，不得为了凑工作包保留。

## Wave 3：集成顺序与交接

```text
Wave 0 基线冻结
  → P0-A 证据完整性 + P0-B CI provenance
  → P0-C runtime threat boundary
  → P1-D 测试资产（可与 P1-E/F 并行）
  → P1-E analysis/restore 语义
  → P1-F API/error/observability
  → P2-G performance experiments
  → P2-H docs/ontology/status registry
  → 集成负责人全量门禁
```

共享文件冲突控制：P0 工作包不得互改；P1-E/F 的公共类型先提交窄 schema 变更，再由单一负责人同步 `api.json`、facts 和 docs；P2-H 只消费已确认的符号/reason code。每包交付分支/小提交、目标命令、失败摘要、接受/拒绝证据、未覆盖风险和 baseline 变化理由。

## Wave 1 本地实施与验收记录（证据 runId `2026-12-18T20-00-06-498Z`）

> 以下记录描述本地工作树中已落地的实现、定向测试与对抗审查修复；同一次连续六阶段 V&V 链已通过（`detect → test → verify → evaluate → confirm → accept`，ACCEPTED，16/16 criteria）。没有执行 hosted CI / CD / release，也没有执行完整 heavy 真实语料基准。验收结果与基线变化见本节末表；后续 HEAD 改动需重新执行同一条六阶段链。

| 工作包 | 本地实现（源码证据） | 定向接受 / 拒绝测试 | 残余限制 |
| --- | --- | --- | --- |
| P0-A 证据与报告完整性 | `packages/verification/src/vv/evidence.ts`、`packages/verification/src/engine/report.ts`、`packages/verification/src/vv/cli.ts`、`packages/verification/src/vv/harness/test-runner.ts`、`packages/verification/src/vv/stages/accept.ts` | `packages/verification/src/vv/improvement-p0a-evidence.test.ts`、`packages/verification/src/engine/improvement-p0a-report.test.ts` | 未签名 SHA-256 链仅一致性检测，不是真实性证明；对抗修复含 fresh-run 严格验证、`loadArtifacts` 严格校验、`confirm.chain` 全量交叉校验、determinism repetition 必需、groups / proofObligations fail-closed、`--out` cwd realpath 与 symlink 祖先拒绝及 outDir 内备份 |
| P0-B CI/CD provenance | `.github/scripts/verify-evidence-run.mjs`、`.github/scripts/fetch-ci-provenance.mjs`、`.github/scripts/verify-ci-provenance.mjs`、`.github/scripts/write-artifact-manifest.mjs`、`.github/scripts/assert-artifact-manifest.mjs`、`.github/scripts/install-open-ontologies.sh`、`.github/workflows/cd.yml`、`.github/workflows/release.yml`、`.github/workflows/reusable-ci.yml` | `packages/verification/src/improvement-p0b-provenance.test.ts`、`packages/verification/src/ci-workflow-contract.test.ts` | 托管 CI / CD / Node 矩阵未在本地执行；`open-ontologies` v2.1.0 固定资产仅 Linux x86_64；同 runner 不是恶意代码沙箱；对抗修复含证据脚本完整 manifest schema、`--expected-commit` 绑定、provenance repository / head_repository / workflow_run.id、manifest 期望 repository / toolchain / open-ontologies、release 证据上传与 publish 检出 commit / HEAD 校验 |
| P0-C 运行时边界 | `packages/engine/src/runtime/boundary.ts`、`packages/engine/src/verify/proof-obligations.ts`、`packages/engine/src/verify/probes/normalize.ts`、`packages/engine/src/hash.ts`、`packages/engine/src/shim/environment.ts`、`packages/verification/src/agent-text/safety.py`、`packages/verification/src/agent-text/audit.py` | `packages/verification/src/engine/improvement-p0c-hash.test.ts`、`packages/verification/src/engine/improvement-p0c-proof-obligations.test.ts`、`packages/verification/src/engine/improvement-p0c-runtime-boundary.test.ts`、`packages/verification/src/improvement-p0c-agent-text.test.ts` | 外部隔离是 contract / attestation，不创建进程 / 容器沙箱且 `processIsolated: false`；agent-text 内存限制依赖 POSIX rlimit 加宿主轮询；对抗修复含 64 条探针固定 ID / hash、忠实 tokenizer 规范化、过滤 / 自定义运行 `proofObligations: null`、verify 导出移出生产根门面与 release 泄漏守卫、不可信 hash 仅 opt-in、agent-text 畸形输入逐 run 结构化失败 / 有界 audit 子进程 / `O_NOFOLLOW` 独占写入 |
| P1-D 测试资产 | `packages/verification/src/vv/test-lanes/coverage.ts`、`packages/verification/src/vv/test-lanes/tiers.ts`、`packages/verification/src/vv/test-lanes/failure-evidence.ts`、`packages/verification/src/vv/mutations/harness.ts`、`packages/verification/src/vv/mutations/periodic.ts`、`packages/verification/src/vv/harness/cleanup.ts`、`packages/verification/src/vv/test-lanes/production-smoke.ts`、`packages/verification/src/vv/harness/process-smoke.ts`、`vitest.config.ts` | `packages/verification/src/vv/improvement-p1d-test-assets.test.ts`、`packages/verification/src/vv/improvement-p1d-production-smoke.test.ts` | `@vitest/coverage-v8` devDependency 仍缺失；coverage config 在依赖添加前不产生证据，覆盖率门禁失败关闭；CI 分层接线尚未落地；`evaluateP1dReports` 仅是本地入口未接入 CI / `vv`；对抗修复含并发 env override 失败关闭、完整源码清单、结构化 vitest 阈值校验、有限遥测、symlink 安全原子失败证据、mutation 拒绝 skipped / pending 原版运行 |
| P1-E 分析 / restore 语义 | `packages/analysis/src/provenance.ts`、`packages/analysis/src/constraints.ts`、`packages/analysis/src/constraint-collection.ts`、`packages/analysis/src/reference-dynamic-scope.ts`、`packages/analysis/src/symbolic-concolic-orchestration.ts`、`packages/analysis/src/insight.ts`、`packages/analysis/src/call-resolve.ts`、`packages/restore/src/verified-reduction-candidates.ts`、`packages/restore/src/verified-reduction.ts`、`packages/restore/src/transformer/control-flow/indirect-jump/constants.ts` | `packages/verification/src/analysis/improvement-p1e-analysis-semantics.test.ts`、`packages/verification/src/restore/improvement-p1e-restore-semantics.test.ts` | `parseCache` / `metrics` 为显式 opt-in，默认关闭；analysis LOC 基线由 46,428 上调至 47,573（P1-E 语义、gate helper 拆分与对抗审查失败关闭修复，见 `packages/verification/src/analysis/loc-budget.test.ts`）；对抗修复含 degraded / truncated / limited reduction 为 `unverified`、restore 回退 / 降级并移除 `verified-reduction`、顶层 audit `state` / `complete` / `verified`、未绑定 trace 需显式匹配非空 sourceHash、伪造预归一化 trace 拒绝、dynamic-taint 依赖绑定 trace、未绑定 dynamic 不产生矛盾、库边界 schemaVersion 校验 |
| P1-F 公共契约 | `packages/core/src/errors.ts`、`packages/core/src/schema-versions.ts`、`packages/core/src/observability.ts`、`packages/cj/src/cli/diagnostics.ts`、`packages/cj/src/cli/artifacts.ts`、`packages/cj/src/cli/evidence.ts`、`packages/cj/src/cli/options.ts`、`packages/cj/src/cli/model.ts`、`.github/CONTRIBUTING.md`、`.github/SECURITY.md` | `packages/verification/src/improvement-p1f-contracts.test.ts`、`packages/verification/src/improvement-p1f-cli.test.ts`、`packages/verification/src/improvement-p1f-boundary.test.ts` | event sink 默认关闭；内部包仍使用 wildcard exports（把 wildcard 收紧为显式子路径是后续项）；`docs/cli.md` 已由集成负责人更新；对抗修复含 `--help` 从不写 event log 并拒绝冲突组合、corpus floor schemaVersion 经注册表校验、扩展 schema 注册表清单、敌对 Proxy / getter 确定性降级、audit 白名单纳入 `state` / `complete` / `verified` |
| P2-G 性能实验 | `packages/verification/src/optimization/perf-metrics.ts`、`packages/verification/src/optimization/perf-workloads.ts`、`packages/verification/src/optimization/perf-experiments.ts`、`packages/verification/src/optimization/perf-capabilities.ts`、`packages/verification/src/optimization/perf-benchmark.ts`、`docs/real-bundle-metrics.md` §8 | `packages/verification/src/optimization/perf-benchmark.test.ts` | 完整真实语料 heavy 基准未执行；`opFacts` / Cut3 默认启用 / CFG frontier 保持 `not-measured` 且 `defaultEligible: false`；对抗修复含 validator pass 严格重算、共享进程 RSS 归因不可判定（仅 `isolated-child-process`）、确定性证据绑定、opt-in 拒绝传播到门禁 / 状态 / 退出码、超时 / 截断延迟 inconclusive、真实 LRU、实际 parse 计数、`--max-old-space-mb` 仅记录、`--mode` 仅标签、事后超时判定 |
| P2-H 文档与本体 | `docs/status-registry.md`、`docs/vv-runbook.md`、`docs/historical-residuals.md`、`docs/verification-validation.md`、`docs/engine-verification.md`、`ontology/facts/cj-facts.ttl` | `packages/verification/src/ontology-facts.test.ts`、`packages/verification/src/docs-sync.test.ts`、`packages/verification/src/improvement-p2h-docs.test.ts` | 状态已回填 `accepted` 与验收 runId `2026-12-18T20-00-06-498Z`；漂移检查覆盖状态表结构与逐行 runId 归属、文档链接 / 脚本 / CLI 示例 / 路径与本体路径 / 登记值；测试标题 / 任意符号名漂移未单独实现 |

**本地验收结果（同一次六阶段链）**：

| 门禁 | 结果 |
| --- | --- |
| 构建 / 格式 / lint / typecheck | 通过（`tsc -b`、bundle、`oxfmt --check`、`oxlint`、`ultracite check`） |
| 单元 / 集成测试 | 通过：257 文件 / 5032 测试 |
| `engine:verify` | 通过：determinism / differential / environment 均 pass，failures 0 |
| `vv detect` | 通过：13/13 check lanes，0 error，drift 0（证据目录 `2026-12-18T19-46-08-716Z`） |
| 六阶段 `vv all` | 检测 PASS；测试 PASS（5032/5032，lanes 12/12）；验证 PASS（39/39 cases，differential 37/37，validations 11/11）；评估 PASS（score 97.14，Δ 4.21%，p95 28.332ms，lanes 36/36）；确认 PASS（12/12 checks，requirements 31/31）；验收 PASS（`ACCEPTED`，16/16 criteria，failed 0，waived 0，runId `2026-12-18T20-00-06-498Z`） |

**基线变化理由**：`packages/verification/src/vv/baselines/test-files.json` 仅追加 16 个新增测试文件的逐文件下限（保留既有下限，不降额）；`packages/verification/src/analysis/loc-budget.test.ts` 的批准 LOC 预算由 46,428 上调至 47,573（P1-E 语义、gate helper 拆分与对抗审查失败关闭修复，无分析门禁放宽）；`packages/verification/src/vv/baselines/detection.json` 仅更新 `generatedAt`、`configHash` 与 `corpusHash`（配置新增 seed/mutation 字段，语料将 `decode-strings/base64-heuristic` 标为预期分歧、`module/source-type` 标为 syntax 类非语义 case），所有 case 的 `inputHash`/`outputHash` 未变，未删除或放宽失败样本。`api.json`、阈值与 waiver 未变更。

**本地残余清单**：hosted CI / CD / release 与 Node 矩阵未在本地执行；`@vitest/coverage-v8` 缺失导致覆盖率为空且证据门禁失败关闭、CI 分层 / 覆盖率接线未完成，`evaluateP1dReports` 尚未接入 CI / `vv`；完整真实语料 heavy 性能基准未执行；外部隔离声明只是契约 / 证明声明，不创建沙箱；未绑定 trace / dynamic 证据不支持强语义结论或矛盾裁决；`parseCache` 默认关闭；未签名 SHA-256 链只检测一致性，不证明真实性。

## 最终验证与完成标准

集成负责人在干净 checkout、独立临时证据目录和固定 Node/pnpm/tool 版本上运行：

```bash
git diff --check
pnpm format:check
pnpm lint
pnpm typecheck
pnpm build
pnpm test
pnpm engine:verify
pnpm vv:detect
pnpm vv
```

如涉及 release/CI，另执行 workflow contract、CD SHA/provenance、artifact/schema 与 compatibility tests；如涉及 runtime，执行 QuickJS/VM shared contract、resource/security/adversarial tests；如涉及性能，只接受带环境身份的基线对比，不把性能作为语义 pass 条件。

完成标准：

- P0 证据/报告伪造、破坏、部分 runtime、错误状态和 provenance 绕过均为 0；
- 每个新 guard 100% 有接受与拒绝证据，所有非等价定向 mutation 被捕获；
- 任何不完整 analysis 不产生未经披露的 proven deduction；
- runtime 不宣称超过其实际隔离边界，host I/O 和资源上限有可执行测试；
- API、schema、退出码、错误码、facts、docs、baselines 可追溯且无未解释漂移；
- 证据链在一次连续六阶段运行中完整通过，不能跨运行拼接；
- 性能和覆盖率结果可复现、分层、可解释，未用 score 掩盖语义失败；
- 所有未完成能力均登记为有 owner、重新进入条件和验证入口的 backlog。

本计划不要求重写六包架构、不引入新求解器/运行时、不把 VM 变成安全边界、不默认开启尚未测量的高成本优化，也不以代码覆盖率或测试数量单独替代语义验证。
