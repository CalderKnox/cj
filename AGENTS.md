# Repository contribution rules

**一项变更应能独立审查和回滚。** 对架构、分析、API、引擎或 V&V 的修改，审查者必须能从语义约束追溯到负责的实现、对应的本体事实和验证结果。缺少任一环节，变更就不完整。

## 审查顺序

1. **界定责任。** 按[架构与工程实践](README.md#架构与工程实践)确认负责的包与层，说明公共契约是否改变。复用已有能力，不跨层复制实现，不把验证逻辑放进发布产物。
2. **同步事实。** 对照[本体维护规则](ontology/README.md)检查架构、pass、分析、API、引擎与 V&V。将受影响的[本体事实](ontology/facts/cj-facts.ttl)、源码证据、文档与测试清单放在同一项变更中。
3. **验证边界。** 新守卫必须同时给出接受和拒绝样例，证据不足时拒绝改写。根据下表选择测试和 `pnpm vv` 阶段，说明实际验证了什么。

## 按变更选择证据

| 变更 | 需要回答的问题 | 验证入口 |
| --- | --- | --- |
| 改写或守卫 | 哪个前提让改写成立？去掉它后，是否保留原结构并说明原因？ | `pnpm test:rebuild`、`pnpm test:restore`、`pnpm vv:verify` |
| API 或分析 | 调用方看到的结果、错误、未知项或预算截断是否改变？ | 公共入口的定向测试、[分析契约](docs/program-analysis.md) |
| 运行时或引擎 | 哪些行为可观测？哪些差异或截断仍无法排除？ | [运行时证明义务](docs/engine-verification.md)、`pnpm engine:verify` |
| 分层、本体或门禁 | 实现与登记事实是否一致？阈值或基线为何需要变化？ | `pnpm vv:detect`、[V&V 规范](docs/verification-validation.md) |
| 仅文档 | 示例、链接和结论是否仍符合当前契约？ | `docs-sync.test.ts`、`improvement-p2h-docs.test.ts`，另查变更日志中的版本与证据链接 |

## 不可省略的清单

- [ ] 说明变更归属和公共契约影响；无关修改单独提交。
- [ ] 同步受影响的本体事实、源码证据、文档、测试与清单；基线变化写明理由。
- [ ] 新 guard 的正反样例均有断言，失败路径 fail-closed；引擎变更注明证明范围与残余限制。
- [ ] 列出实际运行的检查、结果和未覆盖项。文档改动至少运行 `pnpm docs:check`。按 [V&V 运行手册](docs/vv-runbook.md)区分本地预检、同一 runId 的六阶段验收与目标提交的 hosted CI。
