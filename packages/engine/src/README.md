# packages/engine/src — 运行时隔离 / 补环境

**结论：QuickJS 与 `vm` 都是宿主进程内运行时，不是防御敌对代码的安全沙箱；敌对输入必须依赖外部进程或容器隔离，引擎只校验调用方的隔离声明。封闭重放只证明在指定运行时与配置下观测到的行为，不证明浏览器等价或未观测行为；完整边界见 [明确不保证的事情](#明确不保证的事情)。**

```text
交付目标：在明确、可验证的边界内隔离执行程序并比较行为
│
├── 1. 运行时隔离     QuickJS（独立 WASM 堆）与 vm（弱隔离）的统一封装
├── 2. 补环境与确定性 shim / 探针 / 虚拟时钟 / 逐字节相同的环境源码
└── 3. 证据与限制     隔离、确定性、差分证据；只证明已观测范围，不承诺浏览器等价
```

`packages/engine/src` 是一个**独立于去混淆 pass** 的统一运行时封装，由以下目录 / 文件组成：

| 目录 / 文件 | 职责 |
| --- | --- |
| `sandbox.ts` | 统一沙箱入口 `createSandbox()`：解析配置、构建环境源码、创建运行时并取走引导函数 |
| `runtime/` | 隔离/执行引擎：`quickjs`（quickjs-wasi / QuickJS-NG）与 `vm`（Node）两个驱动；`quickjs-async.ts` 负责 QuickJS 异步错误状态跨结果携带、Promise 句柄身份读取与 `dup()` 租约创建 / 释放、按 `identity` 的已处理 rejection 清理，`normalize.ts` 统一结果树与截断标记解码，`limits.ts` 拥有资源预算 |
| `shim/` | 可配置补环境：以源码注入 guest，提供浏览器身份面、DOM、定时器等；`environment.ts` 统一清理源码与页面 URL 派生 |
| `verify/` | 对抗性探针 + 可哈希证据；同时被 Vitest 与仓库 V&V 使用；`verify/probes/intrinsics.ts` 负责内建自有属性（含 symbol）快照与恢复 |
| `closed.ts` / `snapshot.ts` / `describe.ts` | 封闭运行时：固定 seed / 虚拟时钟，执行后状态快照与行为指纹 |
| `equivalence.ts` | 重放、差分与行为等价判定 |
| `hash.ts` | 确定性 JSON 序列化与 SHA-256 证据哈希（`stableStringify` / `sha256` / `hashJson`） |
| `quickjs-sandbox.ts` | 受限 QuickJS 解码沙箱（异步预计算 + 同步读取；重放路径双 VM 确定性校验 + 资源预算；每次执行注入最小去特征引导） |
| `quickjs-wasi.ts` | 兼容再导出：WASM 加载器与 VM 创建的实现在 `runtime/quickjs-wasi.ts` |

设计目标不是“让任意样本永远无法识破”，而是把**可证明的属性**与**不可证明的
猜测**分开：隔离、无痕引导、确定性、资源边界都有对应证据；浏览器等价性不作
承诺（见文末）。

## 快速开始

```js
import { createSandbox } from "@cj/engine";
import { runProbes } from "@cj/engine/verify/index.js";

const sandbox = await createSandbox({
  runtime: "quickjs", // 默认；不可信样本请用这个
  profile: "chrome-120-macos",
  seed: 0x1234,
  limits: { timeoutMs: 1000, memoryLimitBytes: 16 << 20 },
});

const result = sandbox.evaluate(
  "({ ua: navigator.userAgent, ready: document.readyState })"
);
console.log(result.ok, result.value);

sandbox.advance(100); // 推进虚拟时钟并执行到期定时器
const report = runProbes(sandbox); // 对抗性探针
console.log(report.status, report.passed, report.total);

await sandbox.dispose();
```

`createSandbox()` 是异步的（quickjs-wasi 的 WASM 实例化）；`evaluate()`、`advance()`、 `now()` 是同步的。环境源码可通过 `sandbox.environmentSource()` 取出，注入到
外部引擎。

需要行为等价判定时使用 `createClosedRuntime()`：它在 sandbox 之上固定 `seed` / 虚拟时钟，执行用户代码后结算 delay=0 定时器与微任务，抓取新增全局、 storage、location、cookie 等状态快照，并生成可比较的 SHA-256 指纹。 `equivalence.ts` 在其上提供 `replayProgram()` 重放与 `verifyEquivalence()` 差分判定；`restore` 的闭环境等价验证基于它们。

## 架构

```
createSandbox(options)
  ├─ resolveConfig()                  profile + overrides + seed
  ├─ buildEnvironmentSource()         guest 源码（配置 + prelude + installers）
  ├─ runtime.create()
  │    ├─ QuickJS VM（quickjs-wasi）  独立 WASM 堆 + 内存/栈/中断限制
  │    └─ vm.createContext()          独立 V8 context（弱隔离）
  ├─ capture + delete bootstrap      取走 serialize/drain/advance/now 后删除全局
  └─ evaluate()
       ├─ 执行用户源码
       ├─ 用捕获的 guest 函数序列化返回值
       └─ drain 日志
```

### 无痕引导（traceless bootstrap）

1. 环境源码在 guest 内构建 shim，并把宿主需要的函数挂到 `globalThis.__cj_*`；
2. 宿主立刻取走这些函数的引用；
3. 宿主执行 `delete globalThis.__cj_serialize` 等清理；
4. **之后**才允许用户代码执行；
5. 每个运行时实例持有私有 `WeakSet`，只在捕获成功且临时全局属性已删除后登记句柄；`invokeCaptured` 在调用目标前检查实例存活与归属，外来 / 伪造 / 同后端其他实例 / 跨后端 / 已销毁来源或调用方的句柄返回 `ok: false` 且 `truncated: true`，不执行目标（`vm` 的弱隔离边界不变）。

因此用户代码运行时，`Object.getOwnPropertyNames(globalThis)` 中不存在任何 `__cj_*`；即使 guest 事后伪造同名全局，宿主仍持有原始引用，不受影响。对应的
证据是 `isolation.bootstrap-traces` 与 `adversarial.test.ts` 的伪造测试。

## 隔离能力

| 能力 | `quickjs` | `vm` |
| --- | --- | --- |
| 宿主对象隔离 | 强（独立 WASM 堆，宿主对象不可达） | 弱（同进程 V8 context，不是安全边界） |
| 字符串代码生成 | 允许（与浏览器一致） | 默认禁止（`codeGeneration.strings=false`） |
| 内存上限 | 支持 | 不支持 |
| 栈上限 | 支持 | 不支持 |
| 执行预算 | 确定性中断 tick（不读取墙钟） | `runInContext({ timeout })`（墙钟，仅用于弱隔离场景） |
| 确定性虚拟时钟 | 支持 | 支持 |

`vm` 的定位是「可信度较高、需要 V8 语义/速度」的分析场景。默认配置通过 `codeGeneration.strings=false`、把 `globalThis.constructor` 固定到 guest `Window`、以及 `Error.prepareStackTrace` 栈清洗来关闭已知逃逸路径；但这只是
纵深防御，**不构成隔离证明**。

### 进程内安全边界合同（P0-C）

`QuickJS` 与 `vm` 都是宿主进程内运行时，**不是恶意代码安全沙箱**：QuickJS 的独立 WASM 堆提供强宿主对象隔离，但不提供进程 / 容器级的文件、网络或权限边界。`createSandbox()` 返回的 `boundary`（`packages/engine/src/runtime/boundary.ts` 的 `RuntimeBoundaryContract`）与 `RuntimeCapabilities.hostileCodeSafe = false`、`processIsolated = false` 显式记录该合同。

- 对敌对输入，调用方必须把整个宿主进程放进外部进程或容器隔离，并以 `createSandbox({ trust: "hostile", externalIsolation: { kind: "process" | "container", verified: true } })` 显式声明；缺失或伪造（未知字段、getter、Proxy、`verified !== true`）时抛出 `SandboxIsolationError`，不创建任何运行时。该声明只是调用方的 contract / attestation：引擎不会创建进程或容器，也不会在进程内再次验证外部隔离；`boundary.processIsolated` 仍为 `false`。
- shim 层只注入 guest 源码、不接收宿主回调；`SHIM_HOST_IO_CONTRACT` 声明无宿主 I/O：XHR / WebSocket / Worker / EventSource / fetch 只保留浏览器表面并确定性失败（`network.enabled` 也不改变该保证）。
- `stableStringify` / `hashJson` 是可信路径，按 JSON 语义调用 `toJSON` 与 getter；`hashUntrustedJson` / `stableStringifyUntrusted` 是不可信数据的显式 opt-in API：只读自有数据描述符，拒绝 getter、Proxy、可调用值、自定义原型与循环，并执行深度 / 节点 / 条目 / 字符串预算，返回结构化失败或抛出 `UntrustedHashError`。当前生产证据路径尚未切换到该 opt-in API（验证层 `stable.ts` 仍使用可信路径），不可信原始对象边界应显式采用它。
- `PROOF_OBLIGATIONS` 把 PO-1…PO-8 绑定到精确 probe ID / 类别、测试文件与 engine lane；`runProbes()` 在完整内置套件上校验映射并把 `proofObligations` 写入报告。删除、改名、改类别、重复或未执行必需探针会追加 `proof-obligation.*` 失败结果并使报告 `status = fail`（engine lane 随之失败）。
- `packages/verification/src/agent-text/` 的 benchmark 子进程（`worker.py` / `grade.py` / `prepare.py`）通过 `safety.py` 校验 canonical run ID / 直接子路径、拒绝 symlink 逃逸、使用最小环境白名单，并对子进程执行超时、共享输出字节预算与 RSS 内存上限（POSIX rlimit + 宿主侧 RSS 轮询）；清理操作只允许落在 run root 内且对 symlink 只解除链接本身；解码沙箱 `createQuickJSSandbox()` 同样共享上述进程内 QuickJS-WASI 边界合同。

## 配置模型

沙箱配置由 `profile`、`seed`、`shims`、`overrides`、`limits`、`policy` 与 `clock` 组成，选项形状见 `packages/engine/src/sandbox.ts` 的 `SandboxOptions`：补环境字段以 `packages/engine/src/shim/config.ts` 为准，可用 profile 见其 `PROFILES`；所有内置 profile 均由 `profileDefaults()`、屏幕 / 时钟工厂与 profile 专属的 navigator 身份组合成只读基线（仅 Chrome profile 使用 `chromeNavigator()`，Firefox / Safari 使用各自的 inline 形状），解析优先级仍为 profile 默认值 < `overrides` < 顶层 section < 显式字段。`limits` 字段见 `packages/engine/src/runtime/limits.ts` 的 `RuntimeLimits`；`seed` 同时驱动 `Math.random` 与 `crypto` 熵流；可用 installer 见 `packages/engine/src/shim/installers/index.ts` 的 `INSTALLER_NAMES`。每个 installer 都是先取 `toString()` 再注入 guest 的独立函数；较大的接口拆成 `{ main, helpers }`，在
同一注入块内按序声明，仍然不携带宿主闭包。

### 去特征层（stealth / platform / intl / webapi）

`stealth` 在最后运行，删除 quickjs-wasi 自带但目标浏览器没有的全局，并按 profile 补齐 `window.chrome`、`window.safari`、Firefox 的 `moz*` 表面。

`platform` 与 `webapi` 补齐 QuickJS 缺失的现代 API；`intl` 与 `Date` 的本地时间方法共享同一份配置时区，避免 `getTimezoneOffset()` 与 `toString()` 相互矛盾。具体删除的全局与补齐的 API 清单以 `packages/engine/src/shim/installers/` 下各 installer 为准。

`Function.prototype.toString` 会把 QuickJS 的多行 native 源码统一为 V8 的
单行 `function f() { [native code] }`；QuickJS 的 `Error.stack` 由原型 getter 改写为浏览器格式（含 header、页面 URL 与缩进），并删除 `Error.captureStackTrace` / `Error.prepareStackTrace`。用户代码的脚本 URL 由 `browserScriptUrl()` 从 `config.location.href` 派生，只接受可解析的 `http(s)` URL，否则回退到 `https://example.com/`，不再出现 `bundle.js`。

## 确定性

- `Math.random` 与 `crypto` 熵流由同一份 `mulberry32` 实现驱动；该函数由 `identity.ts` 的源码字符串注入 guest，宿主测试调用的是同一份实现；
- QuickJS 与 `vm` 都经 `runtime/normalize.ts` 的 `normalizeResultPayload()` 解码序列化树与截断标记：只经自有数据描述符读取字段，拒绝 accessor / Proxy，嵌套与类型截断传播到结果，宿主侧执行深度 / 条目 / 字符串上限；格式错误或敌意 payload 失败关闭为 `{ value: undefined, truncated: true }`，定时器排空与日志同样严格；无痕清理源码由 `shim/environment.ts` 的 `bootstrapGlobals()` 生成；
- 相同 `profile + seed + overrides + limits` 产生**逐字节相同**的环境源码；
- 相同配置的两个 sandbox 执行同一探针集，摘要完全一致（`engine/determinism`）；
- QuickJS 异步状态跨结果携带并在 rejection 被处理时按 Promise 句柄 `identity` 清除：每个待处理未处理拒绝各自持有受控 `dup()` 引用防止值释放后身份复用，待处理队列按到达顺序保存且上限为 100；`isHandled=true` 仅在身份匹配时移除并释放租约，首个错误处理后提升下一个待处理错误，身份不可用或来自另一个 Promise 时失败关闭保留原错误，错误描述仅用于诊断；结果消费、状态重置、初始化失败与实例销毁释放全部引用。单个有界异步错误标记为 `asyncOnlyTruncated`（同时 `truncated: true`），多次拒绝、描述截断与资源超限保持硬截断；`vm` 对单个未处理异步错误同样标记 `truncated` 与 `asyncOnlyTruncated`。

`clock.mode = "virtual"`（默认）同时驱动 `Date.now()` 与 `performance.now()`：
可完全复现，但同步执行期间时间不前进，依赖真实耗时差的反调试会观察到 0。需要
更真实的耗时行为时改用 `clock.mode = "real"`，代价是失去逐字节确定性。

## 验证与证据

```bash
pnpm engine:verify        # 运行两个运行时 + 确定性 + 差分，输出 JSON 证据
pnpm vitest run packages/verification/src/engine
pnpm vv                   # 包含 validate/engine lane，结果进入 V&V 证据链
```

- **对抗性探针**：`packages/engine/src/verify/probes`，id 列表以 `packages/engine/src/verify/probes/index.ts` 的 `PROBE_IDS` 为准，覆盖隔离、身份、 DOM、native 伪装、codec、现代平台 API、时钟/定时器/随机源；探针状态恢复会快照并校验内建自有键（含 symbol）、定时器、cookie、storage 与 window / 全局状态，任一恢复失败即以 `state-restoration-failed` 失败关闭并停止后续探针（内建快照 helper 见 `packages/engine/src/verify/probes/intrinsics.ts`）。
- **性质测试**：`packages/verification/src/engine/property.test.ts`（fast-check）。
- **形式化证明**：`packages/verification/src/engine/formal.test.ts`（z3），证明时钟单调、加法
  结合、长度/条目边界等数学不变量。
- **V&V lane**：`packages/verification/src/vv/validate/engine.ts`，把探针摘要、确定性、跨运行时
  差分、环境源码一致性纳入仓库级证据链。

详细证明义务与威胁模型见 [`docs/engine-verification.md`](../../../docs/engine-verification.md)。

## 明确不保证的事情

1. **不保证与真实浏览器不可区分。** 浏览器等价性不是一个可判定的性质；本
   项目只证明一组明确写出的不变量。
2. **不保证覆盖所有暗桩 / 蜜罐。** 探针集是有限的、可审计的；未知检测手段
   仍可能区分。
3. **不保证 `vm` 是安全边界。** 执行不可信样本请使用 `quickjs`。
4. **不保证完整 Web 平台。** Canvas 2D / WebGL / WebAudio 只有确定性的
   形状（shim）实现，没有真实渲染、媒体管线、WebRTC 或网络，也没有真实的
   事件循环与 Worker 线程；相关探测会暴露缺口。
5. **不保证 `Error.prepareStackTrace` 的隐蔽性。** `vm` 运行时为了清理宿主栈
   帧会安装该属性（不可枚举、已 native 伪装），并在引导后把该属性与 `Error` 全局绑定锁定为不可写 / 不可配置以防 guest 关闭或覆盖过滤；高级检测仍可通过 `typeof Error.prepareStackTrace` 观察，且 `globalThis.Error` 的描述符因此与浏览器不同；`quickjs` 不安装它。
6. **不保证捕获句柄归属检查能替代隔离边界。** 它只拒绝外来 / 伪造 / 跨实例 / 跨后端 / 已销毁实例的宿主侧 `captureGlobal` 句柄调用，并保留两个后端各自的信任边界；`vm` 仍不是安全边界，不可信样本必须使用 `quickjs`。

## 已知检测缺口

- `navigator.plugins` / `mimeTypes` 只是形状近似，未复刻真实 PDF 插件的完整
  属性；
- Canvas 2D / WebGL / WebAudio / WebRTC / MediaStream 提供的是**形状实现**：
  原型、标签、构造器与常见方法的返回类型已对齐，但不执行真实图形、媒体或 WebRTC 协议；读取真实渲染像素或媒体轨道的检测仍可区分；
- `WebAssembly` 在 QuickJS 上只校验 magic/version 并暴露空模块语义，不能
  执行真实 WASM 字节码；
- `Intl` 是 en-US 基线实现，不包含完整 CLDR 数据；非 en-US 的复杂格式可能
  与真实浏览器不同（`DateTimeFormat` 的 format / formatToParts / formatRange / formatRangeToParts 使用实例解析后的 locale，但仍受基线数据限制）；
- `vm` 为了过滤宿主栈帧仍安装 `Error.prepareStackTrace`（不可枚举、已 native 伪装）；`quickjs` 已不安装它，但 `Error.prototype` 仍保留 QuickJS 的 `stack` 访问器；
- 宿主侧错误描述、QuickJS 结果 / 日志 / 定时器排空与 vm 异步栈检查现已只读取数据描述符（`Proxy` 直接拒绝、不触发 guest getter；dump 见 `runtime/dump.ts`），超时判定要求原生 Error 且宿主单调耗时达到 `timeoutMs - min(5, timeoutMs * 0.1)` ms（容忍 watchdog 毫秒计时器提前触发）；但 quickjs-wasi 的 `JSException` 在解包 guest 异常时仍会读取 `name` / `message` / `stack`，被拒绝 / 抛出的 guest 对象若在这些字段上安装 getter，仍可能在第三方库内执行。QuickJS 未处理拒绝归因依赖 quickjs-wasi 句柄 `identity`（仅在值存活期间有效）；待处理队列上限为 100，超限拒绝保留首个可见错误并强制硬截断；身份或 `dup()` 不可用时错误保留且不会被 `isHandled=true` 清除（失败关闭，可能保守报告为异步错误），错误描述仅用于诊断。`vm` 的 `unhandledRejection` 通过 guest realm 标记 / 拒绝原因归属过滤，宿主 rejection 不再被存活沙箱吸收；guest 实际耗尽超时预算后再伪造 timeout code 仍可能保守报告为超时；
- 定时器是虚拟时钟，不会真实等待；依赖真实时间流逝的检测可观察到差异
  （可切换到 `clock.mode = "real"`，但会失去确定性）；
- WebSocket / Worker / Request / Response 的部分字段是实例自有属性，而不是 WebIDL 原型访问器；
- `crypto.subtle.digest` 支持纯 JS SHA-256；其余密码学操作（generateKey / encrypt / sign 等）返回 `NotSupportedError`，不是完整密码学实现。
