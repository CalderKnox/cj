# SDD：封闭运行时 + 等价变换的代码还原工具（`src/restore`）

本文件是 `src/restore/` 的规格（spec-first）。实现与测试必须逐条对应 §4 的验收标准；任何未满足项只能以 `unverified` / `reverted` 显式暴露，
不能静默通过。

## 1. 目标

把 `src/transformer/` 升维为 `src/restore/`：它不只包含语法变换，还包含 **分析（analysis）**、**建模（model）**，并编排 `src/engine/` 的 **封闭运行时（runtime）** 与 **等价性验证（equivalence）**。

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
| 分析 | `src/insights/` | 效果分类、纯度、动态作用域（`src/utils/globals.js`） |
| 建模 | `src/restore/model/` | 结构契约（directives/module/binding）、变换统计与拒绝 |
| 等价变换 | `src/restore/transformer/{expression,statement,declaration,control-flow,inline,reference}/` | 既有安全 pass + `rebuild.js` 固定点结构变换 |
| 封闭运行时 | `src/engine/closed.js` | 封装 sandbox：quickjs 默认、固定 seed/时间/时钟 |
| 等价验证 | `src/engine/equivalence.js` | 闭环境差分、重复重放、指纹比较 |
| 编排 | `src/restore/restore.js` | 重建 → 验证 → fail-closed 审计 |

`src/utils/` 保持为共享工具层；`src/engine/` 是运行时实现（含封闭运行时与
等价验证），`restore` 只通过其公开 API 使用。

沙箱路径（`--sandbox` / sample 预处理）还会把封闭纯表达式交给 QuickJS 求值
并回填原始值；`dynamicConstants`（默认开）进一步允许表达式里的自由标识符
参与求值，前提是混合分析在当前快照证明其为可字面量化原始常量（唯一到达
定义 + 抽象解释同一常量 + 符号可达且无分支分歧）。常量以全新临时名声明后
与表达式一起执行，避免保留字、遮蔽与 `__cj_*` 冲突；顶层 `var` / hoisted 读取额外拒绝全局对象成员写别名，非原始值 / `NaN` / `Infinity` / `-0` 拒绝。
该能力只接收沙箱执行器，`rebuildBundle()` 从不执行输入，传入 `dynamicEval` 或 `dynamicConstants` 会直接抛错。所有流水线共用 `src/shared/fixpoint.js` 的状态相等固定点（振荡 / `maxRounds` 显式停止）。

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

- 完成值（保留 `undefined` / `NaN` / `-0` / Infinity / bigint / Date / RegExp / Map / Set 的内容与迭代顺序 / typed array）；循环引用会被序列化器标记为 truncated，从而判 `inconclusive`，而不是“已证明相同”；
- 异常 `name + message + code`（**不包含** `stack` 行列号，属于 `source-text-not-preserved` 的已声明限制）；原始值抛出保留类型
  （`throw 42` ≠ `throw new Error("42")`）；
- `console` 日志顺序与内容（预览截断或 `droppedLogs > 0` → `inconclusive`）；
- 超时与截断标志；
- 执行后状态：新增全局属性、localStorage / sessionStorage、 `location.href`、`document.cookie`、`window.name`；
- 同步执行后的 Promise 微任务（bounded by `settleMicrotasks`）；
- 有界虚拟时钟排空：从当前虚拟时钟起 `limits.maxTimerHorizonMs`（引擎默认 1000ms；CLI 的 `--restore` / `--clean` 默认 600000，`--timer-horizon <ms>` 可覆盖）窗口内的 `setTimeout` / `setInterval` / `requestAnimationFrame` / `requestIdleCallback` 到期回调。实现跳过休眠区间，直接推进到下一个到期
  时刻；总回调数受 `limits.maxTimerCallbacks`（默认 10000）约束，宿主排空
  轮次受 `limits.maxTimerDrainRounds`（默认 16）约束。这三个 limits 与 `timeoutMs` 等一起进入 `configHash`，两侧必须一致。

判定：任一侧观测被截断或配置不一致 → `inconclusive`；任一侧重放不稳定 → `unstable`；两侧稳定且指纹相同 → `equivalent`；否则 `different`。 `inconclusive` 在 `strict` 下按失败处理，不默认为等价。`replays >= 2` 才
声明 `replay-stability` 保证；`replays = 1` 仍可比较但不会检测稳定性。

