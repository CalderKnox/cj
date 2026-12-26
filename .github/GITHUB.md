# `.github/` — 协作入口与自动化契约

**交付分三个问题：提交是否通过验收，标签是否生成可信制品，用户能否从 npm 获取对应版本。** 先按[流水线结果](#3-流水线触发到结果)定位失败环节。若 GitHub Release 已发布而 npm 验证超时，直接看 [npm 分发](#npm-分发)，不要重推标签。

- **人**从这里进入：报告问题、提交 PR、了解支持与安全流程。
- **机器**从这里执行：`pnpm vv` 六阶段证据链、CodeQL、依赖审查、发布与来源证明。
- **事实**仍归原有 owner：命令看 [README](../README.md)，跨主题导航看 [文档总览](../docs/README.md)，代理工作流看 [AGENTS.md](../AGENTS.md)，语义事实看 [ontology/README.md](../ontology/README.md)。本目录若与它们冲突，以它们为准并修正本目录。

---

## 1. 金字塔：一个目标，三层支撑

```text
目标：任何一次变更都可复现、可验证、可回退，且只有一条事实源
│
├── 协作层（人）         CONTRIBUTING · SUPPORT · SECURITY · CODE_OF_CONDUCT
│                        CODEOWNERS · PR 模板 · Issue 表单
│
├── 自动化层（机器）     CI（六阶段 V&V）· CD（非可发布候选制品）· Release（标签重建发布）
│                        Publish npm（作用域包分发与验证）· CodeQL · Dependency Review
│
└── 治理层（长期）       dependabot · release notes 分类 · Copilot 指令
```

三层互不重叠，合起来覆盖“提交前—合并前—合并后—发版后”的完整生命周期。每一层都只回答一个问题：

| 层 | 回答的问题 | 失败时发生什么 |
| --- | --- | --- |
| 协作层 | 人如何提出、讨论和提交变更？ | 模板与指南阻止信息不全的 issue / PR |
| 自动化层 | 哪个提交、制品或版本通过了检查？ | 必需门禁失败时不合并；分发验证失败不撤销已创建的 Release |
| 治理层 | 依赖、标签、发布说明和 AI 建议如何长期不漂移？ | Dependabot 开 PR；release 分类回落到 Other |

---

## 2. 目录地图

目录内容不在此复制，以文件自身为准：工作流在 `.github/workflows/`（`ci.yml` 只调用 `reusable-ci.yml`，逻辑都在后者），工具链在 `.github/actions/setup-environment/action.yml`，门禁脚本在 `.github/scripts/`。CI / CD / release 的运行与证据解释见 [V&V 运行手册](../docs/vv-runbook.md)；计划当前状态见 [状态登记表](../docs/status-registry.md)；未闭合残余与重新进入条件见 [历史残余](../docs/historical-residuals.md)。

> 与通用模板的差异：本仓库没有按“域”拆分的 instruction 文件；
> 代理指令统一由根目录 [AGENTS.md](../AGENTS.md) 承担，避免同一规则在多处漂移。

---

## 3. 流水线：触发到结果

**一次成功只证明本阶段的结果。** 沿目标 SHA、发布标签和包版本依次核对，不用下游状态推断上游失败，也不用上游绿灯代替下游验证。

| 要确认什么 | 看哪个工作流 | 判断依据 |
| --- | --- | --- |
| 这次变更可以合并吗？ | CI、CodeQL 与分支要求的检查 | 目标 SHA 的必需检查全部通过，六阶段验收为 `ACCEPTED` |
| `main` 可以打包吗？ | CD | 成功 CI 的证据与目标提交一致，候选制品通过校验；不用于发布 |
| 这个标签已经发布吗？ | Release | 标签指向已验证提交，重新构建并验证来源后创建正式 Release |
| npm 分发完成了吗？ | Publish npm | `verify` 同时确认目标版本的 SHA-512 和 `latest`；[超时或冲突的处理](#npm-分发)不同 |

### CI：一次运行形成证据，独立门禁核对结论

`detect → test → verify → evaluate → confirm → accept` 共享一条累计 SHA-256 证据链。`reusable-ci.yml` 将六阶段放在一次运行中，再用独立任务逐阶段核对。推送到 `main` 或手动触发时只运行一次完整 V&V；PR 和 merge group 还要区分两条证据链：

- **Trusted V&V：候选能否通过基准版本的检查？** 在安装或执行候选代码前校验 `.trusted` 检出，用基准提交的验证器、非测试辅助模块、本体 schema / shapes、配置、基线、脚本、Actions、包清单、锁文件和构建测试配置覆盖对应路径，并清理预置的 `node_modules` 和 `dist`，再运行 `pnpm vv`。
- **Candidate V&V：候选自身的流程能否成立？** 保留候选源码，用经过校验的基准 `setup-environment` 安装工具链。安装后暂存并移走 `.trusted-candidate-setup` 的 action 清单，直接构建并执行 `packages/verification/dist/vv/cli.js all`，上传证据后恢复清单供 runner 收尾。独立的干净 runner 用基准提交的 `assert-stage.mjs` 复核候选证据。

两条路径各自清空 `.vv`、生成并上传独立证据。`verify-evidence-run.mjs` 要求恰好一个与本次调用时间、manifest 和 `runId` 一致的完整目录；`assert-stage.mjs` 重算证据链并核对阶段结果。必需路径失败或缺失时，门禁不得以跳过代替通过。

**隔离边界**：限制候选步骤写入 `GITHUB_ENV`、`GITHUB_PATH` 并重置 `PATH`，能减少误重定向，但同一 runner 仍执行候选源码和测试。这不是恶意代码沙箱；工作流本身仍需 CODEOWNERS 审查和分支保护。详见 [CI 集成](../docs/verification-validation.md#9-ci-集成)。

### 发布：按制品追溯来源

1. **CD 只生成候选。** `cd.yml` 校验 `main` 提交的成功 CI 和未过期的 `vv-evidence-trusted`，再构建、核对 `dist/artifact-manifest.json`。手动运行必须显式传入 40 位 SHA 和 CI run ID。`cj-release-candidate-*` 不生成发布来源证明，也不能直接发布。
2. **Release 从标签重建。** `release.yml` 不提升 CD 候选。它重跑 V&V，上传 `vv-evidence-release`，按已验证的提交重新核对清单。只有生成来源证明并独立通过 `gh attestation verify` 后，才创建 GitHub Release。
3. **npm 验证作用域包。** `publish.yml` 从已验证的 Release 附件生成 `@calderknox/cj`。只有注册表的 `latest` 指向目标版本，且该版本的 SHA-512 匹配作用域包，才能确认分发。清单字段和证据保留要求见 [V&V 运行手册](../docs/vv-runbook.md#11-cd--release-provenancep0-b)。

---

## 4. 单一事实源

| 事实 | 唯一 owner | 本目录如何引用 |
| --- | --- | --- |
| CLI、命令、目录结构、pass 安全边界 | [README.md](../README.md) | 文档只链接，不复制命令清单 |
| 文档层级、阅读路径、当前与历史材料的边界 | [docs/README.md](../docs/README.md) | 文档只链接，不重复建立第二份目录 |
| CLI 模式与选项组合；选项定义与适用模式 | [docs/cli.md](../docs/cli.md)；`packages/cj/src/cli/options.ts` 的 `OPTION_SPECS` | 文档只链接，不复制选项清单 |
| 代理工作流与任务入口 | [AGENTS.md](../AGENTS.md) | PR 引用其章节 |
| 模块、pass、lane、不变量的语义事实 | [`ontology/`](../ontology/README.md) | 变更时同步 `ontology/facts/cj-facts.ttl` 并复跑检查 |
| 检查 / 测试 / 验证 lane 数量与阈值 | `packages/verification/src/vv/config.ts` 的 `DEFAULT_CONFIG`（`packages/verification/src/vv/config.json` 只覆盖默认值） | 工作流不写死 lane 数量，只消费证据 |
| 基线 / 阈值变更的原因 | PR 描述的“### 基线 / 阈值变更原因”一节（`PULL_REQUEST_TEMPLATE.md`） | `reusable-ci.yml` 的 `baseline-rationale` job 调用 `.github/scripts/assert-baseline-rationale.mjs`，脚本从 base 提交读取，覆盖 `packages/verification/src/vv/baselines/`、`packages/verification/src/vv/config.json`、`packages/verification/src/vv/config.ts` 与 `packages/verification/src/analysis/loc-budget.test.ts` |
| 阶段 artifact 文件名 | `packages/verification/src/vv/stage-order.json`（`.github/scripts/assert-stage.mjs` 从中派生） | gate 直接调用该脚本 |
| CD / release provenance 与 artifact manifest | `.github/workflows/cd.yml` / `.github/workflows/release.yml` 与 `.github/scripts/write-artifact-manifest.mjs` / `.github/scripts/assert-artifact-manifest.mjs` | 策略与字段由脚本和离线 contract 测试校验，运行手册只解释不复制 |
| npm 作用域包与分发结果 | `.github/scripts/pack-npm.sh` 与 `.github/workflows/publish.yml` | 重打包脚本计算预期 SHA-512，`verify` 与注册表比对；[恢复指南](#npm-分发)说明如何处理差异 |
| Node / pnpm / open-ontologies 版本 | `.github/actions/setup-environment/action.yml`（权威） | `reusable-ci.yml` 的默认输入与该 action 保持一致。npm 的发布任务复用 `prepare` 解析出的 Node 版本，不检出仓库；CodeQL 与 Dependency Review 只使用官方 action |
| 发布说明分类 | `.github/release.yml` | `release.yml` 使用 `--generate-notes` |
| 变更日志 | [CHANGELOG.md](../CHANGELOG.md) | Release 不替代人工变更日志 |

---

## 5. 维护规则：改一处，必须同步另一处

| 当你改变… | 必须同时更新… | 验证 |
| --- | --- | --- |
| `package.json` 脚本 | `README.md` 命令章节与必要的文档入口 | `pnpm docs:check` 或 `packages/verification/src/docs-sync.test.ts`：文档只提到存在的 `pnpm` 脚本、`cj` 命令示例可解析、反引号仓库路径存在。`check/documentation` 的扫描根由 `packages/verification/src/vv/config.ts` 的 `docs.roots` 给出，包含 `.github` |
| Node / pnpm 版本 | `.github/actions/setup-environment/action.yml`（权威）与 `reusable-ci.yml` 的默认输入 | 一次 PR 的 CI |
| V&V 阶段名或数量 | `reusable-ci.yml` 的 `gate.matrix.include`、`ontology/facts/cj-facts.ttl` | 阶段集合与顺序由 `packages/verification/src/vv/stage-order.json` 定义；`assert-stage.mjs` 从中读取文件名，无需手改。matrix 与本体事实没有机器校验 |
| lane 数量、测试下限或阈值 | `packages/verification/src/vv/config.ts` 的 `DEFAULT_CONFIG`、`packages/verification/src/vv/config.json`、`ontology/facts/cj-facts.ttl` | `packages/verification/src/vv.test.ts` 与本体 INV-6 各自固定一侧的 lane 计数，不互相对照；改动 `packages/verification/src/vv/baselines/`、`packages/verification/src/vv/config.json`、`packages/verification/src/vv/config.ts` 或 `packages/verification/src/analysis/loc-budget.test.ts` 必须有 PR 描述理由（见 §4）；`DEFAULT_CONFIG` 中的默认阈值也在该检查内，除 `packages/verification/src/analysis/loc-budget.test.ts` 外，`packages/verification/src/vv/baselines/` 之外的 golden 不在该检查内；测试下限变更需同步 `packages/verification/src/vv.test.ts` 与 `ontology/facts/cj-facts.ttl`；不要在本目录重复这些数字 |
| 公共导出 | README / AGENTS / 本体、`packages/verification/src/vv/baselines/api.json` | `check/api-compat`（`packages/verification/src/vv/checks/api-compat.ts`，只拦破坏性变化）；事实引用的导出名由 `packages/verification/src/ontology-facts.test.ts` 校验 |
| PR / issue 标签 | `release.yml`、`dependabot.yml`、`PULL_REQUEST_TEMPLATE.md` | 下一次自动发布说明 |
| Action 版本 | Dependabot 每个工作日检查工作流和共享 Action 的 SHA 并提 PR。新增共享 Action 目录时同步更新 `dependabot.yml`，不手工跳大版本 | 本地 `actionlint`；CI 目前不 lint workflows |

工作流本身的改动准则：

1. **最小权限**：默认 `contents: read`。只有 Release 的发布任务可写入仓库内容和来源证明。Publish npm 中只有 `publish` 可申请 OIDC 令牌，`verify` 不申请任何仓库权限。其他写权限限于 `dependency-review.yml` 的 `pull-requests: write` 与 `codeql.yml` 的 `security-events: write`。
2. **必须有超时**：每个执行 job 都要有时限（reusable workflow 的调用方 job 由被调用 job 约束）。
3. **必须有并发组**：PR 与 main 的新推送取消旧运行；发布不取消。
4. **不吞错**：V&V、打包、发布步骤不得使用 `continue-on-error`。
5. **不写第二份工具链**：新增工作流一律 `uses: ./.github/actions/setup-environment`。
6. **不在 YAML 里写业务规则**：证据链、lane、阈值都留在 `packages/verification/src/vv/`。

---

## 6. 常见任务

### 新增一个必需检查

1. 在 `reusable-ci.yml` 的 `gate.matrix.include` 增加阶段，或在独立工作流中增加 job。
2. 在 ruleset / 分支保护中按 job 名启用检查；矩阵 job 的名称形如 `CI / 检查 (detect)`（reusable workflow 的检查带调用方前缀）。

### 发版

1. 更新 `packages/cj/package.json` 版本与 `CHANGELOG.md`。
2. 合并到 `main`，等待 CI 与 CD 绿灯。
3. 确认 `release` 环境已配置必需审核人与 `v*.*.*` 标签规则后，在通过检查的提交上创建并推送附注标签，例如 `git tag -a v2.1.2 -m 'chore(release): v2.1.2' && git push origin refs/tags/v2.1.2`。
4. Release 工作流会复跑 V&V，重新构建 tarball / SBOM / checksums，写出并校验 artifact manifest，上传 `vv-evidence-release`，生成来源证明并独立执行 `gh attestation verify` 后才创建 Release（不提升 CD 候选）。

### npm 分发

**先判断需要重跑哪个任务。** 如果 `publish` 已成功而 `verify` 超时，只重跑 `verify`，复用该次运行的预期 SHA-512。如果旧运行没有独立的 `verify`（如 `v2.1.2`），从 `main` 新建 `verify_only` 运行。它会重新验证最新稳定 Release 的来源并重打作用域包，不会再次发布，也不会改写旧运行的结论。

#### 选择运行方式

在 Actions → Publish npm → Run workflow 选择 `main`，输入最新稳定标签。`verify_only` 优先于 `dry_run`。

| 目的 | 选项 | 执行范围 |
| --- | --- | --- |
| 核对线上版本 | 勾选 `verify_only` | 比对目标哈希与 `latest`，跳过安装、预演和发布 |
| 发布预演 | 仅勾选 `dry_run`（默认） | 隔离安装并冒烟测试；新版本只预演，不验证线上可用性；已存在且哈希一致的版本仍执行 `verify` |
| 正式补发 | 两项都不勾选 | 同版本同哈希跳过写入；只允许发布尚不存在且比 `latest` 更新的版本 |

#### 根据日志处理失败

每次查询都记录尝试次数、目标 `expected`、实际 `latest` 和目标版本的 `integrity`。比对对象是 **npm 作用域包**，不是 GitHub Release 的原始 tarball。下表适用于只读 `verify`；写入前若查询失败或结果矛盾，不能据此认定版本不存在。

| 观测结果 | 结论与操作 |
| --- | --- |
| `match` 且 `latest` 等于目标版本 | 分发验证通过，无需补发 |
| `absent`、`unknown` 或 `match` 但 `latest` 落后 | 版本暂不可见、查询失败或标签滞后。最多查询 12 次，累计等待 470 秒，每次请求限时 10 秒；超时后先只重跑验证 |
| `conflict`、元数据无效或 `latest` 已超前 | 立即停止。核对来源、版本和归档；不移动 Git 标签，不回退 `latest` |

#### 自动触发与首次配置

`publish.yml` 监听 `Release` 工作流成功完成，不依赖 `GITHUB_TOKEN` 创建发布页后再次触发 `release` 事件。只处理最新的正式 Release。安装命令是 `npm install --global @calderknox/cj`；不要安装无作用域的同名包。

正式分发时，`prepare` 和 `publish` 分别查询注册表，避免重跑时沿用过期的发布许可。只有 `publish` 拥有 `id-token: write`，使用 npm OIDC，写入前重新校验下载归档的 SHA-512，不需要 `NPM_TOKEN`。

**首次启用**：把工作流合并到 `main`，在 GitHub 配置 `npm` environment，仅允许 `main` 部署。在 npm 的 `@calderknox/cj` 设置中配置 GitHub Actions Trusted Publisher：仓库 `CalderKnox/cj`、文件名 `publish.yml`、环境 `npm`，允许直接 `npm publish`。也可先运行 `npm trust list @calderknox/cj`，确认没有现存配置后再执行：

```bash
npm trust github @calderknox/cj --repository CalderKnox/cj --file publish.yml --environment npm --allow-publish
```

### 本地预检

本地命令见 [README → 开发命令](../README.md#开发命令)。`pnpm vv` 需要 `open-ontologies` 在 `PATH` 上，固定版本见 `.github/actions/setup-environment/action.yml`；修改 workflows 后用 `actionlint` 检查语法。

---

## 7. 检查清单

- [ ] 本目录没有复制 README / AGENTS / ontology 的事实，只链接。
- [ ] 新工作流使用 `setup-environment`，有权限、超时和并发组。
- [ ] 没有在自动路径上放宽 fail-closed 或跳过 V&V。
- [ ] 标签、Dependabot 分组与 release 分类保持一致。
- [ ] 改动 V&V 阶段或 lane 后，本体事实已同步并通过 SHACL / ASK。

### 第四轮并行精修补充（2026-12-20）

- CD 除 provenance 与证据链外，复制可信 `stage-order.json` 并对六阶段独立运行 `assert-stage.mjs`，要求每阶段 `status === "pass"` 与 `accept.verdict === "ACCEPTED"`。
- baseline-rationale 使用 `--no-renames` 的 diff 输出，重命名受守卫基线 / 配置路径不能绕过理由检查。
- 候选 / 可信 setup 与证据核验边界保持不变；新增 V&V 检查需继续通过 `ci-workflow-contract.test.ts` 与 `improvement-p0b-provenance.test.ts`。

### 第五轮并行精修补充（2026-12-20）

- `check-action-pins.mjs` 解析带引号键、冒号前空白、flow mapping 与空 `uses`，远端 action 必须固定到完整 commit SHA。
- clean 模式证据校验始终要求 `environment.git.dirty === false`；CD 阶段断言、candidate 可信 setup 与 `--expected-commit` 绑定不变。
