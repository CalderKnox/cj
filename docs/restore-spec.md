# SDD：封闭运行时 + 等价变换的代码还原工具（`packages/restore/src`）

**`restore` 用封闭重放检查静态重建的候选。先看审计状态，再核对输入、环境与观测面；严格模式下，证据不充分就保留原始输入。降级 / 截断 / 带 limitation 的 reduction 状态一律为 `unverified`；`restoreProgram` 在非完整路径回退原输入或移除 `verified-reduction` 保证；顶层审计始终暴露 `state` / `complete` / `verified`。**

```text
交付目标：用封闭重放验证静态重建候选，证据不充分就保留原始输入
│
├── 1. 分层边界  分析 / 建模 / 等价变换 + 封闭运行时与等价验证的分层编排
├── 2. 等价证明  固定 seed / 虚拟时钟 / 有界事件面上的多次重放与差分比较
└── 3. 失败语义  strict 下回退输入；降级 / 截断 / limitation 一律 unverified，非完整路径移除 verified-reduction
```

本文件是 `packages/restore/src` 的规格（spec-first）。实现与测试必须逐条对应 §4 的验收标准；任何未满足项只能以 `unverified` / `reverted` 显式暴露，
不能静默通过。

## 1. 目标

把 `src/transformer` 升维为 `packages/restore/src`：它不只包含语法变换，还包含 **分析（analysis）**、**建模（model）**，并编排 `packages/engine/src` 的 **封闭运行时（runtime）** 与 **等价性验证（equivalence）**。

对外能力：`restoreProgram(code, options)` 返回 `{ code, changed, audit }`（`guarantees` 是 `audit` 的字段）；`strict`（默认）下失败时原样返回输入，字段类型以 `packages/restore/src/restore.ts` 的 `RestoreOptions` 与返回值为准。

## 2. 分层架构

| 层 | 目录 | 职责 |
| --- | --- | --- |
| 分析 | `packages/analysis/src` | 效果分类、纯度、动态作用域（`packages/core/src/utils/globals.ts`） |
| 建模 | `packages/restore/src/model` | 结构契约（directives/module/binding）、变换统计与拒绝 |
| 等价变换 | `packages/restore/src/transformer/{expression,statement,declaration,control-flow,inline,reference,syntax,bundler,async,class,typescript}/` | 既有安全 pass + `packages/restore/src/rebuild.ts` 固定点结构变换 |
| 封闭运行时 | `packages/engine/src/closed.ts` | 封装 sandbox：quickjs 默认、固定 seed/时间/时钟 |
| 等价验证 | `packages/engine/src/equivalence.ts` | 闭环境差分、重复重放、指纹比较 |
| 编排 | `packages/restore/src/restore.ts` | 重建 → 验证 → fail-closed 审计 |

`packages/core/src/utils` 保持为共享工具层；`packages/engine/src` 是运行时实现（含封闭运行时与
等价验证），`restore` 只通过其公开 API 使用。

通用图遍历与立即支配者求解位于 `packages/core/src/shared/`，分析 / restore 只提供 CFG、调用图或支配树所需的节点、边与预算语义。`packages/restore/src/clean.ts` 的沙箱与非沙箱路径共用同一 restore 选项投影和输出 lint 门禁；沙箱路径额外使用自适应验证限额与 Stage A/B/C 证据。任一阶段失败仍统一回退原始输入。

快速路径的 `--sandbox` 还会把封闭纯表达式交给 QuickJS 求值
并回填原始值；`dynamicConstants`（默认开）进一步允许表达式里的自由标识符
参与求值，前提是混合分析在当前快照证明其为可字面量化原始常量（唯一到达
定义 + 抽象解释同一常量 + 符号可达且无分支分歧）。常量以全新临时名声明后
与表达式一起执行，避免保留字、遮蔽与 `__cj_*` 冲突；顶层 `var` / hoisted 读取额外拒绝全局对象成员写别名（含计算键写入内建全局及其简单本地别名），非原始值 / `NaN` / `Infinity` / `-0` 拒绝；原型 taint 下的对象 / 数组聚合强转、解构声明符绑定以及不可写 / 动态代码可写绑定同样保守拒绝。

`--clean --sandbox` 的预处理强制设置 `dynamicEval: false`，因此不执行上述两类求值。解码器和确定性前导仍可运行，预处理产生的变更须先与原始输入比较。

