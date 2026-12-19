# 无副作用 Bundle 彻底重建

**结论：`rebuildBundle()` 只有在工具不执行输入、候选保持可观察效果、并通过固定点与验收门禁时才可交付；“代码更短”本身不是正确性证据。**

```text
交付目标：证明重建不引入、不丢失、不重排、不重复任何可观测效果；工具本身不执行输入
│
├── 1. 两条不变量  I1 变换无副作用（效果轨迹相同）；I2 工具无副作用（不执行、无 IO、确定性、幂等）
├── 2. 四层证据    MECE 效果分类 → 守卫谓词 → z3 定律 → 差分执行
└── 3. 拒绝边界    所有“没做”的决策进入 audit.refusals，proofs 记录定律，不静默跳过
```

阅读顺序：先区分工具副作用与变换副作用，再看守卫 / 证明 / 差分执行的证据链，最后按 pass 检查拒绝边界。

`packages/restore/src` 实现 `rebuildBundle()`：对整份 bundle 做**固定点重建**，
并在结构删除时用 MECE 效果分类、守卫谓词、形式化证明与差分执行四层证据保证 **不引入、不丢失、不重排、不重复**任何可观测效果。

它回答的问题不是“输出看起来更像源码”，而是：

> 这次重建是否可以被证明没有副作用？

## 1. 两个“无副作用”定义

| 不变量 | 含义 | 证据 |
| --- | --- | --- |
| **I1 变换无副作用** | 输出与输入在相同环境下具有相同效果轨迹：求值顺序、次数、异常、绑定、模块链接、异步顺序都不变 | 守卫谓词 + z3 定律 + 差分指纹 |
| **I2 工具无副作用** | `rebuildBundle()` 不执行输入、不做 IO、不修改全局 / 模块状态、确定性、幂等 | 单元测试 + V&V `validate/rebuild` |

两条不变量缺一不可：只保证 I1 的工具仍可能在分析阶段执行恶意样本；只保证 I2 的
工具则可能输出语义不同的代码。

## 2. MECE 效果分类

分区口径是“效果被观察到的机制”；每个节点命中多个机制时，报告取严重度最高者
（保守），完整命中集合保留在 `classifyExpressionEffects()` 中。类别、定义与严重度顺序以 `packages/analysis/src/effect-model.ts` 的 `classifyExpressionEffects()`（类别表为 `packages/analysis/src/eff.ts` 的 `EFFECT_CATEGORIES`）为准。各类别对应的重建策略：`none` 可在函数体内删除；`read` / `call` / `env` / `write` / `async` 永不删除 / 重排（`env` 与 `call` 同等保护）；`bind` 仅删除函数内零引用绑定；`module` 由结构契约逐项比对；`control` 只折叠常量分支；`meta` 出现即关闭全部结构变换。

## 3. 重建变换（全部位于 `packages/restore/src`）

| 变换 | 实现 | 守卫 | 证明 |
| --- | --- | --- | --- |
| 纯语句删除 | `packages/restore/src/transformer/statement/pure-statements.ts` | `no-observable-effect`：表达式必须 `isPureExpression`；只在函数体内；批量保留 directive 前缀 | `audit.proofs[].laws` 的 L1a / L1b |
| 常量死分支折叠 | `packages/restore/src/transformer/statement/dead-branches.ts` | `constant-test-no-hoisting`：test 可静态求值；被删分支不含 `var` / 函数声明；选中分支不以字符串开头 | `audit.proofs[].laws` 的 L2a / L2b |
| 死绑定删除 | `packages/restore/src/transformer/declaration/dead-bindings.ts` | `unreferenced-binding-pure-init`：零引用、零写入 / 重复声明、初始化器纯、仅函数作用域、函数声明必须在函数体直属层；删除整条声明不得把后续字符串提升为 directive | `audit.proofs[].laws` 的 L3 |
| 固定点迭代 | `packages/restore/src/rebuild.ts` | 振荡 / `maxRounds` 未收敛即回退 | 确定性 + 幂等性 |
| 静态契约 | `packages/restore/src/model/contract.ts`（目标解析辅助在 `packages/restore/src/model/contract-targets.ts`） | directives / moduleLinkage / programBindings 哈希相等 | 结构不变量 |
| 既有去混淆 pass | `packages/restore/src/transformer/` | 各 pass 自带安全边界 | 单元 + 差分 |

所有“没做”的决策都会进入 `audit.refusals`（具体 code 见各结构 pass 的 `refuse(...)` 调用），不会静默跳过。`audit.proofs` 的条目与定律标签由 `packages/restore/src/rebuild.ts` 的 `buildProofs()` 生成。

