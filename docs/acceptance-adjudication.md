# cj Phase 1「精细化裁决」最终验收报告

**金字塔结论：Phase 1「精细化裁决」验收通过（ACCEPTED）；C3 的 H1、M1、M2、M3 均已修复，唯一既有审计形状变化是 verified reduction 的 `attempts[].start/end` 从 `-1` 变为 `null`。**

```text
结论：Phase 1 验收 ACCEPTED（历史快照）
│
├── 修复确认    H1 / M1 / M2 / M3 在最终工作树独立复现为已修复；LOW 项逐项核对，无遗留高 / 中危问题
├── 行为边界    输出代码、status、rejection、refusals、transforms 与改动前一致
│               唯一形状变化：attempts[].start/end -1 → null；新增 audit.adjudication 与 CLI --decisions
└── 证据        独立重跑全量测试与严格 V&V；环境、基准身份、三次运行一致性、off / summary / full 与证据索引见正文
```

> 本报告记录当时的验收结果、工具版本和基线；数字不是当前运行结果。当前验证步骤见 [V&V 规范](verification-validation.md)。

- 日期：2026-12-10
- 范围：`audit.adjudication` 裁决日志、`--decisions`、四个结构 pass / verified reduction / fuzz 接入、clean revert 重绑定、V&V 证据断言与文档 / 本体同步
- 判定：**ACCEPTED**
- 方式：独立重跑全量测试与严格 V&V；不引用 C1 的测试 / 门禁数字作为结论依据。未修改代码、测试、既有文档或基线；未 commit / push。

## 1. 结论

Phase 1 的验收矩阵全部通过。C3 提出的 H1、M1、M2、M3 均可在最终工作树上独立复现为已修复；LOW 项按最终 diff 逐项核对，未发现遗留的高 / 中危问题。

唯一需要显式声明的既有审计形状变化是 verified reduction 的 `audit.reduction.attempts[].start/end` 从 `-1` 变为 `null`；除此之外，输出代码、 `status`、`rejection`、`refusals`、`transforms` 与改动前一致，新增字段仅为 `audit.adjudication`（以及嵌套的 `audit.rebuild.adjudication`）和 CLI `--decisions`。

## 2. 环境与基准身份

| 项目 | 值 |
| --- | --- |
| 工作树 | `7e13aa6`（dirty；21 个已修改文件，17 个未跟踪条目） |
| Node | v24.24.0 |
| Vitest | 5.1.2 |
| QuickJS | `quickjs-wasi` 3.7.1（真实运行时） |
| Open Ontologies | 2.0.1 |
| 严格 V&V 报告 | `.vv/reports/2026-12-09T18-57-08-335Z/` |
| loc-budget 基线 | `packages/verification/src/analysis/loc-budget.test.ts` 仍为 **28993**，本次未改 |

## 3. 验收矩阵

| # | Gate | 命令 / 方法 | 结果 |
| --- | --- | --- | --- |
| 1 | 全量测试 | `./node_modules/.bin/vitest run` | **PASS** · 142 files / 2475 tests，0 失败 |
| 2 | 严格 V&V | `node packages/verification/dist/vv/cli.js all` | **ACCEPTED** · 六阶段全 PASS（见 §4） |
| 3 | 确定性 | `restoreProgram(..., {reduce:true, adjudication:"full", replays:2})` 三次 | **PASS** · hash / summary / anchors 完全一致 |
| 4 | 三态审计 | `rebuildBundle` 的 `off` / `summary` / `full`；`restoreProgram` 的 summary / full / off | **PASS** · 形状、排序、summary/hash 一致性均成立（restore `off` 按 R4.1 例外保留顶层聚合） |
| 5 | CLI smoke | `--restore --decisions`；`--clean --sandbox --decisions` | **PASS** · 两次 exit 0、`status:"verified"`、`decisions` 存在、输出文件写出 |
| 6 | H1 复现 | 指定 IIFE fixture + `reduce:true` | **PASS** · 无负 span；`inline-simple-functions` 使用 null span + 稳定 path |
| 7 | M1 复现 | 普通 lint 失败；`--clean --sandbox` revert/failure | **PASS** · decisions 保留；hash 按最终 `inputHash`/`outputHash` 可复算 |
| 8 | V&V 断言有效性 | 对 `packages/verification/src/vv/validate/adjudication.ts` 做变异探针 + 真实 hash 敏感性 | **PASS** · 非恒真；bounding 真实生效（附一处断言强度缺口，见 §8） |
| 9 | 文档一致性 | 全文检索 + 人工核对 R4.1 / ontology / CLI | **PASS** · 旧术语 0 命中；TODO 已替换；`evidenceHash` 格式一致 |
| 10 | 行为差异 | HEAD 基线 vs 当前，8 fixture × 3 入口 | **PASS** · 归一化后完全相等；仅新增裁决字段与 `-1 → null` |
| 11 | 本体 / 文档 lane | `open-ontologies validate`；V&V `check/ontology` / `check/documentation` | **PASS** · validate `ok:true` 3237 statements；12/12 invariants；0 断链 |
| 12 | 改动清单 | `git status --short` / `git diff --stat` | 已记录（见 §10） |

