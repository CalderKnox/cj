# inline 间接跳转 / 间接调用：落点、解析器接口与裁决接入

**还原间接跳转或调用前，必须先定位目标并排除表项被改写的可能。目标不唯一时，保留间接形式。**

> 状态：A2 历史调研快照；Phase 2 已实施并验收，现状与证据见 [Phase 2 验收报告](acceptance-phase2.md) 及 `packages/verification/src/restore/indirect-{callee,jump}.test.ts`。下文的“现有”“未实施”、行号与 `.js` 路径均指调研时状态，不作为当前实现契约。
> 范围：`packages/restore/src/transformer/control-flow`、`inline/`、`reference/`、`packages/verification/src/reconstruction/` 约束：只读调研；fail-closed；不改现有输出/状态/rejection 依赖：Phase 1 A0 裁决契约（`docs/capability-enhancement-parallel-plan.md:136-186`）、Phase 2 P2-A/B/C 文件划分（同文件 `:454-471`）

---

## 0. 结论

1. **现有能力已经覆盖“直接 callee + 单一 return 体”和“标量/向量状态机”两类形态**，但没有一条统一路径回答“这个 callee / 这个跳转目标唯一吗、为什么拒绝”。
2. **接口层面没有需要停工的冲突**：Phase 2 P2-A/B 指定新建 `packages/restore/src/transformer/inline/indirect-callee.ts` 与 `packages/restore/src/transformer/control-flow/indirect-jump.ts`，与现有目录一致（`docs/capability-enhancement-parallel-plan.md:456-457`）。调研期间 A0 契约已落地；本文 §5.1-§5.5 已按实际的 `packages/restore/src/model/decision.ts:44-163` 与 `packages/restore/src/model/stats.ts:24-53` 对齐，并修正了 `snapshotStats()` 不输出 `decisions` 的接线细节。需要处理的只是命名与职责切分，见 §2.1、§7。
3. **关键复用结论**：
   - 函数池（对象字面量）必须复用 `resolve-function.js:130` 的 `resolvePoolMethod` / `:249` 的 `isReadOnlyPool`；**不能**用 `table-analysis.js:75` 的 `analyzeSafeLiteralTable` 代替，因为 `isSafeTableReference`（`table-analysis.js:378`、判定在 `:409-415`）会把 `T.f(...)` 这类方法调用整体判为不安全。
   - 跳转表（值是原始状态键）可以复用 `analyzeSafeLiteralTable`（`table-analysis.js:75`）与 `safeLiteralTableForBinding`（`:356`），因为其引用都是读取，不是调用。
   - 控制流重建必须复用 `reconstructControlFlow(cases, entryKey)`（`reconstruct.js:33`），新 resolver 只负责把“间接表”归一化成 `parseCases` 兼容的 `{ list, hasDefault }`（`case-parser.js:15`）。
4. **现有缺口**（均由新 resolver 补齐，不改现有 pass 语义）：
   - `resolveInlineFunction` 只接受 `calleePath` 为 Identifier（`resolve-function.js:37`）；成员 callee 只走对象字面量池（`:130`、`:172`）。
   - `resolvePoolMethod` 不支持数组字面量表、`const T = make()` 工厂表（`table-analysis.js:132-151` 已支持工厂，但 `resolvePoolMethod` 在 `resolve-function.js:172` 要求 `initPath.isObjectExpression()`）。
   - 非字面量但可由事实证明为常量的键/实参没有接入：`function-inlining.js:274` 调 `getConstantArgumentNodes(callPath, params)` 时没有传 `getAnalysis`；`constant-arguments.js:23` 已预留该参数。
   - dispatcher 只认 `switch (state)` / `switch (sum(states))`（`analyze-dispatcher.js:29-33`、`array-dispatcher.js:240-247`），不认 `switch (T[state])` 或 `state = T[state]`。
   - dispatcher 的拒绝点返回 `null`，没有原因（`analyze-dispatcher.js:12-64`、`array-dispatcher.js:54-68`）；决策记录需要新的 wrapper，而不是改现有返回值。

---

## 1. 现有 dispatcher / table / inline 能力清单

### 1.1 注册与执行顺序

| 环节 | 文件:行 | 说明 |
| --- | --- | --- |
| `buildPlugins` | `packages/restore/src/deobfuscate.ts:66` | 固定 pass 列表；顺序注释在 `:40-65` |
| inline | `packages/restore/src/deobfuscate.ts:79` | `inlineSimpleFunctions()` |
| literal tables | `packages/restore/src/deobfuscate.ts:87` | `resolveLiteralTables()`，在 inline 之后 |
| dispatcher | `packages/restore/src/deobfuscate.ts:90` | `restoreSwitchDispatchers()`，在 table 之后 |
| rebuild 复用 | `packages/restore/src/rebuild.ts:16` | `rebuildBundle` 用同一 `buildPlugins`，按固定点执行（`:109-110`、`:515-522`） |
| reduction 复用 | `packages/restore/src/verified-reduction.ts:645` | `applyCandidate` 里单跑 `inlineSimpleFunctions()` |
| 顺序测试 | `packages/verification/src/hybrid-fold.test.ts:32-50` | 断言 dispatcher 之后 pass 顺序 |

> Phase 2 新 resolver 必须插在上述既有位置，不新增第二个遍历入口；否则会破坏 `packages/verification/src/hybrid-fold.test.ts:38-49` 的顺序断言。

### 1.2 标量 switch dispatcher

| 文件:行 | 函数 | 当前守卫 / 行为 |
| --- | --- | --- |
| `control-flow/switch-dispatcher.js:41` | `restoreSwitchDispatchers` | `Program.exit`（`:45`）；有直接 `eval` 整趟跳过（`:52`）；遍历 `WhileStatement | ForStatement`（`:58-68`）；先 `analyzeDispatcher`再`analyzeArrayDispatcher`（`:60-62`）；成功用 `replaceStatementWithStatements` 替换循环（`:70-76`） |
| `control-flow/analyze-dispatcher.js:12` | `analyzeDispatcher` | 拒绝 `with`（`:13`）；必须是恒真无限循环（`:19`，`loop-pattern.js:6`）；循环体必须是单个 switch（`:23`，`loop-pattern.js:33`）；discriminant 必须是 Identifier（`:31`）；需有 binding（`:35`）；case 可解析（`:41`）；入口状态可解析（`:47`）；状态变量引用/写入必须被包含（`:59`，`state-usage.js:6`） |
| `control-flow/loop-pattern.js:6` | `isTruthyInfiniteLoop` | 只接受常量恒真 `while` / 无 update 的 `for`；`for` 测试不能是赋值 |
| `control-flow/loop-pattern.js:33` | `getLoopSwitch` | 循环体恰好一个 switch（允许外层 block 包一条） |
| `control-flow/case-parser.js:15` | `parseCases` | case test 必须 `evaluateConstant` 成功且不重复（`:28-38`）；default 最多一个（`:22-26`）；每个 case 必须终止（`:54-162`） |
| `control-flow/case-parser.js:280` | `isConditionSafe` | 条件里出现 `await` / `yield` / `import()` 拒绝（`:281-296`） |
| `control-flow/case-body-safety.js:6` | `isCaseBodySafe` | 拒绝函数/类声明、`return/throw/break/continue/with`（`:9-17`）；拒绝 `let/const`（`:20-24`）；嵌套函数/类内出现 `await/yield/import` 拒绝（`:27-60`） |
| `control-flow/entry-state.js:15` | `readEntry` | `for` 用 init（`:19-21`）；否则前一条语句必须是状态声明/赋值（`:23-80`）；`readEntryFromInit` 在 `:83` |
| `control-flow/state-assignment.js:7` | `readStateAssignment` | 只接受 `state = <const>`（`:8-27`），右侧必须 `evaluateConstant` |
| `control-flow/state-key.js:2` | `switchKey` | 拒绝 `NaN`（`:21-23`）与非原始值（`:27-29`） |
| `control-flow/state-usage.js:6` | `stateUsesAreContained` | 所有 reads 必须是 discriminant（`:11-15`）；所有写入必须是允许的转移赋值（`:17-22`） |
| `control-flow/dominator-tree.js:44` | `buildDominatorTree` | 上限 `MAX_NODES = 2048`（`:14`）；回边识别在 `:299-311` |
| `control-flow/dominator-tree.js:89` | `buildPostDominatorTree` | 反向图支配分析；不可达 exit 的节点会被排除 |
| `control-flow/reconstruct.js:33` | `reconstructControlFlow` | `MAX_STATES = 512`、`MAX_STATEMENTS = 4096`（`:8-9`）；构建状态图（`:180`）；解析转移目标（`:240`）；拒绝不可达带 `var` 的 case（`:263-284`）；自然循环只接受单入口两状态形态（`:111-178`）；`emitRegion` 在 `:291` |

已有测试：`packages/verification/src/control-flow.test.ts:23-473`（线性链、default、环/fallthrough、自然循环、菱形、嵌套菱形、分支汇合、外部状态、eval 跳过、行为等价）；程序级规范形：`packages/verification/src/reconstruction/reconstruction.test.ts:493-517`。

### 1.3 数组成员状态机（checksum dispatcher）

