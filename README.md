# cj — JavaScript Bundle 去混淆工具

基于 **Babel** 的 JavaScript 去混淆器，覆盖表达式求值、字面量规范化、
编码解码、查表 / 引用解析和语法糖还原，表达式语句的控制流还原，以及
跨语句的“声明 + 赋值”合并。

默认开启的变换都带有作用域、Binding、directive prologue、原型链等安全
约束；启发式的 Base64 / URL / HTML 字符串解码需要显式开启。

## 使用

```bash
pnpm install

# 直接处理文件，输出到 stdout
node src/cli.js target.js

# 写入文件，并生成紧凑输出
node src/cli.js target.js -o target.deobfuscated.js --compact

# 额外尝试 Base64 / URL / HTML 编码字符串解码（启发式）
node src/cli.js target.js --decode-strings

# 在 QuickJS 沙箱中执行 XOR / RC4 / 自定义解码函数
node src/cli.js target.js --sandbox

# 查看所有选项
node src/cli.js --help
```

| 选项                     | 说明                                        |
| ------------------------ | ------------------------------------------- |
| `-o, --output <file>`    | 输出文件；缺省写 stdout                     |
| `--source-type <type>`   | `script` / `module` / `unambiguous`（默认） |
| `--jsx`                  | 启用 JSX 语法                               |
| `--typescript`           | 启用 TypeScript 语法                        |
| `--compact`              | 紧凑输出                                    |
| `--decode-strings`       | 启用启发式 Base64 / URL / HTML Entity 解码  |
| `--sandbox`              | 启用 QuickJS 沙箱执行解码调用               |
| `--sandbox-timeout <ms>` | 单次沙箱执行超时（默认 1000）               |
| `--max-passes <n>`       | 声明合并迭代上限（默认 10）                 |
| `--max-rounds <n>`       | 整组 pass 迭代上限（默认 4）                |

作为库使用：

```js
import { deobfuscate, deobfuscateAsync } from "./src/index.js";

// 同步流水线（不包含沙箱）
const output = deobfuscate("var a = 0x10 * 2; var b = !0;");
// var a = 32;
// var b = true;

// 异步流水线（可选 QuickJS 沙箱）
const output2 = await deobfuscateAsync(code, {
  sandbox: true,
  sandboxOptions: { timeoutMs: 500, maxStringLength: 10_000 },
});
```

只启用声明合并 pass：

```js
import { transformSync } from "@babel/core";
import { mergeDeclarationAndAssignment } from "./src/transformer/declaration/index.js";

transformSync(code, {
  configFile: false,
  babelrc: false,
  plugins: [mergeDeclarationAndAssignment()],
});
```

## 功能概览

| 类别          | 能力                                                                 | 默认                     |
| ------------- | -------------------------------------------------------------------- | ------------------------ |
| 表达式求值    | 算术 / 位运算 / 比较 / 逻辑 / 三元 / 逗号 / 模板字符串常量折叠       | 开                       |
| 编码与转义    | 进制还原（`0x1F`→`31`）、字符串转义解码（`"\x41"`→`"A"`）            | 开                       |
| 已知解码调用  | `atob` / `decodeURI(Component)` / `unescape` / `String.fromCharCode` | 开                       |
| 字符串解码    | Base64 / Base64URL / URL Encode / HTML Entity 启发式解码             | 关（`--decode-strings`） |
| 查表解析      | 字面量对象 / 数组 / 字符串的自身属性读取                             | 开                       |
| 数组 / 对象池 | `table[0]`、`pool.key` 形式的常量表还原                              | 开                       |
| 语法糖        | `obj["key"]`→`obj.key`、静态模板→字符串、`RegExp("\\d+")`→`/\d+/`    | 开                       |
| 语句还原      | `&&` / `\|\|` / 三元表达式语句 → `if` 分支                           | 开                       |
| 声明合并      | `var a; a = 1;` → `var a = 1;`（含跨分支 / 循环下移）                | 开                       |
| 函数内联      | 单 return 纯函数 + 常量实参 → 字面量 / 查表结果                      | 开                       |
| 沙箱执行      | QuickJS 执行自包含解码函数（循环 XOR / RC4 / 自定义编码）            | 关（`--sandbox`）        |
| 控制流还原    | 线性 switch 状态机 dispatcher → 顺序语句                             | 开                       |

## 各 pass 的安全边界

### 1. 表达式求值

