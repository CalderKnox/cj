# 重建逆向问题（Reconstruction as an Inverse Problem）

本文件定义 `packages/verification/src/reconstruction/` 的目标、可证明边界与证据格式。它回答的不是 “输出看起来更干净”，而是：

> 已知原始程序 `P` 与混淆程序 `O(P)`，重建器能否恢复 `P` 的**证明规范形**，
> 并用不依赖实现者的证据说明它做对了？

## 1. 为什么不是“残留代理 + 1000×”

在五个固定样本上优化残留计数或字节数会同时奖励两件事：真实能力，以及把
残留检测器调松。它既不可证伪，也不能区分“恢复了结构”和“删掉了字节”。
本基准把问题改成**成对语料上的逆问题**：

- `original`：已知正确的源；
- `obfuscated`：由确定性、语义保持的变换生成；
- `config`：seed、变换序列、变量界、子集 id；
- 证据：corpus / config / 两侧源码的 SHA-256。

主指标是**对证明规范形的精确恢复率**，不是残留数。

## 2. 子集：CJ-Core-Int-Pure v0

`packages/verification/src/reconstruction/expression-core.ts` 定义了唯一的允许集合：

| 维度 | 允许 | 禁止 |
| --- | --- | --- |
| 值 | 原始值（number / string / boolean / null / undefined） | 对象、数组、函数、Proxy |
| 表达式 | 字面量、标识符、`! - + ~`、算术/位运算/比较/相等、`&& \|\| ??`、三元、逗号、括号 | 调用、成员、赋值、`this` / `arguments`、`eval` / `with`、async、模块、模板、正则 |
| 环境 | 预先给定的原始值标识符；未定义读取抛 `ReferenceError` | TDZ、getter、Proxy、动态作用域 |

`evaluateExpression()` 是该子集的**参考操作语义**：求值顺序、短路、真值转换、 ToNumber / ToInt32 / Uint32、宽松相等、完成值都由它定义。

### 2.1 证明子集 vs 仅测试子集

- **证明子集**：整数算术 `+ - *`、比较、`&& || !`、三元、逗号；不含 `/ % **`、位运算、字符串、`null`、`??`、`typeof`。 Z3 在“数学整数 + 给定变量界”下证明 `before = after`。
- 一元 `+` / `-` 的操作数按 JS ToNumber 建模：布尔值编码为 `If(bool,1,0)`，因此 `- -(!(...) && ...)` 这类合法形态也留在证明子集内（整数语义下 `-false` 记为 `0`，与 JS 的 `-0` 在整数相等中不可区分）。
- **canonical exact 的边界**：proof reconstructor 只应用已证明的重写，例如 `x - -y` 经 `sub-negative` 还原为 `x + y`；而 `5539 + -9119` 因 `-9119` 是 `UnaryExpression` 不会被 `fold-numeric-binary` 折叠，保持 `5539+-9119`。生产常量折叠（`packages/core/src/shared/constant-eval.ts`）能算出 `664`，但那是 restore 路径而非本基准的证书路径。上述差异在 oracle 下语义等价，但可能与 generator 的 canonical 文本不同；不为了字符串相等而回退折叠。
- **仅测试子集**：其余允许节点。它们只通过 V8 / QuickJS / 参考语义的差分
  验证，不产生“已证明”声明。
- **显式边界**：Z3 证明不等同于 JS double 语义；同一 case 的 double 行为由
  独立 oracle 覆盖。证书假设里写入 `integer-arithmetic` 与 `bound`，不隐藏
  这个差距。

## 3. 成对语料

`packages/verification/src/reconstruction/generator.ts` 生成确定性语料：

- 原始表达式由 seed 驱动，环境 `{a,b,c}` 固定；
- 内置语义保持变换：
  - `add-zero` / `mul-one` / `sub-zero`
  - `double-negative` / `sub-negative`
  - `opaque-conditional` / `dead-comparison`
  - `constant-encode`（`n` → `(n+k)-k`）
  - `associate-add`（右结合化；重建器规范化为左结合）
