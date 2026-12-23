# CLI 使用文档

**先按执行权限选模式，再按审计状态判断能否使用输出。** 只需解释程序时选 `--analyze`，需要静态重建时选 `--rebuild`。允许重放且需要差分 lint 时，使用默认的 `--clean`。

**处理不可信输入前，先核对[运行时隔离边界](engine-verification.md)。** 宿主需在进程外提供隔离。单独指定 `--sandbox` 或 `--decode-strings` 会切换到快速路径，不会验证整份输出。

`cj` 的命令行入口是 `packages/cj/src/cli.ts`，也通过 `packages/cj/package.json` 的 `bin` 暴露为 `cj`。

```bash
pnpm cj -- <input.js> [options]
# 或（安装后）
cj <input.js> [options]
```

所有选项的 flag、类型、取值约束、适用模式、依赖与帮助文本都来自同一张表 [`packages/cj/src/cli/options.ts`](../packages/cj/src/cli/options.ts) 的 `OPTION_SPECS`；未指定选项的默认值由同文件的 `createDefaultState()` 归一化。`pnpm cj -- --help` 是权威列表，本文件只解释它们如何组合。输入文件是必需的位置参数（`--help` / `--version` 除外）；`--version` 只能单独使用，不能与输入、模式或其他选项组合。

## 1. 模式

CLI 有五个模式，**最多选择一个**，默认 `--clean`：

| 模式 | 做什么 | 是否执行输入 |
| --- | --- | --- |
| `--deobfuscate` | 快速去混淆：只做变换，不重建、不验证、不过 lint | 默认不执行；`--sandbox` 可执行解码器、前导和受限表达式 |
| `--clean` | 一站式 fail-closed 清洁：重建 + 封闭运行时等价验证 + lint 门禁 | 是（仅封闭运行时） |
| `--rebuild` | 无副作用全程序重建：固定点 + 静态契约 + 审计 | 否 |
| `--restore` | 重建 + 封闭运行时等价验证 | 是（仅封闭运行时） |
| `--analyze` | 只读静态分析：输出 JSON 模型报告 | 否 |

`--clean` 的验证底线无法通过选项放宽：`--no-strict` 与小于 2 的 `--replays` 不会被采纳，修正结果记录在 `audit.clean.overrides`。

只有显式 `--no-strict` 的 `--rebuild` / `--restore` 才会写出 `status: "unverified"` 的结果（stderr 给出 warning）；`--clean` 永不接受 unverified。审计状态缺失、未知、畸形（result / audit 形状无效，或 audit / rejection 含未知字段，包括空字符串键）或未经 `--no-strict` 的 unverified 一律按 fail-closed 处理：退出码 1，不写结果输出（stdout / `--output`）。

verified 模式同时给出 `--output` 与 `--audit` 时，两份结果先以独占方式写入并刷新暂存文件（保留已有目标文件的权限位）再发布：审计写失败不会产出输出，输出写失败不会留下本次运行的审计文件（已有审计文件恢复原内容；回滚重命名失败时改用复制恢复并清理备份，仍失败则在 stderr 报告保留的备份路径）。stdout 写入失败同样按失败关闭处理：向 stderr 报告诊断并返回退出码 1。

### 模式推断规则

推断由 `packages/cj/src/cli/options.ts` 的 `resolveMode()` 决定：显式模式互斥；没有显式模式但给了 `--sandbox` 或 `--decode-strings` 时走快速去混淆；否则使用默认的 clean。

注意两个容易混淆的组合：

- `--sandbox`：没有显式模式时走**快速去混淆**；
- `--clean --sandbox`：在 clean 前增加**沙箱预处理**，仍执行重建与等价验证。与快速路径不同，预处理会关闭动态表达式与动态常量求值。

## 2. 选项如何组合

