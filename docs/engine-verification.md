# 运行时引擎的验证与证明

**重放能比较给定环境中的可观测行为，不能证明浏览器等价。审查时先确认隔离假设，再核对观测覆盖和截断信号。**

本文记录 `packages/engine/src` 的威胁模型、证明义务、证据结构，以及**明确不在证明
范围内**的性质。目标是把「可证明的工程不变量」与「不可判定的浏览器等价性」
严格分开。

## 1. 威胁模型

被执行的 guest 代码是不可信的，可能：

- 枚举 `globalThis`、函数 `toString`、原型链、错误栈；
- 通过 `constructor.constructor` 一类路径尝试触达宿主；
- 通过 getter / Proxy 陷阱在序列化阶段执行代码或制造死循环；
- 构造超深、超宽、超长的返回值或日志；
- 覆盖全局、内建原型、引导期函数名；
- 用定时器 / 时钟 / 随机数做环境一致性检测。

宿主侧（分析工具）需要保证：宿主进程、文件系统、网络、Node 对象不因 guest 代码而暴露；分析过程在有限时间/内存内终止；同一输入可复现。

## 2. 分层与信任边界

| 层 | 代码位置 | 是否可信 | 边界说明 |
| --- | --- | --- | --- |
| 宿主编排 | `packages/engine/src/sandbox.ts`、`packages/engine/src/runtime/` | 是 | 只通过序列化树接收 guest 数据 |
| 注入的 shim 源码 | `packages/engine/src/shim/prelude.ts`、`packages/engine/src/shim/installers/` | 是（生成期） | 一旦注入即受 guest 篡改影响 |
| guest 代码 | 用户样本 | 否 | 只能看到 shim 暴露的表面 |
| 隔离引擎 | QuickJS-NG（quickjs-wasi）/ Node vm | 取决于 | QuickJS 强隔离；vm 弱隔离 |

关键点：**shim 注入后与 guest 同处一个 realm**，因此它不可能对 guest 保密自己
的存在；能保证的是「用户代码执行期间不存在引导残留」以及「返回值/日志不携带
宿主引用」。

## 3. 证明义务（Proof Obligations）

### PO-1 宿主隔离（QuickJS）

- 声明：guest 无法通过任何标准 JS 反射路径取得宿主对象。
- 依据：guest 运行在 WASM 线性内存中的独立 QuickJS 堆；宿主只通过 `context.evalCode` / `callFunction` 传入字符串与 guest handle，不注入宿主对象。宿主侧捕获句柄仅在创建实例的私有 `WeakSet` 中登记，其他实例或后端的句柄无法触发该实例的 guest 调用，不影响独立堆隔离声明。

### PO-2 无痕引导

- 声明：用户代码执行期间 `globalThis` 上不存在 `__cj_*` 属性或符号。
- 依据：引导期只把捕获函数挂到全局，宿主取走引用后立即 `delete`；随后才执行
  用户代码。宿主调用序列化时使用捕获引用，而非重新读取全局。捕获句柄归属按实例隔离：每个运行时实例持有私有 `WeakSet`，只在函数捕获成功且临时全局属性已移除后登记；`invokeCaptured` 在调用目标前先检查实例存活与归属，外来 / 伪造 / 同后端其他实例 / 跨后端 / 来源或调用方已销毁的句柄返回 `{ ok: false, truncated: true }` 且不执行目标（`packages/verification/src/wave6-engine-runtime.test.ts` 两后端共享契约、`wave8-engine-quickjs-vm.test.ts` 跨后端用例）。QuickJS 仍额外校验 VM 身份与释放状态，`vm` 的弱隔离边界不变。

### PO-3 栈不泄漏宿主