`rebuildBundle()` 从不执行输入，传入 `dynamicEval` 或 `dynamicConstants` 会直接抛错。所有流水线共用 `packages/core/src/shared/fixpoint.ts` 的状态相等固定点（振荡 / `maxRounds` 显式停止）。

并行精修批次（2026-12-20）：`packages/restore/src/model/contract-targets.ts` 沿绑定初始化器 / 赋值跟踪 `globalThis` / `window` / `self` / `global` 及 `globalThis.Object` / `Reflect` 成员链别名，经别名的间接 `eval`、`defineProperty` 与全局成员写入按失败关闭标记；async 恢复把动态计算键的对象成员、类成员与写入目标视为潜在 thenable 拒绝（静态已知 `Symbol` 键除外）；`packages/restore/src/reduction-observability.ts` 统一接受字符串 / 数字 / 无插值模板静态键与计算内建调用，隐藏 accessor 不再漏记；`packages/restore/src/clean.ts` 对 `dynamicConstants` 请求记录 `audit.clean.overrides`（非沙箱 `applied:false`，沙箱预处理 `applied:true`）。`settleMicrotasks` 作为 QuickJS 实际作业预算执行，超限只置 `settleTruncated`。

第三轮并行精修批次（2026-12-20）：解构声明 / 赋值按每个绑定派生来源（对象属性键、数组下标、默认值 / rest 与未知通配）而不是把整个初始化器当作绑定值，未解析解构来源保守按潜在全局接收者处理；契约安全跟踪别名感知 `eval` / `Function` 调用、`Reflect.get` / `getOwnPropertyDescriptor(s)` 反射读取（动态键或 `eval` / `Function` 记 `dynamicRead`，静态匹配记 `hostObserved`）与动态导出方法名（保守标记导出 / host observed）；`reduction-observability.ts` 对动态计算键成员访问解析接收者后按潜在 accessor 键进入闭包；async thenable 检测只豁免标准 well-known `Symbol` 属性与 `Symbol()` / `Symbol.for(...)` 计算键，任意 `Symbol.foo` 视为潜在 `then`。

恢复守卫补充（第六轮加固）：facts 对 issued / cached 事实及其 payload 冻结，源码失配保持粘性，非法预算回退默认；unmodeled-writes 收集解构赋值与循环声明 / 赋值目标；op-facts 隔离未绑定只读全局并基于私有快照查询。model / bundler 拒绝 prototype-name module id、dangling assignment targets、缺失 retained-binding metadata、webpack 非精确 cache-hit / 额外语句 / 隐藏 require binding / 嵌套表写；browserify 预收集模块边、拒绝 prototype id 与 stale apply；pure-data 克隆保留自有 `__proto__`、stats 快照不可变、fuzz 证据哈希含反例数。表达式核心：解构 getter / 迭代器副作用先失效捕获绑定，逻辑 / 复合 / TDZ 赋值按条件合并，RegExp 在动态代码 / with 下禁用，字符串方法预检分配上限，常量数组拒绝 async / generator / 解构 / 深嵌套与 host slice 异常，HTML entity 拒绝畸形 / surrogate，decodeStrings 保留模块解析说明符；表达式安全：重放依赖按声明顺序、const / 程序 deadline / arguments 逃逸 / 成员状态与锚点纯度检查，hybrid 短路径赋值拒绝并补齐 computed builtin / 投影 / own-property 守卫；inline 拒绝重复参数、解构根、默认参数 / 嵌套 TDZ、非原始标识符实参与非 call 方法值逃逸；控制流扫描所有分支声明、sum helper 参数遮蔽、脚本全局函数多调用、entry-vector 异常捕获与 directive 序言；类恢复拒绝严格保留名 / constructor 成员 / 动态解引用 / 程序级 eval-with 并解析反射别名；async 覆盖 Promise / microtask 全局与反射别名、动态 define、BigInt 根实参与脚本全局暴露；clean 校验 runtime / test hooks、绑定原始输入 / 输出哈希与最终 runtime、重算 guarantees / limitations、保留失败 prepare / module 拒绝证据、reduction 异常按 `reduction-failed` strict 回退；deobfuscate 转发 `onSandboxSources` 并报告真实非沙箱固定点；runtime-instrument 限制事件读取长度、识别模式写位置、保留非 JSON fuzz 值并纳入差分错误 / 异步 / 日志字段；output-lint 拒绝畸形报告与异常状态。

