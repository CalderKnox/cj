# 严格 Verification & Validation

本文件定义 cj 去混淆器的 V&V 流程、阶段契约、证据格式与验收标准。
实现位于 `tests/vv/`；它不属于发布库 API，而是仓库级质量门禁。

## 1. 目标与原则

V&V 在这里区分两个问题：

- **Verification（验证）**：是否正确地构建了系统？原程序与去混淆程序的
  运行时语义是否一致？输出是否幂等、确定、可解析？
- **Validation（确认 / 验收）**：是否构建了正确的东西？声明的能力是否符合
  预期？证据是否完整、可复现、绑定到本次配置与语料？最终能否验收？

流程遵循四条硬约束：

1. **fail-closed**：缺语料、缺差分样本、缺测试、缺上游证据、证据被篡改，
   一律失败，不做“默认通过”。
2. **证据绑定**：每份产物绑定 `configHash` 与 `corpusHash`；跨运行拼接的
   产物会被 `artifact-binding` / `evidence.chain` 拒绝。
3. **声明式分歧**：`--decode-strings` 这类**有意改变字符串语义**的能力不能
   伪装成“等价”。语料必须显式声明 `capabilities.differential: false`，并
   用 `expected` 校验预期新行为（validation），而不是让差分验证直接通过。
4. **确定性语料**：内置语料全部自包含、无随机、无 IO、可在隔离 `node:vm`
   中执行；无法执行的 case（ES module、真实 bundle）必须声明原因。

## 2. 六阶段 workflow

| #   | 阶段              | 命令          | 核心问题                              | 产物               |
| --- | ----------------- | ------------- | ------------------------------------- | ------------------ |
| 1   | 检测 Detection    | `vv:detect`   | 输出是否出现静态缺陷或回归漂移？      | `01-detect.json`   |
| 2   | 测试 Testing      | `vv:test`     | 测试套件是否全绿且数量达标？          | `02-test.json`     |
| 3   | 验证 Verification | `vv:verify`   | 语义 / 幂等 / 确定性 / 结构是否保持？ | `03-verify.json`   |
| 4   | 评估 Evaluation   | `vv:evaluate` | 变换效果、体积、性能、残留特征如何？  | `04-evaluate.json` |
| 5   | 确认 Confirmation | `vv:confirm`  | 证据是否完整、可复现、可追溯？        | `05-confirm.json`  |
| 6   | 验收 Acceptance   | `vv:accept`   | 是否满足全部验收标准？                | `06-accept.json`   |

```mermaid
flowchart LR
  C[Corpus + Config] --> D[检测 detect]
  D --> T[测试 test]
  T --> V[验证 verify]
  V --> E[评估 evaluate]
  E --> CF[确认 confirm]
  CF --> A[验收 accept]
  D -. evidence .-> A
  T -. evidence .-> A
  V -. evidence .-> A
  E -. evidence .-> A
  CF -. evidence .-> A
```

阶段顺序是契约：`confirm` 只消费 `detect → test → verify → evaluate`，
`accept` 只消费前五个阶段，不重新做验证。`--skip` 可以用于调试，但
`accept` 会因为缺少上游证据而拒绝。

每个阶段内部还执行分类 lane：检测 12 项 check、测试 11 项 test、
验证 8 项 validate；评估阶段汇总覆盖矩阵。lane 的缺失、崩溃或
失败都会让所属阶段失败。

## 3. 运行

```bash
# 完整六阶段（默认 strict）
node tests/vv/cli.js all
npm run vv

# 单独运行某一阶段（写入新的证据目录）
node tests/vv/cli.js detect
node tests/vv/cli.js test
node tests/vv/cli.js verify
node tests/vv/cli.js evaluate

# confirm / accept 读取已有证据（默认取 .vv/reports 下最新目录）
node tests/vv/cli.js confirm
node tests/vv/cli.js accept

# 生成 / 刷新检测基线
node tests/vv/cli.js detect --update-baseline
npm run vv:baseline

# 机器可读摘要
node tests/vv/cli.js all --json
```

