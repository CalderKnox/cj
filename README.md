# cj — 证据驱动的 JavaScript 程序分析与重建系统

**cj 从打包、转译、压缩或混淆后的 JavaScript 中恢复程序结构，并给出判断重建结果是否可信的依据。** 它以保留可观察行为为目标，帮助读者追踪数据、理解分支、审查改写，而不假定能找回唯一的原始源码。

**先确定要回答的问题。** 如果只想知道某条路径为何可达，先读分析报告。如果要用重建结果替换输入，再核对[验收范围](docs/restore-spec.md)和审计记录。

## 金字塔：先看结论

```text
一句话结论
cj 用“静态契约 + 封闭重放 + 证据绑定”恢复可验证的程序结构；局部证据决定能否改写，整体验收决定能否交付。
│
├── 分析（读懂程序）      数据流、控制流、洞察与分支证据；只读、不执行输入
├── 重建（改写程序）      声明 / 表达式 / 语句 / 数据流 / 控制流五层守卫式恢复
└── 验证（决定交付）      静态契约 → 封闭重放 → 差分 lint → 审计记录
```

**三条不可越过的边界：**

1. **证据不足就保留原结构。** 局部跳过是正常结果，不靠猜测扩大改写面。
2. **候选生成与候选验收分离。** 改写器负责提出候选，独立验证决定是否接受。
3. **结论只覆盖已观测范围。** 预算耗尽、运行时不完整或观测受限时必须显式披露未知项。

