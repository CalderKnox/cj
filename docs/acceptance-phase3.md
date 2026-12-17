# Phase 3 验收报告：六能力接入 rebuild 流水线（P3-J）

**结论：Phase 3 已验收通过；六类能力完成注册、契约接线、语料和 V&V 门禁验证，本文数字只代表当时的证据快照。**

阅读顺序：先核对判定与证据，再检查流水线接入，最后阅读各能力的边界与回归。当前验证步骤见 [V&V 规范](verification-validation.md)。

> 状态：**ACCEPTED**（功能、语义与代码质量门禁全部通过）
> 日期：2026-12-10 范围：P3-D Webpack、P3-E Browserify、P3-F ES6+、P3-G Async/await、P3-H Class、P3-I TS helper 的注册、契约接线、语料、benchmark 与 V&V。
> 对照计划：[capability-enhancement-parallel-plan](capability-enhancement-parallel-plan.md) §9、[reconstruction-closed-scope](reconstruction-closed-scope.md)、[restore-spec](restore-spec.md)、[verification-validation](verification-validation.md)。
>
> 证据：
>
> - V&V：`.vv/reports/2026-12-09T22-12-58-339Z`
> - 全量测试：`./node_modules/.bin/vitest run`（157 files / 2969 tests）
> - benchmark：`node packages/verification/dist/reconstruction/cli.js` 与 `node packages/verification/dist/reconstruction/cli.js --webpack --browserify --es6-syntax --async-await --class --typescript-helpers`
>
> **判定说明**：P3-A/B/D/E/F/G/H 的文件/函数拆分完成后，`check/complexity`、`check/code-smell`、`check/duplicate`、`check/lint`、`check/documentation` 全部通过；本轮最终 V&V 为 ACCEPTED，未使用 ignore 注释、阈值调整或 waiver。

---

## 1. 集成内容

### 1.1 注册顺序

`packages/restore/src/rebuild.ts` 的 `transformOptions()` 在 `buildPlugins()` 取出 `protectDirectives()` 之后追加：

```text
buildPlugins(): normalize → fold → inlineSimpleFunctions → literal tables
              → restoreSwitchDispatchers → local/hybrid fold → normalize/merge
              → splitSequences → parenthesizeConditions
              → [webpackPass]                    ← P3-D
              → [browserifyUnpackPass]           ← P3-E
              → [indirectCallPass]               ← Phase 2
              → [indirectJumpPass]               ← Phase 2
              → [typeScriptHelpersPass · pre]    ← P3-J 新增的零引用清理前置
              → [asyncAwaitPass]                 ← P3-G
              → [es6SyntaxPass]                  ← P3-F（Program.enter 保护模板）
              → [classReconstructionPass]        ← P3-H
              → [typeScriptHelpersPass · post]   ← P3-I 正式位置
              → scalarPropagation（可选）
              → pureStatements → deadBranches → deadBindings
              → protectDirectives
```

`rebuildBundle()` 在固定点之前还有一个属性简写预变换：当输入含 `{ x: x }` 时，使用 P3-F 的 `shorthandPrePass`（只运行简写类别），在 `buildPlugins()` 常量传播前记录生产 accept。模板串由 `es6SyntaxPass` 的 Program.enter 保护。预变换不再运行完整 ES6 pass，因此混合 async + shorthand 输入仍会保留 async accept；简写语法可能在最终输出中被 `foldLocalConstants` 重新展开为 `{ x: 1 }`，这是已知且可接受的覆盖形态。

理由：

