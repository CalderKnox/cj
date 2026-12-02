# 一站式 Bundle 清理规格（clean）

本文件是**规格先行（spec-first）**文档：实现、测试与验收必须逐条对应
§4 的 R1–R8 与 §5 的 BDD 场景。任何未满足项只能以 `unverified` /
`reverted` 显式暴露，不能静默通过，也不能把"已执行"写成"已证明"。

**现状声明（2026-12-01）**：以下能力已落地，并作为本文的验收对象：

- `cleanBundle` 已从 `src/restore/index.js` / `src/index.js` 导出，CLI 默认
  走 clean；快速未验证路径需显式 `--deobfuscate`；
- `tests/restore/clean.test.js` 与 `tests/acceptance/clean.test.js` 已进入
  Vitest / V&V 套件；
- `check/output-lint` 已注册到 V&V 的 check lanes，采用“输入差分预算”的
  correctness 门禁；
- `test/acceptance` 已注册为独立测试分类 lane。

本文的 §4 / §5 仍是验收契约；实现可以演进，但不得反过来放宽底线。

## 1. 背景与目的

恶意 bundle 的典型形态包括：表达式/字面量混淆、字符串数组查表、控制流平坦化、
无副作用死代码、反调试计时与随机数探测。单次 AST 变换无法回答"这份输出还能不能
安全运行"，因此需要一个**一站式**入口，把下面几步串成不可绕过的流水线：

1. 解析与静态分析（MECE 效果分类、结构契约）；
2. 等价变换（既有去混淆 pass + 固定点结构重建）；
3. 封闭运行时重放与差分等价验证；
4. 输出 lint 门禁；
5. 审计绑定与 fail-closed 回退。

`cleanBundle` 的定位是**restore 之上的最严格模式**：它不新增变换能力，只把
`restoreProgram` 的安全底线设为调用方不可关闭。它回答的问题不是"输出看起来像
不像源码"，而是：

> 在不改变可观测行为、且输出通过静态质量门禁的前提下，这次清理是否可以被
> 证明？如果不能，是否明确回退了？

`clean` 与既有 API 的关系：

| 入口               | 执行输入   | 等价验证          | 结构重建 | 适用场景                     |
| ------------------ | ---------- | ----------------- | -------- | ---------------------------- |
| `deobfuscate()`    | 可选沙箱   | 无                | 无       | 快速去混淆，语义由测试保证   |
| `rebuildBundle()`  | 否         | 仅静态契约 + 差分 | 固定点   | 不执行样本的静态重建         |
| `restoreProgram()` | 封闭运行时 | 必须（可被关闭）  | 固定点   | 需要行为等价证据             |
| `cleanBundle()`    | 封闭运行时 | **不可关闭**      | 固定点   | 恶意 bundle 的一站式发布门禁 |

开发流程对应关系：**SDD** 是本文的 R1–R8；**TDD** 要求每条需求先有可失败测试
（单元 / 性质 / 形式化）；**BDD** 是 §5 的 Given/When/Then；**ATDD** 是 §6 中
场景到 lane 的映射；**V&V** 是六阶段证据链（见 `docs/verification-validation.md`）。

## 2. 底线与不变量

四条不变量缺一不可。只满足 I1 的工具仍可能在分析阶段执行恶意样本；只满足 I2 的
工具则可能输出语义不同的代码；缺少 I3 会把"语义正确但输出不可控"的产物放行；
缺少 I4 会把"无法证明"伪装成"已证明"。

| ID  | 不变量         | 含义                                                                                                                             | 证据                                           |
| --- | -------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| I1  | 变换无副作用   | 输出与输入在相同环境下效果轨迹相同：求值顺序、次数、异常、绑定身份、模块链接、异步顺序不变                                       | 守卫谓词 + z3 定律 + 封闭运行时差分指纹        |
| I2  | 工具无副作用   | 变换相**不执行输入**、不做 IO、不修改全局/模块状态、确定性、幂等；验证相只在封闭运行时执行，且不向宿主泄漏对象、文件、网络、进程 | 单元测试 + `validate/rebuild` + 运行时隔离探针 |
| I3  | 输出 lint 门禁 | clean 产出的代码必须通过 pinned 的 oxlint 正确性 profile；lint 只做门禁，**不得**用 `--fix` 改写输出                             | `check/output-lint`                            |
| I4  | fail-closed    | 任何契约失败、重放不稳定、行为不同、观测截断、lint 失败都回退原始输入并显式标记；不存在"默认等价"或"未验证即通过"                | `audit.status` / `audit.rejection` / V&V 证据  |

