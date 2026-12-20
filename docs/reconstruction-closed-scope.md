# 重构能力的封闭可验证范围（Reconstruction Closed Scope）

**重建能力的边界取决于每个改写规则能验证的输入条件。** 审查时先定位输入结构，再检查哪些语义风险会阻止改写，最后核对接受与拒绝样本。单个成功样本不能代表整条工具链的覆盖范围。

```text
交付目标：按可验证的输入形态界定重建范围，每类结构给出识别条件、拒绝边界与验收样本
│
├── 1. 判定口径  五个进入条件与三档结论（封闭可验证 / 受限 / 排除）
├── 2. 观测与能力 验证器观测面、契约约束与逐能力守卫
└── 3. 推进与风险 依赖波次、统一验收门槛与未决风险
```

> 状态：A3 调研快照；Phase 3 已实施并验收，当前实现和验收证据见 [Phase 3 验收报告](acceptance-phase3.md)。下文计划步骤、行号及 `.js` 文件名保留调研时上下文，不代表当前实现状态。
> 适用范围：`cj` 的 `restore` / `clean` / `rebuild` 重构能力与 `packages/verification/src/reconstruction/` 验收语料
> 最后更新：2026-12-10
>
> 依据：[restore-spec](restore-spec.md)、[reconstruction-inverse-problem](reconstruction-inverse-problem.md)、 [capability-enhancement-parallel-plan](capability-enhancement-parallel-plan.md) §0 / §9、 [AGENTS.md](../AGENTS.md)、[engine-verification](engine-verification.md)。

---

## 1. 判定口径

### 1.1 「封闭可验证」的五个条件

一个重构能力要进入默认路径，必须同时满足（计划 §0.1，restore-spec §R3 / §R4）：

1. 输入是可执行的 **script**；
2. 变换前后都能在 quickjs 封闭运行时稳定重放；
3. 变换改变的观测面在验证器覆盖范围内；
4. 覆盖不到的观测面，必须有静态守卫证明「该面未被使用」；
5. 任一条不满足 → 拒绝或排除，不允许静默通过（fail-closed）。

本文件的结论只使用三档：

- **封闭可验证**：现有观测 + 静态守卫足以建立证明；
- **受限**：只能在明确子集上成立，子集外必须静态拒绝或回退；
- **排除**：封闭运行时语义无法建立证明，只能进入非语义证据 lane。

### 1.2 验证器实际观测面

| 观测面 | 观测与否 | 源码依据 |
| --- | --- | --- |
| 完成值（含 `undefined` / `NaN` / `-0` / bigint / Date / RegExp / Map / Set 内容与顺序 / typed array） | 观测 | `packages/engine/src/describe.ts:22-150`；restore-spec §R3 |
| 异常 `name + message + code`（不含 `stack`） | 观测 | `packages/engine/src/describe.ts:82-84`；restore-spec:70-72 |
| `console` 日志顺序与内容（截断 → `inconclusive`） | 观测 | `packages/engine/src/closed.ts:181-209` |
| 同步执行后的 Promise 微任务 | 观测（有界） | `packages/engine/src/closed.ts:136-152`；restore-spec:76,112 |
| 有界虚拟时钟内到期的定时器 | 观测（有界，超界 → truncated） | `packages/engine/src/closed.ts:104-170` |
| 新增全局自有字符串属性（含非枚举）/ 全局符号键 | 观测 | `packages/engine/src/snapshot.ts:113-132` |
| 受监控环境描述符（`console` / `Promise` / `Object.keys` 等） | 观测 | `packages/engine/src/snapshot.ts:51-67,134-150` |
| storage / location / cookie / window.name / replaced 全局 | 观测 | `packages/engine/src/snapshot.ts:92-184` |
| 函数体、闭包内容、同一函数身份 | **不观测**（跨边界只序列化 `name` / `length`） | `packages/engine/src/describe.ts:56-58`；`packages/engine/src/runtime/serialize.ts:56-61`；restore-spec:86-90 |
| accessor 实际返回值 | **不观测** | restore-spec:86-88；`packages/engine/src/snapshot.ts:59-67` |
| 非枚举属性 / 属性描述符（结果图 / 新全局） | 观测（P3-B；环境对象内部非枚举状态仍不观测） | `packages/engine/src/shim/prelude-serializer.ts:245-288`；`packages/engine/src/runtime/serialize.ts:73-141,281-303`；`packages/engine/src/snapshot.ts:104-255`；restore-spec:87-90 |
| prototype / 构造器身份 | **不观测** | restore-spec:88-89；`packages/restore/src/restore.ts:214-218` |
| 函数 `name` / `length` | 仅当函数值跨边界进入结果图时观测；否则不观测 | `packages/engine/src/runtime/serialize.ts:56-61`；`packages/engine/src/describe.ts:56-58` |
| symbol 身份（只保留 description） | **不观测** | `packages/engine/src/describe.ts:52-54`；restore-spec:89 |
| 数组空洞（真实 hole 与显式 `undefined` 可区分） | 观测（P2-D） | `packages/engine/src/shim/prelude-serializer.ts` 的 `arrayNode`；`packages/engine/src/runtime/serialize.ts:221-232`；`packages/engine/src/describe.ts:11-13,128` |
| 环境对象内部状态、栈帧、非 Error 抛出对象深层内容 | **不观测** | restore-spec:86-90 |

补充：`restoreProgram()` 在需要验证时把上述盲区写进 `audit.limitations`（`packages/restore/src/restore.ts:207-226`）；`verifyEquivalence()` 一旦任一侧截断、配置不一致或运行时不是 quickjs，就判 `inconclusive`（`packages/engine/src/equivalence.ts:100-119`），strict 下回退输入。

### 1.3 验收 oracle 类型

本文件给每项能力指定可执行的 oracle：