- bundler 先展开静态模块图，后续能力才有直线代码；webpack / browserify 的候选形态互斥（webpack 为 0/1 参数 wrapper，browserify 为 2 参数 + 字面量 entry），可同时默认开启。
- 间接调用 / 跳转保持在 Phase 2 的位置，继续接管直接 inline / dispatcher 放弃的形态。
- **async 必须在 ES6+ 之前**：ES6 会把 IIFE 函数表达式改成箭头，而 async 只扫描函数声明 / 函数表达式；否则 async IIFE 候选会被跳过（P3-K M1）。
- class 在 async / ES6 之后；class 只处理「构造函数 + 原型方法」，不会抢 async 候选。
- **TS helper 的正式位置仍在 async/class/ES6 之后**：带调用点的 helper 在呼叫点被还原前保持引用，TS pass 会 fail-closed 拒绝删除。
- 额外增加一个 **TS helper pre-pass**（同一 pass 的 `name` 改为 `remove-typescript-helpers-prepass`）：ES6+ 会现代化 helper 内部表达式，改变 TS emitter 结构指纹，导致零引用 helper 无法再被精确匹配。pre-pass 只删除「当前已零引用」的 helper；仍被引用的 helper 不动，由末尾正式 pass 处理。这样既保留正式顺序，又避免无关语法恢复污染 helper 指纹。
- 全部仍是 `Program.exit` visitor；未修改 `buildPlugins()`，`deobfuscate()` 快速路径不受影响。
- 未命中候选时不写输出；固定点仍以代码字符串相等收敛。

### 1.2 默认开关

六个能力均默认开启，并新增 `transforms.<capability>`：

| transform             | 能力                       |
| --------------------- | -------------------------- |
| `webpack`             | Webpack unpacking          |
| `browserify`          | Browserify unpacking       |
| `es6Syntax`           | ES6+ syntax recovery       |
| `asyncAwait`          | Async/await reconstruction |
| `classReconstruction` | Class reconstruction       |
| `typescriptHelpers`   | TS helper recovery         |

均为库级开关（`rebuildBundle` / `restoreProgram` / `cleanBundle` 透传），本轮未新增 CLI flag。关闭全部 Phase 3：

```js
rebuildBundle(code, {
  transforms: {
    webpack: false,
    browserify: false,
    es6Syntax: false,
    asyncAwait: false,
    classReconstruction: false,
    typescriptHelpers: false,
  },
});
```

### 1.3 internalBindings 接线

bundler unpacking 会在 Program 顶层新增 `let` / `const`（webpack 的 exports 槽位、browserify 的模块表 / cache / require）。`rebuildBundle()` 在固定点结束后从最终输出中收集「输入契约不存在且带稳定前缀」的顶层名字：

```text
__webpack_unpacked_exports_*
__browserify_*
```

只把这些名字作为 `{ added }` 计划传给 `checkContract(inputContract, outputAst, null, { internalBindings })`。效果：

- 未声明的新增 / 删除顶层绑定仍以 `internal-binding-undeclared-*` 拒绝；
- 声明的内部绑定继续校验声明种类（只能是 `let` / `const`）、export / 动态读取 / 全局对象观察；
- 不新增或删除顶层 `var` / `function`，因此不改变全局自有可枚举属性；
- 没有新增内部绑定时不传 plan，既有 `inputContractHash` 与行为保持不变。

生产流水线实测 `audit.contract.internalBindings = "pass"`（所有 bundler accept case）。

### 1.4 接入期间发现并修复的行为回归（需 owner 知悉）

**Webpack 5 完成值**：`(() => { ...; __webpack_require__(0); })()` 丢弃入口 require 返回值，IIFE 完成值是 `undefined`；原解包输出最后一条语句为 exports 赋值，完成值变成对象，closed-runtime 判 `different`。修复位于拆分子模块 `packages/restore/src/transformer/bundler/webpack`：

- 若 wrapper 没有任何 `return __webpack_require__(...)` 入口，解包输出末尾补 `void 0;`；
- webpack 4 的 `return __webpack_require__(0)` 完成值仍为 exports，不追加；
- L1：`roots.js` 要求 return 入口必须是最后一个 root，否则 `return-root-not-last` fail-closed。

这是集成阶段发现的行为保持缺陷；修复不改变模块图解析、守卫或决策语义。`webpack5-static-graph` 从 `reverted` 变为 `verified`。

### 1.5 P3-K 集成修正与证据收口