I2 的两相区分很重要：`rebuildBundle` 完全不执行输入；`restoreProgram` / `cleanBundle`
在**验证相**执行输入，但这必须发生在 quickjs 封闭运行时内，受超时、内存、栈、
源码长度限制，且宿主只接收序列化数据。验证相不算"工具副作用"，因为它不改变宿主
状态、不写文件、不触网；但它也不能被描述为"未执行样本"。

## 3. 架构

```text
CLI / 库调用
  └─ cleanBundle（src/restore/clean.js）
       一站式：强制 strict / verify / replays >= 2，记录被覆盖的选项
       └─ restoreProgram（src/restore/restore.js）
            重建 → 等价 → fail-closed 审计
            ├─ rebuildBundle（src/restore/rebuild.js）
            │    固定点 + 结构变换 + 静态契约
            │    ├─ analysis/effect-model.js      MECE 效果分类与纯度
            │    ├─ model/contract.js             directives/module/binding 契约
            │    └─ transformer/{expression,statement,declaration,control-flow,inline,reference}
            └─ engine/index.js
                 ├─ closed.js        固定 seed / 虚拟时钟 / 熵流
                 └─ equivalence.js   重放、差分、inconclusive 判定
       └─ output-lint（src/utils/output-lint.js）
            oxlint 正确性 profile + 输入差分预算，只读检查，不写回
```

### 3.1 依赖方向（已核对当前代码）

| 层                         | 允许依赖                                                            | 禁止依赖                                     | 现状核对                                                 |
| -------------------------- | ------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------- |
| CLI                        | `src/restore/index.js` 公共入口                                     | 直接 import engine 内部模块                  | `src/cli.js` 只 import barrel                            |
| `restore/clean`            | `restore.js`                                                        | 绕过 `restoreProgram` 直接调 engine 做"自证" | 只调 `restoreProgram`                                    |
| `restore/restore.js`       | `engine/index.js`（closed/equivalence）、`rebuild.js`               | transformer 内部细节                         | 已符合                                                   |
| `restore/rebuild.js`       | transformer pass、analysis、model、纯哈希工具                       | 执行输入、sandbox、decodeStrings             | 已符合                                                   |
| transformer passes         | analysis、model、`src/utils/` 纯工具                                | 封闭运行时、等价验证、沙箱执行               | 仅 `model/contract.js` import `engine/hash.js`（纯哈希） |
| `engine/`                  | sandbox/runtime/shim/hash                                           | **restore**、任何去混淆 pass                 | 已核对：engine 不 import restore                         |
| `src/utils/deobfuscate.js` | transformer passes；按需**动态** import `engine/quickjs-sandbox.js` | 在同步路径无条件加载 QuickJS                 | 已符合                                                   |

`engine/hash.js` 是叶子哈希原语，被 `model/contract.js` 与 `rebuild.js` 复用，
属于允许的"纯工具"依赖；它不得演变成 engine 运行时依赖（例如不得在 transformer
中 import `closed.js` / `equivalence.js`）。

编排约束：

- `cleanBundle` 只能通过 `restoreProgram` 获得等价证据，不得自行拼装
  `createClosedRuntime` + 变换后宣称 verified；
- 输出 lint 在 `cleanBundle` 之后、写文件之前执行，结果进入审计；
- 写文件 / 退出码由 CLI 负责；失败时不得写出候选输出（`reverted` 输出等于输入）。

## 4. 需求

每条需求都给出可执行的验收命题。测试命名建议直接引用需求编号（如
`describe("R3 clean mode requires verification")`），便于追溯。

### R1 封闭运行时固定 seed / 时钟 / 随机

- 默认 `runtime: "quickjs"`；`vm` 不是安全边界，clean 模式必须拒绝。
- 固定 `seed`，同时驱动 `Math.random` 与 `crypto` 熵流；拒绝
  `overrides.random.deterministic = false`。
