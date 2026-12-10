# cj 技术选型决策

- 状态：**Accepted**
- 日期：2026-12-10
- 适用面：`packages/` 的编译器、分析器、运行时与发布门面；`packages/verification/src/vv/` 的验收链；`ontology/` 的事实模型
- 不改变：公共库 API、CLI 默认模式、`quickjs` 默认运行时、`clean` 的 fail-closed 语义

## 0. 结论

cj 不应进行“把技术栈换成更流行实现”的重写。当前技术栈已经围绕一个更重要的产品约束形成闭环：

> cj 是**携带证据的源码到源码编译器**，不是只追求改写速度的去混淆器。

因此本轮选型的结论是：

1. **采用** TypeScript（strict）作为主开发语言和 pnpm monorepo 的构建契约；新代码必须是 TypeScript。全部 Babel pass 已按领域边界迁为 strict TypeScript，构建关闭 `allowJs`；禁止用 `any` 或 `@ts-ignore` 伪造完成。
2. **保留** Babel 8 作为规范前端和变换 AST；不把 SWC / Oxc 替换提前到未证明的收益之前。
3. **保留** CJIR v2 作为只读分析 IR；不引入 MLIR 运行时，也不在 IR 上提前承载变换。
4. **保留** `quickjs-wasi` 作为不可信样本的默认运行时；`vm` 只允许用于可信差分，不构成安全边界。
5. **保留** z3 作为小范围形式定律检查器；不把有限求解当作完整程序等价证明。
6. **保留** Vitest、fast-check、六阶段 V&V、SHACL / SPARQL 和本体事实；这些是项目的差异化能力，不是可被普通 CI 配置替代的附属品。
7. **不选择**一次性重写运行时语义、浏览器默认 oracle、MLIR 运行时、微服务化或为了降低实现成本而放宽 fail-closed 的替代方案。包边界和构建链已完成；`packages/*/src` 已全部迁为 strict TypeScript（341 个 `.ts`、0 个 `.js`，约 117K 行）。测试与 V&V harness 作为私有 workspace 包 `@cj/verification` 同样迁移为 strict TypeScript，并由根 `tsc -b` 的 project references 检查；`scripts/` 与独立实验探针保留可直接由 Node 执行的 JavaScript。

上一轮把“没有 build 步骤”当成了语言结论，这是把**当前交付约束**误当成**长期开发语言选择**。重新评估后，TypeScript 现在是这些设施的主开发语言；JavaScript 只保留为 guest 代码、生成代码、独立实验探针（`packages/verification/src/agent-text/probes.mjs`）与构建工具层。

本文中的文件数与行数是 2026-12-10 迁移时的快照，不是持续更新的计数。

## 1. Reframe：先把“选型对象”换对

如果问题被表述为“cj 应该用 Babel 还是 SWC / Oxc”“应该用 JavaScript 还是 TypeScript”“应该用 QuickJS 还是浏览器”，答案很容易被单项性能或生态偏好带偏。cj 的真实选型对象是以下五个必须互相闭合的契约：

| 契约 | 必须回答的问题 | 当前所有者 |
| --- | --- | --- |
| 前端契约 | 能否保留作用域、绑定身份、注释、原始字面量、括号与 directive？ | `packages/core/src/utils/babel.ts`、`packages/restore/src/transformer` |
| 变换契约 | 候选何时可以改写？拒绝时调用方收到什么？ | `packages/restore/src/model/contract.ts`、`packages/restore/src/rebuild.ts`、各 pass 的 guard |
| 分析契约 | 近似分析如何表达 `proven` / `unknown` / `contradicted`、预算和截断？ | `packages/analysis/src`、CJIR v2 |
| 运行契约 | 不可信代码在哪个堆中执行？何时超时、截断或无法证明？ | `packages/engine/src`、`packages/restore/src/restore.ts` |
| 证据契约 | 哪份配置、语料、运行时和源码指纹支持“已验证”？ | `packages/verification/src/vv/`、`docs/verification-validation.md`、`ontology/` |

这五个契约不是可互相抵消的加权项。cj 的排序是**语义正确性与证据完整性优先，安全隔离和确定性其次，可维护性再次，性能与生态最后**。一个更快的 parser 如果能改掉注释、作用域或异常语义，就没有资格成为默认前端；一个更真实的浏览器运行环境如果不可复现、无法设资源上限，就没有资格成为验收 oracle。

## 2. Redefine：哪些必须自建，哪些应当采购