| ID | oracle | 形式 |
| --- | --- | --- |
| **O1** | closed-runtime differential | `verifyEquivalence(original, candidate, { replays: >=2 })` 为 `equivalent`；`configHash` / `environmentHash` 一致；无 truncated；最终 `restoreProgram`/`cleanBundle` 为 `verified`（`packages/engine/src/equivalence.ts:94-152`；`packages/restore/src/restore.ts:110-151`） |
| **O2** | canonical convergence + AST 结构等价 | `restoreProgram(original)` 与 `restoreProgram(obfuscated)` 都 `verified` 且输出逐字节相同（`packages/verification/src/reconstruction/benchmark.ts:363-374`）；再用 `normalizeProgram` 的 `stableStringify` 比较结构（`packages/verification/src/reconstruction/fidelity.ts:21-65,84-113`） |
| **O3** | 裁决证据 | 每个 accept / reject 都写入 Phase 1 A0 的 decision log（anchor + check + code）；summary 与 `status` / rejection 一致 |
| **O4** | fail-closed 拒绝 | 拒绝用例返回 `reverted` / `unverified`，候选等于输入，reason code 精确匹配；不得静默放行 |
| **O5** | 映射校验（仅 source map lane） | 生成 map 后对锚点集合做位置映射校验；不参与运行时等价 |
| **O6** | 非语义 AST / 解析证据（仅 JSX lane） | 启用 jsx 插件解析、`normalizeProgram` 结构比较；不声明运行时等价 |

程序级差分默认只使用 `node` + `quickjs` 两个 oracle；`reference` 在 `kind: "program"` 时显式 `skipped`（`packages/verification/src/reconstruction/oracle.ts:105-159`）。表达式带预置环境，避免两侧同报 `ReferenceError` 的假通过（`packages/verification/src/reconstruction/oracle.ts:161-172`）。

真实 bundle 语料（未配对、无 canonical 真值）的 verified / reconstruction / accept 指标是**新增证据**，不替代也不放宽上述 oracle；定义与基线见 [real-bundle-metrics](real-bundle-metrics.md)。

---

## 2. 契约与观测的结构性约束

### 2.1 `packages/restore/src/model/contract.ts` 的三条契约

`buildContract()` 收集三项：`directives`（Program 指令序言）、`moduleLinkage`（import/export 源与说明符）、`programBindings`（**Program 顶层**绑定名集合）；`checkContract()` 用 canonical JSON hash 逐项比较，任何差异即 `contract-violation`（`packages/restore/src/model/contract.ts:17-66`）。

`programBindings` 只扫描 `Program.body` 的直接声明节点，收集 variable / function / class / import / export 名字（`packages/restore/src/model/contract.ts:155-205`）；顶层 `BlockStatement`、表达式语句不进入该集合。

### 2.2 `programBindings` 如何阻止 bundler unpacking

Webpack / Browserify 的模块体位于 factory 函数作用域内；「unpacking」通常会把这些局部绑定提升到 Program 顶层。此时：

- 新增顶层名字 → `programBindings` hash 改变 → `checkContract` 失败（`packages/restore/src/model/contract.ts:50-54`）；
- 若把顶层 `var` / function 改为块级 `let` / `const`，契约可能通过（名字集合相同），但脚本顶层 `var` / function 会创建**全局自有属性**，`let` / `const` 不会；快照会观察到 `added` 差异（`packages/engine/src/snapshot.ts:113-120`），O1 判 `different`（`packages/engine/src/equivalence.ts:109-119`）；
- 删除 bundler 运行时顶层绑定同样会改变 `programBindings`，且通常会改变 `globalThis` 上的可枚举属性，O1 同样拒绝。

因此 bundler unpacking 的可行路线只有两类：

1. **不创建全局属性**：解包结果仍放在保留的 IIFE 内，或放在顶层块级作用域并使用 `let` / `const`；同时不得把 sloppy-mode 的块内 function 声明提升为 Annex B 语义（可参考现有 IIFE 解包只允许「顶层 `var` 转块级 `let`，嵌套 `var` 拒绝」：restore-spec:144；`packages/restore/src/iife-reduction.ts:5-17,33-100`）；
2. **显式契约扩展**（P3-A）：允许一个声明的「内部绑定」集合，把新增/删除的内部绑定从 `programBindings` 比较中豁免，并用静态守卫证明这些名字未被动态读取、未被导出、未暴露给宿主。

仅有契约扩展还不够：被删除的顶层 `var` / function 若原本创建全局属性，运行时快照仍会看到差异。要么输出保留等价全局属性，要么同时引入「内部绑定观测豁免」（见 §7 风险 1、2）。

### 2.3 `moduleLinkage` 与 ESM 的结构性排除

- `moduleLinkage` 只识别真正的 `import` / `export`（`packages/restore/src/model/contract.ts:81-132`）。CJS / UMD 的 `require` / `module.exports` 不在其中，因此 **CJS / IIFE 包不受 moduleLinkage 阻挡**。
- 任何改变 import/export 的 ESM 重写都会直接违反 `moduleLinkage`；更重要的是，当前引擎用 `vm.evalCode(code, filename)` 以 **script** 方式执行，不传 module flag（`packages/engine/src/runtime/quickjs.ts:289`）。`restoreProgram()` 检测到 `resolvedSourceType === "module"` 后跳过验证并标记 `module-source-not-executable`；strict 下回退（`packages/restore/src/restore.ts:91-143`；`packages/verification/src/restore/restore.test.ts:137-148`；restore-spec:114-115,128）。因此 ESM 输出无法建立封闭运行时等价证明。
- quickjs-wasi 本身支持 `EvalFlags.TYPE_MODULE`，但当前引擎**有意**只走 script 路径。启用 module 模式会改变证明边界（模块链接、import 解析、异步模块求值），属于 future lane，不在本批。

### 2.4 `directives` 约束

`checkContract` 只比较 Program 的指令序言（`packages/restore/src/model/contract.ts:19-21`）。factory 函数体内的 `"use strict"` 若在解包时被提升到 Program 序言（或 Program directive 被删除），`directives` hash 改变 → 回退。现有 `protectDirectives()` 被固定为 `buildPlugins()` 的最后一项（`packages/restore/src/deobfuscate.ts:66-125`；`packages/restore/src/rebuild.ts:443-448`），且删除函数声明可能把后续字符串提升为 directive 时会被拒绝（`packages/restore/src/transformer/declaration/dead-bindings.ts` 的 `directive-promotion`；`packages/restore/src/transformer/statement/directive.ts`）。新 pass 必须复用同一守卫，而不是跳过它。

---

## 3. 逐能力判定表