- 固定虚拟时钟：`Date.now` / `performance.now` 由同一时钟起点决定，同步执行期间
  不前进；拒绝 `clock.mode !== "virtual"`。
- 相同 `profile + seed + clock + limits` 产生相同 `configHash` /
  `environmentHash`；同一程序两次重放指纹一致。
- 不注入网络、文件、process、真实定时器。

**验收**：

1. `createClosedRuntime()` 两次执行含 `Math.random()` / `Date.now()` /
   `performance.now()` 的程序，指纹相等；
2. 不同 seed 至少改变一个依赖随机数的程序指纹（证明 seed 生效，而非装饰）；
3. `deterministic: false` 与 `clock.mode: "real"` 均抛错；
4. `replays >= 2` 才允许声明 `replay-stability`。

### R2 每个结构变换都有 MECE 效果证明

- 只有 `none` 允许被结构删除；`read` / `bind` / `module` / `call` / `env` /
  `write` / `async` / `control` / `meta` 的处置必须逐类显式。
- 结构删除仅限三类有守卫场景：函数体内无可观测效果的表达式/空语句、常量死分支
  （被删分支不含 `var` / 函数提升绑定）、零引用且初始化器无副作用的局部绑定。
- 出现直接 `eval` / `with` 时关闭全部结构变换。
- 每个变换都必须在 `audit.proofs` 中记录 `id / guard / effect / laws / status /
  count`；所有"没做"的决策进入 `audit.refusals`。

**验收**：

1. 对每个 proof，`guard` 属于已知守卫集合，`effect` 属于 MECE 分类，`status`
   为 `pass`，且 `laws` 与 `tests/rebuild/formal.test.js` 的 L1a/L1b/L2a/L2b/L3
   对应；
2. 对抗样本（getter、Proxy、`throw`、带标签 `continue`、不可达 `var` 提升、
   Annex B 块级函数、模块说明符）差分指纹不变；
3. `eval` / `with` 样本的 `audit.transforms` 全为 0，且 `refusals` 含原因。

### R3 必须重放/差分验证；clean 模式没有 `verify:false` 旁路

- clean 模式必须强制 `strict: true`、`verify: true`、`replays >= 2`。
- 调用方传入 `verify: false` / `strict: false` / `replays < 2` 时，实现只能二选一：
  **抛错拒绝**，或**覆盖并记录**到 `audit.clean.overrides`；不得静默接受。
- 任何"代码发生变化"的输出，只有 `equivalence.status === "equivalent"` 且两侧
  重放稳定，才允许 `status: "verified"`。
- 无候选变化时允许 `verified`（`no-change-identity`），因为不存在待验证的候选；
  这不能被解释为"对任意输出都做了等价证明"。

**验收**：

1. 死代码样本经 clean 后 `status === "verified"`、`equivalence.status ===
   "equivalent"`、`changed === true`；
2. clean 模式传入 `verify: false` 时，要么抛错，要么 `audit.clean.overrides`
   含该请求且最终未跳过等价验证；
3. 若测试用私有钩子强制 diff，结果必须是 `reverted`，不能是 `verified`；
4. `audit.guarantees` 只有在 verified 时包含 `behavioral-equivalence`，且
   `replays >= 2` 时追加 `replay-stability`。

### R4 截断 / inconclusive 永远不等于 equivalent

- 结果、日志、状态快照、定时器结算任一被截断 → `inconclusive`；
- 两侧 `configHash` / `environmentHash` 不一致 → `inconclusive`；
- 任一侧重放不稳定 → `unstable`；
- 只有两侧稳定且指纹相同才是 `equivalent`；
- `inconclusive` / `unstable` 在 clean（strict）下按失败处理，回退输入。

**验收**：

1. 强制日志丢弃 / 结果截断 / 状态不可用，`verifyEquivalence` 返回
   `inconclusive`，`restoreProgram` 返回 `reverted`；
2. 断言 `equivalence.status !== "equivalent"` 且审计保留 `truncated` 证据；
3. `configMatch === false` 时同样 `inconclusive`；
4. 循环引用导致的序列化截断不得被判定为相同。

### R5 module / vm 处理

- `runtime: "vm"` 必须抛错（不构成安全边界），clean 模式不得降级使用。
- ES module 源码不能在脚本式封闭运行时中执行：`equivalence.status = "skipped"`，
  `reason = "module-source-not-executable"`；若代码发生变化，strict 下必须
  `reverted`，**绝不**标记 `verified`。
