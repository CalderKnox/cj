# 文档总览

**cj 的文档只回答三个问题**。它要解决什么问题，哪些假设支撑实现，以及怎样判断一次变更或一次输出是否成立。

阅读顺序从结论开始，逐层下沉到契约、证据和历史记录。当前能力以源码、测试和本体事实为准，历史计划只说明过去的决策背景。

## 先看结论

| 目标 | 入口 | 读完应得到的答案 |
| --- | --- | --- |
| 判断 cj 能做什么 | [根 README](../README.md) | 产品边界、CLI 主路径、默认验收语义 |
| 选择一条工作流 | [程序指南](program-guide.md) | 分析、重建、还原和 clean 的适用场景 |
| 评估一份输出 | [CLI 参考](cli.md) · [重放规范](restore-spec.md) | 参数组合、审计字段和拒绝原因 |
| 评估一次变更 | [贡献指南](../.github/CONTRIBUTING.md) · [AGENTS.md](../AGENTS.md) | 责任边界、证据清单和完成定义 |

## 阅读路径

### 1. 目标与边界

先确认“可读代码”和“可替换程序”是两个不同目标。静态分析与静态重建不执行输入，严格 clean 才会在封闭运行时重放候选。封闭运行时只能证明文档声明的观测范围。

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