- `generateCffCase()` 生成 `while(true) switch(state)` 控制流平坦化样本，
  规范形由默认 `restoreProgram`（封闭运行时等价）给出；
- `generateNativeSourceCase()` / `generateAliasTableCase()` / `generateFactoryTableCase()` 生成程序级样本，前者的规范形由 `cleanBundle({ sandbox: true })` 给出，后两者由默认 `restoreProgram` 给出；
- 外部混淆器（javascript-obfuscator / obfuscator.io / jsjiami v7 / jsconfuser / sojson / jsfuck）以 `EXTERNAL_OBFUSCATORS` 清单固定版本与配置；适配器
  接入后必须把 config hash 写入 evidence。

`corpusHash` 绑定每个 case 的 `id + originalHash + obfuscatedHash + configHash`；
改变语料会改变 hash，不能静默复用旧证据。

## 4. 指标

`packages/verification/src/reconstruction/fidelity.ts`：

| 指标                                  | 含义                                 |
| ------------------------------------- | ------------------------------------ |
| `exact`                               | 规范化 AST 完全相等                  |
| `ast.distance` / `ast.recovery`       | 有序树编辑距离及其归一化恢复率       |
| `tokens.distance` / `tokens.recovery` | 词法序列 Levenshtein                 |
| `controlFlow.distance`                | 控制流节点计数距离（CFF 粗粒度代理） |
| `residue`                             | scoreboard 的语义标记计数，仅作辅助  |

基准的主指标：

- `canonicalExactRate`：`reconstruct(original)` 与 `reconstruct(obfuscated)` 是否到达同一**证明规范形**。这是主指标，因为规范形每一步都有证书。
- `rawExactRate`：重建结果是否连原始里的冗余也逐字恢复。次要指标；原始本身
  可能包含可折叠的 `||`、逗号前缀等，不能作为唯一目标。
- `oraclePassRate`：V8 / QuickJS / reference 三者一致。
- `certificatePassRate`：所有证书都能被独立校验器重新证明。
- `programCanonicalExactRate`：CFF 程序级规范形的恢复率。规范形由 `restoreProgram` 给出（strict rebuild + 封闭运行时等价验证，`replays >= 2`）； original 与 obfuscated 两侧都必须 `verified` 且输出逐字节相同。它与表达式
  的 Z3 证明规范形是**不同证据类别**，作为独立指标报告，不并入 `canonicalExactRate`。
- `nativeSourceCanonicalExactRate`：原生函数源码字符程序（JSFuck 一类）的
  程序级规范形恢复率。规范形由 `cleanBundle({ sandbox: true, replays: 2 })` 给出：两侧都必须 `verified`，且 `([].fill + [])[i]` 折叠后的输出逐字节相同。
  只使用 V8 / QuickJS 一致的原生源码前缀 `"function"` 中的字符，因此它可以
  进入 V8 / QuickJS 差分 oracle；它没有 Z3 证书，单独阈值计量，不并入 `canonicalExactRate` 或 `programCanonicalExactRate`。
- `aliasTableCanonicalExactRate`：常量别名查表程序（`const U = T; U.key`）
  的程序级规范形恢复率。规范形由默认 `restoreProgram`（strict rebuild + 闭环境等价，`replays >= 2`）给出；original 与 obfuscated 两侧都必须 `verified` 且输出逐字节相同。它是默认路径的能力，单独阈值计量，不并入 `canonicalExactRate` 或 `programCanonicalExactRate`。
- `factoryTableCanonicalExactRate`：工厂返回字面量表程序
  （`function make(){ return {a:"x"}; } const T = make(); T.a`）的程序级
  规范形恢复率。规范形同样由默认 `restoreProgram` 给出；工厂必须无参、
  纯、只返回字面量，别名链 / 全局写 / mutation 守卫复用只读表契约。
  单独阈值计量，不并入表达式或其它程序级指标。
