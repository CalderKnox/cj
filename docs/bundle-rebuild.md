# 无副作用 Bundle 彻底重建

`src/restore/` 实现 `rebuildBundle()`：对整份 bundle 做**固定点重建**，
并在结构删除时用 MECE 效果分类、守卫谓词、形式化证明与差分执行四层证据保证
**不引入、不丢失、不重排、不重复**任何可观测效果。

它回答的问题不是“输出看起来更像源码”，而是：

> 这次重建是否可以被证明没有副作用？

## 1. 两个“无副作用”定义

| 不变量              | 含义                                                                                         | 证据                              |
| ------------------- | -------------------------------------------------------------------------------------------- | --------------------------------- |
| **I1 变换无副作用** | 输出与输入在相同环境下具有相同效果轨迹：求值顺序、次数、异常、绑定、模块链接、异步顺序都不变 | 守卫谓词 + z3 定律 + 差分指纹     |
| **I2 工具无副作用** | `rebuildBundle()` 不执行输入、不做 IO、不修改全局 / 模块状态、确定性、幂等                   | 单元测试 + V&V `validate/rebuild` |

两条不变量缺一不可：只保证 I1 的工具仍可能在分析阶段执行恶意样本；只保证 I2 的
工具则可能输出语义不同的代码。

## 2. MECE 效果分类

分区口径是“效果被观察到的机制”；每个节点命中多个机制时，报告取严重度最高者
（保守），完整命中集合保留在 `classifyExpressionEffects()` 中。

| 类别      | 定义                            | 典型节点                                               | 重建策略               |
| --------- | ------------------------------- | ------------------------------------------------------ | ---------------------- |
| `none`    | 求值无效果且不抛异常            | 字面量、常量运算、函数 / 箭头创建、纯数组 / 对象字面量 | 函数体内可删除         |
| `read`    | 可能抛异常或触发 getter / Proxy | 标识符读、成员读、`this`                               | 永不删除 / 重排        |
| `bind`    | 绑定、提升、全局属性创建        | `var` / `let` / 函数 / 类声明                          | 仅删除函数内零引用绑定 |
| `module`  | 模块链接、实时绑定              | `import` / `export`                                    | 结构契约逐项比对       |
| `call`    | 调用用户代码                    | `f()`、`new C()`、tagged template、迭代                | 永不删除 / 重排        |
| `env`     | 调用宿主环境                    | `Math.random`、`setTimeout`、`console.*`               | 与 `call` 同等保护     |
| `write`   | 修改可达状态                    | 赋值、自增、`delete`                                   | 永不删除 / 重排        |
| `async`   | 调度 / 微任务顺序               | `await`、`yield`、`import()`                           | 永不删除 / 重排        |
| `control` | 非局部控制流                    | `throw` / `return` / 循环 / `switch` / `try`           | 只折叠常量分支         |
| `meta`    | 语言元层观察或动态作用域        | `eval`、`with`、`Function`、未知节点                   | 出现即关闭全部结构变换 |

严重度顺序（数组顺序）：`none < read < bind < module < call < env < write < async < control < meta`。

## 3. 重建变换（全部位于 `src/restore/`）

| 变换            | 实现                                       | 守卫                                                                                                              | 证明                     |
| --------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- | ------------------------ |
| 纯语句删除      | `transformer/statement/pure-statements.js` | `no-observable-effect`：表达式必须 `isPureExpression`；只在函数体内；批量保留 directive 前缀                      | L1 效果子序列 / 次数不变 |
| 常量死分支折叠  | `transformer/statement/dead-branches.js`   | `constant-test-no-hoisting`：test 可静态求值；被删分支不含 `var` / 函数声明；选中分支不以字符串开头               | L2 分支选择律            |
| 死绑定删除      | `transformer/declaration/dead-bindings.js` | `unreferenced-binding-pure-init`：零引用、零写入 / 重复声明、初始化器纯、仅函数作用域、函数声明必须在函数体直属层 | L3 读环境不变            |
| 固定点迭代      | `rebuild.js`                               | 振荡 / `maxRounds` 未收敛即回退                                                                                   | 确定性 + 幂等性          |
| 静态契约        | `model/contract.js`                        | directives / moduleLinkage / programBindings 哈希相等                                                             | 结构不变量               |
| 既有去混淆 pass | `src/restore/**`                           | 各 pass 自带安全边界                                                                                              | 单元 + 差分              |

所有“没做”的决策都会进入 `audit.refusals`（如 `direct-eval`、`with-statement`、
`hoisted-binding-in-branch`、`effectful-initializer`），不会静默跳过。

### 3.1 跨 pass 交互（对抗测试发现的真实缺陷）

声明合并 pass 会把 `var` 声明**下移**到赋值点，以保持求值顺序：

```js
var a;
if (false) a = 1;
// merge pass →
if (false) var a = 1;
```

此时 `var a` 的提升绑定仍然存在（`var` 声明在静态上提升）。如果死分支折叠只
扫描分支的**后代**节点，就会漏掉作为分支根节点的 `VariableDeclaration`，从而
删除分支并连带删除提升绑定，使后续 `a` 从 `undefined` 变成 `ReferenceError`。

对 `tests/vv/test-lanes/generators.js` 生成的 2400 个随机程序做差分压力测试时，
这一缺陷被稳定复现。修复方式是 `isBranchRemovable()` 先检查分支根节点本身，
再遍历后代；同时 `tests/rebuild/fixtures.js` 增加
`bind/merged-declaration-in-dead-branch` 回归样本。

