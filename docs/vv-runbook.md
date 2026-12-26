# V&V 运行手册

**要报告某个提交验收通过，先确认运行时的工作树干净且提交 SHA 匹配，再核对同一 runId 的六个阶段全部通过，最后确认 `06-accept.json` 的 `verdict` 为 `ACCEPTED`。** runId 标识一次运行，SHA 标识一份提交；同一提交可以有多次运行。

## 先看结论

| 看到的证据 | 能得出的结论 | 下一步 |
| --- | --- | --- |
| 只有定向测试或单个阶段通过 | 本地预检通过，尚无仓库验收结论 | 按下方步骤运行完整 `pnpm vv` |
| 阶段缺失、混用 runId，或提交 / 工作树绑定不符 | 无法用这份证据验收目标提交 | 按 §2–§3 保留原目录，固定输入后在新目录重跑 |
| `accept` 返回 `REJECTED` | 本次验收未通过 | 从失败的 criterion 回查最早失败阶段，按 §5 归因；不要刷新基线来消除错误 |
| 干净工作树的本地六阶段通过 | 该提交在本次配置、语料和工具链下通过本地验收 | 保留整份目录；另查目标 SHA 的 hosted CI |
| 目标 SHA 的 hosted CI 成功 | 该次事件要求的检查通过 | 记录 CI 链接；发布前另查 §1.1 的产物来源要求 |
| GitHub Release 已发布，npm `verify` 超时 | GitHub 附件已发布，尚未确认 npm 的 `latest` 与制品是否一致 | 先[只重跑验证](../.github/GITHUB.md#npm-分发)，不要重推标签或再次上传 |

[阶段判据](verification-validation.md)解释为什么通过或拒绝；[引擎验证](engine-verification.md)界定重放能证明哪些行为。历史运行见[计划状态登记表](status-registry.md)，不能替代当前证据。

## 最短运行路径（3 步）

1. **固定输入。** 用 `git rev-parse HEAD` 记录 SHA，确认 `git status --short` 无输出。按 §1 检查 Node、pnpm 和 `open-ontologies`。不要在运行期间修改工作树。
2. **完整运行。** 执行 `pnpm vv`，记下输出的证据目录。需要独立的运行时报告时，再执行 `pnpm engine:verify`。两份报告的证明范围不同。
3. **核对并保存。** 在 `.vv/reports/<runId>/` 中核对 `run-manifest.json` 的提交和工作树、六个阶段的状态、`05-confirm.json` 的需求与 `06-accept.json` 的判据。无论成败都保留完整目录，包括中断时的 `aborted.json`。记录 SHA、runId、裁决及对应的 CI 链接。

细节见 §1–§6；运行前后完整清单见 §8。

## 本地预检决策表

**先做不改变仓库内容的检查，再做会生成构建产物的验证；只有明确要改变基线或格式时，才运行带写入语义的命令。** 这一区分避免把一次预检误当成验收，也避免用格式化或基线重建掩盖回归。

| 目的 | 命令 | 是否写入受版本控制文件 | 结论边界 |
| --- | --- | --- | --- |
| 检查工作树与补丁 | `git status --short --branch`、`git diff --check HEAD` | 否 | 只能发现状态与已跟踪补丁的空白错误；未跟踪文件仍需单独处理 |
| 检查文档一致性 | `pnpm docs:check` | 否 | 检查 Markdown 中引用的脚本、CLI 示例、仓库路径和计划状态，不替代完整测试或 V&V |
| 检查源码 / 配置格式、lint 与类型 | `pnpm format:check`、`pnpm lint`、`pnpm typecheck` | 否 | 只覆盖源码 / 配置静态门禁，不替代 V&V；不检查 Markdown |
| 检查测试与构建 | `pnpm test`、`pnpm build` | 仅生成被忽略的 `dist` 等产物 | 证明本地测试 / 构建，不证明 hosted CI |
| 运行仓库验收 | `pnpm vv` | 生成 `.vv/` 证据并重建被忽略的 `dist` | 只有同一 runId 的六阶段链可作为本地验收依据，不能证明 hosted CI 或外部 provenance |
| 更新基线 | `pnpm vv:baseline` | **是**（同时生成被忽略的构建产物） | 必须有明确的基线理由，并在 PR 中说明 |
| 自动格式化源码 / 配置 | `pnpm format` 或 `pnpm fix` | **是** | 只在审查格式变化后运行，不作为验证步骤 |

在 macOS 或其他非 Linux x86_64 环境中，先确认 `open-ontologies` 已由 `PATH`、`OPEN_ONTOLOGIES_BIN` 或 `check.ontology.binary` 提供；不能提供时应让门禁失败或依赖 hosted CI，不能跳过 ontology 检查。Markdown 与变更日志不在 `pnpm format:check` 的源码 / 配置扫描范围内，应单独审查其结构、链接和措辞。`pnpm vv`、构建和测试期间不要修改源码、配置、基线或文档。

## 1. 本地与 hosted CI 的差异

| 维度 | 本地 | hosted CI（`.github/workflows/reusable-ci.yml`） |
| --- | --- | --- |
| 执行路径 | 在开发者克隆中直接运行 `pnpm vv`，生成一条本地证据链 | PR / merge_group 运行 Trusted V&V（`vv-trusted`）、Candidate V&V（`vv-candidate`）与独立 clean runner 的候选证据核验（`vv-candidate-verify`）；候选工具链经可信 base `.trusted-candidate-setup` 安装并在候选构建前将 setup 的 action.yml 存入步骤输出并删除检出目录，证据上传步骤结束后再恢复该文件供 runner 收尾；push main、workflow_dispatch 与未来定时调用只运行一次可信路径；Node 兼容矩阵另测 22.18.0 / 24.11.0 / 24 / 26 |
| 裁判来源 | 当前工作树的验证器与配置 | PR / merge_group 的可信路径在任何安装或候选代码执行前检出 base，并按 `.github/actions/setup-environment/action.yml` 覆盖基准 setup、非测试验证模块、本体 SHACL / 不变量规则、CI 脚本与配置；候选路径原样构建并直接调用候选 `packages/verification/dist/vv/cli.js all` |
| 工具版本 | 本地 `open-ontologies` 由 `PATH` / `OPEN_ONTOLOGIES_BIN` 提供；缺失即失败 | 固定安装 release 中 Linux x86_64 二进制并校验 SHA-256（`.github/scripts/install-open-ontologies.sh`；v2.1.0 仅发布该资产，其他平台显式失败或设置 `OPEN_ONTOLOGIES_BIN` / `check.ontology.binary`）；Node / pnpm 由工作流输入固定 |
| 证据输出 | `.vv/reports/<runId>/`，本地磁盘 | 分别上传 `vv-evidence-trusted` 与 `vv-evidence-candidate`；可信 / 候选 / clean 核验使用共享 `.github/scripts/verify-evidence-run.mjs` 的 `invocation` / `clean` 模式，并以 `--expected-commit` 绑定本次提交，同时校验完整 manifest schema、六阶段声明与 artifact 完整性以及 24 小时新鲜度窗口 |
| 工作树 | 允许 dirty，但绑定精确内容哈希；提交前应 clean | 可信路径要求 base 检出干净且 `.trusted` 完整性通过；候选路径绑定候选提交与工作树 |
| 隔离边界 | 单机进程内执行；`RuntimeBoundaryContract` 仅声明外部隔离要求 | 同一 GitHub 托管 runner 进程内导入并执行候选业务源码，test 阶段执行候选测试；清理环境变量、重置 `PATH` 与独立 clean runner 只降低误重定向风险，**不是恶意代码安全沙箱** |

本地通过只证明本地绑定快照；不能据此声称 hosted runner、Node 矩阵或 Linux 工具链已通过。反过来，hosted 证据也只对应其 runId 与工件，不能回填成本地旧目录的验收结果。

### 1.1 CD / release provenance（P0-B）

**按交付对象核对证据。** CD 候选、GitHub Release 附件和 npm 作用域包不是同一份归档。CD 只验证候选；Release 从标签重建；npm 根据经过来源验证的 Release 附件重打包。跨阶段应核对版本、提交和来源，不能直接比较不同归档的哈希。

- **CD provenance**：`.github/workflows/cd.yml` 仅打包已成功 CI 的 main 提交；`workflow_dispatch` 必须显式提供 40 位 commit SHA 与 CI run id（不回退到 `github.sha`），并在安装 / 构建候选前通过 `.github/scripts/fetch-ci-provenance.mjs` 与 `.github/scripts/verify-ci-provenance.mjs` 校验 main tip、checkout HEAD、API `head_sha`、workflow / branch / event、期望的 `repository` 与 `head_repository`、artifact `workflow_run.id` 与未过期 `vv-evidence-trusted` artifact，且用共享脚本（完整 manifest schema + `--expected-commit`）核验证据运行。
- **release-rebuild 策略**：`.github/workflows/release.yml` 从 tag 重新构建并重跑 V&V，不提升 CD 候选 artifact，并上传 `vv-evidence-release` 证据工件；tag 版本 / HEAD / `GITHUB_SHA` / `origin/main` 可达性在任何 setup 或仓库脚本执行前用 runner 自带 node 与 git 校验；publish job 检出已验证的 commit（不是可变 tag ref）并校验 HEAD 一致后才继续。
- **artifact manifest**：`.github/scripts/write-artifact-manifest.mjs` / `.github/scripts/assert-artifact-manifest.mjs` 绑定并校验 `dist/artifact-manifest.json`（schemaVersion=1：commit / ref / tag / repository、包版本、lockfile、tarball / SBOM hash 与大小、toolchain、V&V runId、CI run id、精确文件集合），并按期望值核对 repository、Node / pnpm / platform / arch toolchain 与 open-ontologies version / SHA-256（CD candidate 不得声称 open-ontologies 绑定）；attestation 生成后独立 `gh attestation verify` 才发布。
- **npm 分发**：以 `prepare` 计算的作用域包 SHA-512 为准。保留本次运行链接、目标版本和 `verify` 最后一次观测。若同版本哈希冲突，停止并核对附件及重打包过程；若只有 `latest` 落后，按[恢复指南](../.github/GITHUB.md#npm-分发)重查。
- **证据边界**：离线测试验证工作流和脚本的判断逻辑，实际交付结论要查对应的托管运行。CI 与 CD 还会通过 `.github/scripts/assert-stage.mjs` 和共享校验脚本核对阶段证据与 manifest。

## 2. 干净与 dirty 工作树

- 证据 manifest 同时绑定 `git` 提交与 worktree 内容哈希（tracked + 未跟踪但未被 `.gitignore` 忽略的文件）。`git-binding` 只能发现提交变化，`worktree-binding` 捕获同提交下的未提交改动。
- dirty 工作树可用于本地迭代，但证据只对应当前内容哈希，不能宣称为某个提交的干净重建结果。准备写入验收记录、PR 或发布前，先提交目标变更并在干净 checkout 重新运行完整 `pnpm vv`。
- `confirm` 与 `accept` 会重新采集当前 git / worktree 绑定；缺失、`available: false`、哈希不一致或读取失败均失败关闭。git 不可用时不会伪造提交绑定。
- 工作树摘要版本为 `cj-worktree-v2`；条目显式区分 `file` / `symlink` / `issue`。历史失败、路径逃逸或只读取链接文本的规则以 [V&V 规范](verification-validation.md) 为准；旧摘要版本、问题条目或跨版本阶段产物必须重新生成完整证据链。
- 运行期间不要修改仓库文件；实时写入的本地目录（如工具缓存）不属于被绑定内容，但仍不得用于绕过证据校验。

## 3. 证据保留

- `.vv/reports/<runId>/` 是运行产物，已被 `.gitignore` 忽略；不要提交报告目录，应提交 `packages/verification/src/vv/baselines/` 中有意变更的基线文件。
- 引用某个 runId 的验收记录、PR 或问题单应保留完整运行目录（`run-manifest.json`、阶段 JSON、`summary.md`）直到被新运行明确取代；不要只保留 `summary.md`，JSON 才是权威证据。失败被中断的本地运行会留下 `aborted.json`，重跑失败时旧证据通过证据目录内部的 `.backup-*` 备份恢复；不要手工删除或编辑这些失败证据。
- `--out` 必须位于当前工作目录 realpath 内；根路径或任何已存在祖先为符号链接、或目标逃逸 cwd 时失败关闭且不清理 / 写入外部路径。新运行在写出全部阶段与 summary 后执行严格且不降级的 `verifyEvidenceDir` 校验，失败按 aborted 保留旧证据；当 `accept` artifact 的状态为 `pass` 时，manifest 必须同时声明并提供 `detect`、`test`、`verify`、`evaluate`、`confirm` 五个上游阶段，即使其余哈希已被一致地重算，accept-only 目录也会被拒绝。部分运行产生的失败 `accept` artifact 仍作为诊断证据保留，并由 CLI 以非通过退出码报告。未签名 SHA-256 链只能检测内部不一致与部分篡改；真实性需要签名或外部 provenance。证据元数据与 summary 会写入该限制说明。
- 失败、部分失败或被拒绝的运行同样保留，直到失败原因与重跑结果完成归因；不得删除失败样本、改写旧产物或用新结果覆盖旧目录来隐藏回归。
- CI 工件保留天数由工作流输入 `evidence-retention-days` 控制（默认 14 天）；候选证据另受 24 小时新鲜度窗口约束，陈旧工件不能冒充本次运行。共享脚本 `.github/scripts/verify-evidence-run.mjs` 校验 runId / manifest 时间戳 / 哈希与 worktree 摘要版本，CD 证据窗口与 artifact manifest 由 `.github/scripts/assert-artifact-manifest.mjs` 另行绑定。
- 只读归档旧证据不会使其变成当前证据；需要当前结论时运行新的完整链。

## 4. 版本与绑定

- 当前关键版本标识包括：manifest / 阶段证据 `schemaVersion: 1`、配置 `schemaVersion: 1`、工作树摘要 `cj-worktree-v2`、API 基线 `schemaVersion: 1`、artifact manifest `schemaVersion: 1`、CLI error envelope / event sink `schemaVersion: 1`，以及 `packages/verification/src/vv/stage-order.json` 的阶段顺序。
- 所有持久化文档的版本标识集中登记在 `packages/core/src/schema-versions.ts` 的 `SCHEMA_VERSION_REGISTRY` 与兼容矩阵，覆盖 analysis / restore / engine 报告与失败证据、reconstruction benchmark / real-corpus、performance report、V&V config / manifest / stage / API / detection / test-files baseline / failure evidence / P1-D bundle / aborted status 等；只接受登记当前版本，未知 kind / 旧版本 / 未来版本失败关闭（`CJ_SCHEMA_*`），只有历史可选输入 `analysis.dynamic` / `analysis.trace` 缺失版本迁移为 1。`loadCorpusFloor()` 与 manifest 刷新路径同样通过注册表校验 `schemaVersion: 1`。
- manifest 记录 Node / pnpm / 工具环境与 git / worktree / corpus / config 绑定；环境或版本变化后应重新运行，而不是复用旧产物。
- 未知、缺失或与当前实现不匹配的版本按失败关闭处理；升级摘要或证据格式时重新生成完整链，不做静默迁移。
- 有意变更基线或阈值时，按 [V&V 规范](verification-validation.md) 提供基线理由；CI 的 `.github/scripts/assert-baseline-rationale.mjs` 会检查受保护路径。
- 文档 / 计划状态由 [状态登记表](status-registry.md) 登记；版本、事实、文档与测试应在同一个变更内同步。

## 5. 失败归因

退出码沿用 `0` 通过、`1` 阶段失败或验收 `REJECTED`、`2` 参数 / 配置 / 证据目录 / 持久化错误。归因时先固定 runId 与阶段产物，再按 finding code 分类。**注意：当前离线 `vv` / CI 尚不产出 coverage / tier / RSS 遥测失败；这些是 P1-D 本地能力（见 §7），只在使用对应本地入口时出现。**

| 现象 | 首要检查 | 不要做的事 |
| --- | --- | --- |
| lane 缺失或 `lane-invalid-metadata` | 先对照[阶段注册表](verification-validation.md#21-阶段内的-lane-如何计入验收)和配置。`missing` 表示找不到对应 ID；注册失败但 ID 有效时按原 ID 查 `label`、`category` 和 `run`。ID 无效时按 `lane/invalid-metadata/<index>` 的零基下标查注册项 | 不把诊断占位符加入配置，也不要因后续 lane 通过就忽略失败项 |
| `lane-crashed` 或 `lane-invalid-result` | 前者先查执行或遥测采集时的异常，后者检查返回值的状态、摘要和诊断是否一致 | 不把失败改成 `skip`，不关闭或清空 lane 列表 |
| `check/ontology` 失败 | `open-ontologies` 是否存在、规则 / 事实是否加载、SHACL 或 ASK 不变量结果 | 不删除不变量、不降低 `MIN_INVARIANTS` |
| `test` 失败或数量不足 | 失败测试、实际 `executed` 与逐文件 / 总下限、测试清单一致性；若 finding code 为 `invalid-test-options`，检查直接 runner 调用的 `timeoutMs`、`minTests` 与 `extraArgs` 类型和值域 | 不跳过 pending / todo，不降低 `minTests`，不绕过低层 runner 校验 |
| 证据校验失败 | manifest、`payloadHash`、`chainHash`、`configHash` / `corpusHash`、阶段顺序；本批应使用 `verifyEvidenceDir` / `verifyEngineReport` 与共享 `.github/scripts/verify-evidence-run.mjs`，并查看 `aborted.json` 与备份状态；若 finding 或脚本信息指向 `confirm.chain`，核对 `05-confirm.json` 是否存在与重算 genesis、`detect → test → verify → evaluate` 四步及确认前链头完全一致 | 不手工改 JSON 或拼接其他运行产物；不把未签名哈希链当作真实性证明，也不通过重算外层 envelope 隐藏缺失或陈旧的确认链 |
| 工作树 / git 绑定失败 | 是否 dirty、提交是否变化、`available`、读取问题条目 | 不要把旧证据重绑到新工作树 |
| 工具或配置错误 | 退出码 `2`、参数、配置文件、二进制版本；非 Linux x86_64 的 `open-ontologies` 需设置 `OPEN_ONTOLOGIES_BIN` | 不猜测成功，不绕过必选阶段 |
| 覆盖率 / 分层 / 遥测失败 | `coverage-evidence-missing`、`coverage-threshold`、`tier-*`、缺失 seed / RSS / lane coverage；coverage-required tier 的 lane coverage 必须为 `true`；确认 `@vitest/coverage-v8` 是否安装 | 不伪造覆盖率、不删除 seed matrix、不将失败重试改为通过 |
| 本地 P1-D 报告被拒绝 | 遇到 `p1d-tier-report-invalid`、`p1d-coverage-report-invalid` 或 `p1d-periodic-report-invalid`，先按 message 检查结构和计数，再按 §7 核对原件和快照 | 不用复制、从 JSON 还原或手工修改的 tier / periodic 报告代替原件 |
| CD / release provenance 拒绝 | 请求 SHA / CI run id、main tip、checkout HEAD、`vv-evidence-trusted` 是否过期、artifact manifest 绑定 | 不回退 `github.sha`、不提升未绑定 manifest 的产物 |
| 语义 / 评估 / 确认 / 验收拒绝 | `verify.semantic`（受保护不可 waiver）、阈值、criteria、requirements、waiver 边界 | 不放宽阈值、不扩大 waiver、不删除失败语料 |

归因记录至少包含：runId、阶段与 finding code、期望与实际、源码 / 测试证据、是否已复现、残余限制。修复后从受影响的最早阶段重新运行完整六阶段链。

## 6. 旧证据链不能跨运行复用

- 每次 `pnpm vv`（即 `all`）在单次进程中按 detect → test → verify → evaluate → confirm → accept 生成一条累计哈希链，绑定唯一 `runId`、配置、语料、manifest 与工作树摘要。
- 禁止把阶段产物复制、移动或改名到另一个运行目录或另一个 worktree；禁止把可信路径与候选路径、不同分支或不同工作树的阶段 JSON 拼接在一起。
- 独立 `confirm` / `accept` 只读取同一运行目录中与 manifest 匹配的已有证据；配置 / 语料不一致、链哈希不匹配、摘要版本不匹配或缺失上游时失败关闭。重跑同一证据目录时必须由受支持的 CLI 清理下游阶段并重新绑定，而不是手工编辑。
- 旧运行记录只能作为历史证据引用；代码、配置、语料、工具版本或工作树任一变化后，都必须生成新的完整链。CI 工件的新鲜度窗口与 clean runner 重算也遵守同一规则。
- 需要快速反馈时可运行单个阶段或定向测试，但合并、验收与发布只接受同一次连续六阶段运行完整通过的结果。

## 7. 分层测试、覆盖率与诊断证据（P1-D）

**先判断 tier 能否执行，再判断报告能否采信。** 分层汇总只在本地进程内生效，不替代 §1 的托管门禁。保留原始计划、运行记录和报告对象，按最早的失败点排查。

### 7.1 计划与执行

**先查输入清单，不要用候选测试的数量判断覆盖是否完整。** 按[分层选择规则](verification-validation.md#从变更清单到执行证据)选择 tier，使用 `resolveTierPlan()` 生成可执行计划。`selectChangedTestFiles()` 只能帮助排查候选匹配；只要任一输入清单不完整，它就返回空列表，不能把合法前缀交给后续执行。

| 首个诊断 | 检查什么 | 如何恢复 |
| --- | --- | --- |
| `tier-invalid-test-selection` | `evidence.testFiles`，包括未命中的非测试文件 | 重新生成只含仓库相对 `.test.ts` 路径的发现清单 |
| `tier-invalid-changed-selection` | `evidence.changedFiles`，包括空白、绝对路径、盘符或 `..` | 从仓库根目录重新生成完整变更清单，不要只删掉报错项 |
| `tier-empty-changed-files` / `tier-no-changed-tests` | 变更范围是否为空，路径或源码标记能否命中测试 | 复核变更来源、发现路径和匹配边界 |
| `tier-unmapped-changes` | `evidence.unmappedFiles` 中每个遗漏项 | 补齐映射，或显式选择 `full-vv`；失败计划没有可执行测试 |

前两类诊断中的路径列表会排序。`""` 表示路径裁剪后为空；`null` 表示清单本身无法完整读取。此时应检查缺项、非字符串值或读取时抛错的属性，不能把已读前缀当成全部输入。

- **再核对计划**：`tier-plan-invalid` 的 `evidence.field` 指向不合规字段。先查原始计划的 `findings`，再核对注册策略和列表是否缺项。保留原始变更，重新调用 `resolveTierPlan()`。计划被拒时 `summary.total` 为 0，不表示没有必跑项。校验通过后改写原计划也不会改变[本次验收范围](verification-validation.md#哪份计划决定验收范围)。
- **再核对执行**：`validateTierRun()` 要求所选 lane 全部通过且有 case，拒绝重复或未选中的结果和遥测、缺失 / 失败 / skip lane、缺失 seed / RSS、非法数值和不通过的汇总覆盖率。要求覆盖率的 tier 中，每条 lane 的 `coverage` 必须为 `true`。
- **解释计数**：先看 `report.ok`，再按 `file` 定位 lane。`tier-lane-failed` 和 `tier-lane-skipped` 分别表示有效的失败和跳过记录。`tier-lane-result-invalid` 表示结果体无法读取或不符合契约，即使自报 `pass` 或 `skip` 也计入 `failed`。检查 `status`、`summary`、`findings`、`checks` 和 `error`。若三项计数之和小于 `total`，先查 `tier-lane-not-run`。
- **排查读取异常**：`tier-run-invalid` 表示整次运行无法汇总，例如读取结果 ID 时抛出异常。保留 `message` 和原始 finding，检查 getter / Proxy，再重跑生产者。finding 的 `line`、数值型 `expected`、`actual` 必须是有限数字；不要用 JSON 序列化后的 `null` 替代 `NaN` 或 `±Infinity` 继续汇总。
- **核对覆盖率裁决**：遇到 `tier-coverage-failed`，先按[覆盖率判定表](verification-validation.md#覆盖率如何影响裁决)区分未达标和输入矛盾。再看同一报告中保留的诊断代码与阈值；若诊断列表无效，排查空位、中途删除或抛错的 getter。不要重读动态属性来推翻原结果。`fast-smoke` 通过也可能只表示未要求覆盖率，须另查 `summary.coverage`。
- **定位遥测分歧**：`tier-telemetry-mismatch` 的 `file` 是 lane ID。先按 ID 找到 `run.telemetry` 中的记录，再看 `evidence.source`：`result` 表示与耗时或摘要冲突，`embedded` 表示与 `lane.telemetry` 冲突。按 `evidence.field` 核对原值。例如 `cases: 0, tests: 2` 仍是零次执行。修复采集逻辑后重跑，不要覆盖旧记录或重新采样 RSS。

### 7.2 汇总与来源核验

- **本地汇总顺序**：保留 `checkCoverageEvidence()` 的结果 `coverage`，执行 `validateTierRun()` 和 `evaluatePeriodicMutationRun()` 得到 `tier` 与 `periodic`。在同一进程、写出 JSON 之前，用下面的方式校验。**尚未接入 CI 或 `vv`**。

  ```ts
  const result = evaluateP1dReports(
    { schemaVersion: P1D_REPORT_SCHEMA_VERSION, tier, coverage, periodic },
    {
      trustedTierReport: tier,
      coverageEvidence: coverage,
      trustedPeriodicReport: periodic,
    }
  );
  ```

  `result.ok` 为 `false` 时按 `result.gates` 和 `result.findings` 归因。来源不匹配时，检查是否复制、替换或修改了 `tier` / `periodic`，以及 `coverage` 是否与 checker 结果一致。丢失原件时重跑对应生产者，不能靠重读 JSON 恢复信任。结构或计数不符时，按 [P1-D 契约](verification-validation.md#101-测试资产分层与覆盖策略p1-d) 核对 severity 和 full-kill 摘要。

### 7.3 复现所需的工具和输入

- 覆盖率策略在 `packages/verification/src/vv/test-lanes/coverage.ts`，要求完整逐包源码清单并结构化校验 `vitest.config.ts` 的 provider / include / glob 阈值；`vitest.config.ts` 默认 `coverage.enabled: false`。**`@vitest/coverage-v8` devDependency 仍缺失**，因此 `--coverage` 不会产生证据，coverage evidence gate 按 fail-closed 拒绝缺失证据；添加依赖并接入 CI 前不要把覆盖率当作已满足。
- seed matrix 配置在 `packages/verification/src/vv/config.ts`（`test.fuzz.seedMatrix` / `test.property.seedMatrix`）；失败证据由 `packages/verification/src/vv/test-lanes/failure-evidence.ts` 以符号链接安全的原子写入确定性地写入 `.vv/diagnostics/`。
- mutation kill-rate 与周期策略见 `packages/verification/src/vv/mutations/harness.ts` 与 `packages/verification/src/vv/mutations/periodic.ts`；只有有效运行中的预期断言失败计为 kill，原版运行出现 skipped / pending 断言时无效。
- 临时目录 / 环境清理与并发诊断由 `packages/verification/src/vv/harness/cleanup.ts` 提供；并发度大于 1 时使用进程级 env override 或重叠 env override 作用域在修改环境前失败关闭；诊断重试不会把失败变成通过。
- 真实子进程 smoke 位于 `packages/verification/src/vv/test-lanes/production-smoke.ts` 与 `packages/verification/src/vv/harness/process-smoke.ts`，需要先构建 `packages/cj/dist/cli.js`。

## 8. 运行前后检查清单

1. 确认目标提交与工作树状态；需要验收时先提交变更并确保工作树干净。若改动 Markdown、README 或脚本文档，先运行 `pnpm docs:check`。
2. 确认 Node / pnpm / `open-ontologies` 可用（非 Linux x86_64 需设置 `OPEN_ONTOLOGIES_BIN` 或 `check.ontology.binary`）；确认当前 Node 在声明支持范围（22.18.0 / 24.11.0 / 24 / 26）内；配置与语料未被无意修改。
3. 运行完整 `pnpm vv`（或 CI 对应路径），记录 runId；需要运行时证据时同时运行 `pnpm engine:verify`。若使用 tier / coverage 检查，先确认 `@vitest/coverage-v8` 已安装，否则 coverage 证据按失败关闭。
4. 检查六阶段状态、lane 结果、遥测、criteria / requirements 与失败归因；保留完整证据目录（含失败时的 `aborted.json`）。
5. 更新验收记录、[状态登记表](status-registry.md)、文档与 [本体事实](../ontology/facts/cj-facts.ttl) 时引用同一 runId，不回填旧链。

### 第四轮并行精修补充（2026-12-20）

- CD 现在复制可信 `stage-order.json` 并对六阶段独立运行 `assert-stage.mjs`，同时要求每阶段 `status === "pass"` 与 `accept.verdict === "ACCEPTED"`；此前“CD 只依赖 CI 成功状态”的残余已关闭。
- `check/format` / `check/lint` 对配置扫描根执行存在性检查，缺失根以 `check-root-missing` 失败；`confirm` 对阶段证据信封、`accept` 对 `coverage.required` 与 `semantic.executed` 的校验均失败关闭。
- baseline-rationale 检查使用 `git diff --no-renames`，重命名受守卫基线文件不能绕过阈值理由要求。

### 第五轮并行精修补充（2026-12-20）

- `accept` 额外要求 evaluate 的 `minCases` 阈值与 `summary.total` 一致；clean 模式证据校验始终要求工作树干净；`check/ontology` 拒绝矛盾的 SHACL violation 计数；P1-D tier 报告交叉校验 lane telemetry 与 summary 聚合。
- `check-action-pins.mjs` 解析引号键、冒号前空白、flow mapping 与空 `uses`，防止 YAML 变体绕过 SHA 固定。
