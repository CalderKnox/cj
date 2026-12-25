# @cj/verification

**`@cj/verification` 验收的是 cj 的实现，不是某份重建结果。** 这个私有工作区包负责测试、六阶段 V&V 和证据校验，不进入 `cj` 的发布产物，也不提供公共 API。

| 任务 | 从哪里开始 | 何时可以下结论 |
| --- | --- | --- |
| 验证一个守卫 | [按变更选择测试](../../AGENTS.md#按变更选择证据) | 合法输入被接受，前提不成立时被拒绝；只能说明该守卫的行为 |
| 验收一次变更 | [运行手册](../../docs/vv-runbook.md) | 同一 runId 的六个阶段全部通过，且证据绑定到目标提交和工作树 |
| 复核托管检查 | [CI 契约](../../docs/verification-validation.md#9-ci-集成) | 目标 SHA 在该事件要求的路径和阶段门禁上均通过 |

## 布局

源码都在 `packages/verification/src/`，V&V harness 在 `packages/verification/src/vv/`；各目录职责以源码为准。共享测试设施集中在 `packages/verification/src/fixture-execution.ts`、`packages/verification/src/transform-assertions.ts`、`packages/verification/src/engine/sandbox-fixture.ts`、`packages/verification/src/cli/fixture-io.ts`、`packages/verification/src/restore/pass-fixtures.ts` 与 `packages/verification/src/restore/adjudication-fixtures.ts`；V&V 的配置校验和 rebuild / restore 裁决断言分别由 `packages/verification/src/vv/config.ts` 与 `packages/verification/src/vv/validate/adjudication.ts` 拥有。

## 命令

在仓库根目录执行 `pnpm docs:check` 检查文档，`pnpm test` 运行测试套件，`pnpm vv` 构建并依次运行 `detect → test → verify → evaluate → confirm → accept`。前两项可用于快速反馈，不能代替最后一项。完整脚本见根 `package.json` 与 `packages/verification/package.json`。

## 边界

- 只依赖 `cj`、`@cj/restore`、`@cj/engine`、`@cj/analysis`、`@cj/core`，不被它们依赖：由 `src/source-layout.test.ts` 强制。
- strict TypeScript，不引入 `.js`、`any`、`@ts-ignore` 或 `@ts-nocheck`：由 `tsc`、`src/source-layout.test.ts` 与 lint 预设强制。
- 新 guard / pass 证据必须同时覆盖接受与拒绝；reconstruction 能力模块通过 `packages/verification/src/reconstruction/cases/contract.ts` 的 `verdict`、期望 `check` / `code` 与 provenance 契约登记两类结果。
- 证据、阈值与 lane 定义是 fail-closed 契约：改动 `packages/verification/src/vv/baselines/`、`packages/verification/src/vv/config.json`、`packages/verification/src/vv/config.ts` 或 `packages/verification/src/analysis/loc-budget.test.ts` 的 PR 必须在描述里写原因，由 `.github/workflows/reusable-ci.yml` 的 `baseline-rationale` job 用 `.github/scripts/assert-baseline-rationale.mjs` 强制，测试是 `src/baseline-rationale.test.ts`；阶段门禁 `.github/scripts/assert-stage.mjs` 会从 `run-manifest.json` 独立重算并校验累计证据链后才接受对应阶段 artifact。