明确不观测：超出上述窗口或回调预算仍未结算的 timeout / interval / frame / idle callback，以及自调度超过预算的队列。它们会进入快照或排空结果并被标记
为 `truncated`，因此等价判定为 `inconclusive`，而不是把未观测的行为静默判
为等价。窗口内成功执行的回调，其日志、异常与状态修改会参与指纹比较。函数
体/闭包内容、accessor 实际返回值、
非枚举属性、原型/构造器身份、数组空洞（guest 序列化会折叠）、环境对象
内部状态、栈帧、非 Error 抛出对象的深层内容、symbol 身份、guest 序列化标签伪造同样进入 `audit.limitations` 与 `equivalence.observable`，
不能被解释为“已证明相同”。

### R4 证据

- 审计绑定 `inputHash` / `outputHash` / `runtime.configHash` / `runtime.environmentHash` / `seed`。
- 形式化证明与对抗矩阵由 `tests/rebuild/formal.test.js` 与 `tests/rebuild/adversarial.test.js` 覆盖，审计的 `rebuild.audit.proofs` 记录对应定律（L1a/L1b/L2a/L2b/L3）。
- V&V `validate/rebuild` lane 继续把重建证据纳入仓库级证据链；新增 `validate/restore` 验证闭环境等价与重放稳定性。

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

删除 / 改写范围覆盖**封闭运行时指纹看不到的写入**的候选被**静态拒绝**：原型命名空间写入（`X.prototype.m = …`、`Object.defineProperty(X.prototype, …)`、内建构造器的原型别名与内建原型实参调用）、非枚举或 accessor 描述符（`Object.defineProperty` 缺省 `enumerable: false`、`get` / `set`、`defineProperties` 描述符表、`__defineGetter__` / `__defineSetter__`）、`__proto__` 赋值（普通对象与对象字面量）以及 `Object.setPrototypeOf` / `Reflect.setPrototypeOf` 原型链替换。判定沿**静态可解析的调用边**做传递闭包：函数声明、函数值绑定与未重绑定别名（`var alias = install`、`var fn = helpers.install`）、IIFE、`new` / 可选调用 / 标签模板，以及对象字面量的静态方法调用（`obj.method()`）；候选范围调用的函数（含跨层调用）体内含上述写入时同样静态拒绝。静态可确定的 accessor（`Object.defineProperty` / `defineProperties`、`__defineSetter__` / `__defineGetter__`、对象字面量 `get` / `set` 方法）按属性访问解析到对应函数：setter 体内的隐藏写入使赋值、复合赋值、更新表达式、for-in/of 目标、解构赋值、对象展开及 `Object.assign` / `Reflect.set` 等写入点，getter 体内的隐藏写入使读取、解构 / 展开及 `Object.values` / `Object.entries` / `JSON.stringify` 等读取点同样不可删除。目标对象、描述符与 accessor 函数支持未重绑定的静态别名；`delete` 不触发 getter / setter。无法静态解析的成员调用、参数传递、回调与动态代码等边只由重放接受，并记入 `unresolved-hidden-effect-edge`；重放不能证明这些隐藏通道未被改写。指纹观测完成值、异常、日志、全局自有字符串 / 符号键、受监控的环境描述符、存储 / 位置状态与定时器。静态拒绝计入 `audit.staticRefused`，不进入重放预算。该计数按每轮候选收集各计一次：同一源码构造在后续轮次重新生成时会再次计入，因为跨轮候选没有稳定的源码偏移身份；它是拒绝事件数，不是去重后的候选数。

### R5.2 接受条件

每个候选与**原始输入**在 quickjs 封闭运行时中比较：

- `replays >= 2`；
- 只有 `equivalent` 才接受；
- `different` / `unstable` / `inconclusive` / 执行异常一律拒绝；
- 预算按候选数 / 轮次计（不是墙钟），同样输入 + 选项得到确定输出；
- 验证时限按输入尺寸放大，并保留引擎默认下限（`maxSourceLength` 不低于 100,000，`maxStringLength` 默认 2,000,000），避免环境 prelude 或大 bundle 被裁剪成假等价。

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
