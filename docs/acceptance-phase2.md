# Phase 2 验收报告：inline 间接跳转 / 间接调用（P2-G）

**结论：Phase 2 已验收通过；目标解析、pass 接线、语料和全量门禁均以当时的独立证据通过，本文是历史记录，不是当前工作树的实时状态。**

阅读顺序：先看本结论与证据身份，再看集成落点，最后看测试矩阵和已知边界。当前验证步骤见 [V&V 规范](verification-validation.md)。

> 状态：**ACCEPTED** 日期：2026-12-10 范围：P2-A/B resolver、P2-E/F 接入 pass、P2-C 语料、P2-G 集成与全量门禁
> 对照计划：[capability-enhancement-parallel-plan](capability-enhancement-parallel-plan.md) §8、[indirect-jump-call-plan](indirect-jump-call-plan.md) 证据：
>
> - V&V：`.vv/reports/2026-12-09T20-24-57-893Z`
> - benchmark：`node packages/verification/dist/reconstruction/cli.js --indirect-call --indirect-jump`
> - 定向测试：`packages/verification/src/restore/indirect-{callee,jump}.test.ts`、`packages/verification/src/restore/indirect-{call,jump}-integration.test.ts`、`packages/verification/src/restore/rebuild-indirect.test.ts`

---

## 1. 集成内容

### 1.1 注册顺序

`packages/restore/src/rebuild.ts` 的 `transformOptions()` 在 `buildPlugins()` 取出 `protectDirectives()` 之后、`scalarPropagation` 与结构删除之前依次追加：

```text
buildPlugins(): normalize → fold → inlineSimpleFunctions → literal tables
              → restoreSwitchDispatchers → local/hybrid fold → normalize/merge
              → splitSequences → parenthesizeConditions
              → [indirectCallPass]            ← P2-G 新增
              → [indirectJumpPass]            ← P2-G 新增
              → scalarPropagation（可选）
              → pureStatements → deadBranches → deadBindings
              → protectDirectives
```

理由（已写入代码注释）：

- 现有 `inlineSimpleFunctions` / `restoreSwitchDispatchers` 先处理直接形态；
  新 pass 只接管它们放弃的间接形态（计算键、数组/工厂/别名表、 `switch(J[s])` / `state = J[state]`），不会抢所有权；
- 放在 `scalarPropagation` / 结构删除之前，展开后的直线代码可在同一轮继续
  传播 / 删除，标签与状态变量不会残留到固定点之后；
- 仍是独立 `Program.exit` visitor，**未修改** `buildPlugins()`，因此 `deobfuscate()` 快速路径完全不受影响；
- 未命中候选时 pass 不写输出，固定点仍按代码字符串相等收敛。

两个 pass 均通过 `transforms.indirectCall` / `transforms.indirectJump` 默认
开启、可显式关闭；新增 id 已加入 `TRANSFORM_IDS` 与选项校验。

### 1.2 accept code 映射

P2-E `indirect-call-pass.js` 只做了**最小映射改动**（新增 `acceptCode()`，
未改 resolver 与任何应用层守卫）：

| resolver evidence | accept `code` |
| --- | --- |
| `calleeKind: "member"`, `tableKind: "object-pool"`, `keyType: "string"` | `null` |
| `calleeKind: "member"`, `tableKind: "object-pool"`, `keyType: "number"` | `"constant-key"` |
| `calleeKind: "member"`, `tableKind: "array-table"` | `null` |
| `calleeKind: "member"`, `tableKind: "factory-table"` | `"factory-table"` |
| `calleeKind: "member"`, `tableKind: "alias-table"` | `null` |
| `calleeKind: "identifier"`（直接标识符 / 别名） | `null` |

P2-F `indirect-jump-pass.js` 原有映射已符合要求： `evidence.entryProjected === true → "entry-projected"`，否则 `null`，未改动。

`check` 守卫族仍为 `read-only-table` / `callee-resolved` / `unique-table-and-state`，与 A2 §5.2 一致；具体 reject `code` 继续转发 resolver 的 `evidence.code`。

### 1.3 插件形状

两个 pass 的工厂只返回 `{ name, visitor }`；已新增断言
（`indirect-{call,jump}-integration.test.ts`）确认 `Object.keys(plugin)` 恰为 `["name", "visitor"]`，Babel 8 不会看到未知插件属性。

### 1.4 语料对齐（benchmark 集成层）

