# @cj/verification

**结论：这是仓库级验收边界，不是发布 API；只有测试、六阶段 V&V 和证据链共同通过，变更才满足完成定义。**

```text
交付目标：以可复现的证据链证明仓库满足完成定义，而不是提供发布 API
│
├── 1. 测试与夹具     单元 / 集成 / 性质 / 对抗测试与共享 fixture
├── 2. V&V 门禁       六阶段 detect → test → verify → evaluate → confirm → accept
└── 3. 证据边界       fail-closed 契约、基线理由与阶段 artifact 独立校验
```

阅读顺序：先确认包的私有边界，再按测试布局定位证据，最后检查 V&V 配置、基线和阶段链。

私有 workspace 包：cj 的单元 / 集成 / 性质 / 对抗测试，以及六阶段 V&V 门禁与证据链。它不属于发布库 API，也不进入 `cj` 的发布产物。

## 布局

源码都在 `packages/verification/src/`，V&V harness 在 `packages/verification/src/vv/`；各目录职责以源码为准。共享测试设施集中在 `packages/verification/src/fixture-execution.ts`、`packages/verification/src/transform-assertions.ts`、`packages/verification/src/engine/sandbox-fixture.ts`、`packages/verification/src/cli/fixture-io.ts`、`packages/verification/src/restore/pass-fixtures.ts` 与 `packages/verification/src/restore/adjudication-fixtures.ts`；V&V 的配置校验和 rebuild / restore 裁决断言分别由 `packages/verification/src/vv/config.ts` 与 `packages/verification/src/vv/validate/adjudication.ts` 拥有。

## 命令

脚本清单见根 `package.json` 与 `packages/verification/package.json`。

## 边界

- 只依赖 `cj`、`@cj/restore`、`@cj/engine`、`@cj/analysis`、`@cj/core`，不被它们依赖：由 `src/source-layout.test.ts` 强制。
- strict TypeScript，不引入 `.js`、`any`、`@ts-ignore` 或 `@ts-nocheck`：由 `tsc`、`src/source-layout.test.ts` 与 lint 预设强制。
- 新 guard / pass 证据必须同时覆盖接受与拒绝；reconstruction 能力模块通过 `packages/verification/src/reconstruction/cases/contract.ts` 的 `verdict`、期望 `check` / `code` 与 provenance 契约登记两类结果。
- 证据、阈值与 lane 定义是 fail-closed 契约：改动 `packages/verification/src/vv/baselines/`、`packages/verification/src/vv/config.json`、`packages/verification/src/vv/config.ts` 或 `packages/verification/src/analysis/loc-budget.test.ts` 的 PR 必须在描述里写原因，由 `.github/workflows/reusable-ci.yml` 的 `baseline-rationale` job 用 `.github/scripts/assert-baseline-rationale.mjs` 强制，测试是 `src/baseline-rationale.test.ts`；阶段门禁 `.github/scripts/assert-stage.mjs` 会从 `run-manifest.json` 独立重算并校验累计证据链后才接受对应阶段 artifact。