只求值**自包含常量表达式**：字面量、常量运算、模板字符串、三元 / 逗号。
不解析任何标识符或函数调用，因此不会被作用域遮蔽、getter 或运行时
副作用影响。

```js
0x10 * 2        → 32
1 << 4          → 16
!0 / !1         → true / false
"he" + "llo"    → "hello"
true ? 1 : 2    → 1
(1, 2, 3)       → 3
```

逻辑短路在左侧可判定时不求右侧值：

```js
false && f()    → false
true && f()     → f()
null ?? 1       → 1
```

`NaN` / `Infinity` / `-0` 不会被折成可被遮蔽的全局标识符，保持原样。

### 2. 字面量与编码

Babel 会保留 `extra.raw`，所以去混淆 pass 会删除它，让生成器按规范值
重新输出：

```js
0x1F             → 31
0b1010           → 10
1_000            → 1000
"\x41B"     → "AB"
```

已知全局解码函数只有在**未被遮蔽、未被静态改写**且不存在直接 `eval` /
`with` 时才会折叠：

```js
atob("aGVsbG8=")            → "hello"
decodeURIComponent("%41")   → "A"
String.fromCharCode(65, 66) → "AB"
```

Base64 / URL / HTML 的**原始字符串启发式解码**默认关闭，因为它可能误伤
看起来像编码的普通字符串。启用后仍会跳过 import/export/require 等模块
说明符位置。

### 3. 查表与引用解析

字面量成员访问只解析**自身数据属性**：

```js
({"a": 1})["a"]   → 1
[1, 2][0]         → 1
[1, 2].length     → 2
"abc".length      → 3
"abc"[1]          → "b"
```

以下情况保持原样：

- 缺失属性（可能来自原型链，例如 `({}).toString`）；
- 越界索引（原型可能被扩展）；
- getter / setter / method / spread 对象；
- `__proto__` 属性；
- 赋值 / `delete` / 解构目标等非读取位置。

常量表还原支持数组和对象：

```js
var table = ["alpha", "beta"];
table[0]       → "alpha"
table.length   → 2

const pool = { a: 1, b: "x" };
pool.a         → 1
pool["b"]      → "x"
```

要求绑定没有被重新赋值，且**所有引用**都是可静态解析的成员读取。只要出现
一次 `push`、元素赋值、`delete`、`Object.freeze`、把表传给其他函数等
“逃逸”行为，整个表就保持原样。声明本身不会被删除，因此副作用和全局
绑定语义不变。

### 4. 语法糖

```js
obj["foo"]          → obj.foo        （仅合法 ASCII 标识符）
`hello`             → "hello"
`a${1}b`            → "a1b"
new RegExp("\\d+")  → /\d+/
RegExp("a", "g")    → /a/g
```

以下情况不转换：

- 动态模板（`` `${x}` ``）不转成字符串拼接——模板的 ToString 语义与 `+`
  的 ToPrimitive 语义并不等价；
- 含 `/` 或行终止符的 RegExp pattern（Babel 生成 regex literal 时不会
  自动转义 `/`）；
- 空 pattern、动态参数、被遮蔽的 `RegExp`。

### 5. 表达式语句转 if

只处理**值会被丢弃**的 ExpressionStatement：

```js
a && b();            → if (a) b();
a || b();            → if (!a) b();
c ? a() : b();       → if (c) a(); else b();
a(), b && c(), d();  → a(); if (b) c(); d();
```

`&&` / `||` 的左值只求值一次，`if` 的 ToBoolean 判定与短路语义完全一致；
逗号表达式拆成顺序语句时求值顺序不变。以下情况保持原样：

- 值被使用的位置（`return a && b`、赋值、实参、初始化器）；
- 存在直接 `eval`：表达式语句的 completion value 会参与 eval，而 `if`
  的 completion value 与原逻辑表达式不同；
- `??`：`document.all` 这类 IsHTMLDDA 对象满足 `x == null` 却不满足
  `??` 的 IsNullOrUndefined，转换并不等价；
- 拆分逗号表达式时首元素是 directive prologue 位置的字符串字面量。

### 6. directive 保护

Babel 重新生成代码时会丢掉括号，导致 `("use strict");` 变成真正的
directive。工具会：

- 禁止任何 pass 在 directive prologue 位置把表达式替换成字符串字面量；
- 把带括号的 prologue 字符串改写为 `(0, "use strict");`，保持非 directive
  语义。