`packages/verification/src/reconstruction/generator.ts` 的 6 个 indirect-call accept case 做了 **配对语料对齐**：original 与 obfuscated 现在都携带相同的键别名声明
（`const k = "a"` / `const i = 0` / `const k = w`），与既有 alias-table / factory-table 语料“两侧保留同一别名声明”的约定一致。
否则 obfuscated 独有 `const k`，而 Phase 1 `deadBindings` 明确拒绝删除 program-scope 绑定，程序级逐字节规范形永远无法相等。此改动不改变任何 resolver / pass 语义，也不改变 case 的运行时行为。

---

## 2. Benchmark

### 2.1 新增指标与阈值

`packages/verification/src/reconstruction/benchmark.ts`：

- `DEFAULT_THRESHOLDS` 新增：`indirectCallCanonicalExactRate: 1`、 `indirectJumpCanonicalExactRate: 1`、 `indirectCallRefuseDecisionRate: 1`、`indirectJumpRefuseDecisionRate: 1`；
- `runBenchmark` 新增 `includeIndirectCall` / `includeIndirectJump`；
- accept 用 `restoreProgram` 双侧 `verified` + 逐字节相同作为规范形；
- refuse 在 **pass 级**直接运行 P2-E/P2-F，要求记录与语料期望完全一致的 `reject`（`check` + `code`），且输出与未运行 pass 的基线逐字节相同；
- `packages/verification/src/reconstruction/cli.ts` 新增 `--indirect-call` / `--indirect-jump`。

### 2.2 实测数值

`node packages/verification/dist/reconstruction/cli.js --indirect-call --indirect-jump`：

- indirect-call：19 case（accept 6 / refuse 13）
  - `indirectCallCanonicalExactRate = 1`（6/6）
  - `indirectCallPassEvidenceRate = 1`（6/6；enabled accept > 0、disabled accept = 0）
  - `indirectCallRefuseDecisionRate = 1`（13/13）
- indirect-jump：16 case（accept 4 / refuse 12）
  - `indirectJumpCanonicalExactRate = 1`（4/4）
  - `indirectJumpPassEvidenceRate = 1`（4/4）
  - `indirectJumpRefuseDecisionRate = 1`（12/12）
- 整体 `oraclePassRate = 1`，certificates 30/30，`status = PASS`

H1 校正：5/6 indirect-call accept 的 canonical 输出在关闭 `indirectCall` 时仍然相同
（既有 literal-table / inline / scalar pass 收敛），因此 canonical 率本身不足以
证明新 pass 生效。现在 canonical 指标要求 `programCanonicalExact && indirectPassEvidence`；对照组 `transforms.indirectCall=false` 必须记录 0 条 accept。实测 6/6 与 4/4 均满足；`passEvidenceRate` 为 1。

V&V `validate/reconstruction`（seed 7，全类别）实测：

- `indirectCallCanonicalExact = 6/6`，`indirectCallPassEvidence = 6/6`
- `indirectCallRefuseDecision = 13/13`
- `indirectJumpCanonicalExact = 4/4`，`indirectJumpPassEvidence = 4/4`
- `indirectJumpRefuseDecision = 12/12`
- 类别 `status = pass`，findings = 0，`corpusHash = c83effb4…`，`configHash = 53d7a285…`

阈值均由上述实测支撑；没有为了通过而降低任何既有阈值。默认 benchmark （不带 indirect flag）仍为 `10/10`、`status = PASS`。

---

## 3. 全量门禁

### 3.1 Vitest

```text
./node_modules/.bin/vitest run
Test Files  148 passed (148)
Tests       2675 passed (2675)
```

定向 Phase 2 + reconstruction 测试（6 个文件）：

```text
packages/verification/src/restore/indirect-callee.test.ts
packages/verification/src/restore/indirect-jump.test.ts
packages/verification/src/restore/indirect-call-integration.test.ts
packages/verification/src/restore/indirect-jump-integration.test.ts
packages/verification/src/restore/rebuild-indirect.test.ts
packages/verification/src/reconstruction/reconstruction.test.ts
Test Files  6 passed (6)
Tests       228 passed (228)
```

### 3.2 V&V `node packages/verification/dist/vv/cli.js all`

| Stage    | Status | Key metrics                                        |
| -------- | ------ | -------------------------------------------------- |
| detect   | PASS   | errors=0 warn=0 info=6 drift=0 checks=13/13        |
| test     | PASS   | 2675/2675 passed，lanes=12/12                      |
| verify   | PASS   | 39/39 cases，differential=36/36，validations=11/11 |
| evaluate | PASS   | score=97.2，Δ=4.13%，p95=25.438ms，lanes=36/36     |
| confirm  | PASS   | checks=11/11，requirements=31/31                   |
| accept   | PASS   | verdict=ACCEPTED，failed=0，waived=0               |