## 4. 严格 V&V 明细（独立运行）

| 阶段     | 结果                                                        |
| -------- | ----------------------------------------------------------- |
| detect   | PASS · checks 13/13 · errors 0 · warn 0 · drift 0           |
| test     | PASS · 2475/2475 tests · 142 files · lanes 12/12            |
| verify   | PASS · 39/39 cases · differential 36/36 · validations 11/11 |
| evaluate | PASS · score 97.2 · Δ 4.13% · p95 25.43 ms                  |
| confirm  | PASS · checks 11/11 · requirements 31/31                    |
| accept   | **ACCEPTED** · 16/16 criteria · failed 0 · waived 0         |

关键 lane：

- `validate/restore`：149 cases，149 passed，7 skipped，`quickjsExecutions:72`。
- `validate/rebuild`：73 cases，73 passed，6 skipped；其中 adjudication 的 `full` / `deterministic` / `summary` / `mode` / `off` / `binding` / `local-reject` 子检查全部 pass。
- `validate/clean`：9 cases，9 passed（verified 6，reverted 3）。
- `validate/optimization`：11 cases，10 passed，1 skipped；试验路径仍 `trialRecommended:false`（成本门限未达，与本批次无关）。
- `check/ontology`：3237 triples / 628 focus nodes / SHACL conforms / violations 0 / invariants 12/12。
- `check/documentation`：36 markdown / 144 links / broken 0 / 531 exported functions / missing JSDoc 0。

## 5. 确定性与三态审计

### 5.1 三次运行一致

fixture：

```js
(function () {
  var unused;
  var x = (function () {
    return 1;
  })();
  return x + 1;
})();
```

参数：`{ reduce: true, adjudication: "full", replays: 2 }`。

| 指标 | 三次运行 |
| --- | --- |
| hash | `sha256:dcd5eef603eb190f5a9a5c69d72a909e96dc662083724cafb0e7c474d0ab3b85`（一致） |
| summary | `total 9 / accept 3 / reject 5 / defer 1 / conflicts 0 / suppressed 0 / truncated false`（一致） |
| anchors | 9 条，顺序与值一致 |
| code / status | 三次 code 相同，均 `verified` |

### 5.2 `off` / `summary` / `full`

`rebuildBundle("var a = 1 + 2; a;")`：

| 模式 | `audit.adjudication` |
| --- | --- |
| `off` | 键不存在 |
| `summary`（默认） | 仅 `schemaVersion` / `summary` / `hash` |
| `full` | 额外 `decisions`（1 条，按 `anchorId` 字典序；sort 校验通过） |

`summary` 与 `full` 的 `summary`、`hash` 完全相同
（`sha256:7f3bd313f5d747a880219fc4a667f82603addc490c80a8cea2dcaa9e2c9c089f`）。

`restoreProgram` 使用同一 fixture：

- `summary` 与 `full` 的 summary / hash 相同
  （`sha256:d68dae14f0b92addc4c9a7738034b17971c0c6c9e8516fb4b7c3f4547ef4aadb`）；
- `full` 带 2 条 decisions；
- `off` 仍输出顶层最终聚合，但嵌套 `audit.rebuild.adjudication` 被抑制。这与 `docs/restore-spec.md` R4.1 的模式表一致（restore / clean 的 `off` 只抑制嵌套），
  不是回归。

## 6. C3 findings 修复确认

### H1 · reduction span `-1`