| 能力 | 结论 | 关键约束 | 验证 oracle | 需要的新 pass 目录 | 依赖的契约 / 观测改动 |
| --- | --- | --- | --- | --- | --- |
| **Webpack unpacking** | **受限**（纳入默认路径） | 仅自包含 IIFE/UMD/浏览器 CJS；静态 factory 图；`require` 为字面量且唯一到达定义；无动态 `require` / `require.context` / 异步 chunk / `import()`；输出仍是 script；不得新增/删除可观测全局属性；不得提升 directive | O1 + O2 + O3 + O4 | `packages/restore/src/transformer/bundler/webpack.ts`（+ 共享 `factory-graph.js`） | P3-A（允许内部绑定）；若解包产生全局属性差异，还需内部绑定观测豁免；P3-C 语料 |
| **Browserify unpacking** | **受限**（纳入默认路径） | 同上；只解释静态 `require('id')` 与可解释 shim；拒绝 `require` 别名/重绑定、非字面量实参、外部映射；`module.exports` 逃逸需静态可证 | O1 + O2 + O3 + O4 | `packages/restore/src/transformer/bundler/browserify.ts` | P3-A；P3-C |
| **Modern bundler recovery** | **受限（仅 CJS/IIFE 子集）**；ESM 输出 **排除** | ESM 在 quickjs script 路径不可执行（`module-source-not-executable`）；`moduleLinkage` 禁止改写 import/export；只接受 `format=cjs` / `iife` 产物；动态 `import()` / 顶层 `await` / 外部 import 一律拒绝 | O1 + O2 + O3 + O4 | 复用 `bundler/` 的 front-end 适配器（可新增 `bundler/modern.ts`），不新增 ESM emitter | P3-A；P3-C；文档显式声明 ESM lane 排除 |
| **ES6+ syntax recovery** | **受限**（逐类守卫） | `var→let/const` 仅函数局部，禁止 Program 顶层与循环闭包；**循环头 `var→let` 仅在无闭包捕获、无循环外引用、无 TDZ 读取、无重复声明且无动态作用域时接受**；箭头函数禁止 `this` / `arguments` / `new` / `prototype` / `name` / `length` / `yield` / 具名自引用；模板串禁止 tag / `String.raw` / 换行归一化差异 / 非字符串操作数；解构禁止 getter / 自定义 iterator / 符号 / `__proto__` / 副作用默认值；简写禁止可构造性与描述符差异，**`{ a: function (...) {} } → { a(...) {} }` 仅在对象是局部不可重绑定绑定、函数身份只用于直接调用或静态可证为不可调用原始值的成员赋值、`this` 成员写入同样只限静态原始值直接赋值时接受**；可选链/空值合并禁止 falsy 非 nullish、getter 与 `this` 改变 | O1 + O2 + O3 + O4 | `packages/restore/src/transformer/syntax/es6.ts` | P3-C；无需契约改动（仅局部变换；Program 顶层显式拒绝） |
| **Async/await reconstruction** | **受限**（仅原生 Promise） | `Promise` / `Promise.prototype.then` 必须未被遮蔽或改写；无自定义 thenable；无 monkey-patch；`await` 与 `.then` 的微任务 tick 差异必须由 O1 接受或静态拒绝；async 函数不可构造、无 `prototype`、`name` / `length` 变化需守卫 | O1（含微任务结算与日志顺序）+ O2 + O3 + O4 | `packages/restore/src/transformer/async/await.ts` | P3-C；若函数值暴露，依赖 P3-B 或静态 name/length 守卫；与 TS `__awaiter/__generator` 协同 |
| **Class reconstruction** | **受限（窄子集）** | 只处理「构造函数 + 原型方法」的窄形态；必须守卫 prototype 身份/逃逸、属性描述符（可枚举性差异）、`name` / `length`、`new` 调用、sloppy `this`、class 严格模式、继承/getter/static/私有字段一律排除；禁止 Program 顶层（全局属性与 TDZ 差异） | O1 + O2 + O3 + O4 + 静态描述符/身份守卫证明 | `packages/restore/src/transformer/class/class.ts` | P3-B（描述符 / name / length 观测扩展）或等价的强制静态守卫；P3-C |
| **TS helper recovery** | **受限**（允许清单内） | 只允许 `__awaiter` / `__generator` / `__assign` / `__rest` / `__spreadArray` / `__read` / `__extends`；helper 必须精确匹配已知 emitter 形态、未改写、未别名/重绑定、未暴露；排除 `__decorate` / `__param` / `__metadata`；顶层 helper 删除与 `programBindings` / 全局属性观测冲突，需决策 | O1 + O2 + O3 + O4 + helper 形态哈希校验 | `packages/restore/src/transformer/typescript/helpers.ts` | P3-A（内部绑定）+ P3-C；顶层 helper 还需内部绑定观测豁免（或收窄为函数作用域 helper）；`__awaiter/__generator` 依赖 async；`__extends` 依赖 class |
| **JSX reconstruction** | **排除（默认）** | JSX 不是可执行 script；依赖 React/createElement 宿主语义；quickjs 无该宿主；只能做解析/AST 结构证据 | **O6**（非语义 lane） | 不进入 `packages/restore/src/transformer`；放 `packages/verification/src/reconstruction/evidence/jsx.ts` 或 future lane | 无；不得进入 DEFAULT_THRESHOLDS 的语义指标 |
| **Source map recovery** | **排除（默认）** | 外部元数据；正确性是映射关系而非运行时行为；栈行列号明确不进行为指纹；仓库无 source-map 依赖 | **O5**（独立映射校验 lane） | 无；future `packages/verification/src/sourcemap/` 或独立工具 | 无；需要新增 VLQ/consumer 依赖或自研解码 |

---

## 4. 逐能力依据与守卫

### 4.1 Webpack unpacking

**为什么能（受限）**

- 典型 webpack 产物是自包含 IIFE/UMD：factory 表是对象字面量，`__webpack_require__(<字面量 id>)` 的调用图静态可解析；运行时不需要宿主 `require`。
- 输出可以是 script，因此不会触发 `module-source-not-executable`。
- 现有分析已提供可复用的静态事实：常量传播 / 到达定义 / 绑定唯一性（`packages/restore/src/transformer/analysis/facts.ts`、`op-facts.js`；`packages/restore/src/transformer/expression/scalar-propagation.ts`），以及只读字面量表解析的守卫思路（`packages/restore/src/transformer/reference/literal-tables.ts:49-127,757-772`）。
- 现有 IIFE 解包已经给出「块级 `let` + 拒绝 function/class/this/arguments/eval/await/yield/break/continue/directive」的安全边界（restore-spec:144；`packages/restore/src/iife-reduction.ts:5-17,33-100`），可直接复用为 factory 体解包的子守卫。

