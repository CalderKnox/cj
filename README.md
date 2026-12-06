# cj — JavaScript Bundle 清洁器 / 去混淆工具

基于 **Babel** 的 JavaScript 去混淆与 fail-closed 清洁器，覆盖表达式求值、
字面量规范化、编码解码、查表 / 引用解析和语法糖还原，表达式语句的控制流
还原，以及跨语句的“声明 + 赋值”合并。

默认入口是**一站式 clean**：无副作用重建 + quickjs 封闭运行时等价验证
（至少 2 次重放）+ 输出 lint 门禁；任一失败都回退原始输入。快速、未验证的
去混淆路径需要显式 `--deobfuscate`。所有变换都带有作用域、Binding、 directive prologue、原型链与完成值（completion value）等安全约束。

> 文档分工：本文件是**用户手册，也是命令与目录结构的唯一出处**，拥有产品能力、CLI 用法、
> 开发命令、目录结构、各 pass 的安全边界与已知限制。代理 / 开发者工作流、架构分层、
> 不变量与 V&V 操作说明见 [AGENTS.md](AGENTS.md)；代码验证过的语义模型见 [ontology/README.md](ontology/README.md)。

## 使用

```bash
pnpm install

# 默认：一站式 clean（重建 + 封闭运行时等价 + lint；失败即回退）
node src/cli.js target.js

# 快速去混淆（不重建、不验证、不过 lint）
node src/cli.js target.js --deobfuscate -o target.deobfuscated.js --compact

# 额外尝试 Base64 / URL / HTML 编码字符串解码（启发式）
node src/cli.js target.js --decode-strings

# 在 QuickJS 沙箱中执行 XOR / RC4 / 自定义解码函数
node src/cli.js target.js --sandbox

# 无副作用彻底重建（固定点 + 静态契约 + 审计产物）
node src/cli.js target.js --rebuild -o target.rebuilt.js --audit rebuild.audit.json
pnpm rebuild target.js --audit rebuild.audit.json -o target.rebuilt.js

# 封闭运行时还原：重建 + quickjs 闭环境等价 + 重放（失败即回退）
node src/cli.js target.js --restore --replays 2 -o target.restored.js --audit restore.audit.json
pnpm restore target.js -o target.restored.js --audit restore.audit.json

# 一站式 fail-closed 清洁：强制 strict + 验证 + replays >= 2（失败即回退）
node src/cli.js target.js --clean -o target.clean.js --audit clean.audit.json
pnpm clean target.js -o target.clean.js --audit clean.audit.json

# 一站式 clean + 沙箱前导重放：预处理结果先与原始输入做封闭运行时等价，
# 再重建 / 验证 / lint；任一步失败都回退原始输入
node src/cli.js target.js --clean --sandbox -o target.clean.js --audit clean.audit.json

# 在封闭运行时重放等价门禁下做验证驱动重建：
# 删除 / 桩化未被观测的代码，只有重放指纹相同的候选才会被接受
node src/cli.js target.js --clean --sandbox --reduce --compact -o target.clean.js --audit clean.audit.json

# 只读程序分析：输出 MECE 分析层 JSON 报告（不执行、不修改输入）
node src/cli.js target.js --analyze -o analysis.json
node src/cli.js target.js --analyze --analyses dataflow,taint
# 注入运行时观察做静态 × 动态交叉验证（观察由外部收集；本命令仍不执行输入）
node src/cli.js target.js --analyze --dynamic observations.json
node src/cli.js target.js --analyze --cpg -o analysis.json

# 查看所有选项
node src/cli.js --help
```

| 选项 | 说明 |
| --- | --- |
| `-o, --output <file>` | 输出文件；缺省写 stdout |
| `--deobfuscate` | 快速去混淆；不重建、不验证、不过 lint |
| `--source-type <type>` | `script` / `module` / `unambiguous`（默认） |
| `--jsx` | 启用 JSX 语法 |
| `--typescript` | 启用 TypeScript 语法 |
| `--compact` | 紧凑输出 |
| `--decode-strings` | 启用启发式 Base64 / URL / HTML Entity 解码 |
| `--sandbox` | 启用 QuickJS 沙箱执行解码调用 |
| `--sandbox-timeout <ms>` | 单次沙箱执行超时（默认 1000） |
| `--timer-horizon <ms>` | 封闭运行时虚拟定时器排空窗口；仅作用于 `--restore` / `--clean`（默认 600000） |
| `--max-passes <n>` | 声明合并迭代上限（默认 10） |
| `--max-rounds <n>` | 整组 pass 迭代上限（默认 4 / 重建、还原、清洁 8） |
| `--rebuild` | 无副作用彻底重建；失败时 fail-closed |
| `--restore` | 重建 + 封闭运行时等价验证；失败即回退 |
| `--clean` | 一站式清洁（**默认**）：强制 strict + 验证 + 重放 ≥ 2 |
| `--analyze` | 只读程序分析；输出 JSON 报告（不执行、不修改输入） |
| `--analyses <list>` | `--analyze` 启用的层：`dataflow`、`abstract`、`symbolic`、`callgraph`、`taint`、`dynamic`（默认静态层全开） |
| `--dynamic <file>` | `--analyze` 读取运行时观察 JSON，做静态 × 动态交叉验证与 concolic 比对（不执行输入） |
| `--cpg` | `--analyze` 附加代码属性图（CFG / CDG / Reference Graph / Call Graph / DUG / DFG）与统计、完整性标志 |
| `--replays <n>` | `--restore` / `--clean` 每侧重放次数（默认 2） |
| `--reduce` | 验证驱动重建：删除 / 桩化未被观测的代码；仅接受封闭运行时重放等价（`--restore` / `--clean`） |
| `--reduce-candidates <n>` | 单次最多尝试的 reduction 候选数（默认 48） |
| `--reduce-rounds <n>` | 最多 reduction 轮次（默认 8） |
| `--audit <file>` | 写出重建 / 还原 / clean 审计 manifest |
| `--no-strict` | 保留未通过验证的结果（仅审计用途） |