- 声明：guest 可见的 `Error.stack` 采用 V8 浏览器格式，不含宿主绝对路径、 `node:` 模块名、`quickjs` / `cj-engine` 等解释器痕迹。
- 依据：
  - 用户代码的脚本 URL 来自配置页面 URL（默认 `https://example.com/`），不再使用 `bundle.js`；
  - QuickJS 的 `Error.prototype.stack` 是访问器，包装后把 `at <anonymous> (url:1:2)` 改写为 V8 的 `    at url:1:2` / `    at fn (url:1:2)`；
  - `Error.captureStackTrace` 在两个运行时都删除；QuickJS 额外删除 `Error.prepareStackTrace`；
  - `vm` 仍用 `Error.prepareStackTrace` 过滤宿主帧（已知缺口，见 `packages/engine/src/README.md` 的已知限制）；引导后把 `Error.prepareStackTrace` 与 `Error` 全局绑定锁定为不可写 / 不可配置，guest 无法删除或覆盖过滤函数（`packages/verification/src/engine/stealth.test.ts` 覆盖篡改拒绝）；
  - 序列化 `Error` 时 `scrubStack` 再做一次过滤；宿主侧 `describeThrown` / `sanitizeMessage` / QuickJS `describeHandle` / `describeThrownObject` 只沿自有 / 原型数据描述符读取 `name` / `message` / `code`，不触发 guest getter / Proxy（`Proxy` 拒绝为 `Throw:object`、限定 32 跳并释放句柄），并按 `maxStringLength` 有界化抛出描述；vm 异步守卫改用宿主侧捕获的 guest realm 标记与 descriptor-only `stack` 检查，不再调用 guest `stack` getter；未捕获异常路径不再把宿主错误误判为 guest 错误，`unhandledRejection` 只在拒绝原因属于 guest realm 或 rejected Promise 具有 guest realm 标记时归入沙箱，宿主 rejection 不再被存活沙箱吸收（guest 原始值 rejection 通过 Promise realm 标记保留）；残余风险：quickjs-wasi 的 `JSException` 在解包 guest 异常时仍会读取 `name` / `message` / `stack`（第三方库内部行为，见 `packages/engine/src/README.md` 已知限制）。

### PO-4 确定性

- 声明：相同 `config + limits` 产生相同环境源码；相同配置的两次执行产生相同
  探针摘要。
- 依据：配置只含 JSON 数据；`mulberry32` 源码由同一实现注入；对象 key 顺序在
  构建期固定。
- `packages/engine/src/runtime/normalize.ts` 的 `normalizeResultPayload()` 只经自有数据描述符解码合法的序列化树与严格 boolean 截断标记；嵌套 / 类型截断传播到结果，格式错误、accessor / Proxy 或敌意 payload 失败关闭为 `{ value: undefined, truncated: true }`；定时器排空 / 日志排空同样严格，日志畸形失败关闭并记 `dropped`。
- `packages/engine/src/runtime/serialize.ts` 的宿主解码不使用 guest 数组方法或 `Symbol.iterator`，避免宿主解码触发被 guest 改写的原型方法；宿主解码同样执行深度 / 条目 / 字符串上限，typed array 的字符串项也受 `maxStringLength` 约束（`packages/verification/src/engine/runtime-boundary-guards.test.ts`）。
- `packages/engine/src/hash.ts` 的 `stableStringify` 按 UTF-16 码元比较键顺序（不依赖宿主 locale），并用自有可枚举数据属性写入 `__proto__` 键，避免宿主原型污染与键丢失（`packages/verification/src/engine/engine.test.ts`）。
- `packages/engine/src/shim/environment.ts` 的 `CLEANUP_SOURCE` 由 `bootstrapGlobals()` 生成，两个运行时启动后删除同一组临时全局变量。
- `browserScriptUrl()` 从 `config.location.href` 派生用户代码的脚本 URL，只接受可解析的 `http(s)` URL，否则回退到 `https://example.com/`。
- `vm` 调用桥的临时参数不再写为 `globalThis` 自有属性，而由继承载体隐藏，封闭运行时快照不暴露临时名且保持确定性（`packages/verification/src/engine/descriptors.test.ts`）。
- vm 超时归因要求原生 `Error` 且宿主单调耗时达到 `timeoutMs - min(5, timeoutMs * 0.1)` ms（容忍 watchdog 毫秒计时器提前触发）；未耗尽宿主超时预算的 guest 伪造 `code: "ERR_SCRIPT_EXECUTION_TIMEOUT"` 不再被报告为超时，真实 `runInContext` 超时仍稳定识别；真实耗尽预算后的伪造 code 仍可能保守报告为超时（见 `packages/engine/src/README.md` 已知限制；`packages/verification/src/engine/runtime-boundary-guards.test.ts`）。
- 解码沙箱 `prepareReplays` 独立记录已重放源码，不复用单次 `prepare()` 的缓存结果；重放请求在预算内始终执行两个全新 VM 的 `Object.is` 一致性检查并计入重放预算，预算不足时失败关闭而不执行。
- 解码沙箱重放：同一源码在两个**全新 VM** 中各执行一次，只有两次结果 `Object.is` 完全一致才接受；任一失败 / 超时 / 非原始值 / 不一致都缓存为
  拒绝，绝不在两个结果中挑选。verified clean 通过 `doubleRunDirect` 把同一规则也应用到普通解码器执行。QuickJS 沙箱对并发执行数与字节预算预占并在超限时失败关闭；重放缓存以重放请求为权威，不复用单次执行缓存；失败消息统一按 `maxStringLength` 清洗。已释放沙箱后续失败统一标记 `truncated: true` 且 `code: null`，`takeAsyncError` 返回 null。