- 未变化的 module 可 `verified`（`no-change-identity`），但不得宣称做过模块级
  行为等价验证。
- 需要模块级变换时，显式使用 `rebuildBundle` / `--rebuild`；其证据只有静态契约
  与可执行子集的差分，不能冒充闭环境等价。

**验收**：

1. `cleanBundle(code, { runtime: "vm" })` 抛错；
2. module 且会变化的样本：`status === "reverted"`，`equivalence.reason ===
   "module-source-not-executable"`；
3. module 且不变的样本：`status === "verified"` 且 `guarantees` 只含
   `no-change-identity`，不含 `behavioral-equivalence`。

### R6 输出 lint profile

- `check/output-lint` lane 对每个语料 case 的去混淆产物运行 pinned 的 oxlint：
  `-D correctness --deny-warnings -f json`；同时以相同 profile lint 输入源码。
- 采用**输入差分预算**：按规则名抵扣输入中已有的诊断；`no-unused-vars`
  作为去混淆残留放行；其余任何产物新引入的诊断（error 或 warning）都判失败。
  行号会因变换漂移，因此按规则计数而不是按行匹配。
- lint 是只读门禁：禁止 `--fix` / `--fix-suggestions` / `--fix-dangerously`；
  lint 前后输出字节 hash 必须一致；spawn 前显式断言参数中不含 fix 标志。
- 输入报告不可解析 / 缺少 `diagnostics` 数组时 fail-closed，不再退化为空预算；
  无 `code` 的诊断按消息分桶，避免不同解析错误被错误继承。
- `no-unused-vars` 默认不设上限，但 `check.outputLint.residueLimit` 可显式收紧；
  `audit.clean.lint` 记录 `residueLimit` / `residueOverLimit`，并把
  `tool + version + profileArgs + allowedRules + residueLimit` 绑成
  `configHash`，进入 V&V 证据链。
- `cleanBundle` 在返回 `verified` 前调用 `src/utils/output-lint.js#lintCleanOutput`，
  与 V&V lane 使用同一份 profile 和差分预算；lint 失败或 oxlint 不可用时结果
  改写为 `reverted`，不写输出文件，`audit.clean.lint` 记录诊断计数。
- lint 失败不得通过改写输出来“修复”；只能让 clean 结果失败并回退输入（I4）。

**为什么排除 style / restriction 类规则**：`no-var`、`prefer-const`、
`no-plusplus`、`no-empty`、`no-else-return`、`no-eval` 等规则要求把**合法保留**
的结构改写成另一种形式。clean 的输出必须逐字节来源于经证明的变换；任何"为了过
lint 而重写"都会引入新的、未证明的变换，直接违反 I1。lint 只能回答"输出是否含
明确错误/无用代码"，不能反过来驱动变换。

**已验证的实现约束（不得忽略）**：oxlint 1.95.0 的 `correctness` 分类包含
`no-unused-vars`、`no-constant-condition`、`no-debugger`。这些恰恰是 fail-closed
输出可能合法保留的构造——例如程序作用域/提升/解构导致无法删除的绑定、因含提升
`var` 而不能折叠的死分支、被保留的 `debugger`。实测
`var a; if (false) { a = 1; }` 在 `-D correctness --deny-warnings` 下会报错。
因此绝对“零诊断”只能通过禁用大量真实缺陷规则实现，反而更弱；落地采用差分预算，
既保持 `no-unsafe-finally` / `no-unreachable` / `no-func-assign` 等真实缺陷的
敏感度，又不把输入固有的噪声算到 clean 头上。profile 与版本进入 V&V 证据链。

**验收**：

1. 符合 profile 的 clean 输出通过；违反 profile 的输出使 lane 失败；
2. 仅 style 违规（如 `var` 而非 `let`）、但语义合法的输出通过，证明规则范围正确；
3. lint 执行前后输出 hash 相同（没有隐式修复）；
4. lane 的 profile/version/configHash 写入 `03-verify.json` 或接受的产物。

### R7 审计绑定

clean 审计至少绑定：

