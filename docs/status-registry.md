# 当前计划状态登记表

**当前主路线是[全仓库改进计划 1](improvement-plan-1-adaptive-cook.md)。Wave 1 已通过本地验收。** 该结论只覆盖表中 runId 对应的历史提交与工作树快照，不表示当前 `HEAD` 已重新验收。

判断后续工作时，先查表中状态。未登记的计划不进入当前路线。要复核当前 HEAD，请按[运行手册](vv-runbook.md)重新执行六阶段验证。要重启历史工作，请先核对[残余问题与重新进入条件](historical-residuals.md)。

跨主题阅读从[文档总览](README.md)开始。本文只登记计划状态、证据 runId 和新鲜度策略，不承担产品能力或架构目录的职责。

## 当前登记

| 文档 | 状态 | 负责人 | 证据 runId | 日期 | 实施进度 | 新鲜度策略 |
| --- | --- | --- | --- | --- | --- | --- |
| [docs/improvement-plan.md](improvement-plan.md) | `accepted` | 集成负责人 | `2026-12-18T06-18-12-141Z` | 2026-12-19 | WP01–WP12 已实施；历史验收记录见 `docs/improvement-acceptance.md` | 历史快照绑定当时集成提交与本地运行；当前 HEAD 需重新执行同一条六阶段链，不得复用旧 runId |
| [docs/improvement-plan-1-adaptive-cook.md](improvement-plan-1-adaptive-cook.md) | `accepted` | 集成负责人 | `2026-12-18T20-00-06-498Z` | 2026-12-19 | P0-A…P2-H Wave 1 工作包已本地实施并配定向测试与本体事实，含后续对抗审查修复；同一次六阶段 V&V 链已通过（ACCEPTED，16/16 criteria）；托管 CI / heavy 基准未在本地执行 | 绑定本次本地六阶段运行；后续 HEAD 改动需重新执行同一条链，不得复用旧 runId；覆盖率依赖与 CI 接线仍为残余限制 |
| [docs/parallel-improvement-plan.md](parallel-improvement-plan.md) | `excluded` | 集成负责人（归档） | `none` | 2026-12-19 | 早期并行提案，未作为单独批次执行；相关范围由 `docs/improvement-plan.md` 接受批次覆盖 | 历史提案；不进入当前路线，若重启须新计划与新 runId |
| [docs/capability-enhancement-parallel-plan.md](capability-enhancement-parallel-plan.md) | `accepted` | 集成负责人 | `2026-12-09T18-57-08-335Z`, `2026-12-09T20-24-57-893Z`, `2026-12-09T22-12-58-339Z` | 2026-12-19 | Phase 1–3 按 `docs/acceptance-adjudication.md`、`docs/acceptance-phase2.md`、`docs/acceptance-phase3.md` 验收 | 历史验收快照；当前 HEAD 需重新执行完整门禁，旧 runId 仅作历史记录 |
| [docs/indirect-jump-call-plan.md](indirect-jump-call-plan.md) | `accepted` | 集成负责人 | `2026-12-09T20-24-57-893Z` | 2026-12-19 | A2 历史调研快照；对应 Phase 2 已按 `docs/acceptance-phase2.md` 验收；文中行号与旧路径不作为当前契约 | 历史调研文档；当前实现以源码与重新运行的门禁为准 |
| [docs/hybrid-analysis-optimization-development-plan.md](hybrid-analysis-optimization-development-plan.md) | `experiment` | 分析 / restore 维护者 | `2026-12-08T04-36-39-166Z` | 2026-12-19 | Cut 0–2 已交付；Cut 2 标量传播仅 opt-in 试验；Cut 3 默认发布未启用（成本门限未达） | 历史 runId 记录 COST skip；启用默认前必须重测成本 / 质量并重跑完整门禁 |
| [docs/analysis-ir-development-plan.md](analysis-ir-development-plan.md) | `accepted` | 分析维护者 | `none` | 2026-12-19 | V2-0…V2-5 交付；V2-4a 默认关闭；替换语句级 CFG 仍为 frontier | 历史单元级记录，无验收 runId；引用前必须在当前 HEAD 重跑测试与完整门禁 |
| [docs/analysis-reconstruction-maximization-plan.md](analysis-reconstruction-maximization-plan.md) | `frontier` | 分析 / restore 维护者 | `none` | 2026-12-19 | 仅 A01 保守调用边界落地；其余方向为提案，尚未启动功能开发 | 提案与历史证据账本不构成当前能力；重新进入需新验收计划与 runId |
| [docs/analysis-reconstruction-agent-tasks.md](analysis-reconstruction-agent-tasks.md) | `frontier` | 分析 / restore 维护者 | `none` | 2026-12-19 | 任务清单初始均待认领；仅 A01 与 E03 回归先行落地 | 任务编号只表示容量；当前状态以本表与证据账本为准 |
| [docs/cjir-v2-google-jsir-splendid-patterson.md](cjir-v2-google-jsir-splendid-patterson.md) | `excluded` | 集成负责人（归档） | `none` | 2026-12-19 | 文档编写任务说明；其输出已落在 `docs/analysis-ir-design.md`、`docs/analysis-ir.md` 与 `docs/analysis-ir-development-plan.md` | 历史任务说明；不作为当前架构或进度证据 |
| [docs/1-fan-out-many-buzzing-dongarra.md](1-fan-out-many-buzzing-dongarra.md) | `excluded` | 调研输出（归档） | `none` | 2026-12-19 | 全仓库改进调研草稿，未形成独立执行批次 | 历史草稿；当前计划状态以本表为准 |
| [docs/1-fan-out-many-buzzing-dongarra-agent-a39887b96c574c54f.md](1-fan-out-many-buzzing-dongarra-agent-a39887b96c574c54f.md) | `excluded` | 调研输出（归档） | `none` | 2026-12-19 | 测试 / 语料 / benchmark 调研计划草稿 | 历史草稿；不作为当前测试或性能计划证据 |
| [docs/1-fan-out-many-buzzing-dongarra-agent-af99ccb6549a719ae.md](1-fan-out-many-buzzing-dongarra-agent-af99ccb6549a719ae.md) | `excluded` | 调研输出（归档） | `none` | 2026-12-19 | 静态分析调研计划草稿 | 历史草稿；不作为当前分析能力证据 |

