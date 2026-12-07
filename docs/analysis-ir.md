# CJ Analysis IR（CJIR）规格：MLIR 形状的混合分析升级

- 状态：**IR-0a / IR-0b / IR-1 / IR-3 已实现并 V&V ACCEPTED**；IR-2 = **FRONTIER**；IR-4 = **NO-GO**。
- 基线：机械升格后的 `src/insights/`；由 `tests/analysis/loc-budget.test.js` 的 25,450 行硬预算约束（2026-12-07 实测 25,306）。
- 相关：`docs/call-op.md`（Cut 0）、`docs/call-ops.md`（Cut 1）、`docs/program-analysis.md`。
- 原则：**采用 MLIR 的契约，不采用 MLIR 的运行时**。任何新增面必须由已证明的 split authority / 不可表达不变量驱动，并在同一 Cut 删除被替代代码。

## 0. 结论摘要

1. 不嵌入 LLVM/MLIR（C++/Python/WASM 绑定），不引入本地依赖；保持纯 ESM、闭环境、只读分析。
2. 引入 **CJIR**：一个 MLIR 形状的、只读的、投影式 IR。Operation / Dialect / Interface / Verifier / Pass / AnalysisManager 按 MLIR 语义建模；v1 **不**实现 SSA、Region、lowering、planner。
3. `js.call` 是第一个 dialect op。CJIR 不是新的分析层：它属于编排与基础设施，`taxonomy.js` 的 10 个 MECE 层不变，`ANALYSIS_IDS` 与公共导出不变。
4. 分四刀：**IR-0**（`js.call` op + verifier，吸收 Cut 1a/1b）→ **IR-1**（ProgramIR + 单一构建上下文）→ **IR-2**（IR verifier + AnalysisManager/PassPipeline）→ **IR-3**（第二个 op/interface，条件触发）。IR-4 为明确的 NO-GO 清单。
5. 每一刀都必须满足：报告逐字节一致、单一权威、`pnpm vv` ACCEPTED、本体 SHACL + ASK 全绿、LOC 门禁（净 ≤ 0，或用户显式批准的预算）。

## 1. 为什么现有抽象不够

### 1.1 测得的 split authority

当前 `src/insights/` 已经在 Cut 0 收敛了“调用形状 / 解析 / 内在效果”的**实现**，但还没有收敛**实例**与**身份**。同一调用事实仍被多个消费者各自推导：

| 问题 | 当前所有者 / 重复点 | 现象 |
| --- | --- | --- |
| call-site 记录 | `references.js#addCall`（`src/insights/references.js:872`） | 产出一份 `ReferenceCall` |
| 被调身份 | `call-shape.js#calleeIdentityOf` / `callSiteOf` | 再次从 AST 推导同一身份 |
| 解析 | `callgraph.js#buildCallGraph` + `call-resolve.js#resolveCall` | callgraph 专用投影 |
| 内在效果 | `call-op.js#intrinsicCallEffects` | 只有效果，没有 op 实例 |
| 污点策略 | `taint-flow.js#evalCall` / `evalReceiver` / `staticName` | 再次匹配 sanitizer/source/receiver |
| 符号观测 | `symbolic-evaluate.js#evaluateCall` | 再次推导 `targetName` |
| 抽象未解析判定 | `abstract-interpretation.js#countCalls`（`:642`） | 再次 `extractReferences`（`:644`），并用 `!bindingKey |  | global:` |
| 第二套绑定表 | `callgraph.js:100-105` 的 standalone fallback | 未传 `referencesById` 时重建 binding table + 抽取 |
| 二次编排 | `index.js:134-143` 的 `taintCallGraph` 组装 | 把 CFG 补到 callgraph 结果上 |

这不是“算法重复”，而是**缺少一个共享的 op 实例**：每层都从 `NodePath` 重新回答“这个调用是什么”。Cut 0 把答案的**实现**统一了，但答案仍未被物化。

### 1.2 现有抽象无法表达的 4 个不变量

以下不是“新功能偏好”，而是当前数据结构无法机器检查的完整性/一致性约束：