常用选项：

| 选项                                  | 说明                                                               |
| ------------------------------------- | ------------------------------------------------------------------ |
| `--corpus <file>`                     | 自定义语料（JSON / ESM，见 §7）                                    |
| `--config <file>`                     | 配置 JSON；默认读取 `tests/vv/config.json`                         |
| `--out <dir>`                         | `all` / 独立阶段：证据输出目录；`confirm` / `accept`：证据输入目录 |
| `--only <ids>`                        | 只运行指定语料 case（逗号分隔）                                    |
| `--skip <stages>`                     | `all` 中跳过阶段（会导致验收失败，仅供调试）                       |
| `--timeout <ms>`                      | 差分执行的 vm 超时                                                 |
| `--update-baseline`                   | 运行后重写检测基线                                                 |
| `--baseline <file>`                   | 覆盖基线路径                                                       |
| `--no-baseline`                       | 关闭基线比较                                                       |
| `--strict` / `--no-strict`            | 覆盖配置中的严格模式                                               |
| `--approver <name>` / `--note <text>` | 记录到验收产物                                                     |
| `--json`                              | 输出机器可读摘要                                                   |
| `--force`                             | 允许写入非空证据目录                                               |

退出码：

| 码  | 含义                       |
| --- | -------------------------- |
| `0` | 阶段通过 / 验收 `ACCEPTED` |
| `1` | 阶段失败 / 验收 `REJECTED` |
| `2` | 参数、配置或证据目录错误   |

## 4. 证据目录与链式哈希

```
.vv/reports/<run-id>/
  run-manifest.json   # 语料 / 配置 / 环境 / git / 每个 case 的输入绑定
  01-detect.json
  02-test.json
  03-verify.json
  04-evaluate.json
  05-confirm.json
  06-accept.json
  summary.md          # 人类可读报告（JSON 才是权威证据）
```

`.vv/reports/` 已加入 `.gitignore`，基线 `tests/vv/baselines/detection.json` 可以提交。

阶段产物除 `cases` 外还包含分类 lane 结果：`01-detect.json.checks`、
`02-test.json.lanes`、`03-verify.json.validations`；`04-evaluate.json`
的 `summary.lanes` 汇总三类矩阵。

### 4.1 三个哈希

```text
payloadHash = sha256(canonicalJson(stageResult 去掉 evidence 字段))
genesis     = sha256("cj-vv/v1:" + configHash + ":" + corpusHash)
chainHash   = sha256(previousChain + ":" + payloadHash)
```

- `payloadHash` 防字段篡改；
- `genesis` 把整条证据链钉在配置与语料上；
- `chainHash` 防阶段替换、乱序、拼接。

`confirm` 会独立重算 payload / chain，并检查每份产物的
`meta.configHash`、`meta.corpusHash` 与 manifest 一致。
`accept` 再用 `confirm.evidence.chainHash` 独立校验一次。确认阶段自己的
详细链信息（genesis、逐步 payload / chain、参与阶段）保存在
`05-confirm.json` 的 `chain` 字段；`evidence` 字段统一由证据写入器维护。

git 元数据在 git 命令不可用（例如受限沙箱）或仓库无提交时会降级为
`available: false` 并记录原因，不会伪造 commit 绑定。

## 5. 各阶段契约

### 5.1 检测 Detection

只做静态、结构性检查，不重复 `verify` 的运行时差分。

