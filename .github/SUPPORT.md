# 支持指南

**结论：先按下面的文档地图定位；文档解决不了再开 issue。安全问题永远走私密渠道，不要开公开 issue。**

```text
交付目标：让使用问题先命中单一事实源，再进入正确的公开或私密渠道
│
├── 1. 文档地图     按问题选择 README / docs / AGENTS / ontology
├── 2. 问题路由     缺陷、能力、漏洞与讨论各自进入对应渠道
└── 3. 提问与预期   版本、环境、最小复现、预期与实际；尽力而为，无商业 SLA
```

## 1. 先查文档

| 你想知道… | 读这里 |
| --- | --- |
| 怎么安装、怎么运行 CLI | [README → 使用](../README.md#使用) |
| CLI 模式与选项组合；完整选项清单 | [docs/cli.md](../docs/cli.md)；`pnpm cj -- --help` |
| 某个 pass 的安全边界与已知限制 | [README](../README.md) 对应章节 |
| 开发命令、测试、V&V、格式化 | [README → 开发命令](../README.md#开发命令) |
| 代理工作流与任务入口 | [AGENTS.md](../AGENTS.md) |
| 模块 / pass / lane / 不变量的语义事实 | [ontology/README.md](../ontology/README.md) |
| 当前计划状态、证据 runId 与新鲜度 | [docs/status-registry.md](../docs/status-registry.md) |
| 如何运行、保留与解释 V&V 证据 | [docs/vv-runbook.md](../docs/vv-runbook.md) |
| 已知残余边界与重新进入条件 | [docs/historical-residuals.md](../docs/historical-residuals.md) |
| rebuild / restore / clean 规范 | [`docs/`](../docs/) |
| 如何贡献、完成定义 | [CONTRIBUTING.md](CONTRIBUTING.md) |
| 漏洞报告 | [SECURITY.md](SECURITY.md) |

## 2. 问题路由

| 情况 | 去哪里 |
| --- | --- |
| 可复现的缺陷、崩溃、误改、fail-closed 退化 | [Bug 表单](https://github.com/CalderKnox/cj/issues/new?template=bug-report.yml) |
| 新能力、新 pass、分析层或文档改进 | [功能表单](https://github.com/CalderKnox/cj/issues/new?template=feature-request.yml) |
| 漏洞、沙箱逃逸、fail-open、供应链问题 | [私密安全公告](https://github.com/CalderKnox/cj/security/advisories/new) |
| 使用问题、设计讨论 | 先查文档；仍无答案时开一个信息完整的 issue |

## 3. 提问时请带上

- 版本或提交：`git rev-parse HEAD`。
- 环境：OS、Node、pnpm，是否使用 `--sandbox`。
- 最小复现：命令 + 最小输入；输入需要脱敏时，描述结构而不是粘贴大文件。
- 预期与实际：包括 `status`、回退行为、审计片段或 `.vv/reports` 阶段状态。
- 已尝试的文档和方案：避免重复往返。

## 4. 响应预期

- 这是单人维护的开源项目，支持为**尽力而为**，没有商业 SLA。
- 安全问题优先于普通 issue；缺陷优先于功能请求。
- 信息完整、可复现的报告会显著加快处理。
- 不保证每个功能请求都会被实现；维护者可能建议先写规范、补反例或缩小范围。

## 5. 不要做什么

- 不要在公开渠道披露未修复的安全问题。
- 不要粘贴正在传播的恶意样本、凭据、个人信息或私有代码。
- 不要用“测试全绿”代替 `pnpm vv`；完成定义见 [CONTRIBUTING.md](CONTRIBUTING.md)。
- 不要要求维护者跳过 V&V 或放宽 fail-closed 来适配你的输入。
