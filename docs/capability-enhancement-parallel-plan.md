# 能力增强并行执行计划

**结论：并行扩展只能以可独立验收的能力为单位推进；每个任务必须同时定义落点、接受条件、拒绝条件和独立证据，Phase 1–3 的历史状态均为 ACCEPTED。**

阅读顺序：先看决策记录和阶段状态，再按能力查看任务边界，最后回到验收报告核对证据。

> 状态：Phase 1–3 全部验收 ACCEPTED 适用范围：`cj` 去混淆 / 重建工具
> 最后更新：2026-12-10
>
> Phase 1 验收：ACCEPTED（[acceptance-adjudication](acceptance-adjudication.md)，证据 `.vv/reports/2026-12-09T18-57-08-335Z`）
>
> Phase 2 验收：ACCEPTED（[acceptance-phase2](acceptance-phase2.md)，证据 `.vv/reports/2026-12-09T20-24-57-893Z`）
>
> Phase 3 验收：ACCEPTED（[acceptance-phase3](acceptance-phase3.md)，证据 `.vv/reports/2026-12-09T21-53-29-430Z`）
>
> 相关文档：[restore-spec](restore-spec.md)、[verification-validation](verification-validation.md)、[reconstruction-inverse-problem](reconstruction-inverse-problem.md)、[AGENTS.md](../AGENTS.md)、[ontology/README.md](../ontology/README.md)

---

## 0. 决策记录

| 决策项 | 选择 |
| --- | --- |
| 交付顺序 | 先「精细化裁决粒度」→ 再「inline 间接跳转 / 间接调用」→ 最后「重构批次」 |
| 验收契约 | 全部 **fail-closed**：验证过不了就不改、保持原样 |
| 参考实现 | 对 `dengwenxiu/jsseal` 的 Anchor Library **行为对标、自研实现**，不复制代码 |
| 重构范围 | 收窄到**封闭可验证**的范围 |

### 0.1 封闭可验证的定义

判定依据：

- `docs/restore-spec.md` §R3 / §R4；
- `packages/engine/src/equivalence.ts`：只有 quickjs 运行时、配置一致、两侧稳定重放且未截断，才可能判 `equivalent`；
- `packages/restore/src/restore.ts:93`：ES module 输入走 `module-source-not-executable`，strict 下回退；
- 验证器**不观测**：函数 / 闭包内容、accessor 返回值、环境对象内部非枚举状态、prototype / 构造器身份、symbol 身份等；函数 `name` / `length` 只在函数值跨序列化边界时被**部分**观测；数组空洞已由 P2-D 观测，结果图 / 新全局的自有非枚举属性与 descriptor flags 已由 P3-B 观测。

因此，一个能力要进默认路径，必须同时满足：

1. 输入是可执行的 **script**；
2. 变换前后都能在 quickjs 封闭运行时稳定重放；
3. 变换改变的观测面在验证器覆盖范围内；
4. 覆盖不到的观测面，必须有静态守卫证明「该面未被使用」；
5. 任一条不满足 → 拒绝或排除，不允许静默通过。

### 0.2 收窄后的能力清单

| 能力 | 结论 | 关键约束 |
| --- | --- | --- |
| inline 间接跳转 / 间接调用 | **纳入** | 目标唯一且不可变；无 getter/Proxy；无 `call/apply/bind`；`this` 不敏感；求值顺序不变 |
| Webpack unpacking | **纳入（受限）** | 只处理自包含的 IIFE/UMD/浏览器 CJS 包；静态 factory 图；无动态 `require` / 异步 chunk；输出仍是 script |
| Browserify unpacking | **纳入（受限）** | 同上；只处理静态 `require` 和可解释的 shim |
| Modern bundler recovery | **仅 CJS/IIFE 子集** | ESM 输出在 quickjs 里不可执行，会走 `module-source-not-executable` 并回退；默认排除 |
| ES6+ syntax recovery | **纳入（受限）** | 逐类守卫 `this` / `arguments` / `new` / `prototype` / 求值顺序 / 迭代协议 |
| Async/await reconstruction | **纳入（受限）** | 仅原生 Promise 链；无自定义 thenable；无 Promise monkey-patch；观察微任务与日志顺序 |
| Class reconstruction | **纳入（窄）** | prototype 身份、属性描述符、symbol 身份无法靠运行时观测成为接受条件；`name` / `length` 仅边界部分观测。必须静态拒绝这些用法，只做最保守子集 |
| TS helper recovery | **纳入（受限）** | 仅 `__awaiter` / `__generator` / `__assign` / `__rest` / `__spreadArray` / `__read` / `__extends`；排除 `__decorate` / `__param` / `__metadata`；顶层 helper 删除会改变全局可枚举属性，默认只恢复函数/IIFE 作用域内 helper |
| JSX reconstruction | **排除默认** | 依赖 React/createElement 宿主语义，封闭运行时无法验证；只能做 AST 结构证据，不进 fail-closed 语义 lane |
| Source map recovery | **排除默认** | 外部元数据，正确性无法由运行时等价建立；只能做独立的映射校验 lane |

### 0.3 调研校正（A1 / A3）

A1/A3 的调研（`docs/observation-gaps.md`、`docs/reconstruction-closed-scope.md`）对计划做了以下校正，Phase 3 开工前必须纳入：