1. **调用形状覆盖（coverage）**：程序里每一个 call-like 节点（`CallExpression`、`NewExpression`、`OptionalCallExpression`、`TaggedTemplateExpression`、`ImportExpression`）必须要么成为一个 op，要么带一个显式的排除原因。当前 `tagged-template-not-a-call-record` 只是文档里的 limitation，没有任何中心枚举能证明“没有漏掉新的 call-like 语法”。
2. **op 结构一致性**：`resolution === "direct"` 必须有非空 `targets`；`dynamic` 必须带 dynamic reason 且 `targets` 为空；`effects` 必须排序、去重、至少含 `call`；`sourceOrder` 必须在函数内连续。当前这些由各 resolver/consumer 的局部测试保证，没有一个 `verifyOp` 在构造时统一拒绝。
3. **单一身份**：`nodeId` 是 CFG 内局部 id，`byNode` 是 callgraph 内的 WeakMap，`bindingKey` / `accessPath` 是引用层身份。没有 `opId + sourceSpan + provenance` 让 callgraph、taint、abstract、symbolic、dynamic 指向同一个实例。动态观察目前只能按 `line/column` 回退匹配，歧义时记 `dynamic-branch-ambiguous`。
4. **跨层混合不变量**：`abstract ⊗ symbolic`、`static ⊗ dynamic`、`callgraph ⊗ abstract` 的结论目前是并行结构，在编排层临时比较。没有 IR 时，无法表达“同一条 branch/call 证据必须指向同一个 op，且两层结论必须满足 X”的机器检查。

### 1.3 ATDD 反例种子

在写实现前，以下测试必须先红：

| 反例 | 期望 |
| --- | --- |
| `const o = { m() {} }; o.m();` | callgraph：`method` + target；abstract：`abstractUnresolvedOf(op) === true`；两者来自**同一个** `js.call` op，verifier 接受这一组合 |
| `f?.(x)` | `resolution: "dynamic"`，reason `optional-chaining`，targets 为空；verifier 接受 |
| `tag\`x\`` | 或者成为 `js.tagged_template` op，或者生成 `excluded` 记录 reason `tagged-template-not-a-call-record`；coverage verifier 必须看到它 |
| `f = 1; f()` | reason `non-function-binding`；targets 为空；verifier 接受 |
| `Function.prototype.constructor('1')` | intrinsic effects `["call"]`（不是 meta）；verifier 接受 |
| 手工构造 `{resolution:"direct", targets:[]}` | `verifyOp` 必须返回稳定诊断并让 `complete=false` |

## 2. 范围与非目标

### 2.1 In scope（v1）

- 只读的 `ProgramIR` / `FunctionIR` / `Op` / `Value` / `Dialect` / `Interface` / `Verifier` / `AnalysisManager` / `Pass`。
- 以现有 CFG 基本块为 block，不引入新的控制流结构。
- `js.call` op：`CallExpression | NewExpression | OptionalCallExpression`。
- 投影：`callSiteRecordOf`、`callGraphFieldsOf`、`abstractUnresolvedOf`、`observationTargetOf`。
- 输出：`analyzeProgram` 报告逐字节一致；IR 不进入报告，**不暴露 `--ir`**（2026-12-05 已决定，直到出现第二个消费者）。

### 2.2 明确非目标（Anti-Bloat）

| 非目标 | 原因 |
| --- | --- |
| 嵌入 LLVM/MLIR（C++/Python/WASM） | 纯 ESM、无本地依赖、闭环境；构建/攻击面/可移植性均不可接受 |
| SSA 构造、Region/Block arguments | v1 没有需要 SSA 的消费者；现有 access path / binding key 已表达值身份 |
| lowering / conversion / planner | 不是分析；没有生产消费者；`docs/call-ops.md` 已判定 NO-GO |
| 新的分析层 | IR 是基础设施/编排；`taxonomy.js` 的 10 层不变 |
| AST 修改 / 执行输入 / 创建 VM | 与 `docs/program-analysis.md` 的只读合同冲突 |
| 第二套效果模型 / 解析器 / 等价 oracle | 违反 `goal.md` 第 5 条 |
| registry（在第二个 op/interface 之前） | 一 entry registry 是 shadow surface；Anti-Bloat Law 禁止 |