复现输入：

```js
restoreProgram("var x = (function(){ return 1; })(); x;", {
  reduce: true,
  adjudication: "full",
  replays: 2,
});
```

结果：

- decisions 与 `audit.reduction.attempts` 中不存在任何负数 `start` / `end`；
- `inline-simple-functions` 尝试记录为 `start:null, end:null`；
- 对应裁决记录为 `kind:"no-change" / verdict:"defer" / start:null / end:null / path:"inline-simple-functions"`。`no-change` 使用独立 kind 是
  明确设计（避免被 `accept < defer < reject` 收敛吞掉），稳定身份仍由 path 提供。

代码位置：`packages/restore/src/verified-reduction.ts:663-669`（candidate 改为 `start:null` / `end:null` / `path:"inline-simple-functions"`）， `reductionAnchor()` 在同一文件中把无 span 候选转为 null span + stable path。

### M1 · clean 证据丢失 / 错绑

**沙箱 revert / failure 路径**（独立复现）：

```js
cleanBundle("(function () { var unused; 0; return 7; })();", {
  sandbox: true,
  adjudication: "full",
  replays: 2,
  sandboxOptions: { timeoutMs: 500 },
  __forceContractFailure: "moduleLinkage", // 测试进程内显式允许
});
```

结果：

- `status:"reverted"`，返回原始输入，`outputHash === inputHash`；
- 保留 3 条 decisions；
- 用 clean 结果自身的 decisions，加上最终 `inputHash` / `outputHash` 与 restore 的 `configHash` / `environmentHash` 重新 `toAudit()`，得到 `sha256:9496c20dd6083c187bbe7ef73f3b8f393928600bfd0996b2cd2e5eb174c4cf3a`，
  与结果中的 `adjudication.hash` **完全相同**。

**普通 lint 失败**：该路径无法在自然输入上稳定构造，仓库用确定性的 lint mock 覆盖（`packages/verification/src/restore/adjudication-clean.test.ts`）。本次独立运行该文件及其它
裁决测试：**4 files / 42 tests 全通过**。断言要求 `status:"reverted"`、 `code` 原样返回、decisions 非空、且 adjudication 等于按最终 input/output 重算的 `toAudit(decisionLog, {full:true, binding:{...}})`，不是只检查字段存在。

代码位置：`packages/restore/src/clean.ts:474-489`（`rebindAdjudication()`）、 `:115-120`（lint 失败路径）、`:516-523`（revert 路径）；日志来源是 `packages/restore/src/restore.ts:269-272` 的非枚举 `decisionLog`。

### M2 · pass 级 anchor 漂移

动态作用域 fixture：

```js
var x = 1;
eval("x");
x;
```

`rebuildBundle(..., {adjudication:"full"})` 三次运行结果：

- 三条 pass 级拒绝（`deadBranches` / `deadBindings` / `pureStatements`）均为 `start:null, end:null, path:"Program", code:"direct-eval"`；
- 三次 hash / summary / anchors 完全一致
  （`sha256:69803913fa4a5901d1b446cf911f1107a422f8f731ae7e922dcf9b72c139da8c`， summary `total 3 / reject 3`）；
- 审计中无负数 span。

代码位置：`packages/restore/src/transformer/statement/dead-branches.ts:54-63` 与 `:215-220`；`packages/restore/src/transformer/declaration/dead-bindings.ts:428-440`； `packages/restore/src/transformer/statement/pure-statements.ts:238-249`； `packages/restore/src/transformer/expression/scalar-propagation.ts:357-364`。pass 级拒绝
统一使用 `Program` + null span，避免把随中间源码变化的 `Program` span 当作
跨固定点轮次的稳定身份。

### M3 · V&V 覆盖不足

`packages/verification/src/vv/validate/adjudication.ts` 已被 `validate/rebuild` 与 `validate/restore` 接入；`packages/verification/src/vv/test-lanes/suite-groups.ts` 显式列出 `adjudication*.test.ts` 与 `adjudication.test.ts`，文件缺失 / 全 skip 会使 lane 失败。

独立变异探针（直接调用 `adjudicationFindings` / `adjudicationModeFindings`）
证明断言不是恒真：