- **`limitations` 不是门禁**：`decideStatus()` 只读 rebuild / equivalence / fuzz（`packages/restore/src/restore.ts:387-442`），从不读 `limitations`。盲区必须落成静态守卫或 decision reject，不能只写进 limitations。
- **`reject` 是局部裁决，不是全局回退**：`verdict: "reject"` 表示该 anchor 的变换被拒绝（例如 `deadBindings` 拒绝删除 `program-scope` 绑定），整体程序仍可能是 `verified`。全局结果只由 `status` / `rejection` 决定；不要把 `summary.reject > 0` 当作失败信号。
- **顶层绑定会改变全局属性**：script 顶层 `var` / function 会创建全局自有可枚举属性，快照会观察到 `added` 差异（`packages/engine/src/snapshot.ts:113-120`）。仅扩展 `programBindings` 契约不足以放行；bundler unpacking 与 TS helper 默认不得新增/删除顶层 `var` / function。
- **函数 `name` / `length` 是部分观测**：函数值跨序列化边界时会记录 `name` / `length`（`packages/engine/src/shim/prelude.ts:889`、`snapshot.js:65/148`、`describe.js:56-58`），不是完全不可观测；守卫仍需保守。
- **reduction 守卫覆盖不全**：`UNOBSERVABLE_SENSITIVE_KINDS` 未覆盖 `hoist-iife-initializer`、`hoist-iife-assignment`、`unwrap-iife`、`unwrap-iife-return`、`strip-initializer`、`inline-simple-functions`；Phase 2/3 接入前必须审计并补齐。
- **Phase 3 推荐顺序**：P3-A + P3-C（+按需 P3-B）→ P3-F + P3-G → P3-E → P3-D → P3-I → P3-H → P3-J → P3-K。

---

## 1. 并行执行硬规则

| 规则 | 含义 |
| --- | --- |
| Contract-first | 先冻结「裁决记录」接口，再并行实现；任何人不许私改字段 |
| 单写者 | 每个共享文件只有一个 owner；其余 agent 只读 |
| Wave 化 | Wave 0 契约/调研 → Wave 1 并行实现 → Wave 2 集成/验收 |
| 不提交 | 子代理禁止 `git commit` / `git push`；禁止改基线 |
| 定向测试 | 每个 agent 只跑自己的测试；全量 `pnpm test` / `pnpm vv` 只由集成 agent 跑 |
| worktree 优先 | 写代码的 agent 用 `isolation: "worktree"`；若沙箱阻止建 worktree，退回「主工作区 + 严格文件所有权」 |

> 沙箱注意：`.git/worktrees` 在沙箱里可能只读。若 `git worktree add` 失败，不要反复重试；改为串行写共享文件，或让用户在 `! git worktree add ...` 里先建好。

---

## 2. 文件所有权表（Phase 1）

| 文件 | 唯一 owner | 说明 |
| --- | --- | --- |
| `packages/restore/src/model/decision.ts`（新建） | **A0** | 裁决 schema、anchorId、聚合、hash |
| `packages/restore/src/model/stats.ts` | **A0** | 只做增量：加 `decisions` 字段与 helper |
| `packages/restore/src/transformer/statement/pure-statements.ts` | **B1** | 记录 accept/reject |
| `packages/restore/src/transformer/statement/dead-branches.ts` | **B2** | 同上 |
| `packages/restore/src/transformer/declaration/dead-bindings.ts` | **B3** | 同上 |
| `packages/restore/src/transformer/expression/scalar-propagation.ts` | **B4** | 同上（最复杂） |
| `packages/restore/src/rebuild.ts` | **B5** | `audit.adjudication` 聚合 |
| `packages/restore/src/restore.ts` | **B6** | 编排 + fuzz 裁决 |
| `packages/restore/src/model/adjudication.ts` | **B6** | 保留 `fuzzRejection`，新增 `fuzzDecision` |
| `packages/restore/src/verified-reduction.ts` | **B7** | reduction 裁决 |
| `packages/cj/src/cli/options.ts` / `packages/cj/src/cli.ts` / `docs/cli.md` | **B8** | `--decisions` |
| `docs/observation-gaps.md`（新建） | **A1** | 只调研 |
| `docs/indirect-jump-call-plan.md`（新建） | **A2** | 只调研 |
| `docs/reconstruction-closed-scope.md`（新建） | **A3** | 只调研 |
| `docs/restore-spec.md` / `docs/verification-validation.md` / `CHANGELOG.md` / `ontology/facts/cj-facts.ttl` | **C2** | 集成后统一改 |
| `packages/verification/src/analysis/loc-budget.test.ts` 及基线 | **C1** | 只有集成 agent 能改 |

**测试文件也独占**：每个 B 任务新建自己的 `packages/verification/src/restore/adjudication-*.test.ts`，不改别人的测试。现有 `packages/verification/src/restore/adjudication.test.ts` 归 B6（尽量只加不改）。

---

## 3. Phase 1 依赖图