恢复守卫补充（第五轮加固）：解码沙箱候选在 eligibility / candidate collection / replay 边界统一拒绝存在动态代码（`eval` / `Function` / 间接 eval）、`with` 或原型 taint 的程序，Math 只能作为直接静态成员接收者出现（`var m = Math; m.random()` 拒绝），重放前导会污染 `Function.prototype.constructor` 并冻结标准构造器 / 原型与内建全局对象（`Object` / `Math` / `JSON` 等）以阻断动态键逃逸；`concat` / `flat` 投影在 `Array.prototype.constructor` / `@@species` 或数组索引原型 taint 下禁用，JSON 投影在数组索引原型 taint 下禁用，`readStaticPath` 数组下标读取要求 `Object.hasOwn`。字面量表在所有别名链上遇到原型 taint 静态成员读 / 动态键时整表拒绝，`isSafeTableReference` 遍历完整成员链并拒绝每层变更方法、标签模板、`.call` 与嵌套调用；`let` 合并初始化器递归检查一元表达式读取；类恢复新增嵌套函数重复参数（`duplicate-parameters`）与嵌套 `this`（`nested-this`）拒绝；async `queueMicrotask` 别名覆盖赋值 / 复合 / 传递 / 全局成员 / bind；ES6 全局别名风险在脚本作用域 `var` / `let` / hoisted 绑定可被间接 `eval` / `Function` 改写时拒绝（顶层 `const` 保留），只跳过被接受 `+` 链的叶子以保留嵌套模板；TS helper 原型污染守卫拆至 `helpers-prototype-guard.ts` 并覆盖别名 / 重赋值 / 解构 / 条件 / `.bind` 反射与 accessor sink；checksum 入口向量校验拆至 `entry-vector.ts`，拒绝非参数共享状态数组、重复状态参数与 slice / helper 全局 / 初始化 / 生成器风险；op-facts 将成员读视为 getter 能力，并在抽象值前检查 accessor 闭包写入证据（getter / setter 赋值与更新返回 `closure-write`）。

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

在封闭运行时中，对原程序与还原程序分别执行 `replays` 次（默认值由 `packages/engine/src/equivalence.ts` 的 `replayProgram()` 取 `packages/engine/src/closed.ts` 的 `DEFAULT_SEAL.replays`），比较：

- 完成值（保留 `undefined` / `NaN` / `-0` / Infinity / bigint / Date / RegExp / Map / Set 的内容与迭代顺序 / typed array / **数组空洞**——真实 hole 与显式 `undefined` 可区分；结果图的自有非枚举字符串 / 符号属性及其 `enumerable` / `writable` / `configurable` 标志也进入指纹）；循环引用会被序列化器标记为 truncated，从而判 `inconclusive`，而不是“已证明相同”；
- 异常 `name + message + code`（**不包含** `stack` 行列号，属于 `source-text-not-preserved` 的已声明限制）；原始值抛出保留类型
  （`throw 42` ≠ `throw new Error("42")`）；
- `console` 日志顺序与内容（预览截断或 `droppedLogs > 0` → `inconclusive`）；
- 超时与截断标志；
- 执行后状态：新增全局自有属性（含非枚举字符串 / 符号属性与描述符标志）、localStorage / sessionStorage、 `location.href`、`document.cookie`、`window.name`；
- 同步执行后的 Promise 微任务（bounded by `settleMicrotasks`；该值作为真实作业预算执行，超限标记 `settleTruncated` 而非超时 / 异步错误）；
- 有界虚拟时钟排空：从当前虚拟时钟起 `limits.maxTimerHorizonMs`（引擎默认见 `packages/engine/src/runtime/limits.ts` 的 `DEFAULT_LIMITS`；CLI 的 `--restore` / `--clean` 使用 `packages/cj/src/cli/adapters.ts` 的 `DEFAULT_TIMER_HORIZON_MS` 放大窗口，`--timer-horizon <ms>` 可覆盖）窗口内的 `setTimeout` / `setInterval` / `requestAnimationFrame` / `requestIdleCallback` 到期回调。实现跳过休眠区间，直接推进到下一个到期
  时刻；总回调数受 `limits.maxTimerCallbacks` 约束，宿主排空
  轮次受 `limits.maxTimerDrainRounds` 约束。这三个 limits 与 `timeoutMs` 等一起进入 `configHash`，两侧必须一致。