- `nestedTableCanonicalExactRate`：嵌套字面量表链程序
  （`const T={a:{b:"x"}}; T.a.b`）的程序级规范形恢复率。只折叠终点为
  原始值的静态链：中间对象从未暴露，因此对象身份不可观测；任一引用暴露
  中间对象 / 动态键 / 写入 / getter / `__proto__` / 越界都整体保守失效。
  规范形由默认 `restoreProgram` 给出，单独阈值计量。
- `sliceTableCanonicalExactRate`：字面量数组 `slice` 投影程序
  （`T.slice(a,b)[i]`）的程序级规范形恢复率。只折叠原始常量的数组元素、
  常量数字实参、终点为原始值的投影；`Array.prototype.slice` 被改写或
  结果数组整体暴露时不折。规范形由默认 `restoreProgram` 给出，单独计量。
- `arrayMethodTableCanonicalExactRate`：字面量数组只读原语方法程序
  （`T.join(..)` / `T.at(..)` / `T.indexOf(..)` / `T.lastIndexOf(..)` / `T.includes(..)`）的程序级规范形恢复率。原始常量元素、常量实参、原型
  方法未被改写；结果直接是原始值。规范形由默认 `restoreProgram` 给出。
- `jsonLiteralCanonicalExactRate`：JSON 字面量程序（`JSON.stringify(<纯字面量 数据>)`、`JSON.stringify(JSON.parse(<常量字符串>) 及其静态成员链)` 与 `JSON.parse(<常量字符串>)`）的程序级规范形恢复率。全局 `JSON` 未遮蔽 / 改写、实参为常量；stringify 的 parse 静态链终点允许对象 / 数组（值只被 stringify 消费、不暴露身份）；parse 的对象 / 数组结果只在端点原始值读取时
  折叠。规范形由默认 `restoreProgram` 给出，单独阈值计量。
- `numericBuiltinCanonicalExactRate`：纯数值内建调用程序（确定性 `Math` 方法、`parseInt` / `parseFloat` / `Number` / `isNaN` / `isFinite`）的
  程序级规范形恢复率。函数未遮蔽 / 改写、常量原始实参、结果为可表示值；
  规范形由默认 `restoreProgram` 给出，单独阈值计量。
- `objectGlobalCanonicalExactRate`：`Object.keys/values/entries(<纯字面量 对象>)` 终点原始值投影的程序级规范形恢复率。结果数组必须继续被静态
  索引 / 读 `length` 且终点是原始值；规范形由默认 `restoreProgram` 给出。
- `splitStringCanonicalExactRate`：字符串字面量 `split` 终点原始值投影的
  程序级规范形恢复率。分隔符 / limit 为常量、`String.prototype.split` 未
  改写；结果数组继续索引 / 读 `length` 且终点是原始值；规范形由默认 `restoreProgram` 给出，单独阈值计量。
- `arrayProjectionCanonicalExactRate`：内联数组字面量 `flat` / `concat` 终点原始值投影的程序级规范形恢复率。depth / 实参为常量、原型方法未
  改写；结果数组继续索引 / 读 `length` 且终点是原始值；规范形由默认 `restoreProgram` 给出，单独阈值计量。

### 4.1 尚未完成的测量

- **人工标注的残留 gold set**：当前 `residue` 是语义标记计数，尚未计算 precision / recall；在接入人工标注前，不得把残留数当作主指标。
- **test262**：`EXTERNAL_CORPORA`（`packages/verification/src/reconstruction/oracle.ts`）把它声明为可选外部语料，v8 与 quickjs-wasi 两个 oracle 始终必需；
  离线默认路径不伪造 conformance 结果。
- **控制流程序的重建**：CFF 现有线性状态链与单出口自然循环两种独立真值
  样本，用 `programCanonicalExactRate` 计量；它是封闭运行时验证的规范形，
  不是 statement-level 的 Z3 证明，因此 CFF 的 `canonicalExact` 仍不参与
  表达式主指标。无出口环、多入口环与循环体内再分支仍拒绝还原。
