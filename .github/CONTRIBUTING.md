# 贡献指南

**一次贡献应能独立审查、验证和回滚。** 先说明调用方会看到什么变化，再用测试、规范和本体事实解释为什么成立。仓库验收以同一次 `pnpm vv` 的六阶段裁决为准；合并还要核对目标提交的 CI。

- **开始前**：按 §1–§2 选择提交渠道，确认负责的包和不变量。
- **开发时**：按 §3–§6 划分提交、补齐正反样例，并同步受影响的文档和事实。
- **交付时**：按 §7–§8 核对检查结果和回滚方式。发布另需核对标签与产物来源。

## 1. 开始之前

- 先读 [文档总览](../docs/README.md) 选择阅读路径，再读 [README](../README.md) 了解概览、命令与各 pass 的安全边界；CLI 模式与选项组合规则见 [`docs/cli.md`](../docs/cli.md)，选项定义以 `packages/cj/src/cli/options.ts` 的 `OPTION_SPECS` 为准。
- 改架构、变换、分析层、引擎、rebuild/restore/clean 或 V&V 之前，读 [AGENTS.md](../AGENTS.md) 并查询 [ontology](../ontology/README.md)。
- 安全问题不要开公开 issue，见 [SECURITY.md](./SECURITY.md)。
- 行为准则见 [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)；使用问题先看 [SUPPORT.md](./SUPPORT.md) 的文档地图。

## 2. 贡献路径