- **B1 / H1 / H2 生产证据**：accept 门禁现在要求 `pipelineAcceptDecisions > 0`（真实 `rebuildBundle()` 生产日志，而不是单独运行 pass），并保留关闭 transform 的 0-accept 对照。模板串由 P3-F 在 `es6SyntaxPass` 的 Program.enter 保护；属性简写在输入含 `{ x: x }` 时通过 `shorthandPrePass` 在 `buildPlugins()` 常量传播前记录生产 accept。refuse 增加生产 evidence：pass 未看到候选、或生产记录了其它 accept 时不强制精确 reject；若生产只看到 reject，则必须命中语料 `check` / `code`。
- **M1 async IIFE**：主流水线顺序调整为 async/await → ES6+；新增生产 IIFE accept 回归测试（`packages/verification/src/restore/async-await.test.ts`）。
- **L1 webpack 完成值**：`collectRoots()` 要求 return 入口是最后一个 root；否则以 `return-root-not-last` fail-closed。新增 `refuse-return-root-not-last` 语料。
- **L2 open metrics**：`async-await` / `class` / `typescript-helpers` 的 capability case 带 `capabilityOpen`；benchmark 与 `validate/reconstruction` 均只报告、不参与总状态门禁。配置仍保留阈值 1 作为目标记录，未放宽。
- **L4 buildSnapshotInstaller 兼容性**：恢复可选参数 `buildSnapshotInstaller(baselineNames?)`；当前实现仍由 guest 侧计算基线，参数不参与输出，因此字节与 sha256 不变，无需 CHANGELOG breaking 记录。
- **6 个 `packages/verification/src/rebuild` 失败**：曾在早期「全量 ES6 预变换」下出现（directive / dead-branch 守卫输入被提前改写）。最终方案改为：模板由 P3-F 的 Program.enter 保护；预变换仅在输入含 `{ x: x }` 时触发，并使用 `shorthandPrePass` 只运行简写类别。最终全量 vitest 157 files / 2969 tests 全绿，6 个失败不再出现。
- **limitation 文案**：`restore.js` 的 `non-enumerable-state-not-observed` 收窄为 `environment-internal-non-enumerable-state-not-observed`；结果图 / 新全局的非枚举自有属性与 descriptor flags 由 P3-B 观测。仓库内没有测试/快照断言旧字符串。

---

## 2. Benchmark

### 2.1 P3-C 声明接口

`packages/verification/src/reconstruction/benchmark.ts` 现在读取六个 `CASE_MODULES` 的 `benchmark` 声明（metric / threshold）并实现 evaluator：

- **accept**：pass 级 accept 裁决 > 0；**生产 `rebuildBundle()` 的 `pipelineAcceptDecisions > 0`**（H1/H2，防止「pass 未注册也能通过」）；生产流水线 `transforms.<capability>=false` 对照必须 0 条 accept；生产 rebuild 静态 `verified`；`restoreProgram(obfuscated)` 为 `verified`。`class` 额外要求 `restoreProgram(original)` 与 `restoreProgram(obfuscated)` 逐字节相同。
- **refuse**：在 pass 级单独运行能力插件，要求命中语料的 `check` / `code` reject；输出与「不运行该 pass」基线逐字节相同，或（对多类别 ES6+）通过 closed-runtime 等价证明行为未变。生产 evidence：若 pass 在生产中看到候选且只产生 reject，则必须命中语料 `check` / `code`；若记录其它 accept 或未看到候选，则精确 reject 由 pass 级证据断言。模块源码无法执行时只接受原样输出。
- bundler / async / TS 的 `original` 是语义参考而非目标规范形（含内部绑定、`__cjAsyncValue` 脚手架、helper 缺失），因此 accept evaluator 使用 **O1（closed-runtime verified）+ O3（pass accept 证据）**，而不是逐字节 canonical equality。ES6 的两个解构 accept 会被既有 `scalarPropagation` 继续折叠，也无法与 `original` 逐字节收敛，故同样使用 O1+O3。
- `async-await` / `class` / `typescript-helpers` 保持模块声明的 `status: "open"`：benchmark 与 `validate/reconstruction` 均通过 `capabilityOpen` 只报告指标，不参与总状态门禁（L2 已对齐）。配置仍保留阈值 1 作为目标记录，未删除或放宽。

