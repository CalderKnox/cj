# 封闭运行时验证器的观测盲区（A1 调研）

**判断某段代码能否删除，先明确哪些效果可被观察，再查当前重放遗漏了什么。没有记录到差异，不代表不存在差异。**

> 状态：A1 调研快照；后续 Phase 2 / 3 的实现与验收见 [Phase 2](acceptance-phase2.md) 和 [Phase 3](acceptance-phase3.md)。下文的阶段建议、源码行号与风险判断保留调研时上下文，当前证明边界以 [engine-verification](engine-verification.md) 和实现为准。
> 最后更新：2026-12-10 相关文档：[restore-spec](restore-spec.md)、[clean-spec](clean-spec.md)、[verification-validation](verification-validation.md)、[engine-verification](engine-verification.md)、[capability-enhancement-parallel-plan](capability-enhancement-parallel-plan.md)、[AGENTS.md](../AGENTS.md)
>
> 本文所有判断都指向 `文件:行`。行号对应调研时的 `main` 工作树（commit `7e13aa6` 之后、未提交文档除外）。

---

## 0. 结论摘要

1. `restoreProgram()` 的“等价”只覆盖**封闭运行时指纹**：完成值、异常 `name/message/code`、日志、执行后状态、微任务、有界虚拟定时器（`packages/engine/src/closed.ts:266-290`、`docs/restore-spec.md:70-90`）。指纹之外的观测面不会被比较，也不会自动判失败。
2. `audit.limitations` 是**披露**，不是**门禁**：`decideStatus()` 只读 `rebuildVerified`、`equivalence.status`、`fuzzConflict`，从不读 `limitations`（`packages/restore/src/restore.ts:387-442`）。因此“把盲区写进 limitations”本身不构成 fail-closed。
3. Phase 2 的**保守子集可以立即做**：间接 callee / 间接跳转解析本身是静态的，只要把函数身份、accessor、`this`、`call/apply/bind`、mutable 表、递归预算这些拒绝条件落实为静态守卫，就不需要新增运行时观测。**数组空洞观测已在 P2-D 落地**：guest `arrayNode` 用 `i in value` 编码真实 hole，宿主解码与 `describeObservable` 保留 `[hole]`，因此 `[ , 1 ]` 与 `[undefined, 1]` 在指纹中可区分；其余盲区仍必须静态拒绝。
4. Phase 3 的**class 重构必须同时**依赖观测扩展（描述符 / `name` / `length`）和静态拒绝（prototype、构造器身份、`instanceof`、`new.target`、`Symbol.hasInstance`）；仅靠运行时观测无法证明 class 重构等价。Webpack / Browserify 的 CJS/IIFE 子集可先做；ESM、动态 `require`、异步 chunk 必须静态拒绝；async 仅限“原生 Promise、无自定义 thenable、无 Promise 猴补丁”；TS helper 仅限白名单且需逐 helper 守卫。
5. **观测盲区 ≠ 可以静默通过**。一个候选即使 `equivalence.status === "equivalent"`，只要它改动了盲区，就不能默认接受；必须二选一：静态守卫证明该盲区未被使用，或把验证降级为 `inconclusive` / 静态拒绝。第 6 节给出逐盲区的当前执行状态与缺口。

---

## 1. 验证器实际观测了什么

先固定“已观测面”，避免把“没看到”误当成“已证明”。

| 观测面 | 实际观测方式 | 源码依据 |
| --- | --- | --- |
| 完成值 | guest 侧 `__cj_serialize` 标签树 + 宿主 `describeObservable`；保留 `undefined`/`NaN`/`-0`/bigint/Date/RegExp/Map/Set/typed array 内容与顺序 | `packages/engine/src/shim/prelude.ts:871-1027`；`packages/engine/src/runtime/serialize.ts:22-116`；`packages/engine/src/describe.ts:22-170` |
| 函数值 | **仅** `name` 与 `length`；不比较函数体、闭包捕获、身份 | `packages/engine/src/shim/prelude.ts:889`；`packages/engine/src/runtime/serialize.ts:56-62`；`packages/engine/src/describe.ts:56-58` |
| 普通对象 | 自有字符串 / 符号属性（`getOwnPropertyNames` + `getOwnPropertySymbols`）；默认数据属性直接记录值，非默认数据属性记录 `value` 与 `enumerable` / `writable` / `configurable`；accessor 记录 `get/set` 与非默认 descriptor flags | `packages/engine/src/shim/prelude-serializer.ts:245-288`；`packages/engine/src/runtime/serialize.ts:73-141`、`281-303`；`packages/engine/src/describe.ts:140-146` |
| 数组 | 按 `0..length-1` 遍历，并用 `i in value` 区分真实 hole 与显式 `undefined`；guest 编码 `hole` 节点，宿主解码还原真实空洞，`describeObservable` 输出 `[hole]` | `packages/engine/src/shim/prelude-serializer.ts` 的 `arrayNode`；`packages/engine/src/runtime/serialize.ts:221-232`；`packages/engine/src/describe.ts:11-13,128` |
| symbol | 仅 `description`；全局 symbol 键按 `String(symbol)` 记录，身份丢失 | `packages/engine/src/shim/prelude.ts:879-881`；`packages/engine/src/snapshot.ts:122-132`；`packages/engine/src/runtime/serialize.ts:52-54`；`packages/engine/src/describe.ts:52-54` |
| 异常 | `name + message + code`；原始值按 `typeof` 保留类型；非 Error 对象只读自有数据属性 `name/message` | `packages/engine/src/closed.ts:269-282`；`packages/engine/src/runtime/quickjs.ts:609-623`、`676-762`；`packages/engine/src/runtime/result.ts:27-57` |
| 日志 | `console.*` 顺序与**预览文本**；预览深度 2、最多 10 项、字符串 200 字符；出现 `…` 或 `droppedLogs>0` 判截断 | `packages/engine/src/shim/prelude.ts:1029-1102`；`packages/engine/src/closed.ts:181-206` |
| 执行后状态 | 新增全局自有字符串键、全局 symbol 键、固定 `watchNames`、storage、location、cookie、window.name、未结算定时器计数 | `packages/engine/src/snapshot.ts:92-184`；`packages/engine/src/closed.ts:154-170` |
| 微任务 / 定时器 | 同步执行后结算微任务；有界虚拟时钟排空；超出窗口 / 预算标记 `truncated` | `packages/engine/src/closed.ts:101-210`；`packages/engine/src/equivalence.ts:113-119` |
| 配置绑定 | `configHash` / `environmentHash` 必须相等；runtime 必须是 quickjs | `packages/engine/src/equivalence.ts:100-119` |