### 2.3 MLIR 保真矩阵

| MLIR 概念 | CJIR v1 | 说明 |
| --- | --- | --- |
| Operation | `Op` 记录 | `opName` / inputs / attributes / effects / span；深冻结 |
| Dialect | `js` 常量 | 第二个 op 出现前不建 registry |
| Interface | op interfaces | v1：`EffectOpInterface`、`CallOpInterface`；其余按消费者后加 |
| Trait | 有限 flags | 只保留 verifier 需要的布尔属性，不建通用 trait 系统 |
| Verifier | `verifyOp` / `verifyIR` | 稳定 code、确定性排序、fail-closed |
| Pass | 只读 analysis pass | `requires` / `provides` / `run`；禁止 transform |
| AnalysisManager | 有界缓存 | key = `(sourceHash, irVersion, pass, options)`；只读 IR 无失效 |
| SSA Value | `Value`（access path / binding key） | v1 不做 SSA dominance |
| Block / Region | 现有 CFG 基本块 | 不建 Region 树 |
| Lowering / Conversion | NO-GO | 分析引擎不降级 |
| Native MLIR | NO-GO | 见 2.2 |

## 3. 模型

### 3.1 单位层级

```text
ProgramIR
  sourceHash
  dialect: "js"
  functions: FunctionIR[]        # 与 buildProgramCFG().functions 一一对应
  program: FunctionIR            # 主过程
  ops: Op[]                      # 全局 id 0..n-1
  byId / byNodeId / byNode
  coverage: CallLikeCoverage[]   # 每个 call-like 节点一条
  diagnostics: Diagnostic[]
```

`FunctionIR` 复用 `cfg.js` 的 `FunctionCFG`：`nodes`、`edges`、`predecessors`、`successors`、`entry`、`exit`。CJIR 不重建控制流；它把 op 绑定到 `cfgId + nodeId + sourceOrder`。

### 3.2 Value 模型

v1 的 `Value` 不是 SSA 定义，而是**符号身份**：

```text
Value = {
  kind: "binding" | "access-path" | "global" | "this" | "literal" | "unknown",
  key: string | null,           # 例如 "x#bN"、"global:document.cookie"、"this.m"
  display: string,              # 报告/诊断用
}
```

`bindingKey` / `accessPath` 的唯一所有者仍是 `op-symbol.js`；CJIR 只包装，不重算。

### 3.3 Op schema

```text
Op = {
  opName: string,               # "js.call"；后续 "js.tagged_template" 等
  id: number,                   # ProgramIR 内连续
  cfgId: number,
  nodeId: number,               # CFG 局部 id
  sourceOrder: number,          # 函数内 call 记录下标
  span: { start, end, line, column },
  attributes: object,           # 可 JSON 序列化；不得含 AST 节点
  effects: string[],            # 效果格子集，EFFECT_CATEGORIES 顺序
  inputs: Value[],
  operands: Value[],
  results: Value[],
  provenance: string,           # 产生该 op 的唯一模块
  origin: { node, path },       # 非序列化；只供内部消费者
}
```

`js.call` 额外字段（与 `docs/call-ops.md` §2 一致）：

```text
form, calleeKind, computed, optional, optionalMember,
name, patternName, bindingKey, accessPath, receiverPath, property,
keyMayBeObject, argumentPaths, argumentKinds, targetName,
resolution, reason, targets, intrinsicEffects, sourceOrder,
inputs{callee,receiver,key,args}, site
```

### 3.4 Dialect 与 op 集合

v1 只注册一个 dialect、一个 op：

- dialect：`js`
- op：`js.call`

IR-3 才允许第二个 op。**已选定 `js.tagged_template`**（2026-12-05），用于关闭 `tagged-template-not-a-call-record` split；后续候选按真实消费者触发：

| 候选 op | 状态 / 触发条件 | 解决的问题 |
| --- | --- | --- |
| `js.tagged_template` | **已选**（IR-3） | 统一 effects / taint / symbolic / abstract 的 tagged-template 语义；coverage 从 `excluded` 变为 `op` |
| `js.memory` | 出现第二个需要读/写/别名接口的消费者 | 统一 access path 与 mutation 失效 |
| `js.control` | 出现需要结构化分支证据的消费者 | 统一 branch 证据 |

