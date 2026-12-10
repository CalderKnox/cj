# SDD：封闭运行时 + 等价变换的代码还原工具（`packages/restore/src`）

本文件是 `packages/restore/src` 的规格（spec-first）。实现与测试必须逐条对应 §4 的验收标准；任何未满足项只能以 `unverified` / `reverted` 显式暴露，
不能静默通过。

## 1. 目标

把 `src/transformer` 升维为 `packages/restore/src`：它不只包含语法变换，还包含 **分析（analysis）**、**建模（model）**，并编排 `packages/engine/src` 的 **封闭运行时（runtime）** 与 **等价性验证（equivalence）**。

对外能力：

```js
restoreProgram(code, options) -> {
  code,          // 还原后的代码；失败时原样返回输入
  changed,
  audit: {
    status: "verified" | "reverted" | "unverified",
    equivalence: { status: "equivalent" | "different" | "unstable" | "inconclusive" | "skipped" | "error" },
    runtime: { runtime: "quickjs", profile, seed, configHash, environmentHash } | null, // null ⇔ verify:false
    rebuild: { ... },   // 无副作用重建审计
    guarantees: [...],
  },
}
```

## 2. 分层架构

| 层 | 目录 | 职责 |
| --- | --- | --- |
| 分析 | `packages/analysis/src` | 效果分类、纯度、动态作用域（`packages/core/src/utils/globals.ts`） |
| 建模 | `packages/restore/src/model` | 结构契约（directives/module/binding）、变换统计与拒绝 |
| 等价变换 | `packages/restore/src/transformer/{expression,statement,declaration,control-flow,inline,reference}/` | 既有安全 pass + `packages/restore/src/rebuild.ts` 固定点结构变换 |
| 封闭运行时 | `packages/engine/src/closed.ts` | 封装 sandbox：quickjs 默认、固定 seed/时间/时钟 |
| 等价验证 | `packages/engine/src/equivalence.ts` | 闭环境差分、重复重放、指纹比较 |
| 编排 | `packages/restore/src/restore.ts` | 重建 → 验证 → fail-closed 审计 |

`packages/core/src/utils` 保持为共享工具层；`packages/engine/src` 是运行时实现（含封闭运行时与
等价验证），`restore` 只通过其公开 API 使用。

沙箱路径（`--sandbox` / sample 预处理）还会把封闭纯表达式交给 QuickJS 求值
并回填原始值；`dynamicConstants`（默认开）进一步允许表达式里的自由标识符
参与求值，前提是混合分析在当前快照证明其为可字面量化原始常量（唯一到达
定义 + 抽象解释同一常量 + 符号可达且无分支分歧）。常量以全新临时名声明后
与表达式一起执行，避免保留字、遮蔽与 `__cj_*` 冲突；顶层 `var` / hoisted 读取额外拒绝全局对象成员写别名，非原始值 / `NaN` / `Infinity` / `-0` 拒绝。
该能力只接收沙箱执行器，`rebuildBundle()` 从不执行输入，传入 `dynamicEval` 或 `dynamicConstants` 会直接抛错。所有流水线共用 `packages/core/src/shared/fixpoint.ts` 的状态相等固定点（振荡 / `maxRounds` 显式停止）。

## 3. 需求

### R1 封闭运行时

- 默认 `runtime: "quickjs"`（quickjs-wasi，WASM 强隔离）； `restoreProgram` 拒绝 `runtime: "vm"`，因为 vm 不是安全边界。
- 固定 `seed`，从而固定 `Math.random` 与 `crypto` 熵流；拒绝 `overrides.random.deterministic = false`。
- 固定虚拟时钟：`Date.now` / `performance.now` 由同一 `clock.startEpochMs` 与 `performanceOriginMs` 决定；同步执行期间不前进。
- 相同 `profile + seed + limits + clock` 必须产生相同 `configHash` / `environmentHash`，且同一程序的重放指纹一致。
- 不注入网络、文件、process、真实定时器。

### R2 等价变换