判定：任一侧观测被硬截断或配置不一致 → `inconclusive`（仅当两侧稳定且两侧均为 `asyncOnlyTruncated` 异步错误截断时，可按指纹相同判 `equivalent`、不同判 `different`）；任一侧重放不稳定 → `unstable`；两侧稳定且指纹相同 → `equivalent`；否则 `different`。 `inconclusive` 在 `strict` 下按失败处理，不默认为等价。`replays >= 2` 才
声明 `replay-stability` 保证；`replays = 1` 仍可比较但不会检测稳定性。

明确不观测：超出上述窗口或回调预算仍未结算的 timeout / interval / frame / idle callback，以及自调度超过预算的队列。它们会进入快照或排空结果并被标记
为 `truncated`，因此等价判定为 `inconclusive`，而不是把未观测的行为静默判
为等价。窗口内成功执行的回调，其日志、异常与状态修改会参与指纹比较。函数
体/闭包内容、accessor 实际返回值、 **环境对象内部的非枚举状态**、原型/构造器身份、栈帧、非 Error 抛出对象的深层内容、symbol 身份、guest 序列化标签伪造同样进入 `audit.limitations` 与 `equivalence.observable`，
不能被解释为“已证明相同”。结果图与新全局的自有非枚举属性及描述符标志**已经观测**，不在此列；数组空洞同样不在此列：guest 序列化保留真实 hole， `[ , 1 ]` 与 `[undefined, 1]` 在指纹中可区分。

### R4 证据

- 审计绑定 `inputHash` / `outputHash` / `runtime.configHash` / `runtime.environmentHash` / `seed`；clean 沙箱路径另附 `evidenceBinding`：`originalHash` / `prepareHash` / `outputHash` / `originalSourceHash` / `prepareSourceHash` / `finalSourceHash` 与 `dynamicSource`（请求 runtimeTrace / fuzz 时为 `"original"`，否则 `null`）。
- 形式化证明与对抗矩阵由 `packages/verification/src/rebuild/formal.test.ts` 与 `packages/verification/src/rebuild/adversarial.test.ts` 覆盖，审计的 `rebuild.audit.proofs[].laws` 记录对应定律标签（L1a/L1b/L2a/L2b/L3，由 `packages/restore/src/rebuild.ts` 的 `buildProofs()` 发出）。
- V&V `validate/rebuild` lane 继续把重建证据纳入仓库级证据链；新增 `validate/restore` 验证闭环境等价、重放稳定性与裁决证据。

恢复守卫补充（第七轮加固）：inline 通过 `packages/restore/src/transformer/inline/program-facts.ts` 在每次 Program 进入 / 退出重建动态作用域与全局成员写事实，拒绝直接 eval / Function / with 并消除跨 pass AST 缓存顺序依赖；statement / reduction 拒绝 for-head 词法声明外提、IIFE var→let 早读 TDZ、重复参数 / 参数名冲突与参数替换写目标；expression 补齐字面量一元异常、静态初始化 TDZ、延迟类字段捕获边界、脚本全局自写 / 右值折叠成员写证据、decoder mapped-arguments 静态索引守卫、函数源码强转、Error.stack、非新鲜本地别名成员写守卫与别名持久状态扩展；解码器保留本地 `arguments` 别名缓存与动态索引以兼容旋转表；class 拒绝 directive octal、反射 `Reflect.get` 方法 / 动态逃逸；async 拒绝非简单参数、动态 eval / Function、动态 define `then` 与全局反射读取；control-flow 拒绝 dropped-branch Annex B 函数声明；webpack 拒绝闭包捕获 wrapper 局部绑定；`packages/restore/src/transformer/expression/decoder-check-write-target.ts` 仅在参数由 `arguments` 赋值或所有调用点实参均为可证明的新鲜值时允许参数本地写入（顶层调用实参仍接受原始字面量；原始字面量仅在数组 / 对象字面量元素内视为新鲜，见第九轮），拒绝 spread 调用与重绑定，保留其他本地别名拒绝。