| 你想… | 入口 | 需要带上的证据 |
| --- | --- | --- |
| 报告缺陷 | [Bug 表单](https://github.com/CalderKnox/cj/issues/new?template=bug-report.yml) | 最小复现、模式、期望/实际、审计片段 |
| 提议能力 | [功能表单](https://github.com/CalderKnox/cj/issues/new?template=feature-request.yml) | 问题、方案、影响区域、安全边界 |
| 修复或实现 | Pull Request | `pnpm vv` 证据、影响面、回滚方式 |
| 改进文档 | Pull Request | 链接检查；与代码事实一致 |
| 报告漏洞 | [私密安全公告](https://github.com/CalderKnox/cj/security/advisories/new) | 复现、影响版本、可能的修复方向 |

## 3. 开发工作流

1. **从 `main` 建分支**：`fix/<topic>`、`feat/<topic>`、`docs/<topic>`。
2. **一次 PR 只做一件事**。把“重构”和“行为变化”分开，审查和回滚都会更简单。
3. **提交信息用 Conventional Commits**：`feat(scope): …`、`fix(scope): …`、`test(scope): …`、`docs(scope): …`、`chore(scope): …`。仓库历史与 `CHANGELOG.md` 都按这个约定整理。
4. **先写失败测试，再写实现**。测试镜像 `packages/*/src` 的结构；不要 mock quickjs-wasi 或证据链。
5. **有意改变输出时**，单独说明并刷新 V&V 基线；不要为了让失败消失而改基线。
6. **打开 PR 时填写模板**，特别是验证证据、不变量影响与回滚方式。

### 如何划分原子提交

**按行为拆分，不按文件类型拆分。** 例如，收紧测试路径校验时，守卫、合法与非法路径用例、对应的本体事实和文档应一起提交。这样回滚守卫时，不会留下仍宣称它生效的规范。无关的格式调整或导航重排另行提交。

1. **提交前**：用 `git diff --cached` 查看这次实际提交的补丁，用 `git diff --cached --check` 检查空白错误。逐项确认变更目的、验证方法与回滚边界一致。
2. **推送前**：用 `git log --oneline --decorate origin/main..HEAD` 检查顺序，用 `git diff --check origin/main...HEAD` 检查整组提交，再用 `git status --short --branch` 确认没有遗漏文件。`git diff --check HEAD` 只检查工作树相对当前提交的差异。

命令与目录结构不在本文重复，见 [README → 开发命令](../README.md#开发命令)；CLI 模式与选项组合规则详见 [`docs/cli.md`](../docs/cli.md)。

## 4. 完成定义

`pnpm vv` 是仓库级定义：CI 的 `Trusted V&V` job 在 PR / merge_group 上先用 base 提交的验证器、全部非测试辅助模块、ontology schema / shapes、脚本 / actions、包清单与锁文件、构建 / 测试配置覆盖候选检出（覆盖发生在安装与候选代码执行之前，并移除嵌套 `node_modules` / 预置 `dist`），再运行同一条命令；`Candidate V&V` job 原样检出候选提交，直接调用候选构建与真实 `packages/verification/dist/vv/cli.js all` 入口，其证据在独立 clean job 中由 base 的 `.github/scripts/assert-stage.mjs` 核验。每个阶段各有独立 gate（`.github/workflows/reusable-ci.yml`），gate 始终运行并在必需路径失败时显式失败。`push` 到 main、手动执行与未来的定时调用只运行一次完整 V&V。它需要 `open-ontologies` v2.1.0 在 `PATH` 上；CI 由 `.github/actions/setup-environment/action.yml` 固定安装。

以下规则已由 CI 或测试强制，不在本文重复：阶段顺序与 lane 计数、fail-closed 回退（`packages/verification/src/acceptance/clean.test.ts`）、pass 登记与事实标识符漂移（`packages/verification/src/ontology-facts.test.ts`）、公共 API 破坏性漂移（`packages/verification/src/vv/checks/api-compat.ts`）、基线 / 阈值变更的 PR 描述理由（`.github/scripts/assert-baseline-rationale.mjs`）、文档引用的脚本 / 命令 / 路径与本地 Markdown 链接（`packages/verification/src/docs-sync.test.ts`，覆盖 `.github/CONTRIBUTING.md`、`.github/SECURITY.md`、`.github/CODE_OF_CONDUCT.md` 与 `.github/SUPPORT.md`）、计划状态登记表结构与列、计划覆盖、逐行 runId 归属与 pending 措辞（`packages/verification/src/improvement-p2h-docs.test.ts`）。

仍需作者自己确认：新增 / 删除 V&V 阶段或 lane、模块、guard、分析层或不变量时，已在同一个变更里同步 `ontology/facts/cj-facts.ttl` 并复跑 SHACL / ASK。文档所有权见 §6。

## 5. 代码与测试规范

- 格式与 lint 使用 Ultracite（oxfmt + oxlint），见 [README → 开发命令](../README.md#开发命令)。
- 不要用 mock 替换真实运行时；不要把不稳定指纹写成期望值。
- strict TypeScript、测试位置、包依赖单向与 Babel visitor / barrel 约束由 `packages/verification/src/source-layout.test.ts` 与 lint 预设（`typescript/no-explicit-any`、`typescript/ban-ts-comment`）强制；层内导入边界由 `oxlint.config.ts` 的 `no-restricted-imports` 覆盖项强制。

## 6. 文档所有权

| 内容 | Owner | 不要写在哪里 |
| --- | --- | --- |
| 文档层级、阅读路径、当前与历史材料的边界 | [`docs/README.md`](../docs/README.md) | README / CHANGELOG |
| 产品能力、命令入口、目录结构、pass 安全边界 | `README.md` | AGENTS / 本文件 |
| CLI 模式与选项组合；选项定义与适用模式 | `docs/cli.md`；`packages/cj/src/cli/options.ts` 的 `OPTION_SPECS` | AGENTS / 本文件 |
| 代理与开发者工作流、任务入口 | `AGENTS.md` | README |
| 代码验证过的语义事实 | `ontology/` | 任何散文文档 |
| 规范、证明义务、威胁模型 | `docs/` | README |
| 计划状态、证据 runId、新鲜度策略与历史残余 | [docs/status-registry.md](../docs/status-registry.md)、[docs/historical-residuals.md](../docs/historical-residuals.md)（集成负责人维护） | AGENTS / README |
| V&V 运行与排障（本地与 hosted CI 差异、证据保留、失败归因） | [docs/vv-runbook.md](../docs/vv-runbook.md)（集成负责人维护） | 计划文档 / CHANGELOG |
| GitHub 协作与自动化 | `.github/` | README / AGENTS |

## 7. 审查与合并

- `CODEOWNERS` 指定审查归属。
- 必需检查：`.github/workflows/reusable-ci.yml` 的各 job，以及 CodeQL / Dependency Review（按分支保护配置）。
- PR 的 `packages/verification/src/` 非测试模块（`packages/verification/src/vv/`、`packages/verification/src/rebuild/fixtures.ts`、`packages/verification/src/reconstruction/benchmark.ts`、`packages/verification/src/reconstruction/certificate.ts` 等）、`ontology/schema/`、`ontology/shapes/`、CI 脚本 / actions、构建与测试配置、根包清单 / 锁文件不会作为门禁裁判：PR / merge_group 的 Trusted V&V 从 base 提交覆盖这些路径后再安装并运行 V&V，候选路径原样运行候选验证器、配置与真实 CLI 入口并由独立 clean job 核验证据；PR 只能改变被测的 `packages/*/src`、候选 `*.test.ts`、`ontology/facts/` 与 `packages/verification/src/` 测试文件；`.github/scripts/assert-stage.mjs` 还会从 `run-manifest.json` 独立校验累计证据链。修改门禁本身需要维护者显式绕过或单独的基础设施 PR。V&V judge 会在同一 runner 进程内导入并执行候选业务源码，test 阶段还执行候选测试；`GITHUB_ENV` / `GITHUB_PATH` 禁用与 `PATH` 重置只能降低误重定向风险，这不是恶意代码安全沙箱。
- 审查关注：语义是否保持、证据是否可复现、是否引入未证明的泛化、是否破坏分层。
- 维护者可以要求拆分 PR、补充反例或先更新规范，再继续审查。

## 8. 发布

维护者负责发版：

1. 更新 `packages/cj/package.json` 与 `CHANGELOG.md`。
2. 合并到 `main`，等待 CI / CD 绿灯。
3. 确认仓库的 `release` environment 已配置 **required reviewers** 与 `v*.*.*` 的 deployment tag 规则（这些保护规则只能在 GitHub 设置 / API 中配置，不在 YAML 里；`release.yml` 的 `environment: release` 依赖它们）。
4. 推送 `vX.Y.Z` 标签。
5. `.github/workflows/release.yml` 拆成只读 verify 与最小权限 publish：verify 复跑 V&V，按 `release-rebuild` 策略从标签提交重新构建并打包 tarball / SBOM / 校验和，写入并校验 artifact manifest（绑定 commit / tag、toolchain 与 V&V runId），上传 `vv-evidence-release` 证据工件，并从 tarball 安装后跑 CLI / 库入口冒烟；publish 先重新校验 artifact manifest，再持有 `contents:write` / `id-token:write` / `attestations:write`，证明来源、独立执行 `gh attestation verify` 校验 attestation 后创建 GitHub Release。
6. 核对 [npm 分发](./GITHUB.md#npm-分发)。仅 `verify` 超时时，单独重跑该任务。若旧运行没有独立的验证任务，在 `main` 上用 `verify_only` 复核最新稳定版。若目标版本的哈希冲突，停止并核对制品，不重复发布或移动标签。
7. 所有远程 `uses:` 必须是 40 位 commit SHA；`node .github/scripts/check-action-pins.mjs` 在 CI 中强制该规则。

## 9. 行为准则

参与即表示同意遵守 [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)。报告安全问题请使用 [SECURITY.md](./SECURITY.md) 的私密渠道。