| finding code                                 | 严重级别           | 触发条件                                       |
| -------------------------------------------- | ------------------ | ---------------------------------------------- |
| `transform-error`                            | error              | 去混淆抛错                                     |
| `parse-error`                                | error              | 输出无法解析                                   |
| `directive-drift`                            | error              | Program / Function directive prologue 结构变化 |
| `risky-construct-drift`                      | error              | 输出新增 eval / with / Function 构造           |
| `global-taint-drift`                         | error              | 输出新增全局写入 / 污染目标                    |
| `prototype-taint-drift`                      | error              | 输出新增原型链方法改写                         |
| `direct-eval-drift`                          | error              | 输出新增直接 eval                              |
| `output-growth`                              | warn               | 压缩 AST 体积增长超过 `maxGrowthPercent`       |
| `feature-increase`                           | warn               | 残留特征计数反而增加                           |
| `residue`                                    | info               | 某类残留特征没有减少                           |
| `baseline-missing` / `baseline-stale-config` | info               | 无基线 / 基线由不同配置生成                    |
| `baseline-invalid`                           | error              | 基线文件存在但不是合法基线文档                 |
| `baseline-input-drift` / `baseline-new-case` | info               | 语料变化（不是缺陷）                           |
| `output-drift`                               | info（可配 error） | 同一输入产生不同输出                           |

体积使用**压缩 AST 重新生成后的字节数**，避免 pretty-print 噪声。
严格模式下 warn 也会导致阶段失败（`strict && detect.failOnWarnings`）。

检测阶段同时执行 12 项代码质量 lane：

| lane                  | 实现                                  | 通过条件                                            |
| --------------------- | ------------------------------------- | --------------------------------------------------- |
| `check/format`        | `oxfmt --check`                       | src / tests / docs / 配置全部符合格式               |
| `check/lint`          | `oxlint -f json`                      | error、warning 均不超过阈值（默认 0）               |
| `check/output-lint`   | 产物 `oxlint -D correctness`          | 相对输入的差分预算内 0 条新引入诊断                 |
| `check/types`         | 运行时类型契约                        | 公共 API、返回类型、错误契约、配置类型全部成立      |
| `check/syntax`        | Babel parser                          | 所有 JS / JSON 可解析                               |
| `check/static`        | AST 扫描                              | 无新增 eval / with / Function / debugger / 原型写入 |
| `check/dead-code`     | Babel scope                           | 无未使用 import / 顶层声明（可配预算）              |
| `check/duplicate`     | AST 结构指纹                          | 超过 `minNodes` 的重复函数组不超过 `maxGroups`      |
| `check/complexity`    | cyclomatic / cognitive                | 不超过配置阈值，violations 不超过预算               |
| `check/code-smell`    | 长度 / 参数 / 嵌套 / 文件规模         | 无硬性违规（软阈值只报告）                          |
| `check/api-compat`    | 与 `tests/vv/baselines/api.json` 对比 | 无删除 / 类型变化 / arity 变化                      |
| `check/documentation` | 文档存在性 / 链接 / JSDoc             | 无坏链、必需文档齐全、导出有 JSDoc                  |

任一 lane 缺失、崩溃或失败都会让检测阶段失败。lane 的结果写入
`01-detect.json` 的顶层 `checks`。

`tests/vv/baselines/api.json` 记录公共 API 的 type / arity；有意变更后需更新
基线（`captureApi()` 会生成当前快照），否则 `check/api-compat` 会按
破坏性变更拒绝。

### 5.2 测试 Testing

执行 `node_modules/vitest/vitest.mjs run --reporter=json`，要求：

- 退出码 `0`；
- JSON reporter `success === true`；
- `numFailedTests === 0`；
- `numTotalTests >= config.test.minTests`。

失败测试的文件、标题、错误信息会写入产物。

测试阶段同时执行 11 项分类 lane：