### 2.1 自建边界

以下能力是 cj 的产品本体，必须由仓库自己拥有，不能依赖某个框架的“黑盒默认值”：

- 变换是否被接受的局部证明与拒绝原因；
- 效果、求值顺序、求值次数、完成值与绑定身份的安全约束；
- 固定点的收敛、振荡和轮次预算；
- 闭环境等价检查的观测面与不可证明边界；
- 六阶段 V&V 的证据绑定、哈希链和失败关闭逻辑；
- 本体事实与源码 / 测试 / 文档的对应关系。

### 2.2 采购边界

以下能力是成熟的基础设施，应采购并固定版本，把工程力气留给 cj 专有的证明逻辑：

| 技术 | 当前用途 | 选型判断 | 主要理由 |
| --- | --- | --- | --- |
| Node.js ESM | CLI、库入口、测试与宿主编排 | 保留 | 已有同步 Babel pass、异步 WASM 预计算和 V&V 工具链；不需要更换宿主 |
| TypeScript | strict 类型检查、project references、包边界、IR / API / 审计契约 | **主开发语言** | 在保留 Babel / QuickJS / Vitest 生态的前提下，把领域形状、审计字段和包依赖变成编译期可检查事实 |
| Babel 8 | JS / TS / JSX 解析、`NodePath` 作用域、AST 生成 | 保留 | 对注释、trivia、原始字面量和变换生态的覆盖最成熟；与现有 pass 和测试语料耦合真实 |
| `quickjs-wasi` | 不可信样本的隔离执行与闭环境重放 | 保留为默认 | 独立 WASM 堆、内存 / 栈 / 执行预算、确定性时钟；比 `vm` 更接近可证明的隔离边界 |
| Node `vm` | 可信差分与 V8 语义辅助观察 | 条件保留 | 不提供强隔离；不能作为 `restoreProgram()` / `clean` 的不可信样本运行时 |
| z3-solver | 小范围定律与反例证书 | 保留在测试线 | 适合有限整数模型和代数定律，不适合替代完整 JS 语义等价 |
| Vitest + fast-check | 单元、集成、性质和差分测试 | 保留 | 已是现有测试语料和 V&V lane 的执行基础 |
| pnpm | 依赖锁定与 workspace | 保留 | 有锁文件、版本固定和 Node 版本下限测试 |
| open-ontologies + SHACL / SPARQL | 语义模型校验与事实不变量 | 保留 | 能把架构事实变成机器可校验证据；CI 已固定版本与校验和 |

## 3. Redesign：目标结构不是“更多组件”，而是更窄的接口

```mermaid
flowchart LR
  S[输入源码] --> B[Babel parse / scope / generate]
  B --> T[守卫式 Babel pass 与固定点]
  T --> C[候选输出]
  B --> A[CJIR v2 只读分析投影]
  C --> Q[QuickJS 闭环境重放]
  S --> Q
  Q --> E[等价、审计与裁决证据]
  E --> V[六阶段 V&V]
  V --> O[SHACL / SPARQL 本体事实]
```

### 3.1 前端：Babel 是规范前端，但不是公共 ABI

Babel 的 AST 节点类型和插件生态是实现细节，不是 cj 的公共 API。当前正确的位置是：

- 在 `packages/core/src/utils/babel.ts` 统一 `configFile: false`、`babelrc: false` 和生成器入口，避免项目级 Babel 配置改变结果；
- 在 `packages/restore/src/transformer` 内消费 `NodePath`，把每个 pass 的 guard 写成可审计条件；
- 在 `packages/analysis/src` 内把 Babel AST 降低为 CJIR v2，并保留 trivia；
- 不将 Babel 节点直接暴露为库调用方的稳定契约。

这不是说要禁止所有直接 Babel import。parser、types 和 traverse 在内部实现中仍可使用；需要固定的是一个 transform / generate 入口，以及一层可复现的 AST 语义边界。

### 3.2 分析：CJIR v2 只读，先证明可逆再讨论变换

CJIR v2 的选择已经在 `docs/analysis-ir-design.md` 中被限定为：

- 与 Babel AST 近似一一对应；
- `generate(lift(lower(parse(src))))` 与仓库生成器输出逐字节一致；
- 表达式使用 SSA 结果，变量绑定使用稳定 binding key；
- Region 表示结构化控制流；
- 分析只写注解平面，不修改 AST；
- 变换仍由 Babel pass 完成。