在第二个 op 出现前，`op-registry.js` **不得**进入生产；dialect 是冻结常量，避免 shadow registry。

### 3.5 Interfaces

```text
EffectOpInterface {
  effectsOf(op): string[]                 # 有序、去重、闭合于 EFFECT_CATEGORIES
}

CallOpInterface {
  calleeOf(op): Value
  resolutionOf(op): "direct" | "method" | "iife" | "dynamic" | "unresolved"
  targetsOf(op): Node[]
  argumentPathsOf(op): (string | null)[]
}
```

接口是**查询函数 + verifier 契约**，不是行为继承。消费者通过接口读取 op，不得再从 AST 重推。

### 3.6 覆盖记录

```text
CallLikeCoverage = {
  nodeId: number,
  nodeType: "CallExpression" | "NewExpression" | "OptionalCallExpression"
          | "TaggedTemplateExpression" | "ImportExpression",
  status: "op" | "excluded",
  opName: string | null,
  reason: string | null,        # 排除时必填，稳定 code
}
```

`verifyCoverage` 要求：每个 call-like 节点恰好一条记录；`status:"op"` 必须有对应 op；`status:"excluded"` 必须有稳定 reason。这是 1.2(1) 的机器化。

### 3.7 身份

- `opId`：ProgramIR 内连续整数，按 `functions` 顺序 × `references.calls` 存储顺序分配。
- `span`：来自 `node.loc`；缺省时 verifier 记 `ir/missing-span`。
- `origin`：`{node, path}`，只供内部；不得进入 `attributes` 或报告。
- **不承诺跨轮身份**：Babel 重新 parse 后节点重建，`opId` 只在一次 `analyzeProgram` 内稳定。跨轮稳定身份需要源码映射/持久 ID，属于合同变更，见 frontier F3。

## 4. Verifier

### 4.1 结构诊断

稳定 code 前缀 `ir/`；按 `(opId, code)` 确定性排序。

| code | 条件 |
| --- | --- |
| `ir/op-name` | `opName` 不在当前 dialect 的 op 集合 |
| `ir/form` | `form` 与节点类型不匹配 |
| `ir/callee-kind` | `calleeKind` 非法 |
| `ir/receiver` | 有 `receiverPath` 但无 `calleeKind:"member"`，或反之 |
| `ir/key` | computed 动态键缺少 `keyMayBeObject`/动态标记 |
| `ir/arg-paths` | `argumentPaths.length !== node.arguments.length` |
| `ir/effects` | 空、含 `none` 与其它项、未按 `EFFECT_CATEGORIES` 排序、重复 |
| `ir/resolution` | `resolution` 非法 |
| `ir/targets` | `direct/method/iife` 的 targets 为空，或 `dynamic/unresolved` 的 targets 非空 |
| `ir/reason` | `dynamic/unresolved` 的 reason 缺失或不属于对应集合 |
| `ir/source-order` | 函数内 `sourceOrder` 不连续或重复 |
| `ir/attribute-node` | `attributes` 含 AST 节点 / NodePath |
| `ir/missing-span` | 缺少 `span` |
| `ir/interface` | op 声明实现某接口但缺少接口必需字段 |

### 4.2 语义诊断

| code | 条件 |
| --- | --- |
| `ir/target-not-function` | resolution 的 target 不是函数节点 |
| `ir/target-other-cfg` | target 属于另一个 CFG（跨函数调用时允许，但必须显式标记） |
| `ir/effect-totality` | `effect-model` 能分类的节点没有对应 effects |
| `ir/coverage-missing` | call-like 节点没有 coverage 记录 |
| `ir/coverage-duplicate` | 同一节点多条 coverage |
| `ir/coverage-op-missing` | coverage 指向不存在的 op |
| `ir/coverage-reason` | excluded 记录缺少稳定 reason |

### 4.3 跨 op / 跨层诊断（IR-2）

