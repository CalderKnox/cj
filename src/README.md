# src

`index.js` 只做入口聚合（barrel），不包含任何业务逻辑；所有变换实现都集中在
`src/transformer/`，`src/utils/` 是统一的工具封装层（Babel API、文件读写、
Scope、全局污染分析等）。

文件按单一职责拆分，长流程只保留“编排”函数，具体判断 / 变换由独立原子
模块组合。

| 文件                                                          | 职责                                                                                      |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `index.js`                                                    | 公共入口，re-export                                                                       |
| `cli.js`                                                      | CLI 入口 + `parseArgs()` / `runCli()`（`import.meta.main` 守卫）                          |
| `engine/index.js`                                             | 统一运行时封装：隔离引擎 + 补环境 + 对抗性探针（见 [engine/README.md](engine/README.md)） |
| `transformer/declaration/index.js`                            | 公共入口，re-export                                                                       |
| `transformer/declaration/merge-declaration-and-assignment.js` | pass 入口                                                                                 |
| `transformer/declaration/run-pass.js`                         | 一轮完整处理                                                                              |
| `transformer/declaration/collect-candidates.js`               | 声明 / 赋值候选收集                                                                       |
| `transformer/declaration/process-declaration.js`              | 单声明调度                                                                                |
| `transformer/declaration/fold-adjacent.js`                    | 紧邻赋值合并                                                                              |
| `transformer/declaration/move-to-assignment.js`               | var 下移到赋值                                                                            |
| `transformer/expression/evaluator.js`                         | 常量表达式求值                                                                            |
| `transformer/expression/literal-node.js`                      | 原始值 → AST 字面量                                                                       |
| `transformer/expression/constant-folding.js`                  | 常量折叠 pass                                                                             |
| `transformer/expression/literal-normalizer.js`                | 进制 / 转义规范化                                                                         |
| `transformer/expression/decoder-calls.js`                     | atob / URI / fromCharCode 折叠                                                            |
| `transformer/expression/member-access.js`                     | 字面量成员读取 + 计算属性转点访问                                                         |
| `transformer/expression/literal-lookup.js`                    | 字面量自身属性解析                                                                        |
| `transformer/expression/regexp-literal.js`                    | RegExp 构造 → regex literal                                                               |
| `transformer/expression/string-decoders.js`                   | Base64 / Base64URL / URL / HTML 解码                                                      |
| `transformer/expression/decode-literals.js`                   | 启发式字符串解码 pass（可选）                                                             |
| `transformer/expression/sequence.js`                          | 逗号表达式展平                                                                            |
| `transformer/expression/assignment.js`                        | 简单赋值判断                                                                              |
| `transformer/expression/static-initializer.js`                | `let` 静态初始化器安全判断                                                                |
| `transformer/expression/index.js`                             | 公共入口，re-export                                                                       |
| `transformer/inline/index.js`                                 | 公共入口，re-export                                                                       |
| `transformer/inline/function-inlining.js`                     | pass 入口                                                                                 |
| `transformer/inline/resolve-function.js`                      | 函数绑定解析                                                                              |
| `transformer/inline/return-expression.js`                     | 单 return 提取                                                                            |
| `transformer/inline/expression-purity.js`                     | 纯 / 小表达式检查                                                                         |
| `transformer/inline/free-references.js`                       | 捕获 / 自由引用校验                                                                       |
| `transformer/inline/constant-arguments.js`                    | 常量实参                                                                                  |
| `transformer/inline/binding-initialization.js`                | TDZ / 初始化顺序                                                                          |
| `transformer/inline/with-scope.js`                            | with 检测                                                                                 |
| `transformer/inline/substitute-expression.js`                 | 参数替换                                                                                  |
| `transformer/inline/simplify-inlined-expression.js`           | 内联结果化简                                                                              |
| `transformer/reference/index.js`                              | 公共入口，re-export                                                                       |
| `transformer/reference/table-analysis.js`                     | 常量表只读 / mutation 分析                                                                |
| `transformer/reference/literal-tables.js`                     | 字符串数组 / 对象常量池还原                                                               |
| `transformer/sandbox/index.js`                                | 公共入口，re-export                                                                       |
| `transformer/sandbox/quickjs.js`                              | QuickJS 封装 + 资源限制                                                                   |
| `transformer/sandbox/execute-decoder.js`                      | pass 入口                                                                                 |
| `transformer/sandbox/call-eligibility.js`                     | 候选调用组合门禁                                                                          |
| `transformer/sandbox/sandbox-source.js`                       | 沙箱源码构造                                                                              |
| `transformer/sandbox/function-safety.js`                      | 安全遍历编排                                                                              |
| `transformer/sandbox/check-reference.js`                      | 自由标识符检查                                                                            |
| `transformer/sandbox/check-member.js`                         | 成员访问检查                                                                              |
| `transformer/sandbox/check-write-target.js`                   | 写目标检查                                                                                |
| `transformer/sandbox/check-callee.js`                         | 调用目标检查                                                                              |
| `transformer/sandbox/member-chain.js`                         | 成员链解析                                                                                |
| `transformer/sandbox/safety-constants.js`                     | 白名单 / 常量                                                                             |
| `transformer/control-flow/index.js`                           | 公共入口，re-export                                                                       |
| `transformer/control-flow/switch-dispatcher.js`               | pass 入口                                                                                 |
| `transformer/control-flow/analyze-dispatcher.js`              | 组合各分析步骤                                                                            |
| `transformer/control-flow/loop-pattern.js`                    | 无限循环 + switch 识别                                                                    |
| `transformer/control-flow/case-parser.js`                     | case 解析                                                                                 |
| `transformer/control-flow/case-body-safety.js`                | case body 安全校验                                                                        |
| `transformer/control-flow/state-assignment.js`                | `state = const` 解析                                                                      |
| `transformer/control-flow/state-key.js`                       | switch 值 → key                                                                           |
| `transformer/control-flow/entry-state.js`                     | 入口状态读取                                                                              |
| `transformer/control-flow/state-usage.js`                     | 状态变量使用范围校验                                                                      |
| `transformer/control-flow/linearize.js`                       | 状态图线性化                                                                              |
| `transformer/statement/statement.js`                          | 语句列表识别、语句替换 / 删除                                                             |
| `transformer/statement/expression-to-if.js`                   | 表达式语句（逻辑短路 / 三元）转 if                                                        |
| `transformer/statement/directive.js`                          | directive prologue 安全保护                                                               |
| `transformer/statement/index.js`                              | 公共入口，re-export                                                                       |
| `utils/deobfuscate.js`                                        | `buildPlugins()` / `runPipeline()` / 去混淆 API                                           |
| `utils/babel.js`                                              | Babel API 统一封装（transform / generate）                                                |
| `utils/fs.js`                                                 | 文件读取 / 写入封装                                                                       |
| `utils/globals.js`                                            | 全局污染 / 直接 eval 检测                                                                 |
| `utils/scope.js`                                              | Babel Scope / Binding / 作用域工具                                                        |
| `utils/path.js`                                               | NodePath 存活判断                                                                         |
| `utils/index.js`                                              | 公共入口，re-export                                                                       |

所有 pass 都是标准 Babel plugin，可单独使用：

```js
import { mergeDeclarationAndAssignment } from "./transformer/declaration/index.js";
import { foldConstants } from "./transformer/expression/index.js";
```

设计说明与安全边界见仓库根目录 `README.md`。
