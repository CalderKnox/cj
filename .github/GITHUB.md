# `.github/` — 协作入口与自动化契约

**一句话结论：本目录不生产第二份事实，只把仓库已有的事实源翻译成 GitHub 能执行的入口、模板与门禁。**

- **人**从这里进入：报告问题、提交 PR、了解支持与安全流程。
- **机器**从这里执行：`pnpm vv` 六阶段证据链、CodeQL、依赖审查、发布与来源证明。
- **事实**仍归原有 owner：命令看 [README](../README.md)，代理工作流看 [AGENTS.md](../AGENTS.md)，语义事实看 [ontology/README.md](../ontology/README.md)。本目录若与它们冲突，以它们为准并修正本目录。

---

## 1. 金字塔：一个目标，三层支撑

```text
目标：任何一次变更都可复现、可验证、可回退，且只有一条事实源
│
├── 协作层（人）         CONTRIBUTING · SUPPORT · SECURITY · CODE_OF_CONDUCT
│                        CODEOWNERS · PR 模板 · Issue 表单
│
├── 自动化层（机器）     CI（六阶段 V&V）· CD（候选制品）· Release（标签发布）
│                        CodeQL · Dependency Review · setup-environment
│
└── 治理层（长期）       dependabot · release notes 分类 · Copilot 指令
```

三层互不重叠，合起来覆盖“提交前—合并前—合并后—发版后”的完整生命周期。每一层都只回答一个问题：

| 层 | 回答的问题 | 失败时发生什么 |
| --- | --- | --- |
| 协作层 | 人如何提出、讨论和提交变更？ | 模板与指南阻止信息不全的 issue / PR |
| 自动化层 | 变更是否满足完成定义？ | 门禁失败即不可合并；发布失败即不产出 Release |
| 治理层 | 依赖、标签、发布说明和 AI 建议如何长期不漂移？ | Dependabot 开 PR；release 分类回落到 Other |

---

## 2. 目录地图

```text
.github/
├── GITHUB.md                       # 本文件：入口与维护规则
├── CONTRIBUTING.md                 # 贡献流程与完成定义
├── CODE_OF_CONDUCT.md              # 社区行为准则
├── SECURITY.md                     # 漏洞报告与安全范围
├── SUPPORT.md                      # 文档地图与问题路由
├── CODEOWNERS                      # 审查归属
├── PULL_REQUEST_TEMPLATE.md        # PR 证据清单
├── release.yml                     # GitHub 自动发布说明的分类规则
├── dependabot.yml                  # 依赖与 Actions 更新策略
├── copilot-instructions.md         # 链接到根目录 AGENTS.md
│
├── ISSUE_TEMPLATE/
│   ├── config.yml                  # 关闭空 issue，给出安全/支持入口
│   ├── bug-report.yml              # 可复现、可脱敏的缺陷表单
│   └── feature-request.yml         # 以问题为中心的提案表单
│
├── workflows/
│   ├── ci.yml                      # 薄调用方：push / PR → reusable-ci
│   ├── reusable-ci.yml             # 六阶段 V&V + 六个独立 gate
│   ├── cd.yml                      # main 绿灯后产出候选制品
│   ├── release.yml                 # vX.Y.Z 标签：复跑 V&V、证明、发布
│   ├── codeql.yml                  # 静态安全扫描（PR / main / 每周）
│   └── dependency-review.yml       # PR 依赖漏洞门禁
│
├── actions/
│   └── setup-environment/
│       └── action.yml              # pnpm + Node + 依赖 + open-ontologies 的唯一安装处
│
└── scripts/
    ├── assert-stage.mjs            # 把某个 V&V 阶段 artifact 变成独立检查
    └── check-action-pins.mjs       # 校验 workflow 中的 Action 固定到 commit SHA
```

> 与通用模板的差异：本仓库没有按“域”拆分的 instruction 文件；
> 代理指令统一由根目录 [AGENTS.md](../AGENTS.md) 承担，避免同一规则在多处漂移。

---

## 3. 流水线：触发到结果

| 触发 | 工作流 | 产出 | 失败语义 |
| --- | --- | --- | --- |
| PR / push `main` | `ci.yml` → `reusable-ci.yml` | `.vv/reports` 证据 artifact + 6 个阶段检查 | 任一类检查失败即阻断合并 |
| `main` 上 CI 成功 | `cd.yml` | `dist/` tarball、SBOM、SHA256SUMS 候选制品 | 打包失败不产出制品；不发布 |
| 推送 `vX.Y.Z` 标签 | `release.yml` | GitHub Release + 证明 + 制品 | 标签与 `packages/cj/package.json` 不一致即失败；V&V 失败即不发布 |
| PR | `dependency-review.yml` | PR 内的依赖差异审查 | 高危漏洞阻断 |
| PR / `main` / 每周 | `codeql.yml` | CodeQL SARIF 结果 | 安全问题进入 code scanning |

**为什么六阶段要在一个 job 里跑？** `detect → test → verify → evaluate → confirm → accept` 共享累计 SHA-256 证据链；拆成六个进程会破坏链。`reusable-ci.yml` 只跑一次 `pnpm vv`，再由 `.github/scripts/assert-stage.mjs` 把每个阶段 artifact 映射成独立检查，既保住证据链，又让 ruleset 可以逐阶段要求。

**为什么 CD 不发布？** 合并只代表“可交付”。发布需要一个显式、不可歧义的版本标签，并在发布前对同一提交重新跑 V&V、生成 SBOM 与来源证明。两件事分开，回滚边界才清楚。

---

## 4. 单一事实源