作为库使用：

```js
import { deobfuscate, deobfuscateAsync } from "./src/index.js";

// 同步流水线（不包含沙箱）
const output = deobfuscate("var a = 0x10 * 2; var b = !0;");
// var a = 32;
// var b = true;

// 异步流水线（可选 QuickJS 沙箱）
const output2 = await deobfuscateAsync(code, {
  sandbox: true,
  sandboxOptions: { timeoutMs: 500, maxStringLength: 10_000 },
});
```

只启用声明合并 pass：

```js
import { transformSync } from "@babel/core";

import { mergeDeclarationAndAssignment } from "./src/restore/transformer/declaration/index.js";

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
| JSON 字面量化 | `JSON.stringify(<纯字面量>)` → 字符串；`JSON.parse(<常量>)` → 原始值 / 端点投影（全局 `JSON` 未遮蔽 / 改写） | 默认开（`resolveJsonLiterals`） |
| 纯数值内建 | `Math.max(1, 2)`、`parseInt("10", 10)`、`Number("5")` 等常量调用 → 字面量 | 默认开（`resolveNumericBuiltins`） |
| 端点投影 | `Object.keys/values/entries`、字符串 `split`、数组 `flat` / `concat` 的终点索引与 `length` → 字面量 | 默认开（`resolveObjectGlobals` / `resolveSplitProjections` / `resolveArrayProjections`） |
| 语法糖 | `obj["key"]` → `obj.key`（仅合法 ASCII 标识符）、静态模板 → 字符串、`RegExp("\\d+")` → `/\d+/` | 默认开（member access / `desugarRegExp`；静态模板由常量折叠处理） |
| 右值折叠 | 右值整体值已知且副作用只写同一目标绑定 → 右值替换为字面量（保留赋值本身） | 默认开（`foldRightHandSides`） |
| 沙箱解码 | 多语句解码函数在 QuickJS 中执行；解析变量实参 / 常量别名 / 常量池，支持确定性前导重放与 JSFuck 原生源码字符读取 | 关（`--sandbox`；同步 API 不可用） |

### 3. 语句

语句层处理**语句序列**：求值顺序、被丢弃的表达式值、脚本完成值与 directive prologue。这里不跨语句证明值，只做语法位置上的等价重排。

| 能力 | 做什么 | 生效路径 |
| --- | --- | --- |
| 逗号表达式提升 | `return` / `if` / `throw` / `for` 初始化器 / 单声明符初始值中的两元素逗号表达式，把前一元素提升为独立语句；仅目标在函数内语句列表、前导元素为 lint 安全表达式，单语句体 / 完成值 / directive 位置 / 不可达代码之后 / 直接 `eval` / `with` 保持原样 | 默认开（`splitSequences`） |
| directive 保护 | 禁止在 directive prologue 位置把表达式替换成字符串；带括号的 prologue 字符串改写为 `(0, "use strict")` | 默认开（`protectDirectives`，在基础 pass 列表中最后执行；rebuild 的结构删除阶段在其后追加） |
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

这些证明由 `src/insights` 的分层引擎提供：CFG、效果分类、引用、到达定义 / 活跃变量、抽象解释、符号执行、调用图与污点分析。分析只读、有界、可审计；`--analyze` 可单独输出同一套结论。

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
不改写。`--analyze` 与 `--rebuild` 从不执行输入；`--restore` / `--clean` 才使用 `src/engine` 的封闭运行时。

| 能力 | 做什么 | 默认 |
| --- | --- | --- |
| 只读程序分析 | CFG、效果分类、引用、数据流、抽象解释、符号执行、调用图、污点与动态证据交叉验证；输出 MECE JSON 报告，不执行、不改 AST | 关（`--analyze`） |
| 代码属性图（CPG） | 把 CFG、Reference Graph、Call Graph、may DUG / DFG、CDG 与 PDG 投影成一张带类型的图；提供 may 切片、def-use 链与 callers / callees 查询 | 关（`--analyze --cpg`） |
| 无副作用重建 | 固定点 + 三类结构删除（纯语句 / 死分支 / 死绑定）+ 静态契约 / 收敛 / 幂等复核 | 关（`--rebuild`）；从不执行输入 |
| 封闭还原 | rebuild + quickjs 封闭运行时 + 固定 seed / 虚拟时钟 + 重放差分 | 关（`--restore`） |
| 一站式清洁 | restore 强制 `strict` + `replays >= 2` + 差分 oxlint 门禁 | **默认**（`--clean`） |
| 验证驱动重建 | 删除 / 桩化未被观测的代码；每条候选与原始输入在闭环境重放等价后才接受 | 关（`--reduce`，仅 `--restore` / `--clean`） |

**流水线顺序**固定为：表达式 / 字面量归一化 → 右值折叠与已知解码 → 查表、
内建与投影 → 语法糖 → 函数内联 → 表达式语句转 `if` →（可选）字符串解码 → 常量表还原 → dispatcher 还原 →（可选）沙箱解码 → 局部常量传播 →（可选）混合分析折叠 → 声明合并与单一化 → 未使用 catch 绑定删除 → 逗号提升 → 条件括号 → directive 保护（基础 pass 列表最后；rebuild 的结构删除阶段在其后追加）。前段先制造常量键，后段再做结构与声明重建。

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
  保守失效，包括计算键通配、`String.prototype` 别名 / 持有者 / 构造器别名、 `__proto__` 链、`defineProperty` / `__defineGetter__` / `assign` / `setPrototypeOf`，以及经局部函数参数传入的间接写入；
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

在声明合并之后，把结果规范化为“一条声明一个 declarator、一条语句一次赋值”：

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
- 函数必须自包含：只能引用局部绑定和确定性标准内建；外部绑定、未知全局、 `this` / `arguments`、`eval` / with、`Math.random`、`constructor` / `prototype` / `__proto__` 链、外部 mutation 都会拒绝；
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
  各执行一次，只有结果 `Object.is` 一致才替换。任一失败 / 超时 / 非原始值 / 不一致都保持原样。重放受独立的源码长度（256 KiB）、执行次数与字节预算约束；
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
- 程序存在直接 eval 或使用的全局被静态改写时，整体跳过。

QuickJS 的 WASM 初始化是异步的，因此沙箱能力通过 `deobfuscateAsync()` / `--sandbox` 提供；同步 API 传入 sandbox 会明确报错。

`--clean --sandbox` 的审计在 `audit.prepare` 中记录：`status` （`verified | skipped | failed`）、`inputHash` / `outputHash`、`changed`、 `rounds` / `converged`、Stage A 的 `equivalence`，以及 `sandbox` 执行证据
（direct / replay 的源码数、执行次数、字节数、双跑 `checked/agreed/mismatched` 与预算）。verified clean 还会强制**普通解码器双跑**（`doubleRunDirect`）：两个全新 VM 结果不一致即拒绝该候选。任一阶段失败时 `rejection` 指出具体 stage 与 code。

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
- 程序存在直接 eval，或 loop 位于 with 中。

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
- 直接 eval / with / `arguments` 别名 / async / generator。

## 无副作用 bundle 重建（src/restore）

`rebuildBundle()` 把整份 bundle 迭代到固定点，并额外执行三类**可证明安全**的
结构重建：

- 删除函数体内无副作用的表达式语句 / 空语句；
- 折叠常量死分支（`if (false)` / `if (true)`）；
- 删除函数作用域内零引用、零写入、初始化器无副作用的局部绑定。

每个删除都带守卫与证明记录；只要静态契约（directives / moduleLinkage / programBindings）、收敛性或幂等性任一不成立，**默认原样返回输入**（fail-closed）。
重建过程不执行输入、不做 IO、不接受 `--decode-strings` / `--sandbox` 这类有意
改变语义的选项。

```js
import { rebuildBundle } from "./src/index.js";