- 第六轮加固：`packages/engine/src/runtime/vm.ts` 的调用桥改用顶层 `this[...]` 与带超时 / 删除校验的 descriptor-safe 捕获，异步错误按 sandbox realm / sink 隔离；`packages/engine/src/runtime/quickjs.ts` 的 `captureGlobal` 使用 descriptor-safe `getFunction`、中断预算与删除验证，并在调用捕获句柄前校验 VM 身份 / 释放状态，symbol throw 读取引擎符号描述；`snapshot.ts` 对定时器延迟只归一化一次、使用 descriptor-chain 与 baseline getter / 身份检查读取快照；`serialize.ts` 校验协议数组 / typed array / 对象必需字段、用非枚举 host symbol 区分解码 Error 与普通对象并清洗宿主栈；`describe.ts` / `result.ts` 修正解码错误与 Proxy 函数分类；`equivalence.ts` 比较两侧 config/runtime，`hash.ts` 遵循 JSON `toJSON` / 装箱原始值 / 受控循环 TypeError 与自有 `__proto__` 语义。`packages/engine/src/shim/config.ts` 丢弃 unsafe key 并由 href 派生 location 字段；shim prelude / serializer 使用捕获品牌检查、descriptor-safe stack 与严格 atob 填充；Date 原型链、`setFullYear`、Intl 小数 / 紧凑 / 货币 / UTC / Collator、事件 capture 身份、网络标签、WebAPI / Storage 删除与 probe 配置感知修正；probe digest 加入 `valuesHash`，`packages/engine/src/runtime/quickjs-wasi.ts` 拒绝非法 `maxStackSize`。
- QuickJS `packages/engine/src/runtime/dump.ts` 的节点上限按显式 limits 计算并夹在硬上限（`MAX_DUMP_NODES_HARD = 16_777_216`、深度 512、条目上限 1_000_000）内；协议深度 / 条目预算覆盖 descriptor 包装层，超长字符串 / 键、循环、宽度 / 节点溢出与不支持值均 fail-closed 返回 null，数组空洞计为一个节点并转为 `undefined`。

### PO-5 资源边界

- 声明：执行受 `timeoutMs` / `memoryLimitBytes`（QuickJS）/ `maxSourceLength` / `maxResultDepth` / `maxResultEntries` / `maxStringLength` 约束。解码沙箱把 `timeoutMs` 换算为固定的 QuickJS 中断 tick 预算（`INTERRUPT_TICKS_PER_MS`），中断判定不读取墙钟，因此同一源码在不同机器 / 负载下得到同一结果。
- 解码重放额外受 `maxReplaySourceLength` / `maxReplayExecutions` / `maxReplayTotalBytes` 约束；预算耗尽后剩余候选一律拒绝（fail-closed）。
- 宿主侧解码与错误 / 日志 / 异步错误描述统一执行运行时 `limits`（深度、条目、字符串长度，含 typed array 字符串项）；超限会置 `truncated`，失败路径保留截断标志与 `droppedLogs`。QuickJS 结果 / 日志 / 定时器排空经 `packages/engine/src/runtime/dump.ts` 的 descriptor-safe dump 读取，不触发 guest getter / Proxy / 原型读取；超限 / 循环 / 不支持值失败关闭返回 null 而非截断；dump / 解码的协议深度与条目预算计入 descriptor 包装层（含 accessor 协议字段与 property 包装），直接嵌套 property 包装失败关闭；解码沙箱只接受原始值，失败消息按 `maxStringLength` 有界化。
- 依据：QuickJS 中断处理器与内存限制；vm `runInContext` 超时；序列化器显式
  深度/条目/字符串上限；序列化调用本身也在超时保护内；宿主 `normalize` / `result` / `serialize` 边界只读数据描述符并执行同一 limits。拒绝外来 / 伪造 / 跨实例 / 跨后端 / 已销毁句柄时在调用目标前返回，不消耗 guest 执行预算，且标记 `truncated: true`。