| 文件:行 | 函数 | 当前守卫 / 行为 |
| --- | --- | --- |
| `control-flow/array-dispatcher.js:54` | `analyzeArrayDispatcher` | 上限 `MAX_DISPATCHES = 1024`、`MAX_STATEMENTS = 16384`、`MAX_DEPTH = 64`（`:45-47`） |
| `control-flow/array-dispatcher.js:70` | `createContext` | 只接受 `while`（`:71`）；直接 eval / `with` / `slice` 原型污染拒绝（`:75-80`）；test 必须是 `!==/!=`（`:86`）；checksum 必须是 `f(states)`（`:90-96`）；exit 必须常量数字（`:98-102`）；sum binding 必须 constant 且是数组求和函数（`:104-118`）；switch 结构（`:116-127`）；states binding constant 且所有引用在循环内（`:130-142`）；函数不能 async/generator/用 `arguments`，且循环必须是唯一语句（`:144-154`）；入口向量可解析（`:160-168`） |
| `control-flow/array-dispatcher.js:264` | `resolveEntryVector` | 参数由唯一调用点传入，或局部变量以常量数组初始化；调用解析要求 binding constant、恰好一个引用、直接调用、无 spread（`:296-329`） |
| `control-flow/array-dispatcher.js:364` | `isArraySumFunction` | 只接受零初始化 + 单 `for` + `return sum` 的纯求和形态 |
| `control-flow/array-dispatcher.js:559` | `collectGroups` | 相邻空 case 合并；有语句的 case 结束后新开组；尾部未闭合标签拒绝（`:576`） |
| `control-flow/array-state-values.js:26` | `evalStateExpression` | 只求值“常量 + 具体 `states[i]` 读取”；标识符/调用一律失败 |
| `control-flow/array-state-values.js:167` | `rewriteExpression` | 嵌套函数/类、裸 `states` 标识符、无法字面量化的成员读取一律失败（`:183-213`） |
| `control-flow/array-state-values.js:270` | `containsStatesWrite` | 识别赋值/update/delete/for-in-of/解构写入 |
| `control-flow/array-state-values.js:319` | `usesArguments` | sloppy 参数映射会让 `arguments` 别名改写 states |

已有测试：`packages/verification/src/control-flow.test.ts:484-614`（线性向量、符号分支、slice 入口、环、逃逸/外部写、非常量入口/声明/原型污染）。

### 1.4 字面量 table / 引用解析

| 文件:行 | 函数 | 当前守卫 / 行为 |
| --- | --- | --- |
| `reference/literal-tables.js:49` | `resolveLiteralTables` | `Program.exit`（`:53`）；有直接 eval / 动态代码 / `with` 整趟跳过（`:59`）；收集 `memberWrites` / `prototypeTainted`（`:63-66`）；遍历 `VariableDeclarator`（`:69-77`）；应用替换（`:79-81`、`:192-200`） |
| `reference/literal-tables.js:88` | `analyze` | 必须简单 Identifier + 同一声明 binding（`:91-99`）；`analyzeSafeLiteralTable`（`:101`）；顶层全局成员写风险（`:109-113`，`hasGlobalMutationRisk` 在 `:757`）；逐引用解析（`:115-189`）；读取必须可证明已初始化（`:163`）；动态键跳过（`:168-172`）；缺失键/非原始终点跳过（`:176-180`）；directive 保护（`:182`） |
| `reference/literal-tables.js:211` | `resolveMethodReference` | 只处理 `slice` + `join/at/indexOf/lastIndexOf/includes`（`:24-37`、`:227`）；原型污染拒绝（`:240-245`）；必须是数组字面量（`:247`）；元素必须原始常量（`:253-258`）；实参必须常量（`:262-274`） |
| `reference/literal-tables.js:307` | `resolveSlice` | 实参必须数字（`:308`）；结果必须继续被索引/读 length（`:338-340`）；读取位置必须 `isReadUse`（`:342`）；必须已初始化（`:346`）；终点必须原始值（`:350-358`） |
| `reference/literal-tables.js:503` | `resolveNestedReferences` | 每个引用都必须是静态成员链且终点原始值（`:509-524`）；未初始化读取跳过（`:527-529`）；directive 保护（`:531`） |
| `reference/table-analysis.js:75` | `analyzeSafeLiteralTable` | 声明必须是简单 Identifier（`:96`）；binding 必须 constant 且不在环上（`:106`）；数组/对象字面量（`:116`）；工厂 `const T = make()`（`:132-151`、`:224-291`）；别名 `const U = T`（`:157-187`、`:299-353`）；`MUTATING_METHODS`（`:18-32`）；`READ_ONLY_METHODS`（`:40-48`）；`MAX_ALIAS_DEPTH = 8`（`:54`） |
| `reference/table-analysis.js:378` | `isSafeTableReference` | 必须是成员读取且 `isReadUse`（`:385-395`）；已知 mutation 方法拒绝（`:397-401`）；作为 callee 的成员只有 `READ_ONLY_METHODS` 允许（`:409-415`） |
| `reference/table-analysis.js:356` | `safeLiteralTableForBinding` | 从 Binding 反查 declarator 再走 `analyzeSafeLiteralTable` |
| `expression/literal-lookup.js:14` | `isReadUse` | 排除赋值/更新/delete/for-in-of/解构目标 |
| `expression/literal-lookup.js:68` | `getStaticPropertyKey` | 静态键；动态键返回 null |
| `expression/literal-lookup.js:93` | `resolveArrayLiteralProperty` | 无 spread、所有元素自包含常量、边界内、无空洞（`:96-126`） |
| `expression/literal-lookup.js:130` | `resolveObjectLiteralProperty` | 只接受 `ObjectProperty`（getter/setter/method/spread 拒绝，`:134-136`）；`__proto__` 拒绝（`:140`）；缺失键不折（`:155`） |
| `expression/constant-array.js:26` | `resolveConstantArray` | 接受数组字面量、只读常量表标识符、`TABLE.slice(...)` / `sliceHelper(...)`；`MAX_LENGTH = 4096`、`MAX_DEPTH = 8`（`:18-19`）；表 binding 必须 constant 且通过 `safeLiteralTableForBinding`（`:113-138`） |

已有测试：`packages/verification/src/reference.test.ts:32-120`（数组/字符串）、`:122-178`（对象池）、`:180-266`（逐引用）、`:268-321`（mutation/prototype/optional）、`:323-364`（全局作用域改写）、`:366-447`（属性测试）；table 与内联联动：`packages/verification/src/decoder-hybrid-dataflow.test.ts:101`、`packages/verification/src/target.test.ts:134`。

### 1.5 inline

| 文件:行 | 函数 | 当前守卫 / 行为 |
| --- | --- | --- |
| `inline/function-inlining.js:43` | `inlineSimpleFunctions` | `CallExpression.exit`（`:47`） |
| `inline/function-inlining.js:56` | `inlineCall` | `with` 拒绝（`:57-59`）；Identifier 走 `resolveInlineFunction`，Member 走 `resolvePoolMethod`（`:63-65`）；函数定义在 `with` 内拒绝（`:73-75`）；绑定初始化顺序（`:77-85`）；必须单一 return（`:87-94`）；纯体 / call-through 判定（`:96-109`）；自由引用校验（`:121-131`）；实参节点（`:133-141`）；替换（`:143-154`）；化简（`:156-167`）；directive 保护（`:170-172`）；回写（`:174`） |
| `inline/resolve-function.js:36` | `resolveInlineFunction` | 只接受 Identifier（`:37`）；binding 必须存在（`:41`）；直接 eval / 动态代码 / `with` 拒绝（`:50-52`）；全局别名写拒绝（`:54-56`，`:227-247`）；`binding.constant` 或沙箱自记忆化（`:58-60`，`:420-456`）；只接受 FunctionDeclaration / FunctionExpression / ArrowFunctionExpression（`:62-101`）；不接受 async/generator，参数必须简单 Identifier（`:106-112`） |
| `inline/resolve-function.js:130` | `resolvePoolMethod` | 只接受非 optional MemberExpression（`:131`）；静态键且非 `__proto__`（`:135-139`）；对象必须是 Identifier（`:141-145`）；taint 拒绝（`:147-152`）；容器 binding constant（`:154-158`）；全局别名写拒绝（`:160-162`）；容器 init 必须是 ObjectExpression（`:164-174`）；只读池（`:176`，`:249-299`）；目标键值必须是函数表达式/箭头（`:180-189`） |
| `inline/resolve-function.js:249` | `isReadOnlyPool` | 每个引用都必须是成员读取（`:250-265`）；`pool.m.call/bind` 等成员链逃逸拒绝（`:267-275`）；被调方法必须纯（`:277-291`，`:305-317`）；`escapesOrInvokes` 在 `:332-345` |
| `inline/resolve-function.js:348` | `lastPropertyValue` | 只接受非 computed、非 shorthand 的 `ObjectProperty`；getter/setter/method/spread/`__proto__` 拒绝 |
| `inline/expression-purity.js:3` | `isPureSmallExpression` | `MAX_EXPRESSION_NODES = 100`；拒绝 Call/New/Tagged/Assignment/Update/`this`/super/await/yield/嵌套函数/类/import/JSX（`:5-24`）；拒绝 `arguments`（`:53`）；拒绝 `with`（`:62`） |
| `inline/free-references.js:18` | `validateFreeReferences` | 拒绝 `arguments`（`:35`）；参数替换放行（`:43`）；递归拒绝（`:47`）；外部绑定必须 constant（`:54`）；调用点必须解析到同一 Binding（`:60`）；必须已初始化（`:66`）；全局引用不能被调用点本地绑定遮蔽（`:74`） |
| `inline/identity-call-through.js:17` | `isIdentityCallThrough` | 只接受 `return p0(p1,...,pn)`；被调必须是第 0 个形参，其余按序 |
| `inline/identity-call-through.js:67` | `isPureCallThrough` | 被调必须是自由 Identifier；不能是形参（`:85`）或 `eval`（`:91`）；无 spread（`:95`）；实参只由形参与字面量组成（`:99`）；每个形参恰好使用一次（`:105-124`） |
| `inline/binding-initialization.js:17` | `isBindingInitializedBefore` | 只证明同一语句列表、同函数作用域、声明严格在调用前；参数/导入/函数声明直接放行 |
| `inline/binding-initialization.js:113` | `isBindingInitializedBeforeUse` | 允许同一多 declarator 声明中靠前的 declarator，及 for 头部的声明先于循环体 |
| `inline/binding-initialization.js:182` | `isInitializedBeforeRead` | 嵌套函数/回调按调用时机证明；无法证明返回 false |
| `inline/constant-arguments.js:4` | `MAX_ARGUMENTS = 8` | 实参个数必须与形参完全一致；无 spread（`:31-39`）；优先 `evaluateConstant`，否则 `getAnalysis().resolveConstant`（`:55-84`） |
| `inline/with-scope.js:2` | `isInsideWith` | 内联点或函数定义在 `with` 内时拒绝 |
| `inline/simplify-inlined-expression.js:20` | `simplifyInlinedExpression` | 必须化简成字面量或常量表读取结果（`:31-71`），否则放弃 |
| `inline/substitute-expression.js:9` | `substituteExpression` | 只支持纯表达式子集；不支持的类型返回 null（`:209-211`） |

