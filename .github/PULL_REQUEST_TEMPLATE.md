## 1. 变更结论

- 解决的问题与可观察的变化：
- 保持不变的契约与未覆盖的边界：

## 2. 变更范围（MECE，勾选全部适用项）

- [ ] `packages/engine/src`（执行、沙箱、闭环境、指纹）
- [ ] `packages/restore/src/transformer`（pass、guard、effect）
- [ ] `packages/analysis/src` / `packages/restore/src/model`（只读分析层）
- [ ] `packages/cj` / 公共 API / 发布 tarball
- [ ] rebuild / restore / clean 编排
- [ ] `packages/verification/src/` / V&V
- [ ] `ontology/`（语义事实）
- [ ] `docs/` / README / AGENTS
- [ ] `.github/`（协作或自动化）

## 3. 验证证据

- 验证对象：提交 SHA、工作树是否干净。
- [ ] 本地 `pnpm vv` 六阶段全部通过。
  - V&V runId 与 `accept` 裁决：
- 目标提交的 CI 链接与状态（尚未完成时注明待验证）：
- [ ] 若改动 Markdown、README 或文档链接，`pnpm docs:check` 通过。
- [ ] 新增或修改的测试在失败时会真正失败（不是只覆盖 happy path）。
- [ ] 若涉及 engine：测试执行了真实 quickjs-wasi，未使用 mock。

### 基线 / 阈值变更原因

<!-- 仅当本 PR 修改 `packages/verification/src/vv/baselines/`、`packages/verification/src/vv/config.json`、`packages/verification/src/vv/config.ts` 或 `packages/verification/src/analysis/loc-budget.test.ts` 时填写：
      哪些值有意变化、为什么不是为了消除失败、对应的输出或证据变化。留空会使 CI 的
      `Baseline / threshold rationale` 检查失败。 -->

## 4. 不变量与安全边界

- [ ] 没有放宽 fail-closed：验证失败仍回退原始输入。
- [ ] 没有引入未证明的常量折叠、原型链假设或动态代码放宽。

## 5. 风险与回滚

<!-- 最坏情况是什么？如何回滚？是否影响已发布行为或用户数据？ -->

- [ ] 每个提交只改变一个可验证的行为；对应的测试、文档和本体事实可一并回滚。
- 风险：
- 回滚方式与回滚后的验证：

## 6. 文档与发布

- [ ] 命令 / 目录结构变化已更新 `README.md`；CLI 选项 / 模式变化已同步 `OPTION_SPECS`、`--help` 与 `docs/cli.md` 中的模式说明。
- [ ] 架构 / 不变量变化已更新相关门禁、规格或测试；工作流变化已更新 `AGENTS.md`。
- [ ] 若计划状态、证据 runId 或新鲜度变化，已同步 [状态登记表](../docs/status-registry.md) 与本体事实。
- [ ] 运行 / 证据解释变化已同步 [V&V 运行手册](../docs/vv-runbook.md)；新增残余已记入 [历史残余](../docs/historical-residuals.md)。
- [ ] 若涉及 CD / release 或打包，[artifact manifest](../.github/scripts/assert-artifact-manifest.mjs) 字段、`release-rebuild` 策略与文档保持一致。
- [ ] 用户可见变化已记入 `CHANGELOG.md` 的 Unreleased。
- [ ] PR 带有类型标签（`feature` / `bug` / `test` / `documentation` / `dependencies` 等），用于自动发布说明。