## 状态与证据规则

- `accepted`：计划已评审并纳入执行，或已按验收记录交付；是否已验证只由证据 runId 与验收记录决定，不表示当前 HEAD 已重新通过门禁。
- `experiment`：能力已存在但默认关闭或仅 opt-in，成本 / 质量门禁尚未通过；不得当作默认支持。
- `frontier`：位于当前证明边界之外或尚无实现；只允许按重新进入条件另立计划和验收。
- `excluded`：被取代、归档或有意不采用；不进入当前路线。
- `证据 runId` 必须能在验收文档或计划记录中找到；`pending` 表示尚未产生集成验收运行，`none` 表示没有记录的运行标识，引用前必须在当前提交重新运行完整六阶段。
- `新鲜度策略` 说明该行何时失效；任何旧运行都不能替代当前工作树的验收链，也不能跨运行拼接阶段产物。运行细节见 [V&V 运行手册](vv-runbook.md)。

## 实施与残余说明（计划 1）

- Wave 1 工作包（P0-A 证据 / 报告完整性、P0-B CI/CD provenance、P0-C 运行时边界、P1-D 测试资产、P1-E 分析 / restore 语义、P1-F 公共契约、P2-G 性能实验、P2-H 文档 / 本体）已在本地工作树实施，证据见 [改进计划 1](improvement-plan-1-adaptive-cook.md) 的本地实施与验收记录及工作包专属测试；同一次连续六阶段链已通过（`2026-12-18T20-00-06-498Z`，ACCEPTED，16/16 criteria）。
- hosted CI / CD / Node 兼容矩阵（22.18.0 / 24.11.0 / 24 / 26）已在 `main` 推送后的 hosted 运行中成功（第五轮 CI run `50563049888`、CD run `50563880421`）；本地未执行 hosted 工作流，release workflow 与 heavy 真实语料基准仍未在 hosted 环境覆盖；`@vitest/coverage-v8` 仍缺失，覆盖率配置在依赖添加前不产生证据且证据门禁保持失败关闭；外部隔离声明只是 contract / attestation，不创建沙箱。完整残余见[历史残余](historical-residuals.md)。
- 远端 `main` 当前基线为提交 `4aba853a60794eb03148e8de961fb11cd87ec8cd`。该提交对应的 hosted CI `51570849293`、CodeQL `51570849038` 和 CD `51572763840` 均已成功。上述运行只证明该基线提交，不覆盖后续工作树改动。

## 相关记录与契约

- 历史验收记录：`docs/improvement-acceptance.md`、`docs/acceptance-adjudication.md`、`docs/acceptance-phase2.md`、`docs/acceptance-phase3.md`、`docs/acceptance-report-95.md`。
- 运行与证据契约：[V&V 规范](verification-validation.md)、[V&V 运行手册](vv-runbook.md)。
- 历史残余与重新进入条件：[历史残余](historical-residuals.md)。
- 维护规则：计划状态、证据 runId 或重新进入条件变化时，在同一变更内更新本表、[本体事实](../ontology/facts/cj-facts.ttl)与漂移测试；`packages/verification/src/improvement-p2h-docs.test.ts` 校验本表结构、计划覆盖、pending 措辞与逐行 runId 归属（每个 runId 必须出现在该行自己的验收 / 计划证据文档中），`packages/verification/src/docs-sync.test.ts` 校验文档链接、脚本名、CLI 示例与仓库路径，`packages/verification/src/ontology-facts.test.ts` 校验本体事实的源码 / 测试路径与登记值。