恢复守卫补充（第八轮加固）：`packages/restore/src/model/contract.ts` 以 Program 作用域收集 hoisted `var` / block function / import / class 声明种类，扩展 CJS `exports` / `module.exports` / `Object.defineProperty` / `Object.defineProperties` / `Reflect.set` / `Reflect.defineProperty` / `Object.assign` / `__defineGetter__` / `__defineSetter__` / 可选调用与导出表达式的别名检测，并失败关闭内部绑定导出、动态读、宿主观察与声明种类变化；`packages/restore/src/transformer/expression/{decoder-check-member,decoder-check-write-target,decoder-safety,static-initializer}.ts` 限制解码器可用的确定性内建成员（`Math` 仅允许 `abs` / `ceil` / `clz32` / `floor` / `fround` / `imul` / `max` / `min` / `round` / `sign` / `trunc`，拒绝超越函数与 `localeCompare` / `toLocale*` 等 locale 敏感成员）、区分容器来源与函数 / Error 来源、要求参数调用的新鲜实参、拒绝把 `this` 合并入静态初始化器，并保留合法 decoder 调用与静态 Error 字段。`packages/restore/src/clean.ts` 强制 `dynamicEval:false` 预处理、在原始 clean 输入上重新采集 runtimeTrace / fuzz 并写入 `evidenceBinding`（`originalHash` / `prepareHash` / `outputHash` / `originalSourceHash` / `prepareSourceHash` / `finalSourceHash` 与 `dynamicSource`）；`runtime-instrument.ts` 捕获脚本全局 `globalThis` 绑定、防止 guest 篡改探针、要求 `trusted` 才标记 `complete` 并披露 eval / Function / string timer / with 未插桩代码；`runtime-fuzz.ts` 在 trace 被篡改或不完整时标记 `CaseRecord.complete=false` 与结果 inconclusive；`output-lint.ts` 固定最小 spawn 环境、把环境 / 配置描述纳入 `outputLintConfigHash`，并按 code + severity + 规范化 message 匹配诊断；`packages/restore/src/model/decision.ts` 从 evidence 派生并归一化冲突的 evidence hash、合并同 verdict 实质细节并计入冲突，`reduction-observability.ts` 追踪赋值 / 返回 / 计算键对象字面量 accessor，`verified-reduction.ts` 在重放前拒绝带 `unresolvedHiddenCall` 的候选。

恢复守卫补充（第九轮加固）：`packages/restore/src/model/contract.ts` 抽出 `packages/restore/src/model/contract-targets.ts`，扩展可选成员全局目标与重赋值导出的别名解析；对全局对象上的 `Object.defineProperty` / `Object.defineProperties`（读取参数索引 1 的键）/ `Object.assign` / `Reflect.set` / `Reflect.defineProperty` / `__defineGetter__` / `__defineSetter__` 写入将引用的内部绑定标记为 `hostObserved`，且仅赋给本地别名的导出对象别名自身不再被视为导出。`decoder-check-member.ts` 让未绑定安全全局（含 `Math` / `JSON`）与继承 `Error` 的类携带函数 / Error 来源，合并声明 / 赋值 / 容器存储来源，成员存储经解构 / 嵌套链 / `for-in` / `for-of` 与 `push` / `unshift` / `splice` / `fill`、`Object` / `Reflect` 写入追踪；未知容器存储不伪造函数 / Error 来源，非函数绑定写入清除来源，容器成员读取保留来源，调用结果仅继承 Error 构造器来源而不继承一般函数被调来源。`decoder-check-write-target.ts` 要求本地根绑定全新初始化且所有重绑定均新鲜；原始字面量仅在数组 / 对象字面量元素内视为新鲜（顶层新鲜调用实参仍接受原始字面量），保留 `param = arguments` 别名并检查参数调用实参新鲜度。`decoder-safety.ts` 将类计算键、复合赋值两侧与更新表达式视为强制转换位置；`packages/restore/src/transformer/class/strict-guards.ts` 以 `reserved-identifier` 拒绝被引用的严格模式保留标识符；`packages/restore/src/transformer/async/microtasks.ts` 仅通过 `markRootChain` 允许根调用 / 成员 / 对象链节点；`runtime-instrument.ts` 带 `call` 时只求值一次组合源码并保留 `asyncOnlyTruncated`；`runtime-fuzz.ts` 在两侧均 `asyncOnlyTruncated` 时继续比较用例而不是判截断。

#### R4.1 精细化裁决日志（`audit.adjudication`）

每个变换 pass 在做出 `accept` / `reject` / `defer` 判断时，把一条**纯数据**裁决写入内存日志
（`stats.decisions`，契约实现见 `packages/restore/src/model/decision.ts`）。日志是既有 `status` / `rejection` / refusal 账本的镜像，**不是新的放行条件**：它不能把失败候选变成通过，
也不能把通过候选变成失败。

审计输出 `schemaVersion` / `summary` / `hash`，形状见 `packages/restore/src/model/decision.ts` 的 `DecisionAudit`。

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

