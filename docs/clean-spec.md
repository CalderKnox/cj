# 一站式 Bundle 清理规格（clean）

本文件是**规格先行（spec-first）**文档：实现、测试与验收必须逐条对应 §4 的 R1–R8 与 §5 的 BDD 场景。任何未满足项只能以 `unverified` / `reverted` 显式暴露，不能静默通过，也不能把"已执行"写成"已证明"。

**现状声明（2026-12-01）**：以下能力已落地，并作为本文的验收对象：

- `cleanBundle` 已从 `packages/restore/src/index.ts` / `packages/cj/src/index.ts` 导出，CLI 默认
  走 clean；快速未验证路径需显式 `--deobfuscate`；
- `packages/verification/src/restore/clean.test.ts` 与 `packages/verification/src/acceptance/clean.test.ts` 已进入 Vitest / V&V 套件；
- `check/output-lint` 已注册到 V&V 的 check lanes，采用“输入差分预算”的 correctness 门禁；
- `test/acceptance` 已注册为独立测试分类 lane。

本文的 §4 / §5 仍是验收契约；实现可以演进，但不得反过来放宽底线。

## 1. 背景与目的

恶意 bundle 的典型形态包括：表达式/字面量混淆、字符串数组查表、控制流平坦化、
无副作用死代码、反调试计时与随机数探测。单次 AST 变换无法回答"这份输出还能不能
安全运行"，因此需要一个**一站式**入口，把下面几步串成不可绕过的流水线：

1. 解析与静态分析（MECE 效果分类、结构契约）；
2. 等价变换（既有去混淆 pass + 固定点结构重建）；
3. 封闭运行时重放与差分等价验证；
4. 输出 lint 门禁；
5. 审计绑定与 fail-closed 回退。

`cleanBundle` 的定位是**restore 之上的最严格模式**：它不新增变换能力，只把 `restoreProgram` 的安全底线设为调用方不可关闭。它回答的问题不是"输出看起来像
不像源码"，而是：

> 在不改变可观测行为、且输出通过静态质量门禁的前提下，这次清理是否可以被
> 证明？如果不能，是否明确回退了？

`clean` 与既有 API 的关系：

| 入口 | 执行输入 | 等价验证 | 结构重建 | 适用场景 |
| --- | --- | --- | --- | --- |
| `deobfuscate()` | 可选沙箱 | 无 | 无 | 快速去混淆，语义由测试保证 |
| `rebuildBundle()` | 否 | 仅静态契约 + 差分 | 固定点 | 不执行样本的静态重建 |
| `restoreProgram()` | 封闭运行时 | 必须（可被关闭） | 固定点 | 需要行为等价证据 |
| `cleanBundle()` | 封闭运行时 | **不可关闭** | 固定点 | 恶意 bundle 的一站式发布门禁 |

开发流程对应关系：**SDD** 是本文的 R1–R8；**TDD** 要求每条需求先有可失败测试
（单元 / 性质 / 形式化）；**BDD** 是 §5 的 Given/When/Then；**ATDD** 是 §6 中
场景到 lane 的映射；**V&V** 是六阶段证据链（见 `docs/verification-validation.md`）。

## 2. 底线与不变量

四条不变量缺一不可。只满足 I1 的工具仍可能在分析阶段执行恶意样本；只满足 I2 的
工具则可能输出语义不同的代码；缺少 I3 会把"语义正确但输出不可控"的产物放行；
缺少 I4 会把"无法证明"伪装成"已证明"。

| ID | 不变量 | 含义 | 证据 |
| --- | --- | --- | --- |
| I1 | 变换无副作用 | 输出与输入在相同环境下效果轨迹相同：求值顺序、次数、异常、绑定身份、模块链接、异步顺序不变 | 守卫谓词 + z3 定律 + 封闭运行时差分指纹 |
| I2 | 工具无副作用 | 变换相**不执行输入**、不做 IO、不修改全局/模块状态、确定性、幂等；验证相只在封闭运行时执行，且不向宿主泄漏对象、文件、网络、进程 | 单元测试 + `validate/rebuild` + 运行时隔离探针 |
| I3 | 输出 lint 门禁 | clean 产出的代码必须通过 pinned 的 oxlint 正确性 profile；lint 只做门禁，**不得**用 `--fix` 改写输出 | `check/output-lint` |
| I4 | fail-closed | 任何契约失败、重放不稳定、行为不同、观测截断、lint 失败都回退原始输入并显式标记；不存在"默认等价"或"未验证即通过" | `audit.status` / `audit.rejection` / V&V 证据 |

