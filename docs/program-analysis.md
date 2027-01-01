# 程序分析引擎

**静态分析回答哪些程序事实有证据支持。具体改写由使用这些事实的 pass 决定。** `packages/analysis/src` 不执行输入，也不修改 AST。遇到未知项或预算截断时，分析必须显式报告，调用方不能据此推断删除安全或行为等价。

```text
交付目标：把“可证明的事实”和“不可判定的未知”分开，供 rebuild / restore / clean 保守消费
│
├── 1. MECE 分层  按回答的问题划分层与模块，以 taxonomy 的 ANALYSIS_LAYERS 为准
├── 2. 证据与报告 稳定的分层报告、跨层交叉验证、快照事实与显式 limitations
└── 3. 失败边界   complete=false / truncated / unknown 必须降级，预算耗尽不得冒充证明
```

`packages/analysis/src` 为代码清理器提供只读的程序分析。它不执行输入、不修改 AST，也不替 pass 做删除决定；它把“可证明的事实”和“不可判定的未知”分开，
让 `rebuild` / `restore` / `clean` 能在保守前提下使用更多证据。

**选择报告：** 查看分层事实用 `analyzeProgram()`；需要从分支追到定义或检查反例时，用[洞察引擎](insight-engine.md)的 `investigate()`。路径内剪枝不能证明全局不可达，预测输入也不能替代运行时观察。

> **CJIR 规格（MLIR 形状的 IR 升级）**：见 [`analysis-ir.md`](analysis-ir.md)。该文档已是 **v2 规格**（可逆的结构化 IR，参考 google/jsir）；v2 已落地：`buildProgramIR` 构建共享的 `ModuleIR` 与调用投影（`IR_VERSION = 2`）；v1 的注解合同及其历史决策留在该文档附录 A。设计理由见 [`analysis-ir-design.md`](analysis-ir-design.md)，交付顺序见 [`analysis-ir-development-plan.md`](analysis-ir-development-plan.md)。
>
> **CPG 投影**：`analyzeProgram(source, { cpg: true })` 会附加 `report.cpg`（节点 / 边 / 统计 / 完整性），CLI 入口是 `--analyze --cpg`。
> 它是只读投影与编排基础设施，不是新的分析层；默认报告不包含该键。 Schema、CDG / DUG 语义与切片 API 见 [`cpg.md`](cpg.md)。
>
> **洞察引擎**：`investigate(source)` 在**一次**分析运行之上生成洞察、探针 / 模糊测试 / concolic 计划、解释与裁决；
> 程序混合分析是它的子集。八动词能力分类、CFA / 约束 / 类型 / probe 内核与边界见 [`insight-engine.md`](insight-engine.md)。

## Cut 0 实施状态

`js.call` + `eff` 的单一权威提取已完成。效果格、调用形状 / 解析 / 调用边界各由哪个模块拥有，以及它们在 taxonomy 中的基础设施登记，以 `packages/analysis/src/taxonomy.ts`、`packages/verification/src/analysis/taxonomy.test.ts` 与本体为准。

`analyzeProgram()` 的报告字段与顺序保持不变；第八 / 九轮起部分更严格语义（如 `dataflow.complete` 与 CPG completeness）会改变默认报告中的 `complete` 值，`packages/verification/src/analysis/fixtures/analyze-golden.json` 已同步。`o.m()` 在 callgraph 解析为 `method`、在 abstract 仍计为 `unresolved`，这是两层回答不同问题；Cut 0 只统一形状 / 效果 / 解析 / 失效的实现，不强行统一语义。`buildCallOps`（IR-0a）与 `verifyOps`（IR-0b）已落地：`js.call` 是第一个生产 op，callgraph 消费它并在构建时运行 verifier，失败的 `ir/*` 结构诊断并入 `limitations` 并置 `complete=false`。`js.tagged_template` 同样经 `buildCallOps` 进入 callgraph；按 op 名查询的 registry 仍延后到出现需要它的消费者时。分析模块行数由 `packages/verification/src/analysis/loc-budget.test.ts` 的硬预算约束；该测试注释记录了 CJIR 与 TypeScript 迁移导致的基线增量及原因。

## 为什么需要它

现有清理器的结构删除只依赖三类局部证明：纯表达式、常量测试、零引用绑定。
这已经足以处理大量混淆，但对以下问题没有统一答案：

- 一个变量在某点是否仍然活跃？
- 两条分支汇合后，某个定义是否仍然可达？
- 一个条件在抽象值上是否恒真 / 恒假？
- 哪些路径在符号约束下根本不可行？
- 敏感值是否从 source 流到了 sink？
- 调用点到底会进入哪个函数体？

程序分析引擎把这些问题的答案放在同一层，并保持 MECE 边界，避免 pass 各自
实现一份不一致的近似。

## MECE 分层

按“回答的问题”而不是算法名称分层。层、所属模块与每层唯一回答的问题以 `packages/analysis/src/taxonomy.ts` 的 `ANALYSIS_LAYERS` 为准，模块归属由 `packages/verification/src/analysis/taxonomy.test.ts` 校验。