**为什么不能无条件做**

- 提升顶层绑定会违反 `programBindings`（§2.2），并可能改变 `globalThis` 可枚举属性 → O1 `different`。
- 动态 `require` / `require.context` / 非字面量 id / 可变 require 绑定 → 无法静态确定模块图，必须拒绝。
- 异步 chunk（`__webpack_require__.e` / `import()`）会引入超出窗口的定时器或 pending 队列；封闭运行时会把未观测行为标为 truncated → `inconclusive`（`packages/engine/src/closed.ts:163-170`；restore-spec:77-79,86-90），必须拒绝而不是猜测。
- 模块体若读写原型/描述符/accessor（隐藏写入），验证器看不到；复用 `packages/restore/src/reduction-observability.ts:1-14,795` 的不可观测写入闭包与 `packages/restore/src/verified-reduction.ts:43-53` 的敏感候选拒绝策略。
- directive 提升与 Annex B 块级函数语义：见 §2.4。

**接受守卫（全部满足才接受）**

1. 顶层是单个自包含 IIFE/UMD 调用，或 Program 顶层绑定集合保持不变；
2. factory 表是纯对象/数组字面量，键为静态字符串/数字；
3. 每个 `require` 的 callee 是唯一到达定义、不可重绑定的本地函数；
4. 每个实参是字面量 id，且 id 存在于静态表；
5. 无 `eval` / `with` / `new Function`；
6. 无 `__webpack_require__.e` / 动态 `import()` / 外部模块；
7. 解包引入的绑定只落在块级作用域或保留 wrapper 内，不创建新的 `globalThis` 自有可枚举属性；
8. 不提升 directive，不引入 sloppy-mode 块级 function 的 Annex B 差异；
9. 模块体不包含不可观测敏感写入（prototype / 描述符 / accessor / `__proto__` / `setPrototypeOf`）。

**拒绝用例（O4）**

- 非字面量 `require(id)` / `require` 别名 / 重赋值；
- `__webpack_require__.e` 或 `import()`；
- factory 表含 getter、spread、计算键、`__proto__`；
- 解包需要把 `var` 提升到 Program 顶层；
- 模块体内使用 `this` / `arguments` / `eval` / `with` / `await` / `yield`；
- 顶层 directive 会被提升或删除。

**验收 oracle**

- O1：解包前后的 `verifyEquivalence` 必须 `equivalent`，`replays >= 2`，无 truncated；
- O2：`restoreProgram(original)` 与 `restoreProgram(obfuscated)` 都 `verified` 且逐字节相同，并用 `normalizeProgram` 校验规范化模块图；
- O3：每个被接受的 module / require 边都有 decision；
- 新增阈值建议：`webpackUnpackCanonicalExactRate = 1`（写入 `packages/verification/src/reconstruction/benchmark.ts` 的 `DEFAULT_THRESHOLDS`，由 P3-C/J 统一维护）。

**目录与依赖**

- 新建 `packages/restore/src/transformer/bundler/webpack.ts`，共享 `packages/restore/src/transformer/bundler/factory-graph.ts`（静态模块图解析器，输出 `{ modules, edges, root }` 与拒绝原因）；
- 依赖 P3-A（内部绑定契约）与 P3-C（语料自动发现）；若无法避免全局属性差异，追加内部绑定观测豁免（§7 风险 2）。

---

### 4.2 Browserify unpacking

**为什么能（受限）**

- Browserify 的模块签名是 `function(require, module, exports){...}`，模块表与 require 边同样是静态字面量；自包含 prelude 可在 script 内解释。
- 与 Webpack 共用同一静态模块图解析器和相同的 fail-closed 边界。

**额外守卫**

- 只接受可解释的 shim：`require` / `module` / `exports` 参数未被重绑定或别名到动态位置；
- 拒绝 `require` 非字面量、`require` 被赋值、`module.exports` 以不可静态追踪的方式逃逸（全局、回调、动态属性）；
- 拒绝依赖宿主 `process` / `global` / `__dirname` 等未在 wrapper 内自包含的注入；
- 拒绝动态 `browser` 字段重映射（运行期不可见）。

**oracle / 目录 / 依赖**：同 Webpack；目录 `packages/restore/src/transformer/bundler/browserify.ts`；依赖 P3-A + P3-C。

---

### 4.3 Modern bundler recovery（ESM 排除，仅 CJS/IIFE）

**为什么默认排除 ESM**

- 当前引擎以 script 方式执行（`packages/engine/src/runtime/quickjs.ts:289`）；`restoreProgram()` 对 module 输入直接跳过验证并标记 `module-source-not-executable`（`packages/restore/src/restore.ts:93,129-143`），strict 回退（restore-spec §5）。
- `moduleLinkage` 会拒绝任何 import/export 的增删改（§2.3）。
- 动态 `import()`、顶层 `await`、外部 import 都会让模块图或异步求值超出封闭运行时观测面。

**保留的子集**

- 只接受 esbuild / Rollup / Vite lib 等以 `format: "cjs"` 或 `"iife"` 输出的产物；
- CJS 的 `require` 仍需静态解析为字面量表项；无法解析即拒绝；
- 输出仍是 script，且保持 `moduleLinkage` 为空、`programBindings` 合规。

**oracle / 目录 / 依赖**

- oracle 同 Webpack/Browserify；
- 复用 `bundler/` 的 front-end 适配器；如新增 `packages/restore/src/transformer/bundler/modern.ts`，只做产物形态识别与参数映射，不新增 ESM emitter；
- 文档必须显式声明：ESM lane 不在本批，未来若要支持，需要新的引擎 module 执行证明边界（而非简单放宽守卫）。

---

### 4.4 ES6+ syntax recovery（逐类守卫）

恢复方向是「ES5 形态 → ES6+ 语法」，目标规范形由现有 `restoreProgram` 收敛给出。所有类别只在**局部、非暴露、可证明等价**的位置启用。