| lane                 | 内容                                                                             |
| -------------------- | -------------------------------------------------------------------------------- |
| `test/unit`          | 按文件归类 `tests/*.test.js` 中的表达式 / 声明 / 内联 / 查表 / 沙箱 / 控制流测试 |
| `test/module`        | 随机语义测试与真实 bundle 集成测试                                               |
| `test/interface`     | CLI 与 V&V 自测的接口契约                                                        |
| `test/acceptance`    | `tests/acceptance/` 的 BDD/ATDD 验收场景                                         |
| `test/differential`  | 27 个可执行 case 的原程序 vs 输出差分执行                                        |
| `test/metamorphic`   | 注释 / CRLF / BOM / 尾注等语义中性变换下行为不变                                 |
| `test/combinatorial` | `compact` / `comments` / `maxRounds` / `maxPasses` 的 pairwise 组合              |
| `test/fuzz`          | 36 个 seeded 随机程序，去混淆后差分执行                                          |
| `test/property`      | fast-check 生成整数 / 字符串 / 表，验证折叠结果                                  |
| `test/boundary`      | 空输入、注释、BOM、CRLF、Unicode、深嵌套、shebang、top-level return 等 18 个边界 |
| `test/compilation`   | 输出通过 `node:vm` 脚本编译（module 至少可解析）                                 |

单元 / 模块 / 接口 lane 复用同一次 vitest JSON 结果，不重复启动套件。
lane 结果写入 `02-test.json` 的顶层 `lanes`。

### 5.3 验证 Verification

每个 case 执行的检查：

| check               | 内容                                                |
| ------------------- | --------------------------------------------------- |
| `parse-output`      | 输出能用相同 `sourceType` / parser plugins 重新解析 |
| `directives`        | 所有 Program / Function directive prologue 结构一致 |
| `deterministic`     | 同一输入重复变换得到相同 `outputHash`               |
| `idempotent`        | `deobfuscate(output) === output`                    |
| `differential`      | 原程序与输出在隔离 vm 中的执行指纹一致              |
| `expected-behavior` | 声明式分歧 case 的预期新行为匹配（validation）      |

验证阶段同时执行 8 项验证驱动 lane：

| lane                       | 驱动         | 内容                                                                                                                                     |
| -------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `validate/formal`          | 数据证明     | z3 证明 6 条 Int / Bool / BitVec 代数律（UNSAT 取反）+ 8 个运行时 spot check                                                             |
| `validate/simulation`      | 模型仿真     | 28 个 `expected` 模型用例；普通 case 同时校验模型与原程序一致                                                                            |
| `validate/static-analysis` | 程序分析     | 输出不得新增自由变量或顶层绑定                                                                                                           |
| `validate/runtime-monitor` | 行为监控     | 7 个关键内建对象 / 原型在变换前后 hash 不变；深度冻结的 options 仍可运行                                                                 |
| `validate/statistical`     | 概率统计     | 100 个 seeded 样本的差分通过率，Wilson 95% 下界 ≥ 0.95；重复 5 次输出 hash 稳定                                                          |
| `validate/engine`          | 引擎对抗     | QuickJS / vm 两个运行时执行 54 条探针；确定性、跨运行时差分、环境源码一致                                                                |
| `validate/rebuild`         | 无副作用重建 | 40 个对抗 / 差分样本 + 全语料执行 `rebuildBundle`；契约、幂等、确定性、差分四项复核                                                      |
| `validate/restore`         | 封闭等价     | `restoreProgram`：quickjs 闭环境、固定 seed/时钟；完成值/异常/日志/微任务/delay-0 定时器/执行后状态重放指纹必须一致，截断判 inconclusive |

lane 结果写入 `03-verify.json` 的顶层 `validations`。

差分执行指纹包含：

- 完成值（保留 `undefined` / `NaN` / `-0` / bigint / Map / Set / 循环引用）；
- 异常 `name + message + code`（去掉行列号）；
- `console.*` 输出顺序与内容；
- 是否超时。

比较有明确的深度 / 条目上限（`execute.maxDepth` / `execute.maxEntries`）。
一旦发生深度截断、条目截断、循环引用或读取属性抛错，`execute` 会返回
`truncated: true`，`differential` 以 `comparison-truncated` 失败，并计入
`semantic.inconclusive`。**无法完整比较时不会默认为等价**——这是严格
V&V 的 fail-closed 语义。

隔离边界：`node:vm` context 只暴露标准内建与最小 `console` / `atob` /
`btoa`，没有 `require` / `process` / 网络 / 定时器；每次执行都有 timeout。