互斥性：效果层只判断可观测效果；数据流不判断值，抽象解释不做污点，符号
执行不做全程序传播，污点不求解区间，调用图不做数据流。穷尽性：清理器需要
的“可达 / 效果 / 使用 / 值 / 可行性 / 信息流 / 跨函数”七类问题都被覆盖。

## 使用

```js
import { analyzeProgram, sourceHash } from "@cj/analysis";

const report = analyzeProgram(source, {
  analyses: ["callgraph", "dataflow", "abstract", "symbolic", "taint"],
  budgets: {
    maxPaths: 32,
    maxSteps: 2000,
    maxLoopIterations: 3,
  },
  // 可选：调用方注入运行时观察（必须绑定源码且显式 complete）；分析器不执行输入。
  dynamic: {
    sourceHash: sourceHash(source),
    complete: true,
    branches: [{ line: 12, taken: true }],
    taint: [{ sink: { name: "eval", line: 12 } }],
    inputs: { globals: { flag: true } },
  },
});

console.log(report.summary);
console.log(report.taint.findings);
console.log(report.symbolic.functions[0].infeasiblePaths);
console.log(report.dynamic?.contradictions);
```

命令行等价入口是 `--analyze`。它只解析并分析输入，不执行、不修改 AST，
把报告作为 JSON 写到 stdout 或 `-o`：

先运行 `pnpm build`，再使用构建后的入口：

```bash
node packages/cj/dist/cli.js target.js --analyze -o analysis.json
node packages/cj/dist/cli.js target.js --analyze --analyses dataflow,taint --compact
node packages/cj/dist/cli.js target.js --analyze --dynamic observations.json
node packages/cj/dist/cli.js target.js --analyze --cpg -o analysis.json
```

`--analyses` 接受 `packages/analysis/src/index.ts` 的 `ANALYSIS_IDS` 的逗号分隔子集。静态层默认全部运行；`dynamic` 默认不运行，只有
显式请求或通过 `--dynamic <observations.json>` 注入运行时观察时才出现。 `--dynamic` 只是读取 JSON 并用它做交叉验证，不会执行输入。未知层名、解析
失败、观察文件不可读或写出失败返回退出码 1；报告中的 `complete: false` / `truncated: true` 只表示分析置信度，CLI 仍返回 0，并把完整报告交给调用方
判断。`--analyze` 与任何变换 / 验证选项（`--deobfuscate`、`--rebuild`、 `--restore`、`--clean`、`--audit` 等）互斥。

单个模块也可以直接使用：

```js
import { buildProgramCFG } from "@cj/analysis/cfg.js";
import { buildDataFlow } from "@cj/analysis/dataflow.js";
import {
  extractReferences,
  createBindingTable,
} from "@cj/analysis/references.js";

const { program, functions } = buildProgramCFG(programPath);
const table = createBindingTable();
const references = extractReferences(program, table);
const dataflow = buildDataFlow(program, { references });
```

## 混合交叉验证

引擎是“混合”的：各层独立回答自己的问题，但编排层会把可比较的证据合并。
当前实现的交叉验证发生在抽象解释与符号执行之间——它们都回答“某个分支
是否可行”，只是证据来源不同（值域不动点 vs 有界路径约束求解）。

同时请求 `abstract` 与 `symbolic` 时，报告新增 `hybrid` 段：

- `corroborated`：两层都证明同一分支方向不可行，属高置信证据；
- `abstractOnly` / `symbolicOnly`：只有一层给出结论，另一层更保守；
- `disagreements`：两层证明相反方向不可行。这是模型不健全的信号，会写入 `findings`（`code: "layer-disagreement"`）并把整体 `complete` 置为 `false`，但不会据此删除或重写任何代码；
- `complete` / `limitations`：任一上游层不完整时记录 `cross-validation-incomplete`，不冒充完整证明。

交叉验证只合并证据，不新增值域、路径或污点语义；它和 `report.ts` 一样是
编排层基础设施，不构成新的分析层。

### 静态 × 动态（`dynamic` 层）

动态证据层消费调用方注入的运行时观察，回答“实际执行是否与静态证明一致”：

- `branches`：按 `nodeId` 或源码 `line`/`column` 定位 test 节点，记录实际
  方向。静态已证明该方向可行记为 `confirmed`；静态只给出 `both` 记为 `refined`；静态证明该方向**不可行**而运行时走了它，记为 `dynamic-contradiction` 并令 `complete=false`；
- `taint`：运行时 sink 命中与静态 taint finding 按 `nodeId` / 位置 / 名字
  匹配。匹配成功记 `corroborated`，静态缺失记 `dynamic-taint-unexplained` （info）；静态 finding 未被观察到只记 `unobservedStatic`，**不是反证**；
- 位置无法唯一匹配（`dynamic-unmatched-branch` / `dynamic-branch-ambiguous`）
  或观察被截断时失败关闭；