- 结构删除只允许三类有守卫的场景：函数体内无可观测效果的表达式语句 / 空语句（MECE `none`）、常量死分支（被删分支不含 `var` / 函数提升绑定）、
  零引用且初始化器无副作用的局部绑定。它们删除的**语句类别**可能是 `control` / `bind`，但删除的**可观测效果**必须为零，并由守卫 + 定律证明。
- 其他类别（`read` / `call` / `write` / `async` / `meta` / `module`）永不
  重排、删除或复制。
- 出现直接 `eval` / `with` 时关闭全部结构变换。
- 所有删除都必须带守卫与证明记录（`proofs`），失败即回退。

### R3 行为相同

在封闭运行时中，对原程序与还原程序分别执行 `replays` 次（默认 2），比较：

- 完成值（保留 `undefined` / `NaN` / `-0` / Infinity / bigint / Date / RegExp / Map / Set 的内容与迭代顺序 / typed array / **数组空洞**——真实 hole 与显式 `undefined` 可区分；结果图的自有非枚举字符串 / 符号属性及其 `enumerable` / `writable` / `configurable` 标志也进入指纹）；循环引用会被序列化器标记为 truncated，从而判 `inconclusive`，而不是“已证明相同”；
- 异常 `name + message + code`（**不包含** `stack` 行列号，属于 `source-text-not-preserved` 的已声明限制）；原始值抛出保留类型
  （`throw 42` ≠ `throw new Error("42")`）；
- `console` 日志顺序与内容（预览截断或 `droppedLogs > 0` → `inconclusive`）；
- 超时与截断标志；
- 执行后状态：新增全局自有属性（含非枚举字符串 / 符号属性与描述符标志）、localStorage / sessionStorage、 `location.href`、`document.cookie`、`window.name`；
- 同步执行后的 Promise 微任务（bounded by `settleMicrotasks`）；
- 有界虚拟时钟排空：从当前虚拟时钟起 `limits.maxTimerHorizonMs`（引擎默认 1000ms；CLI 的 `--restore` / `--clean` 默认 600000，`--timer-horizon <ms>` 可覆盖）窗口内的 `setTimeout` / `setInterval` / `requestAnimationFrame` / `requestIdleCallback` 到期回调。实现跳过休眠区间，直接推进到下一个到期
  时刻；总回调数受 `limits.maxTimerCallbacks`（默认 10000）约束，宿主排空
  轮次受 `limits.maxTimerDrainRounds`（默认 16）约束。这三个 limits 与 `timeoutMs` 等一起进入 `configHash`，两侧必须一致。

判定：任一侧观测被截断或配置不一致 → `inconclusive`；任一侧重放不稳定 → `unstable`；两侧稳定且指纹相同 → `equivalent`；否则 `different`。 `inconclusive` 在 `strict` 下按失败处理，不默认为等价。`replays >= 2` 才
声明 `replay-stability` 保证；`replays = 1` 仍可比较但不会检测稳定性。

明确不观测：超出上述窗口或回调预算仍未结算的 timeout / interval / frame / idle callback，以及自调度超过预算的队列。它们会进入快照或排空结果并被标记
为 `truncated`，因此等价判定为 `inconclusive`，而不是把未观测的行为静默判
为等价。窗口内成功执行的回调，其日志、异常与状态修改会参与指纹比较。函数
体/闭包内容、accessor 实际返回值、 **环境对象内部的非枚举状态**、原型/构造器身份、栈帧、非 Error 抛出对象的深层内容、symbol 身份、guest 序列化标签伪造同样进入 `audit.limitations` 与 `equivalence.observable`，
不能被解释为“已证明相同”。结果图与新全局的自有非枚举属性及描述符标志**已经观测**，不在此列；数组空洞同样不在此列：guest 序列化保留真实 hole， `[ , 1 ]` 与 `[undefined, 1]` 在指纹中可区分。

### R4 证据