明确不观测的清单同时写在规格里：`docs/restore-spec.md:87-90`、`docs/clean-spec.md:254-268`；运行时把能力面写进 `equivalence.observable`：`packages/engine/src/equivalence.ts:130-144`（`functions: "opaque"`、`accessors: "opaque"`、`stack: false`）。

---

## 2. 盲区清单（主表）

“能否补观测”分三类：**可**（在不改变语义模型的前提下可精确观测）、**部分**（只能观测到进入序列化面的值 / 只能增加调用计数，不能覆盖全部内部状态）、**否**（与源码改写本身矛盾，或观测会拒绝所有合法变换）。

| 盲区 | 为什么重要（间接调用 / class / TS helper / async） | 能否补观测 | 若不能，需要的静态守卫 | 源码 / 规格依据 |
| --- | --- | --- | --- | --- |
| 函数 / 闭包内容 | inline 间接调用会把包装器替换成目标函数；函数体、闭包捕获、`this`/`arguments` 语义都不在指纹里。TS `__awaiter`/`__generator` 的闭包状态、async 的 continuation 也在函数体内 | **否**（`toString` 是源码文本，改写必变；观测函数体等价等于重新判定程序等价） | 候选函数不得逃逸/被身份观察；拒绝 `this`、`arguments`、`new.target`、`call/apply/bind`、闭包捕获被改写、多语句 / 非纯返回体的内联 | `packages/engine/src/shim/prelude.ts:889`；`packages/engine/src/runtime/serialize.ts:56-62`；`packages/engine/src/equivalence.ts:141`；`packages/restore/src/restore.ts:214`；`docs/restore-spec.md:87-90` |
| accessor 返回值 | 间接跳转 `table[state]`、对象表读取可能触发 getter；class 的 `get/set`、TS `__assign`/`__rest`/展开、async 的自定义 thenable 都会隐式调用 accessor | **部分**（只有“实际被调用且结果进入完成值/日志/状态”时可见；调用次数/顺序/是否调用不可见） | 候选范围出现 `get/set`、`Object.defineProperty`、`__defineGetter__/__defineSetter__`、对象字面量 accessor、`Proxy`、动态成员读写时拒绝 | `packages/engine/src/shim/prelude.ts:961-965`；`packages/engine/src/runtime/serialize.ts:96-102`；`packages/engine/src/equivalence.ts:142`；`packages/restore/src/restore.ts:215`；`docs/clean-spec.md:259` |
| 非枚举属性 | class 方法、`Object.defineProperty` 缺省 `enumerable:false`、bundler 的 `__esModule`、TS `__decorate`/`__metadata`、模块命名空间对象都依赖可枚举性 | **已观测（P3-B，结果图 / 新全局）**：`getOwnPropertyNames` + 符号枚举，并把非默认数据属性的 `enumerable` / `writable` / `configurable` 与 accessor flags 写入指纹 | 环境对象内部的非枚举状态仍不覆盖；候选范围含 `Object.defineProperty/defineProperties`、`Reflect.defineProperty`、class 语法转换、原型/模块对象描述符写入时继续保守拒绝 | `packages/engine/src/shim/prelude-serializer.ts:245-288`；`packages/engine/src/runtime/serialize.ts:73-141`、`281-303`；`packages/engine/src/snapshot.ts:104-255`；`packages/restore/src/restore.ts:244`（limitation 文案待收窄）；`docs/restore-spec.md:87-90` |
| prototype / 构造器身份 | class 重构必然创建新构造器/原型；`instanceof`、`constructor`、`getPrototypeOf`、方法身份、`Object.create(null)` vs `{}`、TS `__extends` 都依赖身份 | **否**（身份观测需要稳定对象 ID；class 重构按定义会改变身份，观测只会把全部 class 变换判为 `different`，无法区分“错误改写”与“合法重构”） | 拒绝候选范围内出现 `prototype`、`constructor`、`instanceof`、`new`、`getPrototypeOf/setPrototypeOf`、`Reflect.construct`、`Object.create`、class 语法；prototype 写入沿静态调用边闭包拒绝 | `packages/engine/src/shim/prelude.ts:975`；`packages/engine/src/runtime/serialize.ts:223-241`（`tag` 被解码丢弃）；`packages/restore/src/restore.ts:217`；`docs/clean-spec.md:261-262`；`docs/restore-spec.md:88` |
| 函数 `name` / `length` | inline 去掉包装器、改变参数个数/默认值/rest 都会改变 `fn.name`/`fn.length`；class 构造器与方法 `length` 常被库检测；TS helper 的签名也是可观察的 | **部分**（函数值进入序列化面时 `name/length` 已被观测，见 `prelude.js:889`；默认 accessor 描述符不含 name/length、环境内部非枚举函数不在白名单、日志只含 `name` 不含 `length`，且无法观测“读取行为”） | 把 `name`/`length` 视为“仅在序列化边界可见”；候选范围出现 `.name`/`.length` 成员读取（尤其对函数值）时拒绝；内联前后必须保持被观察函数的 `name/length` | `packages/engine/src/shim/prelude.ts:889`、`795-810`、`1038`；`packages/engine/src/snapshot.ts:65`、`148`；`packages/engine/src/describe.ts:56-58`；`docs/capability-enhancement-parallel-plan.md:27`、`47`（表述比实现更强，见 §7） |
| symbol 身份 | 迭代协议（`Symbol.iterator`/`Symbol.asyncIterator`）、`Symbol.toPrimitive`、class 的 `Symbol.toStringTag`、bundler interop 都可能依赖 symbol；两个同 description 的 symbol 不可区分 | **部分**（可达值可枚举 `getOwnPropertySymbols` 并用 well-known 名 / 首见序号编码；内部状态仍不可见） | 拒绝 symbol-keyed 写入/定义、`Symbol(...)` 与 well-known symbol 使用、computed member 的动态键；表解析只接受 string/number 键 | `packages/engine/src/shim/prelude.ts:879-881`；`packages/engine/src/snapshot.ts:122-132`；`packages/engine/src/runtime/serialize.ts:52-54`；`packages/restore/src/restore.ts:224`；`docs/clean-spec.md:267` |
| 数组空洞 | `[ , 1]` 与 `[undefined, 1]` 在 `in`、`Object.keys`、`forEach`、spread、解构、`Array.from` 上不同；bundler 展开、ES6 spread/destructuring、查表扁平化会物化空洞 | **已观测（P2-D）**：`arrayNode` 用 `i in value` 编码 hole，宿主解码与 `describeObservable` 保留 `[hole]` | 无需再拒绝稀疏数组本身；变换仍需保持 hole 语义（spread / 解构 / 迭代 / 扁平化不得把 hole 变成 `undefined`） | `packages/engine/src/shim/prelude-serializer.ts` 的 `arrayNode`；`packages/engine/src/runtime/serialize.ts:221-232`；`packages/engine/src/describe.ts:11-13,128`；`packages/verification/src/engine/array-holes.test.ts` |
| 环境内部状态 | async 依赖原生 Promise / 微任务；bundler/TS helper 可能 shim `Object.assign`、`Promise`、`Symbol`；猴补丁 `Promise.prototype.then`、`Math`、`JSON`、`Array.prototype` 会改变行为但可能不进指纹 | **部分**（`snapshot` 只看固定 `watchNames` 与少数成员的存在性/`name/length`；可扩大白名单和原型描述符哈希，但无法覆盖任意深度/任意内建） | 拒绝候选范围/静态调用边内对全局与内建原型、`Promise`、`Object.assign`、`Symbol` 的写入；async 仅接受“证明 Promise 未被改写”的程序 | `packages/engine/src/snapshot.ts:51-67`、`134-157`；`packages/restore/src/restore.ts:219`；`docs/clean-spec.md:267-268`；`packages/core/src/utils/globals.ts:112-128` |
| 栈帧 | inline / 改序会改变 `Error.stack`、`captureStackTrace`、`caller/callee`；源码文本必然改变，栈必然不可证 | **否**（任何改写都改变行列号；观测栈会拒绝全部变换） | 作为声明限制保留；候选范围含 `.stack`、`captureStackTrace`、`.caller`、`.callee`、`prepareStackTrace`、`Function` 构造时，结构变换必须拒绝或保持顺序；不得声称栈等价 | `packages/engine/src/equivalence.ts:143`；`packages/restore/src/rebuild.ts:674-716`；`docs/restore-spec.md:71`、`87-90`；`docs/clean-spec.md:264` |
| 非 Error 抛出值 | async 把 `throw` 变成 rejection；class 构造器可抛自定义对象；TS helper 抛内部错误；非 Error 对象只观测 `name/message`，数组只观测 `length` | **部分**（可让 guest 序列化器按描述符安全地编码抛出值，但会触发更多宿主侧复杂度；`getter` 仍需避免） | 拒绝重排/删除/复制 `throw`、把同步 throw 改写为 reject、包装抛出值；除非抛出值是原始值或 Error（观测面已覆盖） | `packages/engine/src/runtime/quickjs.ts:676-762`；`packages/engine/src/runtime/result.ts:27-67`；`packages/engine/src/closed.ts:269-282`；`packages/restore/src/restore.ts:221-223`；`docs/restore-spec.md:70-72` |

