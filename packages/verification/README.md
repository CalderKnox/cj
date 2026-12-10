# @cj/verification

私有 workspace 包：cj 的单元 / 集成 / 性质 / 对抗测试，以及六阶段 V&V 门禁与证据链。它不属于发布库 API，也不进入 `cj` 的发布产物。

## 布局

| 路径 | 职责 |
| --- | --- |
| `src/*.test.ts`、`src/<area>/` | 按领域镜像源码模块的 Vitest 套件 |
| `src/vv/` | 六阶段 V&V：`checks/`、`test-lanes/`、`validate/`、`stages/`、`harness/`、`baselines/` |
| `src/reconstruction/` | 逆问题基准、语料生成器与独立 oracle |
| `src/engine/` | 运行时探针证据生成与 engine 测试 |
| `src/agent-text/` | 独立代理上下文实验（Python + `probes.mjs`，不参与 Vitest） |

## 命令

```bash
pnpm test                       # 根目录：完整 Vitest 套件（直接转译 TypeScript）
pnpm test:rebuild
pnpm test:restore
pnpm vv                         # 先构建，再运行六阶段 V&V（需要 open-ontologies）
pnpm exec tsc -p packages/verification/tsconfig.check.json --noEmit
```

`tsc -b` 通过根 project references 检查该包；`tsconfig.check.json` 提供不写 `tsbuildinfo` 的单次检查，供并行工具使用。

## 边界

- 只依赖 `cj`、`@cj/restore`、`@cj/engine`、`@cj/analysis`、`@cj/core`，不被它们依赖。
- 测试与 harness 是 strict TypeScript；不要引入 `.js`、`any`、`@ts-ignore` 或 `@ts-nocheck`。
- 证据、阈值与 lane 定义是 fail-closed 契约：修改阈值或 baseline 时必须在变更说明中给出原因。