## 声明与赋值合并

核心策略是**把声明下移到赋值处**，而不是把赋值上移：

```js
// before
var x;
init();
if (cond) x = compute();

// after
init();
if (cond) var x = compute();
```

因为 `var` 绑定在进入函数时已经创建并初始化为 `undefined`，声明文本位置
无关；赋值点完全不动，副作用、控制流、循环次数都不变。

| 风险                                   | 处理方式                         |
| -------------------------------------- | -------------------------------- |
| 赋值在嵌套函数里                       | 跳过（移进去会创建新绑定）       |
| 被 `let` / 参数 / class / 块级函数遮蔽 | 按 Binding 身份跳过              |
| `let` / `const` 的 TDZ                 | 只允许紧邻赋值的就地合并         |
| `let` RHS 读取目标或后续 declarator    | 跳过                             |
| `let` RHS 调用用户代码 / getter / eval | 跳过（仅允许静态初始化器）       |
| 声明后还有带初始化器的 declarator      | 跳过紧邻合并，改用保持顺序的拆分 |
| `export var x;`                        | 只允许就地合并                   |
| `for (var x;;)` 头部                   | 跳过                             |
| 解构 / 复合赋值 / 非语句位置赋值       | 跳过                             |

## 受限函数内联（第 1 阶段）

只处理**单一 return 表达式的纯函数**，并且所有实参都是常量：

```js
function d(i) {
  return table[i - 0x10];
}
var table = ["a", "b", "c"];
var x = d(0x12); // → var x = "c";
```

内联后必须能化简成字面量或常量表读取结果，否则放弃，不留下半成品。
安全约束：

- 函数绑定未被重新赋值，且初始化顺序可证明（避免把 `f(); const f = ...`
  的 TDZ 错误折叠掉）；
- 实参全部是常量（有副作用 / 非常量的实参直接跳过）；
- return 表达式不含调用、赋值、`this`、`arguments`、嵌套函数、eval、with；
- 自由引用在调用点解析到同一 Binding（防捕获），外部绑定必须 constant；
- 递归、默认参数、rest 参数、实参个数不匹配都跳过。

## QuickJS 沙箱执行（第 2 阶段）

用于第 1 阶段无法内联的多语句解码函数：

```js
function dec(s, k) {
  var r = "";
  for (var i = 0; i < s.length; i++) {
    r += String.fromCharCode(s.charCodeAt(i) ^ k);
  }
  return r;
}
var out = dec("\x10\x1d\x14\x14\x17", 0x78); // → var out = "hello";
```

实现上：

- 提取候选函数源码 + 常量实参，在 QuickJS 中执行；
- 每次执行使用独立 Runtime / Context，只暴露标准内建和最小 `atob` / `btoa`；
  没有网络、文件、定时器、process；
- 硬上限：超时、内存、栈、源码长度、返回字符串长度；
- 只接受原始类型返回值，否则放弃；
- 函数必须自包含：只能引用局部绑定和确定性标准内建；外部绑定、未知全局、
  `this` / `arguments`、`eval` / with、`Math.random`、`constructor` /
  `prototype` / `__proto__` 链、外部 mutation 都会拒绝；
- 程序存在直接 eval 或使用的全局被静态改写时，整体跳过。

QuickJS 的 WASM 初始化是异步的，因此沙箱能力通过
`deobfuscateAsync()` / `--sandbox` 提供；同步 API 传入 sandbox 会明确报错。

## switch dispatcher 还原（第 3 阶段子集）

识别经典控制流平坦化：

```js
var state = 0;
while (true) {
  switch (state) {
    case 0:
      a();
      state = 1;
      continue;
    case 1:
      b();
      state = 2;
      continue;
    case 2:
      return c();
  }
}
// →
a();
b();
return c();
```

只有在状态图从入口开始是一条**无环、无歧义**的链时才展开。以下情况保持
原结构：

- case 内存在条件赋值 / 分支跳转 / fallthrough；
- 状态变量在 dispatcher 之外被读取或写入；
- case 内出现 `let` / `const` / function / class 等作用域相关声明；
- case body 内出现 break / continue / return / throw（终止符除外）；
- 存在环、无法静态确定入口状态、未展开 case 带 `var` 声明；
- 程序存在直接 eval，或 loop 位于 with 中。

## 运行时引擎（src/engine）