因此，当前不采用“把变换搬到 IR”的激进路线。只有在以下条件同时满足后，才另立规格：

1. IR 已经作为数据流 / 绑定事实的稳定消费者；
2. IR 上的 lift / lower 对所有受支持语料保持字节级往返；
3. 每个 IR rewrite 都有接受与拒绝测试，并能生成可重放的等价证据；
4. 不引入 TableGen、Bazel、MLIR 运行时或第二套 op 方言。

### 3.3 运行时：安全边界和真实浏览器语义分开

运行时选型不是“谁更接近 Chrome”这一维：

| 运行时 | 适合 | 不适合 | 结论 |
| --- | --- | --- | --- |
| `quickjs-wasi` | 不可信代码、确定性重放、资源受限执行 | 读取真实 Canvas / WebGL / WebRTC，或把 shim 的“形状”当成真实平台 | 默认且唯一强隔离运行时 |
| Node `vm` | 可信样本的 V8 语义 / 速度差分 | 不可信样本的安全隔离 | 只做辅助观察 |
| 真实浏览器 | 已知平台行为的验收参考 | 默认 CI 门禁、不可复现的全量等价证明 | 可选外部 oracle，不替代闭环境证据 |

`docs/engine-verification.md` 已明确：浏览器不可区分性不是可由有限探针集证明的性质；shim 的平台 API 主要是形状实现。任何“用浏览器让证明更完整”的提案，必须先定义观测面、输入、超时、网络隔离和证据绑定，否则只会把不可复现性带入默认路径。

### 3.4 语言：TypeScript strict 是已落地的主开发语言

本次重构已经完成：

1. pnpm workspace 与五个包：`@cj/core`、`@cj/engine`、`@cj/analysis`、`@cj/restore`、`cj`；
2. TypeScript project references、`tsc -b` 构建、`.d.ts` / source map 产物和包级 `exports`；
3. 单向依赖边界：`cj → restore → {engine, analysis} → core`，并通过 oxlint 与本体/CV 门禁检查；
4. `check/types` 同时执行 `tsc -b` 和公共运行时契约，不再只记录“TypeScript 是否安装”；
5. `@cj/core` 的 Babel / 文件 / Scope / 固定点 / 预算边界，`@cj/engine` 的哈希 / 配置 / 环境 / sandbox / closed runtime / 等价 / 序列化 / 指纹链，`@cj/analysis` 的效果与调用解析边界，`@cj/restore` 的 decision / stats / adjudication，以及完整 `cj` CLI 均已迁为 strict TypeScript。
6. 全部 `packages/*/src` 已没有 JavaScript 源文件（341 个 `.ts`）：restore transformer / model / runtime 编排、analysis 深水区、engine guest shim 与发布入口 `packages/cj` 均已完成 strict TypeScript 迁移；测试与 V&V harness 作为 `@cj/verification` 的 246 个 TypeScript 模块（157 个测试文件）一并进入同一构建图。

迁移规则：

- **新文件必须是 `.ts`**；禁止新增无类型 JavaScript 文件、裸 `any`、`@ts-ignore` 或 `@ts-nocheck`。
- 构建关闭 `allowJs`；所有 workspace 包（包括 `packages/verification`）只接受 `.ts`。`scripts/` 是构建编排层，`packages/verification/src/agent-text/probes.mjs` 是独立实验探针，二者保留可直接执行的 JavaScript。
- QuickJS guest shim 与生成代码可以继续输出 JavaScript 字符串，但宿主侧构造、校验和证据逻辑必须是 TypeScript。
- `object` 不能代替领域模型；跨包边界需要可判别的联合类型、品牌类型或 `satisfies` 约束。
- 类型通过不能替代运行时差分、闭环境重放或语义证明。

**为什么测试集中在 `@cj/verification` 而不是逐包 colocate：**

- 测试验证的是跨包组合后的公共声明面：Vitest 运行时解析到 `src`，`tsc` 解析到各包 `dist` 的 `.d.ts`，因此测试与单个包的内部重构解耦。
- V&V harness、baseline 与证据链是仓库级资产；集中在一个私有 workspace 包内可以保证它们不成为发布包的运行时依赖。
- 该包只在根 workspace 中作为 devDependency 链接，不进入 `cj` 的发布产物。

**为什么不做“纯改名”迁移：**