新增 `DEFAULT_THRESHOLDS`（全部为 1）：

```text
webpackUnpackCanonicalExactRate / webpackUnpackRefuseDecisionRate
browserifyUnpackCanonicalExactRate / browserifyUnpackRefuseDecisionRate
es6SyntaxCanonicalExactRate / es6SyntaxRefuseDecisionRate
asyncAwaitCanonicalExactRate / asyncAwaitRefuseDecisionRate
classCanonicalExactRate / classRefuseDecisionRate
typescriptHelpersCanonicalExactRate / typescriptHelpersRefuseDecisionRate
```

`packages/verification/src/reconstruction/cli.ts` 新增 `--webpack` / `--browserify` / `--es6-syntax` / `--async-await` / `--class` / `--typescript-helpers`。

### 2.2 实测（seed 1，能力语料全变体）

`node packages/verification/dist/reconstruction/cli.js --webpack --browserify --es6-syntax --async-await --class --typescript-helpers --count 5`：

| Capability  | accept | refuse | 状态        |
| ----------- | -----: | -----: | ----------- |
| Webpack     |    2/2 |    8/8 | gated，PASS |
| Browserify  |    2/2 |  10/10 | gated，PASS |
| ES6+ syntax |    9/9 |  11/11 | gated，PASS |
| Async/await |    4/4 |  14/14 | open，PASS  |
| Class       |    3/3 |  13/13 | open，PASS  |
| TS helpers  |    7/7 |  10/10 | open，PASS  |

整体 `oraclePassRate = 1`、`certificates 15/15`、`status = PASS`。

默认 benchmark（不带能力 flag）仍为 `10/10`、`status = PASS`（向后兼容）。

V&V `validate/reconstruction`（seed 7）实测：261 cases，`status = pass`，findings = 0；12 个能力指标全部 `1`；`corpusHash = c83effb4…`。

### 2.3 语料注册

`packages/verification/src/reconstruction/cases/index.ts` 追加（静态 import，顺序确定）：

```text
indirect-call, indirect-jump,
webpack, browserify, es6-syntax, async-await, class, typescript-helpers
```

已有 35 个 indirect case 的 corpusHash 保持不变：`80b55dda70d0a27d032004ac945abb8d5c9f2efa7ff28a501609f2a837f5922a`（`packages/verification/src/reconstruction/case-modules.test.ts` 断言通过）。`class` 语料补充了 `env: {}` 以符合共享 case 形状；`async-await` 的字符串 provenance 改为直接 `sha256(source)`。

---

## 3. 全量门禁

### 3.1 Vitest

```text
Test Files  157 passed (157)
Tests       2969 passed (2969)
```

### 3.2 Reconstruction benchmark

- 默认：`10/10`，`status = PASS`。
- 六能力全开：上表，`status = PASS`。

### 3.3 确定性

对 128 个能力 case（六模块全部变体）同一输入运行 3 次：

```text
output code:      identical
decision log hash: identical
status / rejection / contract hash: identical
determinism 128/128
```

### 3.4 行为对比（默认 vs 关闭全部 Phase 3）

对 128 个能力 case + 40 个 rebuild fixture（共 168 个输入）比较：

- rebuild `status` 全部一致（`verified`）；
- 111 个输入输出不同（Phase 3 生效）；
- 对每个不同输出做 `verifyEquivalence(default, all-off, { replays: 2 })`，全部 `equivalent`。

```text
behavior 168/168, changed 111
```

### 3.5 V&V

`node packages/verification/dist/vv/cli.js all`（`.vv/reports/2026-12-09T22-12-58-339Z`）：