| code | 条件 |
| --- | --- |
| `ir/callgraph-edge` | callgraph 边与 `js.call` op 的 `resolution/targets` 不一致 |
| `ir/taint-orphan` | taint finding 引用的 call/binding 没有对应 op/Value |
| `ir/branch-evidence` | abstract/symbolic 的 branch 证据指向不存在的 block/op |
| `ir/dynamic-match` | dynamic 观察匹配到多个 op（应显式歧义，不得静默取第一个） |
| `ir/no-transform` | 某个 pass 返回值修改了 IR（只读合同） |

### 4.4 Fail-closed

- `verifyOp`/`verifyIR` **返回诊断，不抛异常**。
- `analyzeProgram` 把诊断并入 `errors`/`limitations`，置 `complete=false`。
- 非法 op **不得静默丢弃**；调用方要么修复，要么带着诊断消费。
- 诊断 code 是稳定字符串；测试锁定排序与 code 集合。

## 5. Pass 与 AnalysisManager

### 5.1 Pass 契约

```text
Pass = {
  name: string,
  requires: string[],     # 需要的分析结果 key
  provides: string[],     # 产出的结果 key
  run(ir, ctx): object,   # 只读；不得修改 ir
}
```

- `runPipeline` 先校验 `requires ⊆ provided`，否则 `ir/pipeline-missing`。
- 只允许 analysis pass；如果 pass 尝试改 IR，`ir/no-transform`。
- 每个 pass 的预算显式声明；超限由 `complete=false` 披露。

### 5.2 AnalysisManager

```text
key = sha256(sourceHash + ":" + irVersion + ":" + passName + ":" + stableOptionsJson)
```

- 只读 IR 没有“修改后失效”；失效仅来自 source/options/irVersion 变化。
- 缓存有界（默认 `maxEntries = 64`，可用预算覆盖）；淘汰顺序确定。
- 缓存命中不得改变报告顺序或内容；只改变耗时。
- 不跨进程持久化，不写磁盘。

### 5.3 与现有编排的关系

IR-1 之前，`index.js` 的 `runFunctionAnalyses` 是唯一编排。IR-2 只有在**删除**以下重复后才允许引入 pipeline：

- `runFunctionAnalyses` 的按层 if/else；
- `runSafely` 的重复错误包装；
- `taintCallGraph` 的二次组装；
- 各层自己的预算归一化。

否则 pipeline 只是新的 shadow surface，NO-GO。

## 6. 混合分析不变量

CJIR 把“混合”从临时比较升级为可验证的不变量：

- **H1（abstract ⊗ symbolic）**：同一条 branch 证据必须指向同一个 `cfgId + nodeId`；`corroborated` / `only` / `disagreement` 由一条记录派生，不维护两份平行结构。
- **H2（static ⊗ dynamic）**：动态观察优先按 `sourceSpan` 匹配 op；同一 span 命中多个 op 记 `ir/dynamic-match`，不得静默取第一个。未观察到的静态 finding 仍只是 `unobservedStatic`，不是反证。
- **H3（callgraph ⊗ abstract）**：`o.m()` 的 `method` / `unresolved` 差异必须由两个接口显式表达（`CallOpInterface.resolution` vs `SymbolOpInterface.unresolved`），并由 verifier 检查；不得再出现“两层各自算一遍”的隐式 split。
- **H4（effect ⊗ taint）**：taint sink 若指向 call，必须引用一个带有 `call`/`env`/`write` 效果的 op；否则 `ir/taint-orphan`。

## 7. 兼容性与公共面

- `analyzeProgram` 的输入、输出字段、顺序、值不变；`analyze-golden.json` 逐字节一致（易变字段按现有规则归一化）。
- `src/index.js` / `src/restore/index.js` 的导出列表不变；`tests/vv/baselines/api.json` 不变。
- `ANALYSIS_IDS` / `ANALYSIS_LAYERS` 不变；IR 属于基础设施，不是第 11 个分析层。
- `taxonomy.test.js` 的 infrastructure 集合增加 IR 模块；每个新模块必须被登记，不得靠 `-` 前缀绕过。
- 默认不改变 CLI；**不暴露 `--ir`**（2026-12-05 已决定）；未来若暴露，必须证明有第二个消费者且报告 parity 不变。

## 8. 预算与节俭门禁