`src/engine/` 是独立于去混淆 pass 的**统一运行时封装**，由三部分组成：

- **runtime**：`quickjs`（WASM，强宿主隔离）与 `vm`（Node V8 context，
  弱隔离）两个执行驱动；
- **shim**：可配置补环境，以源码注入 guest，覆盖 window / navigator /
  location / screen / document / storage / timers / performance / crypto /
  console / events / network；
- **verify**：54 条对抗性探针 + 确定性 / 差分检查 + z3 形式化证明。

```js
import { createSandbox, runProbes } from "./src/engine/index.js";

const sandbox = await createSandbox({ runtime: "quickjs", profile: "chrome-120-macos" });
const result = sandbox.evaluate("navigator.userAgent");
const evidence = runProbes(sandbox);
await sandbox.dispose();
```

```bash
pnpm engine:verify          # 输出可复现的 JSON 证据
pnpm vitest run tests/engine
```

设计与威胁模型见 [src/engine/README.md](src/engine/README.md)，
证明义务与不可证明边界见 [docs/engine-verification.md](docs/engine-verification.md)。

## 目录结构

`index.js` 只做入口聚合（barrel），不包含业务逻辑；`src/utils/` 是统一的
工具封装层（Babel API、文件读写、Scope、全局污染分析等）。

