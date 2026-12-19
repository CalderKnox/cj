# 语义可靠性与验证改进验收记录

**本轮 12 个工作包均已实现并通过全量门禁；P0 反例、句柄归属、拒绝归因与工作树类型歧义各有可重复的正反回归。**

```text
结论：12 个工作包全部实现并通过全量门禁（历史验收快照）
│
├── P0 正确性    WP01 方法简写身份、WP02 VM 句柄归属、WP03 QuickJS 拒绝归因、WP04 工作树摘要文件类型
├── P1 分析与门禁 WP05 约束收集完整性、WP06 CLI 写入完成协议、WP07 双验证器路径、WP08 默认模式一致性、WP09 基线理由检查
├── P2 回归与集成 WP10 语义性质测试、WP11 测试清单与定向变异、WP12 集成验收
└── 证据        6/6 定向变异命中预期断言；241 文件 / 4798 测试；pnpm vv 六阶段 ACCEPTED（16/16 criteria）
```

> 本记录对应 [改进计划](improvement-plan.md) 的审查基准 `06aa96deec6aca3a0f0dbc6dcd2129a3af2653f2` 与积分支交付。结果数字是本次运行的证据；后续修改请以 `.vv/reports/` 与源码测试为准。

## 1. 环境与证据身份

| 项目 | 值 |
| --- | --- |
| 审查基准 | `06aa96deec6aca3a0f0dbc6dcd2129a3af2653f2` |
| 代码集成提交 | `08e3db4`（验收记录在后续文档提交加入；最终 HEAD 重跑相同门禁） |
| 全量 V&V 证据 | `.vv/reports/2026-12-18T06-18-12-141Z/`（ACCEPTED，6/6 阶段） |
| Node / pnpm | v24.24.0 / 12.26.0 |
| 本地 Open Ontologies | 2.0.1（CI 工作流仍按现有固定版本安装） |
| 运行平台 | darwin / arm64 |
| 测试清单 | 241 个测试文件、4798 个测试；逐文件下限 241 条，总下限 4458 |

执行的工作包采用独立 Git worktree 与分支并行交付，随后按 WP07 优先顺序集成到集成分支；每个工作包均附带源码、文档、本体事实与正反测试。

## 2. 工作包汇总