- 观察必须可绑定：`sourceHash` 必须等于 `sourceHash(source)`，且 `complete === true`；未绑定、过期、或“程序有 test 却零事件”分别记 `dynamic-unbound` / `dynamic-stale` / `dynamic-no-events` 并失败关闭；
- `inputs` 触发 **concolic**：把具体实参 / 全局值灌入符号状态，得到一条
  具体路径，并与运行时分支逐节点比对。不一致记 `concolic-disagreement`。

动态层不执行输入、不创建 VM；观察是纯数据输入，因此报告仍然确定、可哈希。 `--analyze --dynamic observations.json` 是 CLI 入口，`--dynamic` 不允许与
任何变换 / 验证模式组合。

## 报告契约

`analyzeProgram()` 返回稳定、可 JSON 序列化的对象，字段以 `packages/analysis/src/index.ts` 的 `analyzeProgram()` 与 `packages/analysis/src/analysis-types.ts` 为准。其中 `hybrid` 只在抽象解释与符号执行两层同时启用时存在；`dynamic` 仅在请求 `dynamic` 或注入观察时存在，没有观察时 `complete=false` 并记录 `dynamic-no-observations`；`cpg` 仅在显式请求 `cpg` 时存在，包含节点、边、统计、CDG / DUG / Call Graph 完整性标志、诊断与限制（见 [`cpg.md`](cpg.md)）。

所有分析都可能返回 `complete: false`。**未知不等于安全**：调用方不得把 `complete: false`、`truncated: true` 或 `unknown` 当作删除 / 等价的证明。

## Fail-closed 与边界

- 直接 `eval` / `with`、动态成员、未解析调用会降低置信度并写入 `limitations`；存在直接 / 间接 / 成员 / 可选 `eval`、`Function` 构造器或 `with` 时，调用解析程序级拒绝静态目标（`direct-eval` / `function-constructor` / `with-statement`），调用图同样记录 `function-constructor` 限制并置 `complete=false`，不再在可改写作用域中猜测调用目标。效果归纳覆盖声明 / `catch` 解构模式与计算写键（含 `ToPropertyKey` 调用）。
- 反射 / 别名 mutation（`Object.assign` / `Object.defineProperty` / `Reflect.set`、`const p = o; p.m = g`）以及对象逃逸（`mutate(o)`、`p = o`、`return o`、放数组 / 对象容器）都会使方法解析降级为 `unresolved`（`non-literal-object`），不再错误地解析为 `method`。逃逸判定同时覆盖解构 / `for-in` / `for-of` 的成员写目标、可选调用 / 标签模板实参、箭头与函数返回、括号 / 逗号表达式包装、嵌套成员链写、`delete o?.m`、别名链、解构默认别名、类字段初始化器别名、计算键、强转 / 更新表达式与 `with` 对象，以及对象字面量方法 / getter 中对 `this` 的写入或逃逸；动态键或 spread 造成的未知形状以 `dynamic-object-shape` 报告，解构 / 默认参数与 `catch` 绑定以 `parameter-or-local-binding` 报告。
- 引用集合覆盖解构声明 / 赋值模式的静态键与默认值（按求值顺序只收集一次）、`catch` 模式、`delete` 写入以及 `for-in` / `for-of` 目标读取；类静态块与 `with` 体内的变量 / 函数 / 类声明定义同样入册且不重复，函数 / 方法体内部局部绑定不泄漏到外层图。
- 索引 / 抽象解释：NaN 与空区间不会制造可证明常量或错误相等；关系比较只对已证明数值的 `constant` / `interval` 精化，未知或可强转值（`valueOf` 副作用）不缩窄为区间；`-0` / `0` 关系比较保持区间或保留 `-0`；含嵌套副作用（赋值、更新、调用）的表达式按保守 `unknown` 求值并按规定求值顺序应用状态效果；类计算键 / 静态块、对象方法计算键、解构模式与默认值、`for-in/of` 迭代钩子、`await` / `yield` / spread 均保守应用副作用并失效捕获 / 全局；属性读取 / 写入 / `delete` 会使捕获绑定与全局失效；可选调用 / 可选成员按弱更新汇合；`budget-exhausted` 或 `eval`/`with`/`try` 不精确作用域下，非字面量分支可行性退化为 `both` 且抑制 findings；含 `try` 的函数保留 `implicit-throw` 限制并抑制非字面量分支 findings；普通 / 模板 / 对象 / 类计算键与 update / 复合赋值的 `ToPrimitive` / `ToPropertyKey` / `ToString` / `ToNumeric` 强制转换按调用边界失效闭包与全局绑定（纯原始值运算保持精度）。
- `Function(...)`、间接 / 成员 / 可选 `eval` 会标记 `dynamic-code`，抑制非字面量的 `infeasible-branch` 并令 `complete=false`；字面量 `constant-branch` 仍可保留。
- 静态污点覆盖解构默认值、对象 / 成员计算键、调用 callee 与标签模板 tag 表达式，以及条件 / 逻辑表达式的分支状态汇合与解构目标中的 write sink；对间接 / 成员 / 可选 `eval` 与 `Function` 构造器、闭包捕获和 `arguments` 使用标记 `indirect-eval` / `function-constructor` / `closure-capture-not-modeled` / `arguments-not-modeled` 并令 `complete=false`。过程间轮次与迭代预算只接受正整数；轮次耗尽时 `converged=false` 并保留 `interprocedural-budget-exceeded`。
- tagged template 目前不作为 sink 建模；出现时 taint 标记 `tagged-template-not-modeled` 并令 `complete=false`（不会静默当作安全）。
- 运行时观察出现静态未解释的 taint flow（`dynamicOnly > 0`）会令 `dynamic.complete=false` 与顶层 `complete=false`；请求的分析层抛错/无结果时，该层 `complete` 不再默认为 true。
- 符号执行有路径 / 步数 / 循环预算；截断只说明“探索到此为止”，不说明 “没有更多路径”。路径已见集合使用含 SSA id / bindingKey / 对象属性 / unknown 原因的结构指纹，不会因同名或描述相同而误删可行路径；无效预算值回退默认正整数上限。解构赋值目标在 RHS 求值后失效相关绑定，成员赋值按“先对象 / 计算键，后 RHS”的求值顺序处理。`program-analysis.ts` 的符号缓存按 CFG id + 有效选项稳定键区分（seed / capturedKeys / budgets 等不同不会复用旧结果）。
- CFG 对 `try/catch` 与 `switch` 采用保守过近似；`return` / `throw` / `break` / `continue` 的中止完成经内层 `finally` 路由，`finally` 的正常完成恢复待完成目标，`finally` 内的中止完成覆盖待完成目标，入口到 `finally` 的保守边仍保留以覆盖隐式异常；数据流结论必须与 pass 自身的守卫共同使用。
- 污点分析不会因为“调用未知”而清除污点；只有显式 sanitizer 或可证明的
  数值转换才会清除，且 sanitizer 不得压制已配置的 source / sink。模式匹配归一化 `window.` / `globalThis.` / `global.` / `self.` 前缀与重复 `global:`；裸 sanitizer / sink 只匹配精确直接调用或安全方法白名单（`parseInt` / `parseFloat`，`innerHTML` / `outerHTML` / `insertAdjacentHTML`），拒绝空的 / 非字符串 / 非可迭代模式集合。动态观察层对 `maxDynamicEvents` 使用正整数归一化（非法值回退默认），非数组 `branches` / `taint` 记 `invalid-branch` / `invalid-taint` 并失败关闭；trace 的 `maxEvents` 是 calls / values / taint 共享的单一总预算。