`packages/restore/src/model/contract-targets.ts` 集中了绑定赋值、全局对象 / 成员目标、CJS 导出目标、静态成员名与 `Object` / `Reflect` 接收者识别；`contract.ts` 对全局目标的 `defineProperty` / `assign` / `set` / `__defineGetter__` 等写入标记 `hostObserved` 引用，避免把宿主可观察全局误判为可删除内部绑定。

rebuild 的开关与默认值以 `packages/restore/src/rebuild.ts` 的 `DEFAULT_TRANSFORMS` 为准，可选 pass 的顺序以同文件 `REBUILD_PASSES` 为准。`transformOptions()` 把注册 pass 插到 `buildPlugins()` 的 directive 保护 pass 之前，并校验基础 pass 列表仍以保护 pass 结束。

两条跨 pass 约束决定了守卫的形状：声明合并 pass 会把 `var` 声明**下移**到赋值点，被删分支的提升绑定仍可能作为分支根节点存在，所以死分支折叠必须先检查分支根节点本身、再遍历后代（`hoisted-binding-in-branch`）；`var { x } = { get x() { ... } }` 的对象字面量本身是纯创建，但解构会触发 getter，守卫必须显式拒绝非 `Identifier` 的声明目标（`destructuring-declaration`）。

## 4. 算法

```
parse(input)
  ├─ buildContract / summarizeEffects / collectLimitations
  ├─ repeat → full deobfuscation passes + structural passes
  │    until Object.is(output, input) (fixed point) or cycle / maxRounds
  ├─ parse(output); checkContract(input, output)
  ├─ idempotent := converged  (确定性 pass 组下，固定点 ⇒ 幂等；不再重复跑一整轮)
  └─ verified ⇔ contract.ok ∧ converged
       ├─ true  → return output
       └─ false → return input  (fail-closed)
```

- **不执行输入**：没有任何 `vm` / QuickJS / `new Function` 调用路径；`sandbox` / `dynamicEval` 选项直接抛错，指向 `deobfuscate()` / `restoreProgram()`；
- **共享固定点驱动**：`packages/core/src/shared/fixpoint.ts` 以生成后的代码字符串为状态，
  先判 `Object.is(previous, current)`（收敛，区分 `+0` / `-0` 且 `NaN` 自反），再判非相邻重复（振荡）；振荡返回
  重复前的状态，`maxRounds` 返回最后一次输出。`rebuild` 把非收敛映射为 `not-converged` 并 fail-closed 回退；
- **统一预算与停止原因**：轮次预算集中在 `packages/core/src/shared/budgets.ts`，`stopReason` 统一为 `converged | cycle | max-rounds`。`deobfuscate()` 是 best-effort，返回最后状态并报告 `stopReason`；`rebuild` 是 fail-closed，看到 `not-converged` 就回退——差异是调用策略，终止语义本身只有一套；
- **strict（默认）**：失败时原样返回输入；`strict: false` 才返回带 `status: "unverified"` 的输出，供人工审阅。

## 5. 形式化证明（z3）

`packages/verification/src/rebuild/formal.test.ts` 证明的是**守卫 → 轨迹不变**这一层抽象不变量，
而不是整个 JavaScript 的程序等价（不可判定）：

| 定律 | 命题 | 结果 |
| --- | --- | --- |
| L1a 顺序 | 删除无效果单元后，存活有效单元的过滤索引严格递增 | `unsat` |
| L1b 次数 | 守卫 `removed ⇒ ¬effect` 下，有效单元执行次数不变 | `unsat` |
| L2a 分支-真 | `trace(if) = ite(test, traceA, traceB) ∧ test ⇒ trace(if) = traceA` | `unsat` |
| L2b 分支-假 | 同上，`¬test ⇒ trace(if) = traceB` | `unsat` |
| L3 读闭包 | `env' = Store(env, declared, v) ∧ read ≠ declared ⇒ Select(env',read) = Select(env,read)` | `unsat` |

定律标签（L1a–L3）是 `audit.proofs[].laws` 的取值，由 `packages/restore/src/rebuild.ts` 的 `buildProofs()` 发出；`packages/verification/src/rebuild/formal.test.ts` 的用例名不带这些标签，对应关系是：纯语句删除 ↔ L1a / L1b，死分支折叠 ↔ L2a / L2b，死绑定删除 ↔ L3。

实现与 JS 语义的差距由对抗测试与差分测试覆盖；二者互补。

## 6. 对抗矩阵

`packages/verification/src/rebuild/fixtures.ts` 按类别给出“朴素实现会破坏语义”的样本，并在 `packages/verification/src/rebuild/adversarial.test.ts` 中逐项执行：