已有测试：`packages/verification/src/inline.test.ts:29-168`（基础内联、偏移表、链式、提升函数、各类拒绝、directive）、`:170-217`（运行时等价）、`:240-280`（自记忆化解码器）、`:282-405`（对象池、getter/this、mutation/escape、eval/全局别名、identifier 实参）、`:407-449`（算术体 + 未初始化 identifier）、`:451-495`（属性测试）、`:497-577`（identity / pure offset call-through）；reduction 路径：`packages/verification/src/restore/reduction.test.ts:101-146`、`:240-247`。

---

## 2. 建议新增的 resolver 接口

### 2.1 `IndirectFacts`：不可变事实包

`facts` 这个名字已被 `packages/restore/src/transformer/analysis/facts.ts:69` 的 `createAnalysisFacts` 占用。为避免接口漂移，建议 Phase 2 使用独立类型 `IndirectFacts`，把现有事实引擎作为字段 `constants` 嵌入，而不是另起一套常量证明。

```js
// packages/restore/src/transformer/inline/indirect-callee.ts（新建）
createIndirectFacts(programPath, options = {}) -> {
  snapshotId: string,              // options.sourceHash + ":" + options.astVersion
  programPath,
  taint,                           // collectGlobalTaint(programPath)        globals.js:130
  memberWrites,                    // collectGlobalMemberWrites(programPath) globals.js:17
  constants,                       // createAnalysisFacts(programPath) :69 / createOpFacts :30
  hazards: {
    hasProxy: boolean,             // 新扫描：new Proxy / Proxy.revocable
    proxyStarts: number[],
    accessorWrites: number[],      // 直接复用 taint.unobservableWrites（globals.js:338-348、:375-376）
  },
  budgets: {
    maxExpressionNodes: 100,       // expression-purity.js:3
    maxArguments: 8,               // constant-arguments.js:4
    maxTableEntries: 4096,         // 对齐 constant-array.js:18
    maxAliasDepth: 8,              // table-analysis.js:54
    maxStates: 512,                // reconstruct.js:8
    maxStatements: 4096,           // reconstruct.js:9
    maxDispatches: 1024,           // array-dispatcher.js:45
    maxDepth: 64,                  // array-dispatcher.js:47
  },
  queryKey(path),                  // getStaticPropertyKey(path.node) ?? constants.queryConstant(path)
  resolveTable(binding),           // safeLiteralTableForBinding(binding) + 失败原因
}
```

要点：

- `constants.queryConstant(path)` 返回 `{ result: "proven" | "unknown" | "contradicted", value, reasonCode }`（`analysis/facts.js:307-500`）；resolver 只在 `result === "proven"` 时接受，并把 `reasonCode` 映射到 `evidence.code`。
- `queryKey` 的静态分支复用 `getStaticPropertyKey`（`literal-lookup.js:68`）；非常量分支要求 `constants.queryConstant` proven 且 `value` 是 string/number（`propertyKeyFromValue` 的语义见 `literal-lookup.js:218-228`）。
- `hazards.accessorWrites` 复用 `collectGlobalTaint` 已记录的 `unobservableWrites`（`globals.js:338-348`、`:375-376`），但 `new Proxy` **没有**出现在 `globals.js:150-422` 的扫描里，必须新写。
- `IndirectFacts` 每个 `Program.exit` 构造一次；`analysis/facts.js:79` 的 `checkSource/advance` 已覆盖快照失效，resolver 不需要自己缓存跨轮结果。

### 2.2 `resolveIndirectCallee(path, facts)`

```js
// packages/restore/src/transformer/inline/indirect-callee.ts（新建）
resolveIndirectCallee(path, facts) -> {
  ok: true,
  targetPath,          // FunctionDeclaration / FunctionExpression / ArrowFunctionExpression 的 NodePath
  targetNode,          // targetPath.node（便利字段）
  params,              // 形参节点数组
  binding,             // 直接函数绑定时是 Babel Binding；表方法时为 null
  containerBinding,    // 表方法时为表 binding；直接函数时为 null
  tableKey,            // 表方法时的静态/事实证明键；直接函数时为 null
  evidence: {
    snapshotId, bindingKey, targetStart, targetEnd,
    calleeKind: "identifier" | "table-method",
    tableKey, checks: string[],
  },
  reason: null,
}
// 失败
{
  ok: false,
  targetPath: null,
  targetNode: null,
  evidence: { stage, bindingKey?, targetStart?, tableKey?, detail? },
  reason: "multiple-reaching-definitions" | "mutable-binding" | ... ,
}
```

`path` 取 `CallExpression` 的 `calleePath`（即 `function-inlining.js:61` 的 `callPath.get("callee")`）。解析分两阶段：

1. **形状分类**
   - `path.isIdentifier()`：调用 `resolveInlineFunction(path, { allowSelfMutation: false })`（`resolve-function.js:36`）。默认路径禁止自记忆化；沙箱路径才允许（`resolve-function.js:420-456`）。
   - `path.isMemberExpression()`：先尝试 `resolvePoolMethod(path)`（`resolve-function.js:130`）。若失败，走新 `resolveTableHeldFunction(path, facts)`，支持数组字面量、工厂表、别名表。
   - 其它 callee 形状（`OptionalCallExpression`、`SequenceExpression`、`(0, f)()`、`eval?.()`）：拒绝 `unsupported-shape`。
2. **身份唯一性 + 引用使用面**
   - 表方法：`resolveTableHeldFunction` 必须证明表的每个引用都是“只读 + 允许的调用”。对象字面量池复用 `isReadOnlyPool`（`resolve-function.js:249-299`）；数组/工厂表新建等价扫描，判定规则与 `:277-291` 一致。
   - 直接函数：`binding.constant`（`resolve-function.js:58`）且 `binding.constantViolations.length === 0`；然后新 `classifyFunctionReferences(binding)` 扫描所有引用，拒绝逃逸形态（见 §3.1）。
   - 键：静态键 `getStaticPropertyKey`（`literal-lookup.js:68`）；动态键必须 `facts.constants.queryConstant` proven 且值为 string/number；否则 `multiple-reaching-definitions`（`evidence.code: "non-static-key"`）。
3. **函数体身份敏感检查**
   - 新 `containsThisSensitive(functionNode)`：扫描 `ThisExpression` / `Super` / `MetaProperty(new.target)` / `Identifier("arguments")`。`this` / `super` / `new.target` 映射 `this-sensitive`；`arguments` 映射 `unsupported-shape`。
   - 这一步只回答“内联是否会改变函数身份/调用接收者”；返回表达式纯度仍由 `inlineCall` 的 `isPureSmallExpression`（`expression-purity.js:30`）和 `return-expression.js:12` 决定。
4. **预算**
   - 直接复用 `MAX_EXPRESSION_NODES` / `MAX_ARGUMENTS`（`expression-purity.js:3`、`constant-arguments.js:4`）；新增 `MAX_INLINE_DEPTH = 1`（禁止递归）与 `MAX_INLINE_NODES = 100`（对齐 `expression-purity.js:3`）。超限 `budget`。

### 2.3 `resolveIndirectJump(path, facts)`

`path` 取候选循环的 `loopPath`（即 `switch-dispatcher.js:59` 的 `loopPath`），而不是表引用路径；表是循环的一部分。

```js
// packages/restore/src/transformer/control-flow/indirect-jump.ts（新建）
resolveIndirectJump(loopPath, facts) -> {
  ok: true,
  target: {
    kind: "indirect-jump",
    variant: "selector-table" | "transition-table", // §2.3.1
    loopPath,
    stateName: string,
    tableBinding: object,
    tableInit: object,          // ArrayExpression / ObjectExpression
    entryKey: string,           // 归一化后的 case key（switchKey 编码）
    cases: { list: Map<string, object>, hasDefault: boolean }, // parseCases 兼容
    statements: object[] | null, // reconstructControlFlow(cases, entryKey) 结果
  },
  evidence: {
    snapshotId, tableBindingKey, selectorKind,
    entryKey, tableEntries, transitionCount, checks,
  },
  reason: null,
}
// 失败
{
  ok: false,
  target: null,
  evidence: { stage, tableBindingKey?, stateBindingKey?, entryKey?, detail? },
  reason: "multiple-reaching-definitions" | "mutable-binding" | ...,
}
```

#### 2.3.1 两种间接形态