- 调用后，被闭包写入的外层绑定与未绑定全局会降级为 unknown / 新符号；
  调用前证明的常量不能无条件沿用到调用后。
- 字段写入不作为根绑定重定义；闭包访问、动态成员（`[*]`）等不可见结构会
  令数据流 `complete=false`。数据流 `joinSets` 不修改输入集合；op 级数据流把缺失键按 `unknown` 汇合，`for-in/of` 循环绑定初始为 unknown 且迭代边界失效闭包 / 全局绑定；结构化 CFG 将 `catch` 参数默认值中的嵌套函数注册为独立函数 CFG。
- 符号执行对对象字面量的属性传播会在成员写 / 别名 / 调用逃逸后失效； getter / setter 视为不透明；宽松相等与 NaN 反射性不再产生假矛盾；关系比较的假分支保留为不透明 `falsy` 约束而不是反向不等式，从而保留 `NaN` 可达路径（不再误判 `unsat`），直接与 `NaN` 的关系约束为 `unsat`，`===`/`!==` 正确处理 `NaN`、`-0` 与 `undefined`。
- 动态证据缺失、截断、未绑定源码、畸形 trace、位置歧义或与静态证明矛盾时， `complete=false`；未观察到的分支 / sink 不构成反证。不完整 concolic 结果（`complete !== true`）不参与匹配并记 `concolic-incomplete`，可行性未知记 `concolic-indeterminate`，畸形输入以 `concolic-no-inputs` 失败关闭为不可用；交叉验证要求 trace 已绑定源码（缺失记 `trace-unbound`），非布尔 `complete` / `truncated` 或畸形输入记 `trace-malformed` / `trace-truncated`；动态输入 / 结果畸形记 `dynamic-malformed`，观察按确定性截断并保留 errors/limitations；探针 / fuzz 预测不可用、不完整或截断时降级 completeness 并记录对应的 `probe-prediction-*` / `probe-symbolic-*` / `fuzz-prediction-*`、`probe-program-missing` / `fuzz-plan-malformed` / `cross-validation-malformed` 限制。
- 符号执行第六轮加固：`implicit-effect` 标记可能执行用户代码的成员 / getter / Proxy / 强制转换 / 展开 / await / yield* / eval / with 边界并降级 complete；`implicit-throw` 覆盖 try/catch/finally 与未知隐式异常，`indeterminate-path` 标记可行性未知路径；postfix 更新结果与绑定新状态分离，模板 quasis 与绑定键进入 operator 指纹，展开 / 原型成员读取 / 复合赋值 / 可选链短路 / class 静态块与计算键按求值顺序建模，eval/with 失效全部绑定；catch 入口失效状态，return/throw 经 finally 路由到出口。抽象解释对 with/eval、静态块控制流、return/throw 参数副作用、计算键强转与 class 静态块 hazard 保守失效；约束求解对对称相等、常量左项及 typeof/type/nullish/NaN/truthiness 跨类别冲突做校验（`constraint-type-value-conflict` / `constraint-nullish-conflict` / `constraint-truthiness-conflict` / `constraint-type-conflict` / `constraint-equality-conflict` / `constraint-value-conflict`）。
- 源码自省（`Function.prototype.toString`、栈行列）不在任何等价性保证内。
- 分析报告排序使用 UTF-16 码元而非 locale；summary 的 byLayer / byCode 键按确定性顺序输出。