- 审计绑定 `inputHash` / `outputHash` / `runtime.configHash` / `runtime.environmentHash` / `seed`。
- 形式化证明与对抗矩阵由 `packages/verification/src/rebuild/formal.test.ts` 与 `packages/verification/src/rebuild/adversarial.test.ts` 覆盖，审计的 `rebuild.audit.proofs` 记录对应定律（L1a/L1b/L2a/L2b/L3）。
- V&V `validate/rebuild` lane 继续把重建证据纳入仓库级证据链；新增 `validate/restore` 验证闭环境等价、重放稳定性与裁决证据。

#### R4.1 精细化裁决日志（`audit.adjudication`）

每个变换 pass 在做出 `accept` / `reject` / `defer` 判断时，把一条**纯数据**裁决写入内存日志
（`stats.decisions`，契约实现见 `packages/restore/src/model/decision.ts`）。日志是既有 `status` / `rejection` / refusal 账本的镜像，**不是新的放行条件**：它不能把失败候选变成通过，
也不能把通过候选变成失败。

审计输出：

```json
{
  "schemaVersion": 1,
  "summary": {
    "total": 3,
    "accept": 1,
    "reject": 2,
    "defer": 0,
    "conflicts": 0,
    "suppressed": 0,
    "truncated": false
  },
  "hash": "sha256:<hex>"
}
```

`decisions` 只在 `full` 模式输出；`summary` 在 `summary` / `full` 模式输出
（`restoreProgram` / `cleanBundle` 的顶层聚合例外见下表）。三种模式：

| 模式 | `rebuildBundle` | `restoreProgram` / `cleanBundle` |
| --- | --- | --- |
| `off` | 不输出 `audit.adjudication` | 顶层仍输出最终聚合；`off` 目前只抑制嵌套的 `audit.rebuild.adjudication` |
| `summary`（默认） | 输出 `schemaVersion` / `summary` / `hash` | 同左 |
| `full` | 额外输出按 `anchorId` 字典序排序的 `decisions` | 同左 |

`restoreProgram` 在重建成功进入验证流程的路径上，顶层 `audit.adjudication` 是**合并后的最终证据**：rebuild 的 `decisionLog`、reduction 的裁决与 fuzz 裁决会汇总到同一份内存日志；rebuild 自己的
聚合只保留在嵌套的 `audit.rebuild.adjudication`。因此顶层 summary / hash 不会被
较早的 rebuild 聚合覆盖。输入无法解析（`input-error`）时不会产生裁决日志，
审计中没有 `audit.adjudication`。

单条裁决的字段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `anchorId` | string | 由 `{ pass, kind, nodeType, start, end, ordinal, path? }` 的 canonical JSON 哈希得到；span 缺失时必须提供稳定 `path`。 |
| `pass` | string | 产生裁决的 pass，例如 `pureStatements` / `deadBranches` / `deadBindings` / `scalarPropagation` / `verifiedReduction` / `restore`。 |
| `kind` | string | pass 内稳定的变换类别，例如 `remove-statement` / `fold-branch` / `remove-binding` / `replace-identifier` / `stub-function-body` / `fuzz`。 |
| `nodeType` | string | Babel 节点类型或 `Program`。 |
| `start` / `end` | number \| null | 源码 span；生产者为非负 integer，二者必须同时存在或同时为 `null`。 |
| `ordinal` | integer | 同一源码位置的稳定顺序号。 |
| `path` | string（可选） | span 缺失时的稳定位置字符串。 |
| `verdict` | `"accept"` \| `"reject"` \| `"defer"` | 见下方语义。 |
| `check` | string | 守卫族（为什么拒绝 / 依据哪类守卫）；不能为空。 |
| `code` | string \| null | 具体拒绝码；`accept` 通常为 `null`。 |
| `evidenceHash` | string（可选） | 证据摘要；生产者统一使用 `sha256:<hex>`，不得包含 AST / NodePath。 |
| `evidence` | object（可选） | 纯 JSON 证据（例如 fuzz 的首个反例摘要）。 |
| `scope` | object（可选） | 纯 JSON 作用域描述。 |

