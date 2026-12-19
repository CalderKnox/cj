# 重建逆向问题（Reconstruction as an Inverse Problem）

**重建质量取决于能否恢复可验证的程序结构。先比较规范形，再以独立行为证据复核；体积缩小不构成正确性证据。**

```text
交付目标：在成对语料上精确恢复“证明规范形”，并用独立 oracle 复核
│
├── 1. 子集边界  CJ-Core-Int-Pure v0：证明子集（Z3 整数语义）与仅测试子集分开声明
├── 2. 语料与指标  确定性 generator + 固定版本外部混淆器；主指标是 canonical exact，不奖励残留 / 字节数
└── 3. 证明边界  node / quickjs / reference 独立 oracle 复核；§8 逐能力声明 Z3 证书、差分证据与不保证
```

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
- 内置语义保持变换（清单见同文件的 `PROVEN_RULES` 与各 `case` 分支）；`associate-add` 右结合化，重建器规范化为左结合；
- `generateCffCase()` 生成 `while(true) switch(state)` 控制流平坦化样本，
  规范形由默认 `restoreProgram`（封闭运行时等价）给出；
- `generateNativeSourceCase()` / `generateAliasTableCase()` / `generateFactoryTableCase()` 生成程序级样本，前者的规范形由 `cleanBundle({ sandbox: true })` 给出，后两者由默认 `restoreProgram` 给出；
- 外部混淆器（javascript-obfuscator / obfuscator.io / jsjiami v7 / jsconfuser / sojson / jsfuck）以 `EXTERNAL_OBFUSCATORS` 清单固定版本与配置；适配器
  接入后必须把 config hash 写入 evidence。

共享 `restoreProgram` 验证的 alias-table、factory-table、nested-table、slice-table、array-method-table、json-literal、numeric-builtin、object-global、split-string、array-projection 与 sequence-split 族由 `packages/verification/src/reconstruction/restore-families.ts` 的 `RESTORE_FAMILIES` 注册；benchmark 与 CLI 共用该注册表和 `measureProgramPair()`，能力模块的接受 / 拒绝 verdict、期望 `check` / `code` 与 provenance 形状由 `packages/verification/src/reconstruction/cases/contract.ts` 约束。

`corpusHash` 绑定每个 case 的 `id + originalHash + obfuscatedHash + configHash`；
改变语料会改变 hash，不能静默复用旧证据。

## 4. 指标

指标清单与定义以 `packages/verification/src/reconstruction/fidelity.ts` 为准。

基准的主指标：

- `canonicalExactRate`：`reconstruct(original)` 与 `reconstruct(obfuscated)` 是否到达同一**证明规范形**。这是主指标，因为规范形每一步都有证书。
- `rawExactRate`：重建结果是否连原始里的冗余也逐字恢复。次要指标；原始本身
  可能包含可折叠的 `||`、逗号前缀等，不能作为唯一目标。
- `oraclePassRate`：V8 / QuickJS / reference 三者在适用方向上一致；分母按用例计，只要至少一个方向适用且所有适用方向的 oracle 结果为布尔值，该用例就进入 `oracleApplicableCases` 与分母，通过要求每个适用方向都为 `true`。不适用方向（如 indirect refuse 的 reconstruction oracle）记为 `null` 并跳过；两个方向都不适用的用例（如 capability case）整体排除。
- `certificatePassRate`：所有证书都能被独立校验器重新证明。
- `programCanonicalExactRate`：CFF 程序级规范形的恢复率。规范形由 `restoreProgram` 给出（strict rebuild + 封闭运行时等价验证，`replays >= 2`）； original 与 obfuscated 两侧都必须 `verified` 且输出逐字节相同。它与表达式
  的 Z3 证明规范形是**不同证据类别**，作为独立指标报告，不并入 `canonicalExactRate`。
- `nativeSourceCanonicalExactRate`：原生函数源码字符程序（JSFuck 一类）的
  程序级规范形恢复率。规范形由 `cleanBundle({ sandbox: true, replays: 2 })` 给出：两侧都必须 `verified`，且 `([].fill + [])[i]` 折叠后的输出逐字节相同。
  只使用 V8 / QuickJS 一致的原生源码前缀 `"function"` 中的字符，因此它可以
  进入 V8 / QuickJS 差分 oracle；它没有 Z3 证书，单独阈值计量，不并入 `canonicalExactRate` 或 `programCanonicalExactRate`。