另一个同类缺陷是**解构声明**：`var { x } = { get x() { ... } }` 的对象字面量
本身是纯创建，但解构会触发 getter；守卫必须显式拒绝非 `Identifier` 的声明
目标（`destructuring-declaration`）。

## 4. 算法

```
parse(input)
  ├─ buildContract / summarizeEffects / collectLimitations
  ├─ repeat → full deobfuscation passes + structural passes
  │    until output === input (fixed point) or cycle / maxRounds
  ├─ parse(output); checkContract(input, output)
  ├─ idempotent := oneMorePass(output) === output
  └─ verified ⇔ contract.ok ∧ converged ∧ idempotent
       ├─ true  → return output
       └─ false → return input  (fail-closed)
```

- **不执行输入**：没有任何 `vm` / QuickJS / `new Function` 调用路径；
- **不接受语义改变选项**：`decodeStrings` / `sandbox` 直接抛错，指向 `deobfuscate()`；
- **strict（默认）**：失败时原样返回输入；`strict: false` 才返回带
  `status: "unverified"` 的输出，供人工审阅。

## 5. 形式化证明（z3）

`tests/rebuild/formal.test.js` 证明的是**守卫 → 轨迹不变**这一层抽象不变量，
而不是整个 JavaScript 的程序等价（不可判定）：

| 定律        | 命题                                                                                      | 结果    |
| ----------- | ----------------------------------------------------------------------------------------- | ------- |
| L1a 顺序    | 删除无效果单元后，存活有效单元的过滤索引严格递增                                          | `unsat` |
| L1b 次数    | 守卫 `removed ⇒ ¬effect` 下，有效单元执行次数不变                                         | `unsat` |
| L2a 分支-真 | `trace(if) = ite(test, traceA, traceB) ∧ test ⇒ trace(if) = traceA`                       | `unsat` |
| L2b 分支-假 | 同上，`¬test ⇒ trace(if) = traceB`                                                        | `unsat` |
| L3 读闭包   | `env' = Store(env, declared, v) ∧ read ≠ declared ⇒ Select(env',read) = Select(env,read)` | `unsat` |

实现与 JS 语义的差距由对抗测试与差分测试覆盖；二者互补。

## 6. 对抗矩阵

`tests/rebuild/fixtures.js` 按类别给出“朴素实现会破坏语义”的样本，并在
`tests/rebuild/adversarial.test.js` 中逐项执行：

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

`tests/rebuild/property.test.js` 用 fast-check 生成语句序列，断言：

1. 输出可解析；
2. 输入 / 输出差分指纹一致；
3. 重建幂等（`rebuild(rebuild(x)) === rebuild(x)`）；
4. 重复调用确定性；
5. 每条声明的变换都带有守卫与通过状态。

此外，同一套测试直接复用 `tests/vv/test-lanes/generators.js` 生成 250 个
随机程序做差分；开发期还用 4 个 seed × 600 = 2400 个程序做过压力验证，
零 mismatch。这一步正是发现 §3.1 跨 pass 缺陷的来源。

## 8. 审计产物

```json
{
  "schemaVersion": 1,
  "engine": "cj-rebuild",
  "status": "verified",
  "inputHash": "<sha256>",
  "outputHash": "<sha256>",
  "rounds": 2,
  "converged": true,
  "idempotent": true,
  "transforms": {
    "pureStatementRemoval": 0,
    "deadBranchFold": 0,
    "deadBindingRemoval": 0
  },
  "refusals": [{ "code": "program-scope", "category": "bind", "reason": "..." }],
  "proofs": [
    {
      "id": "pure-statement-removal",
      "guard": "no-observable-effect",
      "effect": "none",
      "status": "pass",
      "count": 0
    }
  ],
  "contract": {
    "parse": "pass",
    "directives": "pass",
    "moduleLinkage": "pass",
    "programBindings": "pass"
  },
  "effects": { "program": [], "counts": {}, "atoms": {} },
  "limitations": ["source-text-introspection", "source-text-not-preserved"],
  "guarantees": ["effect-trace-preservation", "..."]
}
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

## 9. 明确不保证的事情

1. **源码文本自省**：任何重建都会改变 `Function.prototype.toString()` / 栈帧
   行列号；`source-text-not-preserved` 始终出现在审计中。出现 `toString` /
   `.stack` / `captureStackTrace` 时额外记录 `source-text-introspection` /
   `stack-trace-introspection`，但不承诺逐字节一致。
2. **动态作用域**：直接 `eval` / `with` 出现时关闭全部结构变换；间接
   `Function("...")` 只能看到全局，不影响局部绑定，但仍可能观察源码文本。
3. **浏览器等价性**：未执行输入，也不模拟浏览器；`env` 类调用只是被保留，
   不证明其在真实宿主中的行为。
4. **未实现的优化**：不做重命名、不做语句重排、不做跨函数内联以外的全局
   调度；这些都会扩大证明义务。
5. **有限证明**：z3 证明覆盖摘要中的抽象定律；具体实现由对抗 / 差分 / 性质
   测试覆盖，不构成端到端形式化验证。

## 10. 复现

```bash
node src/cli.js input.js --rebuild --audit audit.json -o output.js
pnpm rebuild input.js --audit audit.json -o output.js
pnpm vitest run tests/rebuild
pnpm vv                     # validate/rebuild 进入证据链
```