I2 的两相区分很重要：`rebuildBundle` 完全不执行输入；`restoreProgram` / `cleanBundle` 在**验证相**执行输入，但这必须发生在 quickjs 封闭运行时内，受超时、内存、栈、
源码长度限制，且宿主只接收序列化数据。验证相不算"工具副作用"，因为它不改变宿主
状态、不写文件、不触网；但它也不能被描述为"未执行样本"。

## 3. 架构

```text
CLI / 库调用
  └─ cleanBundle（packages/restore/src/clean.ts）
       一站式：强制 strict / verify / replays >= 2，记录被覆盖的选项
       └─ restoreProgram（packages/restore/src/restore.ts）
            重建 → 等价 → fail-closed 审计
            ├─ rebuildBundle（packages/restore/src/rebuild.ts）
            │    固定点 + 结构变换 + 静态契约
            │    ├─ packages/analysis/src/effect-model.ts   MECE 效果分类与纯度
            │    ├─ packages/restore/src/model/contract.ts  directives/module/binding 契约
            │    └─ transformer/{expression,statement,declaration,control-flow,inline,reference}
            └─ packages/engine/src/index.ts
                 ├─ closed.ts        固定 seed / 虚拟时钟 / 熵流
                 └─ equivalence.ts   重放、差分、inconclusive 判定
       └─ output-lint（packages/restore/src/output-lint.ts）
            oxlint 正确性 profile + 输入差分预算，只读检查，不写回
```

### 3.1 验证职责

`cleanBundle` 通过 `restoreProgram` 获得还原等价证据。沙箱前导还需分别比较原始输入与预处理及最终输出。重建只复用 `packages/engine/src/hash.ts` 的纯哈希原语。

## 4. 需求

每条需求都给出可执行的验收命题。测试命名建议直接引用需求编号（如 `describe("R3 clean mode requires verification")`），便于追溯。

### R1 封闭运行时固定 seed / 时钟 / 随机

- 默认 `runtime: "quickjs"`；`vm` 不是安全边界，clean 模式必须拒绝。
- 固定 `seed`，同时驱动 `Math.random` 与 `crypto` 熵流；拒绝 `overrides.random.deterministic = false`。
- 固定虚拟时钟：`Date.now` / `performance.now` 由同一时钟起点决定，同步执行期间
  不前进；拒绝 `clock.mode !== "virtual"`。
- 相同 `profile + seed + clock + limits` 产生相同 `configHash` / `environmentHash`；同一程序两次重放指纹一致。
- 不注入网络、文件、process、真实定时器。

**验收**：

1. `createClosedRuntime()` 两次执行含 `Math.random()` / `Date.now()` / `performance.now()` 的程序，指纹相等；
2. 不同 seed 至少改变一个依赖随机数的程序指纹（证明 seed 生效，而非装饰）；
3. `deterministic: false` 与 `clock.mode: "real"` 均抛错；
4. `replays >= 2` 才允许声明 `replay-stability`。

### R2 每个结构变换都有 MECE 效果证明

- 只有 `none` 允许被结构删除；`read` / `bind` / `module` / `call` / `env` / `write` / `async` / `control` / `meta` 的处置必须逐类显式。
- 结构删除仅限三类有守卫场景：函数体内无可观测效果的表达式/空语句、常量死分支
  （被删分支不含 `var` / 函数提升绑定）、零引用且初始化器无副作用的局部绑定。
- 出现直接 `eval` / `with` 时关闭全部结构变换。
- 每个变换都必须在 `audit.proofs` 中记录 `id / guard / effect / laws / status / count`；所有"没做"的决策进入 `audit.refusals`。