| 工作包 | 最小反例 / 根因 | 实现与正反证据 | 验收结果与残余限制 |
| --- | --- | --- | --- |
| WP01 方法简写身份安全 | 对象已有静态键直接写入或 `this.x = function () {}` 后，方法简写把 `m` 变成无 `prototype` 方法；`f()` 由 `true` 变 `false` | `shorthand-properties.ts` 仅放行可静态证明的不可调用原始值写入；拒绝函数、别名（含 Annex B 块函数提升）、条件结果、未知值与 getter 可调用返回；`es6-syntax.test.ts` 覆盖 pass、默认 `restoreProgram`、封闭运行时差分、`this` 变体与幂等 | 157 项测试通过；旧实现失败 14 项新回归。保留保守拒绝：非原始对象/数组、非 `const` 别名与非原始 getter 返回会拒绝 |
| WP02 VM 句柄实例归属 | A 实例捕获的函数交给 B 实例调用时 VM 返回 `ok:true`，QuickJS 返回 `false` | 每个 VM / QuickJS 会话持有私有 `WeakSet`，仅在捕获成功且全局删除验证后登记；调用前校验存活与归属，失败返回 `ok:false, truncated:true` 且不执行目标；共享两后端契约测试 | 42 项相关测试通过；同后端异实例、跨后端、伪造句柄（含 getter/Proxy 陷阱）、已销毁来源/调用方与副作用计数不变均覆盖；VM 仍为弱隔离非安全边界 |
| WP03 QuickJS Promise 拒绝归因与句柄释放 | 错误值 `e` 消息由 `a` 改为 `b` 后 `catch`，仍返回原 `asyncError` 与虚假 `truncated:true` | 按 Promise 句柄 `identity` 关联通知，待处理拒绝队列（上限 100）各持有受控 `dup()` 租约；按身份移除、释放并提升下一错误；描述仅作诊断，身份不可用失败关闭；处理/消费/重置/初始化失败/销毁释放全部租约 | 46 项相关测试通过，含改名、同名异 Promise、不同消息、双捕获顺序、长循环释放、重放、异常退出与超时/内存耗尽；队列满时硬截断并保留首个可见错误 |
| WP04 工作树摘要文件类型 | 普通文件内容 `symlink:x` 与符号链接到 `x` 的摘要输入相同，同路径类型互换不可检出 | 摘要升级 `cj-worktree-v2`，显式 `kind: file / symlink / issue`；链接只哈希链接文本；`O_NOFOLLOW` + `fstat`/`lstat`/`realpath` 读取防竞态；阶段产物绑定版本，confirm/accept 预检全部已加载产物（含将移除下游）并校验信封/payload/chain 后拒绝旧版本或混合链且不改写证据；assert-stage 同时校验 manifest 与产物版本 | 74 项相关测试通过；普通文件/链接互换、链接文本变化、路径逃逸、读取失败、旧摘要复用与重加字段拼接均被拒绝；合法 v2 rebase 保持可用；`api.json`/`detection.json` 未改 |
| WP05 约束收集完整性 | `let x=1;x=2` 在 `maxConstraints: 1` 收集截断时仍给出 `value=2` 推论 | `collectionTruncated` 时求解器停止生成全局 deductions，保留观察、矛盾、统计与 limitations；仅推论输出数量上限触顶时保留可靠子集并披露 `constraints-deduction-budget`；公开报告同步门控 | 完整 `const x=1` 恒值与类型/范围推论保留；截断缺失观察与上游不完整零推论；新增 `constraints-completeness.test.ts`；LOC 预算由 46417 调至 46428（新增注释/契约说明） |
| WP06 CLI 写入完成协议 | 同步 rest 参数 writer `write(...args){return true}` 可能永不调用回调，等待直到超时 | `CliOutput.completion?: "sync" | "promise" | "callback"`；Node Writable 保持原生结算；显式协议不读取函数源码、不靠固定超时；保留两/三参数与尾参数回调适配和未声明协议旧分派；同步抛错、Promise 拒绝、延迟 EPIPE 返回 1 且 `--audit` 不发布成功审计 | 写入层拆至 `packages/cj/src/cli/write-completion.ts` 以满足单文件上限；`wave8-scripts-cli.test.ts` 覆盖接受与拒绝；`docs/cli.md` 说明同步 rest writer 应声明 `sync` |
| WP07 双验证器 CI 路径 | 工作流在完整 V&V 前覆盖候选验证器，兼容性任务只跑候选单测，候选 CLI 完整入口存在盲区 | 拆分 `vv-trusted` 与 `vv-candidate` 独立作业与证据产物；可信路径先校验并覆盖基准 harness/配置/非测试验证模块/本体重规则与依赖清单，再执行一次六阶段链；候选路径原样执行构建与真实 CLI；独立干净作业核验候选证据与 freshness；gate 显式失败而非跳过 | 契约测试、`assert-stage`、docs-sync、ontology-facts、baseline-rationale 共 34 项通过；动作固定检查通过。残余限制：GitHub Actions 未在本机实际调度；同 runner 上候选业务源码在验证进程内执行，不构成恶意代码沙箱；候选路径为非对抗自检，可信路径为门禁边界 |
| WP08 本体与默认模式一致性 | 将唯一默认命令 `cj:defaultMode true` 改 `false` 可构造缺默认值图 | SHACL 布尔类型与基数保留；新增 INV-14 全图恰一默认命令；不变量下限 12→13；事实契约测试读取 `DEFAULT_MODE` 核对 `--clean` 与选项注册表来源证据 | 13/13 ASK 不变量通过；零默认、多默认、错指模式、无效类型、缺失命令事实均在内存图变体被拒绝；来源路径均可解析 |
| WP09 基线变更理由检查 | 未闭合 `<!--` 后 60 个填充字符仍计入理由，绕过受保护文件门槛 | 顺序扫描注释标记，未闭合注释延续至文末；支持 `<!-->`、`<!--->`、`--!>` 标准闭合；保留中英文标题、40 非空白字符门槛与未选复选框排除 | `baseline-rationale.test.ts` 23 项覆盖接受/拒绝；CI 继续使用可信 base 脚本；SHACL 允许 `.github/` 作为事实源码路径 |
| WP10 语义性质测试 | 仅是手写样例无法揭示同类变体 | 新增 `packages/verification/src/properties/` 独立生成器、缩减器、重放与报告设施；固定种子，快速 100 样本、`CJ_PROPERTY_EXTENDED=1` 1000 样本；保留 seed、shrink path、最小输入、选项与可观察差异；无静默跳过；覆盖六类性质 | 基线 8 项失败对应 F01–F06，修复分支全部通过；harness 12 项测试；写完成守卫使用派生预算并安全清理；残余：真正永不结算的外部 writer 仍可能保留延迟清理 |
| WP11 测试清单与定向变异 | 新增 A、B 两个测试仅登记 A 时旧数量下限无法发现 B | 清单按 Vitest 发现规则双向比较；候选路径要求精确集合一致，可信路径（`CJ_VV_TRUSTED_BASELINE=1`）容忍新增文件但保留既有下限；`test-manifest-cli.ts` 支持刷新且拒绝降额/删除；定向变异 harness 在独立临时工作区执行 6 项非等价变异 | 清单 98→241 条（保留 98 条既有下限，补登 142 个既有文件及 1 个新测试文件；总下限 4458）；6/6 定向变异被对应回归用例识别；变异 harness 8 项单元测试通过 |
| WP12 集成验收 | 跨包共享事实、基线、文档与门禁分散 | 统一合并各分支、处理冲突、补齐事实/文档/测试清单、恢复计划文档与 README/本体登记；在集成 HEAD 上执行全部验收命令 | 见下列门禁结果；未降低阈值、未扩大豁免、未移除失败样本 |