span 与哨兵 anchor：源码节点使用真实 `start` / `end`；没有源码节点的 pass 级拒绝（例如 dynamic-scope、program-scope、replacement-budget）使用 `start = end = null` 加稳定 `path`（`Program`、`Program.body[0]`、 `nodeType@ordinal` 等）。契约要求 `start` / `end` 为**非负 integer**（Babel 源码偏移），`null` 仅用于无源码节点的哨兵 anchor。`verifiedReduction` 的 `evidenceHash` 会把 `audit.equivalence.evidenceHash` 的裸 hex 规范化为 `sha256:<hex>`，
不改变 `audit.equivalence.evidenceHash` 自身格式。

跨轮次 anchor：固定点迭代中同一逻辑节点可能因 span 移动得到不同 `anchorId`。因此 `summary` 计数是**每轮裁决事件**计数，不是去重后的唯一
源码节点数；不要用 `summary.total` 推断程序里的节点数或稳定 anchor 数。
同一份日志内仍按 `anchorId` 去重，冲突按下方优先级收敛。

`anchorId`、去重与预算：

- 同一 `anchorId` 重复记录且 `verdict` 相同：忽略。
- `verdict` 冲突：按 `reject > defer > accept` 收敛，并累加 `summary.conflicts`。
- 聚合始终基于**完整内存日志**。默认上限 `MAX_DECISIONS = 10000`；超过上限时 `suppressed = max(0, entries.length - maxDecisions)`、`truncated = suppressed > 0`，
  但只截断序列化的 `decisions`，`summary.accept / reject / defer` 仍是完整计数。
- `hash` 绑定 `schemaVersion`、`summary`、排序后的序列化裁决与调用方传入的 binding；`summary` 与 `full` 得到相同 `hash`。binding：
  - `rebuildBundle`：`{ inputHash, sourceType, resolvedSourceType, stopReason, converged }`；
  - `restoreProgram`：`{ inputHash, outputHash, configHash, environmentHash }` （未执行封闭运行时验证时后两项可能缺失）。
- 相同输入与配置重复运行必须得到相同 `anchorId` 与 `hash`；三次运行一致是验收条件。
- `restoreProgram` 的结果以**非枚举** `decisionLog` 暴露同一份内存日志（不改变 `Object.keys` / JSON 形状），供 clean 的回退路径按最终输出重新绑定。

**clean / revert 绑定策略**：`cleanBundle` 的正常路径沿用 restore 的 binding； lint 失败与沙箱 revert / failure 路径由 `packages/restore/src/clean.ts` 的 `rebindAdjudication()` 保留 `decisions`，并把 `adjudication.hash` 重新绑定到最终 `inputHash` / `outputHash`（以及可用的 runtime `configHash` / `environmentHash`）。因此
裁决在 revert 后仍然存在，hash 可由最终审计字段重新计算；比较时不要继续
使用被丢弃候选的 `outputHash`。沙箱前导尚未运行 restore 的失败路径没有
裁决来源，不输出 `audit.adjudication`。

`verdict` 的语义：

- `accept`：该 `anchorId` 对应的变换被接受。
- `reject`：该 `anchorId` 对应的变换被**局部拒绝**，不是整个候选 / 程序被拒绝。
  全局结果仍只由 `audit.status` 与 `audit.rejection` 决定；`status: "verified"` 的
  程序可以合法携带 reject（例如 deadBindings 拒绝删除 `program-scope` 绑定）。 `summary.reject > 0` **不是**失败信号。
- `defer`：尚未裁决（例如 reduction 候选没有产生新程序），既不是接受也不是拒绝，
  不参与 fail-closed 判定。

`check` / `code` 约定：`check` 是**守卫族**，`code` 是**具体拒绝码**。 `accept` 的 `code` 为 `null`；拒绝时 `code` 必须精确到触发条件，不能用 `check` 代替。常见守卫族：