**验收**：

1. 对每个 proof，`guard` 属于已知守卫集合，`effect` 属于 MECE 分类，`status` 为 `pass`，且 `laws` 属于 `packages/restore/src/rebuild.ts` 的 `buildProofs()` 发出的 L1a/L1b/L2a/L2b/L3；
2. 对抗样本（getter、Proxy、`throw`、带标签 `continue`、不可达 `var` 提升、 Annex B 块级函数、模块说明符）差分指纹不变；
3. `eval` / `with` 样本的 `audit.transforms` 全为 0，且 `refusals` 含原因。

### R3 必须重放/差分验证；clean 模式没有 `verify:false` 旁路

- clean 模式必须强制 `strict: true`、`verify: true`、`replays >= 2`。
- 调用方传入 `verify: false` / `strict: false` / `replays < 2` 时，实现只能二选一： **抛错拒绝**，或**覆盖并记录**到 `audit.clean.overrides`；不得静默接受。
- 任何"代码发生变化"的输出，只有 `equivalence.status === "equivalent"` 且两侧
  重放稳定，才允许 `status: "verified"`。
- 无候选变化时允许 `verified`（`no-change-identity`），因为不存在待验证的候选；
  这不能被解释为"对任意输出都做了等价证明"。

**验收**：

1. 死代码样本经 clean 后 `status === "verified"`、`equivalence.status === "equivalent"`、`changed === true`；
2. clean 模式传入 `verify: false` 时，要么抛错，要么 `audit.clean.overrides` 含该请求且最终未跳过等价验证；
3. 若测试用私有钩子强制 diff，结果必须是 `reverted`，不能是 `verified`；
4. `audit.guarantees` 只有在 verified 时包含 `behavioral-equivalence`，且 `replays >= 2` 时追加 `replay-stability`。

### R4 截断 / inconclusive 永远不等于 equivalent

- 结果、日志、状态快照、定时器结算任一被截断 → `inconclusive`；
- 两侧 `configHash` / `environmentHash` 不一致 → `inconclusive`；
- 任一侧重放不稳定 → `unstable`；
- 只有两侧稳定且指纹相同才是 `equivalent`；
- `inconclusive` / `unstable` 在 clean（strict）下按失败处理，回退输入。

**验收**：

1. 强制日志丢弃 / 结果截断 / 状态不可用，`verifyEquivalence` 返回 `inconclusive`，`restoreProgram` 返回 `reverted`；
2. 断言 `equivalence.status !== "equivalent"` 且审计保留 `truncated` 证据；
3. `configMatch === false` 时同样 `inconclusive`；
4. 循环引用导致的序列化截断不得被判定为相同。

### R5 module / vm 处理

- `runtime: "vm"` 必须抛错（不构成安全边界），clean 模式不得降级使用。
- ES module 源码不能在脚本式封闭运行时中执行：`equivalence.status = "skipped"`， `reason = "module-source-not-executable"`；若代码发生变化，strict 下必须 `reverted`，**绝不**标记 `verified`。
- 未变化的 module 可 `verified`（`no-change-identity`），但不得宣称做过模块级
  行为等价验证。
- 需要模块级变换时，显式使用 `rebuildBundle` / `--rebuild`；其证据只有静态契约
  与可执行子集的差分，不能冒充闭环境等价。

**验收**：

1. `cleanBundle(code, { runtime: "vm" })` 抛错；
2. module 且会变化的样本：`status === "reverted"`，`equivalence.reason === "module-source-not-executable"`；
3. module 且不变的样本：`status === "verified"` 且 `guarantees` 只含 `no-change-identity`，不含 `behavioral-equivalence`。

### R6 输出 lint profile

- `check/output-lint` lane 对每个语料 case 的去混淆产物运行 pinned 的 oxlint： `-D correctness --deny-warnings -f json`；同时以相同 profile lint 输入源码。
- 采用**输入差分预算**：按规则名抵扣输入中已有的诊断；`no-unused-vars` 作为去混淆残留放行；其余任何产物新引入的诊断（error 或 warning）都判失败。
  行号会因变换漂移，因此按规则计数而不是按行匹配。