const { code, changed, audit } = rebuildBundle(source);
if (audit.status !== "verified") {
  // code === source；audit.rejection 给出失败的契约项
}
```

效果分类采用 MECE 口径：`none / read / bind / module / call / env / write / async / control / meta`，只有 `none` 允许被结构删除；出现直接 `eval` 或 `with` 时关闭全部结构变换。形式化证明（z3）覆盖效果子序列、次数、分支选择与读闭包
四类守卫定律；对抗矩阵按分类逐项给出“朴素实现会破坏语义”的样本。

完整威胁模型、审计字段与不可证明边界见 [docs/bundle-rebuild.md](docs/bundle-rebuild.md)。

## 封闭运行时 + 等价还原（src/restore）

`restoreProgram()` 在无副作用重建之上再加一层**行为等价验证**：

1. 默认使用 quickjs（quickjs-wasi）封闭运行时，固定 `seed`、`Date.now` / `performance.now` 虚拟时钟与 `Math.random` / crypto 熵流；
2. 原程序与还原程序各自在独立 sandbox 中重放 `--replays` 次；
3. 观测面包括完成值、异常、console 日志、超时 / 截断、执行后新增全局与 storage / location / cookie / window.name，以及 Promise 微任务和有界
   虚拟时钟窗口内到期的 `setTimeout` / `setInterval` / `requestAnimationFrame` / `requestIdleCallback` 回调；
4. 定时器排空从当前虚拟时钟跳到每个到期时刻（引擎默认窗口 `limits.maxTimerHorizonMs = 1000`；CLI 的 `--restore` / `--clean` 默认 600000，可用 `--timer-horizon <ms>` 覆盖。总回调预算 `maxTimerCallbacks = 10000`，宿主排空轮次 `maxTimerDrainRounds = 16`，
   三者都进入 `configHash`）。窗口外、预算外仍未结算的 timeout / interval / frame / idle callback 使观测截断；任一侧结果截断 / 日志丢失 / 超时 / 配置不一致判为 `inconclusive`，不会默认为等价；
5. 完成值、异常、日志与状态指纹两侧稳定且相同才判定 `equivalent`；
6. 任一静态契约、重放稳定性或行为比较失败，`strict`（默认）下原样返回
   输入并标记 `reverted`；ES module 与 `vm` 运行时不会被当作“已验证”。

```js
import { restoreProgram } from "./src/index.js";