```text
Wave 0（可 4 个并行）
  A0 决策契约 ───────────────┐
  A1 观测盲区调研             │  (A1/A2/A3 与 A0 无依赖)
  A2 间接跳转/调用调研         │
  A3 重构封闭范围调研          │
                             ▼
Wave 1（可 8 个并行，均依赖 A0）
  B1 pureStatements   B2 deadBranches   B3 deadBindings   B4 scalarPropagation
  B5 rebuild 聚合      B6 restore+fuzz   B7 reduction      B8 CLI/docs
                             │
                             ▼
Wave 2
  C1 集成与全量测试  ──┐
  C2 文档/本体（可并行）│
                       ▼
  C3 对抗式 review → C4 验收报告
```

**关键路径**：A0 → B1–B8 → C1 → C3 → C4。A1–A3 是最容易并行的，先发。

---

## 4. 通用子代理头（每个 brief 前都粘贴）

```text
工作目录：/Users/payne/Projects/cj
先读：AGENTS.md、CLAUDE.md，以及 brief 里列出的文档。
规则：
1. 只修改 brief 明确列出的文件；其他文件只读。
2. 禁止 git commit / git push；禁止更新任何基线；禁止运行 pnpm vv（除非 brief 明确允许）。
3. 先读现有实现和测试，再动手；保持现有输出/状态/rejection 不变。
4. 完成后报告：改动文件、关键决策、运行的测试命令与结果、未决风险。
5. 如果发现 brief 与现有接口不一致：停下来报告，不要自行改接口。
```

---

## 5. Wave 0：契约与调研（4 个并行）

### A0 — 裁决契约（阻塞项，必须最先完成）

```text
任务：定义精细化裁决的稳定接口。
只改：
- packages/restore/src/model/decision.ts（新建）
- packages/restore/src/model/stats.ts（只做增量）
- packages/verification/src/restore/adjudication-decisions.test.ts（新建）
不要改：rebuild.js / restore.js / 任何 pass。

接口必须包含：
- DECISION_SCHEMA_VERSION = 1
- MAX_DECISIONS = 10000
- createDecisionLog({ maxDecisions } = {}) -> { schemaVersion, entries, byAnchor, counts, suppressed, conflicts }
- recordDecision(log, decision) -> void
- summarizeDecisions(log) -> { total, accept, reject, defer, conflicts, suppressed, truncated }
- decisionHash(log, binding) -> "sha256:..."
- toAudit(log, { full = false } = {}) -> { schemaVersion, summary, hash, decisions? }

decision 形状：
{
  pass: string, kind: string,
  nodeType: string, start: number|null, end: number|null,
  ordinal: number, path?: string,
  verdict: "accept" | "reject" | "defer",
  check: string, code: string|null,
  evidenceHash?: string, evidence?: object,
  scope?: object
}

规则：
1. anchorId 由 { pass, kind, nodeType, start, end, ordinal, path } 的 canonical JSON 哈希得到；
   位置缺失时必须使用调用方传入的稳定 path 字符串。
2. 同一 anchorId 重复记录：相同 verdict 忽略；冲突时 reject > defer > accept，并累加 conflicts。
3. counts 始终基于内存中的完整日志；entries 超过 MAX_DECISIONS 只截断序列化，
   suppressed 只影响输出，不影响聚合。
4. toAudit 输出按 anchorId 字典序排序；full=false 时不输出 decisions。
5. decisionHash 必须绑定调用方传入的 binding（rebuild 用 inputHash/sourceType；
   restore 再加 outputHash/configHash/environmentHash）。
6. stats.js 只增加 decisions: createDecisionLog() 和 recordDecision(stats, decision) 转发；
   不改变现有字段与 snapshotStats 输出。

测试：
- 同输入 3 次 anchorId/hash 完全一致
- dedupe 与冲突 fail-closed
- 超预算后 counts 不丢、serialized 截断
- 排序稳定

验收：pnpm vitest run packages/verification/src/restore/adjudication-decisions.test.ts 全绿；
pnpm vitest run packages/verification/src/restore 不回归。
```

### A1 — 观测盲区调研（只读 + 一份文档）

```text
任务：列出封闭运行时验证器的观测盲区，并判断哪些会阻塞 Phase 2/3。
只改：docs/observation-gaps.md（新建）
不要改代码。

读：docs/restore-spec.md §R3/R4、packages/engine/src（closed/snapshot/describe/equivalence）、
packages/restore/src/verified-reduction.ts 的 UNOBSERVABLE_SENSITIVE_KINDS。

产出表格：盲区 | 为什么重要（间接调用/class/TS helper/async）| 能否补观测 | 若不能，需要什么静态守卫。
重点：函数/闭包内容、accessor 返回值、环境对象内部非枚举状态、prototype/构造器身份、
函数 name/length、symbol 身份、环境内部状态（数组空洞已由 P2-D 观测，不再列为盲区）。

验收：文档里的每条盲区都能指到具体源码/规格行；给出 Phase 2/3 的阻断结论。
```

### A2 — 间接跳转/调用调研（只读 + 一份文档）

```text
任务：给出 inline 间接跳转/间接调用的精确落点和解析器接口。
只改：docs/indirect-jump-call-plan.md（新建）
不要改代码。

读：packages/restore/src/transformer/control-flow、inline/、reference/、
packages/verification/src/reconstruction/generator.ts、oracle.js、certificate.js。

产出：
1. 现有 dispatcher / table / inline 能力清单（文件 + 函数 + 当前守卫）。
2. 建议新增的 resolver 接口（输入/输出/失败原因）。
3. 接受与拒绝的守卫清单（多到达定义、可变绑定、getter/Proxy、call/apply/bind、
   this 敏感、函数身份逃逸、递归/体积预算）。
4. 需要新增的成对语料 case 名称与预期 canonical 形。
5. 与 Phase 1 decision 记录的接入点。

验收：每个建议都指到具体文件:行；明确哪些能力可以复用、哪些必须新写。
```

