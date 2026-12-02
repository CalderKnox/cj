# SDD：封闭运行时 + 等价变换的代码还原工具（`src/restore`）

本文件是 `src/restore/` 的规格（spec-first）。实现与测试必须逐条对应
§4 的验收标准；任何未满足项只能以 `unverified` / `reverted` 显式暴露，
不能静默通过。

## 1. 目标

把 `src/transformer/` 升维为 `src/restore/`：它不只包含语法变换，还包含
**分析（analysis）**、**建模（model）**，并编排 `src/engine/` 的
**封闭运行时（runtime）** 与 **等价性验证（equivalence）**。

对外能力：

```js
restoreProgram(code, options) -> {
  code,          // 还原后的代码；失败时原样返回输入
  changed,
  audit: {
    status: "verified" | "reverted" | "unverified",
    equivalence: { status: "equivalent" | "different" | "unstable" | "skipped" },
    runtime: { runtime: "quickjs", profile, seed, configHash, environmentHash } | null, // null ⇔ verify:false
    rebuild: { ... },   // 无副作用重建审计
    guarantees: [...],
  },
}
```

## 2. 分层架构

| 层         | 目录                                                                                        | 职责                                                  |
| ---------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| 分析       | `src/restore/analysis/`                                                                     | 效果分类、纯度、动态作用域（`src/utils/globals.js`）  |
| 建模       | `src/restore/model/`                                                                        | 结构契约（directives/module/binding）、变换统计与拒绝 |
| 等价变换   | `src/restore/transformer/{expression,statement,declaration,control-flow,inline,reference}/` | 既有安全 pass + `rebuild.js` 固定点结构变换           |
| 封闭运行时 | `src/engine/closed.js`                                                                      | 封装 sandbox：quickjs 默认、固定 seed/时间/时钟       |
| 等价验证   | `src/engine/equivalence.js`                                                                 | 闭环境差分、重复重放、指纹比较                        |
| 编排       | `src/restore/restore.js`                                                                    | 重建 → 验证 → fail-closed 审计                        |

`src/utils/` 保持为共享工具层；`src/engine/` 是运行时实现（含封闭运行时与
等价验证），`restore` 只通过其公开 API 使用。

## 3. 需求

### R1 封闭运行时

- 默认 `runtime: "quickjs"`（quickjs-wasi，WASM 强隔离）；
  `restoreProgram` 拒绝 `runtime: "vm"`，因为 vm 不是安全边界。
- 固定 `seed`，从而固定 `Math.random` 与 `crypto` 熵流；拒绝
  `overrides.random.deterministic = false`。
- 固定虚拟时钟：`Date.now` / `performance.now` 由同一 `clock.startEpochMs` 与
  `performanceOriginMs` 决定；同步执行期间不前进。
- 相同 `profile + seed + limits + clock` 必须产生相同
  `configHash` / `environmentHash`，且同一程序的重放指纹一致。
- 不注入网络、文件、process、真实定时器。

### R2 等价变换

- 结构删除只允许三类有守卫的场景：函数体内无可观测效果的表达式语句 /
  空语句（MECE `none`）、常量死分支（被删分支不含 `var` / 函数提升绑定）、
  零引用且初始化器无副作用的局部绑定。它们删除的**语句类别**可能是
  `control` / `bind`，但删除的**可观测效果**必须为零，并由守卫 + 定律证明。
- 其他类别（`read` / `call` / `write` / `async` / `meta` / `module`）永不
  重排、删除或复制。
- 出现直接 `eval` / `with` 时关闭全部结构变换。
- 所有删除都必须带守卫与证明记录（`proofs`），失败即回退。

### R3 行为相同

在封闭运行时中，对原程序与还原程序分别执行 `replays` 次（默认 2），比较：

- 完成值（保留 `undefined` / `NaN` / `-0` / Infinity / bigint / Date / RegExp /
  Map / Set 的内容与迭代顺序 / typed array）；循环引用会被序列化器标记为
  truncated，从而判 `inconclusive`，而不是“已证明相同”；
- 异常 `name + message + code`（**不包含** `stack` 行列号，属于
  `source-text-not-preserved` 的已声明限制）；原始值抛出保留类型
  （`throw 42` ≠ `throw new Error("42")`）；
- `console` 日志顺序与内容（预览截断或 `droppedLogs > 0` → `inconclusive`）；
- 超时与截断标志；
- 执行后状态：新增全局属性、localStorage / sessionStorage、
  `location.href`、`document.cookie`、`window.name`；
- 同步执行后的 Promise 微任务（bounded by `settleMicrotasks`）；
- 有界虚拟时钟排空：从当前虚拟时钟起 `limits.maxTimerHorizonMs`（默认
  1000ms）窗口内的 `setTimeout` / `setInterval` / `requestAnimationFrame` /
  `requestIdleCallback` 到期回调。实现跳过休眠区间，直接推进到下一个到期
  时刻；总回调数受 `limits.maxTimerCallbacks`（默认 10000）约束，宿主排空
  轮次受 `limits.maxTimerDrainRounds`（默认 16）约束。这三个 limits 与
  `timeoutMs` 等一起进入 `configHash`，两侧必须一致。

