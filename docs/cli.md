# CLI 使用文档

`cj` 的命令行入口是 `src/cli.js`，也通过 `package.json` 的 `bin` 暴露为 `cj`。

```bash
node src/cli.js <input.js> [options]
# 或（安装后）
cj <input.js> [options]
```

所有选项的定义、默认值、适用模式与帮助文本都来自同一张表 [`src/cli/options.js`](../src/cli/options.js)；`node src/cli.js --help` 是权威列表，本文件按用途解释它们如何组合。

## 1. 模式

CLI 有五个模式，**最多选择一个**：

| 模式 | 做什么 | 是否执行输入 | 默认 |
| --- | --- | --- | --- |
| `--deobfuscate` | 快速去混淆：只做变换，不重建、不验证、不过 lint | 否（`--sandbox` 只在沙箱内执行解码器与前导） |  |
| `--clean` | 一站式 fail-closed 清洁：重建 + 封闭运行时等价验证（至少 2 次重放）+ lint 门禁 | 是（仅封闭运行时） | ✅ |
| `--rebuild` | 无副作用全程序重建：固定点 + 静态契约 + 审计 | 否 |  |
| `--restore` | 重建 + 封闭运行时等价验证 | 是（仅封闭运行时） |  |
| `--analyze` | 只读静态分析：输出 JSON 模型报告 | 否 |  |

### 模式推断规则

```text
1. 显式模式（--deobfuscate / --rebuild / --restore / --clean / --analyze）
   → 使用该模式；多个显式模式互斥。
2. 没有显式模式，但给了 --sandbox 或 --decode-strings
   → 快速去混淆路径（deobfuscate）。
3. 没有显式模式
   → 默认 clean。
```

注意两个容易混淆的组合：

- `--sandbox`：没有显式模式时走**快速去混淆**；
- `--clean --sandbox`：在 clean 前增加**沙箱预处理**，仍执行重建与等价验证。

## 2. 选项分类

`--option=value` 与 `--option value` 等价（只对长选项生效；值里可以继续包含 `=`）。

### 输入 / 输出

| 选项                  | 说明                                          |
| --------------------- | --------------------------------------------- |
| `<input.js>`          | 输入文件；必需（`--help` / `--version` 除外） |
| `-o, --output <file>` | 结果写到文件；省略时写 stdout                 |
| `--compact`           | 紧凑输出（代码或 JSON）                       |

### 解析

| 选项                   | 说明                                        |
| ---------------------- | ------------------------------------------- |
| `--source-type <type>` | `script` / `module` / `unambiguous`（默认） |
| `--jsx`                | 启用 JSX 解析插件                           |
| `--typescript`         | 启用 TypeScript 解析插件                    |

### 分析

| 选项 | 说明 |
| --- | --- |
| `--analyses <list>` | `--analyze` 的分析层子集：`dataflow, abstract, symbolic, callgraph, taint, dynamic`；默认全部静态层 |
| `--dynamic <file>` | 注入运行时观察 JSON，做静态 × 动态交叉验证；从不执行输入 |
| `--cpg` | 附加代码属性图（CPG）JSON |
| `--insight` | `--analyze` 时输出洞察引擎 JSON；在 rebuild / restore / clean 时附加只读 `audit.insight` 证据 |
| `--trace <file>` | 洞察交叉验证用的运行时 trace；必须同时给 `--insight` |

### 引擎预算

| 选项 | 说明 |
| --- | --- |
| `--max-passes <n>` | 最大合并迭代次数（默认 10） |
| `--max-rounds <n>` | 最大整条流水线迭代次数（默认 4；`--sandbox` 快速路径与 rebuild / restore / clean 为 8） |

### 沙箱

| 选项 | 说明 |
| --- | --- |
| `--sandbox` | 在 QuickJS 沙箱中执行解码器与前导重放；无显式模式时隐含 deobfuscate，配合 `--clean` 时作为预处理 |
| `--sandbox-timeout <ms>` | 单次沙箱调用超时（默认 1000；需要 `--sandbox`） |

### 验证

| 选项 | 说明 |
| --- | --- |
| `--timer-horizon <ms>` | restore / clean 的虚拟定时器排空窗口（默认 600000） |
| `--replays <n>` | restore / clean 每侧重放次数（默认 2；clean 至少 2） |
| `--audit <file>` | 审计清单输出路径 |
| `--no-strict` | 保留未通过验证的 rebuild / restore 结果；clean 会把它记录为 override 但仍强制 strict |