### 2.1 补充盲区（与 Phase 2/3 直接相关）

| 盲区 | 为什么重要 | 能否补观测 | 建议守卫 | 依据 |
| --- | --- | --- | --- | --- |
| `this` / `arguments` / `new.target` 绑定 | 内联、解包 IIFE、间接调用会改变调用接收者；这是“函数内容”盲区的可判定子集 | **否**（只有被使用时才影响行为；观测不到“是否读取”） | 候选函数体含 `ThisExpression`/`arguments`/`MetaProperty(new.target)` 时拒绝；`obj.m()` 与 `m()` 不可互换 | `packages/restore/src/transformer/inline/expression-purity.ts:12`、`53`；`packages/restore/src/transformer/inline/function-inlining.ts:37`；`packages/restore/src/iife-reduction.ts:334` |
| `Proxy` 陷阱 | 读表、成员访问、序列化本身都可能触发陷阱；陷阱内部副作用不可由指纹观测 | **否**（`Proxy` 内部槽不可枚举；执行陷阱即可能改变状态） | 任何可能产生 `Proxy` 的 `new Proxy` / 动态返回对象的调用点，禁止作为表/成员解析目标 | `packages/engine/src/shim/prelude.ts:948-976`（`Object.keys`/`gopd` 会触发陷阱，异常被吞为 opaque）；`packages/engine/src/shim/prelude.ts:1043-1085` |
| guest 序列化标签伪造 | `safeTag` 依赖 `Object.prototype.toString`（受 `Symbol.toStringTag` 影响），`typedNode` 读取 `value.constructor.name`；guest 可伪装类型，可能让不同行为看起来相同 | **可**（改用 brand 检查 / 内置原型判定；这是观测原语的可靠性问题） | 在该原语加固前，不得把序列化标签作为接受证据的唯一来源；高风险候选需额外结构守卫 | `packages/engine/src/shim/prelude.ts:812-818`、`1014-1027`；`packages/restore/src/restore.ts:223` |
| 日志预览截断 | 预览深度 2 / 10 项 / 200 字符；深层内容不进入指纹 | **可**（已有 `…` 与 `droppedLogs` 检测；可提高上限或结构化输出） | 依赖日志的候选必须要求无 `…` 且 `droppedLogs === 0`；否则 `inconclusive` | `packages/engine/src/shim/prelude.ts:1029-1102`；`packages/engine/src/closed.ts:188-206`；`packages/restore/src/restore.ts:220-221` |
| 循环 / 深度 / 条目截断 | 截断会让比较不完整 | **已 fail-closed**（截断 → `inconclusive`） | 无需新增；保持“截断即 inconclusive” | `packages/engine/src/shim/prelude.ts:894-903`；`packages/engine/src/equivalence.ts:113-119` |
| 超出窗口 / 预算的定时器 | 未结算回调的行为未被观测 | **已 fail-closed**（`timerUnsettled` / `drainTruncated` → `truncated`） | 无需新增；不得把 pending 定时器当等价 | `packages/engine/src/closed.ts:114-170`、`197-206`；`docs/restore-spec.md:84-86` |

---

## 3. 逐盲区判断（为什么阻塞 / 不阻塞）

### 3.1 函数 / 闭包内容

