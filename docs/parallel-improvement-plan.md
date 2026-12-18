# 可并行实施的 cj 改进计划

## 先说结论

这不是一次“大重写”。仓库已经有清晰的 fail-closed 边界：`restore` 只产生受守卫的候选，`engine` 在封闭运行时执行，`verification` 用六阶段 V&V 和哈希绑定的证据链作最终裁判。最稳妥的改进方式，是把工作拆成互不覆盖的竖向工作包；每个工作包先证明“不改变既有行为”，再合并到共享集成分支。

本计划只描述后续实施，不替当前工作树实施代码。当前工作树已有一组进行中的变更，必须先冻结为基线，不能把无关重构混入其中。

## 用大白话说明

- **目的**：让代码更容易审查，让每次改写、拒绝和验收都有清楚的证据。
- **目标**：减少重复的 AST 判断和解析；明确源码身份、资源声明、序列拆分和 scoreboard 的边界；让多个开发者可以同时工作而不互相覆盖。
- **解决的问题**：现在测试很多但分布很广；部分语义判断可能重复；V&V 必须按顺序共享证据链，不能随意拆成多个独立裁判；Ontology、文档和源码证据容易漂移。
- **产生的价值**：更短的反馈回路、更少的冲突、更容易定位回归；接受和拒绝都能复现；不会为了并行而削弱 fail-closed 门禁。
- **隐含风险**：共享测试夹具、基线、ontology facts、V&V 配置和导出接口是高冲突区；解析缓存可能改变错误行为；把“局部拒绝”误当成“整份候选拒绝”会造成错误验收；并行测试若共享临时目录或 `.vv` 输出，可能污染证据。
- **实施策略**：先冻结基线，再按包所有权分工；每包先做局部测试和双向（接受/拒绝）证明；最后由单一集成者运行完整 V&V、检查证据链和事实同步。
- **验证机制**：目标测试、类型/格式/lint、构建、完整 Vitest、六阶段 `pnpm vv`、引擎证明（若涉及 runtime），并检查源码路径、reason code、文档和 ontology facts 仍互相指向真实证据。

## 当前基线和不可违反的规则

### 当前工作树边界

当前已有变更集中在以下合同：

- `packages/core/src/utils/fs.ts`：BOM 与 fatal UTF-8 读取。
- `packages/restore/src/transformer/declaration/dead-bindings.ts`、`packages/restore/src/verified-reduction-candidates.ts`：`using` / `await using` 的资源释放语义必须拒绝删除。
- `packages/restore/src/transformer/statement/split-sequences.ts`：避免移动匿名函数、箭头函数和 class 后改变推断出的 `name`。
- `packages/verification/src/vv/scoreboard.ts`：词法绑定、静态表键、稀疏数组和字面量对象键的解析。
- 对应测试、`docs/cli.md`、`docs/program-guide.md` 和 `ontology/facts/cj-facts.ttl`。

这些文件是基线输入，不是并行任务的公共游乐场。任何修改必须先声明是修复当前差异还是新计划工作；不要更新 baseline、threshold 或 API snapshot 来掩盖回归。

### 所有权规则

`AGENTS.md` 要求每个架构、分析、API、引擎和 V&V 变更同时满足三点：落在正确的所有权边界、更新有源码证据的 ontology facts、具备接受和拒绝证据。`packages/verification/src/source-layout.test.ts` 还约束单向包依赖和 visitor ownership。`.github/workflows/reusable-ci.yml` 明确规定六阶段 V&V 必须在一个进程中形成累计证据链；只能把 gate 读取证据的动作并行化，不能把六个裁判独立运行。

## 可独立执行的工作包

每个工作包有自己的负责人、文件集合、入口测试和交付物。工作包之间只通过明确的接口或证据文件交接。

### WP-0：基线冻结与证据清单（集成者，P0）

**范围**：不改生产代码；记录当前 diff、测试快照、V&V 配置和 ontology 事实状态。

**动作**：

1. 保存 `git diff --check`、`pnpm typecheck`、`pnpm format:check`、`pnpm lint`、目标 Vitest 和完整 `pnpm vv` 的结果。
2. 为每个当前变更记录“输入 → 预期接受/拒绝 → reason code / audit 字段 → 测试路径”。
3. 明确哪些 `.vv/reports`、生成的 `dist` 和临时目录不得提交。

**完成条件**：基线可重复；失败有归因；后续工作包不得修改基线快照而不附理由。

### WP-1：源码身份和读取策略（core / CLI / engine，P0）

**范围**：`packages/core/src/utils/fs.ts`、`packages/cj/src/cli.ts`、`packages/analysis/src/dynamic.ts`、`packages/engine/src/closed.ts`、`packages/restore/src/rebuild.ts` / `clean.ts` 及其测试。

**目标**：把 guest source、JSON/config、repository metadata 的读取分类清楚；保留 BOM、malformed UTF-8 和 SHA-256 / FNV 各自的既有语义，不造第二套 hash helper。

