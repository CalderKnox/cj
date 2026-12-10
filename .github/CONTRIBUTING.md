# 贡献指南

**结论：一次贡献算完成，当且仅当 `pnpm vv` 通过，并且受影响的文档与本体事实已在同一个变更里同步。** 测试通过只是其中一步，不是完成定义。

## 1. 开始之前

- 先读 [README](../README.md) 了解概览、命令与各 pass 的安全边界；CLI 选项与模式细节见 [`docs/cli.md`](../docs/cli.md)。
- 改架构、变换、分析层、引擎、rebuild/restore/clean 或 V&V 之前，读 [AGENTS.md](../AGENTS.md) 并查询 [ontology](../ontology/README.md)。
- 安全问题不要开公开 issue，见 [SECURITY.md](SECURITY.md)。
- 使用问题先看 [SUPPORT.md](SUPPORT.md) 的文档地图。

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

命令与目录结构不在本文重复，见 [README → 开发命令](../README.md#开发命令)；CLI 选项详见 [`docs/cli.md`](../docs/cli.md)。

## 4. 完成定义

在提交审查前，本地至少完成：

```bash
pnpm install --frozen-lockfile
pnpm vv
```

`pnpm vv` 是仓库级定义：检查、测试、验证、评估、确认与验收六个阶段；lane 与阈值全部由 `packages/verification/src/vv/config.json` 定义。证据写入 `.vv/reports/<run-id>/`。它需要 `open-ontologies` v2.1.0 在 `PATH` 上；CI 由 `.github/actions/setup-environment` 固定安装。

基线 / 阈值变更的 PR 描述理由已由 CI 强制（`.github/scripts/assert-baseline-rationale.mjs`），不在本文重复。

同时满足：

- [ ] 没有放宽 fail-closed：`clean` / `restore` / `rebuild` 失败仍回退原始输入。
- [ ] 没有跳过、合并或重排 V&V 阶段来“让门禁变绿”。
- [ ] 变换改动带有 guard 与 effect 证据；结构删除只发生在 effect `none`。
- [ ] 新增/删除模块、pass、guard、分析层、V&V lane、状态、不变量或公共导出时，已同步 `ontology/facts/cj-facts.ttl` 并复跑 SHACL / ASK。
- [ ] 公共导出的变化已更新 `packages/verification/src/vv/baselines/api.json`，且是有意变化。
- [ ] 文档改动遵守所有权：命令入口在 README，CLI 详解在 `docs/cli.md`，架构在 AGENTS，语义在 ontology。

## 5. 代码与测试规范

- 纯 ESM；所有 workspace 包（含 `@cj/verification`）使用 strict TypeScript，由 `tsc -b` 按 project references 构建；Vitest 直接转译运行测试。
- 分层是单向的：`cj → restore → {engine, analysis} → core`；`@cj/verification` 只依赖这些包，不被发布包依赖。变换 pass 只能通过注入的 executor 使用引擎，绝不自己创建 VM。
- 格式与 lint 使用 Ultracite（oxfmt + oxlint），见 [README → 开发命令](../README.md#开发命令)。
- 测试放在 `packages/verification/src/` 并镜像源码模块；`packages/verification/src/engine/`、`packages/verification/src/rebuild/`、`packages/verification/src/restore/` 包含真实 quickjs-wasi 执行、z3 证明与 property tests。
- 不要用 mock 替换真实运行时；不要把不稳定指纹写成期望值。

## 6. 文档所有权

| 内容 | Owner | 不要写在哪里 |
| --- | --- | --- |
| 产品能力、命令入口、目录结构、pass 安全边界 | `README.md` | AGENTS / 本文件 |
| CLI 选项、模式与兼容矩阵 | `docs/cli.md` | AGENTS / 本文件 |
| 代理与开发者工作流、任务入口 | `AGENTS.md` | README |
| 代码验证过的语义事实 | `ontology/` | 任何散文文档 |
| 规范、证明义务、威胁模型 | `docs/` | README |
| GitHub 协作与自动化 | `.github/` | README / AGENTS |

## 7. 审查与合并

- `CODEOWNERS` 指定审查归属。
- 必需检查：六个 V&V 阶段检查，以及 CodeQL / Dependency Review（按分支保护配置）。
- PR 的 `packages/verification/src/vv/`（harness、`config.json`、baselines）不会作为门禁裁判：CI 从 base 提交覆盖该目录后再运行 V&V，PR 只能改变被测的 `packages/*/src` 与 `packages/verification/src/`。修改门禁本身需要维护者显式绕过或单独的基础设施 PR。
- 审查关注：语义是否保持、证据是否可复现、是否引入未证明的泛化、是否破坏分层。
- 维护者可以要求拆分 PR、补充反例或先更新规范，再继续审查。

## 8. 发布

维护者负责发版：

1. 更新 `packages/cj/package.json` 与 `CHANGELOG.md`。
2. 合并到 `main`，等待 CI / CD 绿灯。
3. 确认仓库的 `release` environment 已配置 **required reviewers** 与 `v*.*.*` 的 deployment tag 规则（这些保护规则只能在 GitHub 设置 / API 中配置，不在 YAML 里；`release.yml` 的 `environment: release` 依赖它们）。
4. 推送 `vX.Y.Z` 标签。
5. `.github/workflows/release.yml` 拆成只读 verify 与最小权限 publish：verify 复跑 V&V、生成 tarball / SBOM / 校验和，并从 tarball 安装后跑 CLI / 库入口冒烟；publish 才持有 `contents:write` / `id-token:write` / `attestations:write`，证明来源并创建 GitHub Release。
6. 所有远程 `uses:` 必须是 40 位 commit SHA；`node .github/scripts/check-action-pins.mjs` 在 CI 中强制该规则。

## 9. 行为准则

参与即表示同意遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。报告安全问题请使用 [SECURITY.md](SECURITY.md) 的私密渠道。