## 3. 定向变异验证结果

| 变异 | 变更要点 | 预期失败回归 | 结果 |
| --- | --- | --- | --- |
| 放行未知成员赋值 | `shorthand-properties.ts` 放宽成员赋值判断 | `packages/verification/src/restore/es6-syntax.test.ts` 身份观察拒绝用例 | 18 项失败，命中预期断言 |
| 移除句柄归属验证 | 跳过 `invokeCaptured` 归属检查 | `wave6-engine-runtime.test.ts` 跨实例调用 | 4 项失败，命中预期断言 |
| 按错误消息匹配拒绝 | 以描述文本而非 Promise 身份清除拒绝 | `wave8-engine-quickjs-vm.test.ts` 改名与同名异 Promise | 7 项失败，命中预期断言 |
| 删除摘要的文件类型 | 去掉条目 `kind` 并恢复旧链接前缀行为 | `wave8-vv-harness-residual.test.ts` 同路径类型互换 | 1 项失败，命中预期断言 |
| 收集截断后继续推论 | 忽略 `collectionTruncated` 生成 deductions | `packages/verification/src/analysis/constraints-completeness.test.ts` 缺失观察 | 4 项失败，命中预期断言 |
| 允许多个默认命令 | 放宽 INV-14 / 唯一性契约检查 | `ontology-facts.test.ts` 默认模式唯一性 | 1 项失败，命中预期断言 |

所有变异均先确认原版目标测试通过，再确认非等价变异因预期断言而非构建/未执行失败。

## 4. 全量门禁结果

在代码集成提交上执行 `pnpm build`、`pnpm check`、`pnpm test`、`pnpm engine:verify`、`pnpm vv:detect` 与 `pnpm vv`：

| 门禁 | 结果 |
| --- | --- |
| `pnpm build` | 通过（tsc 项目构建 + CLI 打包） |
| `pnpm check` | 通过（ultracite check，831 文件格式检查） |
| `pnpm test` | 通过：241 文件 / 4798 测试 |
| `pnpm engine:verify` | 通过：QuickJS 64/64、VM 64/64，determinism / differential / environment 均 pass，digest `176600b53c83ab9119424b2cccb6ecd65c85206d8fa2532e4f41ba1a1400d2c7` |
| `pnpm vv:detect` | 通过：13/13 checks，drift 0 |
| `pnpm vv` 六阶段 | 检测 PASS（13/13 checks，0 error，drift 0）；测试 PASS（4798/4798，lanes 12/12）；验证 PASS（39/39 cases，differential 36/36，validations 11/11）；评估 PASS（score 97.12，Δ 4.21%，p95 35.337ms，lanes 36/36）；确认 PASS（12/12 checks，requirements 31/31）；验收 PASS（`ACCEPTED`，16/16 criteria，failed 0，waived 0） |

## 5. 基线、阈值与残余限制

- 基线变化仅两项且均有理由：`packages/verification/src/vv/baselines/test-files.json` 初始清单盘点从 98 条扩充为 241 条（保留旧下限，不降额）；`packages/verification/src/analysis/loc-budget.test.ts` 的批准 LOC 预算因 WP05 新增契约注释从 46417 调整为 46428。
- `api.json`、`detection.json` 与 V&V 配置阈值未变更，未解释的 API/基线/阈值变化为 0。
- 有限反例、性质测试与封闭重放只覆盖已检查输入与观测面；WP01 的静态原始值证明保持保守，WP03 队列上限与身份不可用路径失败关闭，WP10 真正永不结算的外部 writer 仍可能延迟清理临时目录，WP07 同 runner 验证不防御恶意同用户代码篡改系统环境。
- 本记录只声明本地已执行的门禁与测试；GitHub Actions 两条验证器路径的契约由静态与可执行契约测试覆盖，未在本机实际运行托管 runner。