- **selector-table**：`while (true) { switch (T[state]) { case <v>: ... } }`。`T` 把状态映射为 switch 标签。
  - `entrySelector = tableValue(T, entryState)`。
  - 转移 `state = <const>`：`nextSelector = tableValue(T, <const>)`。
  - 转移 `state = T[state]`：`nextSelector = tableValue(T, currentState)`。
  - 归一化结果：`cases.list` 的 key 是 **selector 值**（`switchKey` 编码，`state-key.js:2`），`entryKey` 是 `entrySelector`。
- **transition-table**：`while (true) { switch (state) { case <v>: ...; state = T[state]; ... } }`。`T` 直接给出下一状态。
  - `entryKey` 就是 `readEntry` 的结果（`entry-state.js:15`）。
  - 每个 parsed jump 的 target 由 `T[currentKey]` 或 `T[<const>]` 替换。
  - 归一化结果：`cases.list` 的 key 是状态键，`entryKey` 是入口状态键。

两种形态最终都输出 `parseCases` 兼容的 `{ list, hasDefault }`，直接喂给 `reconstructControlFlow(cases, entryKey)`（`reconstruct.js:33`）。这样支配树/自然循环/预算逻辑全部复用，不复制。

#### 2.3.2 新 resolver 必须新写的归一化函数

| 函数 | 职责 | 可复用的现有能力 |
| --- | --- | --- |
| `readIndirectSelector(switchNode, stateName, facts)` | 识别 `T[state]` / `T[state - k]` / `T[sum(states)]` 形态 | `getStaticPropertyKey`（`literal-lookup.js:68`）、`evalStateExpression`（`array-state-values.js:26`） |
| `resolveTableIndex(indexExpr, currentKey, stateName, table, facts)` | 把索引表达式归一化为具体表键；只允许状态标识符、常量、常量算术 | `evaluateConstant`（`expression/evaluator.js:6`）、`switchKey`（`state-key.js:2`） |
| `readIndirectTransition(expression, stateName, table, currentKey, facts)` | 识别 `state = T[<expr>]`，返回归一化 target key | `readStateAssignment`（`state-assignment.js:7`）的形状检查 |
| `readIndirectEntry(loopPath, binding, table, facts)` | `readEntry` + 表投影 | `readEntry`（`entry-state.js:15`）、`tableValue` |
| `parseIndirectCases(switchPath, stateName, table, facts)` | 解析 case 并在每个 case key 上求转移 | `parseCases`（`case-parser.js:15`）、`isCaseBodySafe`（`case-body-safety.js:6`） |
| `staticTableValue(init, key)` | 从数组/对象字面量取原始值或函数节点；拒绝 accessor/spread/computed/missing | `resolveArrayLiteralProperty` / `resolveObjectLiteralProperty`（`literal-lookup.js:93/130`）的边界与拒绝规则 |

`staticTableValue` 必须区分两种消费者：

- 给 `resolveIndirectCallee`：允许 `FunctionExpression` / `ArrowFunctionExpression`（新逻辑；`resolveObjectLiteralProperty` 会因 `evaluateConstant` 失败而返回 null，见 `literal-lookup.js:144-148`）。
- 给 `resolveIndirectJump`：只允许原始值（`switchKey` 非 null，`state-key.js:2`）；函数/对象/数组值一律拒绝 `unsupported-shape`。

### 2.4 失败原因枚举

`resolveIndirectCallee` 的 `reason`（P2-A 要求的 7 项在前，A2 建议扩展的在后）：

| reason | 含义 | 现有证据来源 |
| --- | --- | --- |
| `multiple-reaching-definitions` | 目标绑定/表键/状态有多个到达定义 | `binding.constantViolations`、`analysis/facts.js:307-500` 的 `NON_CONSTANT_JOIN` / `CLOSURE_WRITE` |
| `mutable-binding` | 函数/表/状态绑定可被重赋值 | `resolve-function.js:58`、`table-analysis.js:106`、`state-usage.js:17-22` |
| `getter-or-proxy` | 表含 accessor，或目标来自 Proxy | `resolve-function.js:348-372`、`table-analysis.js:198`、`literal-tables.js:240-245`；Proxy 为新扫描 |
| `call-apply-bind` | 目标函数被 `.call/.apply/.bind`、`new`、tagged template 使用 | `resolve-function.js:267-275`、`:319-326`、`:332-345` |
| `this-sensitive` | 目标体使用 `this`/`super`/`new.target`，或调用形态会改变 `this` | `expression-purity.js:13`；新 `containsThisSensitive` |
| `identity-escape` | 函数身份/name/length/prototype 可能被观测，或函数作为值逃逸 | 新 `classifyFunctionReferences`；`engine/describe.js:57` |
| `budget` | 节点/深度/实参/表项/转移数超限 | §2.1 的 budgets |
| `dynamic-scope` | 直接 eval / `with` / Function 构造器 | `globals.js:150-422`、`with-scope.js:2` |
| `unsupported-shape` | callee/函数体/参数形态不在白名单 | `resolve-function.js:106-112`、`return-expression.js:26-39` |
| `impure-argument` | 实参非常量且无法由事实证明，或求值有副作用 | `constant-arguments.js:23-88`、`evaluateConstant` |
| `uninitialized` | 实参/绑定在调用点可能处于 TDZ | `binding-initialization.js:17/113`、`free-references.js:66` |
| `non-function` | 解析结果不是函数表达式/箭头/函数声明 | `resolve-function.js:62-101`、`resolvePoolMethod:180-189` |

`resolveIndirectJump` 的 `reason`：上述 `multiple-reaching-definitions`、`mutable-binding`、`getter-or-proxy`、`identity-escape`、`budget`、`dynamic-scope`、`unsupported-shape`，再加：

| reason | 含义 | 现有证据来源 |
| --- | --- | --- |
| `dynamic-write` | 表或状态在 dispatcher 之外被写入，或写入形态未知 | `table-analysis.js:18-32/378-418`、`containsStatesWrite`（`array-state-values.js:270`）、`stateUsesAreContained`（`state-usage.js:6`） |
| `side-effectful-key` | 索引表达式含调用/赋值/外部读取，无法静态求值 | `evalStateExpression`（`array-state-values.js:26`）、`getStaticPropertyKey`（`literal-lookup.js:68`） |
| `uninitialized` | 入口状态或表读取不能证明已初始化 | `entry-state.js:15-81`、`binding-initialization.js:182` |

> 如果 P2-A 必须严格保持 7 项枚举，可把 `dynamic-scope` → `mutable-binding`、`impure-argument`/`uninitialized` → `mutable-binding`、`unsupported-shape` → `this-sensitive` 之外另设 `evidence.detail`。本文建议直接扩展枚举，避免审计时丢失原因。

---

## 3. 接受与拒绝守卫清单

### 3.1 `resolveIndirectCallee` 守卫

| # | 守卫 | 接受条件 | 拒绝 reason / code | 复用或新写 |
| --- | --- | --- | --- | --- |
| C1 | callee 形态 | Identifier 绑定到本地函数；或 MemberExpression 绑定到只读表方法 | `unsupported-shape` / `member-callee-this`、`sequence-callee`、`optional-callee` | 复用 `resolveInlineFunction`（`resolve-function.js:36`）、`resolvePoolMethod`（`:130`）；新写 `resolveTableHeldFunction` |
| C2 | 多到达定义 | `binding.constant && constantViolations.length === 0`；表键 `facts.constants.queryConstant` proven | `multiple-reaching-definitions` / `binding-reassigned`、`non-static-key` | Babel Binding + `analysis/facts.js:307-500` |
| C3 | 可变绑定 | 函数/表 binding 不可重赋值 | `mutable-binding` / `binding-reassigned`、`global-alias-write` | `resolve-function.js:58`、`:227-247`、`globals.js:456-488` |
| C4 | getter / Proxy | 表只含数据属性；无 `new Proxy` / `Proxy.revocable` | `getter-or-proxy` / `accessor`、`proxy` | `resolve-function.js:348-372`、`literal-tables.js:240-245`；Proxy 新扫描 |
| C5 | call / apply / bind | 目标函数引用只作为直接调用（或允许的表方法调用） | `call-apply-bind` / `call`、`apply`、`bind`、`new-callee`、`tagged-template` | `resolve-function.js:267-275`、`:319-326`、`:332-345`；新 `classifyFunctionReferences` |
| C6 | this 敏感 | 目标体无 `this`/`super`/`new.target`；成员 callee 只允许表方法且目标体不使用 `this` | `this-sensitive` / `this`、`super`、`new-target` | `expression-purity.js:13` 已有部分；新 `containsThisSensitive` |
| C7 | 函数身份逃逸 | 目标函数的所有引用都是调用，且不外泄值 | `identity-escape` / `argument-as-value`、`returned`、`stored`、`typeof`、`identity-comparison`、`name`、`length`、`prototype`、`toString` | 新 `classifyFunctionReferences`；参考 `isReadOnlyPool`（`resolve-function.js:249-298`） |
| C8 | 递归 / 体积 | 不引用自身绑定；表达式节点 ≤ 100；形参 ≤ 8；无嵌套内联 | `budget` / `recursive`、`budget-exhausted` | `free-references.js:47`、`expression-purity.js:3`、`constant-arguments.js:4`；新 `MAX_INLINE_DEPTH` |
| C9 | 动态作用域 | 无直接 eval / Function / `with`；不在 `with` 内 | `dynamic-scope` / `direct-eval`、`function-constructor`、`with-statement` | `globals.js:150-422`、`with-scope.js:2`、`function-inlining.js:57` |
| C10 | arguments 别名 | 目标体不引用 `arguments` | `unsupported-shape` / `arguments` | `expression-purity.js:53`、`array-state-values.js:319` |
| C11 | 形参 / arity / spread | 形参全是 Identifier；实参数与形参数一致；无 spread | `unsupported-shape` / `default-parameter`、`rest-parameter`、`arity-mismatch`、`spread` | `resolve-function.js:106-112`、`constant-arguments.js:31-39` |
| C12 | 初始化顺序 | 绑定/实参在调用点前可证明已初始化 | `uninitialized` / `tdz` | `binding-initialization.js:17/113`、`free-references.js:66` |
| C13 | 实参纯度 | 字面量，或 `facts.constants` proven 且读取无副作用 | `impure-argument` / `non-constant`、`call-argument` | `constant-arguments.js:23-88`、`evaluateConstant` |
| C14 | 函数体纯度（应用层） | 单一 return；返回表达式纯且小；可化简 | `unsupported-shape` / `multi-statement-body`、`impure-return-expression`、`not-simplifiable` | `return-expression.js:12`、`expression-purity.js:30`、`simplify-inlined-expression.js:20` |
| C15 | directive 位置 | 替换结果不会变成 directive | `unsupported-shape` / `directive-position` | `function-inlining.js:170`、`canReplaceWithStringLiteral` |