| 变异                                   | 产生的 finding                   |
| -------------------------------------- | -------------------------------- |
| decisions 未按 anchorId 排序           | `adjudication-order`             |
| hash 非 `sha256:<64 hex>`              | `adjudication-hash`              |
| `evidenceHash` 大写 / 非小写 hex       | `adjudication-evidence-hash`     |
| `summary.total ≠ accept+reject+defer`  | `adjudication-summary-total`     |
| summary 模式带 `decisions`             | `adjudication-summary-decisions` |
| summary 与 full 的 summary 不同        | `adjudication-mode-summary`      |
| span 为负数                            | `adjudication-span`              |
| ordinal 非整数                         | `adjudication-ordinal`           |
| verdict 非法                           | `adjudication-verdict`           |
| `suppressed > 0` 与 `truncated` 不一致 | `adjudication-summary-truncated` |

真实路径的 binding 敏感性也独立复现：

- 不同输入 → `adjudication.hash` 变化；
- `limits.timeoutMs` 从默认改为 9999 → runtime `configHash` 从 `75bc4e65...` 变为 `b505ee07...`，`adjudication.hash` 随之变化；
- `var top = 1; top;` 在 rebuild 与 restore 中均保持 `status:"verified"`、`rejection:null`、`summary.reject > 0`，证明局部 reject 没有被误当成全局失败。

### LOW（按最终 diff 核对）

| 项目 | 核对结果 |
| --- | --- |
| `no-change` 独立 kind | 已实现；H1 的 defer 不再与 accept/reject 冲突 |
| `check = 守卫族` / `code = 具体拒绝码` | R4.1 与实现一致；动态作用域记录 `check:"dynamic-scope"` / `code:"direct-eval"` |
| `staticRefused` 与 decision 计数差异 | R4.1 §静态拒绝说明按每轮事件计数，不去重；文档已写明 |
| `evidenceHash` 格式统一 | reduction / fuzz / scalar 的裁决字段均为 `sha256:<64 lowercase hex>`；`audit.equivalence.evidenceHash` 保持裸 hex |
| `--decisions` 映射位置 | 位于 `packages/cj/src/cli/adapters.ts`；未传时不注入 `adjudication` |
| `off` 顶层语义 | 已按 R4.1 文档化为 restore/clean 例外，rebuild 完全不输出 |
| V&V 测试文件入 lane | `suite-groups.js` 已列出全部裁决测试 |
| 文档链接 | V&V documentation lane 0 断链 |
| `restoreProgram` JSDoc | 已包含 `adjudication?: "off" \| "summary" \| "full"` |

## 7. 行为差异声明（`-1 → null`）

用 `git archive HEAD` 导出基线，在独立进程中对比 8 个 fixture 的 `rebuildBundle`、`restoreProgram(..., {reduce:true})`、`cleanBundle(..., {sandbox:true})`：

fixture：IIFE、内联 IIFE、标量传播、死分支、顶层局部拒绝、动态作用域、
死绑定、纯语句。

对比方法：

1. 删除本次新增的 `audit.adjudication` 与 `audit.rebuild.adjudication`；
2. 仅把 `audit.reduction.attempts[].start/end` 的 `-1` 归一为 `null`；
3. 对完整 JSON（含 `code` / `status` / `rejection` / `refusals` / `transforms` / `equivalence` / `runtime` / `clean`）做逐字节比较。

结果：**归一化后 8 × 3 = 24 组结果完全相等**。原始差异只有：

| 变化 | 基线 | 当前 |
| --- | --- | --- |
| 新增审计 | 无 | `audit.adjudication`；restore 内嵌 `audit.rebuild.adjudication` |
| `inline-simple-functions` attempt span | `start:-1, end:-1` | `start:null, end:null` |

输出代码、`status`、`rejection`、`refusals`、`transforms` 均未变化。

## 8. 残余风险与未决项

无阻塞项。以下为已记录的风险 / 缺口：

1. **V&V span 断言强度不足（LOW）**：`isSpan()` 分别校验 `start` / `end` 为 null 或非负整数，但不强制“二者同时存在或同时为 null”，也不检查 `end >= start`。生产侧 `decision.js:normalizeSpan()` 会拒绝非对称 span，
   因此当前不可达；但若未来序列化路径绕过该函数，V&V 不会发现。建议下一轮
   在共享断言中补上对称性与顺序检查。