**必须证明**：普通 UTF-8、BOM UTF-8、malformed UTF-8、错误 source hash 的动态证据；至少一条接受和一条 stale-evidence 拒绝路径。

**隔离**：不改 restore pass、scoreboard、ontology facts；若必须改变公共错误字段，先提交接口影响说明。

### WP-2：restore 结构守卫和拒绝矩阵（restore，P0/P1）

**范围**：`packages/restore/src/transformer/declaration/declaration-kind.ts`、`packages/restore/src/transformer/declaration/dead-bindings.ts`、`packages/restore/src/verified-reduction-candidates.ts`、`packages/restore/src/model/stats.ts`、`packages/restore/src/model/decision.ts`，以及对应 `packages/verification/src/restore/*` 测试。

**目标**：共享“这是资源声明”的结构事实，但不把“结构事实”升级成“语义安全”结论；效果、绑定、求值次数和 adjudication 仍由各调用方负责。

**接受样例**：普通纯声明、无副作用且可证明的候选。  
**拒绝样例**：`using` / `await using`、动态作用域、effectful initializer、directive promotion、destructuring、top-level binding，以及 stale / contradicted analysis fact。

**必须证明**：局部 pass refusal 与整份候选 revert/unverified 是两个不同结果；reason code、span、decision 顺序和审计 hash 稳定。

**隔离**：不顺手重构 bundler webpack refusal；不把 sequence name inference 变成泛化的 `isSafe` 工具。

### WP-3：sequence split 语义保护（restore，P1）

**范围**：`packages/restore/src/transformer/statement/split-sequences.ts` 与 `packages/verification/src/restore/sequence-split.test.ts`。

**目标**：证明拆分不会改变匿名函数、箭头函数、class 的推断名称，也不改变求值顺序、完成值或副作用次数。

**对抗样例**：函数/class 作为序列值、已命名值、赋值目标、嵌套 sequence、directive、异常和副作用表达式。

**隔离**：只拥有 sequence 文件和专属测试；不得编辑 `scoreboard.ts` 或共享 V&V config。

### WP-4：scoreboard 纯语义拆分与性能比较（verification，P1）

**范围**：`packages/verification/src/vv/scoreboard.ts`、`packages/verification/src/vv/scoreboard.test.ts`、必要时 `packages/verification/src/vv/harness/static-analysis.ts` 和 scoreboard CLI。

**目标**：将 marker 收集、静态表键、深度测量、case transformation、summary 聚合拆成窄职责纯函数，同时保持公共 export 和结果 schema。

**必须覆盖**：词法 shadowing、reassignment、重复键、数字/字符串键等价、稀疏/越界数组、dynamic key、getter/spread、`__proto__` 和真实 bundle。

**性能规则**：先测量 `analyzeCode()` 与 `collectObfuscationMarkers()` 是否重复解析；只有在字节输出、node count、marker count、错误行为完全一致时才保留共享 parse path。性能收益只能进入诊断，不得把 wall-clock 变成语义验收条件。

**隔离**：不改 corpus baseline 或 threshold；基准结果另存为审查附件，不直接覆盖 `baselines/`。

### WP-5：共享 contract fixture 与证据可观测性（verification / restore，P1/P2）

**范围**：`packages/verification/src/restore/adjudication-fixtures.ts`、`packages/restore/src/model/decision.ts`、`packages/verification/src/vv/validate/adjudication.ts`、`packages/verification/src/vv/run.ts`、`packages/verification/src/vv/evidence.ts`。

**目标**：提供三种明确 fixture：accepted transform、local refusal but verified result、global revert/unverified result；统一检查 parseability、determinism、idempotence、behavior、拒绝源不变、audit hash 和 decision order。

**隔离**：fixture 只抽取已有语义，不改变 `runAccept` 的最终裁决；任何新增跨包 reason code 必须同步源码、测试、文档和 facts。

### WP-6：文档、Ontology 和贡献检查单（docs / ontology，P2）

**范围**：`AGENTS.md`、`README.md`、`docs/verification-validation.md`、`docs/technology-selection.md`、`docs/cli.md`、`docs/program-guide.md`、`ontology/facts/cj-facts.ttl`。

**目标**：将每个变更的“守卫、接受样例、拒绝样例、证据、事实 sourceFile、文档入口、baseline 理由”写成贡献检查单。

**规则**：先等 WP-1～WP-5 确定最终 reason code 和符号，再更新事实；每条事实必须能在 `ontology-facts.test.ts` 的源码漂移检查中找到真实 source evidence。不得只改文字来宣称测试已经存在。

### WP-7：集成门禁和 CI 复核（集成者，P0/P2）

**范围**：`.github/workflows/reusable-ci.yml`、`.github/scripts/assert-stage.mjs`、`.github/scripts/assert-baseline-rationale.mjs`、`packages/verification/src/source-layout.test.ts`。

**目标**：确认并行开发没有改变 trusted harness、六阶段顺序、累计证据链、baseline rationale 和 Node floor compatibility。