### A3 — 重构封闭范围调研（只读 + 一份文档）

```text
任务：把用户列的 9 项重构能力逐项判定「封闭可验证 / 受限 / 排除」。
只改：docs/reconstruction-closed-scope.md（新建）
不要改代码。

读：docs/restore-spec.md、docs/reconstruction-inverse-problem.md、
packages/restore/src/model/contract.ts、packages/restore/src/rebuild.ts、packages/engine/src、
packages/verification/src/reconstruction/。

产出表：能力 | 结论 | 关键约束 | 验证 oracle | 需要的新 pass 目录 | 依赖的契约/观测改动。
必须明确：
- ESM 输出在 quickjs 不可执行 -> modern bundler 只保留 CJS/IIFE 子集；
- programBindings 契约会阻止 bundler unpacking 提升顶层绑定；
- JSX / source map 默认排除，只能做非语义证据 lane；
- class 只做窄子集，依赖 name/length/描述符守卫。

验收：每项都有「为什么不能/能」的源码依据；给出 Phase 3 的推荐顺序。
```

---

## 6. Wave 1：并行实现（8 个）

### B1 — pureStatements 裁决

```text
只改：packages/restore/src/transformer/statement/pure-statements.ts、packages/verification/src/restore/adjudication-pure-statements.test.ts（新建）
依赖：A0 的 recordDecision / stats.decisions。

要求：
- 每删除一条语句，在 remove() 之前用该语句的 span 记一条 accept；
  check: "effect-none"，code: null。
- 每个现有 refuse(...) 处记一条 reject，check 与 code 复用现有语义。
- directive 前缀保护导致整批保留时，记一条 reject（anchor 用列表首条语句）。
- 不改任何删除条件、顺序、统计字段。

验收：
- 新测试至少覆盖 1 个 accept + 1 个 reject + directive 保护；
- 现有引用该 pass 的测试全绿；
- 输出代码与改动前逐字节一致（用现有 fixture 对比）。
```

### B2 — deadBranches 裁决

```text
只改：packages/restore/src/transformer/statement/dead-branches.ts、packages/verification/src/restore/adjudication-dead-branches.test.ts（新建）
要求同上。
- 每个折叠的 IfStatement 记 accept（anchor = IfStatement 原始 span，check: "constant-test"）。
- 每个 refuse 记 reject（completion-value / declaration-branch / directive-branch / hoisted-binding-in-branch）。
- 不改 completion value 判定与折叠逻辑。
```

### B3 — deadBindings 裁决

```text
只改：packages/restore/src/transformer/declaration/dead-bindings.ts、packages/verification/src/restore/adjudication-dead-bindings.test.ts（新建）
要求同上。
- 每个被删除的函数声明 / declarator 记 accept（check: "single-reaching-definition" 或现有守卫名）。
- 每个 refuse 记 reject（program-scope / directive-promotion / class-declaration 等）。
- 注意：删除函数后可能连带删除其内部绑定；每条记录用各自的 span，不要只记外层。
- 不改 reachability 逻辑。
```

### B4 — scalarPropagation 裁决（最难，建议强模型）

```text
只改：packages/restore/src/transformer/expression/scalar-propagation.ts、packages/verification/src/restore/adjudication-scalar-propagation.test.ts（新建）
依赖：A0。

要求：
- 先完整读 runScalarPropagation；决策点有两类：
  1) 每个 committed replacement -> accept，check: "single-reaching-definition" / "op-facts"，
     evidenceHash 用候选的 fact 摘要，不要把 AST 节点塞进 decision。
  2) 每个现有 record(...) 的拒绝 -> reject，code 复用该 record 的 code。
- anchor 用被替换标识符的 span；同一标识符多次出现要有稳定 ordinal。
- 不改 candidate 选择、预算、astVersion、scalarSnapshot 的输出形状。
- 决策记录不能影响确定性与性能；超过预算时只截断输出，不丢 counts。

验收：
- 新测试覆盖 accept、各主要 reject 原因、预算耗尽；
- 现有 scalar / op-facts / clean 测试全绿；
- 输出逐字节不变。
```

### B5 — rebuild 聚合

```text
只改：packages/restore/src/rebuild.ts、packages/verification/src/restore/adjudication-rebuild.test.ts（新建）
依赖：A0；B1–B4 的 decisions 通过 stats 传入。

要求：
- normalizeOptions 增加 adjudication: "off" | "summary" | "full"，默认 "summary"。
- audit.adjudication = toAudit(stats.decisions, { full: settings.adjudication === "full" })，
  绑定 { inputHash, sourceType, resolvedSourceType, stopReason, converged }。
- full 模式才输出 decisions 数组；summary 始终输出。
- 不改 status/rejection/finalCode 的现有逻辑；裁决汇总是镜像，不是新的放行条件。
- 加一条一致性测试：区分「pass 级拒绝」（局部不执行该变换，整体 status 仍可为 verified）与「候选级拒绝」（status 为 reverted/unverified）；`summary.reject > 0` 不表示整个候选失败。

验收：
- 新测试覆盖 off/summary/full、hash 确定性、与现有 rejection 一致；
- packages/verification/src/rebuild、packages/verification/src/restore/clean.test.ts 全绿。
```