单条裁决的字段以 `packages/restore/src/model/decision.ts` 的 `DecisionInput` / `DecisionEntry` 为准。`anchorId` 由 `{ pass, kind, nodeType, start, end, ordinal, path? }` 的 canonical JSON 哈希得到。

span 与哨兵 anchor：源码节点使用真实 `start` / `end`；没有源码节点的 pass 级拒绝（例如 dynamic-scope、program-scope、replacement-budget）使用 `start = end = null` 加稳定 `path`（`Program`、`Program.body[0]`、 `nodeType@ordinal` 等）。契约要求 `start` / `end` 为**非负 integer**（Babel 源码偏移），`null` 仅用于无源码节点的哨兵 anchor。`verifiedReduction` 的 `evidenceHash` 会把 `audit.equivalence.evidenceHash` 的裸 hex 规范化为 `sha256:<hex>`，
不改变 `audit.equivalence.evidenceHash` 自身格式。

跨轮次 anchor：固定点迭代中同一逻辑节点可能因 span 移动得到不同 `anchorId`。因此 `summary` 计数是**每轮裁决事件**计数，不是去重后的唯一
源码节点数；不要用 `summary.total` 推断程序里的节点数或稳定 anchor 数。
同一份日志内仍按 `anchorId` 去重，冲突按下方优先级收敛。

`anchorId`、去重与预算：

- 同一 `anchorId` 重复记录且 `verdict` 相同：细节完全相同则忽略；否则按排序后的确定性 JSON 对象合并 evidence / scope，`check` 取最大，`code` / `evidenceHash` 取最大或在 evidence 合并后重算，实质细节（`code` / `evidence` / `evidenceHash` / `scope`）不同时累加 `summary.conflicts`。
- `verdict` 冲突：按 `reject > defer > accept` 收敛，并累加 `summary.conflicts`。
- 聚合始终基于**完整内存日志**。默认上限为 `packages/restore/src/model/decision.ts` 的 `MAX_DECISIONS`；超过上限时 `suppressed = max(0, entries.length - maxDecisions)`、`truncated = suppressed > 0`，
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

`check` / `code` 约定：`check` 是**守卫族**，`code` 是**具体拒绝码**。 `accept` 的 `code` 为 `null`；拒绝时 `code` 必须精确到触发条件，不能用 `check` 代替。守卫族常量（`GUARD_*`）定义在各 pass 内；守卫族与拒绝码以各 pass 写入裁决日志的 `recordDecision` 调用及其 `refuse(...)` 调用为准，`refuse` 的 refusal 账本实现在 `packages/restore/src/model/stats.ts`。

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
- 无参/带参 IIFE 解包为 `BlockStatement`：参数物化为块级 `let`；顶层 `var` 转为块级 `let`（嵌套 `var` 仍拒绝，因为提升目标不同）；第七轮起额外拒绝重复参数、参数名冲突、不安全的参数替换写目标与非 `var` 目标、提前读取 TDZ 绑定，以及 function / class / `this` / `arguments` / `eval` / `await` / `yield` / `break` / `continue` / directive；
- 简单单 `return` 调用内联（复用 `inlineSimpleFunctions` 的受限内联）；
- 单 `return` 的无参/字面量实参 IIFE 调用内联为返回表达式（含箭头表达式体）；语句位置的尾部 `return E` 转为 `E;` 后解包（调用返回值本来就被丢弃，`E` 的求值副作用保留）；
- 多语句 IIFE 初始化器/赋值提升为 `var|let target; { params; body; target = E; }`；没有 return 的赋值提升写 `target = void 0`；
- `if (identifier) target = value` 赋值解包为直接赋值。

**函数体能否替换为空桩，先看资源生命周期。** 函数内部含有 `using` 或 `await using`，或者函数本身位于这类声明的初始化器内时，候选生成器会跳过该函数。前者可能移除隐式释放动作，后者可能改变资源的构造行为。通过这项检查的函数仍需满足尺寸等条件，进入候选列表后还要接受验证。

若输入（或其重建候选）出现直接 `eval` / `with`，整个阶段 fail closed：`audit.reduction = { status: "skipped", reason: "direct-eval" | "with-statement" }`，不生成任何候选。动态名称解析下，删除 / 桩化无法仅由封闭运行时重放观察证明等价。