- 迁移开始时仍有 53 个 legacy JS 源文件集中在 `packages/restore`；机械改名只会把 `any` 和错误断言藏进 TypeScript。
- 高状态密度模块（transformer pass、CJIR、抽象值、裁决、审计、QuickJS bridge）需要先建立领域类型，再迁移实现。
- 因此本轮按领域边界逐文件迁移，并在同一变更中保持构建、公共导出与运行时行为对等；迁移后 `packages/*/src` 为 341 个生产 TypeScript 模块（约 117K 行）、0 个 JavaScript 源文件，测试与 V&V 为 `packages/verification` 下 246 个 TypeScript 模块（157 个测试文件）；V&V 类型 lane 持续检查 `tsc -b` 与公共运行时契约。

**为什么不是 Rust：**

- Babel AST / `NodePath`、QuickJS 宿主桥接、shim 源码和 V&V 工具都在 JavaScript 生态中；Rust 化要么重写 parser / AST / 生成器，要么引入序列化和 FFI 边界，先破坏当前最宝贵的语义保真。
- Rust 的优势是性能和内存控制，但当前证据不足以证明语言切换的收益大于重写风险；只有在特定 CFG / 数据流 kernel 经基准证明是瓶颈时，才考虑局部 Rust。

**禁止的伪迁移：**

- 不把 `any` 从 JSDoc 原样搬到 TypeScript；
- 不用 `object` / `Record<string, any>` 代替具体联合类型；
- 不为了类型检查而改变 Babel AST 或 QuickJS 运行时行为；
- 不用 `ts-ignore` / `ts-nocheck` 换取绿色构建；
- 不在类型迁移中静默变更 V&V 基线或阈值。

### 3.5 为什么不直接换成 Rust

Rust 是本项目唯一值得认真考虑的“局部替代语言”，但不是主语言首选。它适合：

- 独立的、无 AST 对象身份要求的图算法；
- 可序列化的 CFG / CPG / 数据流 kernel；
- 能在固定输入上产生明显性能或内存收益，并且不改变证据语义的模块。

它不适合当前整体重写，因为：

- Babel 的 AST、scope、trivia 和 generator 行为是当前正确性的一部分；
- `quickjs-wasi` 宿主、shim 源码、Vitest 与 V&V 都在 JavaScript 中；
- 跨语言边界需要额外序列化、资源生命周期和安全验证；
- 当时约 103K 行源码的迁移成本远高于先解决类型和领域建模问题。

### 3.6 形式化与验证：z3 只证明它真正建模的东西

z3 适合当前的形式化 lane：固定点、整数边界、截断单调性和小范围定律。它不应被包装成“完整去混淆正确性”的证明，因为真实 JS 语义包含原型、异常、Proxy、宿主 shim、异步调度和浏览器平台行为，远超现有有限模型。

保留现有分工：

- z3：证明小范围抽象模型与反例；
- fast-check：性质测试与边界生成；
- Vitest：具体行为和回归；
- `quickjs-wasi`：闭环境差分与重放；
- V&V：把上述证据绑定到配置、语料和源码指纹；
- 本体：把架构事实和证据入口转为可查询、可校验的事实。

## 4. Refine：按阶段落地，先减少不确定性

### 4.1 P0：稳定已落地的 TypeScript monorepo

- 保持 Babel、QuickJS-WASI、CJIR v2、Vitest、z3 和 V&V 的现有默认；类型迁移不得顺带切换前端或运行时。
- `pnpm build` / `pnpm typecheck` 是唯一构建与静态类型入口；发布、CLI、V&V 和 `check/types` 共用 `tsc -b`。
- 包只通过 `package.json` 的 `exports` 与 `@cj/*` 子路径相互引用；禁止跨包相对路径和反向依赖。
- 所有依赖升级走锁文件和 CI；QuickJS、Babel、open-ontologies 等安全 / 证据相关工具保留固定版本和校验和。
- 每次 architecture、pass、analysis、API、engine 或 V&V 改动，都在同一变更中更新本体事实和源码证据。
- 新 guard 同时提供接受与拒绝用例；阈值或基线变化必须解释测量原因。

### 4.2 P1：只改边界，先获得可测收益

优先做不会改变选型的改进：

- 减少同一轮中重复的 AST 遍历和重复分析；固定点仍以“上一轮输出 === 本轮输出”为终止语义；
- 把分析结果、审计报告和 V&V 证据的 schema / JSDoc 固定下来；
- 对 parser / generator / analysis 分别建立成本记录，避免把优化建立在主观判断上；
- 为运行时补充可选的外部 oracle lane，但默认仍是 `quickjs-wasi`；
- `packages/*/src` 的 strict TypeScript 迁移已完成；后续改动以领域边界为单位维护类型，而不是按目录机械改名。
- 在 V&V 中增加类型检查证据；类型检查通过不能替代运行时差分、闭环境重放或语义证明。