const { code, audit } = await restoreProgram(source, { replays: 2 });
if (audit.status !== "verified") {
  // code === source；audit.equivalence.status 给出不同 / 不稳定原因
}
```

审计同时包含 `runtime`（runtime / profile / seed / configHash / environmentHash）、`equivalence`（两侧重放指纹）与 `rebuild`（契约、变换、
证明）。规格与验收标准见 [docs/restore-spec.md](docs/restore-spec.md)。

### 验证驱动激进重建（`--reduce`）

`restoreProgram(code, { reduce: true })` / `clean --reduce` 在重建之后追加一个 **封闭运行时验证驱动**的删除 / 桩化阶段：

- 候选：无引用声明删除、函数体桩化、大数组 / 对象初始化器桩化、被覆盖的原始
  字面量初始化器移除、顶层 IIFE 表达式语句移除、无参/带参 IIFE 解包为 `BlockStatement`（参数物化为 `let`，顶层 `var` 转块级 `let`）、单 `return` IIFE 调用内联为返回表达式（含字面量实参替换、箭头表达式体）、尾部 `return` 转表达式语句后解包、多语句 IIFE 初始化器/赋值提升、简单单 `return` 调用内联、`if (x) y = z` 赋值解包；
- 每个候选都与**原始输入**在 quickjs 封闭运行时中重放比较（`replays >= 2`）；
  只有 `equivalent` 才接受，`different` / `unstable` / `inconclusive` 一律拒绝；
- 预算按候选数 / 轮次计（不是墙钟），同样输入 + 选项得到确定输出；
- 验证时限按输入尺寸放大（`maxSourceLength` / `maxStringLength`），避免大 bundle 被默认上限截断成假等价；
- `rebuildBundle()` **拒绝** `reduce`：它仍然从不执行输入。只有 `restore` / `clean` 走这条路径；
- 审计写入 `audit.reduction`：候选、接受 / 拒绝原因、轮次、收敛与 limits。

示例（sojson v7，`--clean --sandbox --reduce --compact`）：101,730 bytes → 82 bytes，闭环境等价通过；4–6 个候选被接受，2 个行为改变候选被拒绝。

`cleanBundle()` / `--clean` 是同一流程的“一站式”入口：它强制 `strict: true`、`verify: true`、`replays >= 2`，调用方无法关闭验证。
被强制修正的选项会记录在 `audit.clean.overrides`，而不是静默忽略。
在返回 `verified` 前还会执行差分 oxlint 门禁（`-D correctness --deny-warnings`）：只拦截输入原本没有的诊断，`no-unused-vars` 作为
去混淆残留放行；lint 失败或 oxlint 不可用时结果改写为 `reverted`，不写
输出。`audit.clean.lint` 记录 profile、版本与诊断计数。
失败语义与 `restoreProgram` 一致：验证不通过就返回原始输入。

## 洞察引擎（src/insights）

`src/insights/` 提供只读、有界、可审计的程序分析与洞察。程序混合分析是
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
- Cut 0 将调用形状 / 解析 / 内在效果收敛到 `eff.js` / `call-shape.js` / `call-resolve.js` / `call-op.js`；报告不变；op registry / IR verifier 延后到 Cut 1；
- 显式 `{ cpg: true }` / `--cpg` 时额外投影代码属性图（CPG）：CFG、Reference Graph、Call Graph、may DUG / DFG、CDG 与 PDG，并提供 may 切片、def-use 链与 callers / callees；默认报告不包含该键。Schema 与边界见 [docs/cpg.md](docs/cpg.md)。
- `investigate()` 输出带 `evidence` / `explanation` / `confidence` / `verdict` 的洞察，并给出 `judgement.assessment`（`sound-within-bounds` / `degraded` / `contradictory`）与风险等级；探针 / 模糊测试 / concolic 只生成计划与预言，不执行输入。CLI 入口是 `--analyze --insight`（`--cpg` 额外嵌入完整报告）。`renderCPG()` 提供 MLIR-like 文本投影。见 [docs/insight-engine.md](docs/insight-engine.md)。
- `rebuild` / `restore` / `clean` 可选 `--insight`：通过 `createRestoreEvidence()` 把洞察压缩成 `audit.insight`（候选、probes、judgement），只读、默认关闭，不改变删除 / 等价判定。

```js
import { investigate } from "./src/insights/insight.js";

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
import { analyzeProgram } from "./src/index.js";
import { sourceHash } from "./src/insights/index.js";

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
node src/cli.js target.js --analyze -o analysis.json
node src/cli.js target.js --analyze --analyses dataflow,taint --compact
node src/cli.js target.js --analyze --dynamic observations.json
node src/cli.js target.js --analyze --cpg -o analysis.json
```

`--analyze` 是纯只读模式：解析失败、未知分析层、观察文件不可读或写出失败
返回退出码 1；报告里的 `complete: false` / `truncated: true` 表示分析置信度，
不是 CLI 失败，报告本身仍会完整输出。

`rebuildBundle(code, { analysis: true })` 会把压缩摘要写入 `audit.analysis`；默认关闭，保证既有输出与检测基线不变。分析摘要只增加
证据，不改变任何 pass 的删除条件。分层职责、报告契约与已知边界见 [docs/program-analysis.md](docs/program-analysis.md)。

## 运行时引擎（src/engine）

`src/engine/` 是独立于去混淆 pass 的**统一运行时封装**，由四部分组成：

- **runtime**：`quickjs`（WASM，强宿主隔离）与 `vm`（Node V8 context，
  弱隔离）两个执行驱动；
- **shim**：可配置补环境，以源码注入 guest，覆盖 window / navigator / location / screen / document / storage / timers / performance / crypto / console / events / network；
- **closed runtime**：`closed.js` / `snapshot.js` / `describe.js` / `equivalence.js`，固定 seed 与虚拟时钟，提供执行后状态快照、行为指纹、
  重放与等价判定；
- **verify**：54 条对抗性探针 + 确定性 / 差分检查 + z3 形式化证明。

```js
import { createSandbox, runProbes } from "./src/engine/index.js";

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
pnpm vitest run tests/engine
```

设计与威胁模型见 [src/engine/README.md](src/engine/README.md)，
证明义务与不可证明边界见 [docs/engine-verification.md](docs/engine-verification.md)。

## 目录结构

`index.js` 只做入口聚合（barrel），不包含业务逻辑；`src/utils/` 是统一的
工具封装层（Babel API、文件读写、Scope、全局污染分析等）。

```
src/
  index.js                                      # 公共入口，仅 re-export
  cli.js                                        # CLI 入口 + parseArgs / runCli
  restore/
    index.js                                    # 公共入口，re-export
    restore.js                                  # restoreProgram：重建 + 闭环境等价
    rebuild.js                                  # rebuildBundle / 固定点 / 审计
    analysis/
      index.js                                  # 编排：runAnalyses / sourceHash / dynamic
      taxonomy.js                               # 分析层分类与依赖
      cfg.js                                    # 控制流图
      effect-model.js                           # MECE 效果分类与纯度判定
      references.js                             # 引用索引 / 闭包访问键
      dataflow.js                               # 到达定义 / 活跃变量
      dataflow-support.js                       # 数据流辅助（field / may-read）
      abstract-value.js                         # 抽象值域
      abstract-state.js                         # 抽象状态 / 节点上下文
      abstract-interpretation.js                # 抽象解释
      abstract-refine.js                        # truthiness / 常量精化
      lattice.js                                # 常量格与区间
      symbolic.js                               # 符号执行
      symbolic-evaluate.js                      # 符号表达式求值
      symbolic-feasibility.js                   # 路径可行性
      symbolic-shared.js                        # 符号状态 / 约束共享
      symbolic-concolic.js                      # 具体输入驱动的 concolic 桥
      callgraph.js                              # 调用图
      taint.js                                  # 污点分析编排
      taint-spec.js                             # source / sink 规格
      taint-state.js                            # 污点状态与合并
      taint-flow.js                             # 污点传播
      taint-interprocedural.js                  # 过程间 fixpoint
      taint-findings.js                         # 污点发现输出
      cross-validate.js                         # 抽象 × 符号交叉验证
      dynamic.js                                # 运行时观察归一化与交叉验证
      report.js                                 # 报告 / 摘要
      README.md                                 # 层约定与边界
    model/
      contract.js                               # directives / module / binding 契约
      stats.js                                  # 变换计数与拒绝记录
    transformer/
      control-flow/
        index.js
        switch-dispatcher.js                      # pass 入口
        analyze-dispatcher.js                     # 组合各分析步骤
        loop-pattern.js                           # 无限循环 + switch 识别
        case-parser.js                            # case 解析
        case-body-safety.js                       # case body 安全校验
        state-assignment.js                       # `state = const` 解析
        state-key.js                              # switch 值 → key
        entry-state.js                            # 入口状态读取
        state-usage.js                            # 状态变量使用范围校验
        dominator-tree.js                         # 支配 / 后支配树计算
        reconstruct.js                            # 基于支配关系的结构化还原
        array-dispatcher.js                       # sum(states) 数组成员状态机展开
        array-state-values.js                     # 状态向量表达式求值 / 替换
      declaration/
        index.js
        merge-declaration-and-assignment.js       # pass 入口
        normalize-single-bindings.js              # 声明 / 赋值 / 初始化单一化
        run-pass.js                               # 一轮完整处理
        collect-candidates.js                     # 声明 / 赋值候选收集
        process-declaration.js                    # 单声明调度
        fold-adjacent.js                          # 紧邻赋值合并
        move-to-assignment.js                     # var 下移到赋值
        dead-bindings.js                          # 零引用局部绑定删除
      expression/
        index.js
        evaluator.js                              # 常量表达式求值
        literal-node.js                           # 原始值 → AST 字面量
        constant-folding.js
        constant-array.js                         # 常量数组入口向量解析
        literal-normalizer.js
        decoder-calls.js
        member-access.js
        literal-lookup.js
        regexp-literal.js
        string-decoders.js
        decode-literals.js
        sequence.js
        assignment.js
        static-initializer.js
        execute-decoder.js                        # QuickJS 解码执行 pass 入口
        fold-hybrid-constants.js                  # 混合分析常量折叠 / 解码 pass
        hybrid-analysis.js                        # 混合证明（到达定义 / 抽象 / 符号）
        resolve-decoder.js                        # 别名链 / 常量池被调解析
        decoder-eligibility.js                    # 候选调用组合门禁
        decoder-dependencies.js                   # 解码依赖闭包收集
        decoder-source.js                         # 沙箱源码构造
        decoder-safety.js                         # 安全遍历编排
        decoder-check-reference.js                # 自由标识符检查
        decoder-check-member.js                   # 成员访问检查
        decoder-check-write-target.js             # 写目标检查
        decoder-check-callee.js                   # 调用目标检查
        decoder-member-chain.js                   # 成员链解析
        decoder-safety-constants.js               # 白名单 / 常量
      inline/
        index.js
        function-inlining.js                      # pass 入口
        resolve-function.js                       # 函数绑定解析
        identity-call-through.js                  # 恒等 call-through 形状证明
        return-expression.js                      # 单 return 提取
        expression-purity.js                      # 纯 / 小表达式检查
        free-references.js                        # 捕获 / 自由引用校验
        constant-arguments.js                     # 常量实参
        binding-initialization.js                 # TDZ / 初始化顺序
        with-scope.js                             # with 检测
        substitute-expression.js                  # 参数替换
        simplify-inlined-expression.js            # 内联结果化简
      reference/
        index.js
        table-analysis.js                         # 常量表只读 / mutation 分析
        literal-tables.js                         # 字符串数组 / 对象常量池
      statement/
        index.js
        statement.js                              # 语句列表 / 替换 / 删除
        expression-to-if.js                       # 表达式语句（逻辑 / 三元）转 if
        directive.js                              # directive 安全保护
        pure-statements.js                        # 函数体内纯语句删除
        dead-branches.js                          # 常量死分支折叠
        drop-unused-catch-binding.js              # 未使用 catch 参数删除
  engine/
    index.js                                    # 运行时公共入口
    sandbox.js                                  # 隔离引擎 + 补环境
    closed.js                                   # 封闭运行时（固定 seed / 时钟）
    equivalence.js                              # 重放 / 差分 / 指纹等价
    quickjs-sandbox.js                          # 受限 QuickJS 解码沙箱
    snapshot.js                                 # 执行后状态快照
    describe.js                                 # 行为指纹序列化（Map/Set/typed）
    runtime/                                    # quickjs / vm 驱动
    shim/                                       # 浏览器补环境
    verify/                                     # 对抗性探针
  utils/
    deobfuscate.js                              # buildPlugins / runPipeline / 去混淆 API
    babel.js                                    # transform / generate 封装
    fs.js                                       # 文件读取 / 写入封装
    globals.js                                  # 全局污染 / 直接 eval / with 检测
    globals-dynamic-code.js                     # Function / 间接 eval / 全局对象成员写入检测
    output-lint.js                              # clean 输出的差分 oxlint 门禁
    quickjs-wasi.js                             # quickjs-wasi WASM 加载 / VM 封装
    scope.js                                    # Babel Scope / Binding 工具
    path.js                                     # NodePath 存活判断