> **安全边界说明**：`node:vm` 用于确定性隔离与差分执行，**不是**对抗恶意
> 代码的安全沙箱。验证不可信的解码函数仍应使用项目的 QuickJS 沙箱
> （`--sandbox`）；V&V 的 vm 只用于仓库自有语料与已知 bundle。

声明的不可执行 case：

```js
capabilities: {
  differential: false,
  differentialReason: "module-source-cannot-run-in-vm-script",
}
```

这类 case 记为 `skip`，不计入差分覆盖率。`semantic.executed` 必须达到
`config.verify.minDifferentialCases`，否则整个阶段失败——避免“没有验证也
算通过”。

`--decode-strings` 是有意改变语义的启发式能力。语料必须同时声明
`capabilities.differential: false` 和 `expected`，由 `expected-behavior`
校验新行为是否正确；内置 case `decode-strings/base64-heuristic` 是范例。

### 5.4 评估 Evaluation

收集并裁决：

- 变换覆盖率：`transformed / unchanged / errors`（按压缩 AST hash 判断，
  纯格式化差异不算变换）；
- 体积：输入 / 输出压缩 AST 字节数、delta、delta%；
- 性能：transform 的 mean / median / p95 / max；
- 残留特征：十六进制字面量、`!0/!1`、字符串计算成员、`RegExp()` 构造、
  `atob`、`String.fromCharCode`、switch 语句等的前后计数与消除率；
- 与 verify 联动的语义 / 幂等 / 确定性通过率；
- 0–100 质量评分（仅在对应指标可用时计入权重）。

默认阈值（`tests/vv/config.json`）：

| 阈值                      | 默认值 | 含义             |
| ------------------------- | -----: | ---------------- |
| `minCases`                |     20 | 语料规模         |
| `minSemanticPassRate`     |      1 | 差分语义通过率   |
| `minIdempotencyRate`      |      1 | 幂等通过率       |
| `minDeterminismRate`      |      1 | 确定性通过率     |
| `minChangedRate`          |    0.5 | 实质变换覆盖率   |
| `maxSizeDeltaPercent`     |     15 | 压缩体积最大增长 |
| `maxP95TransformMs`       |   5000 | transform p95    |
| `minResidueReductionRate` |    0.5 | 残留特征消除率   |

缺少 verify 证据时，语义 / 幂等 / 确定性阈值记为 `skip`，但 `accept` 会
因为缺少 verify 产物而拒绝。

### 5.5 确认 Confirmation

检查项：

| check                       | 内容                                             |
| --------------------------- | ------------------------------------------------ |
| `evidence-complete`         | 上游阶段齐全                                     |
| `manifest-present`          | `run-manifest.json` 存在                         |
| `payload-integrity`         | 每份产物 payload hash 可重算                     |
| `chain-integrity`           | 链式 hash 与记录一致                             |
| `artifact-binding`          | 每份产物绑定当前 configHash / corpusHash         |
| `corpus-binding`            | verify 记录的输入 hash 与当前语料一致            |
| `upstream-status`           | 上游阶段全部 `pass`                              |
| `reproducible-replay`       | 抽样重跑变换，输出 hash 与 verify 一致           |
| `git-binding`               | 证据对应的 git commit 与当前一致（无仓库时降级） |
| `requirements-traceability` | 需求矩阵全部覆盖且通过                           |

需求追溯矩阵：

| ID              | 需求                                        |
| --------------- | ------------------------------------------- |
| `VV-SEM-1`      | 输出与原程序语义等价（声明式分歧除外）      |
| `VV-IDEM-1`     | 去混淆幂等                                  |
| `VV-DET-1`      | 相同输入产生相同输出                        |
| `VV-SYN-1`      | 输出始终可解析                              |
| `VV-DIR-1`      | directive prologue 语义不变                 |
| `VV-SAFE-1`     | 不引入新的全局污染 / eval / with / 危险构造 |
| `VV-EVID-1`     | 证据完整、未篡改、可复现、绑定配置与语料    |
| `VV-CHECK-1`    | 12 类代码质量检查全部执行并通过             |
| `VV-TEST-1`     | 11 类测试全部执行并通过                     |
| `VV-VALIDATE-1` | 8 类验证驱动全部执行并通过                  |
| `VV-CLEAN-1`    | clean 路径具备输出 lint 与 ATDD 验收证据    |