> C14/C15 属于**应用层**守卫：resolver 仍可返回 `ok:true`，由 `inlineCall` 决定是否真正替换。决策记录必须分两层：`resolve-indirect-callee` 记“身份解析”，`inline-simple-functions` 记“是否替换”。

### 3.2 `resolveIndirectJump` 守卫

| # | 守卫 | 接受条件 | 拒绝 reason / code | 复用或新写 |
| --- | --- | --- | --- | --- |
| J1 | 循环形态 | 恒真无限循环；body 是单个 switch，或 `state = T[...]` + continue | `unsupported-shape` / `unsupported-loop`、`unsupported-selector` | `loop-pattern.js:6/33` |
| J2 | 状态绑定 | `state` binding constant；所有 reads 是 discriminant/索引；所有 writes 是允许的转移 | `mutable-binding` / `state-binding-reassigned`；`dynamic-write` / `state-external-write` | `state-usage.js:6`、`entry-state.js:15` |
| J3 | 状态多定义 | 入口/转移状态唯一；无外部写入 | `multiple-reaching-definitions` / `state-multiple-definitions` | `entry-state.js:15`、`analysis/facts.js` |
| J4 | 表绑定 | 表 binding constant；无重赋值；别名链 ≤ 8 | `mutable-binding` / `table-reassigned`、`alias-depth` | `table-analysis.js:106`、`:54`、`:299-353` |
| J5 | 表只读 | 每个引用都是读取；无 mutation 方法；无逃逸 | `identity-escape` / `table-escaped`；`dynamic-write` / `table-mutated` | `table-analysis.js:378-418`、`literal-tables.js:214` |
| J6 | getter / Proxy | 表只含数据属性；无 accessor；无 Proxy | `getter-or-proxy` / `accessor`、`proxy` | `literal-lookup.js:130-156`、`literal-tables.js:240-245`；Proxy 新扫描 |
| J7 | 索引键 | 静态键，或状态/常量算术可求值；不允许调用/赋值/外部读取 | `side-effectful-key` / `non-static-index`、`call-index`、`assignment-index` | `getStaticPropertyKey`（`literal-lookup.js:68`）、`evalStateExpression`（`array-state-values.js:26`） |
| J8 | 表值 | 只允许原始状态键（`switchKey` 非 null） | `unsupported-shape` / `non-primitive-table-value` | `switchKey`（`state-key.js:2`） |
| J9 | 入口 | 入口状态可解析；经表投影后仍可解析 | `uninitialized` / `entry-not-provable` | `entry-state.js:15-81` |
| J10 | case body | 除终止符外不允许声明/abrupt/await/yield/import | `unsupported-shape` / `unsafe-case-body` | `isCaseBodySafe`（`case-body-safety.js:6`）、`isConditionSafe`（`case-parser.js:280`） |
| J11 | 状态图 | 无多入口环、无 fallthrough、无不可达带 var 的 case | `unsupported-shape` / `unsupported-graph`、`fallthrough`、`dropped-var` | `reconstruct.js:111-284` |
| J12 | 动态作用域 | 无直接 eval / `with` | `dynamic-scope` / `direct-eval`、`with-statement` | `switch-dispatcher.js:52`、`array-dispatcher.js:75-80`、`analyze-dispatcher.js:13` |
| J13 | 预算 | 表项 ≤ 4096；状态 ≤ 512；语句 ≤ 4096；转移 ≤ 1024；深度 ≤ 64 | `budget` / `budget-exhausted` | `reconstruct.js:8-9`、`array-dispatcher.js:45-47`、`constant-array.js:18` |

> `call-apply-bind` 与 `this-sensitive` 对**状态跳转表**不适用（表值是原始状态键，不是函数）；如果表值是函数，直接走 J8 的 `non-primitive-table-value`，不要尝试当 callee 解析。对 `resolveIndirectCallee` 才需要 C5/C6。

### 3.3 两个 resolver 都不负责的事

- **闭环境等价 / fuzz / 回退**：由 `packages/restore/src/restore.ts:136-175`、`:387-420` 的 `decideStatus` 和 `packages/engine/src/equivalence.ts` 负责；resolver 只做静态裁决。
- **AST 改写**：`resolveIndirectCallee` 只返回 `targetPath`；替换仍在 `function-inlining.js:174`。`resolveIndirectJump` 只返回 `target.statements`；替换仍在 `switch-dispatcher.js:75`。
- **契约检查**：`programBindings` 由 `model/contract.js:17-24/50-53` 在 rebuild 后统一检查；resolver 不直接写契约。

---

## 4. 需要新增的成对语料 case

### 4.1 命名与目录约定

按 P2-C（`docs/capability-enhancement-parallel-plan.md:458`、`:468`）：

- 新建 `packages/verification/src/reconstruction/cases/index.ts`：自动发现，导出 `CASES`；每个能力提交一个模块，不改 `generator.js` 以外的人的文件。
- 在 `packages/verification/src/reconstruction/generator.ts` 新增：
  - `generateIndirectCallCase({ seed, index })` → `kind: "indirect-call"`；
  - `generateIndirectJumpCase({ seed, index })` → `kind: "indirect-jump"`。
- case 返回形状与 `generateCffCase`（`generator.js:189-242`）一致：`{ id, kind, variant, tier: "tested", original, obfuscated, config, provenance }`；`provenanceOf` 复用 `generator.js:296-304`。
- 程序级 canonical 由 `restoreProgram(original).code === restoreProgram(obfuscated).code` 判定（`packages/verification/src/reconstruction/benchmark.ts:359-398`）。拒绝 case 不要求 canonical 相等，断言 `restoreProgram(obfuscated).code` 保留 `switch`/`while`，并断言 decision log 出现对应 `reject`。
- 所有 case 必须是 **script**，不能是 ESM；否则 `restore.js:136/349` 会走 `module-source-not-executable` 并回退。

### 4.2 间接调用 case（`generateIndirectCallCase`）