| `check`（守卫族） | 典型 `code` |
| --- | --- |
| `effect-none` | accept 为 `null`；reject 为 `effectful-initializer` |
| `unreferenced-binding-pure-init` / `constant-test` | `null`（accept） |
| `single-reaching-definition` / `op-facts` | accept 为 `null`；reject 为 `scalar-arguments-alias`、`scalar-closure-write`、`scalar-<fact-reason>`、`scalar-replacement-budget` |
| `representability` | `scalar-unrepresentable` |
| `dynamic-scope` | `scalar-dynamic-scope`、`with-statement`、`direct-eval` |
| `directive-prologue` | `directive-prologue`、`directive-promotion`、`directive-branch`、`scalar-string-literal` |
| `completion-value` | `completion-value` |
| `hoisting` | `hoisted-binding-in-branch`、`declaration-branch`、`program-scope`、`annex-b-function`、`for-head-binding` |
| `observable-write` | `observable-write`、`class-declaration`、`destructuring-declaration`、`scalar-global-alias` |
| `equivalence` | accept 为 `null`；reject 为 `different` / `unstable` / `inconclusive` / `error` |
| `apply` | `error`（reduction 应用失败）；无变化的 defer 为 `null` |
| `fuzz-differential` | `behavior-mismatch` |

裁决只记录纯数据：不得写入 AST 节点、`NodePath`、函数或带原型的对象。

## 4. 验收标准

1. `createClosedRuntime()` 两次执行同一程序（含 `Math.random` / `Date.now` / `performance.now`）得到相同指纹。
2. 不同 seed 至少能改变依赖随机数的程序指纹（证明 seed 真正生效）。
3. `replayProgram(code, { replays: 3 })` 三次指纹完全一致。
4. `verifyEquivalence("1 + 1", "2").status === "equivalent"`； `verifyEquivalence("1", "2").status === "different"`；
   抛错程序按 `name + message` 比较，原始值抛出保留类型
   （`throw 42` ≠ `throw new Error("42")`）。
5. `restoreProgram()` 对含死代码的输入返回 `status: "verified"`， `equivalence.status === "equivalent"`，且 `code` 已改变。
6. 任一静态契约失败、重放不稳定或行为不同，`strict`（默认）下返回原始
   输入并标记 `reverted`。
7. `--restore` CLI 写出还原结果与审计；失败时退出码 1 且不写输出。
8. 全量 `vitest` 与 `pnpm vv` 保持绿色。
9. 执行后状态可观察：`globalThis.foo` 或 `localStorage` 的差异必须判 `different`；快照不可用不得判 `equivalent`。
10. 同步执行后的 Promise 微任务与 delay=0 定时器日志必须参与比较。
11. 结果/日志/状态被截断时必须判 `inconclusive`，`strict` 下回退输入。
12. `restoreProgram({ runtime: "vm" })` 必须拒绝；ES module 输入必须显式
    回退（`module-source-not-executable`）。
13. 原始值抛出保留类型，异常 `code` 参与比较；超时标志不可由 guest `throw new InternalError("interrupted")` 伪造。
14. `rebuildBundle()` 默认输出 `audit.adjudication.summary`，且 `summary.total === accept + reject + defer`；`adjudication: "off"` 不输出该键； `full` 额外输出按 `anchorId` 字典序排序的 `decisions`。
15. 同一输入与配置重复运行三次得到相同 `audit.adjudication.hash`；`summary` 与 `full` 的 `hash` 相同；改变 binding 中任一已绑定哈希必须改变 `hash`。
16. 局部 `reject` 不改变全局结论：`summary.reject > 0` 且 `audit.rejection === null` 时 `status === "verified"`；只有 `status` / `rejection` 决定是否回退输入。

## 5. 失败语义

| 情况 | strict=true | strict=false |
| --- | --- | --- |
| 重建契约失败 | `reverted`，返回输入 | `unverified`，返回候选输出 |
| 闭环境行为不同 | `reverted`，返回输入 | `unverified`，返回候选输出 |
| 重放不稳定 | `reverted`，返回输入 | `unverified`，返回候选输出 |
| 观测被截断 | `reverted`，返回输入 | `unverified`，返回候选输出 |
| 未要求验证 | `unverified`（`verification-skipped`） | `unverified` |
| 输入无法解析 | `reverted`，返回输入 | `reverted`，返回输入 |
| ES module 源码 | `reverted`，返回输入 | `unverified`，返回候选输出 |
| 无候选变化 | `verified`（`no-change-identity`） | 同左 |