带值的长选项支持 `--option=value` 和 `--option value`，值里可以继续包含 `=`；内联形式 `--option=value` 的值显式属于该选项，因此可以以 `-` 开头（分开写时以 `-` 开头的 token 会被当成选项或缺失值而拒绝，单独的 `-` 作为字面文件路径保留，不作为 stdin/stdout 约定）。路径值不能为空，正整数选项只接受正的十进制安全整数（不接受十六进制、指数、小数、正号或空白）。模式、布尔、解析插件和帮助选项不接受 `=value`。`--` 结束选项解析，其后的参数全部作为位置参数（用于传入以 `-` 开头的输入路径）；带值选项只能指定一次，重复指定（包括 `-o` / `--output` 混用）会报错。

`--decisions` 属于证据类别，只改变审计证据的**序列化粒度**，不改变 `status` / `rejection` / 输出代码：

- 默认（不传）：`audit.adjudication` 只含 `schemaVersion` / `summary` / `hash`；
- `--decisions`：映射为库选项 `adjudication: "full"`，额外输出按 `anchorId` 字典序
  排序的 `decisions` 数组；`summary` 与 `hash` 与默认模式相同；
- 库选项还支持 `adjudication: "off"`（rebuild 完全不输出该键）与 `"summary"`； CLI 只暴露默认 summary 与 `--decisions` 两种。
- 裁决记录写入 `--audit <file>` 指定的 JSON；未给 `--audit` 时审计不会输出，
  因此看不到 `decisions`。