| case 名 | original 形态 | obfuscated 形态 | 预期 canonical | verdict | 期望 reason / check-code |
| --- | --- | --- | --- | --- | --- |
| `indirect-call/object-pool-static-key` | `const T = { a: x => x + 1 }; console.log(T.a(1));` | `const T = { a: x => x + 1 }; const k = "a"; console.log(T[k] (1));` | `console.log(2);`（T 声明保留） | accept | `reason:null` / `check:"immutable-binding"`、`code:null` |
| `indirect-call/object-pool-numeric-key` | `const T = { 0: x => x + 1 }; console.log(T[0] (1));` | `const T = { 0: x => x + 1 }; const i = 0; console.log(T[i] (1));` | `console.log(2);` | accept | 同上，`evidence.code:"constant-key"` |
| `indirect-call/array-table-index` | `const T = [x => x + 1]; console.log(T[0] (1));` | `const T = [x => x + 1]; const i = 0; console.log(T[i] (1));` | `console.log(2);` | accept（新能力） | `check:"read-only-table"` |
| `indirect-call/factory-table` | `function make(){ return { a: x => x + 1 }; } const T = make(); console.log(T.a(1));` | 同左，`const k = "a"; console.log(T[k] (1));` | `console.log(2);` | accept（新能力） | `check:"read-only-table"`、`code:"factory-table"` |
| `indirect-call/alias-table` | `const T = { a: x => x + 1 }; const U = T; console.log(U.a(1));` | 同左，`const k = "a"; console.log(U[k] (1));` | `console.log(2);` | accept | `check:"read-only-table"` |
| `indirect-call/pure-offset-call-through` | `function w(a,b){ return dec(b - 96, a); } console.log(w("x", 336));` | `function w(a,b){ return dec(b - 96, a); } const k = w; console.log(k("x", 336));` | `console.log(240);` | accept | `check:"callee-resolved"` |
| `indirect-call/refuse-mutable-table` | `let T = { a: x => x + 1 }; console.log(T.a(1));` | `let T = { a: x => x + 1 }; T = other; console.log(T.a(1));` | obfuscated 原样 | refuse | `mutable-binding` / `check:"immutable-binding"`、`code:"table-reassigned"` |
| `indirect-call/refuse-multiple-key-defs` | `const T = { a: x => x + 1, b: x => x + 2 }; console.log(T.a(1));` | `const T = ...; let k = "a"; if (c) k = "b"; console.log(T[k] (1));` | obfuscated 原样 | refuse | `multiple-reaching-definitions` / `check:"unique-reaching-definition"`、`code:"non-static-key"` |
| `indirect-call/refuse-getter` | `const T = { a: x => x + 1 }; console.log(T.a(1));` | `const T = { get a(){ return x => x + 1; } }; console.log(T.a(1));` | obfuscated 原样 | refuse | `getter-or-proxy` / `check:"no-accessor-or-proxy"`、`code:"accessor"` |
| `indirect-call/refuse-proxy` | `const T = { a: x => x + 1 }; console.log(T.a(1));` | `const T = new Proxy({ a: x => x + 1 }, {}); console.log(T.a(1));` | obfuscated 原样 | refuse | `getter-or-proxy` / `code:"proxy"` |
| `indirect-call/refuse-call-apply-bind` | `const T = { a: x => x + 1 }; console.log(T.a(1));` | `const T = { a: x => x + 1 }; console.log(T.a.call(null, 1));` | obfuscated 原样 | refuse | `call-apply-bind` / `check:"call-only-references"`、`code:"call"` |
| `indirect-call/refuse-this-sensitive` | `const T = { a: function (x) { return this.y + x; } }; console.log(T.a(1));` | 同左，`console.log(T["a"] (1));` | obfuscated 原样 | refuse | `this-sensitive` / `check:"this-insensitive"`、`code:"this"` |
| `indirect-call/refuse-identity-escape` | `const T = { a: x => x + 1 }; console.log(T.a(1));` | `const T = { a: x => x + 1 }; consume(T.a); console.log(T.a(1));` | obfuscated 原样 | refuse | `identity-escape` / `check:"no-identity-escape"`、`code:"argument-as-value"` |
| `indirect-call/refuse-identity-name` | 同上 | `const T = { a: x => x + 1 }; console.log(T.a.name);` | obfuscated 原样 | refuse | `identity-escape` / `code:"name"` |
| `indirect-call/refuse-arity` | `const T = { a: x => x + 1 }; console.log(T.a(1));` | `const T = { a: x => x + 1 }; console.log(T.a(1, 2));` | obfuscated 原样 | refuse | `unsupported-shape` / `check:"argument-purity"`、`code:"arity-mismatch"` |
| `indirect-call/refuse-spread` | 同上 | `const T = { a: x => x + 1 }; const xs = [1]; console.log(T.a(...xs));` | obfuscated 原样 | refuse | `unsupported-shape` / `code:"spread"` |
| `indirect-call/refuse-uninitialized` | `const T = { a: x => x + 1 }; console.log(T.a(1));` | `const T = { a: x => x + 1 }; console.log(T.a(x)); let x = 1;` | obfuscated 原样 | refuse | `uninitialized` / `check:"initialization-order"`、`code:"tdz"` |
| `indirect-call/refuse-budget` | `const T = { a: x => x + 1 }; console.log(T.a(1));` | 目标体节点数 > 100，例如 `x => [1,2,...100 项].length + x` | obfuscated 原样 | refuse | `budget` / `check:"within-budget"`、`code:"budget-exhausted"` |
| `indirect-call/refuse-dynamic-scope` | `const T = { a: x => x + 1 }; console.log(T.a(1));` | `with (o) { console.log(T.a(1)); }` | obfuscated 原样 | refuse | `dynamic-scope` / `check:"dynamic-scope-clean"`、`code:"with-statement"` |

> 每个 accept case 必须同时断言 decision log：resolver accept + `inline-simple-functions` accept；每个 refuse case 断言 resolver reject，并断言最终输出仍保留间接调用形态。

### 4.3 间接跳转 case（`generateIndirectJumpCase`）

| case 名 | original 形态 | obfuscated 形态 | 预期 canonical | verdict | 期望 reason / check-code |
| --- | --- | --- | --- | --- | --- |
| `indirect-jump/selector-table-linear` | `function run(){ log.push("a"); log.push("b"); return "done"; }` | `function run(){ const J=[1,2,3]; var s=0; while(true){ switch(J[s]){ case 1: log.push("a"); s=1; continue; case 2: log.push("b"); s=2; continue; case 3: return "done"; } } }` | `function run() { log.push("a"); log.push("b"); return "done"; }` | accept | `reason:null` / `check:"unique-table-and-state"`、`code:null` |
| `indirect-jump/transition-table-linear` | `function run(){ log.push("a"); log.push("b"); return "done"; }` | `function run(){ const J=[1,2,3]; var s=0; while(true){ switch(s){ case 0: log.push("a"); s=J[s]; continue; case 1: log.push("b"); s=J[s]; continue; case 2: return "done"; } } }` | 同上 | accept | `check:"unique-table-and-state"` |
| `indirect-jump/entry-through-table` | `function run(){ log.push("a"); return "done"; }` | `function run(){ const J=[2,3]; var s=0; while(true){ switch(J[s]){ case 2: log.push("a"); s=1; continue; case 3: return "done"; } } }` | `function run() { log.push("a"); return "done"; }` | accept | `check:"unique-table-and-state"`、`code:"entry-projected"` |
| `indirect-jump/diamond-through-table` | `function run(x){ if (x) log.push("a"); else log.push("b"); return "done"; }` | `function run(x){ const J=[1,2,3]; var s=0; while(true){ switch(J[s]){ case 1: if(x) s=1; else s=2; continue; case 2: log.push("a"); s=2; continue; case 3: log.push("b"); return "done"; } } }`（按实际构造调整） | 结构化 `if/else` + `return "done"` | accept | `check:"unique-table-and-state"` |
| `indirect-jump/refuse-mutable-table` | 同 accept original | `let J=[1,2,3]; J[0]=9; ...` | obfuscated 原样，保留 `while`/`switch` | refuse | `mutable-binding` / `check:"immutable-binding"`、`code:"table-reassigned"` |
| `indirect-jump/refuse-table-mutated` | 同 accept original | `const J=[1,2,3]; J.push(4); ...` | obfuscated 原样 | refuse | `dynamic-write` / `check:"no-dynamic-write"`、`code:"table-mutated"` |
| `indirect-jump/refuse-table-escaped` | 同 accept original | `const J=[1,2,3]; consume(J); ...` | obfuscated 原样 | refuse | `identity-escape` / `check:"no-identity-escape"`、`code:"table-escaped"` |
| `indirect-jump/refuse-multiple-state-defs` | 同 accept original | `var s=0; if (c) s=1; while(true){ switch(J[s]){...} }` | obfuscated 原样 | refuse | `multiple-reaching-definitions` / `check:"unique-reaching-definition"`、`code:"state-multiple-definitions"` |
| `indirect-jump/refuse-getter` | 同 accept original | `const J={ get 0(){ return 1; }, 1:2, 2:3 }; ... switch(J[s])...` | obfuscated 原样 | refuse | `getter-or-proxy` / `check:"no-accessor-or-proxy"`、`code:"accessor"` |
| `indirect-jump/refuse-proxy` | 同 accept original | `const J=new Proxy([1,2,3],{}); ...` | obfuscated 原样 | refuse | `getter-or-proxy` / `code:"proxy"` |
| `indirect-jump/refuse-dynamic-index` | 同 accept original | `switch(J[f()])` 或 `switch(J[s++])` | obfuscated 原样 | refuse | `side-effectful-key` / `check:"static-selector"`、`code:"call-index"`/`"assignment-index"` |
| `indirect-jump/refuse-non-primitive-value` | 同 accept original | `const J=[1, {x:2}, 3]; ...` | obfuscated 原样 | refuse | `unsupported-shape` / `check:"supported-shape"`、`code:"non-primitive-table-value"` |
| `indirect-jump/refuse-uninitialized-entry` | 同 accept original | `var s; while(true){ switch(J[s]){...} }` | obfuscated 原样 | refuse | `uninitialized` / `check:"entry-provable"`、`code:"entry-not-provable"` |
| `indirect-jump/refuse-budget` | 同 accept original | 表长 > 4096，或转移 > 1024，或语句 > 4096 | obfuscated 原样 | refuse | `budget` / `check:"within-budget"`、`code:"budget-exhausted"` |
| `indirect-jump/refuse-dynamic-scope` | 同 accept original | dispatcher 外有 `eval("...")` 或 `with` | obfuscated 原样 | refuse | `dynamic-scope` / `check:"dynamic-scope-clean"`、`code:"direct-eval"`/`"with-statement"` |
| `indirect-jump/refuse-fallthrough` | 同 accept original | case 0 无 `break/continue` 直接落入 case 1 | obfuscated 原样 | refuse | `unsupported-shape` / `check:"supported-graph"`、`code:"fallthrough"` |

> 对 accept case，`restoreProgram(original).code` 与 `restoreProgram(obfuscated).code` 必须逐字节相同（`benchmark.js:359-398`）。对 refuse case，不要求 canonical 相等；必须断言 `restoreProgram(obfuscated).code` 仍包含 `switch`/`while`，且 decision log 有对应 reject。

---

## 5. 与 Phase 1 decision 记录的接入点

### 5.1 A0 契约（已落地）

`packages/restore/src/model/decision.ts` 已存在；Phase 2 直接使用其运行期接口，不要再自建日志：

```js
createDecisionLog({ maxDecisions }); // decision.js:44
recordDecision(log, {
  pass,
  kind,
  nodeType,
  start,
  end,
  ordinal,
  path,
  verdict: "accept" | "reject" | "defer",
  check,
  code,
  evidenceHash,
  evidence,
  scope,
}); // decision.js:71
summarizeDecisions(log); // decision.js:115
decisionHash(log, binding); // decision.js:143
toAudit(log, { full, binding }); // decision.js:163
```

约束（`decision.js:192-268`）：`pass` / `kind` / `nodeType` / `check` 必须是非空字符串；`ordinal` 必须是整数；`start/end` 必须同时存在或同时为 null；两者都缺失时 `path` 必须是非空字符串；`evidence` / `scope` 必须是纯 JSON（`:343-387` 会拒绝函数、symbol、bigint、非有限数字、NodePath/AST）；`evidenceHash` 必须是非空字符串。`anchorId` 由 `{ pass, kind, nodeType, start, end, ordinal, path }` 的 canonical JSON 哈希得到（`:228-236`），因此 §5.4 的 `path` 规则必须稳定。