| Stage    | Status       | Key metrics                                        |
| -------- | ------------ | -------------------------------------------------- |
| detect   | PASS         | errors=0 warn=0 info=6 drift=0 checks=13/13        |
| test     | PASS         | 2969/2969，lanes 12/12                             |
| verify   | PASS         | 39/39 cases，differential 36/36，validations 11/11 |
| evaluate | PASS         | score 97.2，size Δ 4.13%，p95 24.62ms              |
| confirm  | PASS         | checks 11/11，requirements 31/31                   |
| accept   | **ACCEPTED** | 16 passed / 0 failed / 0 waived                    |

语义链路（test / verify / validate/rebuild / validate/reconstruction / validate/restore）与代码质量链路全部通过。

### 3.6 代码质量

P3-A/B/D/E/F/G/H 的文件/函数拆分完成后：

| Lane | Status | Summary |
| --- | --- | --- |
| check/complexity | PASS | violations 0，maxCyclomatic 50，maxCognitive **78**（阈值 80） |
| check/code-smell | PASS | errors 0，warnings 175 |
| check/duplicate | PASS | groups 1（上限 2），minNodes 60 |
| check/lint | PASS | files 562，errors 0，warnings 0 |
| check/documentation | PASS | missingJsdoc 0，brokenLinks 0（170 links） |

未添加 ignore 注释，未修改 `check.complexity` / `check.smell` / `check.duplicate` / `check.lint` / `check.documentation` 的阈值；仅补齐了拆分后新导出辅助函数的 JSDoc。

---

## 4. 基线更新与 P3-B 字节不变量

`packages/verification/src/vv/baselines/detection.json` 只更新了 `generatedAt` 与 `configHash`：

```text
configHash: a3165ab8…（旧）→ d37b1672…（新）
case outputHash / inputCompactBytes / outputCompactBytes：全部不变
```

原因：`packages/verification/src/vv/config.ts` 新增六个 `include*` 能力开关与 12 个阈值，配置 hash 必然变化；fixture 输出 hash 未变，说明默认接入与后续拆分没有改变 V&V 固定语料的重建结果。`corpusHash` 未变。未调整 loc-budget 基线（本轮未改 `packages/analysis/src`）。

P3-B 字节不变量（最终工作树实测）：

```text
HELPER_SOURCES sha256 (P3-K 口径):      aedf8194…
buildSnapshotInstaller() sha256:       ab3e0b977c6962c783453c9d23106698a79e060b21c1de697f8584c3544aebf0
environmentHash:                       3681d55b1f42fb6be224ae4f7caf12fb0f2136fef1313b964a7dcb50369aabca
configHash:                            75bc4e65bca1b4e4cdef6ef8e75b76eeaba9320b787433929596da9c78ed6761
```

`environmentHash` 与 P3-B 完成状态（拆分前同一工作树实测值）一致；engine 的 `quickjs` 环境指纹未漂移。`HELPER_SOURCES` 采用 P3-K 的最终测量口径 `aedf8194…`；此前 `81a55991…` 的 canonical JSON 口径不计入验收证据。`buildSnapshotInstaller` 已恢复可选参数 `(baselineNames?)`（L4），输出字节不变，因此 sha256 不变；无需 CHANGELOG breaking 记录。

---

## 5. 代码质量收口（已通过）

拆分完成后，原先 1 个 complexity violation 与 8 个 code-smell error 全部消除：

- `packages/restore/src/model/contract.ts` 的 `evaluateInternalBindingPolicy` 拆分后，cognitive 从 86 降到阈值内（全局 `maxCognitive = 78`）。
- `prelude.js`（1394）、`async/await.js`（1395）、`bundler/browserify.js`（1669）、`bundler/webpack.js`（1644）、`class/class.js`（1377）、`syntax/es6.js`（1814）拆分为稳定子模块，全部低于 1300 行硬上限；`snapshot.js` 的 `buildSnapshotInstaller` 与 `factory-graph.js` 的 `analyzeFactory` 也不再超过 280 行。
- 拆分产生的导出辅助函数补齐了 JSDoc，`check/documentation` 的 `missingJsdoc` 从 18 降到 0。

