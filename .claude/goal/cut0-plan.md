# Cut 0 执行计划：`js.call` + `eff` 单一权威提取

- **状态**：设计已接受；实现待 `/goal` 逐刀执行。
- **绑定规格**：`docs/call-op.md`（完整规格：签名/矩阵/删除清单/测试/本体/门禁）。
- **重启依据**：`docs/call-op.md` §0 的实测反例，不是功能偏好。
- **基线**：分析模块 15,110 行；分析测试 197/197；detect `2026-12-04T05-59-26-328Z` 12/12 pass。
- **工作流来源**：`wf_5f9ab483-187`。

## 0. 不可交易的前提

1. **授权**：`/goal` 的首次执行即视为“重开主动重构”的显式授权。若用户只想保留设计，不运行 `/goal`。
2. **同刀删除**：每一刀必须在同一提交里删除被替换的旧路径；不允许影子实现、双跑开关、第二个效果模型。
3. **净负 LOC**：Cut 0 完成时 `added - deleted <= 0` 且 `total <= 15110`。中间步骤可以暂时超标，但最后必须收敛。
4. **行为保真**：`analyzeProgram()` 报告字段/顺序/值逐字节不变；`src/index.js` 与 `src/restore/index.js` 导出不变。
5. **只读**：不执行输入、不建 VM、不做 IO、不改 AST。
6. **不扩面**：不加 CLI flag、不加 MECE layer、不加 check/validate lane；lane 计数保持 12/11/10。
7. **一个语义**：`abstractUnresolvedOf` 保留 abstract 的 `!bindingKey || global:` 语义，**不**与 callgraph 的 `resolution` 统一；Cut 0 只统一形状/效果/解析/失效的重复实现。

## 1. 前置动作（每刀开始前）

- [ ] `git status` clean；记录当前 HEAD。
- [ ] 读取 `.claude/goal/ledger.md` 最后一条，确认没有未完成的 Cut 0 步骤。
- [ ] 读取 `docs/call-op.md` 对应章节，复制本刀的精确删除清单。
- [ ] **先写红测试**（ATDD），再改生产代码。
- [ ] 若涉及 ontology，先加载合并图并跑 SHACL + 全部 ASK，再改。

## 2. 八刀

### Step 00 — docs / restart

**目的**：把重启决定、反例和边界写入项目记忆；不碰代码。

- 文件：`docs/call-op.md`（已存在）、`.claude/goal/cut0-plan.md`（本文件）、`.claude/goal/ledger.md`、`docs/program-analysis.md`。
- 动作：
  - ledger 追加 D11，记录 `o.m()` 反例、重启条件、范围边界。
  - `docs/program-analysis.md` 增加一行指针到 `docs/call-op.md`。
- 门禁：`pnpm exec oxfmt --check docs/call-op.md docs/program-analysis.md .claude/goal/cut0-plan.md .claude/goal/ledger.md`；`git diff --stat` 只含 `docs/` 与 `.claude/goal/`。注意：仓库级 `pnpm check` 当前在未修改的 `.claude/commands/goal.md` 上报格式问题，记录为既存偏差，不在本刀修。

### Step 01 — effect authority

**目的**：建立效果格与调用内在效果的唯一所有者。

- 先写红测试：
  - `tests/restore/analysis/eff.test.js`
  - `tests/restore/analysis/op-ast.test.js`
  - `tests/restore/analysis/call-op.test.js`
- **在任何删除之前**，用当前实现生成并冻结 `tests/restore/analysis/fixtures/call-effect-golden.json`（覆盖 `docs/call-op.md` §4 的全部探针）。
- 新增：`src/restore/analysis/eff.js`、`op-ast.js`、`call-op.js`。
- 重接：`effect-model.js`（`walkCall` 改为 `intrinsicCallEffects` + callee/args 遍历）。
- 删除：`effect-model.js` 的 `EFFECT_CATEGORIES`/`SEVERITY`/`ENV_CALLEES`/`ENV_MEMBERS`/`CALL_TYPES`/`isMetaCallee`/`isEnvCallee` 原体。
- 同步：`tests/rebuild/purity.test.js` 的 `REBUILD_FILES`；`tests/restore/analysis/taxonomy.test.js` 的基础设施集合。
- 门禁：`effect-model.test.js`、`purity.test.js`、`adversarial.test.js` + 三个新测试 + `pnpm check`；报告不变。

### Step 02 — shape / symbol