### B6 — restore 编排 + fuzz 裁决

```text
只改：packages/restore/src/restore.ts、packages/restore/src/model/adjudication.ts、packages/verification/src/restore/adjudication-restore.test.ts（新建）
依赖：A0、B5 的 audit 形状。

要求：
- 保留 trustedCounterexamples / fuzzRejection 导出（现有测试依赖）。
- 新增 fuzzDecision(fuzz) -> decision | null：verdict "reject"、check "fuzz-differential"、
  code "behavior-mismatch"，evidenceHash 绑定首个反例摘要。
- restoreProgram 把 rebuild 的 decisions、fuzz decision、reduction decisions 合并，
  在 audit.adjudication 输出 summary/full（沿用 options.adjudication）。
- decideStatus 的现有结果保持不变：rebuild 拒绝优先；behaviorVerified + fuzzConflict 仍回退。
- decisionHash 绑定 inputHash/outputHash/configHash/environmentHash。

验收：
- packages/verification/src/restore/adjudication.test.ts（现有 fuzz 测试）不改也全绿；
- 新测试覆盖 rebuild reject、fuzz reject、全 accept 三条路径；
- 现有 clean/equivalence 测试全绿。
```

### B7 — verified reduction 裁决

```text
只改：packages/restore/src/verified-reduction.ts、packages/verification/src/restore/adjudication-reduction.test.ts（新建）
依赖：A0；B6 负责把 decisionLog 传进来。

要求：
- reduceVerified 接受可选的 options.decisions（A0 的 log），每个候选尝试记一条：
  accepted -> accept，check "equivalence"，evidenceHash 用 equivalence.evidenceHash；
  rejected -> reject，code 用 different/unstable/inconclusive/error/observable-write。
- UNOBSERVABLE_SENSITIVE_KINDS 的拒绝记 reject，check "observable-write"。
- 不改候选生成、预算、接受规则、返回的 code。
- 若 log 未传入，行为完全不变（向后兼容）。

验收：现有 clean/reduction 测试全绿；新测试覆盖 accept/reject/无 log 三条路径。
```

### B8 — CLI `--decisions`

```text
只改：packages/cj/src/cli/options.ts、packages/cj/src/cli.ts、docs/cli.md、packages/verification/src/cli/options.test.ts、packages/verification/src/cli/cli.test.ts
依赖：B5 的 adjudication 选项语义。

要求：
- 按现有 optionSpec 模式新增 --decisions，category "evidence"，
  modes ["rebuild","restore","clean"]，映射到 adjudication: "full"。
- 帮助文本说明：输出每条裁决记录；默认只输出 summary。
- 不改现有 --fuzz / --runtime-trace 的行为与校验。
- 若 CLI 使用归一化 state，确保 decisions 字段进入 state.evidence。

验收：pnpm vitest run packages/verification/src/cli 全绿；`pnpm build && node packages/cj/dist/cli.js --help` 能看到新选项。
```

---

## 7. Wave 2：集成与验收

### C1 — 集成 + 全量验证（唯一允许跑全量）

```text
任务：合并 B1–B8，解决接口冲突，跑全量门禁。
允许改：任何代码/测试（仅限修复集成问题）；不改 docs/ontology。
禁止：新增功能、改验收口径、更新基线（除非有实测依据并在报告中说明）。

执行：
1. pnpm test
2. pnpm vv
3. pnpm vitest run packages/verification/src/restore packages/verification/src/rebuild packages/verification/src/cli
4. 三次运行同一 fixture，比较 decisionHash 一致
5. 对比改动前后的输出/status/rejection（用现有 fixture 或临时脚本）

验收：全绿；无输出行为变化；decisionHash 稳定；loc-budget 只按实测调整。
```

**C1 已知集成项（B2 / B8 报告）**：

- B1–B4 的 `check` / `code` 约定必须统一。当前：B1 用 `check = refuse.category`（如 meta/control）、`code = refusal code`；B2 用 `check = code = refusal code`；B3 用 `check = refusal code`、`code = category`。建议统一为 `check = 守卫族`（如 dynamic-scope / directive-prologue / completion-value / hoisting）、`code = 具体拒绝码`。
- B7 的 `pass: "verifiedReduction"` 命名与 B1–B6 统一。
- B7 的 no-change `defer` 已用独立 `kind: "no-change"` 隔离，C1 只需验证 anchor 不相交。
- B7 的 `staticRefused` 是事件计数、decision 是 anchor 去重计数，两者的差异要文档化，不要强行对齐。
- 校验没有代码把 `summary.reject > 0` 当作全局失败；B5 已按局部拒绝语义修正测试，C1/C3 确认文档与断言一致。
- 固定点跨轮 span 变化可能导致同一逻辑节点重复 anchor；决定是去重还是文档化。
- 把 `--decisions` 的 normalized-state → 库选项映射从 `packages/cj/src/cli.ts` 移到 `packages/cj/src/cli/adapters.ts`（若与现有模式一致）。
- B6 已定义 `resolveDecisionLog` 并跑通 `--restore` smoke；C1 复跑 `--restore` / `--clean`，并确认顶层 `audit.adjudication` 是合并后的最终结果、rebuild 自己的聚合在 `audit.rebuild.adjudication`。
- 新增测试是否需加入 `packages/verification/src/vv/test-lanes/suite-groups.ts`，由 C1/C2 确认。
- C2 文档已把 adjudication 断言写入 `validate/restore`；C1 需在 `packages/verification/src/vv/validate/restore.ts`（及 rebuild lane）落地 summary/full、hash、局部 reject、determinism 断言。
- 裁决 `adjudication: "off"` 的顶层语义：当前 `restoreProgram` 仍调用 `toAudit`；决定“顶层也省略”还是“只抑制嵌套”，并保持 R4.1 / CLI 文档一致。
- 统一 `evidenceHash` 格式（fuzz 用 `sha256:<hex>`，reduction 用原始 `equivalence.evidenceHash`）。
- 在 `restoreProgram` JSDoc 增加 `adjudication` 选项。
- A2 已修复 `docs/indirect-jump-call-plan.md` 的 8 个 `broken-doc-link`；C1 复跑 `detect` 确认 13/13。