## 6. 验证驱动激进重建（`reduce`）

`restoreProgram(code, { reduce: true })` / `clean --reduce` 在重建之后追加一个 **封闭运行时验证驱动**的删除 / 桩化阶段。它是 opt-in 的，且只存在于 `restore` / `clean`；`rebuildBundle()` 明确拒绝 `reduce`，仍然从不执行输入。

### R5.1 候选生成

确定性候选（按预计收益降序、源码位置升序）：

- 无引用、无写入的 `VariableDeclarator` 删除；
- 函数体桩化（保留函数名 / 参数长度，移除 body）；
- 大数组 / 对象初始化器桩化为 `[]` / `{}`；
- 被覆盖的原始字面量初始化器移除（`var x = "..."` → `var x`）；
- 顶层 IIFE 表达式语句移除（替换为 `EmptyStatement`）；
- 无参/带参 IIFE 解包为 `BlockStatement`：参数物化为块级 `let`；顶层 `var` 转为块级 `let`（嵌套 `var` 仍拒绝，因为提升目标不同）；始终拒绝 function / class / `this` / `arguments` / `eval` / `await` / `yield` / `break` / `continue` / directive；
- 简单单 `return` 调用内联（复用 `inlineSimpleFunctions` 的受限内联）；
- 单 `return` 的无参/字面量实参 IIFE 调用内联为返回表达式（含箭头表达式体）；语句位置的尾部 `return E` 转为 `E;` 后解包（调用返回值本来就被丢弃，`E` 的求值副作用保留）；
- 多语句 IIFE 初始化器/赋值提升为 `var|let target; { params; body; target = E; }`；没有 return 的赋值提升写 `target = void 0`；
- `if (identifier) target = value` 赋值解包为直接赋值。

若输入（或其重建候选）出现直接 `eval` / `with`，整个阶段 fail closed：`audit.reduction = { status: "skipped", reason: "direct-eval" | "with-statement" }`，不生成任何候选。动态名称解析下，删除 / 桩化无法仅由封闭运行时重放观察证明等价。

删除 / 改写范围覆盖原型写入、accessor 实际求值、环境对象内部非枚举状态等**仍不能由封闭运行时完整证明**的写入的候选被**保守静态拒绝**：原型命名空间写入（`X.prototype.m = …`、`Object.defineProperty(X.prototype, …)`、内建构造器的原型别名与内建原型实参调用）、非枚举 / accessor 描述符（`Object.defineProperty` 缺省 `enumerable: false`、`get` / `set`、`defineProperties` 描述符表、`__defineGetter__` / `__defineSetter__`）、`__proto__` 赋值（普通对象与对象字面量）以及 `Object.setPrototypeOf` / `Reflect.setPrototypeOf` 原型链替换。结果图与新全局的自有非枚举属性 / 描述符标志已由 P3-B 观测，但这里保留静态拒绝作为额外保守层，不把运行时观测当作唯一证据。判定沿**静态可解析的调用边**做传递闭包：函数声明、函数值绑定与未重绑定别名（`var alias = install`、`var fn = helpers.install`）、IIFE、`new` / 可选调用 / 标签模板，以及对象字面量的静态方法调用（`obj.method()`）；候选范围调用的函数（含跨层调用）体内含上述写入时同样静态拒绝。静态可确定的 accessor（`Object.defineProperty` / `defineProperties`、`__defineSetter__` / `__defineGetter__`、对象字面量 `get` / `set` 方法）按属性访问解析到对应函数：setter 体内的隐藏写入使赋值、复合赋值、更新表达式、for-in/of 目标、解构赋值、对象展开及 `Object.assign` / `Reflect.set` 等写入点，getter 体内的隐藏写入使读取、解构 / 展开及 `Object.values` / `Object.entries` / `JSON.stringify` 等读取点同样不可删除。目标对象、描述符与 accessor 函数支持未重绑定的静态别名；`delete` 不触发 getter / setter。无法静态解析的成员调用、参数传递、回调与动态代码等边只由重放接受，并记入 `unresolved-hidden-effect-edge`；重放不能证明这些隐藏通道未被改写。指纹观测完成值、异常、日志、全局自有字符串 / 符号键（含非枚举与描述符标志）、受监控的环境描述符、存储 / 位置状态与定时器。静态拒绝计入 `audit.staticRefused`，不进入重放预算。该计数按每轮候选收集各计一次：同一源码构造在后续轮次重新生成时会再次计入，因为跨轮候选没有稳定的源码偏移身份；它是拒绝事件数，不是去重后的候选数。