- `read`：getter、Proxy、TDZ 下的 `typeof`；
- `call`：短路丢弃的调用、可选链；
- `write`：赋值、自增、`delete`；
- `control`：`throw` / `finally`、带标签 `continue`；
- `bind`：不可达 `var` 提升、Annex B 块级函数、重复函数声明；
- `module`：import / export 说明符结构；
- `async`：`await` / `yield`；
- `env`：`Math.random` / `setTimeout`；
- `meta`：直接 `eval`、`with`、`Function.prototype.toString`；
- directive：括号 prologue 与 `"use strict"` 的先后关系；
- completion：脚顶层值语句不得删除；声明合并也不得把完成值位置（含后续
  空完成值声明 / 空语句）上的赋值并入 `var` 声明。

每个样本都同时要求差分指纹一致（完成值 + 异常 + console 输出 + 超时）。

## 7. 性质测试

`packages/verification/src/rebuild/property.test.ts` 用 fast-check 生成语句序列，断言：

1. 输出可解析；
2. 输入 / 输出差分指纹一致；
3. 重建幂等（`rebuild(rebuild(x)) === rebuild(x)`）；
4. 重复调用确定性；
5. 每条声明的变换都带有守卫与通过状态。

此外，同一套测试直接复用 `packages/verification/src/vv/test-lanes/generators.ts` 生成随机程序做差分。

## 8. 审计产物

审计产物的字段以 `packages/restore/src/rebuild.ts` 返回的 `audit` 对象为准；与证明义务直接相关的 `proofs` 条目形如：

```json
"proofs": [
  {
    "id": "pure-statement-removal",
    "guard": "no-observable-effect",
    "effect": "none",
    "laws": ["L1a-effect-order", "L1b-effect-count"],
    "status": "pass",
    "count": 0
  }
]
```

`effects.program` 是顶层单元分类；`effects.atoms` 是整棵 AST 的静态效果清单
（包含不会执行的分支），用于评估而非等价性判定。

### 可选分析摘要

`rebuildBundle(code, { analysis: true })` 会在审计中增加 `analysis` 字段，
内容来自 [程序分析引擎](program-analysis.md) 的压缩摘要（数据流、抽象解释、
符号执行、污点、调用图的计数与 `complete` / `limitations`）。该字段：

- **默认关闭**，因此既有输出哈希与检测基线不变；
- 只增加证据，不改变任何 pass 的删除条件；
- 分析失败时记录 `analysis.error` 并令摘要 `complete=false`，重建结论
  仍由原有契约 / 收敛 / 幂等判定。

### 试验性标量传播

`rebuildBundle(code, { transforms: { scalarPropagation: true } })` 会在 dispatcher 还原与局部直线传播之后、结构删除之前运行事实驱动的标量传播
（见 [程序分析引擎](program-analysis.md)）。它默认关闭，因此既有输出与
检测基线不变；开启后：

- `audit.transforms` 增加标量传播的候选 / 替换计数与快照统计；关闭时保持原有形状；
- 只替换被当前快照证明为单一常量的读取点；TDZ、异值汇合、闭包写、
  有符号零 / `NaN` 与矛盾事实全部拒绝，拒绝原因写入 `refusals`；
- 提交按源码位置稳定排序，重叠候选留给下一轮固定点；改写后推进快照
  版本，旧事实以 `stale-snapshot` 拒绝；
- 非收敛、契约失败与 lint 失败沿用既有 fail-closed 回退，返回原始输入。

## 9. 明确不保证的事情

1. **源码文本自省**：任何重建都会改变 `Function.prototype.toString()` / 栈帧
   行列号；`source-text-not-preserved` 始终出现在审计中。出现 `toString` / `.stack` / `captureStackTrace` 时额外记录 `source-text-introspection` / `stack-trace-introspection`，但不承诺逐字节一致。
2. **动态作用域**：直接 `eval` / `with` 出现时关闭全部结构变换；间接 `Function("...")` 只能看到全局，不影响局部绑定，但仍可能观察源码文本。
3. **浏览器等价性**：未执行输入，也不模拟浏览器；`env` 类调用只是被保留，
   不证明其在真实宿主中的行为。
4. **未实现的优化**：不做重命名、不做语句重排、不做跨函数内联以外的全局
   调度；这些都会扩大证明义务。
5. **有限证明**：z3 证明覆盖摘要中的抽象定律；具体实现由对抗 / 差分 / 性质
   测试覆盖，不构成端到端形式化验证。

## 10. 复现

```bash
pnpm cj -- input.js --rebuild --audit audit.json -o output.js
pnpm rebuild input.js --audit audit.json -o output.js
pnpm vitest run packages/verification/src/rebuild
pnpm vv                     # validate/rebuild 进入证据链
```