```
src/
  index.js                                      # 公共入口，仅 re-export
  cli.js                                        # CLI 入口 + parseArgs / runCli
  transformer/
    control-flow/
      index.js
      switch-dispatcher.js                      # pass 入口
      analyze-dispatcher.js                     # 组合各分析步骤
      loop-pattern.js                           # 无限循环 + switch 识别
      case-parser.js                            # case 解析
      case-body-safety.js                       # case body 安全校验
      state-assignment.js                       # `state = const` 解析
      state-key.js                              # switch 值 → key
      entry-state.js                            # 入口状态读取
      state-usage.js                            # 状态变量使用范围校验
      linearize.js                              # 状态图线性化
    declaration/
      index.js
      merge-declaration-and-assignment.js       # pass 入口
      run-pass.js                               # 一轮完整处理
      collect-candidates.js                     # 声明 / 赋值候选收集
      process-declaration.js                    # 单声明调度
      fold-adjacent.js                          # 紧邻赋值合并
      move-to-assignment.js                     # var 下移到赋值
    expression/
      index.js
      evaluator.js                              # 常量表达式求值
      literal-node.js                           # 原始值 → AST 字面量
      constant-folding.js
      literal-normalizer.js
      decoder-calls.js
      member-access.js
      literal-lookup.js
      regexp-literal.js
      string-decoders.js
      decode-literals.js
      sequence.js
      assignment.js
      static-initializer.js
    inline/
      index.js
      function-inlining.js                      # pass 入口
      resolve-function.js                       # 函数绑定解析
      return-expression.js                      # 单 return 提取
      expression-purity.js                      # 纯 / 小表达式检查
      free-references.js                        # 捕获 / 自由引用校验
      constant-arguments.js                     # 常量实参
      binding-initialization.js                 # TDZ / 初始化顺序
      with-scope.js                             # with 检测
      substitute-expression.js                  # 参数替换
      simplify-inlined-expression.js            # 内联结果化简
    reference/
      index.js
      table-analysis.js                         # 常量表只读 / mutation 分析
      literal-tables.js                         # 字符串数组 / 对象常量池
    sandbox/
      index.js
      quickjs.js                                # QuickJS 封装 + 资源限制
      execute-decoder.js                        # pass 入口
      call-eligibility.js                       # 候选调用组合门禁
      sandbox-source.js                         # 沙箱源码构造
      function-safety.js                        # 安全遍历编排
      check-reference.js                        # 自由标识符检查
      check-member.js                           # 成员访问检查
      check-write-target.js                     # 写目标检查
      check-callee.js                           # 调用目标检查
      member-chain.js                           # 成员链解析
      safety-constants.js                       # 白名单 / 常量
    statement/
      index.js
      statement.js                              # 语句列表 / 替换 / 删除
      expression-to-if.js                       # 表达式语句（逻辑 / 三元）转 if
      directive.js                              # directive 安全保护
  utils/
    deobfuscate.js                              # buildPlugins / runPipeline / 去混淆 API
    babel.js                                    # transform / generate 封装
    fs.js                                       # 文件读取 / 写入封装
    globals.js                                  # 全局污染 / 直接 eval 检测
    scope.js                                    # Babel Scope / Binding 工具
    path.js                                     # NodePath 存活判断
tests/vv/                                       # 严格 V&V（仓库级工具，非发布库）
  index.js                                      # 公共入口，仅 re-export
  cli.js                                        # 六阶段 CLI + parseVvArgs / runVvCli
  config.json                                   # 严格策略 / lane 列表 / 阈值
  config.js                                     # 严格默认策略 + 未知 key 校验
  baselines/
    detection.json                              # 检测基线（--update-baseline）
    api.json                                    # 公共 API type / arity 基线
  stage-order.js                                # 阶段顺序 / 产物文件名
  run.js                                        # 上下文、阶段编排、manifest
  evidence.js                                   # payload / chain hash、证据目录读写
  report.js                                     # Markdown / 终端摘要
  lanes.js                                      # lane 执行器 / 缺失与崩溃处理
  checks/                                       # 11 项代码质量检查
    index.js
    format.js lint.js types.js syntax.js static.js
    dead-code.js duplicate.js complexity.js
    code-smell.js api-compat.js documentation.js
  test-lanes/                                   # 10 项测试分类
    index.js
    suite-groups.js                             # 单元 / 模块 / 接口分类
    differential.js metamorphic.js combinatorial.js
    fuzz.js property.js boundary.js compilation.js
    generators.js helpers.js
  validate/                                     # 5 项验证驱动
    index.js
    formal.js                                   # z3 数据证明
    simulation.js                               # expected 模型仿真
    static-analysis.js                          # 作用域 / 自由变量
    runtime-monitor.js                          # 内建对象 / options 监控
    statistical.js                              # Wilson 置信区间
  corpus/
    builtin.js                                  # 内置语义语料
    index.js                                    # 语料加载 / 规范化 / corpusHash
  harness/
    stable.js                                   # 规范化序列化 / SHA-256
    execute.js                                  # node:vm 隔离执行 + 行为指纹
    static-analysis.js                          # 解析 / directive / 风险 / 残留特征
    transform.js                                # 变换缓存 + fresh 重放
    test-runner.js                              # vitest JSON reporter 封装
    environment.js                              # Node / 工具版本 / git 指纹
  stages/
    detect.js                                   # 1. 检测
    test.js                                     # 2. 测试
    verify.js                                   # 3. 验证
    evaluate.js                                 # 4. 评估
    confirm.js                                  # 5. 确认
    accept.js                                   # 6. 验收
.vv/                                            # 运行时证据目录（gitignored）
  reports/<run-id>/                             # 六阶段产物 + summary.md
tests/
  declaration.test.js         # 声明合并 + 运行时语义对比
  expression.test.js          # 表达式 / 字面量 / 成员 / RegExp / 解码
  inline.test.js              # 函数内联 + 运行时语义对比
  reference.test.js           # 数组与对象常量池
  sandbox.test.js             # QuickJS 执行 / 资源限制 / 安全门禁
  control-flow.test.js        # switch dispatcher 还原
  semantics-random.test.js    # 随机程序差分语义测试
  cli.test.js                 # CLI 参数与 IO
  target.test.js              # 真实 bundle 集成测试
  vv.test.js                  # V&V 框架自测（漂移 / 篡改 / 豁免 / CLI）
```

### 扩展新 pass

1. 在 `src/transformer/` 对应子目录新建原子实现文件；
2. 在该目录的 `index.js`（barrel）中追加 re-export；
3. 在 `src/deobfuscate.js` 的 `buildPlugins()` 中按需要加入；
4. 在 `tests/` 中同时断言输出形态与运行时语义。

`deobfuscate()` 会重复执行整组 pass（默认最多 4 轮），以处理 pass 之间
互相创造机会的情况，例如：常量折叠先把下标变成字面量，字符串数组下一轮
才能解析。

## 测试

```bash
pnpm test          # 或 ./node_modules/.bin/vitest run
```

覆盖：

- 常量折叠、字面量规范化、directive 语义保护；
- 全局解码调用与遮蔽 / 污染 / eval 防护；
- 字面量成员读取、原型链缺失属性、越界索引、访问器、spread；
- 字符串数组 / 对象常量池的还原与“任何逃逸即放弃”；
- RegExp / 模板 / 计算属性语法糖；
- 表达式语句的逻辑 / 三元还原，以及 eval / directive 安全边界；
- 声明合并的嵌套函数、遮蔽、TDZ、求值顺序；
- 随机生成程序的**原代码 vs 去混淆代码运行时行为对比**；
- 245KB 真实 bundle 的集成与幂等性测试。