- **原生函数源码字符程序**：`native-source` 语料只覆盖 `([].fill + [])[i]` 在封闭沙箱中的折叠；它依赖 `Function.prototype.toString` 的实现定义输出，
  因此只使用 V8 / QuickJS 一致的前缀字符，且只有差分证据，没有 Z3 证书。
- **常量别名查表程序**：`alias-table` 语料覆盖默认路径的只读字面量表别名
  折叠（`const U = T; U.key`）；它是程序级闭环境等价证据，没有 Z3 证书。
- **工厂返回字面量表程序**：`factory-table` 语料覆盖纯无参工厂
  （`function make(){ return [..] | {..}; } const T = make()`）的读取折叠；
  工厂带参数 / 调用 / 局部变量 / 重赋值时拒绝；同样只有程序级闭环境证据。
- **嵌套字面量表链程序**：`nested-table` 语料覆盖静态成员链到原始值的
  折叠（`T.a.b`、`T[0][1]`）；终点是对象 / 数组时不折（身份可观测），
  中间对象逃逸或写入时整表保守失效；只有程序级闭环境证据。
- **字面量数组 slice 投影程序**：`slice-table` 语料覆盖 `T.slice(a,b)[i]` / `.length`；元素必须是原始常量，实参必须是常量数字，
  原型 `slice` 未被改写；只有程序级闭环境证据。
- **字面量数组只读原语方法程序**：`array-method-table` 语料覆盖 `join` / `at` / `indexOf` / `lastIndexOf` / `includes`；原始常量元素、
  常量实参、原型方法未改写；只有程序级闭环境证据。
- **JSON 字面量程序**：`json-literal` 语料覆盖 `JSON.stringify` 对纯字面量
  数据的投影、`JSON.stringify(JSON.parse(<常量字符串>) 及其静态成员链)`（`.a` / `.length` / `[i]`，终点可为对象 / 数组）与 `JSON.parse` 的原始值 / 端点投影；replacer / space / reviver 重载、getter / spread / 非字面量实参、JSON 写入与原型 `toJSON` 改写不折；只有程序级闭环境证据。
- **纯数值内建程序**：`numeric-builtin` 语料覆盖确定性 `Math` 方法与 `parseInt` / `parseFloat` / `Number` / `isNaN` / `isFinite`；非恒定实参、 `Math.random` 与 NaN / Infinity / -0 不折；只有程序级闭环境证据。
- **对象端点投影程序**：`object-global` 语料覆盖 `Object.keys/values/entries` 的内联纯字面量对象投影；结果数组暴露、
  动态键与非原始终点不折；只有程序级闭环境证据。
- **字符串 split 投影程序**：`split-string` 语料覆盖字符串字面量 `split` 的终点索引 / `length`；动态 / regex 实参、原型改写与结果数组暴露不折；
  只有程序级闭环境证据。
- **内联数组投影程序**：`array-projection` 语料覆盖 `flat` / `concat` 的
  终点索引 / `length`；动态 / spread 实参、原型改写与结果数组暴露不折；
  只有程序级闭环境证据。
- **逗号表达式提升程序**：`sequence-split` 语料覆盖 `if` 测试、变量初始化器、 `for` 初始化器与赋值位置的两元素逗号表达式；original 是拆分后的语句形态，obfuscated 是逗号表达式形态，两侧闭环境验证后必须收敛到同一规范形。`throw` 位置、
  单语句体、不可达代码、directive 位置与非 lint 安全前导表达式不在本族
  声明内。

## 5. 证明携带的重写

`packages/verification/src/reconstruction/certificate.ts`：

1. 规则只产生**候选**；
2. `proveRewrite()` 对**整个表达式**做翻译验证：`Not(before = after)` 在 `bound` 内 UNSAT 才接受；
3. 证书包含 `before/after` 源码、规范化树、假设、Z3 结果；
4. `checkCertificate()` 独立重解析、重规范化、重证明；不信任重写器的内部树；
5. `reconstructExpression()` 维护 `seen` 集合，禁止循环；每一步都重新证明。