[使用](#使用) · [如何解读结果](#如何解读结果) · [功能概览](#功能概览) · [已知限制](#已知限制) · [架构与工程实践](#架构与工程实践) · [开发命令](#开发命令)

## 从理解程序到验证重建结果

1. **分析：程序如何运行？** 沿数据流追踪值的来源，沿控制流识别可达路径。即使不执行或改写输入，也能获得一份标明证据、分歧与未知项的[分析报告](docs/program-analysis.md)。
2. **重建：哪些结构可以恢复？** 根据绑定关系、求值顺序和副作用决定能否改写。例如，两条分支最终跳到同一个状态时，cj 可以把[状态机还原为条件分支](docs/program-guide.md#switch-dispatcher-还原第-3-阶段子集)，将共享的后续语句保留在分支之后。跳转目标不明时，保留原结构。
3. **验证：改写保留了哪些行为？** 默认流程对整份候选程序检查静态契约，在相同条件下[重放并比较](docs/restore-spec.md)原程序与变更后的程序，再检查新增的 lint 诊断。审计记录说明候选为何被接受或拒绝。

**局部证据决定能否改写，整体验收决定能否交付。** 默认模式下，局部证据不足时可以跳过相应改写；整体验收失败时，库返回原始输入，CLI 不写出候选。重放结果只适用于给定的输入、运行环境和观测范围，不能推及所有浏览器和输入。

## 文档决策地图

**先按目标选择入口，再按证据强度选择结论。** 不确定输入能否安全执行时，先读分析与引擎边界；准备改写时，先读重建 / 还原规格；准备合并或发布时，最后读 V&V 与历史验收记录。

| 目标 | 首读文档 | 再核对什么 |
| --- | --- | --- |
| 选择 CLI 模式 | [CLI 使用文档](docs/cli.md) | [分析与重建手册](docs/program-guide.md) 的限制与示例 |
| 理解分析报告 | [程序分析引擎](docs/program-analysis.md) | [洞察引擎](docs/insight-engine.md) 的证据、未知和裁决 |
| 判断能否改写 | [重建封闭范围](docs/reconstruction-closed-scope.md) | [Bundle 重建](docs/bundle-rebuild.md) 的守卫与拒绝边界 |
| 判断能否交付 | [还原规格](docs/restore-spec.md) | [引擎验证](docs/engine-verification.md) 与 [clean 规格](docs/clean-spec.md) |
| 贡献代码或更新门禁 | [仓库约定](AGENTS.md) | [V&V 规范](docs/verification-validation.md) 与 [本体](ontology/README.md) |
| 查看计划状态与当前路线 | [状态登记表](docs/status-registry.md) | 证据 runId、新鲜度策略与历史验收记录 |
| 运行或排障 V&V | [V&V 运行手册](docs/vv-runbook.md) | 本地与 hosted CI 差异、工作树、证据保留与失败归因 |
| 核对历史残余 | [历史残余与重新进入条件](docs/historical-residuals.md) | 未支持能力、边界与重新进入门槛 |
| 并行修复语义与验证问题 | [状态登记表](docs/status-registry.md)（当前 [计划 1](docs/improvement-plan-1-adaptive-cook.md) 与 [语义可靠性计划](docs/improvement-plan.md)） | [语义可靠性与验证改进计划](docs/improvement-plan.md) 的反例、工作包依赖、接受与拒绝条件；[全仓库改进计划 1](docs/improvement-plan-1-adaptive-cook.md) 的证据可信性、运行时边界与本地验收 |
| 回顾历史结果 | [CHANGELOG](CHANGELOG.md) | 对应验收报告中的提交、环境和证据身份 |

## 使用

**先决定能否执行输入，再选择交付物。** 不能执行时，用 `--analyze` 获取报告，或用 `--rebuild` 获取静态重建的源码。允许在封闭运行时执行时，默认的 `--clean` 会对变更候选做行为比较和差分 lint 检查。

```bash
pnpm install

# 先理解程序，不执行输入
pnpm cj -- target.js --analyze --insight -o insight.json

# 默认 clean：分别保存源码与验收依据
pnpm cj -- target.js -o target.clean.js --audit clean.audit.json
```

| 目标 | 模式 | 验收依据 |
| --- | --- | --- |
| 理解程序，不执行也不改写 | `--analyze` | 输出分析报告；加 `--insight` 查看证据、解释与分析局限 |
| 离线重建，不执行输入 | `--rebuild` | 静态契约与固定点检查 |
| 比较重建前后的行为 | `--restore` | 在静态检查之上，对变更候选做封闭运行时重放 |
| 获得经过验证和 lint 检查的输出 | `--clean`（默认） | 强制严格验证，原程序和变更候选各重放至少两次，再做差分 lint 检查 |
| 快速去混淆 | `--deobfuscate` | 仅运行基础变换，不做整程序等价验证 |

> **注意模式切换：**单独使用 `--sandbox` 或 `--decode-strings` 会进入未验证的快速路径。需要沙箱解码并保留默认验收流程时，显式使用 `--clean --sandbox`。

[CLI 选项与组合](docs/cli.md) · [按任务查看命令](docs/program-guide.md#按任务查看命令) · [作为库使用](docs/program-guide.md#作为库使用) · [版本变更](CHANGELOG.md)

## 如何解读结果

先看所选模式，再看审计记录。**源码发生变化、通过验证、恢复了有用结构，是三个不同的判断。**

| 关注点 | 查看什么 | 如何判断 |
| --- | --- | --- |
| 分析是否完整 | `summary.complete`、各层的 `truncated` | 预算耗尽可能留下未知项；未观测到某条路径，不代表它不可达。 |
| 分支假设是否成立 | 库调用 `investigate()` 的[分支证据与来源](docs/insight-engine.md) | `challenged` 只表示模型预测了反例；`refuted` 需要可信的反向观测。 |
| 候选是否通过 | `audit.status` | `verified` 表示通过当前模式的检查；`rebuild` 只做静态检查。`unverified` 表示候选未经充分验证，`reverted` 表示已回退。 |
| 为什么保留原样 | `audit.refusals`、`audit.rejection` | 前者记录局部改写被跳过的原因，后者说明整份候选为何未被接受。 |
| 结构是否改善 | `changed` 与重建前后的源码 | 格式变化也能让 `changed` 为真。要判断控制流是否恢复，应检查分支和共享尾部，而非只比较文件大小。 |

例如，`audit.status` 为 `verified` 且 `changed` 为 `true`，只说明输出有变化并通过了所选模式的检查。若目标是消除状态机，还要查看输出中是否出现了预期的分支，且共享的后续语句只保留一份。

## 功能概览

cj 用 Babel 的抽象语法树表示源码，结合绑定关系、数据流和控制流，在以下五个层次上重建程序。各层会互相创造改写机会：例如，常量折叠先算出数组下标，查表再得到字符串，后续分支判断才可能化简。

### 五个重建层次

| 层次 | 回答的问题 | 主要能力 |
| --- | --- | --- |
| 声明 | 绑定在哪引入、何时初始化、是否仍被使用？ | 声明合并、声明 / 赋值单一化、未使用绑定删除 |
| 表达式 | 这个表达式的值能否静态确定？ | 常量折叠、字面量与编码、查表、内建与投影、语法糖、右值折叠 |
| 语句 | 哪些求值顺序、完成值与 directive 语义必须保留？ | 逗号提升、directive 保护、条件括号恢复、纯语句删除 |
| 数据与数据流 | 值从定义到使用是否唯一、恒定、未逃逸？ | 局部常量传播、混合分析折叠、常量表、受限函数内联 |
| 控制结构与控制流 | 真实的分支、循环与状态转移是什么？ | 表达式语句 → `if`、switch / `sum(states)` 展开、死分支折叠 |

## 各 pass 的安全边界

判断一处改写是否成立，既要知道表达式的值，也要知道它在何处、以何种方式被使用。例如，`[1, [2]].flat()[0]` 作为读取可以折叠为 `1`，但在 `[1, [2]].flat()[0]++` 中，同一位置必须保留可写引用。

[分析与重建手册](docs/program-guide.md)按改写类型列出接受条件、拒绝原因和前后对照。需要复核整份输出时，分别查看[静态契约](docs/bundle-rebuild.md)、[重放与审计字段](docs/restore-spec.md)和[引擎的观测范围](docs/engine-verification.md)。

## 已知限制

- **分析有预算。** 路径或步数耗尽时，报告会标记不完整。外部观测可以反驳静态判断，但不能证明其余路径不可达。
- **重建有前提。** 例如，状态转移图含环或状态变量逃逸时，分派器可能保持原样。保留原结构与整份候选被拒绝是两种不同的结果。
- **重放有范围。** 封闭运行时不等同于真实浏览器，也不能验证 ES module 的变更。启用 `--reduce` 前，尤其要确认观测覆盖了你关心的行为。

[完整限制与示例](docs/program-guide.md#已知限制) · [真实 bundle 度量](docs/real-bundle-metrics.md)

## 架构与工程实践

作为源码到源码编译器，cj 将候选生成、候选验收和项目验收分开。审查任何改写时，先确认候选由谁生成、它依赖哪些假设，以及证据不足时调用方会收到什么。

贡献前请阅读[仓库约定](AGENTS.md)与[架构本体](ontology/README.md)。技术选型的稳定约束、替代方案和迁移门槛见[技术选型决策](docs/technology-selection.md)。

| 原则与模式 | 代码中的落点 |
| --- | --- |
| 关注点分离 · 门面与适配器 | [库入口](packages/cj/src/index.ts) 汇总公共 API；[CLI](packages/cj/src/cli.ts) 负责 IO 和模式分派，[选项注册表](packages/cj/src/cli/options.ts) 统一解析、校验与帮助，[适配器](packages/cj/src/cli/adapters.ts) 将 CLI 模型映射为库参数。 |
| 编译器流水线 · 守卫式重写 | [Babel pass](packages/restore/src/transformer) 用 AST 形状、绑定和效果证据判定某处能否改写；[共享固定点驱动](packages/core/src/shared/fixpoint.ts) 负责检测收敛、振荡与轮次耗尽，[rebuild](packages/restore/src/rebuild.ts) 负责结构契约和候选验收。 |
| 共享算法 · 单一实现 | [图遍历](packages/core/src/shared/graph-traversal.ts) 与[立即支配者](packages/core/src/shared/dominators.ts) 为 CFA / CDG 提供共享逆后序、可达性与立即支配者求解，并为 restore 支配树提供共享逆后序与立即支配者求解；restore 支配树在本地计算回边，`dependencyCycles()` 仅用于分析 taxonomy 与 CPG 校验。[预算](packages/core/src/shared/budgets.ts) 统一轮次策略和正整数校验，[作用域工具](packages/core/src/utils/scope.ts) 统一函数绑定与 declarator 解析。 |
| 职责隔离 · 分析与变换 | [分析门面](packages/analysis/src/index.ts) 提供只读报告，可消费外部运行时观测；[还原编排](packages/restore/src/restore.ts) 负责可选的动态采集，并把证据交给对应的裁决逻辑。 |
| 最小权限 · 隔离与有界观测 | [引擎门面](packages/engine/src/index.ts) 封装执行、资源限制、序列化与观测；[等价检查](packages/engine/src/equivalence.ts) 在封闭环境下比较重放。结论的适用范围由[运行时证明义务](docs/engine-verification.md)界定。 |
| 默认拒绝 · 分阶段验收 | `rebuildBundle` 执行静态重建；严格 `restoreProgram` 对变更候选要求封闭运行时证据；`cleanBundle` 强制严格验证，并对通过验证的结果执行输出 lint。候选被拒绝时返回原始源码，审计记录拒绝原因。 |

### 变更与验证工作流

| 变更面 | 审查方法 | 仓库工具 |
| --- | --- | --- |
| 改写或新守卫 | 检查作用域、求值顺序和次数、效果及完成值。用接受与拒绝两类样例检验守卫；用差分测试比较行为，用固定点检查幂等性。 | Babel、`pnpm test:rebuild`、`pnpm test:restore`、`pnpm vv:verify` |
| API 或分析 | 从公共入口验证选项、结果和审计字段。涉及近似分析时检查“未知”与预算耗尽的表现。 | Vitest、`pnpm test`、[分析契约](docs/program-analysis.md) |
| 引擎或观测 | 确定受影响的证明义务，并检查重放、确定性和资源截断。 | QuickJS、`pnpm engine:verify`、[运行时证明义务](docs/engine-verification.md) |
| 分层、语料或质量门禁 | 更新有源码证据的[本体事实](ontology/facts/cj-facts.ttl)。审查指标变化，并在调整基线或阈值时说明原因。 | SHACL、SPARQL、`pnpm vv:detect`、`pnpm vv` |

日常开发先跑相关测试，用 `pnpm check` 检查格式和静态规则，再用 `pnpm vv` 验证完整证据链。[可复用 CI](.github/workflows/reusable-ci.yml) 运行同一套六阶段 V&V 并上传证据。语料、配置和证据绑定规则见 [V&V 规范](docs/verification-validation.md)。

## 目录结构

仓库是 pnpm workspace 上的 TypeScript monorepo。包边界不是目录改名：包之间的 `@cj/*` 依赖在各包 `package.json` 中声明（发布包 `cj` 把它们列在 `devDependencies`，构建时打包进 `dist/`），由 TypeScript project references 按拓扑顺序构建，并通过 `@cj/*` 导入形成单向依赖（由 `packages/verification/src/source-layout.test.ts` 的“keeps package dependencies one-way”用例强制：engine 与 core 不导入任何 workspace 包）：

```text
cj ─┬→ @cj/restore ─┬→ @cj/engine
    │               ├→ @cj/analysis ─→ @cj/core
    │               └→ @cj/core
    ├→ @cj/engine
    ├→ @cj/analysis
    └→ @cj/core

@cj/verification ─→ cj, @cj/restore, @cj/engine, @cj/analysis, @cj/core
```

`packages/cj/src/index.ts` 只做公共 API 聚合（barrel），不包含业务逻辑。`@cj/verification` 是私有 workspace 包，承载测试与六阶段 V&V，不进入发布产物。

| 路径 | 职责 |
| --- | --- |
| `packages/core/` | Babel / 文件 / Scope / 图遍历 / 支配者 / 全局污染 / 固定点 / 预算等无业务依赖原语 |
| `packages/engine/` | QuickJS、隔离、资源限制、快照、指纹与等价验证 |
| `packages/analysis/` | 只读 CFG、数据流、CPG、CJIR 与洞察 |
| `packages/restore/` | 守卫式变换、重建、还原、清洁与输出门禁 |
| `packages/cj/` | CLI、公共 API 门面、发布产物 `dist/` |
| `packages/verification/` | 私有 workspace 包：单元、集成、性质与对抗测试，以及六阶段 V&V 门禁与证据 |
| `ontology/` | 机器可校验的模块、接口、守卫、分层与验证事实 |

### 扩展新 pass

1. 在 `packages/restore/src/transformer/` 对应子目录新建实现（TypeScript）；Babel visitor 只能定义在该目录，例外是 `packages/restore/src/rebuild.ts` 与 `packages/restore/src/verified-reduction.ts` 里内联的 pass；
2. 导出方式随子目录而定：有 `index.ts` barrel 的子目录从 barrel re-export；没有 barrel 的子目录（以及 barrel 目录中不经 barrel 导出的 pass）由调用方直接从实现文件导入；
3. 快速路径的 pass 在 `packages/restore/src/deobfuscate.ts` 的 `buildPlugins()` 中按需要加入（`protectDirectives()` 必须保持最后）；只在 rebuild 生效的 pass 在 `packages/restore/src/rebuild.ts` 的 `REBUILD_PASSES` 注册，并在 `DEFAULT_TRANSFORMS` 增加同名 flag；`transformOptions()` 会在保护 pass 之前插入它们，并校验基础 pass 列表仍以保护 pass 结束；
4. 在 `packages/verification/src/` 中同时提供接受与拒绝样例，并断言输出形态、运行时语义和审计原因；
5. `buildPlugins()` 使用的每个 pass 工厂都必须在 `ontology/facts/cj-facts.ttl` 登记为 `cj:TransformPass`（仅测试白名单内的既有 pass 例外），并由 `packages/verification/src/ontology-facts.test.ts` 强制；Guard / sourceFile 证据同步更新。

`deobfuscate()` 会重复执行整组 pass，以处理 pass 之间互相创造机会的情况，例如：常量折叠先把下标变成字面量，字符串数组下一轮才能解析。轮次上限由 `packages/core/src/shared/budgets.ts` 的 `ROUND_BUDGETS` 决定（快速路径默认取 `default`，沙箱路径取 `sandbox`）。

## 开发命令

包管理器是 pnpm（`pnpm-lock.yaml`）。源码由 TypeScript 7 严格检查，`tsc -b` 按 project references 构建各包；发布包 `cj` 的入口来自 `packages/cj/dist/`。技术边界见[技术选型决策](docs/technology-selection.md)。

```bash
pnpm install
pnpm build                                            # 清理后按包拓扑强制构建（tsc -b --clean && tsc -b --force + bundle-cj）
pnpm typecheck                                        # tsc project-reference 类型检查

# 测试
pnpm test                                             # 完整 Vitest 套件
pnpm vitest run packages/verification/src/expression.test.ts              # 单个测试文件
pnpm vitest run packages/verification/src/expression.test.ts -t "folds"   # 按名称运行单个测试
pnpm test:watch
pnpm test:rebuild
pnpm test:restore

# V&V（仓库级 definition of done）
# 需要 `open-ontologies` CLI 在 PATH 上（CI 固定 v2.1.0；check/ontology 失败关闭）
pnpm vv                                               # 完整六阶段 gate
pnpm vv:detect                                        # 单阶段；也有 vv:test / vv:verify / vv:evaluate / vv:confirm / vv:accept
pnpm vv:baseline                                      # 重建检测基线（仅用于有意的输出变化）
pnpm vv:score                                         # 重建深度 / 覆盖率记分板（混淆残留倍数）
pnpm reconstruct:bench                                # 成对语料逆问题基准（证明规范形 + 独立 oracle）
pnpm reconstruct:real                                 # 真实 npm dist 语料的还原率与深度度量（静态；--execute 加封闭运行时验证）
pnpm engine:verify                                    # engine 探针 + 确定性报告

# Git 钩子（已有依赖的工作区可手动安装）
pnpm exec lefthook install

# 格式化与 lint
pnpm format                                           # 格式化 packages/*/src、scripts、package.json 与 tsconfig*.json
pnpm format:check                                     # 检查上述文件的格式；`pnpm vv` 的 check/format lane 还覆盖 README.md、docs 与其余配置
pnpm lint                                             # lint packages/*/src 和 scripts
pnpm check                                            # Ultracite 预设检查
pnpm fix                                              # Ultracite 预设自动修复
pnpm clean:build                                      # 删除 TypeScript 构建产物
pnpm exec ultracite doctor                            # 诊断 Ultracite 配置
```

`pnpm build` 先运行 `tsc -b --clean` 再 `tsc -b --force`，最后由 `scripts/bundle-cj.mjs` 打包发布 CLI：复制编译树时拒绝任何符号链接、过滤所有 `.bundle-cli*` 条目、拒绝无效的遗留 `.cj-dist-swap-*` 目录，并不再把 `z3-solver` 作为 external（`packages/cj` 已移除未使用的 `z3-solver` 依赖）。

本地首次安装依赖时，Lefthook 的 postinstall 会安装 pre-commit 钩子。已有工作区可手动安装。如果本地 Git 配置中的 `core.hooksPath` 仍指向旧的 Husky 目录，先确认没有需要保留的钩子，再运行 `git config --local --unset-all core.hooksPath`，然后重新安装 Lefthook 钩子。

提交时，钩子对匹配的暂存文件运行 Ultracite，并将修复加入暂存区。部分暂存文件的未暂存修改会在修复后恢复。如果修复与未暂存修改重叠，钩子会中止提交。可先暂存目标修改，再重试提交。

CLI 模式的完整列表、选项组合、模式 × 选项兼容规则与示例见 [CLI 使用文档](docs/cli.md)；`pnpm cj -- --help` 是权威选项清单。

## 测试

测试命令见[开发命令](#开发命令)。

测试全部位于 `packages/verification/src/`，覆盖各 pass 的接受 / 拒绝样例与安全边界、`rebuild` / `restore` / `clean` 的 fail-closed 语义与性质测试，以及随机生成程序和真实 bundle 上**原代码 vs 去混淆代码的运行时行为对比**。共享 fixture 由 `packages/verification/src/fixture-execution.ts`、`packages/verification/src/transform-assertions.ts`、`packages/verification/src/engine/sandbox-fixture.ts` 与 `packages/verification/src/cli/fixture-io.ts` 统一执行、断言、sandbox 清理和 CLI I/O，pass / adjudication 夹具则分别集中在 `packages/verification/src/restore/pass-fixtures.ts` 与 `packages/verification/src/restore/adjudication-fixtures.ts`。分析与洞察的只读契约（CPG、洞察、`audit.insight`）同样在那里测试。除配对语料外，`corpus/real/` 还收录了公开发布的真实 bundle；其来源、许可、sha256、测量算法与基线见[真实 bundle 度量](docs/real-bundle-metrics.md)。

## Verification & Validation（严格 V&V）

仓库验收检查的是 cj 的实现与验证流程，不能代替对某份输出的行为验证。`pnpm vv` 依次执行 detect → test → verify → evaluate → confirm → accept，`pnpm vv:json` 输出机器可读结果。
证据写入 `.vv/reports/<run-id>/`。阶段契约、证据绑定和扩展方式见 [V&V 规范](docs/verification-validation.md)；本地与 hosted CI 差异、证据保留、失败归因与旧链不复用规则见 [V&V 运行手册](docs/vv-runbook.md)。
门禁配置由 `packages/verification/src/vv/config.ts` 提供，仓库覆盖项位于 `packages/verification/src/vv/config.json`。 `validate/rebuild` 与 `validate/restore` 共用 `packages/verification/src/vv/validate/adjudication.ts` 的裁决证据断言，避免两个 lane 对同一审计契约产生漂移。