- 现状：函数值只序列化为 `{ type:"function", name, length }`（`packages/engine/src/shim/prelude.ts:889`），宿主再变成 `{$type:"function",name,length}`（`packages/engine/src/runtime/serialize.ts:56-62`）。函数体、闭包捕获、调用帧都不在指纹里。
- 对 Phase 2：间接 callee 解析是静态的，**可以直接做**；但“内联一个函数是否改变行为”不能靠运行时证明，只能靠静态性质（单一 return、纯表达式、无 `this/arguments`、绑定不可重绑、初始化顺序可证）。这些守卫在现有 inline 能力里已有原型：`packages/restore/src/transformer/inline/function-inlining.ts:26-41`、`packages/restore/src/transformer/inline/expression-purity.ts:26-63`、`packages/restore/src/transformer/inline/resolve-function.ts:106-112`。
- 对 Phase 3：class / async / TS helper 的函数体同样不可观测。任何“用运行时等价来证明 helper 改写安全”的方案都不成立；必须逐 helper 白名单 + 结构守卫。
- 结论：**不可补全**；必须静态拒绝函数身份逃逸与语义敏感用法。

### 3.2 accessor 返回值

- 现状：对象序列化遇到描述符无 `value` 时只写 `{ type:"accessor", get:bool, set:bool }`（`packages/engine/src/shim/prelude.ts:961-965`），宿主解码为 `{ $type:"accessor", get, set }`（`packages/engine/src/runtime/serialize.ts:96-102`）；`equivalence.observable.accessors = "opaque"`（`packages/engine/src/equivalence.ts:142`）。
- 关键点：getter 的**返回值**如果最终进入完成值/日志/状态，是能被间接观测的；但“是否调用、调用次数、调用顺序”不能。间接跳转 `table[state]` 如果在 `table` 上放了 getter，读表本身就有副作用，而指纹可能完全一样。
- 对 Phase 2：这是间接跳转解析的硬前提。A2 brief 已把 `getter-or-proxy` 列为拒绝原因（`docs/capability-enhancement-parallel-plan.md:464`），必须落实。
- 对 Phase 3：`__assign`/`__rest`/展开、async thenable、class get/set 都涉及 accessor；无法观测即必须拒绝或限制。
- 结论：**只能部分补**；安全做法是静态守卫。

### 3.3 非枚举属性

- 现状（P3-B 已实现）：guest `objectNode` 使用 `getOwnPropertyNames` + `getOwnPropertySymbols`（`packages/engine/src/shim/prelude-serializer.ts:245-288`）；非默认数据属性编码为 `{ type: "property", value, enumerable, writable, configurable }`，accessor 记录 `get/set` 与非默认 `enumerable` / `configurable`（`packages/engine/src/runtime/serialize.ts:101-141`）。`snapshot` 也用 `getOwnPropertyNames(globalThis)` + 全局符号基线（`packages/engine/src/snapshot.ts:104-255`），因此结果图与新全局的自有非枚举属性及 descriptor flags 进入指纹。
- 对 Phase 2：通过 `Object.defineProperty` 或 class 语法构造的查表对象现在可被观测；静态解析器仍应拒绝 getter / Proxy / 动态键等无法证明的形态。
- 对 Phase 3：class 方法天然是非枚举，`__esModule` 也是非枚举；这两类结果图 / 新全局差异现在可观测。环境对象内部的非枚举状态与 prototype / 构造器身份仍不可观测。
- 结论：**结果图 / 新全局已观测**（P3-B）；`audit.limitations` 的旧 `non-enumerable-state-not-observed` 文案应收窄为“环境对象内部非枚举状态”，代码侧待集成批次更新。

### 3.4 prototype / 构造器身份

- 现状：`objectNode` 虽然写入了 `tag: safeTag(value)`（`packages/engine/src/shim/prelude.ts:975`），但宿主 `decodeObject` 完全忽略 `tag`（`packages/engine/src/runtime/serialize.ts:223-241`）；对象身份、`constructor` 引用、原型链同一性都不比较。
- 关键点：class 重构的本质就是“换一种语法创建类别”，合法重构也会改变函数身份/原型对象身份。因此**运行时观测身份不可能成为 class 重构的接受条件**：它会把所有 class 变换判为 `different`，而不是区分对错。
- 对 Phase 2：间接调用如果以 `new` 形式出现，或目标被 `instanceof` / `constructor` 检查，必须拒绝。P2-A 已有 `this-sensitive` / `identity-escape` 拒绝原因（`docs/capability-enhancement-parallel-plan.md:464`）。
- 对 Phase 3：这是 class 的**主要阻断项**。P3-B 提议扩展描述符/name/length，但必须明确：prototype 身份仍然只能静态拒绝。
- 结论：**不可补全**；class 只能做“无身份观察、无描述符依赖”的窄子集。

### 3.5 函数 `name` / `length`

- 现状（重要修正）：函数值进入序列化面时，`name`/`length` **是**被观测的（`packages/engine/src/shim/prelude.ts:889`）；`snapshot` 对受监控全局函数也记录 `name/length`（`packages/engine/src/snapshot.ts:65`、`148`）；宿主 `describeObservable` 也输出 `[function name/length]`（`packages/engine/src/describe.ts:56-58`）。
- 缺口在于：
  1. 默认 accessor 描述符（`enumerable` / `configurable` 均为 true）只记录 `[accessor]`，不记录 accessor 函数的 `name/length`；只有非默认 descriptor 才携带 `getterName` / `getterLength` / `setterName` / `setterLength`（`packages/engine/src/runtime/serialize.ts:101-127`）；
  2. 环境对象内部的非枚举函数值仍不在固定 `watchNames` 白名单内；结果图与新全局的非枚举函数值已能通过 `getOwnPropertyNames` 枚举（`packages/engine/src/shim/prelude-serializer.ts:245-288`、`packages/engine/src/snapshot.ts:104-255`）；
  3. 日志预览只输出函数名，不输出 `length`（`packages/engine/src/shim/prelude.ts:1038`）；
  4. `name`/`length` 是 guest 可伪造的属性读取（`safeName`/`safeLength`，`packages/engine/src/shim/prelude.ts:795-810`），不是身份；
  5. 无法观测“代码是否读取了 `fn.name`/`fn.length`”。
- 对 Phase 2：内联会改变包装器的 `name/length`；如果包装器逃逸或被 `Function.prototype.toString`/`name/length` 检测，行为会变但指纹可能不报。必须把“函数值逃逸 / 身份观察”作为拒绝条件。
- 对 Phase 3：class 构造器与方法 `length`、TS helper 名称、async 函数 arity 都可能被观察。
- 结论：**部分已观测**。计划文本（`docs/capability-enhancement-parallel-plan.md:27`、`47`）把它整体说成“不观测”，比实现更保守；这不会导致错误放行，但会误导实现。正确表述见 §7。

### 3.6 symbol 身份

