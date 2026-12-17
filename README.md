# cj — JavaScript Bundle 清洁器 / 去混淆工具

基于 **Babel** 的 JavaScript 去混淆与 fail-closed 清洁器，覆盖表达式求值、
字面量规范化、编码解码、查表 / 引用解析和语法糖还原，表达式语句的控制流
还原，以及跨语句的“声明 + 赋值”合并。

默认入口是**一站式 clean**：无副作用重建 + quickjs 封闭运行时等价验证
（至少 2 次重放）+ 输出 lint 门禁；任一失败都回退原始输入。快速、未验证的
去混淆路径需要显式 `--deobfuscate`（`--sandbox` / `--decode-strings` 会隐含进入该路径）。所有变换都带有作用域、Binding、 directive prologue、原型链与完成值（completion value）等安全约束。

> 文档分工：本文件是**用户手册**，拥有产品能力、快速上手、开发命令、目录结构、各 pass 的安全边界与已知限制；
> 模式推断、选项组合、模式 × 选项兼容规则与示例见 [CLI 使用文档](https://github.com/CalderKnox/cj/blob/main/docs/cli.md)，逐项选项说明以 `pnpm cj -- --help` 为准。
> 架构与开发工作流见[架构与工程实践](#架构与工程实践)，仓库变更约定见 [AGENTS.md](AGENTS.md)，机器可校验的语义模型见 [ontology/README.md](ontology/README.md)。

## 使用

```bash
pnpm install

# 默认：一站式 clean（重建 + 封闭运行时等价 + lint；失败即回退）
pnpm cj -- target.js

# 快速去混淆（不重建、不验证、不过 lint）
pnpm cj -- target.js --deobfuscate -o target.deobfuscated.js --compact

# 额外尝试 Base64 / URL / HTML 编码字符串解码（启发式）
pnpm cj -- target.js --decode-strings

# 在 QuickJS 沙箱中执行 XOR / RC4 / 自定义解码函数
pnpm cj -- target.js --sandbox

# 无副作用彻底重建（固定点 + 静态契约 + 审计产物）
pnpm cj -- target.js --rebuild -o target.rebuilt.js --audit rebuild.audit.json
pnpm rebuild -- target.js --audit rebuild.audit.json -o target.rebuilt.js

# 封闭运行时还原：重建 + quickjs 闭环境等价 + 重放（失败即回退）
pnpm cj -- target.js --restore --replays 2 -o target.restored.js --audit restore.audit.json
pnpm restore -- target.js -o target.restored.js --audit restore.audit.json

# 一站式 fail-closed 清洁：强制 strict + 验证 + replays >= 2（失败即回退）
pnpm cj -- target.js --clean -o target.clean.js --audit clean.audit.json
pnpm clean -- target.js -o target.clean.js --audit clean.audit.json

# 一站式 clean + 沙箱前导重放：预处理结果先与原始输入做封闭运行时等价，
# 再重建 / 验证 / lint；任一步失败都回退原始输入
pnpm cj -- target.js --clean --sandbox -o target.clean.js --audit clean.audit.json

# 在封闭运行时重放等价门禁下做验证驱动重建：
# 删除 / 桩化未被观测的代码，只有重放指纹相同的候选才会被接受
pnpm cj -- target.js --clean --sandbox --reduce --compact -o target.clean.js --audit clean.audit.json

# 只读程序分析：输出 MECE 分析层 JSON 报告（不执行、不修改输入）
pnpm cj -- target.js --analyze -o analysis.json
pnpm cj -- target.js --analyze --analyses dataflow,taint
# 注入运行时观察做静态 × 动态交叉验证（观察由外部收集；本命令仍不执行输入）
pnpm cj -- target.js --analyze --dynamic observations.json
pnpm cj -- target.js --analyze --insight --trace runtime-trace.json
pnpm cj -- target.js --analyze --cpg -o analysis.json
# 洞察引擎：八动词、能力、证据、解释、probe / concolic 计划与裁决
pnpm cj -- target.js --analyze --insight -o insight.json
# 可选：把洞察压缩成只读审计证据（rebuild / restore / clean）
pnpm cj -- target.js --rebuild --insight --audit rebuild.audit.json
# 真实动态分析：在封闭运行时执行内存插桩副本，采集 trace / fuzz
pnpm cj -- target.js --restore --runtime-trace --fuzz --audit restore.audit.json

# 查看所有选项
pnpm cj -- --help
```

选项与默认值以 `pnpm cj -- --help` 为准；模式推断、选项组合、模式 × 选项兼容规则与示例见 [CLI 使用文档](https://github.com/CalderKnox/cj/blob/main/docs/cli.md)。分析报告字段见 [程序分析契约](https://github.com/CalderKnox/cj/blob/main/docs/program-analysis.md)，
运行时观测与洞察字段见 [洞察引擎](#洞察引擎packagesanalysissrc)。

作为库使用：

```js
import { deobfuscate, deobfuscateAsync } from "cj";

// 同步流水线（不包含沙箱）
const output = deobfuscate("var a = 0x10 * 2; var b = !0;");
// var a = 32;
// var b = true;

// 异步流水线（可选 QuickJS 沙箱）
// sandbox: true 时默认启用封闭表达式与动态常量求值；
// dynamicEval: false 关闭表达式类，dynamicConstants: false 只关闭常量环境。
const output2 = await deobfuscateAsync(code, {
  sandbox: true,
  sandboxOptions: { timeoutMs: 500, maxStringLength: 10_000 },
});
```

只启用声明合并 pass：

```js
import { transformSync } from "@babel/core";
import { mergeDeclarationAndAssignment } from "cj";

transformSync(code, {
  configFile: false,
  babelrc: false,
  plugins: [mergeDeclarationAndAssignment()],
});
```

## 功能概览

cj 把去混淆实现成一条**分层编译 + 程序分析证明**的流水线：它不“猜测”语义，
而是按编译器的五个层次识别并重建程序结构——声明（绑定从哪来）、表达式
（值是什么）、语句（求值顺序与完成值）、数据与数据流（值能否被证明恒定）、
控制结构与控制流（真实的分支、循环与状态转移）。除显式可选的启发式字符串解码与沙箱执行外，每一层只做静态可证明的
改写，无法证明时保持原样；`rebuild` / `restore` / `clean` 再把“保持原样”升级为 fail-closed。

**结论先行：**

- 日常使用默认 `clean`：重建 → 封闭运行时等价 → lint，任一步失败都回退原输入；
- 只要快、不要验证：`--deobfuscate`；
- 只读审计、不执行也不改代码：`--analyze`；
- 需要离线零执行：`--rebuild`；需要闭环境等价证明：`--restore`。

### 能力地图（MECE）

| 层次 | 回答的问题 | 主要能力 |
| --- | --- | --- |
| 声明 | 绑定在哪引入、何时初始化、是否仍被使用？ | 声明合并、声明 / 赋值单一化、未使用绑定删除 |
| 表达式 | 这个表达式的值能否静态确定？ | 常量折叠、字面量与编码、查表、内建与投影、语法糖、右值折叠 |
| 语句 | 哪些求值顺序、完成值与 directive 语义必须保留？ | 逗号提升、directive 保护、条件括号恢复、纯语句删除 |
| 数据与数据流 | 值从定义到使用是否唯一、恒定、未逃逸？ | 局部常量传播、混合分析折叠、常量表、受限函数内联 |
| 控制结构与控制流 | 真实的分支、循环与状态转移是什么？ | 表达式语句 → `if`、switch / `sum(states)` 展开、死分支折叠 |

> 生效路径中，“默认开”表示快速路径与 `--rebuild` 基础 pass 均启用；“快速路径默认开”指去混淆快速路径（含 `--sandbox` / `--decode-strings` 与 `--clean --sandbox` 的预处理段）；“结构删除阶段”只存在于 `--rebuild` / `--restore` / `--clean`，其中 `--clean` 是默认命令。

### 1. 声明

声明层改变声明与赋值的**绑定形态**，但不改变求值顺序与初始化时机：`var` 绑定在进入函数时已经创建，因此可以把声明下移到赋值点；`let` / `const` 受 TDZ 约束，只做就地合并或拒绝。

| 能力 | 做什么 | 生效路径 |
| --- | --- | --- |
| 声明合并 | `var a; a = 1;` → `var a = 1;`；支持跨分支 / 循环下移，带遮蔽、TDZ、`export` 与 `for` 头部守卫 | 默认开（`mergeDeclarationAndAssignment`） |
| 声明 / 赋值 / 初始化单一化 | 多声明符 → 一声明一 declarator；重复 `var` 声明折叠为赋值；`a = 1, b = 2;` → 单语句单赋值；链式 `a = b = c = 1` 拆成顺序赋值（仅函数局部 Identifier 目标） | 默认开（`normalizeSingleBindings`） |
| 未使用 catch 绑定删除 | 零引用、零写入的 `catch (e)` → `catch`；嵌套闭包捕获计为引用，Annex B 同名 `var` / function 保持原样 | 默认开（`dropUnusedCatchBinding`） |
| 死绑定删除 | 函数局部零引用、零写入、初始化器无副作用的绑定 | `--rebuild` / `--restore` / `--clean` 的结构删除阶段 |

### 2. 表达式

表达式层处理**单个表达式内部**的值：字面量、常量运算、已知全局函数、
字面量成员读取、内建调用与投影。求值对象限于自包含常量或可证明未被改写的
只读数据，不执行用户代码（沙箱路径除外；`--decode-strings` 是启发式解码，可能误判）。

| 能力 | 做什么 | 生效路径 |
| --- | --- | --- |
| 常量折叠 | 算术 / 位运算 / 比较 / 逻辑 / 三元 / 逗号 / 模板字符串；逻辑短路在左侧可判定时保留短路 | 默认开（`foldConstants`） |
| 字面量与编码 | 进制还原（`0x1F` → `31`）、数字分隔符（`1_000` → `1000`）、字符串转义解码（`"\x41B"` → `"AB"`） | 默认开（`normalizeLiterals`） |
| 已知解码调用 | 未遮蔽、未被静态改写的 `atob` / `decodeURI(Component)` / `unescape` / `String.fromCharCode` / `String.fromCodePoint` | 默认开（`foldDecoderCalls`） |
| 启发式字符串解码 | Base64 / Base64URL / URL Encode / HTML Entity 原始字符串解码，跳过模块说明符位置 | 关（`--decode-strings`） |
| 自身属性查表 | 字面量对象 / 数组 / 字符串的自身数据属性与 `length`；拒绝原型属性、越界下标、getter、spread、`__proto__` | 默认开（`resolveMemberAccess`） |
| JSON 字面量化 | `JSON.stringify(<纯字面量>)` → 字符串；`JSON.stringify(JSON.parse(<常量>).<静态链>)` → 字符串；`JSON.parse(<常量>)` → 原始值 / 端点投影（全局 `JSON` 未遮蔽 / 改写） | 默认开（`resolveJsonLiterals`） |
| 纯数值内建 | `Math.max(1, 2)`、`parseInt("10", 10)`、`Number("5")` 等常量调用 → 字面量 | 默认开（`resolveNumericBuiltins`） |
| 端点投影 | `Object.keys/values/entries`、字符串 `split`、数组 `flat` / `concat` 的终点索引与 `length` → 字面量 | 默认开（`resolveObjectGlobals` / `resolveSplitProjections` / `resolveArrayProjections`） |
| 语法糖 | `obj["key"]` → `obj.key`（仅合法 ASCII 标识符）、静态模板 → 字符串、`RegExp("\\d+")` → `/\d+/` | 默认开（member access / `desugarRegExp`；静态模板由常量折叠处理） |
| 右值折叠 | 右值整体值已知且副作用只写同一目标绑定 → 右值替换为字面量（保留赋值本身） | 默认开（`foldRightHandSides`） |
| 沙箱解码 | 多语句解码函数在 QuickJS 中执行；解析变量实参 / 常量别名 / 常量池，支持确定性前导重放与 JSFuck 原生源码字符读取 | 关（`--sandbox`；同步 API 不可用） |
| 沙箱动态求值 | 在 QuickJS 中求值**封闭纯表达式**（字符串 split / reverse / join 链、确定性内建调用、JSON / Object 投影等）并把原始值回填到读取点；无自由标识符、无副作用、结果必须可字面量化，失败保持原样 | 关（`--sandbox`；`dynamicEval:false` 只保留解码函数 / 原生源码读取） |
| 动态常量求值 | 在封闭表达式基础上，把被混合分析证明为**可字面量化原始常量**的自由标识符（含跨分支 / 赋值汇合）以全新临时名打包进 QuickJS，与表达式一起求值；每个读取点只解析一次且总解析次数有预算，非原始值 / `NaN` / `Infinity` / `-0` 拒绝 | 关（`--sandbox` 且 `dynamicEval` 开；`dynamicConstants:false` 可单独关闭） |

### 3. 语句

语句层处理**语句序列**：求值顺序、被丢弃的表达式值、脚本完成值与 directive prologue。这里不跨语句证明值，只做语法位置上的等价重排。

| 能力 | 做什么 | 生效路径 |
| --- | --- | --- |
| 逗号表达式提升 | `return` / `if` / `throw` / `for` 初始化器 / 单声明符初始值中的两元素逗号表达式，把前一元素提升为独立语句；仅目标在函数内语句列表、前导元素为 lint 安全表达式，单语句体 / 完成值 / directive 位置 / 不可达代码之后 / 直接 `eval` / `with` 保持原样 | 默认开（`splitSequences`） |
| directive 保护 | 禁止在 directive prologue 位置把表达式替换成字符串；带括号的 prologue 字符串改写为 `(0, "use strict")` | 默认开（`protectDirectives`，始终最后执行；rebuild 的结构 pass 插在它之前） |
| 条件赋值括号 | 在 `if` / `while` / `do-while` / `for` / 三元测试位置恢复 `(e = f())` 的显式分组，避免丢失分组语义 | 默认开（`parenthesizeConditions`） |
| 纯语句删除 | 函数体内无副作用的表达式语句与空语句 | `--rebuild` / `--restore` / `--clean` 的结构删除阶段 |

### 4. 数据与数据流

数据流层回答“这个值从哪来、是否唯一、是否逃逸”。它把局部常量传播、
唯一到达定义、抽象解释、符号可达性与引用逃逸分析组合起来，为跨语句 / 跨过程的改写提供证明；证明不成立时不改写。

| 能力 | 做什么 | 生效路径 |
| --- | --- | --- |
| 局部常量传播 | 同作用域直线语句内的字面量绑定 → 后续读取、`.length`、字符串下标、白名单纯字符串方法 | 默认开（`foldLocalConstants`） |
| 混合分析折叠 | 唯一到达定义 + 抽象解释 + 符号可达性共同证明的常量读取与已知解码调用 | 快速路径默认开（`foldHybridConstants`；`hybridFold: false` 可关；rebuild、restore 与不带 `--sandbox` 的 clean 不启用，`--clean --sandbox` 的预处理段会启用） |
| 常量表与引用解析 | 未重赋值且所有引用均为成员读取的数组 / 对象常量表；写入、`delete`、逃逸、getter、函数值 / spread 保守跳过 | 默认开（`resolveLiteralTables`） |
| 受限函数内联 | 单 `return` 纯函数 + 常量实参 → 字面量 / 查表结果；恒等与纯偏移 call-through、只读常量池方法调用 | 默认开（`inlineSimpleFunctions`） |

这些证明由 `packages/analysis/src` 的分层引擎提供：CFG、效果分类、引用、到达定义 / 活跃变量、抽象解释、符号执行、调用图与污点分析。分析只读、有界、可审计；`--analyze` 可单独输出同一套结论。程序作用域的 `var undefined / NaN / Infinity = ...` 不参与任何常量证明：这些名字是只读全局属性，初始化器不会改写读取值（sloppy 静默失败，strict / module 运行期抛错）；函数作用域的同名局部绑定不受影响，事实层以 `non-writable-global` 拒绝。存在动态代码入口时，程序作用域的可写 `var` / `let` 读取同样拒绝（`dynamic-code-global-write`）：间接 eval / Function 可以在全局作用域写入。

### 5. 控制结构与控制流

控制流层从平坦化的状态机与短路表达式中恢复**显式分支、循环与顺序结构**。
展开用支配树 / 后支配树证明可达性与汇合点，删除受效果分类约束。

| 能力 | 做什么 | 生效路径 |
| --- | --- | --- |
| 表达式语句 → `if` | 值被丢弃的 `a && b()` / `a \|\| b()` / `c ? a() : b()` → 显式分支；保护脚本完成值、directive 与 `??` | 默认开（`convertExpressionsToIf`） |
| switch dispatcher 还原 | `while (true) { switch (state) ... }` → 顺序 / 条件语句；前向支配树识别回边（循环）并拒绝，后支配树定位条件分支汇合点并驱动区域展开 | 默认开（`restoreSwitchDispatchers`） |
| `sum(states)` 状态机 | 数字数组状态向量的 `sum(states)` 分派 → 具体向量模拟 + 符号分支展开 | 默认开（同一 dispatcher pass） |
| 常量死分支折叠 | `if (false)` / `if (true)` 等常量分支；要求被删除的分支内无 `var` / function 提升，保留分支不得是裸 function / class 声明 | `--rebuild` / `--restore` / `--clean` 的结构删除阶段 |
| 验证驱动结构折叠 | 无引用声明删除、函数体桩化、IIFE 解包 / 内联、尾部 `return` 降级、初始化器提升等候选 | 关（`--reduce`，仅 `--restore` / `--clean`） |

### 跨层：只读分析与运行模式

五类 pass 之上是**组合层**：同一组改写可以按不同验证强度运行，也可以只分析
不改写。`--analyze` 与 `--rebuild` 从不执行输入；`--restore` / `--clean` 才使用 `packages/engine/src` 的封闭运行时。

| 能力 | 做什么 | 默认 |
| --- | --- | --- |
| 只读程序分析 | CFG、效果分类、引用、数据流、抽象解释、符号执行、调用图、污点与动态证据交叉验证；输出 MECE JSON 报告，不执行、不改 AST | 关（`--analyze`） |
| 代码属性图（CPG） | 把 CFG、Reference Graph、Call Graph、may DUG / DFG、CDG 与 PDG 投影成一张带类型的图；提供 may 切片、def-use 链与 callers / callees 查询 | 关（`--analyze --cpg`） |
| 洞察引擎 | 八动词能力分类、CFA、约束求解、类型/作用、probe / fuzz / concolic 计划；输出证据、解释、置信度与裁决 | 关（`--analyze --insight`） |
| 模式扫描 | AST 规则匹配动态代码、原型 / 反射写入、危险调用、ReDoS、debugger、空 catch | 洞察 / `audit.insight` |
| 运行时追踪 | **真实执行**：内存插桩副本在封闭运行时采集调用序列 / 分支 / 参数值 / 值流污点；也可注入 `--trace` JSON 做静态交叉验证 | 关（`--restore/--clean --runtime-trace`；`--analyze --insight --trace`） |
| 动态插桩 | 只改写内存副本，插入 `__cj_*` 探针后在 quickjs 执行；磁盘文件不变 | 关（`--runtime-trace`） |
| 模糊测试 | **真实执行** concolic campaign：逐用例注入 globals，监控异常与分支覆盖 | 关（`--restore/--clean --fuzz`） |
| 洞察审计证据 | 把洞察压缩成 `audit.insight`（候选 / probes / seeds / judgement）；只读、默认关闭 | 关（`--rebuild` / `--restore` / `--clean` + `--insight`） |
| 无副作用重建 | 固定点 + 基础 pass 之外的结构变换（bundler 解包、间接调用 / 跳转、async/await、ES6+ 语法、class 与 TS helper 还原，以及纯语句 / 死分支 / 死绑定三类结构删除；默认开关见 `packages/restore/src/rebuild.ts` 的 `transforms` 默认值）+ 静态契约 / 收敛 / 幂等复核 | 关（`--rebuild`）；从不执行输入 |
| 封闭还原 | rebuild + quickjs 封闭运行时 + 固定 seed / 虚拟时钟 + 重放差分 | 关（`--restore`） |
| 一站式清洁 | restore 强制 `strict` + `replays >= 2` + 差分 oxlint 门禁 | **默认**（`--clean`） |
| 验证驱动重建 | 删除 / 桩化未被观测的代码；每条候选与原始输入在闭环境重放等价后才接受 | 关（`--reduce`，仅 `--restore` / `--clean`） |

**流水线顺序**固定为：表达式 / 字面量归一化 → 右值折叠与已知解码 → 查表、
内建与投影 → 语法糖 → 函数内联 → 表达式语句转 `if` →（可选）字符串解码 → 常量表还原 → dispatcher 还原 →（可选）沙箱解码、封闭表达式与动态常量求值 → 局部常量传播 →（可选）混合分析折叠 → 声明 / 赋值单一化 → 声明合并 → 未使用 catch 绑定删除 → 逗号提升 → 条件括号 → directive 保护（基础 pass 列表最后；rebuild 的结构删除 pass 在其之前插入，保护仍最后）。前段先制造常量键，后段再做结构与声明重建。整组 pass 由共享固定点驱动迭代，终止条件为 `Object.is(上一轮输出, 本轮输出)`（振荡或 `maxRounds` 耗尽时停止；`rebuild` 会 fail-closed 回退）。

## 各 pass 的安全边界

### 1. 表达式求值

只求值**自包含常量表达式**：字面量、常量运算、模板字符串、三元 / 逗号。
不解析任何标识符或函数调用，因此不会被作用域遮蔽、getter 或运行时
副作用影响。

```js
0x10 * 2        → 32
1 << 4          → 16
!0 / !1         → true / false
"he" + "llo"    → "hello"
true ? 1 : 2    → 1
(1, 2, 3)       → 3
```

逻辑短路在左侧可判定时不求右侧值：

```js
false && f()    → false
true && f()     → f()
null ?? 1       → 1
```

`NaN` / `Infinity` / `-0` 不会被折成可被遮蔽的全局标识符，保持原样。

算术 / 位运算中的数字字符串操作数会先做无副作用的 ToNumber 规范化
（`x - "0x1d3"` → `x - 467`，`"0x10" & x` → `16 & x`）；`+`（可能是字符串
拼接）、关系 / 相等运算以及 `NaN` / `Infinity` / `-0` 保持原样。

字面量数组 / 对象也可以参与求值，但只允许读取**自身数据属性**：

```js
![]              → false
+[]              → 0
[] + []          → ""
"false"[0]       → "f"
[1, 2].length    → 2
({ a: 1 }).a     → 1
[][[]]           → undefined   // 仅当程序不存在任何原型写入时
```

原型继承属性（`[]["filter"]`、`({}).toString`）、越界下标、getter / spread / 计算键不会被求值。`[][[]]` 的空键补全只在 `collectGlobalTaint` 证明没有 `.prototype` 写入、直接 `eval` 或 `with` 时启用；否则保持原样，避免把
被污染的原型读取误折成 `undefined`。

#### 局部常量传播

在同一函数 / Program 的直线语句序列内，pass 会记录局部绑定的字面量值，
并折叠后续读取、`.length`、字符串下标以及白名单内的纯字符串方法：

```js
var a = "abcdef";
a = a.slice(0, 4); // a → "abcd"
var b = a; // b → "abcd"
```

初始化器内部针对同一个 `var` 的赋值链也会整体折叠：

```js
var a = (a = (a = "abcdefgh").slice(0, 6)).slice(0, 4);
// → var a = "abcd";
```

安全边界：

- 分支按环境交集处理；循环进入前会剔除循环内被改写的绑定，循环后也不再
  沿用旧值；
- 未知调用、成员读取、迭代 / spread、`in` / `instanceof` 等可能执行用户
  代码的位置会清除被闭包捕获的绑定；
- 存在直接 `eval`、`with`，或函数使用 `arguments` 别名（sloppy 参数映射）
  时跳过；
- `let` / `const` 初始化器中的赋值不整体折叠（TDZ 可能抛异常）；
- 只折叠白名单字符串方法；任何静态可观察的 `prototype` 方法写入都会使折叠
  保守失效，包括计算键通配、`String.prototype` 别名 / 持有者 / 多构造器别名集合、全局对象成员的非直接持有者根（如 `window.x.y`）、赋值 / 逻辑赋值 / 本地工厂返回的持有者与原型值、`__proto__` 链、`defineProperty` / `__defineGetter__` / `assign` / `setPrototypeOf`，以及经局部函数参数、调用实参或 spread 传入的持有者 / 间接写入；别名解析覆盖解构 / 默认值 / rest / `for-of` 写入目标、spread 数组槽位与 `.apply` 未知实参数组（`applyUnknown`），并按节点维护循环守卫；getter 返回值按解构模式展开，未知分支并入未知值，逻辑赋值合并两侧操作数，字面量成员读取直接解析；
- 未声明或可能处于 TDZ 的绑定读取视为可能抛 `ReferenceError`，不会为
  折叠而删除；
- 具名函数 / 类表达式的不可变名字绑定不参与常量传播：非严格模式下对它们
  的写入会被静默忽略，严格模式下会抛 `TypeError`；混合分析也不会把这类
  写入当作唯一到达定义；
- `switch (state)` 判别式保持原样，避免破坏 switch dispatcher 还原；
- 同一套安全规则同时用于 `deobfuscate`、`--rebuild`、`--restore` 与 `--clean`。

#### 右值折叠

对赋值和声明的右值做“整体折叠”：当右值最终值已知，且右值内部的全部
副作用都只是对**同一个目标绑定**的简单赋值时，把整个右值替换成字面量：

```js
var a;
a = (a = (a = "KT0kPwUoNBUePTg=tqg5&WsWjaBE4aNM").slice(0, a.length - 4)).slice(
  0,
  a.length - 4
);
// → a = "KT0kPwUoNBUePTg=tqg5&WsW";
```

不会折叠的情况：

- 右值写入了其它绑定、成员或全局（可能触发 setter / 被闭包观察）；
- 右值读取未声明或可能处于 TDZ 的绑定（读取可能抛 `ReferenceError`）；
- 右值包含复合赋值 / 自增自减（类型转换可能抛异常）；
- `let` / `const` 初始化器内部存在写入（可能触发 TDZ）；
- 右值调用未知函数、读取未知成员、迭代或 spread。

### 2. 字面量与编码

Babel 会保留 `extra.raw`，所以去混淆 pass 会删除它，让生成器按规范值
重新输出：

```js
0x1F             → 31
0b1010           → 10
1_000            → 1000
"\x41B"     → "AB"
```

已知全局解码函数只有在**未被遮蔽、未被静态改写**且不存在直接 `eval` / `with` 时才会折叠：

```js
atob("aGVsbG8=")            → "hello"
decodeURIComponent("%41")   → "A"
String.fromCharCode(65, 66) → "AB"
```

Base64 / URL / HTML 的**原始字符串启发式解码**默认关闭，因为它可能误伤
看起来像编码的普通字符串。启用后仍会跳过 import/export/require 等模块
说明符位置。

### 3. 查表与引用解析

字面量成员访问只解析**自身数据属性**：

```js
({"a": 1})["a"]   → 1
[1, 2][0]         → 1
[1, 2].length     → 2
"abc".length      → 3
"abc"[1]          → "b"
```

以下情况保持原样：

- 缺失属性（可能来自原型链，例如 `({}).toString`）；
- 越界索引（原型可能被扩展）；
- getter / setter / method / spread 对象；
- `__proto__` 属性；
- 赋值 / `delete` / 解构目标等非读取位置。

常量表还原支持数组和对象：

```js
var table = ["alpha", "beta"];
table[0]       → "alpha"
table.length   → 2

const pool = { a: 1, b: "x" };
pool.a         → 1
pool["b"]      → "x"
```

要求绑定没有被重新赋值，且**所有引用**都是成员读取（动态键读取允许，但只跳过
该引用）。只要出现一次成员写入、`delete`、把表传给其他函数等 “逃逸”行为，
整张表就保持原样。声明本身不会被删除，因此副作用和全局绑定语义不变。

读取还必须可证明发生在表初始化之后：`use(table[0]); var table = [...]` （读到 `undefined`）与 `use(pool.a); const pool = ...`（TDZ）都保持原样；
不可证明的单个读取只跳过该引用，不影响同一张表其它已初始化位置的静态键折叠。
但表内只要出现函数值、访问器 / 方法、spread 或动态键，整表的值就无法静态
确定（其它引用可能通过读取 getter 或 `.call` / `?.()` 调用改写表），整表保持原样。
顶层 `var` / 函数声明还是全局对象属性：若程序存在 `globalThis.table = ...`、 `Object.defineProperty(globalThis, "table", ...)` 或动态键全局写入，顶层表保持
原样；程序出现直接 eval / `(0, eval)` / `Function` 构造器引用时整个 pass 保守跳过。
嵌套函数里的读取只有在函数的所有引用都位于声明之后的兄弟语句时才还原。

### 4. 语法糖

```js
obj["foo"]          → obj.foo        （仅合法 ASCII 标识符）
`hello`             → "hello"
`a${1}b`            → "a1b"
new RegExp("\\d+")  → /\d+/
RegExp("a", "g")    → /a/g
```

以下情况不转换：

- 动态模板（`` `${x}` ``）不转成字符串拼接——模板的 ToString 语义与 `+` 的 ToPrimitive 语义并不等价；
- 含 `/` 或行终止符的 RegExp pattern（Babel 生成 regex literal 时不会
  自动转义 `/`）；
- 空 pattern、动态参数、被遮蔽的 `RegExp`。

### 5. 表达式语句转 if

只处理**值会被丢弃**的 ExpressionStatement：

```js
a && b();            → if (a) b();
a || b();            → if (!a) b();
c ? a() : b();       → if (c) a(); else b();
a(), b && c(), d();  → a(); if (b) c(); d();
```

`&&` / `||` 的左值只求值一次，`if` 的 ToBoolean 判定与短路语义完全一致；
逗号表达式拆成顺序语句时求值顺序不变。以下情况保持原样：

- 值被使用的位置（`return a && b`、赋值、实参、初始化器）；
- 存在直接 `eval`：表达式语句的 completion value 会参与 eval，而 `if` 的 completion value 与原逻辑表达式不同；
- 语句处于脚本**完成值位置**时，其最后一个元素保持原样（`a && b();` 的完成值是 `a` 或 `b()`，变成 `if` 后是 `undefined`）；逗号表达式前面
  的元素仍可安全语句化；
- `??`：`document.all` 这类 IsHTMLDDA 对象满足 `x == null` 却不满足 `??` 的 IsNullOrUndefined，转换并不等价；
- 拆分逗号表达式时首元素是 directive prologue 位置的字符串字面量。

### 5.1 未使用 catch 绑定删除

`try {...} catch (e) {...}` 中的 `e` 若零引用、零写入（嵌套闭包捕获也计为
引用），改为 ES2019 的 `catch {...}`。catch 绑定创建本身没有可观察副作用；
解构参数、直接 `eval` / `with`，以及 catch 体内同名 `var` / function 声明
（sloppy 模式的 Annex B 初始化会把值写入外层同名绑定）都保持原样。删除后同时消除 `no-unused-vars` 诊断，改善最严格 lint 结果。

### 5.2 逗号表达式提升

`return` / `if` / `throw` / `for` 初始化器 / 单声明符 `var`/`let` 初始值里的 **两元素**逗号表达式，在值被丢弃、求值顺序不变的位置把前一元素提升为独立
语句：

```js
return (a(), b);      →  a(); return b;
if ((a(), b)) ...     →  a(); if (b) ...
for ((a(), b); t; u)  →  a(); for (b; t; u)
var x = (a(), b);     →  a(); var x = b;
```

只处理两元素：`SequenceExpression` 是一个 AST 节点，拆成 n-1 条语句会让
三元素以上的节点数增加。安全边界：目标必须在语句列表（label / 循环 / `if` 单语句体不拆）；必须在函数内部（脚本完成值可被宿主观察）；前一元素
必须是 lint 安全语句表达式（调用 / 赋值 / update / new / await / yield / delete），否则 `x;` / ``tag`x`;`` 会新增 `no-unused-expressions` 诊断；
不可达代码（无条件终止语句之后）与 directive prologue 位置的字符串保持
原样；存在直接 `eval` / `with` 时整体跳过。

### 6. directive 保护

Babel 重新生成代码时会丢掉括号，导致 `("use strict");` 变成真正的 directive。工具会：

- 禁止任何 pass 在 directive prologue 位置把表达式替换成字符串字面量；
- 把带括号的 prologue 字符串改写为 `(0, "use strict");`，保持非 directive 语义。

### 7. 条件赋值括号

Babel 生成器只保留语法必需的括号。输入里的 `if ((e = f()))` 常用来表达 “这是有意的赋值”，重新生成后会变成 `if (e = f())`，触发 oxlint correctness 的 `no-cond-assign`。工具在 `Program.exit` 末尾把 `if` / `while` / `do-while` / `for` / 三元测试位置上的 `AssignmentExpression` 包回 `ParenthesizedExpression`：

- 括号是透明节点，求值顺序、次数、异常与绑定写入都不变；
- 多轮 pipeline 下稳定，最终输出达到固定点；
- 它只恢复分组写法，不读取或依赖 lint 诊断，因此不构成“为了过 lint 而改写”。

## 声明与赋值合并

核心策略是**把声明下移到赋值处**，而不是把赋值上移：

```js
// before
var x;
init();
if (cond) x = compute();

// after
init();
if (cond) var x = compute();
```

因为 `var` 绑定在进入函数时已经创建并初始化为 `undefined`，声明文本位置
无关；赋值点完全不动，副作用、控制流、循环次数都不变。

| 风险                                   | 处理方式                         |
| -------------------------------------- | -------------------------------- |
| 赋值在嵌套函数里                       | 跳过（移进去会创建新绑定）       |
| 被 `let` / 参数 / class / 块级函数遮蔽 | 按 Binding 身份跳过              |
| `let` / `const` 的 TDZ                 | 只允许紧邻赋值的就地合并         |
| `let` RHS 读取目标或后续 declarator    | 跳过                             |
| `let` RHS 调用用户代码 / getter / eval | 跳过（仅允许静态初始化器）       |
| 声明后还有带初始化器的 declarator      | 跳过紧邻合并，改用保持顺序的拆分 |
| `export var x;`                        | 只允许就地合并                   |
| `for (var x;;)` 头部                   | 跳过                             |
| 解构 / 复合赋值 / 非语句位置赋值       | 跳过                             |

## 声明 / 赋值 / 初始化单一化

在声明合并之前，先把多 declarator / 链式赋值拆成“一条声明一个 declarator、一条语句一次赋值”，合并 pass 再把紧邻赋值折回单一 declarator 的初始化器：

```js
var a = 1, b = 2;   → var a = 1; var b = 2;
let a = 1, b = 2;   → let a = 1; let b = 2;
a = 1, b = 2;       → a = 1; b = 2;
foo(), bar();       → foo(); bar();
if (c) var a = 1, b = 2;
                    → if (c) { var a = 1; var b = 2; }

// 链式赋值要求所有目标都是函数局部 Identifier 绑定：
function f() {
  var a, b, c;
  a = b = c = 1;    → c = 1; b = c; a = b;
  a = b = 1, c = 2; → b = 1; a = b; c = 2;
}
```

语句块位置的 `return (a = 1, a + 1);` 也会拆成 `a = 1; return a + 1;`；
前 n-1 项必须是赋值 / 更新 / 调用 / new / `delete` 这类在语句位置也合法的
表达式（三元、逻辑短路与 tagged template 保持原样，避免 `no-unused-expressions`），且拆分后不会把字符串字面量提升为 directive。

安全边界：

- 出现直接 `eval` / `with` 时整体跳过；
- 声明拆分只处理 `var` / `let` / `const`，跳过 `export`、`for` 头部、 `for-in/of` 左侧、label 与 TS `declare`；
- 单语句位置只拆 `var` 并包成 block；`let` / `const` 在该位置本来不合法；
- 链式赋值只拆所有目标都是**函数局部 Identifier 绑定**的链。局部读取不会
  触发 getter / Proxy，因此额外的 `b` 读取不可观测；具名函数 / 类表达式的
  不可变名字绑定不拆（非严格模式下写入会被静默忽略）；
- 成员目标、解构目标、全局绑定、`arguments`、复合赋值一律不拆；
- 逗号表达式只在 **ExpressionStatement** 位置与可安全拆分的 **return** 位置拆分。语句位置拆分后最后一个元素仍是最后一条语句，因此 Program / block 的 completion value 不变；
- directive prologue 中**首元素**是字符串字面量的逗号表达式保持原样：拆成
  独立语句会把它变成真正的 directive，改变严格模式语义；普通嵌套块与 class static block 没有 directive prologue，仍可正常拆分；`(0, "use strict")` 这类 protectDirectives 保护序列也保留，避免新增 `no-unused-expressions` 诊断；
- 值仍被使用的逗号表达式（实参、条件、初始化器、非语句块的 `return a, b`）不在本 pass 的证明范围，保持原样；
- 声明合并与死绑定删除带有 directive-promotion 守卫：删除整条语句不会把紧随其后的字符串提升为真正的 directive；
- 初始化器内部嵌套的赋值链（如 `var a = (b = c)`）不拆：`let` / `const` 的 TDZ 无法通过“先声明、后赋值”保持，因此不纳入本 pass 的证明范围；同时声明合并不会把 `a = b = c` 整体搬进 declarator，避免**制造**新的初始化器链；
- 目标既有全局 setter 又有本地读取的组合不在证明范围内，直接拒绝。

## 受限函数内联（第 1 阶段）

只处理**单一 return 表达式的纯函数**，并且实参可内联；同时支持只读常量池上的
纯方法调用（`pool.f(...)`）：

```js
function d(i) {
  return table[i - 0x10];
}
var table = ["a", "b", "c"];
var x = d(0x12); // → var x = "c";

const pool = { lt: (a, b) => a < b };
for (let i = 0; i < 3; i++) use(pool.lt(i, 2)); // → use(i < 2)

const wrapper = { call: (f, v) => f(v) };
use(wrapper.call(fn, 3)); // → use(fn(3))
```

恒等 call-through（`return f(v)`：被调是第 0 个形参、其余形参按原顺序）也会
内联；实参只接受字面量 / 标识符，成员实参（会改变被调函数的 `this`）与
多余实参一律拒绝。

纯偏移 call-through（`return dec(b - 96, a)`：被调是自由函数绑定，实参是
形参与字面量的纯算术）在调用点实参**全为字面量**时也会内联；此时形参可
出现在任意位置、未使用形参的实参可以安全丢弃，因为字面量没有副作用。

内联后必须能化简成字面量或常量表读取结果；纯算术体（参数 / 已初始化标识符）
即使无法进一步化简也会安全替换，其他情况不留下半成品。安全约束：

- 函数绑定 / 常量池绑定未被重新赋值，且初始化顺序可证明（含 for 头部声明与多声明符顺序）；
- 实参全部是常量；或返回表达式是只对参数 / 字面量做运算的纯算术体，且实参是
  已初始化绑定标识符或字面量（读取无副作用、不会抛错）；
- 常量池必须只读：所有引用都是成员读取，写入 / 逃逸 / getter 目标 / spread 直接跳过；
- return 表达式不含调用、赋值、`this`、`arguments`、嵌套函数、eval、with；
- 自由引用在调用点解析到同一 Binding（防捕获，包含裸 `return x` 的根节点检查），外部绑定必须 constant；
- 递归、默认参数、rest 参数、实参个数不匹配都跳过。

## QuickJS 沙箱执行（第 2 阶段）

用于第 1 阶段无法内联的多语句解码函数。运行时基于 `quickjs-wasi` （QuickJS-NG 的 WASM 构建）：WASM 模块进程内只编译一次，每次解码调用创建
独立 VM。

```js
function dec(s, k) {
  var r = "";
  for (var i = 0; i < s.length; i++) {
    r += String.fromCharCode(s.charCodeAt(i) ^ k);
  }
  return r;
}
var out = dec("\x10\x1d\x14\x14\x17", 0x78); // → var out = "hello";
```

实现上：

- 提取候选函数源码 + 常量实参，在 QuickJS 中执行；
- 实参 / 被调不要求是直接字面量：变量实参、常量别名链与常量池分派
  （常量别名 `var d = dec`、常量池分派 `T.a` / `A[0]`）由混合分析证明后接入。
  证据必须同时来自**到达定义**（唯一 def 且就是候选声明 / 赋值）、 **抽象解释**（该点抽象值为同一常量）与**符号执行**（调用点位于至少
  一条可行路径，且两层分支可行性无分歧）；任一层不可用或结论冲突即放弃；
- 常量池对象一旦存在属性写入、`Object.assign` / `Reflect.set` 等改写，
  或绑定被嵌套函数捕获，就不再作为解码候选；
- 每次执行使用独立 VM（`quickjs-wasi` / QuickJS-NG），只暴露标准内建和
  最小 `atob` / `btoa`；WASM 模块进程内只编译一次；
  没有网络、文件、定时器、process；
- 硬上限：超时、内存、栈、源码长度、返回字符串长度；
- 只接受原始类型返回值，否则放弃；
- 沙箱解码 pass 排在 switch / `sum(states)` 数组 dispatcher 展开之后：状态机
  展开后才变成字面量的实参也能参与解码（例如 jsconfuser 的 4 个索引解码调用）；
- 函数必须自包含：只能引用局部绑定和确定性标准内建；外部绑定、未知全局、 `this` / `arguments`、`eval` / with、`Math.random`、`constructor` / `prototype` / `__proto__` 链、外部 mutation 都会拒绝；本地根 / 重赋值的“新鲜”证明要求所有重赋值都保持新鲜，原始字面量仅在数组 / 对象字面量元素位置视为新鲜（解码调用实参仍接受新鲜原始值）；函数 / Error 来源经容器成员存储保守传播，成员存储覆盖解构 / 嵌套链 / `for-in`·`for-of` 以及 `push` / `unshift` / `splice` / `fill` 与 `Object` / `Reflect` 的 define / assign（`defineProperties` 读取参数索引 1）；强制转换拒绝覆盖类计算键、复合赋值两侧与 update 表达式；未被引用的非函数写入不再被误判为函数来源；
- 自包含检查失败时，会尝试**依赖闭包打包**：递归收集同一文件里满足以下条件的
  顶层绑定，与解码函数一起编译进独立的沙箱源码——
  - 纯 helper（函数声明 / `const f = function/arrow`），自身也要通过同一套
    自包含、无外部 mutation 检查；
  - 只读字面量常量表（数组 / 对象 / 原始值），必须从未重赋值，且所有引用都是
    只读成员访问（`push` / `sort` / 反射写入 / 作为实参逃逸都会拒绝）；
  - 声明必须可证明先于调用点执行；顶层 `var` / 函数声明还要排除 `globalThis.x = ...` 这类全局别名写入。

  闭包绑定只允许**读取**，任何写入仍然拒绝：沙箱运行的是副本，写入会让
  沙箱状态与宿主分叉。因此“运行期会旋转 / 改写字符串表”的混淆器（如 obfuscator.io、sojson 的自保护前导）不会被静态打包；

- **确定性前导重放**：当字符串表在解码调用前会被确定性 IIFE 旋转 / 改写时，
  按源码顺序构造“声明 → 前导语句 → 调用”的重放源码，在两个**全新 VM** 中
  各执行一次，只有结果 `Object.is` 一致才替换。任一失败 / 超时 / 非原始值 / 不一致都保持原样。重放受独立的 `maxReplaySourceLength` / `maxReplayExecutions` / `maxReplayTotalBytes` 预算约束；
  前导只接受 IIFE、简单赋值与 `if (<identifier>) <simple assign>`，任何未知
  顶层副作用、全局写入、`console` / `Date` / `Math.random` 都会拒绝；
  调用点必须至多执行一次；唯一例外是调用点位于循环内：要求实参恒定、每一层
  包含该调用的循环区域（调用自身子树除外）不写任何依赖或全局、且循环内除
  被解码调用外没有其它调用 / new / tagged template / import，重放源连续调用
  多次并要求 `Object.is` 全部一致。条件 / try / 逻辑短路内的调用仍整体放弃；
  循环折叠仍要求锚点是 Program 顶层语句（通常是只被调用一次的函数）；
  直接在 Program 顶层 `for` / `while` 内的调用没有锚点，保持原样；
  锚点除直接调用链外，还接受：本地 helper 只把回调参数直接调用一次、 IIFE 实参、以及本地未逃逸对象字面量上的静态键函数（`.call` / `.apply` / 动态键 / 逃逸 / 条件或多重调用一律放弃）；
  依赖可以来自调用点所在函数的局部作用域（如包装器 + 局部常量池），但必须
  能证明声明先于调用点（同一语句声明内则按 declarator 从左到右求值）；
  同名跨作用域绑定会导致整体放弃；
- **原生函数源码字符读取**：JSFuck 一类程序不存储字符串，而是从内建函数源码
  文本里逐字符取内容（`([].fill + [])[3]` → `"c"`）。候选只允许字面量、空数组 / 空字符串、括号、`+ ! - ~ void`、逻辑 / 条件表达式，以及这些值上的成员读取；
  只接受读取位置（赋值目标 / `delete` / update 表达式 / `for-in`·`for-of` 左侧拒绝）。任一原型
  写入或删除（`Array.prototype.fill = ...`、`delete Array.prototype.fill`、`Object.defineProperty(Array.prototype, ...)`）
  或直接 / 间接 `eval`、`Function` 构造器 / `with` 都会整体禁用；沙箱返回单字符字符串才替换，结果由外层 `clean --sandbox` 的封闭运行时等价验证闭环。
- **动态常量求值**：封闭表达式里允许出现自由标识符，但必须由同一混合分析在读取点证明为**可字面量化原始常量**（唯一到达定义 + 抽象解释同一常量 + 符号可达且无分支分歧）。证明通过后，表达式以“常量声明 + 表达式”的形式在沙箱中求值；引用被替换为全新临时名，避免严格模式保留字、遮蔽沙箱引导全局以及与用户代码 `__cj_*` 名字冲突。这样 `split` / `reverse` / `join`、JSON / Object 投影等只有运行时才具备的语义也能作用于跨块常量；接收者种类由常量值与上层表达式保守推断（只用于放行白名单，最终值仍由沙箱计算）。证明器对每条递归跟随的标识符复查全局对象成员写别名（覆盖 `var b = a` 一类传递链），拒绝只读全局（`undefined` / `NaN` / `Infinity`）、间接动态代码可写的全局 `var` / `let`、计算键写入内建全局（含简单本地别名）、原型 taint 下的对象 / 数组聚合强转与解构声明符绑定，以及函数内出现未绑定 `arguments` 时的参数读取；常量无法写成字面量（非原始值、`NaN`、`Infinity`、`-0`）、结果是对象 / 数组、或沙箱抛错都保持原样。已知边界：常量物化复用宿主侧 `evaluateConstant`，因此 `**` 与既有常量折叠一样继承引擎 ULP 差异；沙箱只保证 guest 内部一致。动态代码探测覆盖直接 eval / Function、静态全局成员、计算键全局分派与 `.constructor` 构造链；通过 `Reflect.get(globalThis, ...)` 等运行期数据流构造的间接调用不在静态可判定范围内，仍由 `clean` 的封闭运行时等价验证兜底。`dynamicConstants:false` 单独关闭该类别，不影响封闭表达式与解码函数。
- 程序存在直接 eval 或使用的全局被静态改写时，整体跳过。

QuickJS 的 WASM 初始化是异步的，因此沙箱能力通过 `deobfuscateAsync()` / `--sandbox` 提供；同步 API 传入 sandbox 会明确报错。

`--clean --sandbox` 的审计在 `audit.prepare` 中记录：`status` （`verified | skipped | failed`）、`inputHash` / `outputHash`、`changed`、 `rounds` / `converged`、Stage A 的 `equivalence`，以及 `sandbox` 执行证据
（direct / replay 的源码数、执行次数、字节数、双跑 `checked/agreed/mismatched` 与预算）。`audit.prepare.dynamicEval` 记录表达式证据：顶层计数对应封闭表达式，`dynamicConstants` 子桶对应常量环境求值。verified clean 还会强制**普通解码器双跑**（`doubleRunDirect`）：两个全新 VM 结果不一致即拒绝该候选。任一阶段失败时 `rejection` 指出具体 stage 与 code。

## switch dispatcher 还原（第 3 阶段子集）

识别经典控制流平坦化，并用**支配树 / 后支配树**恢复结构化控制流：

```js
var state = 0;
while (true) {
  switch (state) {
    case 0:
      a();
      state = 1;
      continue;
    case 1:
      b();
      state = 2;
      continue;
    case 2:
      return c();
  }
}
// →
var state = 0;
a();
b();
return c();
```

状态转移图先做支配分析：

- **前向支配树**证明可达性与线性链；回边（`to` 支配 `from`）即循环，
  出现循环时整体保持原结构；
- **后支配树**给出条件分支的汇合点：`if (test) state = A; else state = B` 在汇合点之前分别展开两条路径，汇合点之后只展开一次，因此共享尾部不会
  重复执行。

```js
case 0: if (x) state = 1; else state = 2; continue;
case 1: log.push("a"); state = 3; continue;
case 2: log.push("b"); state = 3; continue;
case 3: return "done";
// →
if (x) {
  log.push("a");
} else {
  log.push("b");
}
return "done";
```

以下情况保持原结构：

- fallthrough；
- 状态变量在 dispatcher 之外被读取或写入；
- case 内出现 `let` / `const` / function / class 等作用域相关声明；
- case body 内出现 break / continue / return / throw（终止符除外）；
- 存在环、转移目标无法解析、状态无法到达出口、无法静态确定入口状态、
  未展开 case 带 `var` 声明；
- 程序存在直接 / 间接 eval、`Function` 构造器或 `with`；
- 状态绑定是重赋值 `const`，或脚本顶层 `var` / hoisted（含 `for` 头声明移除与全局对象可观察性）。

### checksum 数组成员状态机（`sum(states)` dispatcher）

另一类平坦化把状态放在数字数组里，用数组和分派：

```js
while (sum(states) !== EXIT) {
  switch (sum(states)) {
    case 6: states[0] += 1; break;
    case 7: if (flag) { ...; break }
            ...; break;
    case 8: return result;
  }
}
```

还原方式：入口向量必须唯一且可静态解析（字面量 / 只读常量表的 `slice` 展开），用具体数值向量模拟 `states[i] op= 常量` 转移；仅依赖常量的 `if` 直接消解，依赖外部值（scope / 参数）的 `if` 保留为符号分支，两条分支各自
继续展开到 `return` 或循环出口。状态更新只是簿记，不再发射。

以下情况保持原结构：

- 入口向量不唯一 / 非常量 / 含洞或非数字；
- `sum` 不是可识别的纯求和形态，或 while 测试 / switch 判别式不是同一次 `sum(states)` 调用；
- 状态数组在 dispatcher 之外被读取 / 写入 / 逃逸（实参、返回值、别名）；
- 转移写入无法静态求值（非常量索引、非线性下标、非有限结果）；
- case 内出现声明、嵌套循环 / switch / try / label / continue；
- 存在重复向量（可能不终止）、超出调度 / 语句预算；
- 常量表被改写 / 逃逸，或 `Array.prototype.slice` 被污染；
- 直接 / 间接 eval / `Function` 构造器 / with / `arguments` 别名 / async / generator；
- 状态绑定是重赋值 `const`，或脚本顶层 `var` / hoisted（含 `for` 头声明移除与全局对象可观察性）。

## 无副作用 bundle 重建（packages/restore/src）

`rebuildBundle()` 把整份 bundle 迭代到固定点，并在 `buildPlugins()` 的基础 pass 之后、`protectDirectives` 之前追加一组**可证明安全**的结构变换：bundler 解包
（webpack / browserify）、间接调用 / 间接跳转还原、async/await、ES6+ 语法、 class 与 TypeScript helper 还原，以及三类结构删除：

- 删除函数体内无副作用的表达式语句 / 空语句；
- 折叠常量死分支（`if (false)` / `if (true)`）；
- 删除函数作用域内零引用、零写入、初始化器无副作用的局部绑定。

每类变换是否默认开启以 `packages/restore/src/rebuild.ts` 中 `transforms` 的默认值为准。

每个删除都带守卫与证明记录；只要静态契约（directives / moduleLinkage / programBindings）、收敛性或幂等性任一不成立，**默认原样返回输入**（fail-closed）。
重建过程不执行输入、不做 IO、不接受 `--decode-strings` / `--sandbox` 这类有意
改变语义的选项。

```js
import { rebuildBundle } from "cj";

const { code, changed, audit } = rebuildBundle(source);
if (audit.status !== "verified") {
  // code === source；audit.rejection 给出失败的契约项
}
```

效果分类采用 MECE 口径：类别格由 `EFFECT_CATEGORIES`（`packages/analysis/src/eff.ts`）定义，只有 `none` 允许被结构删除；出现直接 `eval` 或 `with` 时三类结构删除整体拒绝。形式化证明（z3）覆盖效果子序列、次数、分支选择与读闭包
四类守卫定律；对抗矩阵按分类逐项给出“朴素实现会破坏语义”的样本。

完整威胁模型、审计字段与不可证明边界见 [docs/bundle-rebuild.md](https://github.com/CalderKnox/cj/blob/main/docs/bundle-rebuild.md)。

## 封闭运行时 + 等价还原（packages/restore/src）

`restoreProgram()` 在无副作用重建之上再加一层**行为等价验证**：

1. 默认使用 quickjs（quickjs-wasi）封闭运行时，固定 `seed`、`Date.now` / `performance.now` 虚拟时钟与 `Math.random` / crypto 熵流；
2. 原程序与还原程序各自在独立 sandbox 中重放 `--replays` 次；
3. 观测面包括完成值、异常、console 日志、超时 / 截断、执行后新增全局与 storage / location / cookie / window.name，以及 Promise 微任务和有界
   虚拟时钟窗口内到期的 `setTimeout` / `setInterval` / `requestAnimationFrame` / `requestIdleCallback` 回调；
4. 定时器排空从当前虚拟时钟跳到每个到期时刻（窗口由 `limits.maxTimerHorizonMs` 决定：引擎默认值与回调 / 排空预算 `maxTimerCallbacks` / `maxTimerDrainRounds` 见 `packages/engine/src/runtime/limits.ts`；CLI 的 `--restore` / `--clean` 使用 `packages/cj/src/cli/adapters.ts` 的 `DEFAULT_TIMER_HORIZON_MS`，可用 `--timer-horizon <ms>` 覆盖。这些上限都进入 `configHash`）。窗口外、预算外仍未结算的 timeout / interval / frame / idle callback 使观测截断；任一侧结果截断 / 日志丢失 / 超时 / 配置不一致判为 `inconclusive`，不会默认为等价；
5. 完成值、异常、日志与状态指纹两侧稳定且相同才判定 `equivalent`；
6. 任一静态契约、重放稳定性或行为比较失败，`strict`（默认）下原样返回
   输入并标记 `reverted`；ES module 与 `vm` 运行时不会被当作“已验证”。

```js
import { restoreProgram } from "cj";

const { code, audit } = await restoreProgram(source, { replays: 2 });
if (audit.status !== "verified") {
  // code === source；audit.equivalence.status 给出不同 / 不稳定原因
}
```

审计同时包含 `runtime`（两侧共用的运行时配置）、`equivalence`（两侧重放指纹）与 `rebuild`（契约、变换、证明）；字段规格与验收标准见 [docs/restore-spec.md](https://github.com/CalderKnox/cj/blob/main/docs/restore-spec.md)。

### 验证驱动激进重建（`--reduce`）

`restoreProgram(code, { reduce: true })` / `clean --reduce` 在重建之后追加一个 **封闭运行时验证驱动**的删除 / 桩化阶段：

- 候选：无引用声明删除、函数体桩化、大数组 / 对象初始化器桩化、被覆盖的原始
  字面量初始化器移除、顶层 IIFE 表达式语句移除、无参/带参 IIFE 解包为 `BlockStatement`（参数物化为 `let`，顶层 `var` 转块级 `let`）、单 `return` IIFE 调用内联为返回表达式（含字面量实参替换、箭头表达式体）、尾部 `return` 转表达式语句后解包、多语句 IIFE 初始化器/赋值提升、简单单 `return` 调用内联、`if (x) y = z` 赋值解包；
- 每个候选都与**原始输入**在 quickjs 封闭运行时中重放比较（`replays >= 2`）；
  只有 `equivalent` 才接受，`different` / `unstable` / `inconclusive` 一律拒绝；
- 预算按候选数 / 轮次计（不是墙钟），同样输入 + 选项得到确定输出；
- 验证的源码长度上限按输入尺寸放大（`maxSourceLength`），避免大 bundle 被默认上限截断成假等价；
- `rebuildBundle()` **拒绝** `reduce`：它仍然从不执行输入。只有 `restore` / `clean` 走这条路径；
- 审计写入 `audit.reduction`：候选、接受 / 拒绝原因、轮次、收敛与 limits。

示例（sojson v7，`--clean --sandbox --reduce --compact`）：101,730 bytes → 82 bytes，闭环境等价通过；接受 / 拒绝的候选计数见 `audit.reduction`，验收样本见 [docs/restore-spec.md](https://github.com/CalderKnox/cj/blob/main/docs/restore-spec.md)。

`cleanBundle()` / `--clean` 是同一流程的“一站式”入口：它强制 `strict: true`、`verify: true`、`replays >= 2`，调用方无法关闭验证。
被强制修正的选项会记录在 `audit.clean.overrides`，而不是静默忽略。
在返回 `verified` 前还会执行差分 oxlint 门禁（`-D correctness --deny-warnings`）：只拦截输入原本没有的诊断，`no-unused-vars` 作为
去混淆残留放行；lint 失败或 oxlint 不可用时结果改写为 `reverted`，不写
输出。`audit.clean.lint` 记录 profile、版本与诊断计数。
失败语义与 `restoreProgram` 一致：验证不通过就返回原始输入。

## 洞察引擎（packages/analysis/src）

`packages/analysis/src` 提供只读、有界、可审计的程序分析与洞察。程序混合分析是
洞察引擎的子集：`analyzeProgram()` 输出稳定的 MECE 分析报告； `investigate()` 在**一次**分析运行之上生成洞察、探针计划、解释与裁决。

分析层按 MECE 划分：结构（CFG）、效果分类、引用索引、数据流（到达
定义 / 活跃变量）、抽象解释（常量 / 区间 / truthiness）、符号执行（路径
可行性）、污点（source → sink）、调用图与动态证据；编排层只组合结果，
不新增语义。洞察层新增控制流分析（CFA）、基于约束的分析、类型与作用系统、
以及探针 / 模糊测试 / concolic 计划，并用八个动词组织能力： **investigate/probe → explore → analyze → mine → model → verify → deduce/explain → judge**。注入的运行时值还会作为动态辅助静态的类型证据。

- 不执行输入、不修改 AST；
- 循环 / 路径 / 步数都有预算，超限标记 `truncated` / `complete=false`；
- 直接 `eval` / `with`、动态成员、未解析调用一律降级为 `unknown`，绝不
  把“未知”当作安全；
- 同时启用 `abstract` 与 `symbolic` 时做交叉验证：两层都证明同一方向
  不可行才记为 `corroborated`；出现相反结论则写入 `layer-disagreement` 并令 `complete=false`；
- 可选注入运行时观察（分支 / sink / 具体输入）：与抽象解释、符号执行、
  污点结论逐项比对，运行时走了静态声称不可行的分支记为 `dynamic-contradiction`；具体输入还会驱动 concolic 路径并与运行时
  分支比对。未观察到的分支 / sink 不构成反证；
- 报告确定、可哈希，可直接写入审计；
- Cut 0 将调用形状 / 解析 / 内在效果收敛到 `eff.ts` / `call-shape.ts` / `call-resolve.ts` / `call-op.ts`；报告不变；op registry 与 IR verifier 见 `ir.ts` / `ir-verify.ts`（IR-0/1/3 已实现），IR-2 的 AnalysisManager / PassPipeline 仍为 FRONTIER；CJIR v2（可逆的结构化 IR）的设计、规格与计划见 [docs/analysis-ir-design.md](https://github.com/CalderKnox/cj/blob/main/docs/analysis-ir-design.md)、[docs/analysis-ir.md](https://github.com/CalderKnox/cj/blob/main/docs/analysis-ir.md) 与 [docs/analysis-ir-development-plan.md](https://github.com/CalderKnox/cj/blob/main/docs/analysis-ir-development-plan.md)；可逆的结构化 IR（lower / lift / roundtrip、op 级数据流）已落地（`packages/analysis/src/ir.ts` 的 `IR_VERSION`），AnalysisManager / PassPipeline 与替换语句级 CFG 仍是 FRONTIER；
- 显式 `{ cpg: true }` / `--cpg` 时额外投影代码属性图（CPG）：CFG、Reference Graph、Call Graph、may DUG / DFG、CDG 与 PDG，并提供 may 切片、def-use 链与 callers / callees；默认报告不包含该键。Schema 与边界见 [docs/cpg.md](https://github.com/CalderKnox/cj/blob/main/docs/cpg.md)。
- `investigate()` 输出带 `evidence` / `explanation` / `confidence` / `verdict` 的洞察，并给出 `judgement.assessment`（`sound-within-bounds` / `degraded` / `contradictory`）与风险等级；探针 / 模糊测试 / concolic 只生成计划与预言，不执行输入。CLI 入口是 `--analyze --insight`（`--cpg` 额外嵌入完整报告）。`renderCPG()` 提供 MLIR-like 文本投影。见 [docs/insight-engine.md](https://github.com/CalderKnox/cj/blob/main/docs/insight-engine.md)。
- `investigate` 与 `INSIGHT_SCHEMA_VERSION` 现在从包级入口导出；报告以 `schemaVersion` 版本化。入口会拒绝非对象 options 与非正整数预算（`maxConstraints` / `maxDeductions` / `maxProbes` / `maxSeeds` / `maxFuzzCases`），不会静默回退默认值。约束收集触顶会贯通到能力状态、总体裁决与 restore 审计；类型层只复用通过源码指纹绑定且完整的动态证据。
- `rebuild` / `restore` / `clean` 可选 `--insight`：通过 `createRestoreEvidence()` 把洞察压缩成 `audit.insight`（候选、probes、judgement），默认关闭；启用 `--reduce` 时可影响候选尝试顺序，候选仍须通过封闭运行时等价判定。
- 静态模式扫描（`scanPatterns`）与运行时 trace（`--analyze --insight --trace`）把“轻量语法规则”和“运行时调用 / 值 / 污点”纳入同一证据链；`fuzz.ts` 生成确定性语料与预测覆盖，`--fuzz` 再在封闭运行时真实执行。`verified-reduction` 可用 `audit.insight.candidates` 调整候选**尝试顺序**，最终仍由封闭运行时等价判定。
- `--restore` / `--clean` 的 `--runtime-trace` / `--fuzz` 会真实执行：`runtime-instrument.ts` 只插桩内存副本，`collectRuntimeTrace()` / `runFuzzing()` 在 quickjs 封闭运行时采集调用、分支、参数、值流污点、异常与覆盖；审计写入 `audit.runtimeTrace` / `audit.fuzz`。未插桩对照运行带有 `call` 目标时只对合并后的源码求值一次（不再求值两次）；fuzz 差分中两侧均为 `asyncOnlyTruncated` 时按可比较处理，而不是判为不完整。动态污点是值流匹配（字符串子串 / 非字符串同值，source 必须先于 sink，见 limitations），不是完备的跨变换传播证明。`complete` 在截断、插桩失败、超时或 fuzz 实参未应用时为 false。

```js
import { investigate, INSIGHT_SCHEMA_VERSION } from "cj";
// 仓库内开发时也可从 @cj/analysis/insight.js 导入

const insight = investigate(source, {
  cpg: true,
  insight: { includeReport: true, mlir: true },
});

insight.insights; // 证据 + 解释 + verdict
insight.probePlan.probes; // 动态执行器可消费的纯数据计划
insight.model.mlir; // MLIR-like CPG 文本
insight.judgement; // assessment / risk / counts
```

```js
import { sourceHash } from "@cj/analysis";
import { analyzeProgram } from "cj";

const report = analyzeProgram(source, {
  analyses: ["dataflow", "abstract", "symbolic", "callgraph", "taint"],
  budgets: { maxPaths: 32, maxSteps: 2000 },
  // 可选：调用方收集的运行时观察（必须绑定源码且显式 complete）；分析器只读消费，不执行输入
  dynamic: {
    sourceHash: sourceHash(source),
    complete: true,
    branches: [{ line: 12, taken: true }],
    inputs: { globals: { flag: true } },
  },
});

console.log(report.summary.complete);
console.log(report.hybrid);
console.log(report.dynamic?.contradictions);
console.log(report.taint.findings);

// 可选：附加代码属性图（默认不构建）
const cpgReport = analyzeProgram(source, { cpg: true });
console.log(cpgReport.cpg.stats);
```

同一份报告也可以直接从 CLI 得到；`--analyses` 选择要运行的层， `--dynamic` 注入运行时观察 JSON，`--compact` 输出单行 JSON，`-o` 写文件：

```bash
pnpm cj -- target.js --analyze -o analysis.json
pnpm cj -- target.js --analyze --analyses dataflow,taint --compact
pnpm cj -- target.js --analyze --dynamic observations.json
pnpm cj -- target.js --analyze --insight --trace runtime-trace.json
pnpm cj -- target.js --analyze --cpg -o analysis.json
pnpm cj -- target.js --analyze --insight -o insight.json
pnpm cj -- target.js --rebuild --insight --audit rebuild.audit.json
```

`--analyze` 是纯只读模式：解析失败、未知分析层、观察文件不可读或写出失败
返回退出码 1；报告里的 `complete: false` / `truncated: true` 表示分析置信度，
不是 CLI 失败，报告本身仍会完整输出。

`rebuildBundle(code, { analysis: true })` 会把压缩摘要写入 `audit.analysis`；默认关闭，保证既有输出与检测基线不变。分析摘要只增加
证据，不改变任何 pass 的删除条件。分层职责、报告契约与已知边界见 [docs/program-analysis.md](https://github.com/CalderKnox/cj/blob/main/docs/program-analysis.md)。

## 运行时引擎（packages/engine/src）

`packages/engine/src` 是独立于去混淆 pass 的**统一运行时封装**，由四部分组成：

- **runtime**：`quickjs`（WASM，强宿主隔离）与 `vm`（Node V8 context，
  弱隔离）两个执行驱动；QuickJS 异步状态跨结果携带并在 rejection 被处理时清除，单个有界异步错误记为 `asyncOnlyTruncated`（同时 `truncated: true`），多个不同异步错误升级为硬截断；`vm` 对单个未处理异步错误同样标记 `truncated` 与 `asyncOnlyTruncated`；
- **shim**：可配置补环境，以源码注入 guest，覆盖 window / navigator / location / screen / document / storage / timers / performance / crypto / console / events / network / intl / platform / webapi / stealth；`Intl.DateTimeFormat` 的 format 方法使用实例解析后的 locale；
- **closed runtime**：`closed.ts` / `snapshot.ts` / `describe.ts` / `equivalence.ts`，固定 seed 与虚拟时钟，提供执行后状态快照、行为指纹、
  重放与等价判定；
- **verify**：对抗性探针（清单为 `packages/engine/src/verify/probes/` 中的 `PROBE_IDS`）+ 确定性 / 差分检查 + z3 形式化证明；探针状态恢复会快照并校验内建自有键（含 symbol）、定时器、cookie、storage 与 window / 全局状态，恢复失败时以 `state-restoration-failed` 失败关闭并停止后续探针（helper 见 `packages/engine/src/runtime/quickjs-async.ts` 与 `packages/engine/src/verify/probes/intrinsics.ts`）。

```js
import { createSandbox, runProbes } from "@cj/engine";

const sandbox = await createSandbox({
  runtime: "quickjs",
  profile: "chrome-120-macos",
});
const result = sandbox.evaluate("navigator.userAgent");
const evidence = runProbes(sandbox);
await sandbox.dispose();
```

```bash
pnpm engine:verify          # 输出可复现的 JSON 证据
pnpm vitest run packages/verification/src/engine
```

设计与威胁模型见 [packages/engine/src/README.md](packages/engine/src/README.md)，
证明义务与不可证明边界见 [docs/engine-verification.md](https://github.com/CalderKnox/cj/blob/main/docs/engine-verification.md)。

## 架构与工程实践

cj 是一个以保留程序行为为目标的源码到源码编译器。它把候选生成、候选验收和项目验收分开。审查任何改写时，先确认候选由谁生成、它依赖哪些假设，以及证据不足时调用方会收到什么。

技术选型的稳定约束、替代方案和迁移门槛见[技术选型决策](docs/technology-selection.md)。

| 原则与模式 | 代码中的落点 |
| --- | --- |
| 关注点分离 · 门面与适配器 | [库入口](packages/cj/src/index.ts) 汇总公共 API；[CLI](packages/cj/src/cli.ts) 负责 IO 和模式分派，[选项注册表](packages/cj/src/cli/options.ts) 统一解析、校验与帮助，[适配器](packages/cj/src/cli/adapters.ts) 将 CLI 模型映射为库参数。 |
| 编译器流水线 · 守卫式重写 | [Babel pass](packages/restore/src/transformer) 用 AST 形状、绑定和效果证据判定某处能否改写；[共享固定点驱动](packages/core/src/shared/fixpoint.ts) 负责检测收敛、振荡与轮次耗尽，[rebuild](packages/restore/src/rebuild.ts) 负责结构契约和候选验收。 |
| 共享算法 · 单一实现 | [图遍历](packages/core/src/shared/graph-traversal.ts) 与[立即支配者](packages/core/src/shared/dominators.ts) 为 CFA / CDG 提供共享逆后序、可达性与立即支配者求解，并为 restore 支配树提供共享逆后序与立即支配者求解；restore 支配树在本地计算回边，`dependencyCycles()` 仅用于分析 taxonomy 与 CPG 校验。[预算](packages/core/src/shared/budgets.ts) 统一轮次策略和正整数校验，[作用域工具](packages/core/src/utils/scope.ts) 统一函数绑定与 declarator 解析。 |
| 职责隔离 · 分析与变换 | [分析门面](packages/analysis/src/index.ts) 提供只读报告，可消费外部运行时观测；[还原编排](packages/restore/src/restore.ts) 负责可选的动态采集，并把证据交给对应的裁决逻辑。 |
| 最小权限 · 隔离与有界观测 | [引擎门面](packages/engine/src/index.ts) 封装执行、资源限制、序列化与观测；[等价检查](packages/engine/src/equivalence.ts) 在封闭环境下比较重放。结论的适用范围由[运行时证明义务](docs/engine-verification.md)界定。 |
| 默认拒绝 · 分阶段验收 | `rebuildBundle` 执行静态重建；严格 `restoreProgram` 对变更候选要求封闭运行时证据；`cleanBundle` 强制严格验证，并对通过验证的结果执行输出 lint。候选被拒绝时返回原始源码，审计记录拒绝原因。 |

### 变更与验证工作流

| 变更面 | 审查方法 | 仓库工具 |
| --- | --- | --- |
| 改写或新守卫 | 检查作用域、求值顺序和次数、效果及完成值。用接受与拒绝两类样例检验守卫；用差分测试比较行为，用固定点检查幂等性。 | Babel、`pnpm test:rebuild`、`pnpm test:restore`、`pnpm vv:verify` |
| API 或分析 | 从公共入口验证选项、结果和审计字段。涉及近似分析时检查“未知”与预算耗尽的表现。 | Vitest、`pnpm test`、[分析契约](docs/program-analysis.md) |
| 引擎或观测 | 确定受影响的证明义务，并检查重放、确定性和资源截断。 | QuickJS、`pnpm engine:verify`、[运行时证明义务](docs/engine-verification.md) |
| 分层、语料或质量门禁 | 更新有源码证据的[本体事实](ontology/facts/cj-facts.ttl)。审查指标变化，并在调整基线或阈值时说明原因。 | SHACL、SPARQL、`pnpm vv:detect`、`pnpm vv` |

日常开发先跑相关测试，用 `pnpm check` 检查格式和静态规则，再用 `pnpm vv` 验证完整证据链。[可复用 CI](.github/workflows/reusable-ci.yml) 运行同一套六阶段 V&V 并上传证据。语料、配置和证据绑定规则见 [V&V 规范](docs/verification-validation.md)。

## 目录结构

仓库是 pnpm workspace 上的 TypeScript monorepo。包边界不是目录改名：包之间的 `@cj/*` 依赖在各包 `package.json` 中声明（发布包 `cj` 把它们列在 `devDependencies`，构建时打包进 `dist/`），由 TypeScript project references 按拓扑顺序构建，并通过 `@cj/*` 导入形成单向依赖（由 `packages/verification/src/source-layout.test.ts` 的“keeps package dependencies one-way”用例强制：engine 与 core 不导入任何 workspace 包）：

```text
cj ─┬→ @cj/restore ─┬→ @cj/engine
    │               ├→ @cj/analysis ─→ @cj/core
    │               └→ @cj/core
    ├→ @cj/engine
    ├→ @cj/analysis
    └→ @cj/core

@cj/verification ─→ cj, @cj/restore, @cj/engine, @cj/analysis, @cj/core
```

`packages/cj/src/index.ts` 只做公共 API 聚合（barrel），不包含业务逻辑。`@cj/verification` 是私有 workspace 包，承载测试与六阶段 V&V，不进入发布产物。

| 路径 | 职责 |
| --- | --- |
| `packages/core/` | Babel / 文件 / Scope / 图遍历 / 支配者 / 全局污染 / 固定点 / 预算等无业务依赖原语 |
| `packages/engine/` | QuickJS、隔离、资源限制、快照、指纹与等价验证 |
| `packages/analysis/` | 只读 CFG、数据流、CPG、CJIR 与洞察 |
| `packages/restore/` | 守卫式变换、重建、还原、清洁与输出门禁 |
| `packages/cj/` | CLI、公共 API 门面、发布产物 `dist/` |
| `packages/verification/` | 私有 workspace 包：单元、集成、性质与对抗测试，以及六阶段 V&V 门禁与证据 |
| `ontology/` | 机器可校验的模块、接口、守卫、分层与验证事实 |

### 扩展新 pass

1. 在 `packages/restore/src/transformer/` 对应子目录新建实现（TypeScript）；Babel visitor 只能定义在该目录，例外是 `packages/restore/src/rebuild.ts` 与 `packages/restore/src/verified-reduction.ts` 里内联的 pass；
2. 导出方式随子目录而定：有 `index.ts` barrel 的子目录从 barrel re-export；没有 barrel 的子目录（以及 barrel 目录中不经 barrel 导出的 pass）由调用方直接从实现文件导入；
3. 快速路径的 pass 在 `packages/restore/src/deobfuscate.ts` 的 `buildPlugins()` 中按需要加入（`protectDirectives()` 必须保持最后）；只在 rebuild 生效的 pass 在 `packages/restore/src/rebuild.ts` 的 `REBUILD_PASSES` 注册，并在 `DEFAULT_TRANSFORMS` 增加同名 flag；`transformOptions()` 会在保护 pass 之前插入它们，并校验基础 pass 列表仍以保护 pass 结束；
4. 在 `packages/verification/src/` 中同时提供接受与拒绝样例，并断言输出形态、运行时语义和审计原因；
5. `buildPlugins()` 使用的每个 pass 工厂都必须在 `ontology/facts/cj-facts.ttl` 登记为 `cj:TransformPass`（仅测试白名单内的既有 pass 例外），并由 `packages/verification/src/ontology-facts.test.ts` 强制；Guard / sourceFile 证据同步更新。

`deobfuscate()` 会重复执行整组 pass，以处理 pass 之间互相创造机会的情况，例如：常量折叠先把下标变成字面量，字符串数组下一轮才能解析。轮次上限由 `packages/core/src/shared/budgets.ts` 的 `ROUND_BUDGETS` 决定（快速路径默认取 `default`，沙箱路径取 `sandbox`）。

## 开发命令

包管理器是 pnpm（`pnpm-lock.yaml`）。源码由 TypeScript 7 严格检查，`tsc -b` 按 project references 构建各包；发布包 `cj` 的入口来自 `packages/cj/dist/`。技术边界见[技术选型决策](docs/technology-selection.md)。

```bash
pnpm install
pnpm build                                            # 清理后按包拓扑强制构建（tsc -b --clean && tsc -b --force + bundle-cj）
pnpm typecheck                                        # tsc project-reference 类型检查

# 测试
pnpm test                                             # 完整 Vitest 套件
pnpm vitest run packages/verification/src/expression.test.ts              # 单个测试文件
pnpm vitest run packages/verification/src/expression.test.ts -t "folds"   # 按名称运行单个测试
pnpm test:watch
pnpm test:rebuild
pnpm test:restore

# V&V（仓库级 definition of done）
# 需要 `open-ontologies` CLI 在 PATH 上（CI 固定 v2.1.0；check/ontology 失败关闭）
pnpm vv                                               # 完整六阶段 gate
pnpm vv:detect                                        # 单阶段；也有 vv:test / vv:verify / vv:evaluate / vv:confirm / vv:accept
pnpm vv:baseline                                      # 重建检测基线（仅用于有意的输出变化）
pnpm vv:score                                         # 重建深度 / 覆盖率记分板（混淆残留倍数）
pnpm reconstruct:bench                                # 成对语料逆问题基准（证明规范形 + 独立 oracle）
pnpm reconstruct:real                                 # 真实 npm dist 语料的还原率与深度度量（静态；--execute 加封闭运行时验证）
pnpm engine:verify                                    # engine 探针 + 确定性报告

# Git 钩子（已有依赖的工作区可手动安装）
pnpm exec lefthook install

# 格式化与 lint
pnpm format                                           # 格式化 packages/*/src、scripts、package.json 与 tsconfig*.json
pnpm format:check                                     # 检查上述文件的格式；`pnpm vv` 的 check/format lane 还覆盖 README.md、docs 与其余配置
pnpm lint                                             # lint packages/*/src 和 scripts
pnpm check                                            # Ultracite 预设检查
pnpm fix                                              # Ultracite 预设自动修复
pnpm clean:build                                      # 删除 TypeScript 构建产物
pnpm exec ultracite doctor                            # 诊断 Ultracite 配置
```

`pnpm build` 先运行 `tsc -b --clean` 再 `tsc -b --force`，最后由 `scripts/bundle-cj.mjs` 打包发布 CLI：复制编译树时拒绝任何符号链接、过滤所有 `.bundle-cli*` 条目、拒绝无效的遗留 `.cj-dist-swap-*` 目录，并不再把 `z3-solver` 作为 external（`packages/cj` 已移除未使用的 `z3-solver` 依赖）。

本地首次安装依赖时，Lefthook 的 postinstall 会安装 pre-commit 钩子。已有工作区可手动安装。如果本地 Git 配置中的 `core.hooksPath` 仍指向旧的 Husky 目录，先确认没有需要保留的钩子，再运行 `git config --local --unset-all core.hooksPath`，然后重新安装 Lefthook 钩子。

提交时，钩子对匹配的暂存文件运行 Ultracite，并将修复加入暂存区。部分暂存文件的未暂存修改会在修复后恢复。如果修复与未暂存修改重叠，钩子会中止提交。可先暂存目标修改，再重试提交。

CLI 模式的完整列表、选项组合、模式 × 选项兼容规则与示例见 [CLI 使用文档](https://github.com/CalderKnox/cj/blob/main/docs/cli.md)；`pnpm cj -- --help` 是权威选项清单。

## 测试

测试命令见[开发命令](#开发命令)。

测试全部位于 `packages/verification/src/`，覆盖各 pass 的接受 / 拒绝样例与安全边界、`rebuild` / `restore` / `clean` 的 fail-closed 语义与性质测试，以及随机生成程序和真实 bundle 上**原代码 vs 去混淆代码的运行时行为对比**。共享 fixture 由 `packages/verification/src/fixture-execution.ts`、`packages/verification/src/transform-assertions.ts`、`packages/verification/src/engine/sandbox-fixture.ts` 与 `packages/verification/src/cli/fixture-io.ts` 统一执行、断言、sandbox 清理和 CLI I/O，pass / adjudication 夹具则分别集中在 `packages/verification/src/restore/pass-fixtures.ts` 与 `packages/verification/src/restore/adjudication-fixtures.ts`。分析与洞察的只读契约（CPG、洞察、`audit.insight`）同样在那里测试。除配对语料外，`corpus/real/` 还收录了公开发布的真实 bundle；其来源、许可、sha256、测量算法与基线见[真实 bundle 度量](docs/real-bundle-metrics.md)。

## Verification & Validation（严格 V&V）

`pnpm vv` 执行完整验收，`pnpm vv:json` 输出机器可读结果。
证据写入 `.vv/reports/<run-id>/`。阶段契约、证据绑定和扩展方式见 [V&V 规格](https://github.com/CalderKnox/cj/blob/main/docs/verification-validation.md)。
门禁配置由 `packages/verification/src/vv/config.ts` 提供，仓库覆盖项位于 `packages/verification/src/vv/config.json`。 `validate/rebuild` 与 `validate/restore` 共用 `packages/verification/src/vv/validate/adjudication.ts` 的裁决证据断言，避免两个 lane 对同一审计契约产生漂移。

## 已知限制

- 沙箱可以执行自包含的 XOR / RC4 / 自定义解码函数，并静态打包顶层纯 helper 与 **只读**字面量表。若解码依赖的表会在运行期被旋转 / 改写，`--sandbox` 会在沙箱中按源码顺序重放确定性的前导（双 VM 一致性 + 预算）；`sojson.v7` 与 `obfuscator-io` 均已可完整还原（含回调 / 对象持有的局部包装器）。
  跨调用解码器状态无法由重放本身证明：`clean --sandbox` 会用 Stage A 检测并回退，
  快速 `--sandbox` 路径不做该验证。module 源码若被预处理改变，`clean --sandbox` 会直接回退（`prepass-module-unverifiable`），因为封闭运行时无法执行 module。
  实参、常量别名与常量池分派可以由混合分析解析，但解码函数**体内**的
  外部依赖仍受依赖闭包门禁限制。
- AES / RC4 的具体实现若使用未列入白名单的全局或外部 binding，也会被
  安全门禁拒绝。
- switch dispatcher 已用支配树 / 后支配树还原线性链与条件菱形；fallthrough、
  循环状态图、case 内复杂声明仍保持原结构。
- `sum(states)` 数组成员状态机已支持常量入口向量、`slice` 常量池展开、
  符号分支与 fallthrough；入口不唯一、状态逃逸、非线性下标、循环状态图
  与未知写入仍保持原结构。
- `packages/analysis/src` 已提供有界数据流 / 抽象解释 / 符号执行 / 污点 / CPG / CFA / 约束 / 类型 / probe 等只读分析；沙箱解码候选与 `hybrid-analysis` 通过 `program-analysis.ts` 门面消费同一 CFG / binding table，`rebuild` / `restore` / `clean` 可选 `--insight` 写入 `audit.insight`。结构删除仍只使用各自的局部证明，不直接读取洞察报告。
- 字符串数组 / 对象常量池还原只处理**直接成员读取**；沙箱解码会额外解析
  常量池里的解码函数，但不追踪运行时构造的索引（`table[decoder(i - 0x10)]` 这类形态保持原样）。
- 数组 / 对象解构、扩展运算符展开尚未实现。
- 动态模板不转换为字符串拼接（语义不完全等价）。
- `--decode-strings` 是启发式能力，可能误伤普通字符串，默认关闭。
- 声明合并 / dispatcher 还原后不会主动删除已经无引用的声明；这是为了保持
  副作用与绑定存在性语义，需要时可接一个独立的 dead-code pass。