- 其余程序级语料族（别名查表、工厂表、嵌套表、slice 投影、数组只读方法、JSON 字面量、数值内建、对象端点投影、split 投影、数组投影、逗号表达式拆分）：规范形由默认 `restoreProgram` 给出，original 与 obfuscated 两侧都必须 `verified` 且输出逐字节相同；每族单独阈值计量，不并入表达式主指标。上列各族的折叠条件与声明边界见 §8。Phase 2 间接调用 / 跳转与 Phase 3 能力语料模块另按 accept / refuse 计量：accept 另需 pass 裁决证据，两侧输出逐字节相同只对间接调用 / 跳转与 `canonicalExact` 的能力模块成立，refuse 要求命中语料期望的 `check` / `code` 拒绝（见 `packages/verification/src/reconstruction/benchmark.ts` 的 `evaluateIndirectCase()` / `evaluateCapabilityCase()`）。间接 accept 用例的 `passOutputDiffers` 记录启用与禁用对应 pass 的 audit 输出是否不同（来自 `passEvidence.outputDiffers`）。

### 4.1 尚未完成的测量

- **人工标注的残留 gold set**：当前 `residue` 是语义标记计数，尚未计算 precision / recall；在接入人工标注前，不得把残留数当作主指标。
- **test262**：`EXTERNAL_CORPORA`（`packages/verification/src/reconstruction/oracle.ts`）把它声明为可选外部语料，v8 与 quickjs-wasi 两个 oracle 在每个适用方向上必需，逐方向 `oracleApplicable: false` 的 N/A 方向跳过；用例只要有一个适用方向仍计入 oracle 分母，仅两个方向都不适用时排除，`corpusHash` 仍覆盖全部用例，离线默认路径不伪造 conformance 结果。
- **控制流程序的重建**：CFF 只有封闭运行时验证的规范形，不是 statement-level 的 Z3 证明，因此 CFF 的 `canonicalExact` 不参与表达式主指标；无出口环、多入口环与循环体内再分支仍拒绝还原。
- **程序级语料族**：native-source、alias-table 等各族语料只有程序级闭环境证据，没有 Z3 证书；各族覆盖的范围与不折的条件见 §8 的逐族声明。

## 5. 证明携带的重写

`packages/verification/src/reconstruction/certificate.ts`：

1. 规则只产生**候选**；
2. `proveRewrite()` 对**整个表达式**做翻译验证：`Not(before = after)` 在 `bound` 内 UNSAT 才接受；
3. 证书包含 `before/after` 源码、规范化树、规则 id（须属于 `RULES`）、假设、Z3 证据元数据（solver / result / sort / variables）与结果；
4. `checkCertificate()` 独立重解析、重规范化、重证明；不信任重写器的内部树；
5. `reconstructExpression()` 维护 `seen` 集合，禁止循环；每一步都重新证明。

证书假设显式写入 `semantics`（`integer-arithmetic`）、`bound`、`environment` 与 `purity` 四项，不隐藏 §2.1 的整数语义差距；取值见 `packages/verification/src/reconstruction/certificate.ts`。第六轮起证书校验拒绝缺失假设、非正 / 非整数边界；第八轮起调用方 `bound` 作为上界（证书边界必须为安全正整数且 `certBound <= callerBound`，否则 `invalid-bound`）并在 `certBound` 重新证明，同时校验规则 id 与证据元数据与重证明结果一致，解析 / 规范化 / 证明错误统一包装为 `invalid-certificate`。

第七轮加固：`fidelity.ts` 区分数组 / 非数组树距离，regexp token 显式保留 pattern/flags，数值 token 保留精确十进制值，解析失败返回 `ok:false` 指标而非抛出，零大小 ratio 返回 0；`cli-output.ts` 校验序列化字符串并在同步 / 异步失败时设置非零退出码；`packages/verification/src/reconstruction/cases/contract.ts` 校验 seed / index 并对所有生成变体运行 `validateCaseOutput`；`packages/verification/src/rebuild/helpers.ts` 要求 `execute` 两侧均 ok 且未截断 / 超时；`optimization` 基准校验所有数值参数、限制子进程资源并把失败传播到退出码。