| Cut | 新增 | 删除 | 净 | 门禁 |
| --- | --: | --: | --: | --- |
| IR-0a `buildCallOps` + policies | 145–205 | 80–100 | **+45 ~ +125** | **已批准 +≤120**（2026-12-05） |
| IR-0b verifier | 120–180 | 0–20 | **+120 ~ +180** | 启动时单独确认（未与 IR-0a 合并） |
| IR-1 ProgramIR + 单一上下文 | 80–140 | ≥ 80 | **+≤140** | **已批准 +≤140**（2026-12-05）；能力刀 |
| IR-2 IR verifier + AnalysisManager | 120–180 | ≥ 120 | **≤ 0** | 未达净 ≤ 0 即 BLOCKED |
| IR-3 第二个 op | 60–120 | ≥ 60 | **≤ 0** | 必须有第二个消费者 + 反例 |

任何 Cut 都不得通过降低门禁、删除守卫、压缩到不可读来满足预算。超出即 `BLOCKED`，由用户决定是否批准净正预算。

## 9. 验收门禁

每一刀都要跑：

1. **ATDD**：先写红测试；反例见 §1.3 与各 Cut。
2. **报告 parity**：`tests/analysis/export-surface.test.js` 的 `analyzeProgram` golden 逐字节一致。
3. **确定性 / 幂等**：同一输入两次分析 JSON 一致；同一 IR 两次构建 `opId`/排序一致。
4. **只读**：`JSON.stringify(AST)` 前后一致；无 `node:vm` / `node:fs` / `node:child_process` / `node:worker_threads` / `new Function` / `require(`。
5. **单一权威**：`analyzeProgram` 只创建一次 binding table；`countCalls` 不再 `extractReferences`；`buildCallGraph` 无 standalone fallback（IR-1 后）。
6. **反事实 mutant**：删除 `ir/coverage-missing`、破坏 `resolution/targets` 一致性、让一个 pass 修改 IR，必须打破测试。
7. **本体**：`validate` / `lint` / SHACL `cj-shapes.ttl` / `cj-invariants.sparql` 全部 true；IR-0 起 `OpDefinition` 个体数从 0 变为 1。
8. **全量**：`pnpm vv` ACCEPTED；holdout `--seed 12345 --cff`、sensitivity `--seed 777 --cff` 均 PASS。
9. **性能**：`evaluate` 的 p95 不劣于基线 22.576ms；op 构建线性；无 O(n²)。
10. **LOC**：按 §8 的 Cut 门禁；`loc-budget.test.js` 同步更新上限（只允许随批准的预算调整）。

## 10. 本体增量（按 Cut）

### IR-0（`js.call` 成为第一个生产 op）

- `cj:jsCallOp a cj:OpDefinition`：`opName "js.call"`、`dialectName "js"`、`sourceFile "src/insights/call-op.js"`、`implementsInterface cj:effectOpInterface, cj:callOpInterface`、`hasVerifierRule cj:jsCallVerifier`。
- `cj:effectOpInterface` / `cj:callOpInterface a cj:OpInterface`。
- `cj:jsCallVerifier a cj:VerifierRule`：`verifierCode` 覆盖 §4.1 的 code 集；`sourceFile "src/insights/ir-verify.js"`。
- 替换 INV-10（零 `OpDefinition`）为 INV-13：恰好 1 个 op、2 个 interface、1 个 verifier；`js.call` 同时实现两个 interface；所有 `OpDefinition.sourceFile` 以 `src/insights/` 开头。
- `taxonomy.test.js` 的 infrastructure 集合加入 `ir-op.js` / `ir-verify.js`（若文件拆分）；`cj:analysisModule cj:hasComponent` 同步。

### IR-1（ProgramIR）

- `cj:programIRComponent a cj:AnalysisInfrastructure`；`sourceFile "src/insights/ir.js"`。
- INV：`cj:analysisModule cj:hasComponent` 包含它；`analysisModule` 的 `modulePath` 仍为 `src/insights`；不新增 `AnalysisLayer`。

### IR-2（Pass / AnalysisManager）