### R5.2 接受条件

每个候选与**原始输入**在 quickjs 封闭运行时中比较：

- `replays >= 2`；
- 只有 `equivalent` 才接受；
- `different` / `unstable` / `inconclusive` / 执行异常一律拒绝；
- 预算按候选数 / 轮次计（不是墙钟），同样输入 + 选项得到确定输出；
- 验证的源码长度上限按输入尺寸放大，并保留下限（见 `packages/restore/src/verified-reduction.ts` 的 `verificationOptions()`），避免环境 prelude 或大 bundle 被裁剪成假等价。

接受后重新收集候选（引用关系已变），直到预算耗尽或不再有收益。

### R5.3 审计与失败语义

`audit.reduction` 记录：

```json
{
  "status": "verified | unchanged | skipped | failed",
  "rounds": 7,
  "candidatesTried": 8,
  "accepted": 6,
  "rejected": 2,
  "staticRefused": 1,
  "limitations": ["replay-only-stub-reachability"],
  "converged": true,
  "stopReason": "fixed-point",
  "reduction": { "maxCandidates": 48, "maxAccepted": 16, "maxRounds": 8 },
  "attempts": [
    {
      "kind": "stub-function-body",
      "label": "_0x2c4c",
      "status": "rejected",
      "reason": "different"
    }
  ]
}
```

最终仍走 `restoreProgram` 的原始输入 × 最终输出等价验证；任何一步失败都按 strict 语义回退。`guarantees` 在至少接受一个候选时追加 `verified-reduction`。

`converged` 只在 `stopReason === "fixed-point"`（本轮没有任何可接受候选）时为 `true`；`round-budget` / `candidate-budget` / `accepted-budget` 表示预算耗尽，审计不再声称收敛。动态作用域 skip 时 `stopReason` 为 `dynamic-scope`。

`limitations` 披露无法由静态证明消除的不确定性：接受至少一个未证明不可达的 `stub-function-body` 时加入 `replay-only-stub-reachability`；程序存在隐藏写入函数、且被接受的不可观测敏感候选范围内含静态不可解析调用时加入 `unresolved-hidden-effect-edge`；动态作用域 skip 时为 `["dynamic-scope"]`。这些值同时合并进 `restoreProgram()` 顶层 `audit.limitations`。

### R5.4 验收样本

- `sample/sojson.v7.js` + `--clean --sandbox --reduce --compact`： 101,730 bytes → 82 bytes，`equivalence.status === "equivalent"`；
- 行为改变的函数体桩化（例如 `used()` 的结果被观察）必须 `status: "rejected", reason: "different"`；
- 同一输入重复运行得到相同输出与相同 accepted 计数；对输出再次运行不再变化。

## 7. 明确不保证

- 不保证与真实浏览器逐字节一致；只证明在指定封闭运行时与配置下行为相同。
- 源码文本自省（`Function.prototype.toString` / 栈行列号）不可证； `rebuild.audit.limitations` 始终包含 `source-text-not-preserved`。
- 未实现的 Web 平台能力、未知宿主检测不在等价性范围内。
- ES module 源码不能在脚本式封闭运行时中执行；`restoreProgram` 会以 `module-source-not-executable` 回退（严格模式），需要模块级变换时使用 `rebuildBundle` / `--rebuild`。
- 闭环境验证只执行输入；不可信样本仍依赖 quickjs-wasi 的隔离边界。