### 3.3 确定性

- `packages/verification/src/restore/rebuild-indirect.test.ts > deterministic adjudication` 通过；
  对同一 jump 输入连续 3 次 `rebuildBundle({ adjudication: "full" })`：
  输出代码、`adjudication.hash`、`summary`、indirect 裁决序列完全一致；
- 额外 3 次实测（同一输入）：
  - call `array-table-index`：code/hash/summary/decision sequence 均一致， `hash = sha256:86636f3de75c8…`
  - jump `entry-through-table`：code/hash/summary/decision sequence 均一致， `hash = sha256:66a148ccc825a…`
- V&V `validate/rebuild` 对可执行 case 做了两次重建确定性检查并通过；
- V&V `confirm` 的 `reproducible-replay = 3/3 PASS`。

### 3.4 行为对比（未命中候选 = HEAD 基线）

对 V&V 内置语料 39 个 + rebuild fixture 40 个（共 79 个输入），比较：

- `rebuildBundle(code)`（新 pass 默认开启）与 `rebuildBundle(code, { transforms: { indirectCall: false, indirectJump: false } })`
- `restoreProgram(code)` 与禁用两个 pass 的同一调用

结果：

- rebuild 差异：**0 / 79**
- restore 差异：**0**（全部可执行输入）
- 5 个 `rebuild` 调用抛出的是既有的“语义改变选项不受支持”错误
  （`sandbox` / `decodeStrings`），与本次接入无关

结论：当间接 pass 未命中或拒绝时，输出与接入前完全一致。

---

## 4. 质量门禁修复与去重（R-A / R-B / P2-G）

首轮 V&V 曾因 P2-A/P2-B resolver 文件结构问题判 REJECTED：

- `check/code-smell`：`indirect-callee.js` 2702 行、`indirect-jump.js` 1931 行超硬上限；`resolveMemberCallee` 328 行、`resolveIndirectJump` 334 行超函数上限；
- `check/complexity`：`classifyTableReferences` cognitive=150；
- `check/duplicate`：7 组结构重复；
- `check/documentation`：拆分后 36 个新导出缺少 JSDoc。

R-A / R-B 完成 resolver 拆分后，P2-G 做了去重集成：

- 新增 `packages/core/src/shared/ast-predicates.ts`：`isArithmeticBody`、`isWritePosition` 的单一实现；
- 新增 `packages/core/src/shared/boundary-values.ts`：`boundaryValues` 的单一实现；
- `packages/restore/src/transformer/analysis/indirect-shared.ts`：保留 `decisionPath`、`recordVerdict`、`isScriptGlobalAliasWritten`，并重导出上述 shared 辅助；
- 消费者全部改为导入共享实现并删除本地副本：
  - `inline/function-inlining.js` → `isArithmeticBody`
  - `inline/indirect-call-pass.js` → `isArithmeticBody`、`recordVerdict`（`decisionPath` 由共享 `recordVerdict` 内部使用）
  - `control-flow/indirect-jump-pass.js` → `recordVerdict`
  - `statement/pure-statements.js` → `decisionPath`
  - `expression/fold-hybrid-constants.js` / `expression/scalar-propagation.js` → `isWritePosition`
  - `inline/resolve-function.js` → `isScriptGlobalAliasWritten`
  - `insights/fuzz.js` / `restore/runtime-fuzz.js` → `boundaryValues`
- resolver 拆分为 `inline/indirect-callee/` 与 `control-flow/indirect-jump/` 子模块，入口文件保持原导出面不变；未修改 resolver 的判定语义。

去重后实测（最终 V&V）：

```text
check/lint          PASS  errors=0 warnings=0
check/duplicate     PASS  groups=0   (预算 2, minNodes 60)
check/complexity    PASS  violations=0 (maxCognitive=78)
check/code-smell    PASS  errors=0
check/documentation PASS  missingJsdoc=0
```

未用 `sonarjs(no-inconsistent-returns)` 报告；lint 全绿。未降低任何质量阈值。

### 4.1 detection 基线更新（已授权）

新增 benchmark / V&V 配置键（`includeIndirectCall` / `includeIndirectJump` 与
四个阈值）改变了 `configHash`，首轮 `detect` 报 `baseline-stale-config` （warn，strict 下失败）。按协调授权执行了一次实测基线更新：

```text
node packages/verification/dist/vv/cli.js detect --update-baseline
```