- lint 是只读门禁：禁止 `--fix` / `--fix-suggestions` / `--fix-dangerously`； lint 前后输出字节 hash 必须一致；spawn 前显式断言参数中不含 fix 标志。
- 输入报告不可解析 / 缺少 `diagnostics` 数组时 fail-closed，不再退化为空预算；
  无 `code` 的诊断按消息分桶，避免不同解析错误被错误继承。
- `no-unused-vars` 默认不设上限，但 `check.outputLint.residueLimit` 可显式收紧； `audit.clean.lint` 记录 `residueLimit` / `residueOverLimit`，并把 `tool + version + profileArgs + allowedRules + residueLimit` 绑成 `configHash`，进入 V&V 证据链。
- `cleanBundle` 在返回 `verified` 前调用 `packages/restore/src/output-lint.ts#lintCleanOutput`，
  与 V&V lane 使用同一份 profile 和差分预算；lint 失败或 oxlint 不可用时结果
  改写为 `reverted`，不写输出文件，`audit.clean.lint` 记录诊断计数。
- lint 失败不得通过改写输出来“修复”；只能让 clean 结果失败并回退输入（I4）。

**为什么排除 style / restriction 类规则**：`no-var`、`prefer-const`、 `no-plusplus`、`no-empty`、`no-else-return`、`no-eval` 等规则要求把**合法保留** 的结构改写成另一种形式。clean 的输出必须逐字节来源于经证明的变换；任何"为了过 lint 而重写"都会引入新的、未证明的变换，直接违反 I1。lint 只能回答"输出是否含
明确错误/无用代码"，不能反过来驱动变换。

**已验证的实现约束（不得忽略）**：oxlint 1.95.0 的 `correctness` 分类包含 `no-unused-vars`、`no-constant-condition`、`no-debugger`。这些恰恰是 fail-closed 输出可能合法保留的构造——例如程序作用域/提升/解构导致无法删除的绑定、因含提升 `var` 而不能折叠的死分支、被保留的 `debugger`。实测 `var a; if (false) { a = 1; }` 在 `-D correctness --deny-warnings` 下会报错。
因此绝对“零诊断”只能通过禁用大量真实缺陷规则实现，反而更弱；落地采用差分预算，
既保持 `no-unsafe-finally` / `no-unreachable` / `no-func-assign` 等真实缺陷的
敏感度，又不把输入固有的噪声算到 clean 头上。profile 与版本进入 V&V 证据链。

**验收**：

1. 符合 profile 的 clean 输出通过；违反 profile 的输出使 lane 失败；
2. 仅 style 违规（如 `var` 而非 `let`）、但语义合法的输出通过，证明规则范围正确；
3. lint 执行前后输出 hash 相同（没有隐式修复）；
4. lane 的 profile/version/configHash 写入 `03-verify.json` 或接受的产物。

### R7 审计绑定

clean 审计至少绑定：

- `inputHash` / `outputHash`（SHA-256）；
- `runtime.runtime / profile / seed / configHash / environmentHash`；
- `equivalence.status / replays / evidenceHash`；
- `rebuild.contract / proofs / refusals / transforms / limitations`；
- `clean.profile / replays / verification / strict / overrides`；
- output-lint 的 `profile / version / configHash / status`（R6 落地后）；
- V&V 层再由 `configHash` / `corpusHash` / chain hash 把产物钉在配置与语料上。

**验收**：

1. 上述字段全部存在且 JSON-safe；
2. 改变 seed / profile / clock 会改变 `configHash`（证明绑定真实生效，而非常量）；
3. `outputHash` 与最终写出的代码一致；`reverted` 时 `outputHash === inputHash`；
4. 审计可独立重算出等价结论所需的关键 hash。

### R8 BDD / ATDD 验收映射