tests/vv/                                       # 严格 V&V（仓库级工具，非发布库）
  index.js                                      # 公共入口，仅 re-export
  cli.js                                        # 六阶段 CLI + parseVvArgs / runVvCli
  config.json                                   # 严格策略 / lane 列表 / 阈值
  config.js                                     # 严格默认策略 + 未知 key 校验
  baselines/
    detection.json                              # 检测基线（--update-baseline）
    api.json                                    # 公共 API type / arity 基线
  stage-order.js                                # 阶段顺序 / 产物文件名
  run.js                                        # 上下文、阶段编排、manifest
  evidence.js                                   # payload / chain hash、证据目录读写
  report.js                                     # Markdown / 终端摘要
  lanes.js                                      # lane 执行器 / 缺失与崩溃处理
  checks/                                       # 13 项代码质量检查
    index.js
    format.js lint.js output-lint.js types.js syntax.js static.js
    dead-code.js duplicate.js complexity.js
    code-smell.js api-compat.js documentation.js
  test-lanes/                                   # 12 项测试分类
    index.js
    suite-groups.js                             # 单元 / 模块 / 接口 / 验收分类
    differential.js metamorphic.js combinatorial.js
    fuzz.js property.js boundary.js compilation.js
    generators.js helpers.js
  validate/                                     # 10 项验证驱动
    index.js
    formal.js                                   # z3 数据证明
    simulation.js                               # expected 模型仿真
    static-analysis.js                          # 作用域 / 自由变量
    runtime-monitor.js                          # 内建对象 / options 监控
    statistical.js                              # Wilson 置信区间
    engine.js                                   # 运行时对抗探针
    rebuild.js                                  # 无副作用重建验证
    reconstruction.js                           # 成对语料 / 证明规范形 / 独立 oracle
    restore.js                                  # 封闭运行时等价验证
  corpus/
    builtin.js                                  # 内置语义语料
    index.js                                    # 语料加载 / 规范化 / corpusHash
  harness/
    stable.js                                   # 规范化序列化 / SHA-256
    execute.js                                  # node:vm 隔离执行 + 行为指纹
    static-analysis.js                          # 解析 / directive / 风险 / 残留特征
    transform.js                                # 变换缓存 + fresh 重放
    test-runner.js                              # vitest JSON reporter 封装
    environment.js                              # Node / 工具版本 / git 指纹
  stages/
    detect.js                                   # 1. 检测
    test.js                                     # 2. 测试
    verify.js                                   # 3. 验证
    evaluate.js                                 # 4. 评估
    confirm.js                                  # 5. 确认
    accept.js                                   # 6. 验收