`stats.js` 已增加转发点：`createStats()` 内含 `decisions`（`stats.js:24-39`），`recordDecision(stats, decision)` 转发到 `stats.decisions`（`:51-53`）。注意 `snapshotStats()` 故意不输出 `decisions`（`:74-90`），聚合方必须直接读取 `stats.decisions`，不能从 snapshot 里取。Phase 2 仍受 Gate G1 约束（`docs/capability-enhancement-parallel-plan.md:452`）。

### 5.2 resolver 裁决记录表

| 接入点 | 文件:行（建议新增） | `pass` | `kind` | `check` | `code` |
| --- | --- | --- | --- | --- | --- |
| 直接 callee 解析成功 | `indirect-callee.js` 的 `resolveIndirectCallee` 返回前 | `resolve-indirect-callee` | `callee-resolution` | `immutable-binding` 或 `callee-resolved` | `null` |
| 表方法解析成功 | 同上 | `resolve-indirect-callee` | `callee-resolution` | `read-only-table` | `null` |
| 多定义 / 非常量键 | 同上，`queryKey` 失败分支 | `resolve-indirect-callee` | `callee-resolution` | `unique-reaching-definition` | `binding-reassigned` / `non-static-key` |
| 可变绑定 / 全局别名 | 同上，taint 分支 | `resolve-indirect-callee` | `callee-resolution` | `immutable-binding` | `binding-reassigned` / `global-alias-write` |
| accessor / Proxy | 同上，表值分支 | `resolve-indirect-callee` | `callee-resolution` | `no-accessor-or-proxy` | `accessor` / `proxy` |
| call/apply/bind/new/tagged | 同上，`classifyFunctionReferences` 分支 | `resolve-indirect-callee` | `callee-resolution` | `call-only-references` | `call` / `apply` / `bind` / `new-callee` / `tagged-template` |
| this / super / new.target | 同上，`containsThisSensitive` 分支 | `resolve-indirect-callee` | `callee-resolution` | `this-insensitive` | `this` / `super` / `new-target` |
| 身份逃逸 | 同上 | `resolve-indirect-callee` | `callee-resolution` | `no-identity-escape` | `argument-as-value` / `returned` / `stored` / `typeof` / `identity-comparison` / `name` / `length` / `prototype` / `toString` |
| 递归 / 预算 | 同上 | `resolve-indirect-callee` | `callee-resolution` | `within-budget` | `recursive` / `budget-exhausted` |
| 动态作用域 | 同上 | `resolve-indirect-callee` | `callee-resolution` | `dynamic-scope-clean` | `direct-eval` / `function-constructor` / `with-statement` |
| 跳转解析成功 | `indirect-jump.js` 的 `resolveIndirectJump` 返回前 | `resolve-indirect-jump` | `jump-resolution` | `unique-table-and-state` | `null` |
| 状态/表可变 | 同上 | `resolve-indirect-jump` | `jump-resolution` | `immutable-binding` | `state-binding-reassigned` / `table-reassigned` |
| 表被写/逃逸 | 同上 | `resolve-indirect-jump` | `jump-resolution` | `no-dynamic-write` / `no-identity-escape` | `table-mutated` / `table-escaped` |
| accessor / Proxy | 同上 | `resolve-indirect-jump` | `jump-resolution` | `no-accessor-or-proxy` | `accessor` / `proxy` |
| 动态索引 | 同上 | `resolve-indirect-jump` | `jump-resolution` | `static-selector` | `non-static-index` / `call-index` / `assignment-index` |
| 非原始表值 | 同上 | `resolve-indirect-jump` | `jump-resolution` | `supported-shape` | `non-primitive-table-value` |
| 入口不可证明 | 同上 | `resolve-indirect-jump` | `jump-resolution` | `entry-provable` | `entry-not-provable` |
| 图形态不支持 | 同上 | `resolve-indirect-jump` | `jump-resolution` | `supported-graph` | `fallthrough` / `unsupported-graph` / `dropped-var` |
| 预算 | 同上 | `resolve-indirect-jump` | `jump-resolution` | `within-budget` | `budget-exhausted` |

### 5.3 应用层裁决记录表（现有 pass 的每个返回点）

`function-inlining.js` 的 `inlineCall` 当前在每个守卫处静默 `return`。P2-E 应在下列行补 `reject` 记录（通过 `stats.decisions` / 传入的 `log`）：

| 行 | 守卫 | `check` | `code` |
| --- | --- | --- | --- |
| `function-inlining.js:57-59` | 调用点在 `with` 内 | `dynamic-scope-clean` | `with-statement` |
| `function-inlining.js:67-69` | callee 无法解析 | `callee-resolved` | resolver `reason` |
| `function-inlining.js:73-75` | 函数定义在 `with` 内 | `dynamic-scope-clean` | `with-statement` |
| `function-inlining.js:79-85` | 绑定初始化顺序 | `initialization-order` | `tdz` |
| `function-inlining.js:87-94` | 非单一 return | `supported-shape` | `multi-statement-body` |
| `function-inlining.js:96-109` | 返回表达式不纯 | `impure-body` | `impure-return-expression` |
| `function-inlining.js:121-131` | 自由引用失败 | `capture-free` / `recursive` / `immutable-binding` | `capture` / `recursive` / `binding-reassigned` |
| `function-inlining.js:133-141` | 实参节点不可用 | `argument-purity` | `arity` / `spread` / `non-constant` |
| `function-inlining.js:147-154` | 替换失败 | `supported-shape` | `substitution-failed` |
| `function-inlining.js:158-167` | 无法化简 | `supported-shape` | `not-simplifiable` |
| `function-inlining.js:170-172` | directive 位置 | `directive-position` | `directive-position` |
| `function-inlining.js:174` | 成功回写 | `callee-resolved` | `null`（accept） |

`switch-dispatcher.js:60-62` 的三个分析器都返回 `Statement[]|null`，无法区分原因。P2-F 建议**不改现有签名**，新增：

```js
// 新 wrapper，放在 indirect-jump.js 或对应分析文件（由 P2-F 决定 owner）
analyzeDispatcherDetailed(loopPath, facts) -> { ok, statements, reason, evidence }
analyzeArrayDispatcherDetailed(loopPath, facts) -> { ok, statements, reason, evidence }
resolveIndirectJump(loopPath, facts) -> §2.3
```

`switch-dispatcher.js:60-62` 按 `resolveIndirectJump -> analyzeDispatcherDetailed -> analyzeArrayDispatcherDetailed` 顺序尝试，并在 `:70-76` 替换前记 accept、在所有失败分支记 reject。这样：

- `analyzeDispatcher` / `analyzeArrayDispatcher` 的现有导出和测试（`packages/verification/src/control-flow.test.ts`）保持不变。
- 每个循环最多产生一条 `resolve-indirect-jump` reject 或一条 `restore-switch-dispatchers` accept，不会出现“静默跳过”。

### 5.4 anchor / evidenceHash / path 规则

- `nodeType`：callee 用 `calleePath.node.type`；jump 用 `loopPath.node.type`（`WhileStatement`/`ForStatement`）。
- `start/end`：callee 用 `calleePath.node.start/end`；jump 用 `loopPath.node.start/end`。若节点已被前置 pass 替换导致 `start/end` 缺失，必须使用稳定 `path`（A0 规则，`docs/capability-enhancement-parallel-plan.md:167-168`）。
- `ordinal`：同一 `pass/kind/nodeType/start/end/path` 下按 AST 遍历顺序递增；多次内联同一 callee 的不同调用点用各自 `start/end` 区分。
- `path` 建议格式：
  - callee：`${pass}/${bindingKey}/${start}:${end}/${ordinal}`
  - jump：`${pass}/${tableBindingKey}/${loopStart}:${loopEnd}/${variant}/${ordinal}`
  - `bindingKey` 用 `${binding.kind}:${binding.identifier.name}:${binding.path.node.start}`（与 `analysis/facts.js` 的 `bindingKey` 语义一致，见 `:372-377`、`:485-497`）。
- `evidenceHash`：对 `{ snapshotId, bindingKey, targetStart, targetEnd, calleeKind, tableKey, variant, entryKey }` 做 `sha256(stableStringify(...))`（`packages/engine/src/hash.ts` 的 `sha256`；`packages/verification/src/reconstruction/generator.ts:296-304` 的 `provenanceOf` 是同一模式）。
- `evidence` 不得包含 AST 节点或 Babel Binding；只放可序列化的 `bindingKey`、span、键、原因码、引用位置列表。
- `scope`：`{ functionStart, functionEnd }` 或 `{ program: true }`；用于 A0 的 anchor 稳定性和冲突聚合。

### 5.5 聚合点

- `stats.js:24-39`：`createStats()` 已包含 `decisions`；pass 持有 `stats` 时用 `recordDecision(stats, decision)`（`stats.js:51-53`）；resolver 若直接持有 log，则用 `recordDecision(log, decision)`（`decision.js:71`）。
- `rebuild.js:180-193`：已实现 `audit.adjudication = toAudit(stats.decisions, { full, binding })`，binding 为 `{ inputHash, sourceType, resolvedSourceType, stopReason, converged }`；`rebuild.js:204-209` 以非枚举 `decisionLog` 暴露同一份内存日志。
- `restore.js:96-117`、`:189-234`：已把 rebuild 的 `decisionLog` 与 reduction 日志合并，加 fuzz decision，再用 `toAudit(decisionLog, { full, binding })` 输出顶层 `audit.adjudication`；binding 为 `{ inputHash, outputHash, configHash, environmentHash }`。Phase 2 的 resolver 决策只要进入 rebuild stats，就会自动被这里合并，不需要在 restore 层重复记录。
- `verified-reduction.js:59-76`、`:155`、`:211-291`：已实现 `recordReductionDecision(decisions, candidate, outcome)`；`options.decisions` 为 log 时才写入。Phase 2 的间接 callee 解析应在 reduction 候选生成前完成，避免 reduction 对未解析的间接调用做盲替换。
- `rebuild.js:603-630`：`buildProofs` 仍只有三条静态证明；Phase 2 不需要新增 proof id，但应在 `audit.adjudication.full` 中输出每个 accept/reject 的 `check/code`。