- 现状：序列化只保留 `description`（`packages/engine/src/shim/prelude.ts:879-881`），宿主用 `Symbol(description)` 重建（`packages/engine/src/runtime/serialize.ts:52-54`）；全局 symbol 键用 `String(symbol)` 记录（`packages/engine/src/snapshot.ts:122-132`）。两个同 description 的 symbol 不可区分，well-known symbol 的身份也不可证。
- 对 Phase 2：派发表若用 symbol 键，解析器必须拒绝（只接受静态 string/number 键）。
- 对 Phase 3：迭代协议、class 的 `Symbol.iterator`/`Symbol.hasInstance`/`Symbol.toStringTag`、bundler interop 都受影响；async 的 `Symbol.asyncIterator` 同理。
- 结论：**部分可补**（可达值符号枚举 + well-known 名编码）；内部状态仍不可见，必须静态守卫。

### 3.7 数组空洞

- 现状（P2-D 已实现）：`arrayNode` 用 `i in value` 判断元素是否存在，真实 hole 编码为 `{ type: "hole" }`（`packages/engine/src/shim/prelude-serializer.ts` 的 `arrayNode`）；宿主 `serialize.js` 把 hole 节点还原为真实空洞（`packages/engine/src/runtime/serialize.ts:221-232`）；`describeObservable` 输出 `[hole]`（`packages/engine/src/describe.ts:11-13,128`）。因此 `[ , 1 ]` 与 `[undefined, 1]` 在完成值指纹中可区分，密集数组输出不变。
- 对 Phase 2：`table[state]` 的 `in` / `undefined` 语义现在参与指纹；稀疏派发表不再只能靠静态拒绝，但仍需静态守卫保证表唯一、键读取无副作用、无 getter/Proxy。
- 对 Phase 3：ES6 spread/解构、bundler 数组合并/扁平化仍必须在变换中保持 hole 语义；运行时观测现在能发现把 hole 物化成 `undefined` 的错误，但不会替代“不得引入 hole 语义差异”的变换守卫。
- 结论：**已补观测**（`packages/verification/src/engine/array-holes.test.ts` 覆盖密集 / 稀疏 / `new Array` / delete / length 截断）。后续不再把数组空洞列为 limitations；相关能力只需在变换层保持 hole 语义。

### 3.8 环境内部状态

- 现状：`snapshot` 只检查固定 `watchNames` 的存在性/`typeof`/函数 `name+length`（`packages/engine/src/snapshot.ts:51-67`、`134-150`），再加少数成员（`Object.keys`、`JSON.stringify`、`Math.random`、`Math.min`、`console.log`）的描述符类型（`packages/engine/src/snapshot.ts:151-157`）。它不深入原型、不比较方法实现、不检测深层的 `Promise`/`Array` 猴补丁。
- 对 Phase 2：如果派发表依赖被猴补丁的 `Array.prototype` 方法（`map`/`join`/`slice`），指纹可能看不到差异。已有静态 taint 能标记原型写入（`packages/core/src/utils/globals.ts:112-128`），但只对部分候选生效。
- 对 Phase 3：async 必须证明 `Promise`/`then` 未被改写；bundler 与 TS helper 可能引入/移除 polyfill 或内建调用。
- 结论：**只能部分补**（扩大白名单、哈希原型描述符）；安全路径是静态拒绝内建/原型写入，async 仅接受“无猴补丁”的子集。

### 3.9 栈帧

- 现状：指纹明确排除 `stack`（`packages/engine/src/equivalence.ts:143`；`docs/restore-spec.md:71`）；`rebuild` 在检测到 `.stack` / `captureStackTrace` 时只记录 limitation（`packages/restore/src/rebuild.ts:674-716`），不拒绝。
- 关键点：源码改写必然改变行列号，因此“栈等价”不可证。但若程序**使用栈影响可观测结果**（例如把 `stack` 写进日志/返回值），该结果本身会进入指纹并判 `different`。真正危险的是“栈影响内部判断但不进入指纹”的情形。
- 结论：**不可补全**；必须作为声明限制，并对导致栈相关控制流变化的候选拒绝或保持顺序。不能把 `source-text-not-preserved` 当成“已验证”。

### 3.10 非 Error 抛出值

- 现状：非 Error 对象只读自有数据字符串 `name`/`message`（`packages/engine/src/runtime/quickjs.ts:744-762`）；数组只记录 `length`（`packages/engine/src/runtime/quickjs.ts:690-691`）；其他字段不观测。`result.js` 的 vm 路径同样只部分描述（`packages/engine/src/runtime/result.ts:27-67`）。
- 对 Phase 2：内联/解包必须原样保留 throw 位置与抛出值；如果抛出值有隐藏字段且被调用方检查，指纹会漏。保守做法：拒绝函数体内含非原始值 `throw` 的间接内联。
- 对 Phase 3：async 重构把同步 `throw` 转成 rejected Promise；自定义 rejection reason 的部分观测是风险点。class 构造器抛对象同理。
- 结论：**可部分补**（让 guest 安全序列化抛出值）；补之前必须静态守卫。

---

## 4. Phase 2（间接跳转 / 间接调用）阻断结论

Phase 2 的判定以 `docs/capability-enhancement-parallel-plan.md:450-470` 为准。Gate G1 是 Phase 1 C4 ACCEPTED。