| 事实 | 唯一 owner | 本目录如何引用 |
| --- | --- | --- |
| CLI、命令、目录结构、pass 安全边界 | [README.md](../README.md) | 文档只链接，不复制命令清单 |
| CLI 选项、模式与兼容矩阵 | [docs/cli.md](../docs/cli.md) | 文档只链接，不复制选项清单 |
| 代理工作流与任务入口 | [AGENTS.md](../AGENTS.md) | PR 引用其章节 |
| 模块、pass、lane、不变量的语义事实 | [`ontology/`](../ontology/README.md) | 变更时同步 `ontology/facts/cj-facts.ttl` 并复跑检查 |
| 检查 / 测试 / 验证 lane 数量与阈值 | `packages/verification/src/vv/config.json` | 工作流不写死 lane 数量，只消费证据 |
| 基线 / 阈值变更的原因 | PR 描述的“### 基线 / 阈值变更原因”一节（`PULL_REQUEST_TEMPLATE.md`） | `reusable-ci.yml` 的 `baseline-rationale` job 调用 `.github/scripts/assert-baseline-rationale.mjs`，脚本从 base 提交读取 |
| 阶段 artifact 文件名 | `packages/verification/src/vv/stage-order.json`（`.github/scripts/assert-stage.mjs` 从中派生） | gate 直接调用该脚本 |
| Node / pnpm / open-ontologies 版本 | `.github/actions/setup-environment/action.yml`（权威） | 所有需要 Node/pnpm 的工作流复用该 action；CodeQL 与 Dependency Review 只使用官方 action。`reusable-ci.yml` 的默认输入必须与 action.yml 保持一致 |
| 发布说明分类 | `.github/release.yml` | `release.yml` 使用 `--generate-notes` |
| 变更日志 | [CHANGELOG.md](../CHANGELOG.md) | Release 不替代人工变更日志 |

---

## 5. 维护规则：改一处，必须同步另一处

| 当你改变… | 必须同时更新… | 验证 |
| --- | --- | --- |
| `package.json` 脚本 | `README.md` 命令章节 | 人工同步；`check/documentation` 只覆盖 README/docs，不扫描 `.github` |
| Node / pnpm 版本 | `setup-environment/action.yml`（权威）与 `reusable-ci.yml` 的默认输入 | 一次 PR 的 CI |
| V&V 阶段名或数量 | `packages/verification/src/vv/stage-order.json`、`.github/scripts/assert-stage.mjs`、`reusable-ci.yml` 的 matrix、`ontology/facts/cj-facts.ttl` | `pnpm vv` + 本体检查 |
| lane 数量、测试下限或阈值 | `packages/verification/src/vv/config.json`、`ontology/facts/cj-facts.ttl` | `pnpm vv`；基线 / 阈值变更必须有 PR 描述理由（见 §4）；不要在本目录重复这些数字 |
| 公共导出 | README / AGENTS / 本体、`packages/verification/src/vv/baselines/api.json` | `check/api-compat` |
| PR / issue 标签 | `release.yml`、`dependabot.yml`、`CONTRIBUTING.md` | 下一次自动发布说明 |
| Action 版本 | 由 Dependabot 提 PR，不手工跳大版本 | 本地 `actionlint`；CI 目前不 lint workflows |

工作流本身的改动准则：

1. **最小权限**：默认 `contents: read`；只有 Release 拿 `contents: write` 与证明权限。
2. **必须有超时**：每个执行 job 都要有时限（reusable workflow 的调用方 job 由被调用 job 约束）；V&V 45 分钟，发布 60 分钟，其余 10–20 分钟。
3. **必须有并发组**：PR 与 main 的新推送取消旧运行；发布不取消。
4. **不吞错**：V&V、打包、发布步骤不得使用 `continue-on-error`。
5. **不写第二份工具链**：新增工作流一律 `uses: ./.github/actions/setup-environment`。
6. **不在 YAML 里写业务规则**：证据链、lane、阈值都留在 `packages/verification/src/vv/`。

---

## 6. 常见任务

### 新增一个必需检查

1. 在 `reusable-ci.yml` 的 `gate.matrix.include` 增加阶段，或在独立工作流中增加 job。
2. 若新增 V&V 阶段，先改 `packages/verification/src/vv/` 与本体事实，再改 `assert-stage.mjs` 的 `STAGE_FILES`。
3. 在 ruleset / 分支保护中按 job 名启用检查；矩阵 job 的名称形如 `CI / 检查 (detect)`（reusable workflow 的检查带调用方前缀）。

### 发版

1. 更新 `packages/cj/package.json` 版本与 `CHANGELOG.md`。
2. 合并到 `main`，等待 CI 与 CD 绿灯。
3. 推送与版本一致的标签：`git tag v1.0.0 && git push origin v1.0.0`。
4. Release 工作流会复跑 V&V，生成 tarball / SBOM / 校验和，证明来源，再创建 Release。

### 本地预检

```bash
pnpm vv          # 仓库级完成定义；需要 open-ontologies v2.1.0 在 PATH
actionlint       # 修改 workflows 后检查语法
```

---

## 7. 检查清单

- [ ] 本目录没有复制 README / AGENTS / ontology 的事实，只链接。
- [ ] 新工作流使用 `setup-environment`，有权限、超时和并发组。
- [ ] 没有在自动路径上放宽 fail-closed 或跳过 V&V。
- [ ] 标签、Dependabot 分组与 release 分类保持一致。
- [ ] 改动 V&V 阶段或 lane 后，本体事实已同步并通过 SHACL / ASK。