证书假设显式写为：

```json
{
  "semantics": "integer-arithmetic",
  "bound": 1048576,
  "environment": "predefined-primitive-identifiers",
  "purity": "no-calls-no-members-no-writes"
}
```

## 6. 独立 oracle 与观测面

`packages/verification/src/reconstruction/oracle.ts`：

| oracle      | 引擎                      | 观测面                        |
| ----------- | ------------------------- | ----------------------------- |
| `node`      | Node 内置 V8（`node:vm`） | 完成值、异常、console、超时   |
| `quickjs`   | quickjs-wasi（独立 VM）   | 返回原始值、异常、日志、截断  |
| `reference` | CJ-Core 参考语义          | 原始值 / 异常（仅表达式子集） |

表达式在 oracle 中会被**预置环境**包裹（`var a=...; (expr);`），避免两侧都因 `ReferenceError` 而“匹配”的假通过。`kind: "program"` 时 reference 显式标记 `skipped`，不把未覆盖当作通过。

## 7. 运行

以下直接调用编译产物，先执行 `pnpm build`；CLI 默认 seed 为 1，示例显式使用 7。Phase 2 / 3 能力开关见 `--help`，V&V lane 的配置与 CLI 默认值可以不同。

```bash
node packages/verification/dist/reconstruction/cli.js --count 10 --seed 7
node packages/verification/dist/reconstruction/cli.js --count 10 --seed 7 --cff
node packages/verification/dist/reconstruction/cli.js --count 10 --seed 7 --native-source
node packages/verification/dist/reconstruction/cli.js --count 10 --seed 7 --alias-table
node packages/verification/dist/reconstruction/cli.js --count 10 --seed 7 --factory-table
node packages/verification/dist/reconstruction/cli.js --count 10 --seed 7 --nested-table
node packages/verification/dist/reconstruction/cli.js --count 10 --seed 7 --slice-table
node packages/verification/dist/reconstruction/cli.js --count 10 --seed 7 --array-method-table
node packages/verification/dist/reconstruction/cli.js --count 10 --seed 7 --json-literal
node packages/verification/dist/reconstruction/cli.js --count 10 --seed 7 --numeric-builtin
node packages/verification/dist/reconstruction/cli.js --count 10 --seed 7 --object-global
node packages/verification/dist/reconstruction/cli.js --count 10 --seed 7 --split-string
node packages/verification/dist/reconstruction/cli.js --count 10 --seed 7 --array-projection
node packages/verification/dist/reconstruction/cli.js --count 10 --seed 7 --sequence-split
node packages/verification/dist/reconstruction/cli.js --count 10 --seed 7 --cff --native-source --alias-table --factory-table --nested-table --slice-table --array-method-table --json-literal --numeric-builtin --object-global --split-string --array-projection --sequence-split --json --out reconstruction.json
pnpm vitest run packages/verification/src/reconstruction/reconstruction.test.ts
```

阈值（`packages/verification/src/reconstruction/benchmark.ts` 的 `DEFAULT_THRESHOLDS`）：`canonicalExactRate >= 0.95`、 `oraclePassRate = 1`、`certificatePassRate = 1`、`programCanonicalExactRate = 1`（有 CFF 时）、`nativeSourceCanonicalExactRate = 1`（有 native-source 时）、`aliasTableCanonicalExactRate = 1`（有 alias-table 时）、`factoryTableCanonicalExactRate = 1`（有 factory-table 时）、`nestedTableCanonicalExactRate = 1`（有 nested-table 时）、`sliceTableCanonicalExactRate = 1`（有 slice-table 时）、`arrayMethodTableCanonicalExactRate = 1`（有 array-method-table 时）、`jsonLiteralCanonicalExactRate = 1`（有 json-literal 时）、`numericBuiltinCanonicalExactRate = 1`（有 numeric-builtin 时）、`objectGlobalCanonicalExactRate = 1`（有 object-global 时）、`splitStringCanonicalExactRate = 1`（有 split-string 时）、`arrayProjectionCanonicalExactRate = 1`（有 array-projection 时）、`sequenceSplitCanonicalExactRate = 1`（有 sequence-split 时）。指标的 `status: "open"` 表示该能力仍开放评估，报告证据但不参与该指标的总状态门禁；不能据此声称该能力已达标。gated 指标按阈值判定，oracle 和证书检查仍适用。