| 任务 / 能力 | 结论 | 依赖盲区 | 是否必须先补观测 | 必须静态拒绝的条件 |
| --- | --- | --- | --- | --- |
| P2-A 间接 callee 解析器（`indirect-callee.js`） | **可以直接做（保守子集）** | 函数内容、`this/arguments`、身份、accessor | 否 | 多到达定义、可变绑定、getter/Proxy、`call/apply/bind`、`this` 敏感、函数身份逃逸、递归/体积预算（`docs/capability-enhancement-parallel-plan.md:464`） |
| P2-B 间接跳转解析器（`indirect-jump.js`） | **可以直接做，但需补“稀疏表/符号键”守卫** | accessor、symbol、可变表（数组空洞已由 P2-D 观测） | 否 | 唯一常量表、无副作用键读取、无动态写、无 getter/Proxy、只接受 string/number 键；`state = table[state]` / `while(true) switch(state)` 结构约束 |
| P2-C 语料 harness 扩展 | **可以直接做**（与观测无关） | 无 | 否 | — |
| P2-D 观测扩展（按需） | **已完成：数组空洞观测** | 数组空洞 | 已实现（`packages/verification/src/engine/array-holes.test.ts`） | symbol 枚举仍未补，symbol 键表继续静态拒绝；不要试图“观测函数体/原型身份” |
| P2-E/F 间接调用 / 跳转接入 | **可以接入**，每个解析点必须写 decision | 所有相关盲区 | 否（守卫齐全时） | 同 P2-A/P2-B；每个 accept 必须有对应 refuse 用例 |
| 函数身份 / `name`/`length` 逃逸的内联 | **不能靠运行时证明** | 函数内容、`name/length`、prototype | 否（不可补） | 必须静态拒绝“函数值作为实参/返回值/回调逃逸，或被 `toString/name/length/prototype/instanceof` 观察” |
| 带 `this`/`arguments`/`new.target` 的函数内联 | **必须静态拒绝** | `this/arguments` | 否（不可补） | 函数体出现 `ThisExpression`、`arguments`、`MetaProperty(new.target)`、`super` 即拒绝（现有 inline 已如此：`packages/restore/src/transformer/inline/expression-purity.ts:12`、`53`） |
| 非 Error 抛出值的函数内联 | **必须先补观测或静态拒绝** | 非 Error 抛出值 | 建议补观测；否则拒绝 | 函数体含 `throw` 且抛出值非原始值/Error → 拒绝 |
| `call/apply/bind` 目标 | **必须静态拒绝** | 绑定/身份 | 否 | callee 链出现 `.call/.apply/.bind` 即拒绝（已有部分注释：`packages/restore/src/transformer/inline/resolve-function.ts:267`） |

**Phase 2 总判断**：不存在“必须先有一定能做的运行时观测才能启动”的硬阻塞；P2-A/P2-B/P2-C 可以立即开工。数组空洞观测已由 P2-D 落地，稀疏派发表从“只能拒绝”升级为“可证”；其余盲区仍必须用静态守卫拒绝，且守卫是必需的，不是可选的。

---

## 5. Phase 3（bundler / ES6+ / async / class / TS helper）阻断结论

Phase 3 的判定以 `docs/capability-enhancement-parallel-plan.md:474-497` 为准。Gate G2 是 Phase 2 集成通过。

| 任务 / 能力 | 结论 | 依赖盲区 | 必须先补观测 | 必须静态拒绝 |
| --- | --- | --- | --- | --- |
| P3-A 契约扩展（允许内部绑定） | **可以直接做**（结构契约，不是观测） | 无（但 `programBindings` 会阻止提升顶层绑定） | 否 | 仍须保持 `directives` / `moduleLinkage`；扩展契约需显式设计（`packages/restore/src/model/contract.ts:17-25`、`39-66`、`155-205`） |
| P3-B 观测扩展（描述符 / name / length） | **可以做，但不能承诺补全** | 非枚举、accessor、name/length、symbol（数组空洞已由 P2-D 观测） | 是（class 的前置） | prototype/构造器身份、函数体、环境内部状态仍不可补；这些继续静态拒绝 |
| P3-C 语料自动发现 | **可以直接做** | 无 | 否 | — |
| P3-D Webpack unpacking | **可直接做 CJS/IIFE 子集** | 非枚举（`__esModule`，已由 P3-B 观测）、函数身份、环境内部状态、动态 `require` | 否（守卫齐全时） | 动态 `require`、异步 chunk、ESM 输出、getter 导出、原型/内建写入；输出必须仍是 script |
| P3-E Browserify unpacking | **可直接做 CJS/IIFE 子集** | 同 P3-D；shim 语义 | 否 | 非静态 `require`、不可解释 shim、原型/内建写入、ESM |
| P3-F ES6+ syntax recovery | **受限可做** | accessor、symbol、prototype、`this/arguments` | 否（数组空洞已观测） | sparse array 的 spread/解构必须保持 hole 语义；对象 accessor、class/identity、`super`/`new.target`、迭代协议（symbol 未补前）仍拒绝 |
| P3-G Async/await reconstruction | **受限可做（仅原生 Promise）** | 环境内部状态（Promise 猴补丁）、accessor（thenable）、非 Error rejection | 建议补非 Error rejection 观测 | 自定义 thenable、`Promise.prototype.then` 改写、`Promise`/微任务猴补丁、非原生调度；rejection 值必须可观测或拒绝 |
| P3-H Class reconstruction | **被阻断：必须先补观测 + 静态拒绝** | prototype/构造器身份、描述符、name/length、symbol、`new.target` | 是（P3-B） | `instanceof`、`constructor`、`prototype`、`getPrototypeOf/setPrototypeOf`、`Reflect.construct`、`Object.create`、`Symbol.hasInstance`/`Symbol.toStringTag`、方法 `.name/.length` 读取、`new.target`、accessor 描述符 |
| P3-I TS helper recovery | **受限白名单可做** | accessor、迭代/symbol、prototype、async/Promise、非 Error throw | 视 helper 而定（`__awaiter`/`__generator` 依赖 async 观测前提） | `__decorate`/`__param`/`__metadata` 排除；`__extends` 需 prototype/identity 守卫；`__assign`/`__rest`/`__spreadArray`/`__read` 需 getter/迭代器守卫，并在变换层保持 hole 语义 |
| JSX / source map | **默认排除** | 宿主语义 / 外部元数据 | 不可由运行时等价补 | 只能做非语义证据 lane，不进 fail-closed 语义 lane（`docs/capability-enhancement-parallel-plan.md:49-50`） |

### 5.1 TS helper 逐项

计划限定白名单（`docs/capability-enhancement-parallel-plan.md:48`）。按观测盲区逐项判定：

| helper | 观测面 | 结论 | 必守条件 |
| --- | --- | --- | --- |
| `__awaiter` | Promise 微任务（已观测）、函数闭包（不可观测） | 受限可做 | 仅原生 Promise；无自定义 thenable；无 Promise 猴补丁；闭包 `this`/`arguments` 不被改写 |
| `__generator` | 生成器状态机（函数内容不可观测）、微任务 | 受限可做 | 只接受可静态展开的状态机；`yield`/`await` 求值顺序保持；无 `this`/`arguments` 逃逸 |
| `__assign` | accessor、symbol、非枚举、原型 | 受限 | 源对象无 getter/setter、无 symbol key、无 prototype 依赖；否则拒绝 |
| `__rest` | accessor、symbol | 受限 | 同上；解构/剩余属性不得触发 getter |
| `__spreadArray` | 数组空洞（已观测）、迭代协议 | 受限 | 保持 spread 的 hole 语义（空洞已由 P2-D 观测）；无自定义迭代器 |
| `__read` | 迭代协议（symbol）、数组空洞（已观测） | 受限 | 无自定义迭代器；保持解构 / 迭代的 hole 语义（P2-D 后无需仅因稀疏数组拒绝） |
| `__extends` | prototype / 构造器身份 | **必须静态拒绝或极窄** | 无 `instanceof`/`constructor`/`prototype` 观察；否则不做 |
| `__decorate` / `__param` / `__metadata` | 描述符、非枚举、原型元数据 | **排除** | 计划已排除（`docs/capability-enhancement-parallel-plan.md:48`）；不要放宽 |