### C2 — 文档 / 本体（可与 C1 并行）

```text
只改：docs/restore-spec.md、docs/verification-validation.md、docs/cli.md、CHANGELOG.md、ontology/facts/cj-facts.ttl
不要改代码。

要求：
- restore-spec R4 增加 adjudication 证据格式与 fail-closed 聚合规则；
- verification-validation 增加 validate/restore 的裁决断言；
- CHANGELOG Unreleased 增加本批次条目；
- ontology 增加 decision/adjudication 组件与守卫事实，带 source evidence；
  按 AGENTS.md 检查 INV 计数与 loc-budget 是否需要同步。
- 按 ontology/README.md 的校验方式跑验证。
```

### C3 — 对抗式 review（只读）

```text
只读 review 当前 diff，不改代码。
重点：
1. 裁决记录是否可能静默放行（reject/defer 聚合是否正确）。
2. anchorId 在固定点多轮 / 同位置多次变换下是否稳定。
3. 超预算截断是否只影响输出、不影响 counts。
4. 是否改变了任何现有输出/status/rejection。
5. 证据是否绑定 inputHash/configHash/environmentHash。
6. 每条现有守卫是否有 accept + refusal 测试。
输出：按严重度排序的 findings，附文件:行与复现输入。
```

### C4 — 验收报告

```text
只改：docs/acceptance-adjudication.md（新建）
执行并记录：
- pnpm test / pnpm vv / 定向测试
- 三次 decisionHash 一致
- --decisions full 输出样例
- 接受/拒绝用例矩阵
- 与改动前的行为对比
结论：ACCEPTED / REJECTED，附未决风险。
```

---

## 8. Phase 2：inline 间接跳转 / 间接调用

**Gate G1**：Phase 1 C4 ACCEPTED 后才启动。

| ID | 任务 | 独占文件 | 依赖 | 并行 |
| --- | --- | --- | --- | --- |
| P2-A | 间接 callee 解析器 | `packages/restore/src/transformer/inline/indirect-callee.ts`（新建）+ test | A1/A2 | 与 P2-B/C/D 并行 |
| P2-B | 间接跳转解析器 | `packages/restore/src/transformer/control-flow/indirect-jump.ts`（新建）+ test | A1/A2 | 同上 |
| P2-C | 语料 harness 扩展 | `packages/verification/src/reconstruction/generator.ts`、`reconstruction.test.ts`、`packages/verification/src/reconstruction/cases/index.ts`（新建） | 无 | 同上 |
| P2-D | 观测扩展（数组空洞，已完成） | `packages/engine/src` 观测 + tests | A1 | 同上 |
| P2-E | 间接调用接入 | `inline/` 现有文件（除新 resolver）+ test | P2-A/C | P2-A/C 后 |
| P2-F | 间接跳转接入 | `control-flow/` 现有文件（除新 resolver）+ test | P2-B/C | P2-B/C 后 |
| P2-G | 集成 + review | 集成修复 + 报告 | P2-E/F | 最后 |

**A2 实现要点（`docs/indirect-jump-call-plan.md`）**：

- resolver 接口采用 `createIndirectFacts` / `resolveIndirectCallee` / `resolveIndirectJump`，输出 `{ ok, targetPath, evidence, reason }`。
- **函数池不能复用 `analyzeSafeLiteralTable`**：`isSafeTableReference` 会把 `T.f(...)` 判为不安全；必须复用 `isReadOnlyPool`（`resolve-function.js:249-299`）。跳转表（原始值）才可复用 `analyzeSafeLiteralTable`。
- 现有 `resolvePoolMethod` 只支持 ObjectExpression，不支持数组表 / 工厂表 / 别名表；`getConstantArgumentNodes` 已预留 `getAnalysis` 参数，但 `function-inlining.js:274` 未接入。
- dispatcher 的拒绝点只返回 `null`，没有原因；建议新增 `*Detailed` wrapper，不改 `analyzeDispatcher` / `analyzeArrayDispatcher` 的现有签名与测试。
- 聚合必须直接读 `stats.decisions`；`snapshotStats()` 故意不输出 decisions。
- 函数 `name` / `length` / identity 按 A1 结论是**部分观测**；相关守卫必须 fail-closed。
- Phase 2 初期限制在单一 `return` / call-through；多语句内联不在本接口范围。
- 所有语料必须是 script；ESM 会走 `module-source-not-executable` 回退。
- 接受/拒绝守卫共 C1–C15（callee）与 J1–J13（jump），详见 A2 文档。