### 运行期证据

| 选项 | 说明 |
| --- | --- |
| `--runtime-trace` | restore / clean：在封闭运行时执行插桩副本，记录 `audit.runtimeTrace` |
| `--fuzz` | restore / clean：执行 concolic 模糊测试，记录 `audit.fuzz` |
| `--decisions` | rebuild / restore / clean：在 `audit.adjudication` 中输出每条裁决记录；默认只输出 summary |

`--decisions` 属于证据类别，只改变审计证据的**序列化粒度**，不改变 `status` / `rejection` / 输出代码：

- 默认（不传）：`audit.adjudication` 只含 `schemaVersion` / `summary` / `hash`；
- `--decisions`：映射为库选项 `adjudication: "full"`，额外输出按 `anchorId` 字典序
  排序的 `decisions` 数组；`summary` 与 `hash` 与默认模式相同；
- 库选项还支持 `adjudication: "off"`（rebuild 完全不输出该键）与 `"summary"`； CLI 只暴露默认 summary 与 `--decisions` 两种。
- 裁决记录写入 `--audit <file>` 指定的 JSON；未给 `--audit` 时审计不会输出，
  因此看不到 `decisions`。
- 单条 `reject` 是该 anchor 的**局部拒绝**，不代表整个候选失败；全局结论仍看 `status` / `rejection`。字段与 `check` / `code` 约定见 [还原规格 R4.1](restore-spec.md#r41-精细化裁决日志auditadjudication)。

### 验证驱动缩减

| 选项                      | 说明                                            |
| ------------------------- | ----------------------------------------------- |
| `--reduce`                | 删除 / 桩化未被观测的代码；只接受重放等价的候选 |
| `--reduce-candidates <n>` | 最大候选尝试数（默认 48；需要 `--reduce`）      |
| `--reduce-rounds <n>`     | 最大缩减轮数（默认 8；需要 `--reduce`）         |

### 语义变换

| 选项               | 说明                                                |
| ------------------ | --------------------------------------------------- |
| `--decode-strings` | 启发式 Base64 / URL / HTML 解码（隐含 deobfuscate） |

### 元信息

| 选项            | 说明                 |
| --------------- | -------------------- |
| `-h, --help`    | 打印按类别分组的帮助 |
| `-v, --version` | 打印版本号           |

## 3. 模式 × 选项兼容矩阵

`D` = deobfuscate，`B` = rebuild，`R` = restore，`C` = clean，`A` = analyze。

| 选项 | D | B | R | C | A | 约束 |
| --- | :-: | :-: | :-: | :-: | :-: | --- |
| `-o`, `--compact` | ✓ | ✓ | ✓ | ✓ | ✓ |  |
| `--source-type`, `--jsx`, `--typescript` | ✓ | ✓ | ✓ | ✓ | ✓ |  |
| `--analyses`, `--dynamic`, `--cpg` |  |  |  |  | ✓ |  |
| `--insight` |  | ✓ | ✓ | ✓ | ✓ |  |
| `--trace` |  | ✓ | ✓ | ✓ | ✓ | 需要 `--insight` |
| `--max-passes`, `--max-rounds` | ✓ | ✓ | ✓ | ✓ |  |  |
| `--sandbox` | ✓ |  |  | ✓ |  |  |
| `--sandbox-timeout` | ✓ |  |  | ✓ |  | 需要 `--sandbox` |
| `--timer-horizon`, `--replays` |  |  | ✓ | ✓ |  |  |
| `--audit`, `--no-strict` |  | ✓ | ✓ | ✓ |  |  |
| `--runtime-trace`, `--fuzz` |  |  | ✓ | ✓ |  |  |
| `--decisions` |  | ✓ | ✓ | ✓ |  |  |
| `--reduce` |  |  | ✓ | ✓ |  |  |
| `--reduce-candidates`, `--reduce-rounds` |  |  | ✓ | ✓ |  | 需要 `--reduce` |
| `--decode-strings` | ✓ |  |  |  |  |  |

不在允许模式内的组合会 **fail loudly**，而不是被静默忽略。与旧版本相比，`--replays` / `--timer-horizon` / `--no-strict` 以及 `--sandbox` / `--decode-strings` 隐含的快速路径都按这张矩阵校验。例如：

```bash
node src/cli.js target.js --sandbox --audit audit.json
# cj: --audit only applies to --rebuild, --restore, --clean (current mode: --deobfuscate)
```

`--analyze` 是纯只读模式，与任何变换 / 验证选项组合都会报错。

## 4. 典型用法

```bash
# 默认：一站式 clean
node src/cli.js target.js

# 快速去混淆
node src/cli.js target.js --deobfuscate -o target.deobfuscated.js --compact

# 无副作用重建 + 审计
node src/cli.js target.js --rebuild -o target.rebuilt.js --audit rebuild.audit.json

# 封闭运行时还原
node src/cli.js target.js --restore --replays 2 -o target.restored.js \
  --audit restore.audit.json

# 一站式 clean + 审计
node src/cli.js target.js --clean -o target.clean.js --audit clean.audit.json

# clean + 沙箱前导 + 验证驱动缩减
node src/cli.js target.js --clean --sandbox --reduce --compact \
  -o target.clean.js --audit clean.audit.json

# 只读分析
node src/cli.js target.js --analyze -o analysis.json
node src/cli.js target.js --analyze --analyses dataflow,taint
node src/cli.js target.js --analyze --cpg -o analysis.json
node src/cli.js target.js --analyze --insight -o insight.json
node src/cli.js target.js --analyze --insight --cpg -o insight.json

# 注入运行时观察 / trace 做交叉验证
node src/cli.js target.js --analyze --dynamic observations.json
node src/cli.js target.js --analyze --insight --trace runtime-trace.json

# 真实动态证据
node src/cli.js target.js --restore --runtime-trace --fuzz \
  --audit restore.audit.json

# 输出每条精细化裁决（写入 audit.adjudication.decisions）
node src/cli.js target.js --rebuild --decisions --audit rebuild.audit.json
node src/cli.js target.js --clean --reduce --decisions --audit clean.audit.json
```

## 5. `--dynamic` 观察文件

观察是纯数据，必须绑定到被分析的源码：

```json
{
  "sourceHash": "0123456789abcdef",
  "complete": true,
  "branches": [{ "line": 12, "taken": true }],
  "taint": [{ "sink": { "name": "eval", "line": 12 } }],
  "inputs": { "globals": { "flag": true } }
}
```

- `sourceHash` 必须等于 `sourceHash(source)`；
- `complete` 必须严格为 `true`；
- `branches` 可用 `nodeId` 或 `line` / `column` 定位；
- `taint` 的 sink 需要 `nodeId`、`line` 或 `name`；
- `inputs` 会触发 concolic 路径比对。

计算 `sourceHash`：

```bash
node --input-type=module -e "
import { readFileSync } from 'node:fs';
import { sourceHash } from './src/insights/index.js';
console.log(sourceHash(readFileSync('target.js', 'utf8')));
"
```

未绑定、过期、被截断或与静态证明矛盾的观察会令 `complete: false`，并记录 `dynamic-unbound` / `max-dynamic-events` / `dynamic-contradiction` 等限制；指纹过期写入 `dynamic.observations.errors[].code = "dynamic-stale"`。

## 6. 退出码与报告判读

- **0**：命令完成。报告中的 `complete: false` / `truncated: true` 只表示
  分析置信度，不是 CLI 失败。
- **1**：参数错误、未知分析层、输入不可读 / 非 UTF-8、观察或 trace 文件
  不可读、写出失败、分析器抛错，或 verified 模式回退。

`--analyze` 的输出是一个稳定、可序列化的 JSON 报告，主要字段：

```text
schemaVersion, engine, sourceType, analyses, taxonomy, functions, effects,
callgraph, dataflow, abstract, symbolic, taint, hybrid, dynamic,
findings, limitations, complete, errors, budgets, summary
```

- `cpg` 只在请求 `--cpg` 时出现；`dynamic` / `hybrid` 键始终存在，未请求或不可用时为 `null`（默认分析层含 `abstract` + `symbolic`，所以 `hybrid` 默认非 `null`）；
- `summary` 汇总计数、`complete`、`limitations` 与预算；
- `findings` 按 `nodeId`、`code` 稳定排序。

报告字段的完整契约见 [程序分析契约](program-analysis.md)。

## 7. 帮助文本

```bash
node src/cli.js --help
```

帮助按类别输出：Modes / Input / Output / Parsing / Analysis / Engine Budgets / Sandbox / Verification / Runtime Evidence / Verified Reduction / Semantic Transforms / Meta。新的选项只需在 `src/cli/options.js` 登记一次，解析、
校验与帮助文本会同步生成。