判定：任一侧观测被截断或配置不一致 → `inconclusive`；任一侧重放不稳定 →
`unstable`；两侧稳定且指纹相同 → `equivalent`；否则 `different`。
`inconclusive` 在 `strict` 下按失败处理，不默认为等价。`replays >= 2` 才
声明 `replay-stability` 保证；`replays = 1` 仍可比较但不会检测稳定性。

明确不观测：超出上述窗口或回调预算仍未结算的 timeout / interval / frame /
idle callback，以及自调度超过预算的队列。它们会进入快照或排空结果并被标记
为 `truncated`，因此等价判定为 `inconclusive`，而不是把未观测的行为静默判
为等价。窗口内成功执行的回调，其日志、异常与状态修改会参与指纹比较。函数
体/闭包内容、accessor 实际返回值、
非枚举属性、原型/构造器身份、数组空洞（guest 序列化会折叠）、环境对象
内部状态、栈帧、非 Error 抛出对象的深层内容、symbol 身份、guest
序列化标签伪造同样进入 `audit.limitations` 与 `equivalence.observable`，
不能被解释为“已证明相同”。

### R4 证据

- 审计绑定 `inputHash` / `outputHash` / `runtime.configHash` /
  `runtime.environmentHash` / `seed`。
- 形式化证明与对抗矩阵由 `tests/rebuild/formal.test.js` 与
  `tests/rebuild/adversarial.test.js` 覆盖，审计的 `rebuild.audit.proofs`
  记录对应定律（L1a/L1b/L2a/L2b/L3）。
- V&V `validate/rebuild` lane 继续把重建证据纳入仓库级证据链；新增
  `validate/restore` 验证闭环境等价与重放稳定性。

## 4. 验收标准

1. `createClosedRuntime()` 两次执行同一程序（含 `Math.random` /
   `Date.now` / `performance.now`）得到相同指纹。
2. 不同 seed 至少能改变依赖随机数的程序指纹（证明 seed 真正生效）。
3. `replayProgram(code, { replays: 3 })` 三次指纹完全一致。
4. `verifyEquivalence("1 + 1", "2").status === "equivalent"`；
   `verifyEquivalence("1", "2").status === "different"`；
   抛错程序按 `name + message` 比较，原始值抛出保留类型
   （`throw 42` ≠ `throw new Error("42")`）。
5. `restoreProgram()` 对含死代码的输入返回 `status: "verified"`，
   `equivalence.status === "equivalent"`，且 `code` 已改变。
6. 任一静态契约失败、重放不稳定或行为不同，`strict`（默认）下返回原始
   输入并标记 `reverted`。
7. `--restore` CLI 写出还原结果与审计；失败时退出码 1 且不写输出。
8. 全量 `vitest` 与 `pnpm vv` 保持绿色。
9. 执行后状态可观察：`globalThis.foo` 或 `localStorage` 的差异必须判
   `different`；快照不可用不得判 `equivalent`。
10. 同步执行后的 Promise 微任务与 delay=0 定时器日志必须参与比较。
11. 结果/日志/状态被截断时必须判 `inconclusive`，`strict` 下回退输入。
12. `restoreProgram({ runtime: "vm" })` 必须拒绝；ES module 输入必须显式
    回退（`module-source-not-executable`）。
13. 原始值抛出保留类型，异常 `code` 参与比较；超时标志不可由 guest
    `throw new InternalError("interrupted")` 伪造。

## 5. 失败语义

| 情况           | strict=true                            | strict=false               |
| -------------- | -------------------------------------- | -------------------------- |
| 重建契约失败   | `reverted`，返回输入                   | `unverified`，返回候选输出 |
| 闭环境行为不同 | `reverted`，返回输入                   | `unverified`，返回候选输出 |
| 重放不稳定     | `reverted`，返回输入                   | `unverified`，返回候选输出 |
| 观测被截断     | `reverted`，返回输入                   | `unverified`，返回候选输出 |
| 未要求验证     | `unverified`（`verification-skipped`） | `unverified`               |
| 输入无法解析   | `reverted`，返回输入                   | `reverted`，返回输入       |
| ES module 源码 | `reverted`，返回输入                   | `unverified`，返回候选输出 |
| 无候选变化     | `verified`（`no-change-identity`）     | 同左                       |

## 6. 明确不保证

- 不保证与真实浏览器逐字节一致；只证明在指定封闭运行时与配置下行为相同。
- 源码文本自省（`Function.prototype.toString` / 栈行列号）不可证；
  `rebuild.audit.limitations` 始终包含 `source-text-not-preserved`。
- 未实现的 Web 平台能力、未知宿主检测不在等价性范围内。
- ES module 源码不能在脚本式封闭运行时中执行；`restoreProgram` 会以
  `module-source-not-executable` 回退（严格模式），需要模块级变换时使用
  `rebuildBundle` / `--rebuild`。
- 闭环境验证只执行输入；不可信样本仍依赖 quickjs-wasi 的隔离边界。