### PO-6 结构和 native 伪装

- 声明：主要接口的标签、原型、构造器、arity、`Function.prototype.toString` 形状与浏览器基线一致。
- 依据：`Symbol.toStringTag`、`Window.prototype` 链、WebIDL 必备参数个数、 WeakSet 驱动的 `toString` 伪装、concise method（无 `prototype`）；QuickJS 的多行 native 源码统一改写为 V8 单行格式。

### PO-7 跨运行时一致性

- 声明：与隔离策略无关的观测面在 `quickjs` 与 `vm` 上一致。
- 依据：两个运行时注入同一份环境源码（`environmentHash` 相等）；错误归一化（`name` / `message` / `code`、数组 / 函数 / 普通对象抛出描述、数值 code 字符串化）与有界错误 / 日志行为在两个运行时对齐（`packages/verification/src/engine/adversarial.test.ts`）；捕获句柄归属契约在两个运行时一致（合法句柄重复调用、外来 / 伪造 / 跨实例 / 跨后端 / 销毁实例拒绝均返回 `ok: false` 与 `truncated: true` 且不执行目标），同时保留各自信任边界：QuickJS 依赖独立堆与 VM 身份 / 释放 / 归属校验，`vm` 仅为宿主侧调用接口的归属防护，不构成安全边界；差异只在 `isolation` 类别（代码生成策略、`Error.prepareStackTrace` 的可观察性，以及 `vm` 将 `Error` 全局绑定与 `Error.prepareStackTrace` 锁定为不可写 / 不可配置）。

### PO-8 去特征面

- 声明：目标 profile 不暴露解释器专有全局；现代浏览器 API 的存在性、标签与 profile 相关属性与目标浏览器基线一致。
- 依据：
  - `stealth` 删除 `InternalError`（非 Firefox）、`SuppressedError`、 `DisposableStack`、`Float16Array`、`Iterator`、非隔离上下文的 `SharedArrayBuffer` / `Atomics`；
  - `platform` / `webapi` / `intl` 补齐 `Intl`、`structuredClone`、 `AbortController`、`Blob`/`File`/`FormData`/`FileReader`、`WebAssembly` 形状、`Notification`、`RTCPeerConnection`、`AudioContext`、`MessageChannel` 以及 HTML 元素 / Canvas 2D / WebGL 形状；
  - `navigator` 的属性存在性按 profile 分支（Chrome 的 `deviceMemory` / `userAgentData` / `connection`，Firefox 的 `oscpu` / `buildID`），`navigator.languages` 返回冻结数组；
  - `Date` 的本地时间方法、`getTimezoneOffset` 与 `Intl` 解析使用同一配置
    时区。

每条义务的证据来源如下；探针定义在 `packages/engine/src/verify/probes/`，lane 为 `packages/verification/src/vv/validate/engine.ts`：

| 义务 | 探针 | 测试 / lane |
| --- | --- | --- |
| PO-1 | `isolation.host-globals`、`isolation.constructor-escape`、`isolation.object-escape`、`isolation.no-host-require` | — |
| PO-2 | `isolation.bootstrap-traces` | `packages/verification/src/engine/adversarial.test.ts`（guest 伪造 `__cj_serialize` 后引擎仍正常） |
| PO-3 | `isolation.stack-no-host`、`isolation.stack-v8-shape` | `packages/verification/src/engine/stealth.test.ts` |
| PO-4 | — | `packages/verification/src/engine/property.test.ts`、`packages/verification/src/engine/probes.test.ts`、`packages/verification/src/quickjs-runtime.test.ts`（`prepareReplays` 确定性 / 非确定性）、`packages/verification/src/wave8-engine-quickjs-vm.test.ts`（F03 重放）；lane 的 `engine/determinism` |
| PO-5 | — | `packages/verification/src/engine/adversarial.test.ts`、`packages/verification/src/engine/formal.test.ts`（§4）、`packages/verification/src/wave8-engine-quickjs-vm.test.ts`（超时 / 内存耗尽与 Promise 租约释放） |
| PO-6 | `identity.*`、`native.*`、`isolation.native-source` | — |
| PO-7 | — | `packages/verification/src/engine/probes.test.ts`（排除 `isolation` 类别后两个运行时的 `digest` 相等）、`packages/verification/src/wave8-engine-quickjs-vm.test.ts`（异步拒绝归因与截断语义）；lane 的 `engine/differential` 与 `engine/environment-identity` |
| PO-8 | `isolation.engine-globals`、`identity.intl`、`identity.timezone-consistency`、`identity.browser-apis`、`identity.profile-presence`、`dom.element-classes`、`dom.canvas-surface` | — |

