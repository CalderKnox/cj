# src

`index.js` 只做入口聚合（barrel），不包含任何业务逻辑；所有变换实现都集中在
`src/restore/`，`src/utils/` 是统一的工具封装层（Babel API、文件读写、
Scope、全局污染分析等）。

文件按单一职责拆分，长流程只保留“编排”函数，具体判断 / 变换由独立原子
模块组合。

| 文件                                                                  | 职责                                                                                      |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `index.js`                                                            | 公共入口，re-export                                                                       |
| `cli.js`                                                              | CLI 入口 + `parseArgs()` / `runCli()`（`import.meta.main` 守卫）                          |
| `engine/index.js`                                                     | 统一运行时封装：隔离引擎 + 补环境 + 对抗性探针（见 [engine/README.md](engine/README.md)） |
| `engine/closed.js`                                                    | 封闭运行时：固定 seed / 虚拟时钟 / 指纹                                                   |
| `engine/snapshot.js`                                                  | 执行后状态快照（新增全局 / storage / location / cookie）                                  |
| `engine/describe.js`                                                  | 行为指纹序列化（Map/Set 内容、-0、NaN、typed array）                                      |
| `engine/equivalence.js`                                               | 重放、差分与行为等价判定                                                                  |
| `engine/quickjs-sandbox.js`                                           | 受限 QuickJS 解码沙箱（异步预计算 + 同步读取）                                            |
| `restore/transformer/declaration/index.js`                            | 公共入口，re-export                                                                       |
| `restore/transformer/declaration/merge-declaration-and-assignment.js` | pass 入口                                                                                 |
| `restore/transformer/declaration/normalize-single-bindings.js`        | 声明 / 赋值 / 初始化单一化                                                                |
| `restore/transformer/declaration/run-pass.js`                         | 一轮完整处理                                                                              |
| `restore/transformer/declaration/collect-candidates.js`               | 声明 / 赋值候选收集                                                                       |
| `restore/transformer/declaration/process-declaration.js`              | 单声明调度                                                                                |
| `restore/transformer/declaration/fold-adjacent.js`                    | 紧邻赋值合并                                                                              |
| `restore/transformer/declaration/move-to-assignment.js`               | var 下移到赋值                                                                            |
| `restore/transformer/expression/evaluator.js`                         | 常量表达式求值                                                                            |
| `restore/transformer/expression/literal-node.js`                      | 原始值 → AST 字面量                                                                       |
| `restore/transformer/expression/constant-folding.js`                  | 常量折叠 pass                                                                             |
| `restore/transformer/expression/constant-propagation.js`              | 局部常量传播 pass                                                                         |
| `restore/transformer/expression/constant-propagation-evaluator.js`    | 带局部环境的表达式求值与折叠                                                              |
| `restore/transformer/expression/right-value-folding.js`               | 右值折叠 pass                                                                             |
| `restore/transformer/expression/captured-bindings.js`                 | 被闭包捕获的绑定分析                                                                      |
| `restore/transformer/expression/string-methods.js`                    | 纯字符串方法白名单                                                                        |
| `restore/transformer/expression/literal-normalizer.js`                | 进制 / 转义规范化                                                                         |
| `restore/transformer/expression/decoder-calls.js`                     | atob / URI / fromCharCode 折叠                                                            |
| `restore/transformer/expression/member-access.js`                     | 字面量成员读取 + 计算属性转点访问                                                         |
| `restore/transformer/expression/literal-lookup.js`                    | 字面量自身属性解析                                                                        |
| `restore/transformer/expression/regexp-literal.js`                    | RegExp 构造 → regex literal                                                               |
| `restore/transformer/expression/string-decoders.js`                   | Base64 / Base64URL / URL / HTML 解码                                                      |
| `restore/transformer/expression/decode-literals.js`                   | 启发式字符串解码 pass（可选）                                                             |
| `restore/transformer/expression/sequence.js`                          | 逗号表达式展平                                                                            |
| `restore/transformer/expression/assignment.js`                        | 简单赋值判断                                                                              |
| `restore/transformer/expression/static-initializer.js`                | `let` 静态初始化器安全判断                                                                |
| `restore/transformer/expression/execute-decoder.js`                   | QuickJS 解码执行 pass                                                                     |
| `restore/transformer/expression/decoder-eligibility.js`               | 候选调用组合门禁                                                                          |
| `restore/transformer/expression/decoder-source.js`                    | 沙箱源码构造                                                                              |
| `restore/transformer/expression/decoder-safety.js`                    | 安全遍历编排                                                                              |
| `restore/transformer/expression/decoder-check-reference.js`           | 自由标识符检查                                                                            |
| `restore/transformer/expression/decoder-check-member.js`              | 成员访问检查                                                                              |
| `restore/transformer/expression/decoder-check-write-target.js`        | 写目标检查                                                                                |
| `restore/transformer/expression/decoder-check-callee.js`              | 调用目标检查                                                                              |
| `restore/transformer/expression/decoder-member-chain.js`              | 成员链解析                                                                                |
| `restore/transformer/expression/decoder-safety-constants.js`          | 白名单 / 常量                                                                             |
| `restore/transformer/expression/index.js`                             | 公共入口，re-export                                                                       |
| `restore/transformer/inline/index.js`                                 | 公共入口，re-export                                                                       |
| `restore/transformer/inline/function-inlining.js`                     | pass 入口                                                                                 |
| `restore/transformer/inline/resolve-function.js`                      | 函数绑定解析                                                                              |
| `restore/transformer/inline/return-expression.js`                     | 单 return 提取                                                                            |
| `restore/transformer/inline/expression-purity.js`                     | 纯 / 小表达式检查                                                                         |
| `restore/transformer/inline/free-references.js`                       | 捕获 / 自由引用校验                                                                       |
| `restore/transformer/inline/constant-arguments.js`                    | 常量实参                                                                                  |
| `restore/transformer/inline/binding-initialization.js`                | TDZ / 初始化顺序                                                                          |
| `restore/transformer/inline/with-scope.js`                            | with 检测                                                                                 |
| `restore/transformer/inline/substitute-expression.js`                 | 参数替换                                                                                  |
| `restore/transformer/inline/simplify-inlined-expression.js`           | 内联结果化简                                                                              |
| `restore/transformer/reference/index.js`                              | 公共入口，re-export                                                                       |
| `restore/transformer/reference/table-analysis.js`                     | 常量表只读 / mutation 分析                                                                |
| `restore/transformer/reference/literal-tables.js`                     | 字符串数组 / 对象常量池还原                                                               |
| `restore/transformer/control-flow/index.js`                           | 公共入口，re-export                                                                       |
| `restore/transformer/control-flow/switch-dispatcher.js`               | pass 入口                                                                                 |
| `restore/transformer/control-flow/analyze-dispatcher.js`              | 组合各分析步骤                                                                            |
| `restore/transformer/control-flow/loop-pattern.js`                    | 无限循环 + switch 识别                                                                    |
| `restore/transformer/control-flow/case-parser.js`                     | case 解析                                                                                 |
| `restore/transformer/control-flow/case-body-safety.js`                | case body 安全校验                                                                        |
| `restore/transformer/control-flow/state-assignment.js`                | `state = const` 解析                                                                      |
| `restore/transformer/control-flow/state-key.js`                       | switch 值 → key                                                                           |
| `restore/transformer/control-flow/entry-state.js`                     | 入口状态读取                                                                              |
| `restore/transformer/control-flow/state-usage.js`                     | 状态变量使用范围校验                                                                      |
| `restore/transformer/control-flow/dominator-tree.js`                  | 支配 / 后支配树计算                                                                       |
| `restore/transformer/control-flow/reconstruct.js`                     | 基于支配关系的结构化还原                                                                  |
| `restore/transformer/statement/statement.js`                          | 语句列表识别、语句替换 / 删除                                                             |
| `restore/transformer/statement/expression-to-if.js`                   | 表达式语句（逻辑短路 / 三元）转 if                                                        |
| `restore/transformer/statement/directive.js`                          | directive prologue 安全保护                                                               |
| `restore/transformer/statement/parenthesize-conditions.js`            | 条件位置赋值恢复显式括号（输出形态）                                                      |
| `restore/transformer/statement/completion-value.js`                   | 脚本完成值位置判定（保护声明合并）                                                        |
| `restore/transformer/statement/index.js`                              | 公共入口，re-export                                                                       |
| `restore/index.js`                                                    | 公共入口，re-export                                                                       |
| `restore/restore.js`                                                  | `restoreProgram()`：重建 + 封闭运行时等价 + fail-closed 审计                              |
| `restore/rebuild.js`                                                  | `rebuildBundle()`：固定点重建、契约 / 幂等复核、审计                                      |
| `restore/analysis/effect-model.js`                                    | MECE 效果分类与纯度判定                                                                   |
| `restore/analysis/cfg.js`                                             | 函数级 CFG、可达性与控制流边                                                              |
| `restore/analysis/references.js`                                      | 绑定 / 定义 / 读写 / 调用索引                                                             |
| `restore/analysis/lattice.js`                                         | 抽象值格与单调数据流求解器                                                                |
| `restore/analysis/dataflow.js`                                        | 到达定义、活跃变量、def-use（含 `dataflow-support.js`）                                   |
| `restore/analysis/abstract-interpretation.js`                         | 抽象值解释与分支可行性                                                                    |
| `restore/analysis/symbolic.js`                                        | 有界符号执行、路径约束与可行性                                                            |
| `restore/analysis/taint.js`                                           | source → sink 污点传播与过程间摘要                                                        |
| `restore/analysis/callgraph.js`                                       | 调用点解析与函数摘要                                                                      |
| `restore/analysis/taxonomy.js`                                        | MECE 分层清单与结构校验                                                                   |
| `restore/analysis/report.js`                                          | 报告稳定化与审计摘要                                                                      |
| `restore/analysis/index.js`                                           | `analyzeProgram()` 编排与统一报告                                                         |
| `restore/model/contract.js`                                           | directives / module / binding 结构契约                                                    |
| `restore/model/stats.js`                                              | 变换计数与拒绝记录                                                                        |
| `restore/transformer/statement/pure-statements.js`                    | 函数体内纯语句删除                                                                        |
| `restore/transformer/statement/dead-branches.js`                      | 常量死分支折叠                                                                            |
| `restore/transformer/declaration/dead-bindings.js`                    | 零引用局部绑定删除                                                                        |
| `utils/deobfuscate.js`                                                | `buildPlugins()` / `runPipeline()` / 去混淆 API                                           |
| `utils/babel.js`                                                      | Babel API 统一封装（transform / generate）                                                |
| `utils/fs.js`                                                         | 文件读取 / 写入封装                                                                       |
| `utils/globals.js`                                                    | 全局污染 / 直接 eval / with 检测（含原型别名与通配污染）                                  |
| `utils/string-method-names.js`                                        | 纯字符串方法名白名单（折叠与污染判定共用）                                                |
| `utils/test-hooks.js`                                                 | `__force*` 测试钩子的测试进程门禁                                                         |
| `utils/output-lint.js`                                                | clean 输出的差分 oxlint 门禁（正确性规则 + 残留白名单 + read-only 断言）                  |
| `utils/quickjs-wasi.js`                                               | quickjs-wasi（QuickJS-NG）WASM 加载 / VM 封装                                             |
| `utils/scope.js`                                                      | Babel Scope / Binding / 作用域工具                                                        |
| `utils/path.js`                                                       | NodePath 存活判断                                                                         |
| `utils/index.js`                                                      | 公共入口，re-export                                                                       |

所有 pass 都是标准 Babel plugin，可单独使用：

```js
import { mergeDeclarationAndAssignment } from "./restore/transformer/declaration/index.js";
import { foldConstants } from "./restore/transformer/expression/index.js";
```

设计说明与安全边界见仓库根目录 `README.md`。