- 单条 `reject` 是该 anchor 的**局部拒绝**，不代表整个候选失败；全局结论仍看 `status` / `rejection`。字段与 `check` / `code` 约定见 [还原规格 R4.1](restore-spec.md#r41-精细化裁决日志auditadjudication)。

## 3. 模式 × 选项兼容

每个选项的适用模式与依赖（例如 `--sandbox-timeout` 需要 `--sandbox`，`--trace` 需要 `--insight`）登记在 `OPTION_SPECS` 的 `modes` / `requires` 字段，并在解析时按解析后的模式校验。不在允许模式内的组合会 **fail loudly**，而不是被静默忽略。例如 `pnpm cj -- target.js --sandbox --audit audit.json` 会被拒绝：`--sandbox` 把模式推断为 `--deobfuscate`，而 `--audit` 只适用于 `--rebuild` / `--restore` / `--clean`。

`--analyze` 是纯只读模式，与任何变换 / 验证选项组合都会报错。

## 4. 典型用法

```bash
# 默认：一站式 clean
pnpm cj -- target.js

# 以 - 开头的输入路径放在 -- 之后
pnpm cj -- -- -input.js

# 快速去混淆
pnpm cj -- target.js --deobfuscate -o target.deobfuscated.js --compact

# 无副作用重建 + 审计
pnpm cj -- target.js --rebuild -o target.rebuilt.js --audit rebuild.audit.json

# 封闭运行时还原
pnpm cj -- target.js --restore --replays 2 -o target.restored.js \
  --audit restore.audit.json

# 一站式 clean + 审计
pnpm cj -- target.js --clean -o target.clean.js --audit clean.audit.json

# clean + 沙箱前导 + 验证驱动缩减
pnpm cj -- target.js --clean --sandbox --reduce --compact \
  -o target.clean.js --audit clean.audit.json

# 只读分析
pnpm cj -- target.js --analyze -o analysis.json
pnpm cj -- target.js --analyze --analyses dataflow,taint
pnpm cj -- target.js --analyze --cpg -o analysis.json
pnpm cj -- target.js --analyze --insight -o insight.json
pnpm cj -- target.js --analyze --insight --cpg -o insight.json

# 注入运行时观察 / trace 做交叉验证
pnpm cj -- target.js --analyze --dynamic observations.json
pnpm cj -- target.js --analyze --insight --trace runtime-trace.json

# 真实动态证据
pnpm cj -- target.js --restore --runtime-trace --fuzz \
  --audit restore.audit.json

# 输出每条精细化裁决（写入 audit.adjudication.decisions）
pnpm cj -- target.js --rebuild --decisions --audit rebuild.audit.json
pnpm cj -- target.js --clean --reduce --decisions --audit clean.audit.json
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

- `sourceHash` 必须等于 `sourceHash(source)`；CLI 读取 JavaScript 源码时使用 fatal UTF-8 解码并保留首个 U+FEFF，因此分析 `sourceHash`（FNV-1a）与审计输入的 SHA-256 都会对含 BOM / 不含 BOM 的输入分别保持一致；
- `complete` 必须严格为 `true`；
- `branches` 可用 `nodeId` 或 `line` / `column` 定位；
- `taint` 的 sink 需要 `nodeId`、`line` 或 `name`；
- `inputs` 会触发 concolic 路径比对。

计算 `sourceHash`：

```bash
node --input-type=module -e "
import { readFileSync } from 'node:fs';
import { sourceHash } from '@cj/analysis';
console.log(sourceHash(readFileSync('target.js', 'utf8')));
"
```

未绑定、过期、被截断或与静态证明矛盾的观察会令 `complete: false`，并记录 `dynamic-unbound` / `max-dynamic-events` / `dynamic-contradiction` 等限制；指纹过期写入 `dynamic.observations.errors[].code = "dynamic-stale"`。

### 5.1 第七轮加固补充

- `--version` 只能单独使用；与输入、模式或其他选项组合会失败。`--restore` 要求 `--replays >= 2`，`--clean` 仍保留显式覆盖审计；所有预算 / 超时 / 重放数均有安全上限。
- `--trace` / `--dynamic` 证据文件按字节、深度、节点数和危险键（`__proto__` / `constructor` / `prototype`）递归校验，畸形 JSON 会以退出码 1 拒绝。
- stdout / stderr 写入统一处理同步 / 异步错误与 EPIPE；`--audit` 先校验状态白名单、矛盾字段与 rejection 结构，再与 stdout 组成事务发布：stdout 失败不会留下声称 verified 的审计文件。
- 输出同级临时文件与备份按父目录 realpath 命名，截断 basename 并使用随机后缀；备份冲突、非 ENOENT 的 `lstat` 失败与恢复暂存失败均失败关闭。

### 5.2 第八轮加固补充

- stdout / stderr 写入支持 2 参数 / 3 参数 / rest-arity / 零 arity 回调式 writer 与 Node Writable 回调流，正确等待回调而不是提前合成成功；`--audit` 的 `evidenceBinding` 字段被纳入已知审计字段，未验证审计在 `--no-strict` 下仍保留 rejection 证据，动态证据文件在解析前按字节预算拒绝超大输入。
- `bundle-cj.mjs` / `clean-cj-dist.mjs` 在失败回滚时保留已保存 dist、只在回滚成功后清理 `movedOld`、校验输入前先获取构建锁并拒绝编译树意外 symlink；`fetch-real-corpus.mjs` 严格解析选项、合并未选中的历史条目的 failures、限制响应体与临时文件名。

### 5.3 第九轮加固补充

- stdout / stderr 写入不再把布尔 `write()` 返回值当作回调会触发的证据：Node Writable 与 2 / 3 参数、rest-arity 及使用 `arguments` 的零 arity 回调式 writer 都会等待回调，零 / 一 arity 的非回调 writer 在下一 tick 结算，同步抛出与 `error` 事件均拒绝写入。
- `scripts/bundle-cj.mjs` 拒绝复制后编译树中的任意 symlink（不再豁免 `.bundle-cli.js`），过滤所有 `.bundle-cli*` 条目，并把遗留 `.cj-dist-swap-*` 校验为真实目录而非 symlink；`z3-solver` 不再作为 bundle external，`packages/cj/package.json` 移除未使用的 `z3-solver` 依赖；根 `pnpm build` 在 `tsc -b --force` 前先执行 `tsc -b --clean`。

### 5.4 写入完成协议

注入的 `CliOutput` 可以在 `write` 之外声明可选的 `completion` 字段，明确指定自定义 writer 的完成协议（实现位于 `packages/cj/src/cli/write-completion.ts`）：

| `completion` | 完成语义 |
| --- | --- |
| `"sync"` | `write(chunk)` 同步返回即完成；返回值不被等待，抛出异常视为写入失败 |
| `"promise"` | `write(chunk)` 必须返回 Promise / thenable，CLI 等待其兑现；拒绝视为写入失败 |
| `"callback"` | CLI 传入回调：2 参数 writer 收到 `(chunk, callback)`，3 参数 writer 收到 `(chunk, undefined, callback)`，0 / 1 参数与 rest 参数 writer 收到尾参数回调（同时位于参数索引 1，兼容 `arguments`）；回调错误或延迟 `error` 事件视为写入失败 |

Node Writable 始终保留原生回调结算，不因 `completion` 声明改变。声明了协议的路径不读取函数源码，也不以固定超时推断成功；同步抛错、Promise 拒绝与延迟 EPIPE（回调错误或 `error` 事件）都会以退出码 1 失败，stdout 失败时不会发布声称成功的 `--audit` 审计文件。

未声明 `completion` 的自定义 writer 保持原有启发式分派（参数个数、函数源码检查与 Promise-like 返回值）。同步 rest 参数 writer（例如 `write(...args) { return true; }`）应显式声明 `completion: "sync"`，否则旧分派会把它当作等待回调的 writer；该歧义仍然保留，移除旧启发式分派留给后续破坏性版本。

## 6. 退出码与报告判读

**退出码 `0` 只表示命令完成。** 自动化流程应先检查退出码，再按模式检查本次的报告或审计文件。退出码为 `1` 时停止处理，即使目标路径上仍有上次运行留下的文件。

| 退出码为 `0` 时 | 继续检查 | 可以得出的结论 |
| --- | --- | --- |
| `--analyze` | `complete`、各层 `truncated` 和 `limitations` | `complete: false` 或 `truncated: true` 表示分析仍有缺口，不能据此排除未覆盖的路径 |
| `--rebuild` | `--audit` 中的 `status` | `verified` 表示通过静态检查，没有执行输入 |
| `--restore` / `--clean` | `status`、重放范围与限制 | `verified` 的变更候选通过了所选模式的行为检查；`--clean` 还检查新增 lint 诊断 |
| `--deobfuscate` | 输出源码 | 只完成了快速变换，没有整程序验收结论 |

显式使用 `--no-strict` 的 `--rebuild` 或 `--restore` 可能写出 `unverified` 候选，必须单独复核。要区分局部跳过与整体验收失败，分别查看 `refusals` 和 `rejection`。

**退出码 `1` 的排查顺序：** 先看参数和分析层名称，再检查输入编码、观察或 trace 文件、`package.json` 版本，最后核对分析异常、候选回退、未授权或无效的审计状态，以及写出或回滚错误（包括 stdout 写入失败）。

`--analyze` 的输出是一个稳定、可序列化的 JSON 报告，主要字段：

```text
schemaVersion, engine, sourceType, analyses, taxonomy, functions, effects,
callgraph, dataflow, abstract, symbolic, taint, hybrid, dynamic,
findings, limitations, complete, state, provenance, errors, budgets, summary
```

- `cpg` 只在请求 `--cpg` 时出现；`dynamic` / `hybrid` 键始终存在，未请求或不可用时为 `null`（默认分析层含 `abstract` + `symbolic`，所以 `hybrid` 默认非 `null`）；
- `state` / `provenance` 汇总 `complete` / `degraded` / `contradictory` 状态及各层来源、截断、冲突与限制；上层的 `complete` 仍等价于 `state === "complete"`；
- `summary` 汇总计数、`complete`、`limitations` 与预算；
- `findings` 按 `cfgId`、`nodeId`、`layer`、`code` 稳定排序。

报告字段的完整契约见 [程序分析契约](program-analysis.md)。

## 7. 公共契约、错误模型与可观测性

**结论：默认输出与退出码保持兼容（成功 0 / 失败 1）；新契约（`--error-format json`、`--event-log`）全部 opt-in；本批不改变持久化结构、不 bump schema、`api.json` 基线不变。**

### 7.1 稳定错误码与 JSON error envelope

**要点：退出码与默认 `cj: ...` 文本不变；`--error-format json` 只改变 stderr 形状；未知错误码或 schema 失败关闭。**

所有失败继续使用既有数字退出码 **1**，成功仍为 **0**；`--error-format json` 只改变 stderr 的错误表示形式，不改变 stdout、审计文件或退出码。默认（`text`）输出保持原有的 `cj: ...` 文本。

错误码定义在 `packages/core/src/errors.ts` 的 `CJ_ERROR_DEFINITIONS`。未知错误码在构造或规范化 envelope 时以 `CJ_ERROR_CODE_UNKNOWN` 失败关闭；未知 schema 以 `CJ_SCHEMA_*` 失败关闭。主要错误码：

| 错误码 | 触发场景 |
| --- | --- |
| `CJ_CLI_USAGE` | 未知/冲突/非法选项组合 |
| `CJ_CLI_MISSING_INPUT` | 缺少输入文件 |
| `CJ_CLI_PATH_COLLISION` | 写入路径与输入、audit、trace、dynamic 或 event log 冲突 |
| `CJ_CLI_INPUT_READ` / `CJ_CLI_INPUT_INVALID` | 输入不可读 / 非 UTF-8 |
| `CJ_CLI_EVIDENCE_READ` / `CJ_CLI_EVIDENCE_INVALID` | 证据不可读 / 畸形 JSON |
| `CJ_SCHEMA_VERSION_UNSUPPORTED` | 证据显式携带不支持/未知 schema 版本 |
| `CJ_CLI_OUTPUT_WRITE` / `CJ_CLI_STDOUT_WRITE` | 写文件 / 写 stdout 失败 |
| `CJ_CLI_EVENT_LOG_WRITE` | event/metrics sink 写入失败 |
| `CJ_CLI_SERIALIZE` | 输出或审计序列化失败 |
| `CJ_CLI_ANALYSIS_FAILED` / `CJ_CLI_DEOBFUSCATE_FAILED` / `CJ_CLI_VERIFICATION_FAILED` | 对应管道抛错 |
| `CJ_CLI_VERIFICATION_REVERTED` / `CJ_CLI_UNVERIFIED_REFUSED` | verified 模式回退 / 拒绝 unverified |
| `CJ_CLI_AUDIT_INVALID` / `CJ_CLI_RESULT_INVALID` | 审计或结果形状不合契约 |
| `CJ_CLI_VERSION_READ` | 读取 `packages/cj/package.json` 版本失败 |
| `CJ_CLI_ROLLBACK_FAILED` | 输出事务回滚失败（保留备份路径） |

`--error-format json` 在 stderr 输出单行、键递归排序的 JSON envelope（`schemaVersion: 1`）：

```json
{
  "error": {
    "cause": {
      "code": null,
      "message": "Unknown option: --nope",
      "name": "Error"
    },
    "code": "CJ_CLI_USAGE",
    "details": {},
    "exitCode": 1,
    "message": "Unknown option: --nope"
  },
  "schemaVersion": 1
}
```

字段固定为 `schemaVersion`、`error.code`、`error.message`、`error.exitCode`、`error.details` 与 `error.cause`（`name` / `message` / `code` / 可选嵌套 `cause`，最多三层，不含 stack）。消息与 details 经安全映射：控制字符替换为空格，Bearer token、`token=...` / `password=...` 与 URL 凭据脱敏为 `[REDACTED]`，长度受限。参数解析失败时也会根据原始 argv 尽量识别 `--error-format json`（但解析失败不会写 event log，以免无法验证路径冲突）。敌对 Proxy trap / 抛错 getter 在安全序列化中退化为确定性的 `"[Unsupported]"` 而不会抛出。

`--audit` 的已知顶层字段包含 P1-E 引入的 `state` / `complete` / `verified`（与 `status` / `rejection` 一起通过状态白名单校验），旧审计字段保持兼容。

```bash
pnpm cj -- target.js --analyze --error-format json
```

### 7.2 可选事件 / 指标 sink

**要点：默认关闭且不写任何文件；启用后输出确定性、脱敏的 JSONL；路径冲突 / 写入失败失败关闭；usage-only 路径不写日志。**

`--event-log <file>` 默认关闭；未给出时 CLI 不创建文件、不收集事件。启用后：

```bash
pnpm cj -- target.js --deobfuscate --event-log events.jsonl
```

- 以原子方式写出 JSONL（复用 `packages/core/src/utils/fs.ts` 的 `writeTextFile`）；每条记录形状为 `{"event": "...", "fields": {...}, "schemaVersion": 1}`，对象键递归排序，记录按规范行排序；
- 不包含时间戳、随机 ID、绝对路径或源码内容，同一输入/参数重复运行得到字节一致的输出；
- 字段脱敏与错误映射共用规则：敏感 key（token/secret/password/credential/cookie/api_key/session 等）的值替换为 `[REDACTED]`，字符串中的凭据模式同样替换；
- 事件包括 `cli.start`、`cli.verification`、`cli.warning`、`cli.error`、`cli.complete`；指标以 `event: "metric"` 记录 `{labels, name, value}`，CLI 写入 `cli.input_bytes` 与 `cli.output_bytes`；
- event log 路径与输入、输出、audit、trace、dynamic 输入冲突时在写入前以 `CJ_CLI_PATH_COLLISION` 拒绝；sink 写入失败以 `CJ_CLI_EVENT_LOG_WRITE` 返回退出码 1；
- `--help` / `--version` / 参数缺失等 usage-only 路径从不写 event log；`--help` 与 `--event-log` 组合在写入前拒绝（与输入冲突时为 `CJ_CLI_PATH_COLLISION`，否则为 `CJ_CLI_USAGE`），不会覆盖输入或已存在目标；未知选项即使与 `--help` 同时出现也按 `CJ_CLI_USAGE` 拒绝；
- `--help` 返回前仍执行完整参数解析与选项校验，不因提前返回帮助而跳过未知选项或冲突检查；
- 字段 / 错误 details 经安全序列化：敌对 Proxy trap（`ownKeys` / `getOwnPropertyDescriptor` / `get`）与抛错 getter 退化为确定性的 `"[Unsupported]"` 值而不是抛出，sink 的 `emit` / `emitMetric` 对这类字段同样不抛错（非法事件名 / 指标名 / 非有限数值仍以 `CJ_OBSERVABILITY_INVALID` 拒绝）；
- 实现位于 `packages/core/src/observability.ts`，默认关闭的 sink 是 no-op。

### 7.3 Schema 版本注册表与兼容矩阵

**要点：注册表与兼容矩阵 fail-closed（只接受登记的当前版本）；本批不 bump 任何 schema 版本，也不修改 `api.json` 基线。**

所有分散的 `schemaVersion` / 证据版本标识登记在 `packages/core/src/schema-versions.ts` 的 `SCHEMA_VERSION_REGISTRY`，并由 `SCHEMA_COMPATIBILITY_MATRIX` 给出兼容矩阵。兼容策略 fail-closed：只接受登记的当前版本；旧版本或未来版本一律拒绝，未知 kind 抛出 `CJ_SCHEMA_KIND_UNKNOWN`；缺失版本仅在历史可选输入（`analysis.dynamic` / `analysis.trace` 原始输入）迁移为当前版本 1，其余拒绝。

| kind | 字段 / 当前版本 | 接受 | 缺失 / 其他版本 |
| --- | --- | --- | --- |
| `analysis.report`, `analysis.cfa`, `analysis.fuzz`, `analysis.constraints`, `analysis.types`, `analysis.insight`, `analysis.probe-plan`, `analysis.restore-evidence`, `analysis.cpg`, `analysis.cpg-query` | `schemaVersion: 1` | `1` | 拒绝 |
| `analysis.dynamic`, `analysis.trace` | `schemaVersion: 1` | `1` | 缺失迁移为 `1`；显式其他版本拒绝（CLI 边界强制） |
| `analysis.restore-evidence.version`, `analysis.cpg.version`, `analysis.cpg-mlir.version` | `version: 1` | `1` | 拒绝 |
| `analysis.ir.version` | `version: 2` | `2` | 拒绝（v1 明确拒绝，不迁移） |
| `restore.rebuild-audit`, `restore.restore-audit`, `restore.clean-audit`, `restore.prepare-evidence`, `restore.verified-reduction`, `restore.runtime-trace`, `restore.runtime-fuzz`, `restore.analysis-fact`, `restore.decision`, `restore.runtime-failure` | `schemaVersion: 1` | `1` | 拒绝 |
| `engine.environment` | `version: 4` | `4` | 拒绝旧环境指纹；engine 没有 `schemaVersion` 文档，探针证据由 `PROBE_SET_HASH` 绑定 |
| `vv.config`, `vv.evidence-manifest`, `vv.stage-evidence`, `vv.api-baseline`, `vv.detection-baseline`, `vv.test-files-baseline`, `vv.adjudication`, `vv.failure-evidence`, `vv.p1d-report-bundle`, `vv.aborted-status`, `verification.engine-report`, `verification.engine-failure-evidence`, `verification.reconstruction-benchmark`, `verification.real-corpus-manifest`, `verification.real-corpus-report`, `verification.performance-report`, `verification.certificate`, `verification.cfa-benchmark` | `schemaVersion: 1` | `1` | 拒绝 |
| `vv.worktree-digest` | `digestVersion: "cj-worktree-v2"` | 同值 | 缺失或不匹配拒绝 |
| `cli.error-envelope`, `cli.event-sink` | `schemaVersion: 1` | `1` | 拒绝 |

说明：`packages/verification/src/vv/checks/api-compat.ts` 使用注册表拒绝非 `vv.api-baseline: 1` 的基线；CLI 读取 `--dynamic` / `--trace` 证据时强制校验 `analysis.dynamic` / `analysis.trace`。`vv.test-files-baseline` 由 `loadCorpusFloor()` 与 `refreshCorpusFloorManifest()` 通过注册表策略校验：只接受 `schemaVersion: 1`，缺失、未知或非 1 版本返回 `available: false`（reason `test-baseline-invalid`）并使 `checkCorpusFloor()` 失败关闭；刷新路径同样拒绝缺失 / 非 1 版本。

**本批不改变任何持久化结构，因此不 bump 任何 schema 版本，也不修改 `packages/verification/src/vv/baselines/api.json`**（保持 `schemaVersion: 1`，公共导出列表未变；结论同 §7 开头）。后续如需 bump，必须同时更新注册表、兼容矩阵、对应reader测试和 baseline rationale（`.github/scripts/assert-baseline-rationale.mjs` 强制 PR 说明）。

### 7.4 包边界与版本策略

**要点：`cj` 是唯一稳定 facade（`2.1.0`）；内部 workspace 包保持 `0.0.0`，wildcard exports 属于 internal/experimental；`api.json` 基线无需刷新。**

- `packages/cj` 是稳定 facade：版本 `2.1.0`（semver），`packages/cj/package.json` 的 exports 只暴露 `.`、`cli.js` 与 `package.json` 子路径，不暴露内部 CLI 模块（如 `cli/options`、`cli/adapters`、`cli/diagnostics`）。仓库内测试通过 vitest alias 与 ambient 声明访问内部模块，这些路径不是公共 API。
- `@cj/core`、`@cj/engine`、`@cj/analysis`、`@cj/restore`、`@cj/verification` 均为 `private: true` 的内部 workspace 包，版本 `0.0.0`；它们的 wildcard `@cj/*` exports 是 internal/experimental，不承诺 semver、可在不通知外部消费者的情况下调整。建议后续将 wildcard 收紧为显式子路径映射（需要修改各 `package.json` 与 `tsconfig.json`，本工作包按所有权不直接编辑）。
- 版本策略：发布只递增 `packages/cj/package.json` 与 `CHANGELOG.md`；内部包保持 `0.0.0`，不随 facade 版本漂移。公共错误/版本契约目前由内部 `@cj/core` 实现并通过 CLI 行为体现，`cj` 根导出表面保持不变，`api.json` 基线无需刷新。

## 8. 帮助文本

```bash
pnpm cj -- --help
```

帮助按类别分组输出。新的选项只需在 `packages/cj/src/cli/options.ts` 登记一次，解析、
校验与帮助文本会同步生成。`--help` 组合其他参数时仍先完成参数校验；与 `--event-log` 组合会被拒绝且不写日志，帮助路径不产生任何文件写入。