新基线 `configHash = a3165ab8ef01b308b00c08874cdd8292a0eb000b70e919b5c49a54ff9ca9c763`。
该更新只记录当前实测输出与配置哈希，**没有修改任何阈值**。最终 `git diff packages/verification/src/vv/baselines/detection.json` 仅含 `generatedAt` / `configHash`，
各 case 的 `inputHash` / `outputHash` / 体积均未变化；`detect` 无 `output-drift`（drift=0）。

### 4.2 Gate G2 阻塞项与证据修复（最终树）

| ID | 修复 | 最终证据 |
| --- | --- | --- |
| B1 | global-alias 写入拒绝（`global-alias-write`）覆盖 callee 解析 / 表根 / 成员解析 / jump 守卫 | 定向测试与全量 vitest 通过 |
| B2 | `hasDynamicCode` 拒绝 `function-constructor` | callee-resolution / jump guards 均有守卫 |
| H2 | runtime-unknown jump refusal 在完整流水线保持原样 | `reconstruction.test.ts` H2 full-pipeline 断言；53/53 |
| M2 | 重新纳入 `refuse-multiple-key-defs` / `refuse-identity-name` | call integration 13/13 refuse variant 通过 |
| H1 | benchmark/validate 要求 pass 级 accept 证据 + 关闭 transform 对照 | `passEvidenceRate = 1`（6/6、4/4） |

**质量门禁**：13/13 check lanes PASS；`duplicate groups=0`、 `complexity violations=0`、`code-smell errors=0`、`lint 0/0`。

**阈值 / 基线**：未降低任何既有阈值；新增的四个 indirect 阈值均为实测 `1`。唯一基线变更是已授权的 detection `configHash` 更新。

---

## 5. 验收判定

**ACCEPTED。**

最终 `node packages/verification/dist/vv/cli.js all`：

- detect PASS：errors=0 warn=0 checks=13/13
- test PASS：2675/2675，lanes=12/12
- verify PASS：39/39，differential=36/36，validations=11/11
- evaluate PASS：score=97.2，8/8 阈值，lanes=36/36
- confirm PASS：checks=11/11，requirements=31/31
- accept PASS：16/16 criteria，verdict=ACCEPTED

证据：`.vv/reports/2026-12-09T20-24-57-893Z`。

---

## 6. 残余风险

- **M1 `entryProjected` 启发式**：跳转入口是否“经表投影才确定”由 resolver 的
  入口投影启发式给出，只作为 accept `code` 的说明，不作为独立规范形证据；
  若后续发现投影误判，需要补充静态守卫而不是放宽观测。
- **L1 调用侧 Proxy hazards 未使用字段**：`collectProxyHazards` 仍可能产生
  调用侧当前未消费的字段；它们是防御性证据，不影响裁决，但存在未使用数据
  的维护噪声。
- **L2 稀疏跳转表保持 fail-closed**：数组空洞观测已由 P2-D 落地，但稀疏
  跳转表尚未启用为 accept 形态；遇到稀疏表仍按现有守卫拒绝。
- **L3 audit-shape 新增字段**：benchmark / validate 的 case 记录新增 `indirectPassEvidence`、`passAcceptDecisions`、 `passDisabledAcceptDecisions`、`passEvidence` 与 `indirect{,Call,Jump}PassEvidenceRate`；这是证据形状扩展，不是公共 API 或既有字段的语义变更。
- **跨轮次裁决膨胀（fixed-point event count）**：固定点每轮都会重新访问仍
  存在的拒绝候选，日志为事件计数而非去重节点数；这是 Phase 1 已记录的既有
  语义，benchmark 用 `refuseDecisionMatched` 而不是精确条数断言。
- **前置 pass 会先消费部分 refuse 形态**：例如 `refuse-identity-escape` 的直接成员调用可能被现有 inline 先行内联，`refuse-budget` 的数组 `.length` 可能被先折叠；集成后的拒绝覆盖由 pass 级指标单独保证，不复用 restore 全流水线日志。
- **program-scope 绑定不删除**：accept 语料必须在两侧携带相同键别名声明
  才能得到逐字节规范形；这是 Phase 1 `deadBindings` 的有意策略，不是 Phase 2 缺口。
- **拆分后的模块边界**：resolver 子模块通过入口文件保持公共导出面；
  后续修改应继续遵守 `analysis → shared`、`insights → shared` 的向下依赖，
  避免重新引入跨层导入或重复实现。
- **loc-budget 基线**：本次未改 `packages/analysis/src` 的审计预算口径， `packages/verification/src/analysis/loc-budget` 实测不变，基线保持 `28993`，未做调整。