### PO-1..PO-7 第七轮加固补充

- `packages/engine/src/quickjs-sandbox.ts` 对构造选项做有限 / 有界归一化并冻结 limits（含 `stats()` 副本），同源码 `prepare` / `prepareReplays` / `evaluate` 使用 single-flight Promise，重放未完成前不会发布 direct 成功；引导脚本结果在 `finally` 释放并验证预期全局，中断预算只使用归一化值。
- `packages/engine/src/closed.ts` 要求 `core` / `timers` / `performance` shim 并通过虚拟时钟与 performance 探针（第八轮起 per-expression 探针最小化；`maxSourceLength` 不足以容纳探针或基线 `Object.keys(globalThis)` 不可读时失败关闭并抛出错误，setup 异常释放 sandbox；不再静默跳过探针）；`packages/engine/src/sandbox.ts` 使用粘性 disposal Promise 并检查全部委托方法的 disposed 状态。
- `packages/engine/src/shim/environment.ts` 按依赖顺序规范化 / 去重 shim；`packages/engine/src/shim/config.ts` 拒绝非数组 shim、非法 location scheme / 派生字段矛盾、非原始对象 / getter，并严格校验嵌套 section；`packages/engine/src/shim/installers/core.ts` 校验 bootstrap 变异后置条件，`crypto.ts` 使用真实 view 且单次读取字段，`storage.ts` 补齐 Proxy traps 与原型键保护，`timers.ts` 捕获初始 Promise / microtask 路径；`packages/engine/src/verify/runner.ts` 要求探针未截断 / 超时 / 异步错误、计入 digest 并恢复可变状态，`packages/engine/src/verify/probes/timing.ts` 使用相对时钟 / 状态无关采样。
- `packages/engine/src/runtime/{limits,normalize,dump}.ts` 归一化安全整数预算、限制 drain 计数，并在 dump 中按安全整数边界限制深度 / 节点 / 字符串与循环；`prelude-serializer.ts` 在 guest 端按 `maxStringLength` 截断日志文本。

### PO-1..PO-8 第八轮加固补充

- `packages/engine/src/runtime/{limits,normalize,dump,serialize,result}.ts` 对 timeout / 内存 / 栈 / 字符串 / 源码 / 重放 / 直接执行预算应用实用上限与正整数校验（`timeoutMs` ≤ 86_400_000、`maxSourceLength` ≤ 67_108_864、栈 ≤ 512 KiB、结果深度 ≤ 256、重放 / 直接执行 ≤ 100_000 与 256 MiB；`memoryLimitBytes` 与 `maxLogEntries` 保留允许零的非负语义），拒绝非正 decoder limits、指数级共享子树、超大 bigint 字符串（`MAX_BIGINT_BITS = 65_536`）与超限描述；`runtime/contracts.ts` 增加可选 `EngineEvaluation.asyncOnlyTruncated`；`packages/engine/src/runtime/{quickjs,vm}.ts` 校验无效 advance / drain 输入（直接运行时 `advance()` 抛 `TypeError`，drain 按上限裁剪并标记 truncated；sandbox facade 对非法参数失败关闭），捕获首个异步错误并把丢弃 / 溢出 / 定时器结算错误标记为截断，同时避免把宿主异常归因到 guest，QuickJS 拒绝 `strings: false` 与 `wasm: true` 的 `codeGeneration` 并校验畸形值。
- `packages/engine/src/closed.ts` 与 `packages/engine/src/equivalence.ts` 区分异步错误导致的 `asyncOnlyTruncated` 与硬截断：仅当两侧稳定且两侧均为 `asyncOnlyTruncated` 时，同指纹才判 `equivalent`、不同判 `different`，其余截断（硬截断或仅单侧异步截断）保持 `inconclusive`；`quickjs-wasi` 模块加载失败后清除 rejected 缓存以便重试，QuickJS setup 失败时释放 VM，`quickjs-sandbox.ts` 统一缓存淘汰与重放 / 直接执行预算。
- `packages/engine/src/shim/installers/{document,intl,intl-formatters,intl-types,network,platform,webapi,webapi-media}.ts` 使 Intl 格式化按解析 locale 本地化（数值 / 日期分隔符、复数与相对时间）、支持 cookie `expires` 过期删除，并把 Request / WebSocket / Worker / EventSource / DOMRect / MessageChannel / BroadcastChannel / Notification / WebRTC / MediaSource / DOMException 状态迁到 WeakMap 支撑的原型访问器；`packages/engine/src/verify/runner.ts` 与 `packages/engine/src/verify/probes/{identity,native,timing,types,state}.ts` 把完整探针定义哈希进 `PROBE_SET_HASH`、新增 guest 侧状态控制器以在 `begin` / `end` 间恢复 timer / cookie / storage / 内建与窗口状态、校验畸形 outcome / 日志条目 / 布尔标志、描述 Map / Set / typed array 内容、按 seeded entropy 验证 `crypto.randomUUID`，并依据配置校验 locale / plugin / native 实例访问器行为（`ProbeConfig` 新增可选 `locale`；`ProbeNavigatorConfig` 新增可选 `productSub` / `plugins`）。