- 第七轮加固：taint 规格归一化 `window.` / `globalThis.` / `global.` / `self.` 前缀与重复 `global:`，裸 sanitizer / sink 不再匹配任意成员路径（仅精确全局调用与安全方法白名单，sanitizer 不得压制 sink/source）；非法的 source/sink 集合显式拒绝。若调用模式集合的 `Symbol.iterator` 方法时抛错，`createTaintSpec()` 抛出 `TypeError`，并在 `cause` 中保留原始错误。taint header 合并递归自调用 seeds，校验 callgraph 边端点并记录 `callgraph-incomplete`；entryState 校验 sources / provenance / flags；call boundary 在无法验证 capturedKeys 时失效全部绑定；callgraph `maxCalls` 严格正整数并拒绝悬空目标（`dangling-target`）。`lattice.ts` 的 `solveMonotone` 校验节点 / 方向 / 边端点与 entryIds，缺失邻接不注入 entryState 且不排队越界节点，支持 bottom；`op-ast.ts` 对未知表达式保守返回 `mayBeObject=true`；`eff.ts` 拒绝未知 effect 类别；IR lift / digest / print 校验形状、循环 / 深度与 trivia 安全键并保持类型区分；DUG 的 `createIntraNodeFlow` 要求同 bindingKey + accessPath；`reference-path.ts` 过滤空洞路径；`ir.ts` 校验 binding table / references 对应关系。

- 第八轮加固：taint 的 `reachableIds` 不再把显式空 / 畸形可达集合退化为全部节点；dataflow `complete` 覆盖全部记录的 limitations（含 var / function hoist、字段 / 动态成员、外部写与异常边）；CPG 的 lossy CDG / callgraph / def-use 限制（含 `cpg-dataflow-incomplete`）与 CPG verifier 对非普通原型对象 / 数组（内置 exotic 与自定义类实例，数组须 `Array.prototype`、对象须 `Object.prototype` 或 `null` 原型）、畸形 start 类型（`cpg-slice-malformed`）/ 未知 start id（`cpg-slice-start-unknown`）的切片失败关闭。符号执行与抽象解释对缺失 CFG 节点标记 `missing-node`：符号执行额外置 `truncated=true` 并 `complete=false`，抽象解释置 `complete=false`（无 `truncated` 字段）；`isFeasible([])` 与畸形约束返回 `unknown`，符号对象字面量的 `__proto__` 作为自有数据属性建模。类型系统要求显式 `complete: true`；probe plan 拒绝畸形 symbolic / incomplete abstract，cross-validation 校验 CFG / 结果形状并严格传播 incomplete，fuzz 校验 seed 身份与有限可行路径数，dynamic 容忍并标记畸形 abstract map，insight judgement 对 degraded / contradictory 结论不再报告低风险，restore-evidence 按底层 `high` / `medium` 或非 sound-within-bounds 升级 `medium` 风险并继承 `complete` / 限制；抽取转移 / 可行 / 发现 / 限制与比较辅助函数以满足复杂度门禁。

- 第八轮核心原语：descriptor 别名稳定性、条件 / 逻辑 / 可选调用内建解析、全局对象成员原型别名、getter 本地值与 spread 通配、边界值补充 `-0`、支配者工作预算按首前驱与交集跳计费、路径冲突逐路径大小写检查与模块 direct eval 绑定写；复用 `patternContainsIdentifier` / `arrayIndexFromKey` / `staticMemberKey` 共享实现以消除重复函数。

- 第九轮加固：抽象解释遇到缺失 CFG 节点时注入全新入口状态（而非沿用入站状态），存在缺失节点时所有可精化分支的 `branchFeasibility` 退化为 `both` 并抑制 findings，同时保留 `missing-node` 与 `complete=false`。`isFeasible` 对 `SymbolicValue` 形状做深度 64 + 环检测的递归有界校验，畸形嵌套符号约束返回 `unknown`；全部 number（含 `NaN` / `±Infinity`）仍是合法原始常量。符号对象模式播种 / 绑定要求自有属性（`Object.hasOwn`），继承键不泄漏，自有 `__proto__` 仍被接受。`cross-validate` / `dynamic` / `probe-plan` / `fuzz` 加固结果校验：pruned 分支校验 `pathId` / `visit`，缺失 `branchFeasibility` / `prunedBranches` 按可选处理，dynamic 拒绝畸形 symbolic 条目，pruned `reason` 仅限 `constant-test` / `infeasible-constraint`，path `feasibility` 限定枚举值并校验符号约束形状，畸形 seed 预测标记计划 malformed / partial 而缺失或 `null` 预测被接受，fuzz 传播 `parsed.malformed`。