### 5.6 验收 Acceptance

十五条验收标准（全部来自已有证据，不重新验证）：

1. `evidence.complete`：六个阶段产物齐全；
2. `evidence.binding`：所有产物与 manifest 绑定当前配置 / 语料；
3. `evidence.chain`：链式哈希独立重算一致；
4. `detect.clean`：0 error；strict 下 0 warn；
5. `test.green`：测试全绿且数量达标；
6. `verify.semantic`：0 失败、差分样本 > 0、0 mismatch、预期行为 0 失败；
7. `evaluate.thresholds`：0 阈值失败、0 skip、0 transform error；
8. `confirm.integrity`：确认检查与需求矩阵全部通过；
9. `requirements.traceability`：需求全部覆盖且通过；
10. `check.categories`：12 项 check lane 全部执行并通过；
11. `test.categories`：11 项 test lane 全部执行并通过；
12. `validate.categories`：8 项 validate lane 全部执行并通过；
13. `clean.output-lint`：`check/output-lint` lane 通过（pinned correctness profile）；
14. `clean.acceptance`：`test/acceptance` lane 通过（BDD/ATDD 场景）；
15. `clean.equivalence`：`validate/restore` lane 通过（封闭运行时等价）。

被配置显式关闭的分类记为 `{ enabled: false }` 并通过（仅用于自测 /
裁剪场景）；默认 release 配置全部启用。

任一失败且没有有效豁免，输出 `REJECTED`，退出码 1。

豁免格式（`tests/vv/config.json`）：

```json
{
  "acceptance": {
    "allowWaivers": true,
    "waivers": [
      {
        "criterion": "detect.clean",
        "reason": "已知误报，跟踪于 ISSUE-123",
        "expires": "2026-12-31T00:00:00.000Z"
      }
    ]
  }
}
```

过期豁免不生效（`waiverExpired: true`）；无效日期也不生效
（`waiverInvalid: true`）。豁免只对失败的 criterion 生效，并记录在
`06-accept.json`。

## 6. 严格模式

默认 `strict: true`：

- 检测阶段的 warning 会导致失败；
- 验收要求 0 warning；
- 缺失上游证据、缺失 manifest、未覆盖的需求一律失败；
- `test.minTests` 防止“删掉测试让门禁变绿”。

`--no-strict` 只关闭 warning 的失败语义；证据完整性、篡改检测、语义验证
仍然是硬约束。

## 7. 语料

默认语料：

- `tests/vv/corpus/builtin.js`：覆盖所有 pass 的小型语义 case；
- 若仓库存在 `sample/mssdk.min.js`，自动追加 `integration/target-bundle`，声明为
  不可差分执行（需要宿主环境），但仍参与解析、directive、幂等、确定性、
  体积和残留评估。

自定义语料（JSON 或 ESM 默认导出）：

```json
{
  "cases": [
    {
      "id": "my/fold",
      "code": "(function () { return 0x10 * 2; })();",
      "options": {},
      "capabilities": {},
      "expected": null
    },
    {
      "id": "my/intended-divergence",
      "code": "(function () { return \"aGVsbG8=\"; })();",
      "options": { "decodeStrings": true },
      "capabilities": {
        "differential": false,
        "differentialReason": "heuristic decoding intentionally rewrites the literal"
      },
      "expected": { "value": "\"hello\"" }
    }
  ]
}
```

字段说明：