- `inputHash` / `outputHash`（SHA-256）；
- `runtime.runtime / profile / seed / configHash / environmentHash`；
- `equivalence.status / replays / evidenceHash`；
- `rebuild.contract / proofs / refusals / transforms / limitations`；
- `clean.profile / replays / verification / strict / overrides`；
- output-lint 的 `profile / version / configHash / status`（R6 落地后）；
- V&V 层再由 `configHash` / `corpusHash` / chain hash 把产物钉在配置与语料上。

**验收**：

1. 上述字段全部存在且 JSON-safe；
2. 改变 seed / profile / clock 会改变 `configHash`（证明绑定真实生效，而非常量）；
3. `outputHash` 与最终写出的代码一致；`reverted` 时 `outputHash === inputHash`；
4. 审计可独立重算出等价结论所需的关键 hash。

### R8 BDD / ATDD 验收映射

- §5 的每个 BDD 场景都必须有对应可执行验收测试；位于 `tests/acceptance/clean.test.js`。
- 每个场景必须至少映射到一条 R1–R7 需求与一条 V&V lane（§6）。
- 验收套件默认 strict：任一场景失败即拒绝，不能用"跳过"代替失败。
- ATDD 只消费已有证据，不重新定义"等价"；它验证的是"需求是否被正确构建"。

**验收**：

1. 场景到测试文件的映射表可机读（如导出 `scenarios`），且无孤立场景；
2. 删除任一场景测试会让验收失败（防止空跑）；
3. 场景失败信息包含需求编号与审计 rejection code。

## 5. BDD 场景

以下场景即 ATDD 套件应新增的验收测试。所有场景默认 `strict`，运行在 quickjs
封闭运行时；除非另行说明，期望时间上限沿用 `config.execute.timeoutMs`。

### S1 死代码清理（正面）

**Given** 一个 bundle：函数体内存在无副作用的表达式语句、`if (false)` 分支、
零引用且初始化器为纯的局部 `var`；
**When** 调用 `cleanBundle()`；
**Then** `changed === true`、`audit.status === "verified"`、
`audit.equivalence.status === "equivalent"`；死语句/死绑定被删除，输出可解析，
且固定点与幂等性成立。

### S2 getter / Proxy 保留

**Given** 一个对象字面量含 getter、一个 `Proxy` 陷阱、以及仅通过成员读取触发的
副作用；
**When** 调用 `cleanBundle()`；
**Then** 成员读取、getter 调用次数与顺序保持不变；`verified` 且差分指纹一致；
结构 pass 不得把 `read` 当作 `none` 删除。

### S3 随机数与时钟保留且可复现

**Given** 程序调用 `Math.random()`、`Date.now()`、`performance.now()` 并写入
日志；
**When** 以同一 seed 连续 clean 两次，再以不同 seed clean 一次；
**Then** 同 seed 的两次输出指纹与审计一致；不同 seed 至少改变随机相关指纹；
随机/时钟调用没有被折叠或删除。

### S4 状态修改保留

**Given** 程序包含 `s++`、对象属性赋值、`delete`、以及 `await`/微任务顺序；
**When** 调用 `cleanBundle()`；
**Then** `write` / `async` 效果的顺序与次数不变；差分指纹一致；不得重排或复制。

### S5 强制失败必须回退

**Given** 一个会触发等价验证失败（不同）或重放不稳定（unstable）的测试样本，
通过测试专用钩子注入，而非生产选项；
**When** 调用 `cleanBundle()`；
**Then** `audit.status === "reverted"`、`code === input`、`changed === false`、
`audit.rejection.code === "behavior-mismatch"`（或 `runtime-error`）；CLI 不写出
候选输出，退出码非 0。

### S6 module / vm

**Given** ES module 源码；**When** clean；**Then** 若代码变化，
`status === "reverted"` 且 `equivalence.reason === "module-source-not-executable"`；
不得 `verified`。
**Given** `runtime: "vm"`；**When** clean；**Then** 抛错，且没有任何输出/审计被
标记为 verified。

### S7 输出 lint

**Given** 一份 clean 输出，包含 profile 明确定义的违规（如重复键、非法正则）；
**When** 运行 output-lint；
**Then** lane 失败，clean 结果不得标记 `verified`，并回退输入。
**Given** 仅 style/restriction 违规（如保留 `var`、未使用但无法安全删除的绑定）；
**When** 运行同一 profile；
**Then** lane 通过；且 lint 前后输出 hash 完全相同。