- 并行精修批次（2026-12-20）：`runProvenance()` 聚合结果只有调用方 `complete === true` 与合并 `state === "complete"` 同时成立才报告完整，降级层不再被调用方标志覆盖；符号执行 `typeof` 特殊约束只在相等极性（`===` / `==`）下生成，`typeof x !== "y"` 不再产生正向 `typeof` 约束，`symbol` / `unknown` 强转按 `implicit-effect` 保守降级；无 `test` 的 `for` 循环 CFG 不再重跑 `init` 或生成无条件出口边，数据流因此不会把循环内更新误证明为常量。证据见 `packages/verification/src/refine-analysis-provenance.test.ts` 与 `refine-analysis-ir.test.ts`；分析层 golden 报告随本次保守语义更新。

- 第三轮并行精修批次（2026-12-20）：IR lowering 在计算键与未标签模板插值后紧邻发出 `jsir.coercion_boundary`，使 ToPropertyKey / ToString 用户代码副作用早于后续同级操作数；变量声明、解构赋值与默认值按运行期顺序先降低初始化器 / 右侧再降低模式；for-in / for-of 边界按可迭代值是否可证明原始条件化，并在离开可运行钩子的迭代时经 CFG 边失效捕获 / 全局（覆盖 break / continue / return / throw 与 finally 路径）；taint 赋值目标与成员链按对象接收者先于计算键、内层键先于外层键求值。证据见 `packages/verification/src/analysis/ir-dataflow.test.ts`、`ir-v2.test.ts`、`wave6-cfg-ir-dataflow.test.ts` 与 `taint.test.ts`。

## 快照事实契约

`packages/restore/src/transformer/analysis/facts.ts` 把 references / reaching definitions / abstract interpretation 组合成只读的 `createAnalysisFacts()`：

- 一次快照绑定同一份源码指纹与 AST 版本；读取点身份由 AST 节点身份、
  绑定 key 与 CFG 位置共同确定，同一行的两个读取点是两个目标；`op-facts.ts` 的 op 级快照标识绑定 `sourceHash + astVersion + version`；
- 查询返回 `proven` / `unknown` / `contradicted`，并携带 `version`、 `snapshotId`、依赖定义、覆盖范围和稳定原因码；只有当前快照上的 `proven` 事实可被守卫采用；第六轮起 issued / cached 事实及其 payload / dependencies / coverage 均冻结，源码指纹不匹配为粘性拒绝，非法 `maxIterations` 回退默认，contradicted / refused 统计按原因记录；解构赋值与循环声明 / 赋值目标纳入 unmodeled-writes（拒绝为 `unsupported-control`）；op 级事实把成员读视为可能触发 getter，并在抽象值查找前以 `closure-write` 拒绝 accessor（含 for-in/of / 嵌套闭包）写入，且隔离未绑定只读 `undefined` / `NaN` / `Infinity`、使用私有快照副本防止外部 mutation 伪造结论；
- 源码指纹不符、位置歧义（含重复标识符来源）、依赖缺失、未收敛、预算耗尽、TDZ 与缺失位置、未建模控制（`try` / `switch` / 循环写目标 / 解构赋值、解构模式 / 默认值 / 计算键 / 声明模式中的写入、可选链短路跳过区域的写入）、闭包写入、类效果、只读 / 动态代码可写全局、脚本顶层 `var` / hoisted 被全局对象成员写（含计算键通配与 `defineProperty`，原因码 `global-alias-write`）与预算耗尽一律 `unknown`；同一有效前提下独立证据或观察冲突为 `contradicted` 并清空值 / 依赖；
- 证据与观察按快照版本隔离，跨快照证据不参与当前结论；消费外部事实时未签发、来源不符或版本过期的事实以 `stale-snapshot` / 来源不符拒绝并清空载荷；
- 提交改写后调用 `advance()` 推进版本，旧事实只能以 `stale-snapshot` 被拒绝，下一次查询从当前 AST 重新构建分析。

## 试验性标量传播

`packages/restore/src/transformer/expression/scalar-propagation.ts` 由 `rebuildBundle(code, { transforms: { scalarPropagation: true } })` 开启
（默认关闭，保持既有输出与检测基线不变）。它在 dispatcher 还原与 `foldLocalConstants` 之后、结构删除之前运行，把读取点交给事实层：只有 `proven` 且 `toLiteralNode` 可安全表示
的常量才替换，`NaN` / `Infinity` / `-0` 拒绝；候选按源码位置稳定排序提交，重叠候选留给下一轮固定点重新分析，提交后推进快照版本；`switch` / 多层条件汇合等局部直线传播放弃的位置可以由 CFG 汇合证明，
随后既有 `dead-branches` 守卫清理被解锁的死分支。替换上限与 `audit.transforms` 在试验开启时新增的候选数、替换数、快照与事实原因码统计以该文件为准；未开启时保持原有三字段形状。