## 8. 明确不保证

- 证明只覆盖整数语义下的表达式子集；double 舍入、`-0`、`NaN` 由 oracle 覆盖，
  不是 Z3 证明；
- `rebuild` 仍不执行输入；本基准不改变 `rebuild` 的纯静态承诺；
- CFF 只有差分验证，没有 statement-level 证书；
- native-source 只有差分 / 闭环境验证，没有 Z3 证书；它只使用 V8 / QuickJS 一致的原生源码前缀字符，跨引擎不一致的后缀字符不在声明内；
- alias-table 只有程序级闭环境验证，没有 Z3 证书；别名链安全由生产 pass 的只读表证明负责；
- factory-table 只有程序级闭环境验证，没有 Z3 证书；工厂纯度由生产 pass 的
  无参 / 单 return（或表达式体）字面量证明负责；
- nested-table 只有程序级闭环境验证，没有 Z3 证书；只折叠终点为原始值的
  静态链，对象身份与中间对象逃逸都不在声明内；
- slice-table 只有程序级闭环境验证，没有 Z3 证书；元素必须是原始常量，
  原型 `slice` 改写与动态实参不在声明内；
- array-method-table 只有程序级闭环境验证，没有 Z3 证书；原型方法改写、
  对象元素与动态实参不在声明内；
- json-literal 只有程序级闭环境验证，没有 Z3 证书；`JSON` 遮蔽 / 改写、 replacer / space / reviver 重载与 getter / spread 不在声明内；
- numeric-builtin 只有程序级闭环境验证，没有 Z3 证书；非确定性方法、
  非恒定实参与 NaN / Infinity / -0 结果不在声明内；
- object-global 只有程序级闭环境验证，没有 Z3 证书；结果数组暴露、动态键
  与非原始终点不在声明内；
- split-string 只有程序级闭环境验证，没有 Z3 证书；原型改写、动态 / regex 实参与结果数组暴露不在声明内；
- array-projection 只有程序级闭环境验证，没有 Z3 证书；原型改写、动态 / spread 实参与结果数组暴露不在声明内；
- sequence-split 只有程序级闭环境验证，没有 Z3 证书；`throw` 位置、单语句体、不可达代码、directive 位置与非 lint 安全前导表达式不在声明内；
- 外部混淆器适配器、test262 与人工 gold set 尚未接入；
- 观测面之外的行为（源码自省、未观测访问器、bounded timer 之外）不在等价
  声明内。

## 9. 生产路径：验证驱动重建（`--reduce`）

基准里的“候选 → 封闭运行时等价 → 只接受等价”思路已经在生产路径落地：

- `packages/restore/src/verified-reduction.ts` 生成确定性的删除 / 桩化候选；
- `restoreProgram(code, { reduce: true })` / `clean --reduce` 在重建之后调用；
- 每个候选与**原始输入**在 quickjs 封闭运行时比较（`replays >= 2`），只有 `equivalent` 才接受；预算按候选数 / 轮次计；
- `rebuildBundle()` 拒绝 `reduce`，仍然从不执行输入；
- 审计写入 `audit.reduction`。

这与基准共享同一原则，但不是同一个证明对象：基准对 delimited 表达式子集给出 Z3 证书；生产 reducer 对完整 bundle 给出封闭运行时差分证据。两者都在 `pnpm vv` 的 `validate/reconstruction` / 单元测试中留下可复核证据。