- 只有生产代码落地后才加 `cj:AnalysisPass` / `cj:AnalysisManager` 事实。
- INV：每个 pass 有 `name` / `requires` / `provides` / `sourceFile`；不存在 transform pass；diagnostic code 唯一。
- 若 AnalysisManager 仅是内部缓存且无消费者可见契约，**不加本体词汇**（避免词汇先于代码）。

### IR-3（第二个 op）

- 第二个 `cj:OpDefinition`；`cj:opRegistryComponent` 仅在 registry 成为生产代码时成立。
- INV：op/dialect/interface 名称唯一；每个 op 至少 1 个 interface、1 个 verifier；registry 查询确定。

## 11. 回滚

- 每刀独立可回滚；IR 是投影，回滚不改变语义。
- IR-0 回滚到 Cut 0 的 helper 组合；IR-1 回滚后 `index.js` 恢复第二次组装；IR-2 回滚后恢复 `runFunctionAnalyses`。
- 回滚不得删除已暴露真实缺陷的测试；保留测试并记录 refuted hypothesis 到 ledger。

## 12. 已拍板（2026-12-05）

1. **IR-0a：接受 +≤120**。IR-0b 按独立门禁处理，启动时单独确认预算（未与 IR-0a 合并）。
2. **IR-1/IR-2 的“净 ≤ 0”是硬门禁**；测量无法达到时记 `BLOCKED` 并停在已完成 Cut，不降门禁。
3. **第二个 op 首选 `js.tagged_template`**（IR-3），用于关闭已知 split。
4. **不暴露 `--ir`**；CJIR 只作为内部基础设施，直到出现第二个消费者。

## 13. CPG 投影（CPG-1，2026-12-06）

`src/insights/cpg.js` 在 CJIR 之上增加一层**只读投影**：它消费 `ProgramIR`（同一个 binding table / references / ops 流）、每函数 CFG、
调用图与到达定义，产出 `Function` / `CfgNode` / `Binding` / `Definition` / `Use` / `Call` 节点与 `CONTAINS` / `CFG` / `CDG` / `FLOWS_TO` / `REF` / `REACHING_DEF` / `CALL` 边。`cdg.js` 提供 CHK 后支配者与 FOW 控制依赖， `dug.js` 提供 may 定义使用，`cpg-query.js` 是首个消费者（may 切片、 def-use 链、callers / callees），`cpg-verify.js` 校验结构。

边界与 IR 相同：

- CPG 是基础设施 / 编排，不是第 11 个 MECE 层；`ANALYSIS_IDS` 与 `ANALYSIS_LAYERS` 不变；
- 默认 `analyzeProgram` 报告逐字节不变；只有 `cpg: true` / `--cpg` 才附加 `report.cpg`，预算在 `CPG_BUDGETS`（不在 `DEFAULT_BUDGETS`）中；
- 只读、确定、有界、fail-closed；不执行输入、不修改 AST、不引入图数据库或
  本地依赖；
- 详细 schema、CDG / DUG 语义与 Joern 对应见 [`cpg.md`](cpg.md)。

## 14. 洞察引擎投影（INSIGHT-1，2026-12-06）

`src/insights/insight.js` 在 CJIR / CPG / 10 个分析层之上增加**洞察编排**，不新增 MECE 分析层：

- 一次 `runAnalysis()` 复用 CFG / IR / 分层原始结果；
- `cfa.js` 计算支配、自然循环、SCC、可归约性与调用可达性；
- `constraints.js` 把符号路径、抽象值与类型事实写成有界约束系统；
- `type-system.js` 推断绑定级抽象类型与函数效果，并诊断不可调用调用；
- `probe-plan.js` 生成探针、确定性模糊测试语料、concolic 种子与路径预言；
- `insight.js` 把 findings / CFA / 类型 / 约束 / CPG 诊断合并成带证据、解释、
  置信度与 verdict 的洞察，并输出总体 `judgement`。

边界与 IR 相同：只读、确定、有界、fail-closed；不执行输入、不插桩、不引入 MLIR 运行时 / 图数据库 / 本地依赖；`ANALYSIS_IDS` 与 `ANALYSIS_LAYERS` 不变。
完整契约见 [`insight-engine.md`](insight-engine.md)。