### S8 确定性

**Given** 同一输入与同一选项集；
**When** 连续两次运行 clean，并对输出再运行一次 clean；
**Then** 两次 `outputHash`、`equivalence.evidenceHash` 完全相同；
`clean(clean(x)) === clean(x)`（幂等）；不得依赖墙钟、进程状态或环境变量。

## 6. ATDD / V&V 证据映射

| 需求 / 场景       | 证据 lane / 测试                                                                                                                | 当前状态 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------- |
| I2 / R2 / R7      | `check/format`（`oxfmt --check`，roots 含 `docs`）                                                                              | 已存在   |
| I3 / R6           | `check/lint`（项目源码）+ `check/output-lint`（产物）                                                                           | 已存在   |
| R6                | `check/output-lint`（oxlint correctness 差分预算）+ CLI `audit.clean.lint`                                                      | 已存在   |
| R1 / R3 / R4 / R5 | `validate/restore`（fixtures + 语料，`restoreProgram` 闭环境等价）                                                              | 已存在   |
| R2 / R4           | `validate/rebuild`（40 对抗 + 差分，契约/幂等/确定性）                                                                          | 已存在   |
| R2                | `validate/formal`（z3：L1a/L1b/L2a/L2b/L3）                                                                                     | 已存在   |
| R3 / R4 / R5      | `tests/restore/{restore,equivalence,closed-runtime,fingerprint}.test.js`                                                        | 已存在   |
| R2 / R4           | `tests/restore/{adversarial,formal,property}.test.js`                                                                           | 已存在   |
| R1 / R2 / R4      | `tests/rebuild/{adversarial,formal,property,semantics}.test.js`                                                                 | 已存在   |
| R3 / R5 / R7      | `tests/restore/bundle.test.js`、`tests/restore/cli.test.js`                                                                     | 已存在   |
| R8 / S1–S8        | `tests/acceptance/clean.test.js`（Given/When/Then 套件）                                                                        | 已存在   |
| R3                | `tests/restore/clean.test.js`（clean 强制策略）                                                                                 | 已存在   |
| R7 / 全链路       | `confirm`：`payload-integrity`、`chain-integrity`、`artifact-binding`                                                           | 已存在   |
| R8 / 全链路       | `accept`：`requirements.traceability` + `clean.output-lint` / `clean.acceptance` / `clean.equivalence` 3 条显式 clean criterion | 已存在   |
| 全部              | 六阶段：`pnpm vv:detect → vv:test → vv:verify → vv:evaluate → vv:confirm → vv:accept`                                           | 已存在   |

落地要求：

1. `check/output-lint` 必须注册到 `tests/vv/config.json` 的 `check.lanes`，并在
   `stages/confirm.js` 的 `REQUIREMENTS` 与 `stages/accept.js` 的 criterion 中
   增加对应条目（新增如 `CLEAN-SEM-1` / `CLEAN-OUT-1` / `CLEAN-DET-1`）；
2. `tests/acceptance/` 的每个场景必须映射到 §5 的 S1–S8 与 §4 的 R 编号；
3. 新增测试必须同时构造"通过"和"应失败"的用例，证明 lane 真的会失败；
4. `validate/restore` 的模块/sandbox/decodeStrings case 必须保持显式 `skip` 并
   记录原因，不能被算作通过。

## 7. 明确不保证

以下性质**不在** clean 的证明范围内。它们必须出现在 `audit.limitations` 与
`equivalence.observable` 中，不能被解释为"已证明相同"：

- **超出有界窗口的定时器**：同步执行后，封闭运行时会以虚拟时钟跳到
  `limits.maxTimerHorizonMs`（默认 1000ms）内的每个到期时刻并执行
  `setTimeout` / `setInterval` / `requestAnimationFrame` /
  `requestIdleCallback` 回调；总回调数受 `limits.maxTimerCallbacks`
  （默认 10000）与 `limits.maxTimerDrainRounds`（默认 16）约束，这些 limits
  进入 `configHash`。窗口外、预算外仍未结算的回调（含未到界的 interval）
  会被排空结果与快照标记为 `truncated`，等价判定为 `inconclusive`；窗口内
  已执行回调产生的日志、异常与状态修改参与指纹比较。