| 字段                              | 必填 | 说明                                           |
| --------------------------------- | ---- | ---------------------------------------------- |
| `id`                              | 是   | 唯一 id；参与 corpusHash                       |
| `code`                            | 是   | 源码                                           |
| `options`                         | 否   | 传给 `deobfuscateAsync` 的参数                 |
| `capabilities.differential`       | 否   | `false` 表示声明式跳过差分                     |
| `capabilities.differentialReason` | 否   | 跳过原因，写入证据                             |
| `expected.value`                  | 否   | 预期执行完成值（字符串形式的 `describeValue`） |

`expected` 同时是 `validate/simulation` 的模型预言机：普通 case 会先校验
模型与原程序一致；`capabilities.differential: false` 的声明式分歧 case
只校验输出（原程序本应不同）。当前内置语料有 28 个 expected 用例。

新增语料的原则：

1. 自包含、确定性、无 IO；
2. 至少覆盖一个 pass 的关键安全边界；
3. 不可执行的 case 必须声明原因；
4. 有意改变语义的能力必须写 `expected`，不能靠“跳过”隐藏；
5. 更新语料后运行 `--update-baseline`，并审查 `output-drift`。

## 8. 基线

基线把“同一输入应产生同一输出”固化为可比较的 hash：

```bash
node tests/vv/cli.js detect --update-baseline
```

`tests/vv/baselines/detection.json` 记录每个 case 的 `inputHash`、`outputHash`、压缩体积，
以及生成时的 `configHash` / `corpusHash`。

- 语料输入变化：`baseline-input-drift`（info，不是缺陷）；
- 配置变化：`baseline-stale-config`（info，跳过漂移比较）；
- 同输入输出变化：`output-drift`（默认 info；`failOnDrift: true` 时 error）。

对发布门禁，建议在 `tests/vv/config.json` 打开：

```json
{ "detect": { "baseline": { "failOnDrift": true } } }
```

## 9. CI 集成

```bash
# 安装依赖后
node tests/vv/cli.js all --json > vv-summary.json
```

退出码直接作为 CI 门禁。证据目录默认位于
`.vv/reports/<run-id>/`，可作为构建产物上传；`summary.md` 适合直接贴到
PR / 发布记录。

如果只需要快速反馈：

```bash
node tests/vv/cli.js verify      # 语义 / 幂等 / 确定性
node tests/vv/cli.js test        # 测试套件
```

但最终合并 / 发布应运行 `all`，因为 `accept` 需要完整证据链。

## 10. 扩展 V&V

新增 lane 时：

1. 在 `tests/vv/checks/`、`tests/vv/test-lanes/` 或 `tests/vv/validate/`
   新建文件，导出 `{ id, label, category, run(ctx) }`；
2. 在对应目录的 `index.js` 注册，保持分类数量与顺序；
3. 在 `tests/vv/config.json` 的 `check.lanes` / `test.lanes` / `validate.lanes`
   加入 id；需要参数时在 `config.js` 增加默认值、校验与类型检查；
4. lane 返回 `{ status, summary, findings?, checks? }`；失败用 error
   finding，不要直接 throw（throw 会被统一记为 `lane-crashed`）；
5. 若它属于新的验收维度，更新 `stages/confirm.js` 的需求矩阵与
   `stages/accept.js` 的 criterion；
6. 在 `tests/vv.test.js` 中同时构造“通过”和“应失败”的场景，证明 lane
   真的会失败（而不是永远 pass）。

新增阶段内检查项时：

1. 在对应阶段产物中增加结构化字段（必须 JSON-safe）；
2. 失败使用 `fail(name, detail)`，跳过使用 `skip(name, reason)`；
3. 若该检查对应一条产品需求，加入 `stages/confirm.js` 的
   `REQUIREMENTS` 或安全 / 证据矩阵；
4. 若它应阻止验收，在 `stages/accept.js` 增加 criterion。

证据格式变更时同步更新 `EVIDENCE_SCHEMA_VERSION`；旧的证据目录会被
`confirm` / `accept` 按当前配置 / 语料重新校验，通常应视为失效而不是兼容。
