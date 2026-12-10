# CJ Analysis IR（CJIR）规格

- 状态：**V2-0（单元级）与 V2-1–V2-5 已实现**（冻结往返语料与冷启动成本 lane、骨架、全部核心节点覆盖、op 级 CFG 与条件数据流、op 事实与消费者投影）；`ProgramIR` 版本为 2；存在 Program NodePath 时附带 `ModuleIR`，否则为 `null`，call op 记录是 v2 call-like op 的投影。20 对冷 / 热、p95 ≤ +10% 的发布测量仍留给严格 V&V。v1 的注解合同（12 个诊断码、H1–H4）继续有效，见[附录 A](#附录-av1-现行合同与决策映射)。
- 当前基线：`packages/analysis/src` 由 `packages/verification/src/analysis/loc-budget.test.ts` 的 **35,144** 行硬预算约束；测试注释记录每次增量的原因。下文预算表保留 v2 开发前的估算。
- 相关：[设计](analysis-ir-design.md)、[开发计划](analysis-ir-development-plan.md)、[程序分析](program-analysis.md)、[CPG](cpg.md)。
- 参考：[google/jsir](https://github.com/google/jsir)（Apache-2.0）。
- 原则：**采用 MLIR 的契约，不采用 MLIR 的运行时**。任何新增面必须由已证明的 split authority 或不可表达不变量驱动，并在同一 Cut 删除被替代的代码。

## 0. 结论摘要

1. CJIR v2 是与 Babel AST 近似一一对应的结构化 IR：每个节点（按角色）一个 op，直线代码是后序遍历，表达式的值是 SSA 结果，控制流用 Region 表达。
2. v2 可逆：`generate(lift(lower(ast)))` 与 `generate(ast)` 在仓库生成器选项下逐字节一致，是每一刀都成立的不变量。
3. 每个 op 分为结构、trivia、注解三个互不重叠的平面。
4. 数据流分析在每个 op 前后设程序点，支持流敏感与条件分析，遵守现有事实合同。
5. v2 原地替换 v1：位于 `packages/analysis/src` 顶层；消费者经投影迁移；默认报告逐字节不变。
6. 变换 pass 不在本规格内。

## 1. 范围与非目标

### 1.1 范围内

- 只读的 `ModuleIR` / `Op` / `Block` / `Region` / `Value` 模型与 op 表。
- AST → IR 的 lowering、IR → AST 的 lifting，以及往返不变量。
- 节点覆盖记录与透传 op。
- Verifier、确定性文本打印。
- op 级 CFG 与流敏感、条件数据流引擎。
- 既有消费者（`packages/restore/src/transformer/analysis/facts.ts`、callgraph、CPG）经投影迁移。

### 1.2 非目标

| 非目标 | 原因 |
| --- | --- |
| 变换 pass、Pattern Rewrite、PassManager、planner | 另立规格；本规格只保证 IR 不妨碍它 |
| 嵌入 LLVM / MLIR 运行时、TableGen、Bazel | 纯 ESM、无本地依赖、无构建步骤 |
| 修改 AST、执行输入、创建 VM | 与 `docs/program-analysis.md` 的只读合同冲突；lift 返回新节点 |
| 第二套效果模型、解析器、求值器或等价 oracle | 单一权威不变 |
| 新的分析层 | IR 是基础设施；`packages/analysis/src/taxonomy.ts` 的 MECE 层不变 |
| 变量 SSA、phi、block arguments | 见设计 §5 |
| 替换语句级 `packages/analysis/src/cfg.ts` | FRONTIER（设计 §9） |
| IR 内置动态求值 | `packages/analysis/src**` 不得导入 `engine/` |
| 公开 API 或 CLI 变化，包括 `--ir` | v1 决定延续：出现第二个消费者前不暴露 |
| 跨轮稳定身份 | FRONTIER：op 身份只在一次快照内稳定 |

## 2. 术语

| 术语 | 含义 |
| --- | --- |
| 快照 | 一次 `parse` 得到的 AST，由 `sourceHash` 与 `astVersion` 标识 |
| 角色 | 同一节点类型在不同字段位置上的语法角色，例如 `Identifier` 作为读取值与作为赋值目标 |
| 引用 op | `LayoutRole` 为 `ref` 的 op（名称以 `_ref` 结尾，集合见 `packages/analysis/src/ir-ops.ts` 的 `REF_OPS`） |
| 程序点 | 每个 op 的入口与出口 |
| 透传 | 未覆盖的节点被包装为 `jsir.unlowered`，提升时原样返回 |
| 投影 | 从 v2 op 派生 v1 形状记录的只读函数 |

## 3. 规范需求

| ID | 必须满足的行为 |
| --- | --- |
| IR-01 | 每个 op 的结构、trivia、注解三个平面的键集合两两不相交。结构属性可 JSON 序列化且不含 AST 节点；未覆盖节点的 AST 只存在于不可序列化的 `origin`。 |
| IR-02 | 每个 Region 恰好一个 Block。Region 的 kind 由其终结符决定。 |
| IR-03 | Value 单赋值。op id 与 value id 在 `ModuleIR` 内各自连续，按确定性的遍历顺序分配。 |
| IR-04 | 变量是按绑定键索引的符号，不是 SSA。`identifier` / `identifier_ref` op 的 `binding` 属性在 lowering 时由现有 binding table 解析。 |
| IR-10 | 节点到 op 的映射由 op 表驱动。lowering 与 lifting 各只有一个通用遍历器，不包含按节点类型分支的函数。 |
| IR-11 | lowering 是 `节点 + 角色 → op` 的纯函数：不修改输入 AST，不调用 `scope.crawl()`，不发起独立遍历，不先于 `extractReferences` 调用 `keyOf`。 |
| IR-12 | trivia 原样搬运：注释（前导、尾随、内部）、`extra`（含 `parenthesized`、`raw`）、位置、`interpreter`。分析不得读取 trivia。 |
| IR-13 | 往返不变量：对任何输入，`generate(lift(lower(ast)))` 与 `generate(ast)` 字节一致；不一致时必须报告稳定原因码，不得静默。 |
| IR-14 | 引用位置只接受引用 op；赋值目标、更新参数、解构模式中的绑定位置必须是 `_ref` op。 |
| IR-20 | 覆盖不变量：`Object.keys(NODE_FIELDS)` 的每个类型在 `NodeCoverage` 中恰好一条记录，状态为 `lowered` 或 `passthrough`，`passthrough` 必须带族原因。 |
| IR-21 | 透传策略：`jsir.unlowered` 只允许出现在 `passthrough` 类型上；已声明 `lowered` 的类型出现它即为错误。排除族的节点不得计为已覆盖。 |
| IR-22 | Verifier fail-closed：返回诊断而不抛异常；诊断码是稳定字符串；按 `(opId, code)` 确定性排序；非法 op 不得静默丢弃。 |
| IR-30 | 绑定键一致：op 的 `binding` 与同一 AST 节点在引用索引中的 `bindingKey` 相同；`scope.crawl()` 之后重建 IR 得到相同的键。 |
| IR-31 | 处于 `with` 或直接 `eval` 影响范围内的标识符 op 带 `scope: "dynamic"`；对其的常量查询返回 `unknown` / `dynamic-scope`。 |
| IR-40 | 条件分析：分支条件被证明为常量时，只沿可行边传播；不可达程序点的状态保持 bottom。 |
| IR-41 | 终止：转移函数单调，值格高度有限。预算耗尽或不收敛时结果为 `unknown`，并带 `budget-exhausted` 或 `not-converged`。 |
| IR-42 | 汇合覆盖所有可行前驱。同一语句内先写后读且汇合不是单一常量时，保留原因码 `same-node-write`。 |
| IR-43 | 分析只读：分析 pass 只写注解平面；运行前后 AST 的 JSON 与 IR 的结构摘要不变。 |
| IR-44 | 数据流事实遵守 `docs/program-analysis.md` 的事实合同：`proven` / `unknown` / `contradicted` 与稳定原因码；`truncated`、`complete: false`、`unknown` 都不是证明。 |
| IR-50 | 默认 `analyzeProgram` 报告逐字节一致；`packages/cj/src/index.ts` 与 `packages/cj/src/cli.ts` 的导出及 arity 不变；不暴露 `--ir`。`report.cpg` 中的 `opName` 词汇保持 `js.call` / `js.tagged_template`。 |
| IR-51 | 确定性：同一输入两次构建得到相同的打印文本、id 与事实 JSON；缓存命中只改变耗时。 |
| IR-52 | 导入边界：`packages/analysis/src**` 不导入 `node:vm`、`quickjs-wasi`、`engine/`、`restore/`、`packages/restore/src/deobfuscate.ts`、`packages/cj/src/cli.ts`；不构造代码。 |
| IR-60 | 预算：每个 Cut 的净 LOC 不超过已批准的上限；不得借助子目录或非 `.js` / `.ts` 文件绕过统计。 |
| IR-61 | 成本：默认路径 p95 增幅 ≤ 10%，峰值 RSS 增幅 ≤ 15%（20 对冷 / 热测量）。 |
| IR-62 | 本体：事实与源码或测试同批更新；代码落地之前不新增词汇。 |

## 4. 模型

### 4.1 单位层级

```text
ModuleIR
  version: 2
  sourceHash, astVersion             # 快照身份
  root: Op                           # jsir.program
  table                              # 唯一的 binding table（createBindingTable() 只在 ir.js 调用一次）
  ops: Op[]                          # id 0..n-1
  values: Value[]                    # id 0..m-1
  coverage: NodeCoverage[]           # 每个节点类型一条
  diagnostics: Diagnostic[]
```

```text
Op     = { name, id, block, index, operands: Value[], results: Value[],
           regions: {字段名: Region}, attributes, span, trivia, annotations, origin? }
Block  = { region, ops: Op[] }
Region = { parent: Op, field, kind, block }
Value  = { id, def: Op }
```

### 4.2 三个平面

| 平面 | 字段 | 约束 |
| --- | --- | --- |
| 结构 | `name`、`operands`、`results`、`regions`、`attributes`、`span` | `attributes` 可 JSON 序列化、不含 AST 节点；键集合由 op 表声明 |
| trivia | `trivia` | 原节点的其余自有属性；只允许出现排除族节点与声明的原子类型 |
| 注解 | `annotations` | 以分析 id 为键，带快照版本；分析 pass 的唯一写入面 |

op 表为每个 op 声明结构键。verifier 检查 `trivia` 的键与结构键不相交（`ir/trivia-overlap`）。

### 4.3 Region 种类

| kind    | 终结符                                | 用途                     |
| ------- | ------------------------------------- | ------------------------ |
| `stmts` | 无                                    | 语句列表                 |
| `stmt`  | 无                                    | 单条语句                 |
| `expr`  | `jsir.expr_region_end (%e)`           | 求值时机受控的单个表达式 |
| `exprs` | `jsir.exprs_region_end (%e1, %e2, …)` | 表达式列表               |

## 5. Op 集合

单一 dialect `jsir`。命名规则：mnemonic 是 Babel 节点类型的 snake_case，引用角色加 `_ref` 后缀。记法：`op {属性} (操作数) [区域: 种类] → 结果`；`?` 表示可选。

### 5.1 语法族与交付

| 族 | 内容 | 交付 |
| --- | --- | --- |
| F0 | 程序与 directive、语句容器、叶表达式、call-like、标识符与其引用 | V2-1 |
| F1 | 其余表达式、pattern、声明、模块 | V2-2 |
| F2 | 控制流 Region、函数、类 | V2-2 |
| 排除 | JSX（15）、TypeScript（79）、Flow（57）、实验性（10） | 永久透传 |

### 5.2 容器与语句

```text
jsir.program {source_type} [body: stmts, directives: stmts]
jsir.directive (%value)
jsir.block_statement [body: stmts, directives: stmts]
jsir.expression_statement (%expression)
jsir.empty_statement
jsir.debugger_statement
jsir.with_statement (%object) [body: stmt]
jsir.return_statement (%argument?)
jsir.labeled_statement (%label) [body: stmt]
jsir.break_statement (%label?)
jsir.continue_statement (%label?)
jsir.if_statement (%test) [consequent: stmt, alternate?: stmt]
jsir.switch_statement (%discriminant) [cases: stmts]
jsir.switch_case [test?: expr, consequent: stmts]
jsir.throw_statement (%argument)
jsir.catch_clause (%param?) [body: stmt]
jsir.try_statement [block: stmt, handler?: stmt, finalizer?: stmt]
jsir.while_statement [test: expr, body: stmt]
jsir.do_while_statement [body: stmt, test: expr]
jsir.for_statement [init_declaration?: stmt | init_expression?: expr, test?: expr, update?: expr, body: stmt]
jsir.for_in_statement  (%left_lval? | [left_declaration: stmt], %right) [body: stmt]
jsir.for_of_statement  (%left_lval? | [left_declaration: stmt], %right) {await} [body: stmt]
```

### 5.3 声明、函数与类

```text
jsir.variable_declaration {kind} [declarations: exprs]
jsir.variable_declarator (%id, %init?) → 值
jsir.function_declaration (%id?) {generator, async} [params: exprs, body: stmt]
jsir.function_expression   (%id?) {generator, async} [params: exprs, body: stmt] → 值
jsir.arrow_function_expression (%id?) {generator, async, expression}
    [params: exprs, body: stmt | expr] → 值
jsir.class_declaration (%super_class?, %id?) [body: stmt]
jsir.class_expression   (%super_class?, %id?) [body: stmt] → 值
jsir.class_body [body: stmts]
jsir.class_method          (%key, %id?) {computed, kind, static, generator, async} [params, body]
jsir.class_private_method  (%key, %id?) {kind, static, computed, generator, async} [params, body]
jsir.class_property            (%key) {computed, static} [value?: expr]
jsir.class_private_property    (%key) {static} [value?: expr]
jsir.static_block [body: stmts]
jsir.private_name (%id) → 值
```

### 5.4 模块

```text
jsir.import_declaration {import_kind?} (%source) [specifiers: stmts, attributes: exprs]
jsir.import_specifier (%local, %imported)
jsir.import_default_specifier (%local)
jsir.import_namespace_specifier (%local)
jsir.import_attribute (%key, %value) → 值
jsir.export_named_declaration {export_kind?} (%source?) [declaration?: stmt, specifiers: stmts, attributes: exprs]
jsir.export_specifier (%local?, %exported)
jsir.export_default_specifier (%exported)
jsir.export_namespace_specifier (%exported)
jsir.export_default_declaration [declaration_statement?: stmt | declaration_expression?: expr]
jsir.export_all_declaration {export_kind?} (%source) [exported?: expr, attributes: exprs]
```

### 5.5 表达式

```text
jsir.identifier {name, binding, scope} → 值
jsir.identifier_ref {name, binding, scope} → 引用
jsir.this_expression → 值          jsir.super → 值
jsir.import_expression (%source, %options?) → 值
jsir.meta_property {meta, property} → 值
jsir.null_literal → 值             jsir.string_literal {value} → 值
jsir.numeric_literal {value} → 值  jsir.boolean_literal {value} → 值
jsir.big_int_literal {value} → 值  jsir.reg_exp_literal {pattern, flags} → 值
jsir.array_expression (%elements…) → 值          jsir.none → 值   # 数组空位
jsir.spread_element (%argument) → 值
jsir.object_expression [properties: exprs] → 值
jsir.object_property      (%key, %value?) {computed, shorthand} → 值
jsir.object_property_ref  (%key, %value)   {computed, shorthand} → 引用
jsir.object_method (%key, %id?) {computed, kind, generator, async} [params, body] → 值
jsir.unary_expression {operator, prefix} (%argument) → 值
jsir.update_expression {operator, prefix} (%argument: 引用) → 值
jsir.binary_expression {operator} (%left, %right) → 值
jsir.assignment_expression {operator} (%left: 引用, %right) → 值
jsir.logical_expression {operator} (%left) [right: expr] → 值
jsir.conditional_expression (%test) [consequent: expr, alternate: expr] → 值
jsir.member_expression (%object, %property) {computed} → 值
jsir.member_expression_ref (%object, %property) {computed} → 引用
jsir.optional_member_expression (%object, %property) {computed} → 值
jsir.call_expression (%callee, %arguments…) → 值
jsir.optional_call_expression (%callee, %arguments…) {optional} → 值
jsir.new_expression (%callee, %arguments…) → 值
jsir.tagged_template_expression (%tag, %quasi) → 值
jsir.sequence_expression (%expressions…) → 值
jsir.template_literal (%quasis…, %expressions…) → 值
jsir.template_element {raw, cooked?, tail} → 值
jsir.parenthesized_expression (%expression) → 值
jsir.parenthesized_expression_ref (%expression) → 引用
jsir.yield_expression (%argument?) {delegate} → 值
jsir.await_expression (%argument) → 值
jsir.array_pattern_ref (%elements…) → 引用
jsir.object_pattern_ref [properties: exprs] → 引用
jsir.rest_element_ref (%argument) → 引用
jsir.assignment_pattern_ref (%left: 引用, %right) → 值
```

### 5.6 辅助 op

```text
jsir.expr_region_end (%value)
jsir.exprs_region_end (%values…)
jsir.directive_literal {value} → 值
jsir.unlowered {node_type, family, reason}                 # origin 保存 AST 节点；中间阶段专用
```

### 5.7 与 google/jsir op 集的对应

| 差异 | JSIR | CJIR v2 | 原因 |
| --- | --- | --- | --- |
| dialect | `jsir.*` + `jshir.*` | 单一 `jsir.*` | 设计 §5 |
| 非计算键 | `literal_property` / `literal_key` 属性 | 键本身是 op（`identifier`、字符串 / 数值字面量、`private_name`） | 节点↔op 规则保持机械，lowering / lifting 才能单表驱动 |
| 动态导入 | `jsir.import` | `jsir.import_expression` | 与 Babel 8 节点类型一致 |
| 模块说明符 | 属性数组 | Region 中的 op | 同上 |
| 模板元素 | `template_element` + `template_element_value` | 单个 `template_element {value, tail}` | Babel 的 `value` 不是节点 |
| 文件 | `jsir.file {comments}` | 无；注释随各节点的注释属性进入对应 op 的 trivia | 入口都从 `ast.program` 出发 |
| 标识符 | 只有 `name` | 增加 `binding`、`scope` | 设计 §6 |
| 透传 | 无 | `jsir.unlowered` | 设计 §7 |

### 5.8 接口

接口是查询函数加 verifier 契约，不是行为继承。v2 新增 `ProgramBodyElement`、`Statement`、`Declaration`、`ModuleDeclaration`、`Expression`、`Literal`、`LValRef`、`PatternRef`、`Function`；v1 的 `EffectOpInterface` 与 `CallOpInterface` 延续为注解接口。MLIR 不支持接口继承，因此每个 op 在 op 表中声明完整的接口列表（含祖先）。

## 6. 绑定属性与动态作用域

- `binding` 是 `createBindingTable().keyOf()` 产生的键：`bN` 或 `global:名字`（访问路径形式 `名字#bN` 仍由 `packages/analysis/src/op-symbol.ts` 组合）；非引用角色（键、标签、成员属性、导入导出名）为 `null`。
- `scope` 取 `"lexical"`、`"dynamic"` 或 `"none"`（非引用角色）。
- 绑定键的编号取决于首次调用顺序。因此 IR 只在引用索引建立之后捕获绑定键，并由测试保证一致性（B20、B21）。`createBindingTable()` 同时按 `binding.identifier` 节点身份回退，使 `scope.crawl()` 之后重建 IR 仍得到相同的键。
- 改写 AST 之后必须重建 IR：旧 IR 上的注解按 `stale-snapshot` 失效，与 `packages/restore/src/transformer/analysis/facts.ts#advance()` 的语义一致。

## 7. Lowering、lifting 与无损

### 7.1 Lowering

1. 对 `ast.program` 做一次遍历。子节点按字段所有权表落为操作数、Region、结构属性或 trivia。
2. 表达式子树输出为后序 op 序列；父 op 通过 value 引用子 op 的结果。
3. `Identifier` 按角色映射：读取 → `identifier`；绑定或赋值目标 → `identifier_ref`；其余 → `binding` 为 `null` 的 `identifier`。
4. 未覆盖的节点包装为 `jsir.unlowered`。

### 7.2 Lifting

1. 结构递归。`stmts` / `stmt` Region 直接映射为语句或语句列表；`expr` / `exprs` Region 从终结符的操作数出发，沿 use-def 链重建表达式树。
2. trivia 原样挂回对应节点。
3. `jsir.unlowered` 返回 `origin` 中的节点。
4. 任何结构错误都使 lift 整体拒绝并返回诊断，不产生部分输出。

### 7.3 无损的定义

| oracle | 断言 |
| --- | --- |
| 生成字节 | `generate(lift(lower(ast))) === generate(ast)`，使用仓库现有 generator 选项 |
| AST 等价 | 去掉位置与 `__clone` 后深比较 |
| 行为等价 | 封闭运行时中对原程序与往返程序做 QuickJS 等价重放（按语料抽样） |

目标：仓库语料上生成字节一致率为 100%。不一致必须带原因码：`roundtrip/bytes`、`roundtrip/ast`、`roundtrip/comment`、`roundtrip/trivia`。

### 7.4 字段所有权

`NODE_FIELDS` 的每个字段恰好有一个所有者：结构（操作数、Region 或属性）或 trivia。不在 `NODE_FIELDS` 中的自有属性（注释、位置、`extra`）全部属于 trivia。字段级所有权表在 V2-1 从 `NODE_FIELDS` 生成并登记在 `ir-ops.js`；[附录 B](#附录-b节点覆盖清单)是类型级清单。

## 8. Verifier

诊断码是稳定字符串，前缀 `ir/`；按 `(opId, code)` 排序；只返回诊断，不抛异常。

### 8.1 结构诊断（v2 新增）

| code | 条件 |
| --- | --- |
| `ir/unknown-op` | op 名不在 op 表中 |
| `ir/operand-count` | 操作数数量与 op 表不符 |
| `ir/operand-dangling` | 操作数的定义不存在，或在同块中晚于使用 |
| `ir/region-kind` | 终结符与声明的 Region 种类不符 |
| `ir/region-blocks` | Region 内多于一个 Block |
| `ir/region-missing` | 必需的 Region 为空 |
| `ir/region-exclusive` | 互斥的 Region 同时出现（如 `for` 的两种 init、箭头函数的两种 body） |
| `ir/attribute-node` | 结构属性含 AST 节点 |
| `ir/trivia-overlap` | trivia 与结构键相交，或 trivia 含核心族节点 |
| `ir/ref-context` | 要求引用的位置出现非引用 op |
| `ir/key-computed` | `computed` 与键 op 的种类不一致 |
| `ir/value-def` | Value 被多次定义 |
| `ir/missing-span` | 缺少 `span` |

### 8.2 覆盖与透传诊断

| code | 条件 |
| --- | --- |
| `ir/coverage-missing` | 节点类型没有覆盖记录 |
| `ir/coverage-duplicate` | 同一节点类型多条记录 |
| `ir/coverage-reason` | `passthrough` 缺少族原因 |
| `ir/coverage-unknown-type` | `NODE_FIELDS` 中存在 op 表不认识的类型 |
| `ir/unlowered-covered` | 已声明 `lowered` 的类型出现 `jsir.unlowered`，且原因不是登记过的族原因 |

### 8.3 绑定诊断

| code                       | 条件                                        |
| -------------------------- | ------------------------------------------- |
| `ir/binding-form`          | `binding` 不符合 `名字#bN` 或 `global:名字` |
| `ir/dynamic-scope-binding` | 动态作用域内的标识符缺少 `scope: "dynamic"` |

### 8.4 注解诊断（v1 的 12 个码延续）

校验对象从 v1 的结构字段变为注解：`ir/op-name`、`ir/form`、`ir/callee-kind`、`ir/receiver`、`ir/arg-paths`、`ir/effects`、`ir/resolution`、`ir/targets`、`ir/reason`、`ir/source-order`、`ir/attribute-node`、`ir/missing-span`。

### 8.5 计划中（v1 规格承诺、尚未实现）

`ir/coverage-op-missing`、`ir/target-not-function`、`ir/target-other-cfg`、`ir/effect-totality`、`ir/callgraph-edge`、`ir/taint-orphan`、`ir/branch-evidence`、`ir/dynamic-match`、`ir/no-transform`。它们随各自的消费者迁移（V2-4a、V2-4b）落地。

## 9. op 级 CFG 与数据流事实

### 9.1 边的派生

边的派生规则见设计 §9。`ir-cfg.ts` 输出 `{ points, edges: {from, to, kind} }`，边种类为 `next`、`true`、`false`、`back`、`break`、`continue`、`case`、`throw`、`return`、`short-circuit`、`finally`。

### 9.2 状态与转移

- 程序点状态：`Map<bindingKey, AbstractValue>`，复用 `abstract-state.ts`。
- 值状态：复用 `lattice.js` 的 `AbstractValue`。
- 转移函数按 op 名在表中登记。没有转移函数的 op 把它可能写入的绑定置为 `unknown` 并记 `unmodeled-op`。

### 9.3 事实与原因码

数据流事实沿用 `FACT_REASONS` 中语义相同的码：`non-constant-join`、`same-node-write`、`closure-write`、`arguments-alias`、`dynamic-scope`、`uninitialized`、`signed-zero-ambiguity`、`not-converged`、`budget-exhausted`、`stale-snapshot`。v2 新增：`unmodeled-op`、`unlowered-op`。

## 10. 兼容性与公共面

- `analyzeProgram` 的输入、输出字段、顺序、值不变；`analyze-golden.json` 逐字节一致。
- `packages/cj/src/index.ts` / `packages/cj/src/cli.ts` 的导出不变；`packages/verification/src/vv/baselines/api.json` 不变。
- `ANALYSIS_IDS` 与 `ANALYSIS_LAYERS` 不变；IR 仍是基础设施，不是第 11 个分析层。
- `report.cpg` 中 `Call` 节点的 `opName` 保持 `js.call` / `js.tagged_template`，由投影产生。
- `buildProgramIR()` 在默认路径上总是构建 `ModuleIR`（缺少 Program NodePath 时为 `null`）；单独的构建入口 `buildModuleIR()` 要求调用方传入已建立的 binding table。

## 11. 预算与节俭门禁

| Cut   |     新增 |   删除 | 净（估算） |      申请上限 |
| ----- | -------: | -----: | ---------: | ------------: |
| V2-0  |        0 |      0 |          0 |             0 |
| V2-1  | 约 1,350 |    179 |  约 +1,170 |    **+1,300** |
| V2-2  |   约 940 |      0 |    约 +940 |    **+1,050** |
| V2-3  |   约 610 |      0 |    约 +610 |      **+700** |
| V2-4a |     ≤ 60 |      0 |      ≤ +60 |       **+80** |
| V2-4b |     ≤ 60 |   ≥ 60 |        ≤ 0 |       **≤ 0** |
| V2-5  |        0 | 约 190 |    约 −190 | **≤ 0（硬）** |
| 合计  | 约 3,020 | 约 430 |  约 +2,590 |  **≤ +3,130** |

以上是开发前的预算估算，精度约 ±40%；25,750 行是当时的基线，不能作为当前阻断状态。实际各阶段增量见[开发计划](analysis-ir-development-plan.md#10-实施状态2026-12-09)，之后 TypeScript 迁移的增量及当前基线见 `packages/verification/src/analysis/loc-budget.test.ts`。不得通过降低门禁、删除守卫或移动文件绕过统计。其他约束：每个文件 ≤ 600 行（软）/ 1,300 行（硬）；每个函数圈复杂度 ≤ 50、认知复杂度 ≤ 80；重复代码（≥ 60 节点）不超过 2 组。

## 12. 本体增量

代码落地之前不新增词汇。每刀与源码同批提交：

| Cut | 增量 |
| --- | --- |
| V2-1 | INV-8 / INV-9 的数量从 27 调整为新文件数；`cj:analysisModule cj:hasComponent` 加入 4 个新组件；`taxonomy.test.ts` 的 infrastructure 集合同步 |
| V2-2、V2-3 | 同上，分别加入 `ir-print.js`、`ir-cfg.ts`、`ir-dataflow.ts` |
| V2-4b | `cj:OpDefinition` 重新定义为 v2 的 call-like op；INV-13 的数量、`sourceFile`、verifier 接线随之更新 |
| V2-5 | INV-11 的 `effectMeta` 来源文件；INV-13 的码数量；删除被替代的 v1 个体 |

## 13. 回滚

- 每刀独立可回滚。V2-1 至 V2-3 回滚不改变任何默认输出。
- V2-4a 通过单一开关回滚，回滚后审计形状与默认输出字节不变。
- V2-5 回滚把 `IR_VERSION` 恢复为 1 并恢复 v1 文件。
- 回滚不得删除已暴露真实缺陷的测试。

## 14. 验收门禁

每一刀都要满足：

1. **ATDD**：先写红测试；场景见[开发计划](analysis-ir-development-plan.md)各刀。
2. **报告 parity**：`packages/verification/src/analysis/export-surface.test.ts` 的 golden 逐字节一致。
3. **往返**：冻结语料上生成字节一致率 100%。
4. **确定性**：同一输入两次构建的打印文本、id、事实 JSON 一致。
5. **只读**：AST 的 JSON 前后一致；无违禁导入。
6. **反事实 mutant**：删除任一 verifier 码、让 lift 在结构错误时返回部分输出、去掉 trivia，必须打破测试。
7. **本体**：`validate` / `lint` / SHACL / ASK 全部通过；`cj:sourceFile` 指向真实文件。
8. **全量**：`pnpm vv` ACCEPTED。
9. **成本**：IR-61。
10. **LOC**：IR-60。

## 附录 A：v1 现行合同与决策映射

本附录在 V2-5 之前是规范性的。

### A.1 v1 模型

v1 是只读的投影式 IR，op 绑定到 `cfgId + nodeId + sourceOrder`，不重建控制流。

```text
ProgramIR = { version: 1, program, functions, byId, cfgs, table, referencesById,
              context, ops, opsTotal, opsTruncated, byOpId, byNodeId, byNode }
Op        = { opName, id, cfgId, nodeId, sourceOrder, span, attributes, effects,
              inputs, operands, results, provenance, origin }
Value     = { kind: "binding" | "access-path" | "global" | "this" | "literal" | "unknown",
              key, display }
```

- dialect `js`；op 为 `js.call`（`CallExpression` / `NewExpression` / `OptionalCallExpression`）与 `js.tagged_template`。
- `bindingKey` / `accessPath` 的唯一所有者是 `op-symbol.js`；IR 只包装，不重算。
- 接口：`EffectOpInterface`（`effectsOf`）、`CallOpInterface`（`calleeOf`、`resolutionOf`、`targetsOf`、`argumentPathsOf`）。
- `opId` 在一次 `analyzeProgram` 内稳定；不承诺跨轮身份。

### A.2 v1 覆盖记录

```text
CallLikeCoverage = { nodeId, nodeType, status: "op" | "excluded", opName, reason }
```

每个 call-like 节点恰好一条记录。

### A.3 v1 Verifier

`verifyOp` / `verifyOps` 返回诊断，不抛异常，按 `(opId, code)` 排序。已实现 12 个码见 §8.4。v1 规格另列 `ir/key`、`ir/interface` 以及 §8.5 的语义与跨层码，均未实现。

### A.4 v1 Pass 与 AnalysisManager

```text
Pass = { name, requires, provides, run(ir, ctx) }     # 只读
key  = sha256(sourceHash + ":" + irVersion + ":" + passName + ":" + stableOptionsJson)
```

`runPipeline` 先校验 `requires ⊆ provided`（`ir/pipeline-missing`）。AnalysisManager 为有界缓存（默认 `maxEntries = 64`），不跨进程持久化。IR-2 的 AnalysisManager / PassPipeline 仍是 FRONTIER；IR verifier 已实现，见 §8。

### A.5 v1 混合分析不变量

- **H1（abstract ⊗ symbolic）**：同一条分支证据指向同一个 `cfgId + nodeId`。
- **H2（static ⊗ dynamic）**：动态观察优先按 `sourceSpan` 匹配 op；一个 span 命中多个 op 记 `ir/dynamic-match`。
- **H3（callgraph ⊗ abstract）**：`method` / `unresolved` 的差异由两个接口显式表达。
- **H4（effect ⊗ taint）**：taint sink 指向调用时，必须引用带 `call` / `env` / `write` 效果的 op。

### A.6 v1 CPG 与洞察投影（CPG-1、INSIGHT-1）

`packages/analysis/src/cpg.ts` 在 CJIR 与每函数 CFG 之上做只读投影：节点 `Function` / `CfgNode` / `Binding` / `Definition` / `Use` / `Call`，边 `CONTAINS` / `CFG` / `CDG` / `FLOWS_TO` / `REF` / `REACHING_DEF` / `CALL`；`cpg-verify.ts` 校验结构。`insight.js` 在 CJIR / CPG / 10 个分析层之上做洞察编排，不新增 MECE 层。两者边界与 IR 相同：只读、确定、有界、fail-closed；默认报告不变。这两节在 v2 下继续成立。

### A.7 v1→v2 决策映射

| v1 条目 | v1 状态 | v2 | 原因 |
| --- | --- | --- | --- |
| 嵌入 LLVM / MLIR 运行时 | NO-GO | 保持 NO-GO | 纯 JS 对象 |
| 修改 AST、执行输入、创建 VM | NO-GO | 保持 NO-GO | lift 返回新节点 |
| 第二套效果模型 / 解析器 / oracle；新分析层；`--ir` | NO-GO | 保持 NO-GO | 不变 |
| 变换 pass、planner | NO-GO | 本规格内保持 NO-GO | 另立规格 |
| SSA 构造 | NO-GO | 部分解除：仅表达式的值 | 设计 §5 |
| Region / block arguments | NO-GO | Region 解除；block arguments 保持 NO-GO | 程序点需要结构 |
| Lowering / conversion | NO-GO | 解除 | 可逆设计 |
| 以现有 CFG 基本块为 block，不建 Region 树 | v1 合同 | 替换 | op 级 block；`packages/analysis/src/cfg.ts` 为 FRONTIER |
| 第二个 op 之前不建 registry | NO-GO | 解除为常量 op 表 | 250 个类型需要一张表；不是动态 registry |
| IR-2 AnalysisManager / PassPipeline | FRONTIER | 保持 FRONTIER | 引擎被直接调用 |
| 跨轮稳定身份 | FRONTIER | 保持 FRONTIER | 身份只在快照内稳定 |
| `Value` 是符号身份 | v1 模型 | 扩展 | op 结果 + 符号身份；`packages/analysis/src/op-symbol.ts` 仍是所有者 |
| `ir/coverage-*` 与跨层诊断码 | 已规格、未实现 | 结构 / 覆盖码已实现，跨层诊断码计划中延续 | 不静默丢弃 |

### A.8 v1 已拍板（2026-12-05）

IR-0a 接受 +≤120；IR-1 / IR-2 的净 ≤ 0 是硬门禁；第二个 op 选 `js.tagged_template`；不暴露 `--ir`。

## 附录 B：节点覆盖清单

数字取自 `@babel/types` 8.1.5 的 `NODE_FIELDS`：250 个类型、619 个字段。

| 族         |             数量 | 处理                             |
| ---------- | ---------------: | -------------------------------- |
| 核心       | 89（285 个字段） | F0 / F1 / F2 逐步 lowering       |
| JSX        |               15 | 透传，原因 `family/jsx`          |
| TypeScript |               79 | 透传，原因 `family/typescript`   |
| Flow       |               57 | 透传，原因 `family/flow`         |
| 实验性     |               10 | 透传，原因 `family/experimental` |

未覆盖的核心族与辅助类型分别透传为 `family/pending` 与 `family/auxiliary`。

核心族的 89 个类型：

```text
ArrayExpression ArrayPattern ArrowFunctionExpression AssignmentExpression AssignmentPattern
AwaitExpression BigIntLiteral BinaryExpression BlockStatement BooleanLiteral BreakStatement
CallExpression CatchClause ClassBody ClassDeclaration ClassExpression ClassMethod
ClassPrivateMethod ClassPrivateProperty ClassProperty ConditionalExpression ContinueStatement
DebuggerStatement Directive DirectiveLiteral DoWhileStatement EmptyStatement
ExportAllDeclaration ExportDefaultDeclaration ExportDefaultSpecifier ExportNamedDeclaration
ExportNamespaceSpecifier ExportSpecifier ExpressionStatement File ForInStatement ForOfStatement
ForStatement FunctionDeclaration FunctionExpression Identifier IfStatement Import
ImportAttribute ImportDeclaration ImportDefaultSpecifier ImportExpression
ImportNamespaceSpecifier ImportSpecifier InterpreterDirective LabeledStatement LogicalExpression
MemberExpression MetaProperty NewExpression NullLiteral NumericLiteral ObjectExpression
ObjectMethod ObjectPattern ObjectProperty OptionalCallExpression OptionalMemberExpression
ParenthesizedExpression PrivateName Program RegExpLiteral RestElement ReturnStatement
SequenceExpression SpreadElement StaticBlock StringLiteral Super SwitchCase SwitchStatement
TaggedTemplateExpression TemplateElement TemplateLiteral ThisExpression ThrowStatement
TryStatement UnaryExpression UpdateExpression VariableDeclaration VariableDeclarator
WhileStatement WithStatement YieldExpression
```

族归属与字段所有权由脚本从 `NODE_FIELDS` 生成，不手工维护。`File` 不产生 op：它的 `program` 字段就是 IR 根，`comments` 进入 `jsir.program` 的 trivia。`Import`（旧式动态导入的 callee）与 `InterpreterDirective` 只出现在其他节点的字段里。

## 附录 C：诊断与原因码索引

| 前缀 | 所属 | 定义处 |
| --- | --- | --- |
| `ir/` 结构 | IR-22 | §8.1 |
| `ir/coverage-*`、`ir/unlowered-covered` | IR-20、IR-21 | §8.2 |
| `ir/binding-*`、`ir/dynamic-scope-binding` | IR-30、IR-31 | §8.3 |
| `ir/` 注解 | IR-50 | §8.4 |
| `ir/` 计划中 | — | §8.5 |
| `roundtrip/` | IR-13 | §7.3 |
| `family/` | IR-20 | 附录 B |
| 事实原因码 | IR-44 | §9.3、`facts.js#FACT_REASONS` |