**(a) `var` → `let` / `const`**

- 禁止 Program 顶层：顶层 `var` 创建全局自有属性，顶层 `let` / `const` 不创建；快照会观察到 `added` 差异（`packages/engine/src/snapshot.ts:113-120`），O1 判 `different`。
- 禁止循环闭包：`for (var i...)` 中捕获 `i` 的闭包在 `let` 下变为每迭代绑定，语义改变。
- 禁止循环外引用：循环结束后仍读取 `var` 绑定的位置在 `let` 下不再可见。
- 禁止 TDZ：`for (var i = i + 1;;)` 在 `let` 下读取未初始化绑定；`for (var x of x)` 的右侧同理。
- 禁止重复声明：同一名字的多个 `var` 声明合并成一个绑定；改成 `let` 会变成重复声明。
- 禁止动态作用域：存在直接 `eval` / `with` 时，循环外代码可能通过动态名称读取绑定。
- 满足上述条件的循环头 `var→let` 接受，并记录 `function-local-binding` / `let` 裁决。
- 禁止可观测 TDZ：声明前读取、声明前调用、`typeof` 之外的早读。
- 禁止重声明 / Annex B / 与函数声明同名等提升差异；禁止 `eval` / `with` 动态作用域。
- `const` 仅在初始化后无写入时允许；有写入用 `let`。
- 契约：`programBindings` 只比较名字，顶层 `var→let` 能通过契约但过不了 O1；因此**不能依赖契约判断安全性**。

**(b) 函数表达式 → 箭头函数**

- 拒绝使用 `this` / `arguments` / `new.target` / `super` / `yield`；
- 拒绝被 `new` 调用、读取 `.prototype`、或作为构造器；
- 拒绝具名函数自引用且名字被读取；
- 拒绝函数值暴露且 `name` / `length` 被观察（跨边界时 `name` / `length` 会序列化：`packages/engine/src/runtime/serialize.ts:56-61`）；
- 拒绝方法简写导致的 `this` 绑定差异。

**(c) 字符串拼接 → 模板串**

- 只接受无 tag、无 `String.raw` 的模板；
- 每个操作数必须已被证明为 string（或字面量 string），否则 `+` 可能是数值加法；字符串字面量、无表达式模板，以及**不可重绑定且已初始化到字符串字面量的局部绑定**可证明为 string；
- 拒绝 `ToString` 可能触发 `valueOf` / `Symbol.toPrimitive` / getter 的操作数（accessor 值不可观测：restore-spec:86-88）；
- 拒绝操作数含换行转义等会被模板 cooked 值归一化的形态（CRLF / CR → LF 差异）；
- 求值顺序必须与 `+` 链一致。

**(d) 解构**

- 拒绝源对象含 getter / setter / 非数据属性 / symbol 键 / `__proto__`；
- 数组解构只在 `Array.prototype[Symbol.iterator]` 未被改写、源是静态数组字面量、无自定义 iterator 时允许；
- rest / spread 需守卫 iterator 协议、`length` getter、符号属性，并保持数组空洞语义（空洞已由 P2-D 观测，运行时能区分 hole 与显式 `undefined`）；
- 默认值表达式不得改变求值顺序或引入副作用；
- 计算键不得有可观测副作用。

**(e) 属性 / 方法简写**

- `{ x: x }` → `{ x }` 安全（键顺序不变）；
- 方法简写会改变可构造性、`name` / `length`、`prototype`（对象方法不可构造；函数表达式属性可构造），必须守卫；
- 允许的窄子集：`{ a: function (x) { ... } } → { a(x) { ... } }`。前提是对象字面量绑定在函数局部的不可重绑定标识符上，且该绑定的每个引用都是 `obj.a(...)` 直接调用或静态可证为不可调用原始值的 `obj.a = ...` 直接成员赋值；函数、未知别名、条件结果与其他未证明写入都以 `identity-escape` 拒绝。原始值别名只接受非 Program 作用域的不可变 `const` 声明，并拒绝任何同名块级函数 / `var` 声明；未绑定 `undefined` / `NaN` / `Infinity` 同样拒绝被 Annex B 块级函数或同名 `var` 遮蔽。方法体中的 `this` 成员写入同样只允许静态可证原始值的直接赋值，复合赋值、更新、删除、解构目标与可调用 / 未知值写入都拒绝。getter 只能返回静态可证的非可调用原始值，防止 `obj.getter()` 以 `this === obj` 调用返回的普通函数绕过嵌套函数 `this` 检查。任何身份读取（传参、返回、`new`、`.prototype` / `.name` / `.length`、解构、展开、反射）都拒绝。方法保留 `this` / `arguments` / `length` / 推断 `name`，只移除可构造性与 `prototype`；身份守卫保证这些差异不可观察；
- 嵌套对象方法和类方法的计算键在外层求值。守卫检查键表达式中的外层 `this` 和 `arguments`，跳过方法自己的参数和方法体。
- getter / setter 简写改变属性描述符，默认排除。

**(f) 可选链 / 空值合并**

- `a && a.b` → `a?.b` 只允许在 `a` 静态可证为 null/undefined 或对象（不是 `0` / `""` / `false` / `NaN`）时；
- `a || b` → `a ?? b` 只允许在 `a` 静态可证为 nullish 时；
- 保留方法调用的 `this`：`a?.b()` 与 `(a?.b)()` 语义不同；
- getter 读取次数与求值顺序必须一致；不得跨过可能抛错的访问；
- Annex B 的 `document.all` 类特殊值不在封闭运行时证明范围，遇到可疑形态直接拒绝。

**oracle / 目录 / 依赖**

- O1 + O2 + O3 + O4；每个类别必须有 accept 与 refuse 成对用例；
- 目录 `packages/restore/src/transformer/syntax/es6.ts`；
- 依赖 P3-C；不需要 P3-A / P3-B（前提：Program 顶层变换被硬拒绝）。

---

### 4.5 Async/await reconstruction

**为什么能（受限）**

- 封闭运行时结算同步执行后的微任务，并把日志、异常、状态纳入指纹（`packages/engine/src/closed.ts:136-152,172-209`；restore-spec:76,112）。
- 原生 Promise 链与 async/await 在多数确定性场景下产生相同可观测结果，差异集中在微任务 tick 数与函数形态。