**P2-A brief 要点**：输入 NodePath + facts，输出 `{ ok, targetPath, evidence, reason }`；拒绝原因枚举：`multiple-reaching-definitions`、`mutable-binding`、`getter-or-proxy`、`call-apply-bind`、`this-sensitive`、`identity-escape`、`budget`。不改调用方。

**P2-B brief 要点**：解析 `state = table[state]` / `while(true) switch(state)`；只接受唯一常量表、无副作用键读取、无动态写；输出直接控制流候选。

**P2-C brief 要点**：新增 `generateIndirectCallCase` / `generateIndirectJumpCase`，并建立 `packages/verification/src/reconstruction/cases/` 自动发现约定，后续能力各自提交 case 模块，避免都改 `generator.js`。

**P2-E/F 验收**：每个解析点有 decision；接受 + 拒绝测试；closed-runtime `equivalent`；残留计数下降；现有 dispatcher/inline 测试全绿。

**A1 结论**：Phase 2 无硬阻塞，P2-A/B/C 可立即做；**数组空洞观测已由 P2-D 落地**（guest `arrayNode` 用 `i in value`，宿主解码与 `describeObservable` 保留 `[hole]`），稀疏派发表从「只能拒绝」升级为「可证」。`this` / `arguments` / `new.target`、`call/apply/bind`、getter/Proxy、函数身份逃逸仍必须静态拒绝。

---

## 9. Phase 3：封闭可验证的重构子集

**Gate G2**：Phase 2 集成通过后启动。

| ID | 任务 | 独占文件/目录 | 依赖 | 并行 |
| --- | --- | --- | --- | --- |
| P3-A | 契约扩展 + 顶层绑定/全局属性策略 | `packages/restore/src/model/contract.ts` + test | A3 | 阻塞 bundler / TS helper |
| P3-B | 观测扩展（描述符/name/length） | `packages/engine/src` + test | A1 | 阻塞 class；数组空洞已由 P2-D 观测，不再阻塞 ES6 spread/解构 |
| P3-C | 语料自动发现 | `packages/verification/src/reconstruction/cases/` + harness | 无 | 阻塞所有能力 |
| P3-D | Webpack unpacking | `packages/restore/src/transformer/bundler/webpack.ts`（新建）+ test | P3-A/C | 与 E–I 并行 |
| P3-E | Browserify unpacking | `.../bundler/browserify.js`（新建）+ test | P3-A/C | 同上 |
| P3-F | ES6+ syntax recovery | `.../syntax/es6.js`（新建）+ test | P3-C | 同上 |
| P3-G | Async/await reconstruction | `.../async/await.js`（新建）+ test | P3-C | 同上 |
| P3-H | Class reconstruction（窄） | `.../class/class.js`（新建）+ test | P3-B/C | 同上 |
| P3-I | TS helper recovery | `.../typescript/helpers.js`（新建）+ test | P3-A/C；顶层 helper 需先裁决观测豁免 | 同上 |
| P3-J | 接线 + 文档 + 全量 | `rebuild.js` 注册、CLI、docs、ontology | D–I | 最后 |
| P3-K | review + 验收 | 报告 | J | 最后 |

**P3-A 必须同时裁决顶层绑定策略**：仅扩展 `programBindings` 不够；顶层 `var` / function 的删除或提升会改变全局可枚举属性，O1 仍会判 `different`。默认选择是**不产生全局属性差异**（保留 wrapper 或使用块级 `let` / `const`），而不是放宽观测。TS helper 的顶层 helper 默认保留；只恢复函数/IIFE 作用域内的 helper。

**共同验收口径**：

- 输出仍是可执行 **script**；一旦变成 ESM 或需要宿主 `require`，验证会 `module-source-not-executable`，fail-closed 回退。
- 每个 capability 只新增目录/文件；注册与契约改动由 J 统一做，避免 `rebuild.js` 冲突。
- 每项必须有：accept 用例、refuse 用例、closed-runtime `equivalent`、decision 记录、fail-closed 回退测试。
- 不得用 `limitations` 代替门禁；每个盲区必须有静态守卫或 decision reject。
- bundler / TS helper 不得新增或删除顶层 `var` / function 全局属性；需要豁免时先完成裁决。
- reduction 接入前补齐 `UNOBSERVABLE_SENSITIVE_KINDS` 的缺失 kind。
- **不做**：JSX、source map、ESM 形态的 modern bundler；在文档中列为 future lane。

**推荐波次（A3）**：

```text
3.0  P3-A + P3-C（+按需 P3-B）  契约/语料公共前置
3.1  P3-F + P3-G               ES6+ 与 async，风险最低
3.2  P3-E → P3-D               Browserify 先验证模块图，Webpack 复用
3.3  P3-I                      TS helpers（顶层 helper 需先裁决）
3.4  P3-H                      Class（风险最高，最后做）
3.5  P3-J → P3-K               接线、文档、review、验收
```