---

## 6. 复用 vs 新写

### 6.1 可直接复用（不复制逻辑）

| 能力 | 文件:行 |
| --- | --- |
| 全局 taint / 成员写 / 动态作用域 | `packages/core/src/utils/globals.ts:130`、`:456`、`packages/core/src/utils/scope.ts:125` |
| 直接函数解析 | `inline/resolve-function.js:36`、`:106` |
| 对象池解析 | `inline/resolve-function.js:130`、`:249`、`:305`、`:332`、`:348` |
| 返回表达式 / 纯度 | `inline/return-expression.js:12`、`inline/expression-purity.js:30` |
| 自由引用 / 捕获 / 递归 | `inline/free-references.js:18` |
| 初始化顺序 | `inline/binding-initialization.js:17`、`:113`、`:182` |
| 实参常量证明 | `inline/constant-arguments.js:23` |
| call-through 形态 | `inline/identity-call-through.js:17`、`:67` |
| 表达式替换 / 化简 | `inline/substitute-expression.js:9`、`inline/simplify-inlined-expression.js:20` |
| `with` 判定 | `inline/with-scope.js:2` |
| 表安全分析（原始值表） | `reference/table-analysis.js:75`、`:356`、`:378` |
| 静态键 / 只读读取 | `expression/literal-lookup.js:14`、`:68`、`:93`、`:130`、`:159` |
| 常量数组 / slice | `expression/constant-array.js:26` |
| 循环形态 | `control-flow/loop-pattern.js:6`、`:33` |
| 入口状态 | `control-flow/entry-state.js:15` |
| case 解析 / body 安全 | `control-flow/case-parser.js:15`、`:280`、`control-flow/case-body-safety.js:6` |
| 转移赋值 / 状态键 | `control-flow/state-assignment.js:7`、`control-flow/state-key.js:2` |
| 状态包含性 | `control-flow/state-usage.js:6` |
| 支配 / 后支配 | `control-flow/dominator-tree.js:44`、`:89` |
| 控制流重建 | `control-flow/reconstruct.js:33` |
| 向量求值 / 重写 / 写入检测 | `control-flow/array-state-values.js:26`、`:167`、`:270`、`:319` |
| 语句替换 | `statement/statement.js:40` |
| 常量事实 | `transformer/analysis/facts.js:69`、`:81`、`:307`；`op-facts.js:30`、`:45` |
| 决策契约 | `packages/restore/src/model/decision.ts:44/71/115/143/163`；转发 `packages/restore/src/model/stats.ts:24-53` |

### 6.2 必须新写

| 新能力 | 建议位置 | 原因 |
| --- | --- | --- |
| `IndirectFacts` / `createIndirectFacts` | `inline/indirect-callee.js` | 现有 `facts.js` 只回答常量值，不包含 taint / memberWrites / Proxy / 预算 |
| `resolveIndirectCallee` | 同上 | 现有 `resolveInlineFunction` / `resolvePoolMethod` 没有统一结果、原因和事实接入 |
| `resolveTableHeldFunction` | 同上 | `resolvePoolMethod` 只支持 ObjectExpression（`resolve-function.js:172`），不支持数组/工厂/别名 |
| `staticTableValue` | 同上 | `resolveArrayLiteralProperty` / `resolveObjectLiteralProperty` 只返回原始常量（`literal-lookup.js:93/130`），无法返回函数节点 |
| `classifyFunctionReferences` | 同上 | 现有 `isReadOnlyPool` 只扫表容器，不扫目标函数绑定本身的 call/apply/bind/new/identity 逃逸 |
| `containsThisSensitive` | 同上 | `isPureSmallExpression` 只扫返回表达式（`expression-purity.js:5-24`），多语句函数体需要独立扫描 |
| `resolveTableReason` / `explainSafeLiteralTable` | 同上 | `analyzeSafeLiteralTable` 只返回 null（`table-analysis.js:75`），没有原因 |
| `resolveIndirectJump` | `control-flow/indirect-jump.js` | 现有 dispatcher 只认直接标量/向量，不认 `T[state]` / `state=T[state]` |
| `readIndirectSelector` | 同上 | 现有 `analyze-dispatcher.js:29-33` 要求 discriminant 是 Identifier |
| `readIndirectTransition` / `resolveTableIndex` | 同上 | `readStateAssignment` 只接受 `state = <const>`（`state-assignment.js:7-27`），不接受 `state = T[...]` |
| `readIndirectEntry` | 同上 | `readEntry` 不处理表投影入口（`entry-state.js:15-81`） |
| `parseIndirectCases` / `buildNormalizedCases` | 同上 | 需要把两种间接形态归一化成 `parseCases` 兼容结构（`case-parser.js:15`） |
| `analyzeDispatcherDetailed` / `analyzeArrayDispatcherDetailed` | `indirect-jump.js` 或 P2-F 指定文件 | 现有分析器返回 `Statement[] | null`，无法记录 reject 原因 |
| `packages/verification/src/reconstruction/cases/index.ts` + `generateIndirectCallCase` + `generateIndirectJumpCase` | `packages/verification/src/reconstruction/` | P2-C 的自动发现约定；避免所有能力都改 `generator.js` |

---

## 7. 未决风险

1. **`facts` 命名冲突**：`packages/restore/src/transformer/analysis/facts.ts:69` 已导出 `createAnalysisFacts`，其返回值常被简称为 `facts`。Phase 2 若直接把 resolver 参数命名为 `facts`，会和现有常量事实接口混淆。本文建议用 `IndirectFacts` 并在文档/测试中显式区分。
2. **函数身份 / name / length 的观测面**：`packages/engine/src/describe.ts:57` 会在函数值被返回/打印时指纹 `[function name/length]`；`docs/capability-enhancement-parallel-plan.md:27` 又把 name/length 列为验证器不观测项。两者需要 A1 的 `docs/observation-gaps.md` 给出最终结论。在结论落地前，C7 必须 fail-closed：只要函数引用可能被观测（name/length/prototype/toString/identity 比较/作为值传递），一律 `identity-escape`。
3. **`analyzeSafeLiteralTable` 不能用于函数表**：`isSafeTableReference` 在 `table-analysis.js:409-415` 会把 `T.f(...)` 判为不安全；如果 P2-A 误用它，所有对象池间接调用都会被拒绝。必须复用 `isReadOnlyPool`（`resolve-function.js:249-299`），并为数组/工厂表新写等价扫描。
4. **工厂表 / 别名表的覆盖**：`resolvePoolMethod` 只支持 `ObjectExpression`（`resolve-function.js:172`）；`table-analysis.js:132-151`、`:157-187` 已支持工厂和别名。新 resolver 必须自己组合这两套逻辑，存在守卫漂移风险；建议为 `resolveTableHeldFunction` 写独立 accept/refuse 测试（§4.2）。
5. **间接转移求值**：`readStateAssignment` 只接受常量（`state-assignment.js:7-27`）；`state = T[state]` / `state = T[state - 1]` 需要新的标量求值器。若实现不当，容易在求值顺序或副作用上引入偏差；J7 必须只允许“状态标识符 + 常量 + 常量算术”，其余 `side-effectful-key`。
6. **多语句 / 递归内联**：现有 `getReturnExpressionPath` 只接受单一 return（`return-expression.js:12-39`），`inlineCall` 也以此为前提（`function-inlining.js:87-94`）。Phase 2 初期应保持“单一 return / call-through”范围；多语句内联需要新的预算、变量提升和 completion value 守卫，不在 A2 的 resolver 接口内。
7. **决策接入不改签名**：`analyzeDispatcher` / `analyzeArrayDispatcher` 当前返回 `Statement[]|null`（`analyze-dispatcher.js:12-64`、`array-dispatcher.js:54-68`），直接改成 `{ ok, statements, reason }` 会破坏 `packages/verification/src/control-flow.test.ts` 和 `switch-dispatcher.js:60-62`。P2-F 应新增 `*Detailed` wrapper，保持现有导出不变。
8. **`programBindings` 契约**：`model/contract.js:23`、`:50-53` 要求顶层绑定集合不变。间接调用内联本身不会删除顶层函数声明，但后续 B3 deadBindings 可能在函数不再被引用时删除它；Phase 2 的 accept 决策应把“目标函数仍被保留”作为证据，不要假设后续 pass 一定保留。
9. **ESM 回退**：`restore.js:136`、`:349` 对 ESM 输入走 `module-source-not-executable`；§4 的所有 case 必须是 script。若 generator 误生成 `export`/`import`，等价验证不会执行，决策记录会显示 accept 但最终 `status: "reverted"`，测试会误判。
10. **Gate G1 依赖**：Phase 2 必须在 Phase 1 C4 ACCEPTED 后启动（`docs/capability-enhancement-parallel-plan.md:452`）。A0 契约已落地且与本文 §5.1 对齐；若后续 C3/C4 调整 `decision.js` 的字段或 `stats.js` 的转发方式，§5.2/§5.3 的 `check/code` 映射需要重新核对。