**必须守卫**

1. `Promise` 绑定必须解析到内建，未被遮蔽或改写：复用 `packages/engine/src/snapshot.ts:51-57` 的监控名与 `packages/restore/src/transformer/expression/decoder-safety-constants.ts` / `op-facts.js` 的静态常量事实；
2. `Promise.prototype.then` / `catch` / `finally` 未被赋值、`defineProperty`、别名；
3. 无自定义 thenable：`await` 会对 thenable 额外调用 `then`，改变微任务 tick 与调用次数；只有静态证明接收者是原生 Promise 时允许；
4. 无 `Promise` monkey-patch（`globalThis.Promise = ...`、原型写入）——复用 `packages/restore/src/reduction-observability.ts` 的隐藏写入闭包；
5. async 函数不可构造、无 `prototype`，`name` / `length` 与普通函数不同；若函数值跨边界暴露，O1 可能观察到 `name` / `length`（`serialize.js:56-61`），必须静态守卫或拒绝；
6. `await` 与 `.then` 的 tick 差异：如果程序的日志/异常顺序依赖 tick 数，O1 会判 `different`（安全失败）。不要为了「更多恢复」而放宽到 `unstable` / `inconclusive`。

**oracle / 目录 / 依赖**

- O1 必须包含微任务结算与有界定时器排空；O2 校验 async/await 规范形；O3 记录每条链的裁决；O4 覆盖 thenable / monkey-patch / 暴露函数 name-length；
- 目录 `packages/restore/src/transformer/async/await.ts`；
- 依赖 P3-C；与 §4.7 的 `__awaiter` / `__generator` 共用识别与守卫。

---

### 4.6 Class reconstruction（窄子集）

**为什么只能做窄子集**

验证器明确不观测 prototype / 构造器身份、accessor 返回值、环境对象内部非枚举状态（restore-spec:86-90；`packages/restore/src/restore.ts:214-218`）。P3-B 后，结果图与新全局的自有非枚举属性及 `enumerable` / `writable` / `configurable` 标志已经进入指纹（`prelude-serializer.js:245-288`、`snapshot.js:104-255`）；但环境对象内部状态仍不在指纹内。函数 `name` / `length` 只在函数值跨边界时被序列化（`serialize.js:56-61`）。

因此 class 恢复必须同时满足：

- **prototype 身份不被观察**：禁止读取 / 逃逸 `X.prototype`、`Object.getPrototypeOf`、`Reflect.getPrototypeOf`、`__proto__`、`setPrototypeOf`、`instanceof` 依赖旧 prototype 的形态；
- **属性描述符与原型身份**：结果图 / 新全局的 descriptor flags 已观测，但 class 方法仍依赖 prototype 身份与 `constructor` 引用。禁止 `for...in`、`Object.keys(X.prototype)`、`getOwnPropertyDescriptor`、`defineProperty`、spread / `JSON.stringify` 触及原型，除非静态证明无人观察这些身份；
- **`name` / `length` 不被观察**：禁止读取构造器/方法的 `.name` / `.length`，或这些函数值跨边界暴露；
- **调用形态**：原函数只能以 `new` 调用；禁止无 `new` 调用、`.call` / `.apply` / `.bind`；
- **严格模式**：class body 是 strict；原函数若是 sloppy，`this` 装箱、未声明赋值、`arguments` 别名不同。只在可证明 strict 或行为不受影响时允许；
- **顶层禁止**：`function Foo(){}` 在 Program 顶层创建全局属性并可提升；`class Foo{}` 不创建全局属性且有 TDZ。Program 顶层变换会被 O1 判 `different`，必须硬拒绝；
- **排除**：继承 `extends` / `super`、getter / setter、static、computed keys、private fields，直到有独立证明。

**观测扩展（P3-B）**

- 若要做更宽的 class 子集，需要扩展快照 / 描述器观测（P3-B）：对受监控对象与暴露对象记录 `Object.getOwnPropertyDescriptor` 的 `enumerable` / `configurable` / `writable` / `get` / `set`，以及函数 `name` / `length`。
- 但即使扩展观测，prototype 身份的传递闭包仍很难完全观测；因此**静态守卫仍是强制项**。P3-B 未落地时，class 能力应保持关闭（fail-closed），或只允许最保守形态。

**oracle / 目录 / 依赖**

- O1 + O2 + O3 + O4 + 静态守卫证明（prototype / descriptor / name / length / `new` / strict）；
- 目录 `packages/restore/src/transformer/class/class.ts`；
- 依赖 P3-B + P3-C。

---

### 4.7 TS helper recovery

**允许清单**

| helper | 目标语法 | 关键守卫 |
| --- | --- | --- |
| `__awaiter` / `__generator` | async/await | 复用 §4.5 的 Promise 守卫；generator 状态机形态必须精确匹配；无 `yield*` / 自定义 iterator |
| `__assign` | 对象 spread / `Object.assign` | 目标与源不得有 setter / getter 差异；symbol / 描述符 / `__proto__` 拒绝；求值顺序一致 |
| `__rest` | 对象 rest 解构 | 排除键集合静态；symbol / getter / `__proto__` 拒绝 |
| `__spreadArray` | 数组 spread | iterator、`length` getter、`concat` 与 spread 的差异必须守卫；保持空洞语义（P2-D 已观测 hole） |
| `__read` | 数组解构 / iterator | `Array.prototype[Symbol.iterator]` 未改写；无自定义 iterable；保持空洞语义（P2-D 已观测 hole） |
| `__extends` | `class extends` / 原型链 | 依赖 §4.6；原型链与 static 属性传播必须精确；最保守，可延后 |

**排除清单**

- `__decorate` / `__param` / `__metadata`：装饰器与 design-time metadata 依赖宿主/框架语义，且 `Reflect.metadata` 不在纯脚本封闭运行时证明范围；
- `__importStar` / `__importDefault`（未列入允许清单）：ESM interop，受 module 执行边界限制；
- 任何未知 / 变体 helper。

**识别与拒绝守卫**

1. helper 绑定是已知 emitter 形态：规范化函数体哈希命中白名单；
2. helper 未被改写、别名、重绑定、导出或动态访问；
3. 每个调用点匹配固定模式（参数数量、类型、返回值使用方式）；
4. helper 不得被 `Function.prototype.toString` / `name` / `length` 观察；
5. 顶层 helper 删除会同时触发 `programBindings` 契约与全局快照差异（§2.2）——见 §7 风险 1。