### PO-1..PO-8 第九轮加固补充

- `packages/engine/src/runtime/quickjs-async.ts` 抽出 QuickJS 异步错误状态辅助：异步错误在多次 outcome 求值之间携带，`isHandled=true` 的处理后 rejection 仅按 Promise 句柄 `identity` 清除已记录的异步错误与异步截断（错误描述仅用于诊断），单个有界异步错误置 `truncated=true` + `asyncOnlyTruncated=true`，多个不同异步错误升级为硬截断；`packages/engine/src/runtime/quickjs.ts` 与 `packages/engine/src/runtime/vm.ts` 对齐该语义（vm 单个未处理异步错误同样置 `truncated` + `asyncOnlyTruncated`），定时器排空产生的新异步错误强制截断；`closed.ts` 按 `name` / `message` / `code` 去重已归因的跨结果异步错误信号，仅唯一错误时保留 `asyncOnlyTruncated`。`packages/engine/src/runtime/result.ts` 的 bigint 位预算改为 `ceil(maxStringLength * log2(10))` 并封顶 `MAX_BIGINT_BITS = 65_536`；`quickjs-sandbox.ts` 读取原始结果时执行该 bigint 限制，按数值大小计算缓存字节，超大 outcome 缓存为 `failure("result too large")`，缓存淘汰计入被替换条目的字节与条目数。
- `packages/engine/src/shim/installers/{intl,intl-formatters}.ts` 使 `DateTimeFormat` 的 `format` / `formatToParts` / `formatRange` / `formatRangeToParts` 使用实例解析后的 locale；`packages/engine/src/verify/probes/state.ts` 与新增 `packages/engine/src/verify/probes/intrinsics.ts` 快照 / 恢复内建构造器与原型（含符号键与原型链）的全部自有属性，并校验 timer / cookie / storage / window / global 状态是否确实恢复；`packages/engine/src/verify/runner.ts` 在状态恢复失败时以 `state-restoration-failed` 失败并停止后续探针。

### PO-4 / PO-5 / PO-7 第十轮加固补充（F03）

- `packages/engine/src/runtime/quickjs.ts` 的 `onUnhandledRejection` 使用 QuickJS 句柄 `identity` 关联 rejection 通知；句柄身份读取与 `dup()` 租约创建位于 `packages/engine/src/runtime/quickjs-async.ts`（`readQuickJSPromiseIdentity` / `retainQuickJSPromise`）。每个待处理未处理拒绝各自通过受控 `dup()` 引用持有 Promise 租约，防止值释放后身份被复用；待处理队列按到达顺序保存并限制为 `MAX_PENDING_ASYNC_ERRORS = 100`（PO-5），超限时保留首个可见错误、强制硬截断且不再持有新租约。`isHandled=true` 仅在身份匹配时移除对应项并释放租约；首个待处理错误被处理后按队列顺序提升下一个待处理错误，因此另一个未处理 Promise 不会被同名或不同名的已处理通知清除。身份或 `dup()` 不可用、描述变化或通知来自另一个 Promise 时失败关闭保留原错误；错误描述只用于诊断，不参与归因。
- 租约在成功处理、结果消费（`takeQuickJSOutcomeAsyncState` / `takeQuickJSAsyncError`）、状态重置、初始化失败与实例销毁时释放；多次拒绝、描述截断与超时 / 内存耗尽等资源超限仍保持硬截断规则。`packages/verification/src/wave8-engine-quickjs-vm.test.ts` 覆盖 F03 可变消息接受、同名 / 异名 Promise 的两种处理顺序、多次拒绝与截断描述硬截断、身份不可用失败关闭、长循环释放、重放、异常退出、超时 / 内存耗尽及待处理队列上限。

