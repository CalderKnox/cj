## 1. 结论（审查者的 30 秒版本）

<!-- 一句话：改了什么、为什么、对使用者/安全边界的影响。 -->

-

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

- [ ] 本地 `pnpm vv` 通过。
  - run id：`________`
  - 关键阶段：`detect / test / verify / evaluate / confirm / accept`
- [ ] 新增或修改的测试在失败时会真正失败（不是只覆盖 happy path）。
- [ ] 若输出有意变化：已说明原因，并单独刷新基线 / golden。
- [ ] 若涉及 engine：测试执行了真实 quickjs-wasi，未使用 mock。
- [ ] 若涉及 ontology：`onto_validate` / `onto_lint` / SHACL 与 `ontology/shapes/cj-invariants.sparql` 中的全部 ASK 通过。

### 基线 / 阈值变更原因

<!-- 仅当本 PR 修改 `packages/verification/src/vv/baselines/` 或 `config.json` 时填写：
      哪些值有意变化、为什么不是为了消除失败、对应的输出或证据变化。留空会使 CI 的
      `Baseline / threshold rationale` 检查失败。 -->

## 4. 不变量与安全边界

- [ ] 没有放宽 fail-closed：验证失败仍回退原始输入。
- [ ] 结构删除只发生在 effect `none`，且 guard 检查了分支根节点。
- [ ] 没有引入未证明的常量折叠、原型链假设或动态代码放宽。
- [ ] 分层未被破坏：变换 pass 不创建 VM；engine 不依赖 Babel passes。
- [ ] 若新增/删除模块、pass、guard、分析层、V&V lane、状态、不变量或公共导出，已同步 `ontology/facts/cj-facts.ttl`。

## 5. 风险与回滚

<!-- 最坏情况是什么？如何回滚？是否影响已发布行为或用户数据？ -->

- 风险：
- 回滚方式：

## 6. 文档与发布

- [ ] 命令 / 目录结构变化已更新 `README.md`；CLI 选项 / 模式变化已同步 `docs/cli.md` 与 `--help`。
- [ ] 架构 / 不变量变化已更新相关门禁、规格或测试；工作流变化已更新 `AGENTS.md`。
- [ ] 用户可见变化已记入 `CHANGELOG.md` 的 Unreleased。
- [ ] PR 带有类型标签（`feature` / `bug` / `test` / `documentation` / `dependencies` 等），用于自动发布说明。