删除 / 改写范围覆盖原型写入、accessor 实际求值、环境对象内部非枚举状态等**仍不能由封闭运行时完整证明**的写入的候选被**保守静态拒绝**：原型命名空间写入（`X.prototype.m = …`、`Object.defineProperty(X.prototype, …)`、内建构造器的原型别名与内建原型实参调用）、非枚举 / accessor 描述符（`Object.defineProperty` 缺省 `enumerable: false`、`get` / `set`、`defineProperties` 描述符表、`__defineGetter__` / `__defineSetter__`）、`__proto__` 赋值（普通对象与对象字面量）以及 `Object.setPrototypeOf` / `Reflect.setPrototypeOf` 原型链替换。结果图与新全局的自有非枚举属性 / 描述符标志已由 P3-B 观测，但这里保留静态拒绝作为额外保守层，不把运行时观测当作唯一证据。判定沿**静态可解析的调用边**做传递闭包：函数声明、函数值绑定与未重绑定别名（`var alias = install`、`var fn = helpers.install`）、IIFE、`new` / 可选调用 / 标签模板，以及对象字面量的静态方法调用（`obj.method()`）；候选范围调用的函数（含跨层调用）体内含上述写入时同样静态拒绝。静态可确定的 accessor（`Object.defineProperty` / `defineProperties`、`__defineSetter__` / `__defineGetter__`、对象字面量 `get` / `set` 方法）按属性访问解析到对应函数：setter 体内的隐藏写入使赋值、复合赋值、更新表达式、for-in/of 目标、解构赋值、对象展开及 `Object.assign` / `Reflect.set` 等写入点，getter 体内的隐藏写入使读取、解构 / 展开及 `Object.values` / `Object.entries` / `JSON.stringify` 等读取点同样不可删除。目标对象、描述符与 accessor 函数支持未重绑定的静态别名；`delete` 不触发 getter / setter。无法静态解析的成员调用、参数传递、回调与动态代码等边若保留隐藏写入候选，候选在重放前以 `unresolved-hidden-effect` 拒绝（并记入 `unresolved-hidden-effect-edge` 审计限制）；重放不能证明这些隐藏通道未被改写。指纹观测完成值、异常、日志、全局自有字符串 / 符号键（含非枚举与描述符标志）、受监控的环境描述符、存储 / 位置状态与定时器。静态拒绝计入 `audit.staticRefused`，不进入重放预算。该计数按每轮候选收集各计一次：同一源码构造在后续轮次重新生成时会再次计入，因为跨轮候选没有稳定的源码偏移身份；它是拒绝事件数，不是去重后的候选数。

### R5.2 接受条件

每个候选与**原始输入**在 quickjs 封闭运行时中比较：

- `replays >= 2`；
- 只有 `equivalent` 才接受；
- `different` / `unstable` / `inconclusive` / 执行异常一律拒绝；
- 预算按候选数 / 轮次计（不是墙钟），同样输入 + 选项得到确定输出；
- 验证的源码长度上限按输入尺寸放大，并保留下限（见 `packages/restore/src/verified-reduction.ts` 的 `verificationOptions()`），避免环境 prelude 或大 bundle 被裁剪成假等价。

接受后重新收集候选（引用关系已变），直到预算耗尽或不再有收益。

### R5.3 审计与失败语义

`audit.reduction` 的形状见 `packages/restore/src/verified-reduction.ts` 的 `reduceVerified()` 返回的 `audit`；预算默认值见同文件的 `DEFAULT_REDUCTION`。

最终仍走 `restoreProgram` 的原始输入 × 最终输出等价验证；任何一步失败都按 strict 语义回退。`audit.reduction` 暴露顶层 `state` / `complete` / `verified` 与 `provenance`，规则如下：

- **状态分类**：`state` 取 `complete` / `degraded` / `contradictory`；降级（`degraded` / `truncated` / 带 limitation）或未完整证明的 reduction 状态为 `unverified`，绝不再报告 `verified`。
- **strict vs 非 strict**：`restoreProgram` 对降级 reduction 在 strict 下以 `reduction-incomplete` 回退原输入，非 strict 下降级为 `unverified`。
- **guarantee 条件**：所有非完整路径都移除 `verified-reduction` guarantee；只有 reduction `state === "complete"`、`complete === true`、`verified === true` 且未降级时才追加 `verified-reduction`。
- **顶层暴露**：顶层 audit 同样暴露 `state` / `complete` / `verified`。