## 4. 形式化证明（z3）

`packages/verification/src/engine/formal.test.ts` 以整数模型（UNSAT 取反）证明时钟、源码长度、条目截断与定时器的一阶命题；命题原文见该文件。

这些证明覆盖的是抽象数学模型；浮点/溢出等实现细节由具体测试（含边界值）
覆盖。形式化证明不能替代实现对真实 JS 语义的测试，二者是互补关系。

## 5. 证据结构

`pnpm engine:verify` 先构建，再由 `packages/verification/src/engine/report.ts` 输出 JSON 证据；字段以该文件为准。

- 顶层 `environment` 比较两个运行时的环境源码哈希；
- `determinism` 比较两次全新 QuickJS 沙箱的探针摘要；顶层 `digest` 则是整个证据正文的哈希，不是重放摘要；
- `differential` 比较两个运行时排除 `isolation` 类别的 `sharedDigest`，只覆盖探针实际观测面；
- V&V 运行时，`validate/engine` 的 `checks`/`findings` 会进入仓库级证据链，
  与 `formal` / `statistical` 等 lane 一起被哈希串联。

## 6. 不可证明 / 不承诺的性质

### 6.1 浏览器不可区分性

“对所有检测脚本都与真实浏览器表现一致”等价于一个关于无界程序等价性的判定
问题，不存在可执行的完备证明。任何有限探针集只能证明“已列出的检测未被触发”。

### 6.2 暗桩与蜜罐

暗桩是刻意隐藏的检测逻辑。我们只能：

1. 把已知检测模式写成可审计探针；
2. 让失败显式（探针失败 / 差分失败），而不是静默通过；
3. 提供扩展点，使新发现的检测可以低成本加入。

不承诺零漏报。

### 6.3 `vm` 的隔离

`vm` 与宿主同进程、共享 V8 isolate 的部分能力，历史上存在多条逃逸路径。默认
配置关闭了字符串代码生成并把 `globalThis.constructor` 固定到 guest `Window`，显著缩小攻击面，但不构成安全边界证明。不可信样本必须使用 `quickjs`。捕获句柄归属检查只约束宿主侧的 `captureGlobal` / `invokeCaptured` 接口，不改变 `vm` 的弱隔离边界。

### 6.4 Web 平台完整性

`Intl`、`structuredClone`、`AbortController`、Blob/File/FormData、Canvas 2D、 WebGL、WebAudio、WebRTC、MessageChannel、customElements 等已提供**形状实现**：
原型、标签、构造器 arity 与常见返回类型对齐，但不执行真实图形、媒体或 WebRTC 协议；`WebAssembly` 只校验 magic/version 并支持空模块语义。读取真实
渲染像素、媒体轨道或执行非空 WASM 的检测仍会暴露缺口。这是“未实现完整
平台”，而不是“未证明”。

### 6.5 虚拟时钟的可见性

默认 `clock.mode = "virtual"` 使同步执行期间 `Date.now()` / `performance.now()` 不前进。依赖真实耗时差的反调试会把“0 毫秒”视为异常。 `clock.mode = "real"` 可以恢复真实耗时语义，但会放弃逐字节确定性；两种模式
不可能同时满足“可复现”与“与真实时间一致”，这是一个显式取舍。

### 6.6 网络实例的字段位置

`WebSocket` / `Worker` / `Request` / `Response` 的部分字段是实例自有属性，
而浏览器 WebIDL 通常把它们放在原型访问器上。`Object.hasOwn` / `Object.keys` 类检测可以发现差异；`EventTarget` / `XMLHttpRequest` / Storage 等已按原型或 WeakMap 方式处理。

## 7. 复现与审计

```bash
pnpm engine:verify                     # 独立证据
pnpm vitest run packages/verification/src/engine           # 单元 + 对抗 + 性质 + 形式化
pnpm vv                                # 全仓库 V&V（含 validate/engine）
```

所有探针定义都在 `packages/engine/src/verify/probes`，可逐条阅读其 guest 代码与宿主
预言机；不存在“隐藏的通过条件”。