---

## 6. 观测盲区 ≠ 可以静默通过

### 6.1 当前机制的真实语义

| 机制 | 实际作用 | 是否 fail-closed |
| --- | --- | --- |
| `equivalence.status === "inconclusive"`（截断 / 配置不一致 / 非 quickjs） | `decideStatus` 在 strict 下回退输入 | **是**（`packages/engine/src/equivalence.ts:113-119`；`packages/restore/src/restore.ts:428-441`） |
| `equivalence.status === "different" / "unstable" / "error"` | strict 下回退 | **是**（同上） |
| `audit.limitations`（restore.js 硬编码列表） | 仅输出披露，不参与裁决 | **否**（`packages/restore/src/restore.ts:207-235`、`387-442`） |
| `rebuild.audit.limitations`（`source-text-not-preserved` 等） | 仅输出披露 | **否**（`packages/restore/src/rebuild.ts:674-716`） |
| `UNOBSERVABLE_SENSITIVE_KINDS` + `rangeContainsUnobservableWrite` | 在生成 reduction 候选时静态拒绝覆盖不可观测写入的候选 | **是，但只覆盖部分候选类型**（`packages/restore/src/verified-reduction.ts:43-50`、`295-317`；`packages/restore/src/reduction-observability.ts:794-805`） |
| `collectUnobservableEffectStarts` 的调用边闭包 | 沿静态调用边把隐藏写入扩散到调用点 | **是，但依赖静态可解析边**；无法解析的边只记 `unresolved-hidden-effect-edge`（`packages/restore/src/reduction-observability.ts:14-35`；`docs/restore-spec.md:152`） |
| inline / IIFE 分析的 `this`/`arguments`/unsafe 节点拒绝 | 防止内联改变绑定语义 | **是**，但只覆盖内联相关形状（`packages/restore/src/transformer/inline/expression-purity.ts:12`、`53`；`packages/restore/src/iife-reduction.ts:6-18`、`310-351`） |

结论：**只有“截断/不同/不稳定”与静态守卫是门禁；“limitations 文本”不是门禁。** 任何新能力如果只往 `limitations` 里加一条，就属于“观测盲区被静默通过”。

### 6.2 一个候选要进默认路径，必须逐条满足

沿用计划的五条（`docs/capability-enhancement-parallel-plan.md:29-35`），并落到可执行检查：

1. 输入是可执行 **script**；module 输入直接 `module-source-not-executable` 回退（`packages/restore/src/restore.ts:93`、`136`）。
2. 变换前后都能在 quickjs 封闭运行时稳定重放（`replays >= 2`；`packages/engine/src/equivalence.ts:94-119`）。
3. 变换改变的观测面在指纹覆盖范围内（第 1 节）。
4. 覆盖不到的观测面，必须有静态守卫证明“该面未被使用”（第 2 节“若不能”列）。
5. 任一条不满足 → 拒绝或排除；**不允许**只记 limitation 就放行。

### 6.3 具体风险点（必须在 Phase 2/3 实现时处理）

1. **`limitations` 与 `status` 脱钩**：`status: "verified"` 仍可能带 `non-enumerable-state-not-observed`、`prototype-identity-not-observed` 等字符串（`packages/restore/src/restore.ts:244`）。验收时不能把“有 limitation”当作“已排除风险”；同时注意 P3-B 后 `non-enumerable-state-not-observed` 只应覆盖环境对象内部状态，结果图 / 新全局已观测，代码侧待收窄文案。
2. **reduction 静态守卫的类型覆盖不完整**：`UNOBSERVABLE_SENSITIVE_KINDS` 只含 `inline-iife-expression`、`remove-declarator`、`remove-statement`、`stub-function-body`、`stub-initializer`、`unwrap-if-assignment`（`packages/restore/src/verified-reduction.ts:43-50`）。`hoist-iife-initializer`、`hoist-iife-assignment`、`unwrap-iife`、`unwrap-iife-return`、`strip-initializer`、`inline-simple-functions` 不经过 `rangeContainsUnobservableWrite`。其中 IIFE 解包允许包含调用/赋值（`packages/restore/src/iife-reduction.ts:6-18`、`310-351`），若其体内有原型写入，理论上存在“指纹看不到 + 静态守卫不触发”的接受路径。新增能力接入前应把“哪些候选类型必须走不可观测写入检查”显式枚举，并为每种类型补 accept/refuse 用例。
3. **数组空洞已由 P2-D 观测**：guest `arrayNode` 用 `i in value` 编码 hole，宿主解码与 `describeObservable` 保留 `[hole]`；不要继续把数组空洞写成 limitation。仍需在 spread / 解构 / 查表扁平化等变换中保持 hole 语义，并补 accept / refuse 用例证明 `[ , 1 ]` 与 `[undefined, 1]` 不被混淆。
4. **symbol / 环境内部非枚举 / accessor 的写入可能完全不可见**：结果图与新全局的非枚举自有属性已由 P3-B 观测（`prelude-serializer.js:245-288`、`snapshot.js:104-255`），但环境对象内部状态仍只看固定白名单；symbol 身份仍不可证，accessor 的实际调用次数 / 顺序也不可见。静态 taint 能覆盖一部分（`packages/core/src/utils/globals.ts:112-128`、`249-259`、`275-306`），新增 pass 必须自己声明并复用这层检查。
5. **guest 序列化标签可伪造**：`safeTag` 受 `Symbol.toStringTag` 影响（`packages/engine/src/shim/prelude.ts:812-818`），`typedNode` 读取 guest 的 `constructor.name`（`packages/engine/src/shim/prelude.ts:1014-1027`）。这意味着“两个不同行为被序列化成相同标签”在理论上可行。依赖类型标签的放行条件应加结构守卫，或先加固序列化器。
6. **prototype 身份不可能靠观测成为接受条件**：class 重构必须走“静态证明无人观察身份”，不能走“运行时等价所以接受”。

### 6.4 新能力的验收要求（建议写入各 brief）

每个 Phase 2/3 能力至少要有：