## Verification & Validation（严格 V&V）

除单元 / 集成测试外，仓库内置 fail-closed 的六阶段 V&V 工作流，用于回答
“输出是否等价、证据是否可信、能否验收”：

| 阶段          | 命令               | 作用                                                                   |
| ------------- | ------------------ | ---------------------------------------------------------------------- |
| 检测 detect   | `pnpm vv:detect`   | 输出解析、directive / 风险 / 全局污染漂移、体积与残留特征、基线回归    |
| 测试 test     | `pnpm vv:test`     | 执行 vitest，要求全绿且测试数达标                                      |
| 验证 verify   | `pnpm vv:verify`   | 差分语义、幂等、确定性、可解析性、directive 完整性、预期行为           |
| 评估 evaluate | `pnpm vv:evaluate` | 变换覆盖率、压缩体积、耗时、残留特征消除率、质量评分与阈值             |
| 确认 confirm  | `pnpm vv:confirm`  | payload / chain hash、配置与语料绑定、抽样重放、需求追溯               |
| 验收 accept   | `pnpm vv:accept`   | 12 条验收标准（9 核心 + 3 类覆盖）+ 豁免，输出 `ACCEPTED` / `REJECTED` |

```bash
pnpm vv                 # 六阶段全量（默认 strict）
pnpm vv:verify          # 只做语义 / 幂等 / 确定性验证
pnpm vv:accept          # 读取 .vv/reports 下最近一次证据并裁决
pnpm vv:baseline        # 重建检测基线 tests/vv/baselines/detection.json
```

分类矩阵：

- **检测**：format / lint / types / syntax / static / dead-code / duplicate /
  complexity / code-smell / api-compat / documentation，共 11 项；
- **测试**：unit / module / interface / differential / metamorphic /
  combinatorial / fuzz / property / boundary / compilation，共 10 项；
- **验证**：formal（z3）/ simulation（expected 模型）/ static-analysis /
  runtime-monitor / statistical（Wilson 95%），共 5 项。

任一启用 lane 缺失、崩溃或失败都会让对应阶段失败；验收额外要求三类
覆盖矩阵全部通过。

- 默认 strict：缺上游证据、缺差分样本、warning、证据篡改都会失败；
- 每个可执行 case 在隔离 `node:vm` 中做“原程序 vs 输出”差分执行，比较
  完成值、异常、console 输出与超时；
- `--decode-strings` 这类有意改变字符串语义的能力必须通过 `expected`
  声明并校验，不能伪装成语义等价；
- 证据写入 `.vv/reports/<run-id>/`，包含 payload / chain SHA-256，绑定
  `configHash`、`corpusHash`、git 与 Node 环境；
- 阈值与豁免见 `tests/vv/config.json`；完整阶段契约、证据格式与扩展方式见
  [docs/verification-validation.md](docs/verification-validation.md)。

## 已知限制

- 沙箱可以执行自包含的 XOR / RC4 / 自定义解码函数；如果函数依赖外部的
  S-box / 常量表 / helper 函数，目前不会自动打包依赖，会保持原样。
- AES / RC4 的具体实现若使用未列入白名单的全局或外部 binding，也会被
  安全门禁拒绝。
- switch dispatcher 只还原**线性无环**状态链；条件分支、fallthrough、
  循环状态图、case 内复杂声明都保持原结构。
- 尚未实现通用的有界抽象解释 / 符号执行；第 3 阶段目前只落地了 dispatcher
  这一确定性较高的子集。
- 字符串数组 / 对象常量池只处理**直接成员读取**；不追踪解码函数、偏移函数
  或运行时构造的索引（`table[decoder(i - 0x10)]` 这类形态保持原样）。
- 数组 / 对象解构、扩展运算符展开尚未实现。
- 动态模板不转换为字符串拼接（语义不完全等价）。
- `--decode-strings` 是启发式能力，可能误伤普通字符串，默认关闭。
- 声明合并 / dispatcher 还原后不会主动删除已经无引用的声明；这是为了保持
  副作用与绑定存在性语义，需要时可接一个独立的 dead-code pass。
