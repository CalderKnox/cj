# 文档总览

**先明确要验证的对象。** 一份输出能否替换原程序，看本次审计和观测范围；仓库变更能否合并，看目标提交的验收与 CI；发布版能否通过 npm 获取，看注册表中的版本和制品完整性。历史计划和旧报告只能解释当时的决策。

## 按问题找答案

| 要做的决定 | 先读 | 再核对 |
| --- | --- | --- |
| 能否在不执行输入的情况下完成任务？ | [根 README](../README.md#使用) | [程序指南](program-guide.md)与 [CLI 参数组合](cli.md) |
| 这份输出能否替换原程序？ | [解读审计结果](../README.md#如何解读结果) | [重放规范](restore-spec.md)、[clean 规格](clean-spec.md)与[引擎观测范围](engine-verification.md) |
| 这次改动需要哪些验证？ | [仓库规则](../AGENTS.md)与[贡献指南](../.github/CONTRIBUTING.md) | [本体事实](../ontology/README.md)与 [V&V 判据](verification-validation.md) |
| 哪一次运行支持合并结论？ | [V&V 运行手册](vv-runbook.md) | 目标提交的 CI、同一 runId 的六阶段产物与最终裁决 |
| GitHub 已发布，npm 需要补发吗？ | [分发与恢复](../.github/GITHUB.md#npm-分发) | [交付证据](verification-validation.md#92-共享-provenance工具边界与发布策略p0-b)中的目标版本、作用域包 SHA-512 与 `latest` |
| 从已发布版本升级要改什么？ | [变更日志](../CHANGELOG.md) | 对应版本的迁移说明；[状态登记表](status-registry.md)用于追溯历史 |

## 阅读路径

### 1. 目标与边界

先确认“可读代码”和“可替换程序”是两个不同目标。`--analyze` 和 `--rebuild` 不执行输入。`--restore` 与默认 `--clean` 可以对变更候选进行重放，结论只覆盖当前配置下实际观测到的行为。

- [程序指南](program-guide.md)
- [CLI 参考](cli.md)
- [重建规范](bundle-rebuild.md)
- [还原规范](restore-spec.md)
- [引擎验证边界](engine-verification.md)

### 2. 架构与语义契约

再沿包依赖向下阅读。公共入口位于 `packages/cj`，变换位于 `packages/restore`，只读分析位于 `packages/analysis`，封闭运行时位于 `packages/engine`，共享原语位于 `packages/core`。

- [程序分析契约](program-analysis.md)
- [分析 IR](analysis-ir.md)
- [代码属性图](cpg.md)
- [洞察引擎](insight-engine.md)
- [逆问题与闭合范围](reconstruction-inverse-problem.md) · [重建闭合范围](reconstruction-closed-scope.md)
- [技术选型](technology-selection.md)

### 3. 证据与门禁

最后确认证据怎样产生、怎样绑定到同一 runId，以及哪些不完整结果必须拒绝。仓库级完成定义是六阶段 V&V，通过本地预检不能替代 hosted CI。

- [V&V 规范](verification-validation.md)
- [V&V 运行手册](vv-runbook.md)
- [本体维护规则](../ontology/README.md)
- [计划状态登记表](status-registry.md)
- [历史残余](historical-residuals.md)

### 4. 计划与历史记录

计划文档保留设计动机、实验范围和已知限制。它们不能替代当前源码、测试或本体事实。先查状态登记表，再决定是否需要重读某份历史计划。

- [改进计划 1](improvement-plan-1-adaptive-cook.md)
- [全仓库改进计划](improvement-plan.md)
- [能力增强并行计划](capability-enhancement-parallel-plan.md)
- [分析 IR 开发计划](analysis-ir-development-plan.md)
- [混合分析优化规范](hybrid-analysis-optimization-spec.md)
- [真实 bundle 度量](real-bundle-metrics.md)

## 变更时的最短路线

1. 先读 [AGENTS.md](../AGENTS.md)，确认负责的包、公共契约和验证入口。
2. 再查 [状态登记表](status-registry.md)，避免把归档计划当成当前路线。
3. 改代码时同步测试、本体事实和受影响的规范文档。
4. 改文档时运行 `pnpm docs:check`，确认脚本、命令、路径和状态登记仍能被机器核对。
5. 最后运行与改动边界匹配的定向测试，再运行 `pnpm vv` 形成完整证据链。

## 证据优先级

当两份材料出现冲突时，按以下顺序处理。

1. 当前提交的源码、测试结果和 V&V 报告
2. `ontology/facts/cj-facts.ttl` 及其源码证据
3. 当前规范文档与运行手册
4. `CHANGELOG.md` 的版本说明
5. 计划文档和历史验收快照

旧 runId 只能说明当时的工作树状态，不能替代当前提交的验证。任何未完成或未观测到的部分都应保留为未知，并在审计或 V&V 结果中明确写出。
