# @cj/verification

私有 workspace 包：cj 的单元 / 集成 / 性质 / 对抗测试，以及六阶段 V&V 门禁与证据链。它不属于发布库 API，也不进入 `cj` 的发布产物。

## 布局

源码都在 `packages/verification/src/`，V&V harness 在 `packages/verification/src/vv/`；各目录职责以源码为准。

## 命令

脚本清单见根 `package.json` 与 `packages/verification/package.json`。

## 边界

- 只依赖 `cj`、`@cj/restore`、`@cj/engine`、`@cj/analysis`、`@cj/core`，不被它们依赖：由 `src/source-layout.test.ts` 强制。
- strict TypeScript，不引入 `.js`、`any`、`@ts-ignore` 或 `@ts-nocheck`：由 `tsc`、`src/source-layout.test.ts` 与 lint 预设强制。
- 证据、阈值与 lane 定义是 fail-closed 契约：改动 `packages/verification/src/vv/baselines/` 或 `packages/verification/src/vv/config.json` 的 PR 必须在描述里写原因，由 `.github/workflows/reusable-ci.yml` 的 `baseline-rationale` job 用 `.github/scripts/assert-baseline-rationale.mjs` 强制，测试是 `src/baseline-rationale.test.ts`。