.vv/                                            # 运行时证据目录（gitignored）
  reports/<run-id>/                             # 六阶段产物 + summary.md
tests/
  declaration.test.js         # 声明合并 + 运行时语义对比
  expression.test.js          # 表达式 / 字面量 / 成员 / RegExp / 解码
  inline.test.js              # 函数内联 + 运行时语义对比
  reference.test.js           # 数组与对象常量池
  sandbox.test.js             # QuickJS 执行 / 资源限制 / 安全门禁
  control-flow.test.js        # switch dispatcher 还原
  semantics-random.test.js    # 随机程序差分语义测试
  cli.test.js                 # CLI 参数与 IO
  target.test.js              # 真实 bundle 集成测试
  rebuild/                    # 无副作用重建：对抗 / 形式化 / 性质 / 差分 / CLI
    fixtures.js
    helpers.js
    effect-model.test.js
    rebuild.test.js
    adversarial.test.js
    formal.test.js
    property.test.js
    semantics.test.js
    purity.test.js
    cli.test.js
  restore/                    # 封闭运行时 + 等价还原
    closed-runtime.test.js
    equivalence.test.js
    fingerprint.test.js
    restore.test.js
    clean.test.js
    clean-lint.test.js
    clean-lint-failure.test.js
    clean-adversarial.test.js
    adversarial.test.js
    formal.test.js
    property.test.js
    bundle.test.js
    cli.test.js
    analysis/                 # 分析层单测：cfg / lattice / symbolic / taint / dynamic …
  engine/                     # 运行时对抗 / 性质 / 形式化 / 探针
    adversarial.test.js
    engine.test.js
    formal.test.js
    probes.test.js
    property.test.js
    report.js
  quickjs-runtime.test.js     # quickjs-wasi 替换与隔离
  vv.test.js                  # V&V 框架自测（漂移 / 篡改 / 豁免 / CLI）