第八轮加固：`packages/verification/src/reconstruction/oracle.ts` 为 QuickJS 观测加入 `timedOut` / `droppedLogs` / `asyncError` 分类，拒绝超时或执行错误被当作相等，畸形表达式两侧同样失败也不匹配（程序运行期异常仅在指纹相等且非 Syntax/CoreSubset 错误时匹配，reference oracle 永不匹配错误）；`expression-core.ts` 只允许白名单与有限安全整数，拒绝 BigInt、未知节点与溢出折叠；`certificate.ts` 校验规则 / 假设 / 证据元数据 / 安全边界与独立重证明，并把解析 / 规范化错误包装为 `invalid-certificate`。`benchmark.ts` 校验 count / seed / bounds / thresholds，绑定 provenance、证书链、originalCanonical 与 obfuscatedReconstructed oracle 证据，把不适用方向记为 `null`（如 indirect refuse 的 reconstruction oracle、capability case 的两个 oracle）；两个方向都不适用的用例整体剔除出 `oraclePassRate` 分母与门禁，`corpusHash` 仍覆盖全部用例，在 indirect accept 中要求非空心 accept 证据与启用 / 禁用 audit 输出哈希绑定；generator / case module 拒绝不安全 seed / index；CLI 仅在两个方向均不适用时显示 `n/a`（部分不适用使用可适用 oracle 结果），`packages/verification/src/vv/validate/reconstruction.ts` 跳过 `oracleApplicable: false` 方向。`real-corpus.ts` / `real-cli.ts` 校验 manifest / entries / failures / 路径 / 字节 / SHA-256 / 重复条目，`corpusHash` 绑定 manifest 条目校验结果、failures、limit 与 config，real CLI 严格解析选项与上限并在报告状态非 pass 时退出 1；`optimization/{cfa-scale-benchmark,investigate-bundle-benchmark}.ts` 严格解析选项边界并把请求身份与文件摘要绑定进结果行。

第九轮加固：`benchmark.ts` 的 oracle 适用性与通过判定改为逐方向：至少一个方向适用且所有适用方向结果为布尔值的用例进入 `oracleApplicableCases` / 分母，`oraclePasses` 要求所有适用方向为 `true`，两个方向都不适用的用例（如 capability case）整体排除；indirect accept 用例记录 `passOutputDiffers`（来自 `passEvidence.outputDiffers`）。`packages/verification/src/optimization/cfa-scale-benchmark.ts` 校验子进程测量行的 `legacy` / `requestedNodes` / `repeat` 与父请求身份一致，不一致记为失败行。`packages/verification/src/wave8-reconstruction-oracle.test.ts` 按逐方向分母对齐，`packages/verification/src/wave7-scripts.test.ts` 对齐 `.bundle-cli*` 过滤。

## 6. 独立 oracle 与观测面

`packages/verification/src/reconstruction/oracle.ts`（第六轮加固：sandbox / evaluate 基础设施失败返回 oracleError / error 状态并失败关闭；缺失 / 非法环境标识符拒绝，截断或超时观测不再按相同结果匹配；benchmark 的 `corpusHash` 覆盖全部用例、provenance 哈希绑定实际内容、阈值与计数严格校验；证书要求正数整数边界并独立验证假设）：

| oracle | 引擎 | 观测面 |
| --- | --- | --- |
| `node` | Node 内置 V8（`node:vm`） | 完成值、异常、console、超时 |
| `quickjs` | quickjs-wasi（独立 VM） | 返回原始值、异常、日志、`timedOut` / `droppedLogs` / `asyncError`、截断 |
| `reference` | CJ-Core 参考语义 | 原始值 / 异常（仅表达式子集；不匹配错误） |

表达式在 oracle 中会被**预置环境**包裹（`var a=...; (expr);`），避免两侧都因 `ReferenceError` 而“匹配”的假通过；畸形或报错的表达式即使两侧失败完全相同也判不匹配。`kind: "program"` 时 reference 显式标记 `skipped`，不把未覆盖当作通过；数值字面量与边界必须是有限安全整数，BigInt、未知节点与溢出均被拒绝。

## 7. 运行

以下直接调用编译产物，先执行 `pnpm build`；示例显式固定 seed 以便复现；V&V lane 的配置与 CLI 默认值可以不同。

```bash
node packages/verification/dist/reconstruction/cli.js --count 10 --seed 7
node packages/verification/dist/reconstruction/cli.js --count 10 --seed 7 --cff
node packages/verification/dist/reconstruction/cli.js --count 10 --seed 7 --native-source --json --out reconstruction.json
pnpm vitest run packages/verification/src/reconstruction/reconstruction.test.ts
```

能力开关的完整列表以 `node packages/verification/dist/reconstruction/cli.js --help`（定义在 `packages/verification/src/reconstruction/cli.ts`）为准。

阈值以 `packages/verification/src/reconstruction/benchmark.ts` 的 `DEFAULT_THRESHOLDS` 为准。指标的 `status: "open"` 表示该能力仍开放评估，报告证据但不参与该指标的总状态门禁；不能据此声称该能力已达标。gated 指标按阈值判定，oracle 和证书检查仍适用。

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