- **函数 / accessor 的实际行为**：函数体与闭包内容不参与比较；getter/setter
  的实际返回值是不透明的，只观测调用产生的可见效果。
- **非枚举属性**：快照不覆盖不可枚举状态；隐藏在这些属性里的差异不可见。
- **原型 / 构造器身份**：不比较对象身份、`constructor` 引用或原型链同一性；
  只比较序列化后的结构。
- **数组空洞**：guest 序列化会把 hole 折叠，`[ , 1 ]` 与 `[undefined, 1]`
  不可区分。
- **栈与源码文本**：`Function.prototype.toString()`、栈帧行列号必然改变；
  `source-text-not-preserved` 始终记录，出现 `toString` / `.stack` /
  `captureStackTrace` 时额外记录自省限制。
- **浏览器等价性**：只证明在指定封闭运行时与配置下行为相同；不模拟真实浏览器，
  也不证明对所有检测脚本不可区分。
- **其他已声明限制**：symbol 身份、guest 序列化标签可伪造、非 Error 抛出对象
  只部分观测、环境对象内部状态、日志预览深度截断。

## 8. 失败语义

### 8.1 clean / restore 状态

clean 模式强制 `strict: true`、`verify: true`、`replays >= 2`；下表"clean 结果"
是 `cleanBundle` 的最终形态。`strict=false` 列仅用于说明底层 `restoreProgram`
行为，不是 clean 的可选路径。

| 情况                      | `equivalence.status` | clean（strict 强制）                                               | `restoreProgram(strict=false)`         |
| ------------------------- | -------------------- | ------------------------------------------------------------------ | -------------------------------------- |
| 无候选变化                | `skipped`            | `verified`（`no-change-identity`），输出=input                     | 同左                                   |
| 契约 / 收敛 / 幂等失败    | `skipped`            | `reverted`，输出=input                                             | `unverified`，输出=候选                |
| 行为不同                  | `different`          | `reverted`，输出=input                                             | `unverified`，输出=候选                |
| 重放不稳定                | `unstable`           | `reverted`，输出=input                                             | `unverified`，输出=候选                |
| 观测被截断 / 配置不一致   | `inconclusive`       | `reverted`，输出=input                                             | `unverified`，输出=候选                |
| 运行时报错                | `error`              | `reverted`，输出=input                                             | `unverified`，输出=候选                |
| 调用方请求 `verify:false` | —                    | 抛错或覆盖并记录，**不得**跳过验证                                 | `unverified`（`verification-skipped`） |
| module 且代码变化         | `skipped`            | `reverted`（`module-source-not-executable`）                       | `unverified`，输出=候选                |
| `runtime: "vm"`           | —                    | 抛错                                                               | 抛错                                   |
| 输入无法解析              | `skipped`            | `reverted`，输出=input                                             | `reverted`，输出=input                 |
| output lint 失败（R6）    | 不影响等价判定       | `reverted`，输出=input，`rejection.code="output-lint"`             | 不适用（clean 专属）                   |
| oxlint 不可用（R6）       | 不影响等价判定       | `reverted`，输出=input，`rejection.code="output-lint-unavailable"` | 不适用（clean 专属）                   |

### 8.2 等价状态定义

| 状态           | 含义                                            | 是否可作为 verified 依据            |
| -------------- | ----------------------------------------------- | ----------------------------------- |
| `equivalent`   | 两侧均稳定，指纹相同，且未发生截断 / 配置不一致 | 是（还需契约、lint 通过）           |
| `different`    | 两侧稳定但指纹不同                              | 否                                  |
| `unstable`     | 任一侧多次重放指纹不一致                        | 否                                  |
| `inconclusive` | 截断、状态不可用、配置不一致或无法完整比较      | 否                                  |
| `skipped`      | 无候选变化 / module 不可执行 / 验证被关闭       | 仅 `no-change-identity` 可 verified |
| `error`        | 验证过程抛错                                    | 否                                  |

`inconclusive`、`unstable`、`skipped`（module/verification-disabled）与 `error`
都**不是** `equivalent` 的同义词。审计必须保留原始状态与原因，失败时 `code`
等于输入、`changed === false`、`outputHash === inputHash`。