- 一个 **accept** 用例：盲区安全，`equivalent`，decision 记录 `accept`；
- 一个 **refuse** 用例：触碰盲区（如 getter 表、函数逃逸、稀疏数组、原型写入、非 Error throw），必须 `reject` 或 `inconclusive`，**不能**是 `verified`；
- 一个 **fail-closed** 用例：截断 / 超预算 / 静态不可解析边，必须回退；
- 一个 **limitation 对照**：证明该用例不会仅凭 `limitations` 就通过。

---

## 7. 与现有 brief / 文档的不一致（未决风险）

这些不是“接口不一致导致无法调研”的阻塞项，但需要集成阶段修正文档或补守卫。

| 不一致 | 现状 | 影响 | 建议 |
| --- | --- | --- | --- |
| 计划称函数 `name/length` “不观测” | 实现中函数值序列化含 `name/length`（`packages/engine/src/shim/prelude.ts:889`），snapshot 也记录（`packages/engine/src/snapshot.ts:65`、`148`） | 计划文本比实现保守；不会导致错误放行，但会让 P3-B 的目标描述失准 | 把表述改成“部分观测：仅序列化边界；accessor 返回值 / 读取行为不可见；结果图非枚举属性已由 P3-B 观测”（`docs/capability-enhancement-parallel-plan.md:27`、`47`） |
| `non-enumerable-state-not-observed` 与 P3-B | P3-B 已观测结果图 / 新全局的自有非枚举属性及 descriptor flags；`restore.js` 仍使用旧 limitation 名 | limitation 会让人误以为结果图非枚举差异仍不可见 | 代码侧收窄为“环境对象内部非枚举状态”或改名；本文件与 restore-spec 已按新观测面描述 |
| `deep-log-preview-truncation-unflagged` 与 `log-text-ending-in-ellipsis-inconclusive` 并存 | `closed.js` 会把以 `…` 结尾的日志判 `truncated`（`packages/engine/src/closed.ts:188-189`）；但 `restore.js` 仍列出“ unflagged”（`packages/restore/src/restore.ts:220`） | 两条 limitation 语义重复/矛盾，可能让人误以为深层预览是静默的 | 明确：预览截断通过 `…` / `droppedLogs` 检测并转 `inconclusive`；若仍有未标记路径，才保留 “unflagged” |
| `function-values-opaque` 与 `name/length` 观测 | 函数体不可见，但 `name/length` 可见 | 与上一条同源 | 拆分 limitation：`function-body-opaque` + `function-name-length-partial` |
| `environment-internals-not-observed` 与固定白名单 | snapshot 确实观测部分环境（`watchNames` + 少数成员，`packages/engine/src/snapshot.ts:51-67`、`151-157`） | 表述容易让人以为“完全没看环境” | 改为“environment-internals-partially-observed”，并列出白名单 |
| reduction 静态守卫类型覆盖 | `UNOBSERVABLE_SENSITIVE_KINDS` 未包含 IIFE 提升/解包类候选（`packages/restore/src/verified-reduction.ts:43-50`） | 存在理论上的静默接受路径 | 在新增能力前显式审计每种候选类型的盲区检查，补 refuse 用例；不在此文档中改代码 |
| 计划 §0.1 与 §0.2 的“验证器不观测”是概括性表述 | 实际是“部分观测 + 部分 fail-closed + 部分纯披露”三态 | 容易被误读为“所有盲区都不可用”或“所有盲区都安全” | 以本文第 1/6 节的观测面与门禁表为准 |

---

## 8. 给 Phase 2/3 的最小行动清单

1. **Phase 2 开工前**：复用并扩展 `rangeContainsUnobservableWrite` 思路，为间接 callee/jump 解析器定义明确的拒绝原因枚举（与 `docs/capability-enhancement-parallel-plan.md:464` 对齐）；为每个原因写 refuse 用例。
2. **Phase 2 观测（已完成）**：P2-D 已在 guest `arrayNode` 用 `i in value` 编码 hole，并在 `serialize.js` / `describe.js` 保持 hole 语义（`packages/engine/src/shim/prelude-serializer.ts` 的 `arrayNode`、`packages/engine/src/runtime/serialize.ts:221-232`、`packages/engine/src/describe.ts:11-13,128`）。稀疏派发表已从“拒绝”升级为“可证”；后续只需在变换层保持 hole 语义。
3. **Phase 3 开工前**：先做 P3-B 的**描述符 + name/length + symbol** 观测扩展；同时明确 prototype/构造器身份永不由观测放行。
4. **Async**：把“原生 Promise、无 thenable、无猴补丁、可观测 rejection”写成硬前提；不满足即拒绝（`docs/capability-enhancement-parallel-plan.md:46`）。
5. **Class**：在 P3-B 完成前不要启动；启动后仍只做“无人观察身份/描述符/name/length”的窄子集。
6. **Bundler**：只做 CJS/IIFE 静态工厂图；动态 `require`、异步 chunk、ESM、getter 导出、原型/内建写入一律拒绝。
7. **TS helper**：按 §5.1 白名单逐项守卫；`__decorate`/`__param`/`__metadata` 保持排除。
8. **验收**：每个能力的 accept/refuse/fail-closed 三件套必须包含“盲区被触碰时必须拒绝”的用例；`limitations` 不能替代拒绝。

---

## 9. 参考索引

- 规格：`docs/restore-spec.md:70-90`（R3 观测面与明确不观测）、`docs/restore-spec.md:131-164`（R5 验证驱动 reduction 与静态拒绝）、`docs/clean-spec.md:254-268`（clean 不保证项）
- 运行时：`packages/engine/src/closed.ts:101-210`、`266-290`；`packages/engine/src/equivalence.ts:94-152`；`packages/engine/src/snapshot.ts:14-198`；`packages/engine/src/describe.ts:22-170`；`packages/engine/src/runtime/serialize.ts:22-327`；`packages/engine/src/shim/prelude.ts:28`、`795-818`、`871-1088`、`1169-1200`；`packages/engine/src/runtime/quickjs.ts:609-762`
- 还原编排：`packages/restore/src/restore.ts:57-238`、`387-442`；`packages/restore/src/rebuild.ts:674-716`；`packages/restore/src/verified-reduction.ts:43-50`、`286-317`；`packages/restore/src/reduction-observability.ts:14-35`、`794-805`；`packages/core/src/utils/globals.ts:112-416`；`packages/restore/src/model/contract.ts:17-66`、`155-205`
- 计划：`docs/capability-enhancement-parallel-plan.md:20-50`、`450-497`