**oracle / 目录 / 依赖**

- O1 + O2 + O3 + O4 + helper 形态哈希校验；
- 目录 `packages/restore/src/transformer/typescript/helpers.ts`；
- 依赖 P3-A + P3-C；`__awaiter/__generator` 依赖 §4.5；`__extends` 依赖 §4.6；
- 新增阈值建议：`tsHelperCanonicalExactRate = 1`。

---

### 4.8 JSX reconstruction（默认排除）

**为什么排除**

- JSX 不是可执行 script；它必须由 Babel / 编译器转换为 `React.createElement` / `jsx` 调用后才能在运行时执行（`packages/restore/src/deobfuscate.ts:317-318`；`packages/cj/src/cli/options.ts:113-127` 只把它作为 parser plugin）。
- 转换后的行为依赖 React 或等价宿主；quickjs 封闭运行时没有该宿主，等价性无法建立。
- IR 设计明确把 JSX 作为透传族，原因 `family/jsx`（`packages/analysis/src/ir-ops.ts:589-599`；`docs/analysis-ir.md:510-514`）。

**允许的非语义 lane（O6）**

- 启用 `parserPlugins: ["jsx"]` 解析；
- 用 `normalizeProgram`（`packages/verification/src/reconstruction/fidelity.ts:84-113`）比较 JSX AST 结构；
- 用 `measureReconstruction` 的 AST / token 指标做辅助证据（`fidelity.js:21-65`）；
- 可选：对 _已编译产物_ 在两个宿主 stub 之间做差分，但只能标记为 advisory，不能进入 `restore` / `clean` 的 fail-closed 语义 lane。

**目录与指标**

- 不进入 `packages/restore/src/transformer`；放 `packages/verification/src/reconstruction/evidence/jsx.ts`（future lane）；
- 不得新增到 `DEFAULT_THRESHOLDS` 的语义指标；如需要，使用 `jsxEvidence...` 且 `status: "open"` 表示未达标。

---

### 4.9 Source map recovery（默认排除）

**为什么排除**

- source map 是外部元数据，正确性是「生成位置 ↔ 原始位置」的映射关系，不是运行时行为；封闭运行时只比较行为指纹（`packages/engine/src/equivalence.ts`）。
- `Error.stack` 行列号明确排除在行为指纹之外（restore-spec:70-72；`packages/engine/src/describe.ts:16-18`），因此无法用运行时等价验证 map。
- `rebuildBundle()` 不请求 source map；只有 `utils/deobfuscate.js` 暴露 `sourceMaps` 选项且默认 `false`（`packages/restore/src/deobfuscate.ts:151,159`）。
- 仓库依赖中没有 source-map / trace-mapping 库（`package.json` dependencies 只含 Babel、oxlint、quickjs-wasi）。

**允许的映射 lane（O5）**

- 生成 map 后，对一组确定性锚点（标识符、语句边界、字符串字面量）做位置映射校验；
- 需要 VLQ 解码与 consumer 实现；可新增依赖或自研；
- 证据是映射摘要与锚点通过率，不是行为等价；
- 不得进入 `restore` / `clean` 的验收条件。

**目录**

- 无 transformer 目录；future `packages/verification/src/sourcemap/` 或独立工具。

---

## 5. 新 pass 目录汇总

| 目录 / 文件 | 能力 | 说明 |
| --- | --- | --- |
| `packages/restore/src/transformer/bundler/factory-graph.ts` | Webpack / Browserify / Modern | 静态模块图：模块表、require 边、入口、拒绝原因；唯一 owner |
| `packages/restore/src/transformer/bundler/webpack.ts` | Webpack | webpack 运行时形态识别与解包 |
| `packages/restore/src/transformer/bundler/browserify.ts` | Browserify | browserify shim 识别与解包 |
| `packages/restore/src/transformer/bundler/modern.ts`（可选） | Modern | 只识别 CJS/IIFE 产物；不生成 ESM |
| `packages/restore/src/transformer/syntax/es6.ts` | ES6+ | 逐类守卫的语法恢复 |
| `packages/restore/src/transformer/async/await.ts` | Async/await | 原生 Promise 链 → async/await |
| `packages/restore/src/transformer/class/class.ts` | Class | 窄子集 class 恢复 |
| `packages/restore/src/transformer/typescript/helpers.ts` | TS helpers | 允许清单内的 helper 消除 |
| `packages/verification/src/reconstruction/cases/*.js` | 全部 | P3-C 的自动发现语料；每能力一个模块，避免改 `generator.js` |
| `packages/verification/src/reconstruction/evidence/jsx.ts`（future） | JSX | 非语义证据 lane |
| `packages/verification/src/sourcemap/`（future） | Source map | 映射校验 lane |

注册与 `rebuild.js` / `buildPlugins()` 接线由 P3-J 统一完成，避免并行冲突（计划 §9）。新增 pass 必须放在 `packages/restore/src/transformer` 下（AGENTS.md）。

---

## 6. Phase 3 推荐顺序与依赖

### 6.1 依赖图

```text
A3（本文档）
  ├─ P3-A 契约扩展（允许内部绑定） ──┬─ P3-D Webpack ──┐
  │                                  ├─ P3-E Browserify ┤
  │                                  └─ P3-I TS helpers ┤
  ├─ P3-C 语料自动发现 ──────────────┼─ P3-F ES6+ ──────┤
  │                                  ├─ P3-G Async ─────┤
  │                                  └─ P3-H Class ─────┤
  └─ P3-B 观测扩展（描述符/name/length）┘                 │
                                                          ▼
                                                   P3-J 接线/文档
                                                          │
                                                          ▼
                                                   P3-K review/验收
```

共享关系：

- P3-D / P3-E / Modern 共用 `bundler/factory-graph.js`；
- P3-I `__awaiter/__generator` 依赖 P3-G；`__extends` 依赖 P3-H；
- P3-F 与 P3-G 相互独立，可并行；
- P3-B 只阻塞 P3-H；若 P3-B 不做，P3-H 必须保持关闭或只允许最保守形态。

### 6.2 推荐波次