```

### 扩展新 pass

1. 在 `src/restore/` 对应子目录新建原子实现文件；
2. 在该目录的 `index.js`（barrel）中追加 re-export；
3. 在 `src/utils/deobfuscate.js` 的 `buildPlugins()` 中按需要加入；
4. 在 `tests/` 中同时断言输出形态与运行时语义。

`deobfuscate()` 会重复执行整组 pass（默认最多 4 轮），以处理 pass 之间
互相创造机会的情况，例如：常量折叠先把下标变成字面量，字符串数组下一轮
才能解析。

## 开发命令

包管理器是 pnpm（`pnpm-lock.yaml`），没有 build 步骤，也没有 TypeScript。

```bash
pnpm install

# 测试
pnpm test                                             # 完整 Vitest 套件
pnpm vitest run tests/expression.test.js              # 单个测试文件
pnpm vitest run tests/expression.test.js -t "folds"   # 按名称运行单个测试
pnpm test:watch
pnpm test:rebuild
pnpm test:restore

# V&V（仓库级 definition of done）
# 需要 `open-ontologies` v2.1.0 在 PATH 上（check/ontology 失败关闭）
pnpm vv                                               # 完整六阶段 gate
pnpm vv:detect                                        # 单阶段；也有 vv:test / vv:verify / vv:evaluate / vv:confirm / vv:accept
pnpm vv:baseline                                      # 重建检测基线（仅用于有意的输出变化）
pnpm vv:score                                         # 重建深度 / 覆盖率记分板（混淆残留倍数）
pnpm reconstruct:bench                                # 成对语料逆问题基准（证明规范形 + 独立 oracle）
pnpm engine:verify                                    # engine 探针 + 确定性报告

# Git 钩子（已有依赖的工作区可手动安装）
pnpm exec lefthook install