### 4.3 P2：替代方案的进入条件

| 提案 | 当前决定 | 可以重新评估的条件 |
| --- | --- | --- |
| SWC / Oxc 替换 Babel 作为前端 | 拒绝提前替换 | 已有全量语料的解析、注释 / trivia、作用域、生成字节和运行时行为对等；成本收益在固定协议下可重复；不降低 pass 可审计性 |
| 无类型地一次性把 legacy `.js` 改名为 `.ts` | 拒绝伪迁移 | 只在领域类型、构建产物、公共导出和运行时差分保持对等时迁移；严禁 `ts-ignore` / `ts-nocheck` |
| Rust 重写整个 parser / analyzer / transformer | 拒绝 | Babel AST / QuickJS / V&V 互操作成本被证明低于收益，且全量语义差分通过；否则只允许独立 kernel 试点 |
| MLIR / 原生扩展作为分析或变换运行时 | 拒绝 | 明确需要跨语言、跨进程或更大规模分析的不可替代收益，并通过构建、发布、安全和证据链评审 |
| `vm` 作为默认 / 不可信运行时 | 拒绝 | 不提供安全边界证明时不得进入默认路径；仅可信差分可保留 |
| 真实浏览器作为默认等价 oracle | 拒绝 | 具备确定性、隔离、资源上限、输入固定与证据绑定；否则只能做可选参考 |
| 服务化 / 微服务 / Web UI 进入核心仓 | 拒绝 | 有独立产品边界和部署契约；不得把核心编译器变成网络依赖 |

### 4.4 变更验收

任何改变技术选型的提案至少需要：

```bash
pnpm test
pnpm test:rebuild
pnpm test:restore
pnpm engine:verify
pnpm vv
```

并按变更面增加：

- 新 pass / guard：接受与拒绝样例、固定点、差分和审计字段；
- 分析 / API：报告契约、未知与截断、预算耗尽、公共导出兼容；
- 运行时 / 观测：受影响证明义务、重放确定性、资源截断和不可证明边界；
- 选型或基线：说明基线 / 阈值变化的测量协议，不得静默放宽。

## 5. 证据索引

- `package.json`、`pnpm-workspace.yaml`、`tsconfig.json`、`tsconfig.base.json`：workspace、project references、Node / pnpm 与 strict 构建策略。
- `packages/core/src/utils/babel.ts`：Babel transform / generate 的统一入口。
- `packages/restore/src/transformer`：守卫式 Babel pass 的唯一实现边界。
- `packages/analysis/src/ir-core.ts`、`packages/analysis/src/ir-ops.ts`、`packages/analysis/src/ir-lower.ts`、`packages/analysis/src/ir-lift.ts`、`docs/analysis-ir-design.md`：CJIR v2 的模型、覆盖和往返约束。
- `packages/engine/src/runtime/index.ts`、`packages/engine/src/runtime/limits.ts`：运行时注册表、默认运行时和资源预算。
- `packages/restore/src/restore.ts`、`docs/engine-verification.md`：闭环境等价与运行时的证明义务。
- `packages/verification/src/vv/config.ts`、`docs/verification-validation.md`：六阶段 V&V、lane、证据与阈值。
- `.github/actions/setup-environment/action.yml`：Node、pnpm 与 open-ontologies 的 CI 固定方式。
- `oxlint.config.ts`：CLI、engine、insights、transformer 的导入边界。
- `packages/verification/src/vv/checks/types.ts`：执行 `tsc -b` 并补充公共 API / 配置的运行时类型契约。
- `README.md#架构与工程实践`：所有权边界和变更审查流程。

## 6. 明确不保证

- 不保证对所有真实浏览器检测脚本不可区分；
- 不保证 `vm` 对不可信样本提供安全隔离；
- 不保证 shim 的 Canvas、WebGL、WebRTC、媒体或 `Intl` 形状具备真实平台语义；
- 不保证 z3 能证明完整 JS 程序的等价性；
- 不保证 CJIR v2 当前可以直接承担变换 pass；
- 不保证任何替代技术仅凭生态热度或单项 benchmark 就能进入默认路径。