`converged` 只在 `stopReason === "fixed-point"`（本轮没有任何可接受候选）时为 `true`；`round-budget` / `candidate-budget` / `accepted-budget` 表示预算耗尽，审计不再声称收敛。动态作用域 skip 时 `stopReason` 为 `dynamic-scope`。

`limitations` 披露无法由静态证明消除的不确定性：接受至少一个未证明不可达的 `stub-function-body` 时加入 `replay-only-stub-reachability`；程序存在隐藏写入函数时，对被拒绝的未解析隐藏调用候选记录 `unresolved-hidden-effect-edge` 和 `unresolved-hidden-effect` 审计标志；动态作用域 skip 时为 `["dynamic-scope"]`。这些值同时合并进 `restoreProgram()` 顶层 `audit.limitations`。

### R5.4 验收样本

- `sample/sojson.v7.js` + `--clean --sandbox --reduce --compact`：`equivalence.status === "equivalent"`；
- 行为改变的函数体桩化（例如 `used()` 的结果被观察）必须 `status: "rejected", reason: "different"`；
- 同一输入重复运行得到相同输出与相同 accepted 计数；对输出再次运行不再变化。

## 7. 明确不保证

- 不保证与真实浏览器逐字节一致；只证明在指定封闭运行时与配置下行为相同。
- 源码文本自省（`Function.prototype.toString` / 栈行列号）不可证； `rebuild.audit.limitations` 始终包含 `source-text-not-preserved`。
- 未实现的 Web 平台能力、未知宿主检测不在等价性范围内。
- ES module 源码不能在脚本式封闭运行时中执行；`restoreProgram` 会以 `module-source-not-executable` 回退（严格模式），需要模块级变换时使用 `rebuildBundle` / `--rebuild`。
- 闭环境验证只执行输入；不可信样本仍依赖 quickjs-wasi 的隔离边界。

### 第四轮并行精修批次（2026-12-20）

- **契约与写入闭包**：`packages/restore/src/model/contract-targets.ts` 跟踪 `module` 别名与 `module.exports` 别名，`packages/restore/src/model/contract.ts` 与拆出的 `packages/restore/src/model/contract-writes.ts` 递归标记解构模式、默认值、rest 与 `for-in/of` 写目标，并解析 `Object.defineProperty` / `Reflect` 等反射方法的别名调用；别名反射读取与动态导出方法名继续保守标记。
- **可观测性**：`packages/restore/src/reduction-observability.ts` 与 `packages/restore/src/reduction-observability-keys.ts` 将 `Reflect.get`、动态 `Reflect.set`、多源 `Object.assign`、计算类键 / 字段纳入隐藏 accessor 闭包，未知键保持失败关闭。
- **常量传播与 var 绑定**：`packages/restore/src/transformer/expression/constant-propagation.ts` 在带标签 `break` / `continue` 逃逸时清空环境，并为 `for` 的 test / body / update 与 `do-while` 的 body / test 使用独立环境副本；`packages/restore/src/transformer/syntax/es6/var-bindings.ts` 拒绝把循环体内未初始化且仍有实时引用的 `var` 改写为 `let`。
- **证据**：`packages/verification/src/refine-restore-model.test.ts`、`refine-restore-expr-stmt.test.ts`、`constant-propagation.test.ts`。

### 第五轮并行精修批次（2026-12-20）

- **契约与别名闭包**：`packages/restore/src/model/contract-targets.ts` 解析解构默认值、rest 全局通配与 `for-of` 别名写入；`contract.ts` / `contract-writes.ts` 扩展函数局部别名、ESM 命名导出别名、`.call` / `.apply` 反射包装、更新 / 删除计算键目标，并对计划新增内部绑定的局部别名保持生成输出精度；`reduction-observability.ts` 识别 `Object` / `Reflect` / `JSON` 接收者别名。
- **变换守卫**：`packages/restore/src/transformer/reference/table-analysis.ts` 消费全程序 `prototypeTainted` 拒绝原型方法改写下的表内联；`packages/restore/src/transformer/class/observations.ts` 拒绝反射方法作为值 / `Reflect.apply` / `Reflect.get` 函数键读取；`packages/restore/src/transformer/typescript/helpers-prototype-guard.ts` 拒绝 `Reflect.apply` / `Reflect.construct` 写入。
- **证据**：`packages/verification/src/refine-restore-model.test.ts`、`packages/verification/src/refine-restore-async-class.test.ts`、`packages/verification/src/refine-restore-bundler-inline.test.ts`、`packages/verification/src/restore/typescript-helpers.test.ts`。