**目的**：统一调用形状、绑定键、访问路径、静态键。

- 先写红测试：`op-symbol.test.js`、`call-shape.test.js`。
- 新增：`src/restore/analysis/op-symbol.js`、`call-shape.js`。
- 重接：`references.js`（`addCall` 变为 `callSiteOf` 适配器）、`callgraph.js`（形状/键）、`symbolic-evaluate.js`、`taint-spec.js`。
- 删除：`references.js` 的本地 `accessPathOf`/`rootBindingOf`/`staticPropertyName`/函数判定；`taint-spec.js` 的 `staticPropertyName`。
- 门禁：references/callgraph/symbolic/taint 测试 + 新测试 + `pnpm check`。

### Step 03 — resolution / registry / verifier

**目的**：把调用解析和结构验证收敛到一个所有者。

- 先写红测试：`call-resolve.test.js`（覆盖 §5 全表）、`op-registry.test.js`、`op-verify.test.js`。
- 新增：`call-resolve.js`、`op-registry.js`、`op-verify.js`。
- 重接：`callgraph.js` 从 `buildCallOps` 投影。
- 删除：`callgraph.js` 的 `resolveCallee`/`resolveIdentifierCallee`/`functionNodeOfBinding`/`declaratorOfBinding`/`describeNonFunctionBinding`/`resolveMethodCallee`/`objectExpressionOf`/`hasMemberMutation`/`isReflectiveMutator`/`resolvedAs`/`unresolved`/`dynamic`/`staticPropertyName`/`staticPropertyKey`/`isFunctionNode`/`isExpressionFunction`。
- 门禁：callgraph 测试 + 三个新测试 + `pnpm check`；解析格逐行断言。

### Step 04 — consumers

**目的**：五个消费者全部切到同一权威，删除各自的调用分支。

- 先写红测试：`call-consumers.test.js`（references/callgraph/abstract/symbolic/taint 的逐字段对照）。
- 新增：`call-boundary.js`。
- 重接：`symbolic-evaluate.js`、`taint-flow.js`、`taint-findings.js`、`abstract-interpretation.js`、`index.js`。
- 删除：各消费者的重复调用体（见 §7）。
- 关键断言：`o.m()` 在 abstract 仍计为 unresolved，在 callgraph 仍是 method；两者不被强行统一。
- 门禁：symbolic/concolic/taint/abstract/integration/dynamic + `call-consumers.test.js` + `pnpm check`。

### Step 05 — static gates

**目的**：用机械门禁锁住净负 LOC、删除完成、公共面不变。

- 新增：`loc-budget.test.js`、`export-surface.test.js`。
- 冻结：`tests/restore/analysis/fixtures/analyze-golden.json`。
- 断言：`total <= 15110`、`net <= 0`、被删符号不存在、无 `node:vm/fs/child_process/worker_threads`、无 `new Function`/`require`、只有一张绑定表。
- 门禁：三个静态测试 + `pnpm check`。

### Step 06 — ontology

**目的**：让本体和 verifier 一起强制 MECE。

- 先加载合并图并跑现有 SHACL + ASK，记录基线。
- 修改：`ontology/schema/cj-ontology.ttl`、`facts/cj-facts.ttl`、`shapes/cj-shapes.ttl`、`shapes/cj-invariants.sparql`、`ontology/README.md`。
- 新增：`OpDefinition`/`OpInterface`/`VerifierRule`/`ResolutionReason`、9 个组件、2 个接口、`js.call`、21 个 verifier code、19 个 reason；SHACL + INV-7..12。
- 修正 `cj:effectMeta` 的注释（`Function` 构造器的 meta 不关闭结构变换；只有未绑定直接 `eval` / `with` 关闭）。
- 门禁：`load` + `validate` + `lint` + `onto_shacl`（conforms true）+ INV-1..12 全 true；lane 计数 12/11/10。

### Step 07 — docs and acceptance

**目的**：收口文档并跑完整证据链。

- 更新：`src/restore/analysis/README.md`、`docs/program-analysis.md`、`README.md`、`.claude/goal/ledger.md`。
- 门禁：
  - `pnpm vv` 六阶段 ACCEPTED。
  - holdout：`node tests/reconstruction/cli.js --count 10 --seed 12345 --cff`。
  - sensitivity：`node tests/reconstruction/cli.js --count 10 --seed 777 --cff`。
  - 反事实 mutant 必须打破测试：删除 `call` 内在效果；删除 `eval`/`Function` meta；把 `bindingKey` 改成 `name#key`；删除 `hasMemberMutation`；在 symbolic 里遍历 `SpreadElement`；让 `abstractUnresolvedOf` 使用 callgraph resolution。
  - `api.json` 与 `analyzeProgram` golden 不变。
  - ledger 追加最终 verdict。