| 波次 | 任务 | 理由 |
| --- | --- | --- |
| 3.0 | **P3-A + P3-C**，可并行；**P3-B** 视 class 是否在本批而定 | 契约与语料是所有能力的公共前置；P3-B 只影响 class |
| 3.1 | **P3-F + P3-G** 并行 | 两者都不改变顶层绑定、不需要 P3-A；只依赖 P3-C；风险最低，先建立 pass/语料/决策模板 |
| 3.2 | **P3-E → P3-D**（可并行，但 `factory-graph.js` 单写者） | Browserify shim 更简单，先验证静态模块图与解包边界；Webpack 复用同一解析器 |
| 3.3 | **P3-I** | 依赖 P3-A + P3-C；`__awaiter/__generator` 复用 P3-G；顶层 helper 需先裁决观测豁免（§7 风险 1） |
| 3.4 | **P3-H** | 风险最高：依赖 P3-B/C，且必须处理 prototype/descriptor/name/length 与顶层 TDZ；最后做 |
| 3.5 | **P3-J → P3-K** | 统一注册、CLI、文档、ontology、阈值；随后对抗式 review 与验收报告 |

### 6.3 每项能力的统一验收门槛

- accept 用例、refuse 用例、O1 `equivalent`、O2 规范形一致、O3 决策记录、O4 fail-closed 回退；
- 新增程序级指标必须 `= 1`（遵循 `packages/verification/src/reconstruction/benchmark.ts:42-59` 的 `DEFAULT_THRESHOLDS` 模式）；
- 任何修改 `packages/verification/src/reconstruction/generator.ts` / `benchmark.js` / 阈值的动作只由 P3-C / P3-J 执行，能力实现方只贡献 `packages/verification/src/reconstruction/cases/*.js`；
- 不得为了通过而放宽 `equivalent` / `replays >= 2` / truncated 判定。

---

## 7. 未决风险与需决策项

1. **TS helper 顶层删除 vs 全局快照观测（最高优先级）** `var __awaiter = ...` 在 script 顶层会创建全局可枚举属性；删除后快照 `added` 改变，O1 判 `different`。仅靠 `programBindings` 契约扩展（P3-A）不足以放行。可选方案：
   - (a) 只恢复函数/IIFE 作用域内的 helper（范围收窄，但可立即实现）；
   - (b) 在 P3-A 中追加「内部绑定观测豁免」：对声明的、静态证明未被外部读取/导出/动态访问的名字，快照与差分忽略其存在性；
   - (c) 保留残留声明以维持全局属性（恢复不完整，不建议）。 **需要计划 owner 裁决；未裁决前 P3-I 只能做 (a)。**

2. **Bundler unpacking 的全局属性差异** 类似问题：把 factory 局部 `var` 提升到 Program 顶层会创建全局属性。即便 P3-A 豁免 `programBindings`，O1 仍会看到 `added` 差异。实现必须保证输出不新增/删除全局自有可枚举属性（保留 wrapper / 块级 `let`），或与风险 1 共用观测豁免。

3. **Class 的观测扩展是否在本批** 现有验证器不观测 prototype 身份与描述符；`name` / `length` 只在函数值跨边界时被序列化。P3-B 若只扩展描述符/name/length，仍不能完全覆盖 prototype 身份传递闭包。建议：class 只允许最保守子集 + 强制静态守卫；P3-B 未完成前保持关闭。

4. **Async 的微任务 tick 差异** `await` 与 `.then` 的 tick 数可能不同；依赖 tick 数的日志顺序会被 O1 判 `different`。这是安全的 fail-closed，但可能降低恢复率。不得通过放宽判定来提升指标。

5. **ES6 `var→let` 的顶层与循环陷阱** 顶层转换能通过 `programBindings`（名字相同）但过不了 O1（全局属性）；循环闭包会改变每迭代绑定。必须在 pass 内硬拒绝，而不是依赖运行时兜底。

6. **模板串 / 解构 / 可选链的细粒度语义** 模板 cooked 值的换行归一化、`ToString` 副作用、getter 调用次数、方法调用 `this` 绑定、Annex B 特殊值，都可能造成 O1 `different`。守卫必须按类别显式编码。

7. **Source map 依赖缺失** 仓库没有 source-map / trace-mapping 依赖；O5 lane 需要新增依赖或自研 VLQ。它不应阻塞 Phase 3；作为 future lane 单独排期。

8. **JSX 宿主语义缺失** 只能做 O6 非语义证据；不得把 JSX 恢复结果送入 `restore` / `clean` 的验收路径。

9. **ESM 的未来可能性** quickjs-wasi 支持 `TYPE_MODULE`，但当前引擎有意只走 script。启用它会改变模块链接、import 解析、异步模块求值的证明边界，必须新开规格，不能作为本批的「放宽守卫」。

10. **契约只比较名字，不比较声明种类** `programBindings` 是名字集合（`packages/restore/src/model/contract.ts:155-205`）；`var→let/const`、`function→class` 在顶层都能通过契约但改变全局属性/提升/TDZ。任何依赖契约做安全判断的新 pass 都必须补充运行时或静态守卫。

11. **语料与阈值所有权** 按计划 §2 / §9，`packages/verification/src/reconstruction/generator.ts`、`benchmark.js`、阈值与 loc-budget 基线只能由 P3-C / P3-J / C1 维护；能力实现方只新增 `packages/verification/src/reconstruction/cases/*.js`，否则并行会冲突。

---

## 8. 结论摘要

- **可以进入默认路径（受限）**：Webpack、Browserify、ES6+ syntax、Async/await、TS helper（允许清单）、Class（窄子集）。
- **仅子集可用**：Modern bundler 只保留 CJS/IIFE；ESM 默认排除。
- **默认排除**：JSX、source map；只允许非语义 AST / 映射证据 lane。
- **两个结构性卡点**：
  1. `programBindings` + 全局属性观测共同阻止「提升/删除顶层绑定」；
  2. prototype 身份 / 描述符 / name-length 的观测缺口要求 class 与 TS helper 采用强制静态守卫，必要时扩展观测。
- **推荐顺序**：P3-A + P3-C（+按需 P3-B）→ P3-F + P3-G → P3-E → P3-D → P3-I → P3-H → P3-J → P3-K。