---

## 10. 推荐启动顺序

```text
第 1 批（并行 4 个，读/写不冲突）：
  A0、A1、A2、A3

第 2 批（A0 完成后，建议先 4 个）：
  B1、B2、B3、B4

第 3 批（可与第 2 批后半并行，但建议等 B1–B4 合入后）：
  B5、B6、B7、B8

第 4 批：
  C1 + C2（并行）→ C3 → C4 → Gate G1

之后：
  Phase 2（P2-A/B/C/D 并行 → P2-E/F → P2-G）
  Phase 3（P3-A/B/C 并行 → P3-D..I 并行 → P3-J → P3-K）
```

**最大并行度**：Wave 1 理论 8 个；实际建议每批 4 个，避免一次 token burst 过大。A1–A3 是纯只读/文档，适合最先铺开。

---

## 11. 验收矩阵

| Gate | 检查 | 命令 / 方法 | 负责 |
| --- | --- | --- | --- |
| G0 | 裁决 schema、anchor、聚合、hash 单测全绿 | `pnpm vitest run packages/verification/src/restore/adjudication-decisions.test.ts` | A0 |
| G1 | 四个 pass 的 accept/refuse 决策测试 | 各自的 `adjudication-*.test.ts` | B1–B4 |
| G2 | rebuild 审计形状、off/summary/full | `pnpm vitest run packages/verification/src/rebuild packages/verification/src/restore/adjudication-rebuild.test.ts` | B5 |
| G3 | restore + fuzz + reduction 裁决 | `pnpm vitest run packages/verification/src/restore` | B6/B7 |
| G4 | CLI `--decisions` | `pnpm vitest run packages/verification/src/cli` + `pnpm build && node packages/cj/dist/cli.js --help` | B8 |
| G5 | 全量测试 | `pnpm test` | C1 |
| G6 | V&V 六阶段 | `pnpm vv` | C1 |
| G7 | 行为零变化 | 改动前后 fixture 输出/status/rejection 对比 | C1/C3 |
| G8 | 确定性 | 同一 fixture 三次运行，decisionHash 一致 | C1/C4 |
| G9 | 文档与本体 | 按 `ontology/README.md` 校验 | C2 |
| G10 | 对抗式 review 无高危问题 | C3 findings 清零或记录豁免 | C3 |
| G11 | 验收报告 | `docs/acceptance-adjudication.md` | C4 |

---

## 12. 风险与回滚

| 风险 | 缓解 |
| --- | --- |
| 接口漂移 | A0 冻结 schema；所有 brief 引用同一份接口；B 任务发现不一致必须停下 |
| anchor 不稳定 | span + ordinal + 稳定 path；三次运行同 hash 测试 |
| 预算截断掩盖 reject | 聚合用内存完整 log；只截断序列化输出 |
| `stats.js` 冲突 | A0 唯一 owner；B1–B4 只调用 helper |
| 行为变化 | B1–B7 禁止改控制流；C1 做改动前后输出对比；C3 专门查 |
| 顶层 `var`/function 删除/提升改变全局可枚举属性 | 默认保留 wrapper / 块级 `let`/`const`；需要观测豁免时单独裁决，不放宽 `equivalent` |
| `limitations` 不是门禁 | 每个盲区必须落成静态守卫或 decision reject，不能只写 limitations |
| `reject` 语义混淆（局部拒绝 vs 全局回退） | 文档明确 reject = 该变换被拒绝；全局状态只由 status/rejection 决定；测试分别覆盖 |
| reduction 静态守卫覆盖不全 | Phase 2/3 接入前审计 `UNOBSERVABLE_SENSITIVE_KINDS`，补齐缺失 kind |
| 函数 `name`/`length` 部分观测 | 守卫仍需保守；不要把「未观测」当绝对 |
| `pnpm vv` 并发写 `.vv/reports` | 只有 C1 跑全量 vv |
| 基线漂移 | 只有 C1 能改 loc-budget 基线，且需实测说明 |
| worktree 沙箱失败 | 退回主工作区 + 严格文件所有权；或让用户先手动建 worktree |
| 过度并行 | 按 4 个一批启动；A1–A3 与 A0 同批最安全 |

---

## 13. 参考

- [AGENTS.md](../AGENTS.md) — 仓库级变更约束
- [restore-spec](restore-spec.md) — 封闭运行时与等价验证规格
- [observation-gaps](observation-gaps.md) — A1 观测盲区与 Phase 2/3 阻断结论
- [indirect-jump-call-plan](indirect-jump-call-plan.md) — A2 resolver 接口、C1–C15 / J1–J13 守卫与语料
- [reconstruction-closed-scope](reconstruction-closed-scope.md) — A3 逐能力范围判定与 Phase 3 波次
- [verification-validation](verification-validation.md) — V&V 六阶段与证据链
- [reconstruction-inverse-problem](reconstruction-inverse-problem.md) — 成对语料与证明规范形
- [ontology/README.md](../ontology/README.md) — 本体事实与证据校验
- `packages/restore/src/model/adjudication.ts` — 现有 fuzz 裁决入口
- `packages/restore/src/model/contract.ts` — 结构契约（directives / moduleLinkage / programBindings）
- `packages/restore/src/restore.ts` — 封闭运行时编排与 fail-closed 回退