**允许并行的部分**：独立的静态检查、测试分片、报告读取。  
**不允许并行拆开的部分**：`detect → test → verify → evaluate → confirm → accept` 的同一次证据链。

## 并行调度和交接协议

建议同时启动 WP-1、WP-2、WP-3、WP-4；WP-5 等它们的 reason code / API 形状稳定后开始；WP-6 只消费已确认的事实；WP-7 在所有包交付后执行。每个工作包都应：

1. 只修改自己的文件集合；
2. 以小提交或可摘取分支交付；
3. 附目标测试命令、完整失败输出摘要和未覆盖风险；
4. 明确“接受证据”和“拒绝证据”；
5. 不提交 `dist`、`.vv/reports`、临时 corpus 或凭空刷新 baseline。

合并顺序应是：WP-0 → WP-1/WP-2/WP-3/WP-4 → WP-5 → WP-6 → WP-7。若两个工作包都需要同一共享文件，先把共享部分拆成一个小接口交付，禁止双方各自重写后再解决冲突。

## 多轮对抗性审查、检验和证明

### Round 1：静态边界审查

检查包依赖方向、visitor ownership、公共 export、sourceFile facts、文档链接和当前 diff 是否越界。失败即停止合并，不进入行为测试。

### Round 2：双向行为矩阵

对每一个新守卫都运行成对样例：应接受的最小样例、应拒绝的最小样例。拒绝必须保留原代码或产生明确 unverified/reverted 结果；不能把“没有候选”误报为“验证通过”。

### Round 3：语义反例审查

针对求值顺序、完成值、异常、资源释放、推断名称、动态作用域、绑定 shadowing、getter/spread、原型键和 sparse array 构造反例。使用现有 adversarial/property/formal 测试入口，不只依赖 happy path。

### Round 4：证据篡改和错配审查

改变 config、corpus、worktree binding、stage artifact、source hash、decision order 或旧报告，确认 `artifact-binding`、`evidence.chain`、stale fact 和 source mismatch 都拒绝。确认缺失 lane、空测试集和无 differential cases 不会 vacuous pass。

### Round 5：重复运行审查

同一 checkout 至少重复执行目标 suite，比较输出 hash、decision 顺序、reason code、scoreboard schema 和 V&V chain。再用不同临时目录运行，排除绝对路径和共享文件污染。

### Round 6：并行污染审查

同时运行不共享输出目录的测试分片；故意让一个 lane 崩溃，确认其他 lane 仍被记录且最终失败；检查 `.vv/reports`、`dist`、临时目录和 corpus 没有互相覆盖。对于 CI，确认 trusted base harness 仍覆盖 PR 可修改的门禁脚本。

### Round 7：性能与规模审查

在 synthetic fixtures 和已有 real corpus 上比较 parse 次数、耗时、内存/文件副作用和 scoreboard 指标。性能变差要有解释；性能变好不能自动改变阈值。大 bundle、空输入、malformed input 和超预算分析必须保留 fail-closed 结论。

### Round 8：最终发布前证明

运行完整静态门禁、全测试、完整 `pnpm vv`；若触及 engine/runtime，再运行 `pnpm engine:verify` 和引擎 proof-obligation suite。检查六份 stage artifact、累计 chain、manifest binding、ontology/source evidence 和文档同步。只有全部通过才可称为“完成”。

## 验证命令矩阵

### 每个工作包先跑

```bash
git diff --check
pnpm vitest run <该工作包的目标测试>
pnpm typecheck
```

### restore / source identity 变更

```bash
pnpm vitest run packages/verification/src/core-fs.test.ts packages/verification/src/cli.test.ts packages/verification/src/analysis/cli.test.ts
pnpm vitest run packages/verification/src/restore/adjudication-dead-bindings.test.ts packages/verification/src/restore/reduction.test.ts packages/verification/src/restore/sequence-split.test.ts
pnpm test:rebuild
pnpm test:restore
```

### scoreboard 变更

```bash
pnpm vitest run packages/verification/src/vv/scoreboard.test.ts
pnpm vv:score
pnpm reconstruct:bench
```

### 最终集成

```bash
pnpm format:check
pnpm lint
pnpm check
pnpm build
pnpm test
pnpm vv
```

若 `open-ontologies` 不可用，应明确记录限制；不能用跳过 ontology 检查来声称完整通过。任何 baseline、threshold 或 API snapshot 的变化都必须附测量结果、原因和证据审查。

## 最终完成标准

1. 每个工作包都有独立边界、目标测试和接受/拒绝证据。
2. 包依赖方向和 ontology source evidence 没有漂移。
3. 新增守卫仍 fail-closed；局部拒绝、全局回退和已验证输出没有混淆。
4. 输出可解析、确定、幂等；行为证据、audit hash、decision 顺序和 V&V chain 可复现。
5. 六阶段 V&V 仍是唯一的最终裁判；并行只用于实现和报告消费，不拆散累计证据链。
6. 文档、facts、源码符号和测试名称互相对得上。
7. 没有未经理由刷新 baseline、threshold、API snapshot，也没有提交生成物或临时证据。