读取点替换的对抗覆盖（`packages/verification/src/optimization/scalar-propagation.test.ts` 与 `packages/verification/src/optimization/corpus.json`）：同值三元 / 条件汇合会折叠；异值三元、
未知左值的 `||` / `&&` 短路赋值、`try` / `catch` 中可能写入的绑定、别名成员写、 TDZ、闭包写与同节点写入后的读取都按保守语义保持原样（或只由既有局部传播处理），
每条拒绝同时校验运行时行为与拒绝原因码。

事实层与标量传播 pass 对三类读取点显式拒绝（事实层原因码以 `packages/restore/src/transformer/analysis/facts.ts` 的 `FACT_REASONS` 为准，pass 拒绝码以 `packages/restore/src/transformer/expression/scalar-propagation.ts` 为准）：同一 CFG 节点内先于读取的赋值 / 更新（事实层 reason `same-node-write`），因为节点入口的 reaching definitions 与 before 状态看不到
节点内写入；被嵌套函数（含 getter / IIFE）捕获的绑定（pass 拒绝码 `scalar-closure-write`），
即使抽象解释当前证明为常量也不提交；函数内出现 `arguments` 时，简单参数列表的参数读取点
由标量传播 pass 以拒绝码 `scalar-arguments-alias` 同样拒绝。程序作用域的 `var undefined` / `var NaN` / `var Infinity` 初始化器不是读取点的值（reason `non-writable-global`）：这些是只读
全局属性，sloppy 脚本中的赋值静默失败，strict / module 在运行期抛错；函数作用域的
同名局部绑定不受影响。存在动态代码入口时，程序作用域的可写 `var` / `let` 读取另按 reason `dynamic-code-global-write` 拒绝：间接 eval / Function 在全局作用域执行，
可以写入脚本的全局绑定；函数局部 / 模块绑定不可达。混合分析与动态常量求值共用 `packages/restore/src/transformer/expression/arguments-alias.ts` 的同一套 `arguments` 别名判定。`packages/verification/src/optimization/known-counterexamples.test.ts` 把三元、短路、getter 与 IIFE 反例固化到 `rebuildBundle`、restore（有 / 无 fuzz）
与 clean 入口；`packages/verification/src/optimization/held-out.test.ts` 另有一组不参与 A06–A10 的
留出语料，用手写预期与独立 vm 参考执行复核逐调用行为、抛错类别与幂等性。

试验路径的成本门限仍是默认发布条件：同环境 20 对冷 / 热配对要求 p95 ≤ +10%、 RSS ≤ +15%；超限时 `validate/optimization` 记录 `skip` 与诊断，保持默认关闭。

`--analyze` 仍然只读：它不创建运行时、不执行输入，也不写入输入文件。

## 与清理器的集成

`rebuildBundle(code, { analysis: true })` 会在 `audit.analysis` 中附带
压缩后的分析摘要（默认关闭，保持既有输出与检测基线不变）。摘要只增加
证据，不改变 pass 的删除条件；pass 的 fail-closed 守卫仍然是最终裁决者。

沙箱解码 pass 是另一个消费方：`hybrid-analysis.ts` 只读取 CFG、数据流、
抽象解释与符号执行结果，为“实参是常量”与“调用点可达”生成证据， `decoder-eligibility.ts` 再把这些证据与原有的自包含 / 无副作用门禁组合；
具体判定以 `packages/restore/src/transformer/expression/` 下的这两个文件为准。保持原样的边界：

- 变量实参必须有唯一到达定义，且该定义就是声明的初始化器或唯一一次 `=` 赋值；抽象解释在该点必须给出同一常量，符号执行必须存在经过该点
  的可行路径；
- 别名链（`var d = dec`）与常量池分派（`T.a` / `A[0]`）同样
  需要唯一到达定义；常量池对象一旦存在属性写入或 `Object.assign` / `Reflect.set` 等反射改写就整体放弃；
- 捕获绑定、直接 `eval` / `with`、存在动态代码时纯字符串方法 / 聚合常量折叠 / decoder 调用折叠、复合或全局赋值产生的副作用清空捕获环境、解构声明默认值与计算键按源码顺序求值、派生类构造器 `super()` 前的 `this` 读取（可能抛出）、未收敛、符号预算截断、或抽象解释与
  符号执行出现 `layer-disagreement` 时一律保持原样；
- 直接字面量实参与直接函数绑定不构建 CFG，避免给常见路径增加成本。

分析器在这里仍然只读：它不执行输入、不改写 AST；真正的解码执行由
注入的 QuickJS 沙箱完成。

`fold-hybrid-constants.ts` 复用同一份证据做同步折叠（去混淆路径默认开启，
可用 `hybridFold: false` 关闭；`rebuild` 固定点不启用，避免每轮承担 CFG / 符号执行成本）：把已证明为常量的**读取位置**替换成字面量，
并把 `atob` / `decodeURI(Component)` / `unescape` / `String.fromCharCode` 的变量实参交给同一套证明。它只在 `foldLocalConstants` 之后运行，且：