# 格式化与 lint
pnpm oxfmt src tests README.md docs package.json      # 格式化（oxfmt 默认值）
pnpm oxlint -f agent src tests                        # lint
pnpm check                                            # Ultracite 预设检查
pnpm fix                                              # Ultracite 预设自动修复
pnpm exec ultracite doctor                            # 诊断 Ultracite 配置
```

本地首次安装依赖时，Lefthook 的 postinstall 会安装 pre-commit 钩子。已有工作区可手动安装。如果本地 Git 配置中的 `core.hooksPath` 仍指向旧的 Husky 目录，先确认没有需要保留的钩子，再运行 `git config --local --unset-all core.hooksPath`，然后重新安装 Lefthook 钩子。

提交时，钩子对匹配的暂存文件运行 Ultracite，并将修复加入暂存区。部分暂存文件的未暂存修改会在修复后恢复。如果修复与未暂存修改重叠，钩子会中止提交。可先暂存目标修改，再重试提交。

CLI 模式的完整列表见[使用](#使用)与 `node src/cli.js --help`。

## 测试

测试命令见[开发命令](#开发命令)。

覆盖：

- 常量折叠、字面量规范化、directive 语义保护；
- 全局解码调用与遮蔽 / 污染 / eval 防护；
- 字面量成员读取、原型链缺失属性、越界索引、访问器、spread；
- 字符串数组 / 对象常量池的还原与“任何逃逸即放弃”；
- RegExp / 模板 / 计算属性语法糖；
- 表达式语句的逻辑 / 三元还原，以及 eval / directive 安全边界；
- 声明合并的嵌套函数、遮蔽、TDZ、求值顺序；
- 随机生成程序的**原代码 vs 去混淆代码运行时行为对比**；
- 245KB 真实 bundle 的集成与幂等性测试；
- 无副作用重建的 MECE 效果分类、死代码删除守卫、z3 定律、fast-check 性质测试与真实 bundle 幂等性；
- 封闭运行时的 seed / 虚拟时钟复现、重放稳定性、行为等价判定与 `restoreProgram` fail-closed 语义。

## Verification & Validation（严格 V&V）

除单元 / 集成测试外，仓库内置 fail-closed 的六阶段 V&V 工作流，用于回答 “输出是否等价、证据是否可信、能否验收”：

| 阶段 | 命令 | 作用 |
| --- | --- | --- |
| 检测 detect | `pnpm vv:detect` | 输出解析、directive / 风险 / 全局污染漂移、体积与残留特征、基线回归 |
| 测试 test | `pnpm vv:test` | 执行 vitest，要求全绿且测试数达标 |
| 验证 verify | `pnpm vv:verify` | 差分语义、幂等、确定性、可解析性、directive 完整性、预期行为 |
| 评估 evaluate | `pnpm vv:evaluate` | 变换覆盖率、压缩体积、耗时、残留特征消除率、质量评分与阈值 |
| 确认 confirm | `pnpm vv:confirm` | payload / chain hash、配置与语料绑定、抽样重放、需求追溯 |
| 验收 accept | `pnpm vv:accept` | 15 条验收标准（12 核心 + 3 类覆盖 + 3 条 clean）+ 豁免，输出 `ACCEPTED` / `REJECTED` |

单阶段与 `vv:baseline` 等完整命令见[开发命令](#开发命令)。

分类矩阵：

- **检测**：format / lint / output-lint / types / syntax / static / dead-code / duplicate / complexity / code-smell / api-compat / documentation，共 12 项；
- **测试**：unit / module / interface / acceptance / differential / metamorphic / combinatorial / fuzz / property / boundary / compilation，共 11 项；
- **验证**：formal（z3）/ simulation（expected 模型）/ static-analysis / runtime-monitor / statistical（Wilson 95%）/ engine（对抗探针）/ rebuild（无副作用重建）/ reconstruction（成对语料逆问题 + Z3 证书 + 独立 oracle）/ restore（封闭运行时等价）/ clean（一站式 fail-closed），共 10 项。

任一启用 lane 缺失、崩溃或失败都会让对应阶段失败；验收额外要求三类
覆盖矩阵全部通过。

- 默认 strict：缺上游证据、缺差分样本、warning、证据篡改都会失败；
- 每个可执行 case 在隔离 `node:vm` 中做“原程序 vs 输出”差分执行，比较
  完成值、异常、console 输出与超时；
- `--decode-strings` 这类有意改变字符串语义的能力必须通过 `expected` 声明并校验，不能伪装成语义等价；
- 证据写入 `.vv/reports/<run-id>/`，包含 payload / chain SHA-256，绑定 `configHash`、`corpusHash`、git 与 Node 环境；
- 阈值与豁免见 `tests/vv/config.json`；完整阶段契约、证据格式与扩展方式见 [docs/verification-validation.md](docs/verification-validation.md)。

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
- `src/insights/` 已提供有界数据流 / 抽象解释 / 符号执行 / 污点等
  只读分析；目前由沙箱解码候选消费这些证据，结构删除仍只使用各自的局部
  证明，不直接读取分析报告。
- 字符串数组 / 对象常量池还原只处理**直接成员读取**；沙箱解码会额外解析
  常量池里的解码函数，但不追踪运行时构造的索引（`table[decoder(i - 0x10)]` 这类形态保持原样）。
- 数组 / 对象解构、扩展运算符展开尚未实现。
- 动态模板不转换为字符串拼接（语义不完全等价）。
- `--decode-strings` 是启发式能力，可能误伤普通字符串，默认关闭。
- 声明合并 / dispatcher 还原后不会主动删除已经无引用的声明；这是为了保持
  副作用与绑定存在性语义，需要时可接一个独立的 dead-code pass。