- §5 的每个 BDD 场景都必须有对应可执行验收测试；位于 `packages/verification/src/acceptance/clean.test.ts`。
- 每个场景必须至少映射到一条 R1–R7 需求与一条 V&V lane（§6）。
- 验收套件默认 strict：任一场景失败即拒绝，不能用"跳过"代替失败。
- ATDD 只消费已有证据，不重新定义"等价"；它验证的是"需求是否被正确构建"。

**验收**：

1. 场景到测试文件的映射表可机读（如导出 `scenarios`），且无孤立场景；
2. 删除任一场景测试会让验收失败（防止空跑）；
3. 场景失败信息包含需求编号与审计 rejection code。

### R9 沙箱前导必须被行为验证

- `cleanBundleAsync` / `--clean --sandbox` 可以先在受限 QuickJS 沙箱中执行
  解码器、确定性前导重放、**封闭纯表达式**（字符串 split / reverse / join 链、确定性内建调用等）与**动态常量表达式**（自由标识符被混合分析证明为可字面量化常量）；但该步骤**不是证据**，只是候选变换。
- 预处理结果必须与**原始输入**在封闭运行时等价（Stage A），否则回退原始输入；
- verified clean 强制普通解码器也**双跑**（`doubleRunDirect`）：同一源码在两个
  全新 VM 中各执行一次，结果不一致即拒绝该候选；
- 封闭表达式候选还受“无自由标识符、无副作用、全局 / 原型未被改写、写目标
  子树不被替换”约束；动态常量类别额外要求每个自由标识符的常量证明、
  顶层别名检查、可字面量化与解析预算，`dynamicConstants:false` 可单独关闭。 `audit.prepare.dynamicEval` 记录顶层候选 / 替换 / 失败 / 拒绝计数，`dynamicConstants` 子桶单独记录常量环境路径，这些计数不参与等价判定；
- 之后仍执行 strict rebuild + restore（Stage B），最终输出必须再次与原始
  输入等价（Stage C），并通过差分 lint；
- 审计必须记录 `audit.prepare`（输入 / 输出 hash、是否变化、Stage A 结论），
  且 `prepare.outputHash === rebuild.inputHash`。
- 任一阶段失败、超时、非确定性或 lint 失败都回退原始输入，不输出中间产物。

## 5. BDD 场景

[S1–S9 验收测试](../packages/verification/src/acceptance/clean.test.ts)定义场景、需求编号、V&V lane 与 QuickJS 断言。

## 6. ATDD / V&V 证据映射

[场景登记](../packages/verification/src/acceptance/clean.test.ts)校验 S1–S9 均有需求、lane 与实际执行的测试。[Confirm](../packages/verification/src/vv/stages/confirm.ts)和[accept](../packages/verification/src/vv/stages/accept.ts)检查最终证据。

## 7. 明确不保证

以下性质**不在** clean 的证明范围内。它们必须出现在 `audit.limitations` 与 `equivalence.observable` 中，不能被解释为"已证明相同"：

- **超出有界窗口的定时器**：同步执行后，封闭运行时会以虚拟时钟跳到 `limits.maxTimerHorizonMs`（引擎默认 1000ms；CLI 的 `--restore` / `--clean` 默认 600000，`--timer-horizon <ms>` 可覆盖）内的每个到期时刻并执行 `setTimeout` / `setInterval` / `requestAnimationFrame` / `requestIdleCallback` 回调；总回调数受 `limits.maxTimerCallbacks` （默认 10000）与 `limits.maxTimerDrainRounds`（默认 16）约束，这些 limits 进入 `configHash`。窗口外、预算外仍未结算的回调（含未到界的 interval）
  会被排空结果与快照标记为 `truncated`，等价判定为 `inconclusive`；窗口内
  已执行回调产生的日志、异常与状态修改参与指纹比较。
- **函数 / accessor 的实际行为**：函数体与闭包内容不参与比较；getter/setter 的实际返回值是不透明的，只观测调用产生的可见效果。
- **非枚举属性**：结果图与新全局的自有非枚举字符串 / 符号属性及其 `enumerable` / `writable` / `configurable` 标志已进入指纹；环境对象内部的非枚举状态仍不覆盖。
- **原型 / 构造器身份**：不比较对象身份、`constructor` 引用或原型链同一性；
  只比较序列化后的结构。