- 只替换读取位置；赋值 / 更新 / `delete` / 解构目标 / for-in/of 左值、 shorthand 属性和 export specifier 保持原样；
- 同一 CFG 节点内存在对该绑定的写入时放弃（语句级 `before` state 看不到
  序列表达式或多声明符内部的先写后读）；
- 未绑定 `arguments`（sloppy 参数别名）、捕获绑定、直接 `eval` / `with` 或任一层分析不完整时跳过；
- 每个 Program 的替换上限由该 pass 的 `maxReplacements` 默认值约定。

分析引擎不依赖 `packages/engine/src`，因此可以在不创建 VM 的情况下运行；这与 `rebuildBundle()` “从不执行输入”的不变量一致。

## 预算

默认预算是 `packages/analysis/src/index.ts` 的 `DEFAULT_BUDGETS`（符号执行的路径 / 步数 / 循环上限、程序级 `js.call` op 上限与动态观察保留条数）；可选的 `budgets.maxIterations` 约束数据流 / 抽象解释迭代上限。

预算耗尽时 `limitations` 增加 `max-paths` / `max-steps` / `loop-bound` / `call-budget`（抽象解释为 `budget-exhausted`），符号结果同时标记 `truncated: true`，报告置 `complete: false`；调用方必须降级。

### 第四轮并行精修批次（2026-12-20）

- **core 全局与错误边界**：`packages/core/src/utils/globals.ts` 对 `Reflect.set` / `Object.defineProperty` / `Object.assign` 等写入仅在目标可能为原型或未知时污染 `prototypeTainted`，静态普通对象 / 数组目标保持折叠精度；`packages/core/src/utils/globals-alias-values.ts` 按对象属性求值顺序取最后覆盖值，`.apply` 数组元素调用点按绑定声明作用域解析；`packages/core/src/errors.ts` 对 cause 的 `name` / `code` 同样脱敏。
- **分析层**：`packages/analysis/src/ir-lower.ts` 先降低 for-in/of 右侧集合再降低目标，仅解构 `AssignmentPattern` 重排右侧先于模式，`packages/analysis/src/ir-cfg.ts` 为 export 声明注册运行时区域并按每轮右侧 → 目标 → body 路由，`packages/analysis/src/ir-dataflow.ts` 对成员目标迭代写使捕获失效，`packages/analysis/src/ir-verify.ts` 拒绝以 `family/*` 原因绕过已声明 lowered 的覆盖校验；`packages/analysis/src/taint-flow.ts` 处理逻辑赋值短路、可选链跳过的计算键 / 实参与导出类静态副作用；`packages/analysis/src/symbolic.ts` 每轮重新绑定 `for-of` 声明变量；`packages/analysis/src/dynamic.ts` 要求 completeness 排除 unbound / truncated / limitations 并校验 `branchFeasibility` 形状；`packages/analysis/src/probe-plan.ts` 按真实参数槽位映射直接参数并跳过解构参数。
- **证据**：`packages/verification/src/core-hardening.test.ts`、`refine-core-utils.test.ts`、`improvement-p1f-contracts.test.ts`、`packages/verification/src/analysis/{ir-dataflow,symbolic,dynamic,taint,probe-plan}.test.ts`、`refine-analysis-ir.test.ts` 与 `packages/verification/src/analysis/loc-budget.test.ts`（基线 48,114）。

### 第五轮并行精修批次（2026-12-20）

- **core 与 CLI**：`packages/cj/src/cli/evidence.ts` 将超限证据分类为 `CJ_CLI_EVIDENCE_INVALID`；`packages/core/src/errors.ts` 的 `mapErrorToStderr` 不再把 `CjError` 自身作为 cause 重复包装；`packages/core/src/utils/globals-alias-sources.ts` 识别值产生逻辑赋值（`||=` / `&&=` / `??=`）的全局对象别名；`globals-callables.ts` / `globals-callable-syntax.ts` 解析解构绑定与对象方法简写 callable。
- **分析层**：`packages/analysis/src/ir-cfg.ts` / `ir-dataflow.ts` 修正复合赋值结果、成员 getter 求值顺序、复合赋值隐式抛出边与逻辑赋值短路 CFG / 数据流；`abstract-refine.ts` 跳过可能副作用逻辑测试的未精化状态；`effect-model.ts` 将 `in` / `instanceof` 两侧对象纳入用户代码；`cross-validate.ts` 标记混合路径符号剪枝分歧；`symbolic-evaluate.ts` 限制括号可选链短路传播；`taint-flow.ts` 处理解构默认值短路 / 目标顺序与静态块分支 / 循环 / switch / try-catch 状态汇合。
- **证据**：`packages/verification/src/analysis/{ir-dataflow,abstract-interpretation,eff,cross-validate,symbolic,taint}.test.ts`、`wave6-abstract-symbolic.test.ts`、`refine-analysis-ir.test.ts`、`refine-cj-cli.test.ts`、`improvement-p1f-contracts.test.ts`、`refine-core-utils.test.ts` 与 analysis LOC 基线 48,191（解构来源路径、异常传播与未知接收者写入增加 37 行，抽取共享 AST 辅助模块及其文档增加 12 行）。