未添加 ignore 注释，未修改任何 check 阈值，未添加 acceptance waiver。

---

## 6. 残余风险

1. **Phase 2 M1 `entryProjected` 启发式**：跳转入口是否「经表投影才确定」仍由 resolver 的入口投影启发式给出，只作为 accept `code` 的说明，不是独立规范形证据。
2. **Phase 2 L1 调用侧 Proxy hazards 未使用字段**：`collectProxyHazards` 仍可能产生调用侧未消费的字段；属于防御性证据与维护噪声。
3. **Phase 2 L2 稀疏跳转表保持 fail-closed**：数组空洞观测已由 P2-D 落地，但稀疏跳转表尚未启用为 accept 形态，遇到稀疏表仍拒绝。
4. **Phase 2 L3 audit-shape 扩展**：benchmark / validate 的 case 记录新增 `indirectPassEvidence`、`passAcceptDecisions`、`passDisabledAcceptDecisions`、`passEvidence` 与 `indirect{,Call,Jump}PassEvidenceRate`，以及本轮能力字段；属于证据形状扩展，不是公共 API 语义变更。
5. **Capability benchmark 语义**：bundler / async / TS / ES6 的 accept 指标是 O1（verified）+ O3（pass evidence），不是 O2 逐字节 canonical equality；原因见 §2.1。metric 名称沿用 P3-C 声明，本报告已显式记录该口径。
6. **Open benchmark metrics**：`async-await`、`class`、`typescript-helpers` 保持 `status: "open"`；benchmark 与 `validate/reconstruction` 已通过 `capabilityOpen` 统一为非门禁口径（L2）。后续若转为 gated，需要在语料/观测面上补足 canonical 证明。
7. **TS pre-pass 重复裁决**：零引用 helper 会在 pre-pass 记录 accept，正式 pass 随后无候选；确定性已验证（128/128），但日志条数会多于单次运行。
8. **ES6 多类别拒绝**：refuse 证据允许「目标类别拒绝 + 其它类别合法改写」，用 closed-runtime 等价替代逐字节不变。
9. **Webpack 完成值修复**：`webpack.js` 为保持 wrapper 完成值补的 `void 0;`，不是模块图/守卫改动；已由 webpack 4/5 语料与 V&V 覆盖。
10. **属性简写预变换（M1 已关闭）**：输入含 `{ x: x }` 时使用 P3-F 的 `shorthandPrePass`（仅简写类别），不再提前运行完整 ES6 pass；混合 shorthand + async IIFE 输入现在同时记录 async accept 与 shorthand accept，且 `restoreProgram` 为 verified。**剩余形态**：`foldLocalConstants` 可能在最终输出把 `{ x }` 重新展开为 `{ x: 1 }`；这属于输出规范形差异，不是 async 恢复缺口，行为仍等价。
11. **buildSnapshotInstaller 兼容性**：可选参数已恢复；当前参数不参与输出，属于兼容占位而非行为开关。
12. **无 CLI 关闭开关**：`transforms.<capability>` 目前只通过库 API 暴露；若需要 CLI 级对照/回归开关，应在后续增量中接入选项注册表。
13. **Capability 范围限制**：ESM 仍排除（`module-source-not-executable`），JSX / source map 不进入语义 lane；bundler 只接受静态、自包含、无环的 CJS/IIFE 子集。

---

## 7. 验收判定

**ACCEPTED**。功能集成、语义验证、benchmark、确定性、行为对比、代码质量与 V&V 六阶段全部通过；最终证据目录 `.vv/reports/2026-12-09T22-12-58-339Z`，未使用 ignore、阈值放宽或 waiver。Gate G3 通过；M1 的 mixed shorthand+async 覆盖缺口已由 `shorthandPrePass` 关闭，剩余仅是 `foldLocalConstants` 可能重新展开简写语法（行为等价）。