## 3. 决策记录

| ID | 决策 | 默认 | 状态 |
| --- | --- | --- | --- |
| D-01 | 重开主动重构授权 | 用户要求 `/loop 1h /goal` | **已授权** |
| D-02 | 五消费者同一刀 | 是（否则留下第二权威） | 推荐 |
| D-03 | Cut 0 暴露 IR | 否（报告逐字节不变） | 推荐 |
| D-04 | tagged template 留在 legacy | 是（记录已知分裂） | 推荐 |
| D-05 | 净负 LOC 硬门禁 | 是（`added - deleted <= 0` 且 `total <= 15110`） | 推荐 |
| D-06 | 新导出仅内部 | 是（`src/index.js` / `src/restore/index.js` 不变） | 推荐 |
| D-07 | 物理搬家到 `src/analysis/` | Cut 0 之后独立机械刀 | 延后 |

## 4. 停止规则

- 任何一刀无法在同提交删除旧路径 → 停，抽象不对。
- 报告出现任何非预期字段/值变化 → revert。
- `net LOC` 连续两刀上升 → 停。
- 解析格出现两个 provider 处理同一问题 → verifier 直接失败。
- 性能超过既有 `maxP95TransformMs` 5000 ms → 停，重新评估。
- 任何守卫被删除以凑 LOC → 停，撤销该刀。

## 5. `/goal` 每次 tick 的推荐调用

一次一刀：

```text
/goal Execute the next eligible step from .claude/goal/cut0-plan.md, exactly one step per tick. Binding spec: docs/call-op.md. Read the ledger first; advance to the first step not marked DONE. ATDD first, delete the replaced body in the same commit, enforce the step gate, then append a ledger entry. Stop and report at the step boundary.
```

若想先跑 00 + 01：

```text
/goal Execute steps 00 and 01 of .claude/goal/cut0-plan.md. Binding spec: docs/call-op.md. Step 00 is docs/ledger only; step 01 is the effect authority with red tests and the frozen call-effect golden. Delete the replaced effect-model bodies in the same commit. Gate: effect/purity/adversarial + new tests + pnpm check. Do not proceed to step 02.
```

## 5.1 `/loop 1h /goal` 协议

- **命令**：`/loop 1h /goal ...`（见 §5）。
- **每个 tick 只执行一个 step**：读取 `.claude/goal/ledger.md` 的最后一条 Cut 0 记录，找到第一个未标记 `DONE` 的 step；从 `00` 开始。
- **tick 开始**：`git status --short` + `git diff --stat`，确认上一刀只改了计划内文件；若发现越界修改，标记 `BLOCKED` 并停止。
- **tick 结束**：追加 ledger 记录，包含 `step`、`status`（`DONE` / `BLOCKED`）、gate 结果、LOC 计数、残余风险。
- **停止条件**：step 07 验收通过 → `LOOP COMPLETE`；同一 step 连续两次 `BLOCKED` → `LOOP STOPPED`；`pnpm vv` 失败且无法在当刀修复 → `BLOCKED`。
- **禁止**：跳过失败的 gate；重跑 `DONE` 的 step；在 tick 中修改 `docs/call-op.md` 或本计划的步骤定义；自动进入 Cut 1。

### 状态表（由 ledger 维护）

| Step | 内容                                          | Status               |
| ---- | --------------------------------------------- | -------------------- |
| 00   | docs / restart                                | DONE                 |
| 01   | effect authority                              | DONE                 |
| 02   | shape / symbol                                | DONE                 |
| 03   | resolution (registry/verifier deferred to 04) | DONE                 |
| 04   | consumers                                     | DONE                 |
| 05   | static gates                                  | DONE                 |
| 06   | ontology                                      | DONE                 |
| 07   | docs and acceptance                           | DONE (LOOP COMPLETE) |

## 6. 完成定义

Cut 0 完成 = step 07 的 `pnpm vv` ACCEPTED + ledger verdict ACCEPT + `total <= 15110` + `net <= 0` + 报告逐字节一致 + 本体 SHACL/INV-1..12 全绿。之后才允许讨论 Cut 1（扩展 dialect/op）。