- **栈与源码文本**：`Function.prototype.toString()`、栈帧行列号必然改变； `source-text-not-preserved` 始终记录，出现 `toString` / `.stack` / `captureStackTrace` 时额外记录自省限制。
- **浏览器等价性**：只证明在指定封闭运行时与配置下行为相同；不模拟真实浏览器，
  也不证明对所有检测脚本不可区分。
- **其他已声明限制**：symbol 身份、guest 序列化标签可伪造、非 Error 抛出对象
  只部分观测、环境对象内部状态、日志预览深度截断。
- **跨调用解码器状态**：沙箱重放按“前导 + 单个调用点”在全新 VM 中执行；若解码器
  在多个调用点之间保留共享状态（例如函数对象上的计数器），重放本身无法证明
  调用顺序。`clean --sandbox` 通过 Stage A（原始输入 vs 预处理输出）检测并
  回退；快速 `--sandbox` 路径不做此验证，也不为此发出限制码。

## 8. 失败语义

### 8.1 clean / restore 状态

clean 模式强制 `strict: true`、`verify: true`、`replays >= 2`；下表"clean 结果" 是 `cleanBundle` 的最终形态。`strict=false` 列仅用于说明底层 `restoreProgram` 行为，不是 clean 的可选路径。

| 情况 | `equivalence.status` | clean（strict 强制） | `restoreProgram(strict=false)` |
| --- | --- | --- | --- |
| 无候选变化 | `skipped` | `verified`（`no-change-identity`），输出=input | 同左 |
| 契约 / 收敛 / 幂等失败 | `skipped` | `reverted`，输出=input | `unverified`，输出=候选 |
| 行为不同 | `different` | `reverted`，输出=input | `unverified`，输出=候选 |
| 重放不稳定 | `unstable` | `reverted`，输出=input | `unverified`，输出=候选 |
| 观测被截断 / 配置不一致 | `inconclusive` | `reverted`，输出=input | `unverified`，输出=候选 |
| 运行时报错 | `error` | `reverted`，输出=input | `unverified`，输出=候选 |
| 调用方请求 `verify:false` | — | 抛错或覆盖并记录，**不得**跳过验证 | `unverified`（`verification-skipped`） |
| module 且代码变化 | `skipped` | `reverted`（`module-source-not-executable`） | `unverified`，输出=候选 |
| sandbox 预处理改变 module 源码 | — | `reverted`（`prepass-module-unverifiable`） | 不适用 |
| `runtime: "vm"` | — | 抛错 | 抛错 |
| 输入无法解析 | `skipped` | `reverted`，输出=input | `reverted`，输出=input |
| output lint 失败（R6） | 不影响等价判定 | `reverted`，输出=input，`rejection.code="output-lint"` | 不适用（clean 专属） |
| oxlint 不可用（R6） | 不影响等价判定 | `reverted`，输出=input，`rejection.code="output-lint-unavailable"` | 不适用（clean 专属） |

### 8.2 等价状态定义

| 状态 | 含义 | 是否可作为 verified 依据 |
| --- | --- | --- |
| `equivalent` | 两侧均稳定，指纹相同，且未发生截断 / 配置不一致 | 是（还需契约、lint 通过） |
| `different` | 两侧稳定但指纹不同 | 否 |
| `unstable` | 任一侧多次重放指纹不一致 | 否 |
| `inconclusive` | 截断、状态不可用、配置不一致或无法完整比较 | 否 |
| `skipped` | 无候选变化 / module 不可执行 / 验证被关闭 | 仅 `no-change-identity` 可 verified |
| `error` | 验证过程抛错 | 否 |

`inconclusive`、`unstable`、`skipped`（module/verification-disabled）与 `error` 都**不是** `equivalent` 的同义词。审计必须保留原始状态与原因，失败时 `code` 等于输入、`changed === false`、`outputHash === inputHash`。