2. **restore/clean 的 `off` 语义与 rebuild 不同**：rebuild `off` 完全不输出； restore/clean `off` 仍输出顶层最终聚合。R4.1 与 `docs/cli.md` 已明确记录，
   但调用方若按“off = 无裁决字段”理解会意外。保持现状即可，不建议在 C4 后
   修改契约。
3. **`summary.total` 是事件计数，不是唯一 anchor 数**：固定点跨轮 span 漂移
   会产生多条记录，R4.1 已说明不要用它推断源码节点数。
4. **`-1 → null` 未在 CHANGELOG 中单列**：R4.1 的非负 span 契约已隐含该要求，
   但本批次 CHANGELOG 没有显式写明 reduction attempts 的 shape 变化。建议下次
   文档同步时补一句；不影响本次验收。
5. **行为对比语料为 8 个合成 fixture**：未重跑 `sample/mssdk.min.js` 全量 bundle；V&V 的 39 个语料 case 与 2475 个单元测试提供了额外覆盖。
6. **lint 失败路径由 mock 注入**：自然输入难以稳定制造“仅输出侧新增 correctness 诊断”，这是测试设计的确定性手段；沙箱 revert 路径已由独立
   脚本真实执行。
7. **工作树为 dirty**：V&V 证据绑定当前未提交工作树；本报告不代表已提交状态。

## 9. 证据索引

| 证据 | 位置 |
| --- | --- |
| 全量测试 | 本报告运行：142 files / 2475 tests |
| 定向裁决测试 | `packages/verification/src/restore/adjudication-{decisions,rebuild,restore,clean,...}.test.ts`（4 files / 42 tests 本次复跑） |
| 严格 V&V | `.vv/reports/2026-12-09T18-57-08-335Z/` |
| V&V 裁决断言 | `packages/verification/src/vv/validate/adjudication.ts`、`packages/verification/src/vv/validate/restore.ts`、`packages/verification/src/vv/validate/rebuild.ts` |
| 本体 | `open-ontologies validate` → `{"ok":true,"statements":3237,"triples":3237}` |
| 文档 lane | V&V `check/documentation`：36 md / 144 links / 0 broken |
| loc-budget | `packages/verification/src/analysis/loc-budget.test.ts`（BASELINE 28993，1 file / 4 tests 通过） |
| 基线对比 | `git archive HEAD` 导出的临时基线 + 独立 probe（24 组归一化相等） |

## 10. 改动与新增文件清单

已修改（`git diff --stat`，21 files / +1704 / -103）：

- 文档：`CHANGELOG.md`、`docs/cli.md`、`docs/restore-spec.md`、`docs/verification-validation.md`
- 本体：`ontology/facts/cj-facts.ttl`
- 实现：`packages/cj/src/cli/adapters.ts`、`packages/cj/src/cli/options.ts`、`packages/restore/src/clean.ts`、 `packages/restore/src/model/adjudication.ts`、`packages/restore/src/model/stats.ts`、 `packages/restore/src/rebuild.ts`、`packages/restore/src/restore.ts`、 `packages/restore/src/transformer/declaration/dead-bindings.ts`、 `packages/restore/src/transformer/expression/scalar-propagation.ts`、 `packages/restore/src/transformer/statement/dead-branches.ts`、 `packages/restore/src/transformer/statement/pure-statements.ts`、 `packages/restore/src/verified-reduction.ts`
- 测试：`packages/verification/src/cli/options.test.ts`、`packages/verification/src/vv/test-lanes/suite-groups.ts`、 `packages/verification/src/vv/validate/rebuild.ts`、`packages/verification/src/vv/validate/restore.ts`

新增（未跟踪）：

- `packages/restore/src/model/decision.ts`
- `packages/verification/src/cli/cli.test.ts`
- `packages/verification/src/restore/adjudication-{clean,dead-bindings,dead-branches,decisions,pure-statements,rebuild,reduction,restore,scalar-propagation}.test.ts`
- `packages/verification/src/vv/validate/adjudication.ts`
- 计划 / 调研文档：`docs/capability-enhancement-parallel-plan.md`、 `docs/indirect-jump-call-plan.md`、`docs/observation-gaps.md`、 `docs/reconstruction-closed-scope.md`、`.claude/plan/`

本报告是本次 C4 验收唯一新增的文件：`docs/acceptance-adjudication.md`。
