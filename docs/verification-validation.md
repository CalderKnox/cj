# 严格 Verification & Validation

**仓库验收要求同一次运行的六个阶段全部通过，且 `accept` 裁决为 `ACCEPTED`。** 测试全绿只回答了其中一个问题。复核结果时，依次检查证据归属、行为覆盖和最终裁决。

| 要判断什么 | 通过的必要条件 | 复核位置 |
| --- | --- | --- |
| 验证的是哪份代码？ | 六阶段按序属于同一 runId，提交、工作树、配置和语料绑定一致，逐阶段哈希可重算 | §2、§4 的 manifest 与阶段产物 |
| 关键行为真的比较过吗？ | `verify.semantic` 不可豁免。语义样本须实际执行并全部匹配，不能用空样本、跳过或无法判定的结果补足；有意分歧须同时证明差异并满足 `expected` | §5.3 的差分记录、§5.6 的验收条件 |
| 证据足以支持验收吗？ | `confirm` 核对上游记录和需求覆盖，`accept` 复核五个上游阶段与全部必需判据。单独一份通过的 `accept` 文件不足以证明验收成功 | §5.5–§5.6 的需求、判据和裁决 |

**证明范围**：未签名的哈希链能发现内部不一致和部分篡改，不能认证产物来源。托管检查与发布的独立核验见 §9；单份输出的行为边界见[引擎验证](engine-verification.md)。本规范对应 `packages/verification/src/vv/`，不属于发布库 API。

运行和排障见[运行手册](vv-runbook.md)与 §3。修改门禁时，先查 §6–§8 的严格模式、语料和基线，再查 §10 的扩展规则。计划 1 各工作包的进度与未完成项见[状态登记表](status-registry.md)和[历史残余](historical-residuals.md)。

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
4. **确定性语料**：内置语料全部自包含、无随机、无 IO、可在隔离 `node:vm` 中执行；无法执行的 case（ES module、真实 bundle）必须声明原因。

## 2. 六阶段 workflow

| # | 阶段 | 命令 | 核心问题 | 产物 |
| --- | --- | --- | --- | --- |
| 1 | 检测 Detection | `vv:detect` | 输出是否出现静态缺陷或回归漂移？ | `01-detect.json` |
| 2 | 测试 Testing | `vv:test` | 测试套件是否全绿且数量达标？ | `02-test.json` |
| 3 | 验证 Verification | `vv:verify` | 语义 / 幂等 / 确定性 / 结构是否保持？ | `03-verify.json` |
| 4 | 评估 Evaluation | `vv:evaluate` | 变换效果、体积、性能、残留特征如何？ | `04-evaluate.json` |
| 5 | 确认 Confirmation | `vv:confirm` | 证据是否完整、可复现、可追溯？ | `05-confirm.json` |
| 6 | 验收 Acceptance | `vv:accept` | 是否满足全部验收标准？ | `06-accept.json` |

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

阶段顺序是契约：`confirm` 只消费 `detect → test → verify → evaluate`， `accept` 只消费前五个阶段，不重新做验证。`--skip` 仅用于 `all` 的调试，且不得跳过必选上游或产生可接受的部分运行；非 `all` 命令携带 `--skip` 会被直接拒绝，`accept` 也会因缺少上游证据而拒绝。

### 2.1 阶段内的 lane 如何计入验收

**每条配置要求的 lane 都必须有对应的执行记录。** 缺失、注册无效、崩溃或执行失败都会让所属阶段失败。评估阶段汇总三类记录：

| 阶段 | 注册表 | 结果字段 |
| --- | --- | --- |
| `detect` | `packages/verification/src/vv/checks/index.ts` 的 `CHECK_LANES` | `checks` |
| `test` | `packages/verification/src/vv/test-lanes/index.ts` 的 `TEST_LANES` | `lanes` |
| `verify` | `packages/verification/src/vv/validate/index.ts` 的 `VALIDATE_LANES` | `validations` |

`runLaneSet()` 只读一次每个注册项的 `id`。选择、缺失统计、结果与遥测都使用这个值。执行第一条 lane 前，运行器固定所有选中项的 `label`、`category` 和 `run`，按注册顺序调用，保留原对象作为 `this`。未选中项只读 ID。

`runLane()` 和 `runLaneSet()` 要求 ID 是非空白字符串，标签和分类是字符串，`run` 是函数。读取失败或类型不符时，运行器记录 `lane-invalid-metadata`，不调用该方法，继续执行其余选中项。有效 ID 仍计为已注册；无法确认 ID 时，即使指定了 `enabled` 也记录失败，诊断占位符不计为已注册。

## 3. 运行

```bash
# 先构建 dist；pnpm vv 也会先构建
pnpm build

# 完整六阶段（默认 strict）
node packages/verification/dist/vv/cli.js all
pnpm vv

# 单独运行某一阶段（写入新的证据目录）
node packages/verification/dist/vv/cli.js detect
node packages/verification/dist/vv/cli.js test
node packages/verification/dist/vv/cli.js verify
node packages/verification/dist/vv/cli.js evaluate

# confirm / accept 读取已有证据（默认取 .vv/reports 下最新目录）
node packages/verification/dist/vv/cli.js confirm
node packages/verification/dist/vv/cli.js accept

# 生成 / 刷新检测基线
node packages/verification/dist/vv/cli.js detect --update-baseline
pnpm vv:baseline

# 机器可读摘要
node packages/verification/dist/vv/cli.js all --json
```

全部选项由 `packages/verification/src/vv/cli.ts` 的 `parseVvArgs()` 定义；配置默认读取 `packages/verification/src/vv/config.json`，自定义语料见 §7。其中需要说明的组合语义：

- `--out`：对 `all` / 独立阶段是证据输出目录，对 `confirm` / `accept` 是证据输入目录；
- `--skip`：仅 `all` 中可用的阶段调试选项，跳过必选阶段、跳过全部阶段或非 `all` 命令携带均报错；
- `--force`：清理目标证据目录中陈旧的阶段产物后再写入；
- `--approver` / `--note`：确认 / 验收批准人与备注，持久化到 manifest 与报告；
- `--strict` / `--no-strict`：覆盖配置中的严格模式（见 §6）。

退出码：

| 码  | 含义                                    |
| --- | --------------------------------------- |
| `0` | 阶段通过 / 验收 `ACCEPTED`              |
| `1` | 阶段失败 / 验收 `REJECTED`              |
| `2` | 参数、配置、证据目录或输出 / 持久化错误 |

## 4. 证据目录与链式哈希

Markdown 报告中的文本字段将 CR、LF 或 CRLF 归为空格，并同时转义反斜杠与 Markdown 定界符。验证脚本中动态生成的字符串通过 Babel 字符串字面量输出；这只适用于独立 JavaScript 源码，不适用于内联 HTML。

```
.vv/reports/<run-id>/
  run-manifest.json   # 语料 / 配置 / 环境 / git / 工作树内容 hash / 每个 case 的输入绑定
  01-detect.json
  02-test.json
  03-verify.json
  04-evaluate.json
  05-confirm.json
  06-accept.json
  summary.md          # 人类可读报告（JSON 才是权威证据）
```

`.vv/reports/` 已加入 `.gitignore`，基线 `packages/verification/src/vv/baselines/detection.json` 可以提交。

阶段产物除 `cases` 外还包含分类 lane 结果：`01-detect.json.checks`、 `02-test.json.lanes`、`03-verify.json.validations`；`04-evaluate.json` 的 `summary.lanes` 汇总三类矩阵。

### 4.1 三个哈希

```text
payloadHash   = sha256(canonicalJson(stageResult 去掉 evidence 字段))
manifestDigest = hashJson(manifest)
genesis       = sha256("cj-vv/v1:" + configHash + ":" + corpusHash + ":" + manifestDigest)
chainHash     = sha256(previousChain + ":" + payloadHash)
```

- `payloadHash` 防字段篡改；
- `genesis` 把整条证据链钉在配置、语料与 manifest 摘要上（manifest 缺失时退化为基础形式 `"cj-vv/v1:" + configHash + ":" + corpusHash`）；
- `chainHash` 防阶段替换、乱序、拼接。

规范化 JSON 使用 UTF-16 码元排序（不依赖宿主 locale），并以自有数据属性保留 `__proto__` 键；证据 payload hash 同样按自有属性计算，避免原型污染与字段遗漏；序列化遵循 JSON 的 `toJSON` 与装箱原始值拆箱语义（Date 等产物与 JSON 往返一致）；受控循环引用按 JSON TypeError 拒绝；`node:util` 品牌检查按内部品牌分类（伪造 `Symbol.toStringTag` 按普通对象处理），无效 Date 描述为 `Date(Invalid Date)` 且不抛出。`packages/verification/src/vv/validate/runtime-monitor.ts` 对每个用例独立克隆并深冻结选项，分类克隆失败与就地 mutation；重建 oracle 的同一错误比较同时核对 name / code / 规范化 message。

新运行与重跑共用 `persistStage()`：阶段文件原子替换成功后才更新内存中的链与阶段记录。新运行的 manifest 写入失败时，不发布新摘要或写入时间。规范化数组按初始长度逐项读取，不调用输入数组上的 `map`。

### 4.2 完整验证分离、语义门槛与写入原子性（P0-A）

- **严格验证器**：`packages/verification/src/vv/evidence.ts` 提供独立的 `verifyEvidenceDir()` / `collectEvidenceVerification()`，校验 payload hash、链式 hash、manifest 绑定（含 `configHash` / `corpusHash`、git / worktree 绑定）、工作树摘要版本、声明阶段完整性、确认链记录与可选外部锚点；`loadUntrustedArtifacts()` 只做受限解析，不与验证混用；`loadArtifacts()` 在返回前执行完整验证并在任何不一致时抛错。`collectEvidenceVerification()` 对 `confirm.chain` 做全量交叉校验：genesis、每步 payloadHash / evidence.payloadHash / evidence.chainHash / 重算 chainHash、阶段顺序与唯一性、上游完整性以及最终 chainHash 必须与已验证上游链一致。`executeFreshRun` 在写出全部阶段与 summary 后调用严格 `verifyEvidenceDir`（不传任何放宽 / 跳过选项），失败按 aborted 处理。缺失 / 重复 stage、envelope 篡改、manifest mutation、合成旧链、跨 worktree、symlink、损坏 JSON 与并发读取变化均失败关闭。`packages/verification/src/engine/report.ts` 的 `verifyEngineReport()` / `assertValidEngineReport()` 对 engine 报告执行同等严格校验（probe digest 重算、重复 ID、SHA-256 格式、计数形状、完整 determinism 结果集合、`determinism: "pass"` 必需 matching repetition 报告、精确 differential 共享 probe 集合、缺失 / skipped runtime 拒绝、`groups` 计数与 `proofObligations` 失败状态 fail-closed、proof-obligation 元数据与未签名完整性元数据）；显式 `expectedProbeSetHash` / `expectedConfigHash` / `expectedEnvironmentHash` 锚点即使报告状态为 `fail` 也拒绝对应的 `null` 顶层 hash，而未提供锚点的早期失败报告仍可保留缺失 hash。
- **共享 CI / CD 证据验证**：`.github/scripts/verify-evidence-run.mjs` 与 `.github/scripts/assert-stage.mjs` 不只重算外层阶段 envelope；当验证前缀到达 `confirm` 时，还要求 `05-confirm.json` 的 `chain` 存在，并与已重算的 manifest genesis、`detect → test → verify → evaluate` 四步的 payload / chain tuple 以及确认前链头逐项一致。缺失、陈旧、乱序、重复、漏步或错误 hash 即使外层 envelope 被重新计算也失败关闭。这样 clean runner、CI 阶段门禁与 CD 阶段门禁不会接受独立于上游证据的确认声明。
- **accept 证据前置条件**：`accept` artifact 仅在状态为 `pass` 时构成终端验收声明；此时 manifest 与目录必须同时包含 `detect`、`test`、`verify`、`evaluate`、`confirm` 五个上游阶段，不能靠重算自洽的 accept-only 链绕过。失败的部分运行仍可保留为诊断证据；测试：`packages/verification/src/vv/improvement-p0a-evidence.test.ts`。
- **未签名链能力边界**：`EVIDENCE_INTEGRITY_NOTICE` 与 `EVIDENCE_INTEGRITY_METADATA` 写入报告与 summary，明确未签名 SHA-256 链只能检测内部不一致与部分篡改，不能抵御可重写全部文件并重算哈希的攻击者；真实性需要签名或外部 provenance。安全边界说明见 [V&V 运行手册](vv-runbook.md) 与[引擎验证](engine-verification.md)。
- **语义硬条件**：验收的 `verify.semantic` 被列为受保护 criterion，不能 waiver；要求 `verify.coverage.ok === true`、语义计数为非负整数、`semantic.executed > 0`、`semantic.empty === 0`、`semantic.declaredSkips === 0`、`matched === executed`、`mismatched === 0`、`inconclusive === 0`。声明 semantic kind 的 differential skip 或空覆盖不再被视为完整通过；显式声明 `expectedDivergence` 的 case 必须实际验证原始 / 变换指纹分歧且满足 expected，`syntax` / `integration` 等非语义 case 的 skip 单独计入 `nonSemanticSkips`，不冒充语义跳过。证据：`packages/verification/src/vv/improvement-p0a-evidence.test.ts`（含主 / 拒绝与 waiver 绕过拒绝）。
- **原子写入与失败保留**：`writeTextAtomic()` / `writeJsonAtomic()` 使用同目录随机 `O_EXCL` 临时文件（0600）、内容 fsync、同目录 rename 与尽力目录 fsync，失败清理临时文件且不删除旧目标，拒绝 symlink / 目录目标；重跑前在证据目录内部创建 `.backup-*` 备份，成功后才丢弃，失败时恢复旧产物并写入 `aborted.json` 与失败摘要；`packages/verification/src/vv/cli.ts` 也持久化部分运行的 `aborted.json`。`--out` 路径必须位于 cwd realpath 内，根路径与任何已存在祖先都拒绝符号链接，且不得逃逸 cwd。测试运行器对畸形 / 小数 / 负数计数、异常子进程退出与缺失报告给出结构化失败。

`confirm` 会独立重算 payload / chain，并检查每份产物的 `meta.configHash`、`meta.corpusHash` 与 manifest 一致。 `accept` 再用 `confirm.evidence.chainHash` 独立校验一次。确认阶段自己的
详细链信息（genesis、逐步 payload / chain、参与阶段）保存在 `05-confirm.json` 的 `chain` 字段；`evidence` 字段统一由证据写入器维护。

第九轮起，独立运行的 `confirm` / `accept` 若发现 manifest 的 `configHash` / `corpusHash` 与当前上下文不一致，会直接失败关闭且不重写既有证据；一致时重跑会先清理该阶段之后的陈旧阶段产物（例如重跑 `confirm` 会移除 `06-accept.json`）并从 `manifest.stages` 中剔除，再以 manifest 记录的哈希（缺失时回退到当前上下文）重绑链。

git 元数据在 git 命令不可用（例如受限沙箱）或仓库无提交时可在采集阶段记录为 `available: false` 与原因，但不会伪造 commit 绑定；第八轮起，此类 manifest 在 `validateManifestDocument()` 与 `confirm` / `accept` 绑定的校验中失败关闭，并要求 `environment.git.available === true` 且 commit 非空、`environment.worktree.available === true` 且 hash 与 `contentHash` 一致。

manifest 的 `contentHash` 是 tracked + untracked（遵守 `.gitignore`）文件的路径与内容摘要哈希。`git-binding` 只能发现 commit 变化；同一 commit 下文件被改写（例如未提交的工作区改动）由 `worktree-binding` 捕获：`confirm` 与 `accept` 都会重新采集 git / worktree 绑定并重算内容哈希，缺失、不可用或不一致即失败。本地实时写入的 `${CLAUDE_PROJECT_DIR}/`、`.open-ontologies/` 不计入，避免证据在运行中自行漂移。排除基线文件后的工作树哈希由 `packages/verification/src/vv/harness/environment.ts` 的共享 `collectWorktree(cwd, excludedPath)` 计算，沿用与普通工作树相同的父目录 symlink 逃逸 / realpath / 读取错误检查；`packages/verification/src/vv/evidence.ts` 不再保留重复实现。工作树摘要使用版本标识 `cj-worktree-v2`，每个条目显式记录 `kind`（`file` / `symlink` / `issue`）：普通文件哈希原始字节，符号链接仅哈希链接文本且不跟随目标，读取失败、路径逃逸等问题以 `issue` 条目进入摘要并记录原因。旧版本摘要（缺少或不是 `cj-worktree-v2`）以及问题条目在 `confirm` / `accept` 当前环境重验时分别以 `worktree-digest-version-mismatch` / `worktree-entry-issue` 失败关闭；旧证据必须重新生成完整证据链，禁止拼接不同摘要版本的阶段产物。每个阶段产物的 `evidence.worktreeDigestVersion` 同样绑定 `cj-worktree-v2`，`confirm` / `accept` 会拒绝缺失或不匹配的旧版阶段产物；独立 `confirm` / `accept` 在改动或重绑任何证据前先校验 manifest、全部已加载阶段产物（包括 `confirm` 会清理的下游阶段）的摘要版本，并按未修改的 manifest 校验每个既有阶段产物的信封、`payloadHash` 与 `chainHash`（含最后一个产物，避免无下游步骤掩盖篡改），任一不匹配直接失败且不重写 manifest / 阶段文件；预检失败会同步重算摘要计数、需求 / 准则状态、`requirements-traceability` 检查并去重失败项。`rebaseExistingChain` 也拒绝跨摘要版本或链不匹配的产物，CI 的 `assert-stage.mjs` 同时要求 manifest 与阶段产物声明 `cj-worktree-v2`。

### 4.3 schema 版本注册表（P1-F）

- **schema 版本注册表**：分散的 `schemaVersion` / `version` 标识登记在 `packages/core/src/schema-versions.ts` 的 `SCHEMA_VERSION_REGISTRY` 与兼容矩阵（含 engine 报告 / 失败证据、reconstruction benchmark / real-corpus、performance report、V&V 失败证据 / P1-D bundle / aborted status 与 test-files baseline 等）；只接受登记当前版本，未知 kind / 旧版本 / 未来版本失败关闭，仅历史可选输入 `analysis.dynamic` / `analysis.trace` 缺失版本迁移为 1。CLI 公共错误码、JSON error envelope 与默认关闭的 event sink 见 [CLI 契约](cli.md) §7；`packages/cj` 是稳定 facade，`@cj/*` 为 private 0.0.0 内部 / experimental 包。证据：`packages/verification/src/improvement-p1f-contracts.test.ts`、`packages/verification/src/improvement-p1f-cli.test.ts` 与 `packages/verification/src/improvement-p1f-boundary.test.ts`。

## 5. 各阶段契约

### 5.1 检测 Detection

只做静态、结构性检查，不重复 `verify` 的运行时差分。finding code、严重级别与触发条件以 `packages/verification/src/vv/stages/detect.ts` 为准；基线启用时，基线缺失（`baseline-missing`，仅 `--update-baseline` 时降为 info）或基线不是合法文档（`baseline-invalid`）都按 error 处理，漂移检测不会因没有基线而被静默关闭。

体积使用**压缩 AST 重新生成后的字节数**，避免 pretty-print 噪声。 `detect.baseline.failOnDrift: true` 时，配置失配与输出漂移升级为 warn 并在 strict 之外也直接阻止阶段通过；语料输入变化仍为 info（它是可评审的语料更新，
不是回归）。
严格模式下 warn 也会导致阶段失败（`strict && detect.failOnWarnings`）。基线 case 查找与检查聚合只使用自有属性 / Map 安全键（`__proto__`、`constructor` 等名称不会借原型链误判或污染 `Object.prototype`）。

检测阶段同时执行代码质量 lane（`CHECK_LANES`，通过条件见 `packages/verification/src/vv/checks/` 下各 lane 的实现）。任一 lane 缺失、崩溃或失败都会让检测阶段失败。lane 的结果写入 `01-detect.json` 的顶层 `checks`。

第六轮加固补充：配置合并 / 校验拒绝 `__proto__` / `constructor` / `prototype` 键、非对象 override、未知 `confirm.requireUpstream` 与空白 waiver；证据路径拒绝绝对路径 / 逃逸与未知 stage，畸形 JSON 不视为存在；`packages/verification/src/vv/harness/execute.ts` 使用 null-prototype 沙箱与 context-realm 包装阻断 `constructor.constructor` 逃逸；`stable.ts` 区分稀疏数组空洞与 `[]` / `[undefined]`；detect 的不可解析输入不再崩溃且 baseline 更新使用注入时钟并校验 schemaVersion；corpus 校验 `expected.value` 字符串、capabilities 布尔与已知 options 字段；verify 缺 expected value 失败；test / accept 最低测试数使用 `executed`；confirm 要求当前语料全部有 verify 记录、仅 COST 的 skip 按成本证据接受且其余优化 skip 不算通过、manifest 有 git 信息但当前不可用或 commit 不同失败；accept 校验各必需 artifact 的 presence / payloadHash、content/git 绑定、`verify.semantic` 的 matched/executed/validation 计数与 waiver 到期边界 `expires <= now`；standalone confirm/accept 绑定当前环境，空或全量 `--skip` 拒绝；lint lane 拒绝畸形报告 / spawn 错误 / 非零无诊断，syntax 配置 JSON 缺失失败；worktree hash 拒绝越界路径并哈希 symlink target；transform 缓存键包含源码 SHA-256；scoreboard 拒绝空集合并正确处理箭头 / 函数表达式 decoder；runtime-monitor 对每个用例克隆深冻结选项并按身份/值快照识别内建变更。

`check/ontology` 需要 `open-ontologies` CLI 在 `PATH` 上（或通过 `OPEN_ONTOLOGIES_BIN` / `check.ontology.binary` 指定）。CI 固定安装 `v2.1.0` 的 `open-ontologies-x86_64-unknown-linux-gnu` 并校验 SHA-256；本地可用同一 release 中对应平台的二进制（不强制该版本，低于 v2.1.0 时以实际命令支持为准）。工具缺失是 **fail-closed**：不会跳过。`check/ontology` 查询并校验 `cj:sourceFile`；`packages/verification/src/ontology-facts.test.ts` 还解析事实中的源码 / 测试证据路径（包括仓库内简写、通配和相对引用），未解析的证据不会被当作当前支持。

`test/accept` 的门禁使用显式 `executed`，并拒绝 pending / todo 测试；`confirm` 还校验 manifest 中每个 case 的 kind、源码 hash、options hash 与 capabilities 绑定。

`packages/verification/src/vv/baselines/api.json` 记录公共 API 的 type / arity；有意变更后需更新
基线（`captureApi()` 会生成当前快照），否则 `check/api-compat` 会按
破坏性变更拒绝。基线文档必须满足 `schemaVersion === 1` 与完整 entry 形状，畸形 / 陈旧基线以 `api-baseline-invalid` 失败关闭；导出比较只使用自有属性（`__proto__` 导出不会借原型链误判）。重建 refuse 用例比较要求两侧输出均为字符串且未抛出（`sameOutputCode`），缺失输出不再以 `undefined === undefined` 冒充未改变。

### 5.2 测试 Testing

执行 `node_modules/vitest/vitest.mjs run --reporter=json`，要求：

- 退出码 `0`；
- JSON reporter `success === true`；
- `numFailedTests === 0`；
- 实际执行的测试数不少于 `config.test.minTests`（阻止批量删测试）；skipped / todo 同时要求为 0。

执行数只计明确通过或失败的测试，不能从总数减去 pending / todo 推算：工作进程中断时，未启动的测试可能没有计入 pending。成功报告的总数必须与完成数和逐文件断言数一致。测试阶段在启动 runner 前读取总下限和逐文件基线，运行中修改的下限不会影响本次判定。失败测试的文件、标题、错误信息会写入产物。

低层 `runVitest()` 不依赖调用方是否经过配置校验：它在启动子进程前独立拒绝非正数、非有限数、小数或超出安全整数范围的 `timeoutMs` / `minTests`，以及包含非字符串值的 `extraArgs`，并返回结构化的 `invalid-test-options` 失败。这样直接调用或注入 runner 也不能用无效下限让零测试执行伪装成通过。

测试阶段同时执行分类 lane（`TEST_LANES`，各自内容见 `packages/verification/src/vv/test-lanes/` 下的实现）。

单元 / 模块 / 接口 lane 复用同一次 vitest JSON 结果，不重复启动套件；套件结果不可用时这些 lane 直接失败，不再以 `skip` 放行。 lane 结果写入 `02-test.json` 的顶层 `lanes`。

### 5.3 验证 Verification

`reconstruction.count`、`seed`、`bound` 在配置加载时必须是正安全整数，避免 JSON 数值舍入后才在重建基准运行时失败。

每个 case 执行的检查：

| check               | 内容                                                |
| ------------------- | --------------------------------------------------- |
| `parse-output`      | 输出能用相同 `sourceType` / parser plugins 重新解析 |
| `directives`        | 所有 Program / Function directive prologue 结构一致 |
| `deterministic`     | 同一输入重复变换得到相同 `outputHash`               |
| `idempotent`        | `deobfuscate(output) === output`                    |
| `differential`      | 原程序与输出在隔离 vm 中的执行指纹一致              |
| `expected-behavior` | 声明式分歧 case 的预期新行为匹配（validation）      |

验证阶段同时执行验证驱动 lane（`VALIDATE_LANES`，样本数与阈值见 `packages/verification/src/vv/validate/` 下各 lane 的实现与 `packages/verification/src/vv/config.ts` 的 `DEFAULT_CONFIG`）。其中四条 lane 的契约是语义性的，不属于可从类型读出的内容：

- `validate/static-analysis`：输出不得新增自由变量或顶层绑定；一个用例都没有检查（`no-cases-checked`）同样按失败处理。
- `validate/restore`：`restoreProgram` 的完成值 / 异常 / 日志 / 微任务 / delay-0 定时器 / 执行后状态重放指纹必须一致，截断判 inconclusive（两侧稳定且两侧均为 `asyncOnlyTruncated` 时可按指纹判 `equivalent` / `different`）；`evidenceHash` 出现时必须为 `sha256:<hex>`。
- `validate/clean`：`cleanBundle`（含 sandbox）的 `verified` 必须最终等价且 `audit.prepare` 可审计、lint 通过；`reverted` 必须原样返回输入且 `guarantees` 为空。
- `validate/reconstruction`：成对 `(original, obfuscated, config)` 语料上证明规范形精确恢复、V8 / QuickJS / reference 三 oracle 一致（逐方向不适用时记 `oracleApplicable: false` 且 oracle 结果为 `null`，从 oracle 分母与门禁中跳过）、Z3 证书可独立重证明且 caller bound 不小于证书边界；绑定 `corpusHash` / `configHash`。Phase 3 capability 的 open 指标只报告证据，不作为该能力指标的门禁；gated 指标必须通过。第六轮加固：oracle 基础设施错误 / 截断 / 超时不再按相同 `{ok:false}` 匹配成功，证书校验假设与 caller bound（需正数整数），provenance 哈希绑定实际内容，benchmark `corpusHash` 覆盖全部用例，real-corpus 读取时校验 manifest 字节数与 SHA-256 并拒绝越界路径；statistical / static-analysis / engine / clean / restore / rebuild / optimization / reconstruction lane 的静默跳过均改为失败关闭，runtime-monitor 逐用例检测选项与内建摘要 mutation。

`audit.adjudication` 的证据契约见 §5.3.1；A01–A10 的断言见 [混合分析与优化规格](hybrid-analysis-optimization-spec.md)。

lane 结果写入 `03-verify.json` 的顶层 `validations`。

#### 5.3.1 裁决证据断言（`validate/rebuild` / `validate/restore`）

`validate/restore`（以及 `validate/rebuild` 对 `rebuildBundle` 的聚合）在等价检查之外
还必须断言 `audit.adjudication` 的证据契约；任一断言失败都按 lane 失败处理，不能以 `skip` 放行。
共享断言实现位于 `packages/verification/src/vv/validate/adjudication.ts`：

- **summary 形状**：`schemaVersion === 1`；`hash` 匹配 `^sha256:[0-9a-f]{64}$`； `summary` 含 `total` / `accept` / `reject` / `defer` / `conflicts` / `suppressed` / `truncated`；计数为非负 integer，`truncated` 为 boolean；`total === accept + reject + defer`；`suppressed > 0` 当且仅当 `truncated === true`。
- **full 形状**：`adjudication: "full"`（CLI 为 `--decisions`）时 `decisions` 必须是数组，
  按 `anchorId` 字典序排序，且每条含 `anchorId` / `pass` / `kind` / `nodeType` / `start` / `end` / `ordinal` / `verdict` / `check` / `code`；`anchorId` / `pass` / `kind` / `check` 为非空 string，`code` 为 string 或 `null`，`start` / `end` 必须同时为 `null` 或同时为有序非负 integer（`end >= start`；非对称、负值、倒置或非整数一律失败关闭且不参与 anchor 重算，见 `packages/verification/src/refine-vv-gates.test.ts`），`ordinal` 为 integer，`verdict` ∈ `accept` / `reject` / `defer`。 summary 模式不得带 `decisions` 数组；summary 与 full 模式的 `summary` 和 `hash` 必须完全一致。
- **hash 绑定与确定性**：同一 fixture 三次运行，`hash`、`summary` 与排序后的 `anchorId` 列表完全一致。改变 binding 必须改变 `hash`：
  - `validate/restore` 验证不同 `inputHash` 与不同运行时配置（`configHash`）会改变 hash，并断言局部 reject 语义；
  - `validate/rebuild` 验证不同 `inputHash` 与不同 `sourceType` 会改变 hash；
  - decision 单元测试对 `inputHash` / `outputHash` / `configHash` / `environmentHash` / `resolvedSourceType` / `stopReason` / `converged` 逐字段验证 hash 敏感性。
  - `adjudicationFindings()` 通过同一次审计的隐藏证明载荷（或显式 full decisions + binding）重算 `DecisionAudit.hash`；缺少重算材料、任意合法格式 hash、决策内容变更或 binding 变更均失败关闭。
- **证据 envelope 与阶段顺序**：`loadArtifacts()` 必须校验每份阶段文件的 `evidence.schemaVersion`、`stage`、`artifact`、`payloadHash`、`chainHash` 与 `writtenAt`；`confirm` / `accept` 再独立重算 payload / chain，避免把 envelope 字段本身作为信任根。`createEvidenceWriter()` 只接受 manifest 声明的阶段且按 `STAGE_ORDER` 追加，重复、乱序或未声明阶段直接拒绝。
- **evidenceHash 格式**：可选字段；出现时必须匹配 `^sha256:[0-9a-f]{64}$`（小写 hex），且必须等于 evidence 内容的规范化哈希，由 `adjudicationFindings()` 直接校验。fuzz、scalar 与 verified reduction 的裁决统一使用 `sha256:<hex>`； `audit.equivalence.evidenceHash` 自身仍是裸 hex，只有裁决字段会被规范化。`packages/restore/src/model/decision.ts` 在 `evidence` 存在时直接由 `sha256:${hashJson(evidence)}` 派生 `evidenceHash`；调用方提供的哈希会先校验格式，随后以 evidence 内容的规范化哈希为准。
- **局部 reject 语义**：`summary.reject > 0` 不得被当作全局失败；只有 `audit.status` / `audit.rejection` 决定是否 `reverted` / `unverified`。 `status: "verified"` 的结果可以携带 pass 级 reject；`validate/rebuild` 与 `validate/restore` 都用 `var top = 1; top;` 这类 fixture 断言 `verified + rejection === null + summary.reject > 0` 同时成立。
- **预算**：截断只允许减少序列化的 `decisions`，不得改变 `summary` 计数；
  相同输入与配置下 `hash` 必须保持稳定。

`test/interface` lane 另需覆盖 CLI：`--decisions` 只允许出现在 `rebuild` / `restore` / `clean`，映射为 `adjudication: "full"`，未传时不注入该选项。

差分执行指纹包含：

- 完成值（保留 `undefined` / `NaN` / `-0` / bigint / Map / Set / 循环引用）；
- 异常 `name + message + code`（去掉行列号）；
- `console.*` 输出顺序与内容；
- 是否超时。

比较有明确的深度 / 条目上限（`execute.maxDepth` / `execute.maxEntries`）。
一旦发生深度截断、条目截断、循环引用或读取属性抛错，`execute` 会返回 `truncated: true`，`differential` 以 `comparison-truncated` 失败，并计入 `semantic.inconclusive`。**无法完整比较时不会默认为等价**——这是严格 V&V 的 fail-closed 语义。

验证阶段的 `03-verify.json` 还写入 `differential` 汇总：`planned`（参与差分的 case 数）、`executed`（实际比较数）、`skipped`（声明式不可执行）、`empty`（两侧都无返回值 / 日志的空样本）与 `coverage`（执行数 / `minDifferentialCases`）。`restoreProgram(..., { fuzz })` 的 fuzz 差分报告同样记录 `planned` / `executed` / `skipped` / `empty`。同一候选在等价验证通过后若 fuzz 找到完整执行的可信反例，strict 模式回退原程序并以 `check: "differential"` / `code: "behavior-mismatch"` 拒绝；`incomplete`、超时与预算跳过不计入反例。

隔离边界：`node:vm` context 只暴露标准内建与最小 `console` / `atob` / `btoa`，没有 `require` / `process` / 网络 / 定时器；每次执行都有 timeout。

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

这类 case 记为 `skip`，不计入差分覆盖率。`semantic.executed` 必须达到 `config.verify.minDifferentialCases`，否则整个阶段失败——避免“没有验证也
算通过”。

`--decode-strings` 是有意改变语义的启发式能力。语料必须同时声明 `capabilities.differential: false` 和 `expected`，由 `expected-behavior` 校验新行为是否正确；内置 case `decode-strings/base64-heuristic` 是范例。

### 5.4 评估 Evaluation

收集并裁决：

- 变换覆盖率：`transformed / unchanged / errors`（按压缩 AST hash 判断，
  纯格式化差异不算变换）；
- 体积：输入 / 输出压缩 AST 字节数、delta、delta%；
- 性能：transform 的 mean / median / p95 / max；
- 残留特征：十六进制字面量、`!0/!1`、字符串计算成员、`RegExp()` 构造、 `atob`、`String.fromCharCode`、switch 语句等的前后计数与消除率；
- 与 verify 联动的语义 / 幂等 / 确定性通过率；
- 0–100 质量评分（仅在对应指标可用时计入权重）。

阈值以 `packages/verification/src/vv/config.ts` 的 `DEFAULT_CONFIG`（`evaluate.thresholds`）为准；`packages/verification/src/vv/config.json` 只记录本仓库覆盖。

可比较样本的输入紧凑字节合计为零时，体积变化率不可计算：`maxSizeDeltaPercent` 记为 `skip`，评分排除该项权重，报告显示 `n/a`。输入非空且体积未变仍记为 `0%`。

缺少 verify 证据时，语义 / 幂等 / 确定性阈值记为 `skip`；语料里没有残留
特征时 `minResidueReductionRate` 也记为 `skip`（不再用 100% 冒充有数据）。第八轮起任何 `skip` 阈值都会让 evaluate 失败，不再限于 strict 模式——门禁不可用时不得当作通过。

### 5.5 确认 Confirmation

检查项由 `packages/verification/src/vv/stages/confirm.ts` 定义。第八轮起 `git-binding` 与 `worktree-binding` 均失败关闭：manifest 缺少可用 git commit、worktree/contentHash 或在 confirm / accept 时重新采集的 git 或工作树哈希不一致都会失败（语义见 §4）。

需求追溯矩阵：

| ID              | 需求                                                  |
| --------------- | ----------------------------------------------------- |
| `VV-SEM-1`      | 输出与原程序语义等价（声明式分歧除外）                |
| `VV-IDEM-1`     | 去混淆幂等                                            |
| `VV-DET-1`      | 相同输入产生相同输出                                  |
| `VV-SYN-1`      | 输出始终可解析                                        |
| `VV-DIR-1`      | directive prologue 语义不变                           |
| `VV-SAFE-1`     | 不引入新的全局污染 / eval / with / 危险构造           |
| `VV-EVID-1`     | 证据完整、未篡改、可复现、绑定配置与语料              |
| `VV-CHECK-1`    | 代码质量检查 lane 全部执行并通过                      |
| `VV-TEST-1`     | 测试 lane 全部执行并通过                              |
| `VV-VALIDATE-1` | 验证驱动 lane 全部执行并通过                          |
| `VV-CLEAN-1`    | clean 路径具备输出 lint 与 ATDD 验收证据              |
| `VV-CLEAN-2`    | 沙箱前导与一站式 clean 不变量由 `validate/clean` 验证 |

矩阵本身以 `packages/verification/src/vv/stages/confirm.ts` 的需求列表为准，其中还包含混合分析与优化规格的 HA / OP / VV-01 / VV-02 / A01–A10 行。

### 5.6 验收 Acceptance

验收 criterion 定义在 `packages/verification/src/vv/stages/accept.ts`（基于已有证据，不重新执行语义验证，但会重新采集当前 git / worktree 绑定并核对 evidence binding），覆盖六类：证据完整 / 绑定 / 链（`evidence.*`）、检测与测试门禁（`detect.clean`、`test.green`）、语义（`verify.semantic`）、阈值（`evaluate.thresholds`）、确认与需求（`confirm.integrity`、`requirements.traceability`）以及分类 lane（`check.categories`、`test.categories`、`validate.categories`、`clean.*`）。其中 `detect.clean` 在 strict 下要求检测阶段 0 warn（`check/static`、`check/dead-code` 的预算内 advisory 警告不计入）。

第八轮起，被配置显式关闭或 configured lanes 为空的分类不再视为通过：`laneCriterion` 与 `clean.*` 失败，confirm 的 `VV-CHECK-1` / `VV-TEST-1` / `VV-VALIDATE-1` 及 `VV-CLEAN-*` 需求记为 `not-covered` 或失败；只有显式启用并全部通过的配置才能验收。

P0-A 起，`verify.semantic` 成为不可 waiver 的受保护硬条件：semantic coverage 必须非空（`executed > 0` 且 `coverage.ok === true`），`semantic.empty` 与 semantic kind 的 declared differential skips 必须为零，matched 必须等于 executed，mismatched 与 inconclusive 必须为零；相关计数必须是非负整数且与 `verify.coverage.executed` 一致。声明 skip 或空覆盖会显式失败，不再伪装为完整通过；`expectedDivergence` case 通过原始 / 变换指纹必须分歧且匹配 expected 纳入已执行验证，`syntax` / `integration` 等非语义 skip 单独记录为 `nonSemanticSkips`。

任一失败且没有有效豁免，输出 `REJECTED`，退出码 1。

豁免格式（`packages/verification/src/vv/config.json`）：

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
（`waiverInvalid: true`），且第八轮起配置校验会直接拒绝未知 waiver 键、无效 ISO 日期与受保护 criterion（`evidence.*` / `confirm.integrity` / `requirements.*` / `verify.semantic` / `clean.*`），运行期 `waiverInvalid` 仅作为纵深防御。豁免只对失败的 criterion 生效，并记录在 `06-accept.json`。

- 第七轮加固补充：`packages/verification/src/vv/checks/output-lint.ts` 拒绝全量转换失败 / 跳过导致的空 lint 结果；`api-compat.ts` 要求非空 `library` / `cli` 表面并校验 arity；`lint.ts` 校验诊断条目与退出码归因；各质量 lane 将解析失败记为 `parse-error` 失败；`lanes.ts` 校验 lane 返回形状、汇总 `warning` 严重度、拒绝缺失 summary 与空 enabled 集；`test-lanes/{differential,compilation,fuzz,property}.ts` 要求非零覆盖与有效配置，`corpus-floor.ts` 拒绝空基线 / 非正计数，`suite-groups.ts` 精确匹配相对路径；`packages/verification/src/vv/harness/execute.ts` 清洗文件名与 `file:line:col`、严格校验 base64 与受限日志数；`packages/verification/src/vv/harness/environment.ts` 区分 worktree 读取原因并记录已安装工具版本 provenance；`packages/verification/src/vv/harness/stable.ts` 拒绝 undefined / bigint 等非 JSON 根；`packages/verification/src/vv/harness/static-analysis.ts` 显式暴露生成 / 选项失败；`packages/verification/src/vv/validate/formal.ts` 为 Z3 设置超时 / 资源上限并要求最低法则 / 抽查覆盖；`packages/verification/src/vv/validate/simulation.ts` 拒绝畸形 expected / minimum 并记录分歧 provenance；`fixture-execution.ts` 为所有 evaluate 入口加超时并安全读取非 Error 抛出值；`transform-assertions.ts` 拒绝空片段 / 标记并要求等价证据与重放稳定性；`packages/verification/src/engine/report.ts` 校验运行时状态 / 计数 / 共享探针存在与 CLI 参数；`packages/verification/src/engine/sandbox-fixture.ts` 保留原始错误并附加 dispose cause。`packages/verification/src/reconstruction/fidelity.ts` 修正数组与非数组距离、regexp / 精确数值 token 与解析错误 fail-closed；`cli-output.ts` 强制序列化字符串与非零失败退出；`packages/verification/src/reconstruction/cases/contract.ts` 校验 seed / index 并对所有生成变体验证；`packages/verification/src/rebuild/helpers.ts` 的 `expectSameBehavior` 要求 ok 且未截断 / 超时；`optimization/*benchmark.ts` 严格校验参数、限制子进程资源并传播失败。
- 第八轮加固补充：`packages/verification/src/vv/config.ts` 固定 `schemaVersion === 1`，要求 `verify.minDifferentialCases`、`test.minTests` 为正整数，启用 lane 列表非空且无重复 / 空白项，`confirm.requireUpstream` 为有序且唯一的上游子集，基线路径必须为仓库相对且不得逃逸；受保护 criterion（`evidence.*` / `confirm.integrity` / `requirements.*` / `verify.semantic` / `clean.*`）不可 waiver。`packages/verification/src/vv/evidence.ts` 把 manifest 摘要绑定进 genesis / chain，校验 manifest schema / runId / 时间戳 / 哈希 / stages / options / environment（含 git commit、worktree hash 与 contentHash 一致）与逐 case hash；`stages/{detect,verify,test,confirm,accept}.ts` 对 manifest 缺失、篡改、路径逃逸、基线语料 hash 漂移 / 删除 case、跳过或缺失的 lane 与 requirement 一律失败关闭，`clean` 需求（`VV-CLEAN-1` / `VV-CLEAN-2`）始终登记，lane 禁用时记为 `not-covered`；`optimization` 的 HA / OP / VV-01 / VV-02 / A01–A10 行仅在 `validate.enabled !== false` 且配置包含 `validate/optimization` 时追加，未启用则省略；启用后的 skip 需求仍失败（COST skip 仍按成本证据接受）。`packages/verification/src/optimization/{cfa-scale-benchmark,investigate-bundle-benchmark}.ts` 严格解析参数与上限，并把请求身份（file / module / sha256 / bytes / repeat / legacy）绑定进子进程结果行。`packages/verification/src/vv/cli.ts` 拒绝非 all 命令的 `--skip`、必选阶段跳过与全跳过，部分 all 运行不得通过，`--force` 清理陈旧阶段产物，confirm / accept 必须加载 manifest 并持久化新产物 / 摘要 / approver / note，输出异常或持久化失败返回退出码 2；检测基线刷新仅在 detect 成功时写入并刷新 manifest worktree 绑定。`packages/verification/src/vv/harness/{execute,environment}.ts` 对渲染值 / 日志 / 错误 / base64 大小与深度设限、配置 RangeError 在执行前抛出、工作树哈希拒绝父目录 symlink 逃逸并按链接文本保留叶 symlink；`checks/{syntax,output-lint}.ts` 中 syntax 允许以 `..` 开头但仍在 cwd 内的文件名，output-lint 对跳过 / 非字符串 transform 记 `output-lint-transform-failed` / `output-lint-non-string-output`；`packages/verification/src/vv/validate/formal.ts` 要求已证明法则与通过抽查达到最低覆盖并处理求解器错误 / 哈希释放；`reports` / `scoreboards` 对转义与失败退出码失败关闭；`packages/verification/src/vv/validate/simulation.ts` 只把非分歧且模型 / 输出均匹配的 case 计入最低覆盖，`packages/verification/src/vv/validate/reconstruction.ts` 与 reconstruction CLI 跳过不适用的 oracle 方向。
- 第九轮加固补充：`packages/verification/src/vv/cli.ts` 对既有证据运行 `confirm` / `accept` 时，manifest 的 `configHash` / `corpusHash` 与当前上下文不一致则失败关闭且不重写证据；一致时清理该阶段之后的陈旧阶段产物与 `manifest.stages` 记录，再按 manifest 记录的哈希（缺失时回退当前上下文）重绑链。`packages/verification/src/vv/evidence.ts` 与 `packages/verification/src/vv/harness/environment.ts` 共用 `collectWorktree(cwd, excludedPath)` 处理基线排除工作树，保留相同的 symlink 父目录逃逸 / realpath / 读取错误检查。`packages/verification/src/reconstruction/benchmark.ts` 按方向判定 oracle 适用性：至少一个方向适用且所有适用方向结果为布尔值的用例进入 `oracleApplicableCases` / 分母，`oraclePasses` 要求所有适用方向为 `true`，两个方向都不适用的用例（如 capability case）整体排除；indirect accept 用例记录 `passOutputDiffers`（来自 `passEvidence.outputDiffers`）。`packages/verification/src/optimization/cfa-scale-benchmark.ts` 要求子进程测量行的 `legacy` / `requestedNodes` / `repeat` 与父请求身份一致，否则记为失败行。

## 6. 严格模式

默认 `strict: true`：

- 检测阶段的 warning 会导致失败；
- 验收要求检测阶段 0 warning；
- 缺失上游证据、缺失 manifest、未覆盖的需求一律失败；
- `test.minTests` 防止“删掉测试让门禁变绿”：默认值在 `packages/verification/src/vv/config.ts` 的 `DEFAULT_CONFIG`，本仓库的覆盖在 `packages/verification/src/vv/config.json`（实际测试数以本次 `pnpm vv` 报告为准）。删减测试不一定要求调整此总下限；若确需下调，必须说明理由并审查。
- 测试清单与逐文件下限：`packages/verification/src/vv/test-lanes/corpus-floor.ts` 按与 `vitest.config.ts` 相同的发现规则（`packages/verification/src/**/*.test.ts`，排除 `node_modules`、`dist`、`.git`、`.claude`、`.orca`、`coverage`）生成实际测试文件集合，并与 `packages/verification/src/vv/baselines/test-files.json` 双向比较。
  - 候选 / 默认模式（本地 `pnpm vv` 与 `vv-candidate`）：要求登记集合与实际发现集合完全一致；未登记的新文件报 `unregistered-test-file`，已登记文件消失报 `missing-test-file`，测试数低于记录下限报 `test-file-budget`。
  - 可信模式（`vv-trusted` 的 `Run six-stage V&V` 步骤显式设置 `CJ_VV_TRUSTED_BASELINE=1`）：按 base 清单继续检查既有登记文件与数量下限；候选新增、base 清单尚未登记的测试文件不视为删除或降额。删除或重命名涉及既有可信下限的文件前，必须先完成基线迁移审查。
  - 初始清单盘点与更新理由：更新前基线登记 98 个文件，实际发现 240 个（142 个未登记、0 个已登记文件缺失，既有下限均未低于记录）；因此将全部发现文件纳入清单，既有 98 项下限保持不变，新文件按真实 Vitest JSON 报告的已执行测试数登记（包括 WP10 性质测试与 WP11 变异验证测试）。新增的清单正反例测试文件 `packages/verification/src/vv/test-manifest.test.ts` 同样登记后为 241 项；后续变更（如计划 1）继续刷新清单，当前登记文件与逐文件下限以 `packages/verification/src/vv/baselines/test-files.json` 为准。
  - 刷新流程：新增测试文件后，先运行完整 Vitest JSON 报告，再用 `packages/verification/src/vv/test-manifest-cli.ts` 生成 / 刷新清单（dry-run 去掉 `--write`）。刷新函数 `refreshCorpusFloorManifest` 保留既有逐文件下限、只为新发现文件写入实际计数，并拒绝删除已登记文件、下调既有下限或使用与发现集合不一致的报告；若需下调下限或移除文件，必须在同一次改动中显式调整基线并说明理由。
  - 并行精修批次（2026-12-20）：`check/ontology` 要求 validate / lint / SHACL 结果显式 well-formed（`ok:true`、lint `issue_count:0` + 空 `issues`（`ok` 若存在必须为 true，兼容 open-ontologies 省略 `ok` 的实际输出）、`conforms:true` 与合法 issue / violation 数组），缺失或畸形结果失败关闭；`check/output-lint` 与 `packages/restore/src/output-lint.ts` 校验诊断条目 / labels 形状并按 oxlint 退出码 0 / 1 与诊断数量一致性做 fail-closed 归因；`packages/verification/src/vv/test-lanes/tiers.ts` 要求报告 lane 集合与 tier 定义精确相等（拒绝缺失 / 未知 / 重复 lane）；`packages/verification/src/vv/test-lanes/coverage.ts` 拒绝 `__proto__` / `constructor` / `prototype` 覆盖键；`packages/verification/src/vv/test-lanes/helpers.ts` 与 `packages/verification/src/vv/validate/rebuild.ts` 将超时结果视为不可比较而非匹配差分；可信 harness 检查先把 `git ls-files -v` 物化到 `RUNNER_TEMP` 再 grep，避免 `pipefail` + SIGPIPE 失败开放。
  - 第三轮并行精修批次（2026-12-20）：`verify` 阶段差分同样拒绝超时结果（`comparison-timeout` / `comparison-truncated` 计入 inconclusive 并失败）；`accept` 对每个必需阶段校验 evidence envelope、要求链步骤精确覆盖全部五阶段顺序、校验 test / evaluate / confirm 计数形状与一致性，并要求 confirm 的必需 requirement ID 集合精确完整通过；质量 lane 对缺失 / 拼写错误的配置源根报告 `check-root-missing` 并失败（空 roots 仍表示无意扫描）；`test/property` lane 要求非恒等 / 非仅格式化输出并验证折叠形态，恒等或仅格式化变换失败。

    ```bash
    pnpm build
    node node_modules/vitest/vitest.mjs run --reporter=json --outputFile=.vv/test-report.json
    node packages/verification/dist/vv/test-manifest-cli.js --report .vv/test-report.json --write
    ```

“strict” 是**语义**门的零容忍，不是把代码质量 lane 的所有 advisory 警告都归零： `check/static` 与 `check/dead-code` 各自按 `maxWarnings` 预算判定， `check/code-smell` 按 soft 预算告警、只在 hard 线失败。只有 `detect` 阶段
的语义 warning（漂移、体积、特征增长）和 `check/lint` 的 0 warning 门禁
会让 strict 运行失败；预算内的 static/smell 警告不会。

`--no-strict` 只关闭 warning 的失败语义；证据完整性、篡改检测、语义验证
仍然是硬约束。

## 7. 语料

默认语料：

- `packages/verification/src/vv/corpus/builtin.ts`：覆盖所有 pass 的小型语义 case；
- 若仓库存在 `sample/mssdk.min.js`，自动追加 `integration/target-bundle`，声明为
  不可差分执行（需要宿主环境），但仍参与解析、directive、幂等、确定性、
  体积和残留评估。

自定义语料（JSON 或 ESM 默认导出），字段以 `packages/verification/src/vv/corpus/index.ts` 的类型为准：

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

`id` 参与 corpusHash；`expected.value` 是预期执行完成值（字符串形式的 `describeValue`），
同时是 `validate/simulation` 的模型预言机：普通 case 会先校验
模型与原程序一致；`capabilities.differential: false` 的声明式分歧 case 只校验输出（原程序本应不同）。

新增语料的原则：

1. 自包含、确定性、无 IO；
2. 至少覆盖一个 pass 的关键安全边界；
3. 不可执行的 case 必须声明原因；
4. 有意改变语义的能力必须写 `expected`，不能靠“跳过”隐藏；
5. 更新语料后运行 `--update-baseline`，并审查 `output-drift`。

## 8. 基线

基线把“同一输入应产生同一输出”固化为可比较的 hash：

```bash
node packages/verification/dist/vv/cli.js detect --update-baseline
```

`packages/verification/src/vv/baselines/detection.json` 记录每个 case 的 `inputHash`、`outputHash`、压缩体积，
以及生成时的 `configHash` / `corpusHash`。

- 语料输入变化：`baseline-input-drift`（info，不是缺陷）；
- 配置变化：`baseline-stale-config`（info；`failOnDrift: true` 时为 warn，strict 下失败）；
- 同输入输出变化：`output-drift`（默认 info；`failOnDrift: true` 时为 warn，strict 下失败）。

发布门禁默认已在 `packages/verification/src/vv/config.ts` 打开 `failOnDrift`；如需覆盖，在 `packages/verification/src/vv/config.json`（本仓库只记录显式覆盖）中写：

```json
{ "detect": { "baseline": { "failOnDrift": true } } }
```

CI 的 `.github/scripts/assert-baseline-rationale.mjs` 在 PR 改动基线或阈值文件时要求描述中包含基线 / 阈值说明小节；受保护路径包括 `packages/verification/src/vv/baselines/`、`packages/verification/src/vv/config.json`、`packages/verification/src/vv/config.ts`（`DEFAULT_CONFIG` 阈值）以及分析 LOC 基线 `packages/verification/src/analysis/loc-budget.test.ts`。

## 9. CI 集成

```bash
# 安装依赖后
node packages/verification/dist/vv/cli.js all --json > vv-summary.json
```

退出码直接作为 CI 门禁。证据目录默认位于 `.vv/reports/<run-id>/`，可作为构建产物上传；`summary.md` 适合直接贴到 PR / 发布记录。

逐阶段 CI 门禁由 `.github/scripts/assert-stage.mjs` 执行。各门禁先按时间戳目录名选定同一次最新运行；缺少目标阶段时失败，不从旧目录补齐。脚本读取 `run-manifest.json` 与 `packages/verification/src/vv/stage-order.json`，独立重算 genesis 以及目标阶段之前每份上游产物的 payload / chain 哈希，并校验 `evidence` 元数据（schemaVersion / stage / artifact / 哈希格式）与 `meta.configHash` / `meta.corpusHash`（必须为 64 位小写十六进制 SHA-256）绑定；哈希使用键排序后的规范 JSON，manifest 缺失、上游产物缺失、证据畸形、哈希类型错误、哈希或绑定不匹配都会失败。

### 9.1 双验证器路径

`.github/workflows/reusable-ci.yml` 把完整 V&V 拆成两条独立路径，避免候选验证器同时充当裁判：

| 路径 | 输入与命令 | 证据 artifact | 验证职责 |
| --- | --- | --- | --- |
| Trusted V&V（`vv-trusted`） | PR / merge_group 时在任何安装或候选代码执行前检出 base 并验证 `.trusted` 完整性，然后用 base 的 `.github/actions/setup-environment/action.yml`、`packages/verification/src/` 下全部非测试模块（含 `packages/verification/src/vv/`、`packages/verification/src/rebuild/fixtures.ts`、`packages/verification/src/reconstruction/benchmark.ts`、`packages/verification/src/reconstruction/certificate.ts` 及其依赖）、`ontology/schema/`、`ontology/shapes/`（含 `ontology/shapes/cj-shapes.ttl` 与 `ontology/shapes/cj-invariants.sparql`）、`.github/scripts/`、`.github/actions/`、`scripts/`、根 `package.json` / `pnpm-workspace.yaml` / `pnpm-lock.yaml`、各包 `package.json`、TypeScript / Vitest / lint 配置覆盖候选检出，再执行 setup 与 `pnpm vv`；其他事件直接执行候选提交 | `vv-evidence-trusted` | 用基准规则与基准依赖验收候选业务代码 |
| Candidate V&V（`vv-candidate`） | 原样检出候选提交；工具链由可信 base 的 setup-environment action 经 `.trusted-candidate-setup` 检出并校验后安装（保留真实 `GITHUB_*` 命令文件，候选构建前将 setup 的 action.yml 存入步骤输出并删除检出目录，证据上传步骤结束后再恢复该文件供 runner 收尾），直接执行候选构建步骤与 `node packages/verification/dist/vv/cli.js all`（不调用候选 `vv` / `build` npm 脚本） | `vv-evidence-candidate` | 验证候选验证器、配置与真实 CLI 入口 |

- 清单模式由可信 job 显式环境变量区分：`vv-trusted` 的 `Run six-stage V&V` 步骤设置 `CJ_VV_TRUSTED_BASELINE=1`，按 base 清单检查既有测试文件与数量下限并容忍候选新增但 base 清单尚未登记的文件；`vv-candidate` 与本地默认不设置该变量，要求候选清单与实际发现集合完全一致。删除或重命名既有可信下限涉及的测试文件前，必须先完成基线迁移审查。
- 可信路径的覆盖发生在 `pnpm install` 与任何候选代码执行之前：候选 `.npmrc` / `.pnpmfile.*`、工作区内全部 `node_modules`（含嵌套目录与符号链接）、`.pnpm-store` 以及 `packages/*/dist` 被移除，覆盖目标上的候选符号链接被清理或拒绝，候选额外 workspace 包被移除，因此候选 lifecycle / install 脚本与预置构建产物不会参与可信安装或 shadow 裁判模块。可信路径的安装、构建与测试使用 base 的包清单、锁文件、依赖、裁判代码、`ontology/schema/` 与 `ontology/shapes/`；候选 `packages/*/src`、候选 `*.test.ts` 与候选 `ontology/facts/` 保留为被测对象。候选包清单 / 依赖变更只在候选路径中验证。
- `.trusted` 必须匹配 base commit、工作区干净，且 `git ls-files -v` 全部为普通 `H` 条目（拒绝 assume-unchanged、skip-worktree 及其他标记）且无有效 `.git/info/exclude` 条目；`.trusted` / `.trusted-verifier` 在 base 检出前清理，避免候选提交的符号链接被 checkout 跟随，`.trusted` 在 trusted setup 完成后、候选代码执行前清理，仅保留 setup 的 action.yml 供 runner 执行收尾步骤。
- 两条路径在各自 job 的独立工作目录中运行，均在单次进程中按 detect → test → verify → evaluate → confirm → accept 生成一条累计哈希链。每次调用前清空 `.vv`，调用后要求 `.vv/reports` 下恰好存在一个普通运行目录，目录名时间戳与 `run-manifest.json` 的 `runId` / `startedAt` 一致且绑定本次调用（不是未来日期，也不早于调用开始），防止预置、未来日期、错配或重复运行目录被上传；候选路径的 Setup environment 运行可信 base action 且保留真实 `GITHUB_PATH` / `GITHUB_OUTPUT` 以安装工具链，候选构建与 V&V 运行步骤期间禁用 `GITHUB_ENV` / `GITHUB_PATH` / `GITHUB_OUTPUT`，可信与候选路径的运行后检查只使用 bash 内建与执行前捕获的绝对 `node` 路径并重置 `PATH`，clean runner 则在未执行候选代码的受信任环境中重算。
- 候选证据由独立的 clean runner `vv-candidate-verify` 核验：该 job 不检出或执行候选代码，只检出 base 的 `.github/scripts/assert-stage.mjs`，下载 `vv-evidence-candidate`，独立要求恰好一个运行目录、`manifest.runId` / `startedAt` 与目录匹配且处于 24 小时新鲜度窗口（拒绝未来时间与陈旧运行）后再逐阶段重算证据链。两条证据链分别上传、互不覆盖。
- `pull_request` 与 `merge_group` 要求两条路径及候选证据核验都成功；`push` 到 main、`workflow_dispatch` 与未来的定时调用只执行一次完整 V&V（`vv-trusted` 路径）。Node 最低版本兼容性任务保留。
- 已完成迁移的 bootstrap 回退已移除：base 提交缺少 `packages/verification/src/vv/`、`.github/scripts/`、`.github/actions/`、setup action、ontology 规则或裁判辅助文件时显式失败。
- 阶段门禁 `gate` 始终运行（不因前置路径失败而 skipped），并在可信路径或 PR / merge_group 必需的候选路径、候选证据核验未成功时显式失败；门禁与 `baseline-rationale` 的脚本 checkout 均固定到 base commit（非 PR 事件门禁回退到本次 `github.sha`），且门禁只读取 `vv-evidence-trusted`。候选 CLI 入口退出 1、候选配置损坏、可信验证器缺失、伪造 / 错配 / 重复证据目录、证据不完整都会阻止验收。`vv-candidate` 与 `vv-candidate-verify` 仅在 PR / merge_group 运行。
- **已知边界**：V&V 在 judge 进程内导入并执行候选业务源码（verify / evaluate 等阶段），test 阶段还执行候选测试代码；它们与裁判共享同一 GitHub 托管 runner。禁用 `GITHUB_ENV` / `GITHUB_PATH`、重置 `PATH`、使用 bash 内建与绝对 `node` 路径只能降低误重定向风险，不能阻止同用户代码通过发现 runner file-command 路径（如 `/proc` 环境）、篡改系统二进制或后台进程影响同一 job 后续步骤；因此这不是恶意代码安全沙箱。候选证据另由独立 clean job 重算，但可信证据上传仍发生在执行候选代码后的同一 job；PR 工作流 YAML 本身仍受 CODEOWNERS 与分支保护约束。

### 9.2 共享 provenance、工具边界与发布策略（P0-B）

- **共享证据新鲜度脚本**：`.github/scripts/verify-evidence-run.mjs` 用 Node 内建实现 `invocation` 与 `clean` 两种模式，校验恰好一个普通（非 symlink）运行目录、规范 runId 时间戳、`run-manifest.json` 的完整 schema（`schemaVersion` / `runId` / `command` / `cwd` / 时间戳 / hash / `strict` / 有序唯一 stages / options / environment / cases）与 `runId` / `startedAt` / `writtenAt` 绑定、`configHash` / `corpusHash` 64 位小写 SHA-256、`worktreeDigestVersion === "cj-worktree-v2"`、可选 `expected-commit` 与干净工作树；两种模式都要求 manifest 按序声明全部六阶段、每个声明 / 必需阶段 artifact 为普通文件且累计哈希链完整，拒绝 manifest-only / 零阶段 / 缺失声明阶段；`.github/scripts/assert-stage.mjs` 同样执行完整 manifest schema 与阶段 evidence schema 校验。可信、候选、clean、CD 与 release 路径都传入 `--expected-commit` 绑定本次提交，并复用该脚本避免 workflow 内联逻辑漂移；累计链到达 `confirm` 时，两份脚本还逐项验证 `05-confirm.json` 的 `chain` 是否与重算的 genesis、`detect → test → verify → evaluate` 四个上游 tuple 和确认前链头一致，不能通过重算外层 envelope 隐藏缺失或陈旧确认记录。
- **CD provenance**：`.github/workflows/cd.yml` 仅接受成功且 push 到 main 的 CI run，或 `workflow_dispatch` 显式提供的 40 位 commit SHA 与 CI run id，禁止回退到 `github.sha`；`.github/scripts/fetch-ci-provenance.mjs` 拉取元数据，`.github/scripts/verify-ci-provenance.mjs` 校验 main tip、checkout HEAD、API `head_sha`、workflow / branch / event、`repository` 与 `head_repository` 均为期望仓库、artifact 的 `workflow_run.id` 绑定本次 CI run、未过期的 `vv-evidence-trusted` artifact；之后才安装 / 构建候选提交。
- **artifact manifest 与 release-rebuild 策略**：`.github/scripts/write-artifact-manifest.mjs` 与 `.github/scripts/assert-artifact-manifest.mjs` 写出并验证 `dist/artifact-manifest.json`（commit / ref / tag、repository、包版本、lockfile hash、tarball / SBOM hash 与大小、toolchain、V&V runId、CI run id、精确文件集合）；校验器按期望值核对 repository、Node / pnpm / platform / arch toolchain 与 open-ontologies version / SHA-256，且 CD candidate 不得声称 open-ontologies 绑定；`cd-release-candidate` 明确不可发布。`.github/workflows/release.yml` 采用 `release-rebuild` 策略从 tag 重新构建并重跑 V&V：先仅用 runner 自带 node / git 校验 tag 与 package.json 版本、HEAD、GITHUB_SHA 及 origin/main 可达性，再执行 Setup environment，避免不可信提交在边界检查前运行仓库代码；上传 `vv-evidence-release` 证据工件，publish job 检出已验证的 commit（而非可变 tag ref）并校验 HEAD 等于 verify job 输出的 commit，生成 attestation 后独立 `gh attestation verify` 才创建 Release。
- **npm 分发**：`.github/workflows/publish.yml` 在 Release 成功后或从 `main` 手动运行。`prepare` 验证最新稳定标签、提交及附件来源，调用 `.github/scripts/pack-npm.sh` 核对 `release-rebuild` 清单和 tarball SHA-256，再生成 `@calderknox/cj`、比较重打包前后的 `dist/` 并计算作用域包的 SHA-512。`publish` 独占 OIDC 权限，写入前重新查询注册表，只发布尚不存在且通过冒烟测试、归档校验的新版本。
- **npm 验收**：`publish` 成功不等于 `latest` 已同步。独立的只读 `verify` 任务从同一份注册表元数据核对 `versions[目标版本].dist.integrity` 和 `dist-tags.latest`，两者同时匹配才通过。目标版本已存在且哈希相同也要验证；旧版 `latest` 不参与目标哈希比较。同步延迟有界重试，哈希冲突立即失败。重跑 `verify` 复用原运行的预期哈希；手动 `verify_only` 从最新稳定 Release 的已验证附件重新计算，不能由调用者指定哈希。操作见 [npm 分发](../.github/GITHUB.md#npm-分发)。
- **Node 兼容矩阵与工具限制**：`.github/workflows/reusable-ci.yml` 覆盖 `22.18.0`、`24.11.0`、`24` 与 `26`；`.github/scripts/install-open-ontologies.sh` 固定 `v2.1.0` Linux x86_64 资产并校验 SHA-256，其他平台 / 架构显式失败而不是跳过 `check/ontology`，替代方式是从同一 release 获取匹配资产或自行构建并设置 `OPEN_ONTOLOGIES_BIN` / `check.ontology.binary`，或在 `ubuntu-latest` 运行。
- **威胁边界**：同 runner 的候选 V&V 不是恶意代码安全沙箱；候选工具链由可信 base setup action 生成，候选运行步骤禁用 `GITHUB_ENV` / `GITHUB_PATH`、重置 `PATH` 并使用绝对 `node` 路径，只降低误重定向风险。敌对 PR 需要独立隔离 runner / container 与单独上传并校验可信证据的 job。
- **测试**：`packages/verification/src/improvement-p0b-provenance.test.ts`、`packages/verification/src/ci-workflow-contract.test.ts`、`packages/verification/src/vv/assert-stage.test.ts`。hosted CI 与 CD 已在 `main` 推送后实际运行（见 CHANGELOG 的 runId）；release 工作流仍由离线 contract 测试覆盖，未在宿主机执行。

如果只需要快速反馈：

```bash
node packages/verification/dist/vv/cli.js verify      # 语义 / 幂等 / 确定性
node packages/verification/dist/vv/cli.js test        # 测试套件
```

但最终合并 / 发布应运行 `all`，因为 `accept` 需要完整证据链。

## 10. 扩展 V&V

### 10.1 测试资产、分层与覆盖策略（P1-D）

**P1-D 只校验本次进程中的测试报告，不替代六阶段验收。** `evaluateP1dReports(bundle, options)` 先检查报告结构与结论，再核对生成来源。三项必须全部通过；单独保存的 `schemaVersion: 1` JSON 可供诊断，但不能恢复对象身份。这个入口尚未接入 CI 或 `vv`。

| 报告 | 调用方须在 `options` 中保留 | 通过所需的来源证据 |
| --- | --- | --- |
| `tier` | `trustedTierReport`：`validateTierRun()` 的返回值 | `bundle.tier` 是该对象，且规范化内容与生成时的快照一致 |
| `coverage` | `coverageEvidence`：`checkCoverageEvidence()` 的返回值 | `bundle.coverage` 逐字段匹配受信结果；不要求同一对象，路径本身不构成证据 |
| `periodic` | `trustedPeriodicReport`：`evaluatePeriodicMutationRun()` 的返回值 | `bundle.periodic` 是该对象，且规范化内容与生成时的快照一致 |

`tier` 和 `periodic` 必须是 bundle 的自有数据属性。生产者各自保留通过报告的快照；即使内容相同，副本、返回对象的 getter 或另一次调用的结果也不能代替指定原件。无法建立快照、生成后改写遥测或同时改写计数与汇总均失败关闭。这只核对调用方选定的产物，不认证原始输入，也不证明三个生产者使用了同一批输入。

#### 从变更清单到执行证据

**先验证整份清单，再匹配测试。** `resolveTierPlan()` 决定计划能否执行，`selectChangedTestFiles()` 只返回候选并集；但两者都拒绝不完整的输入清单。候选非空不能证明每项变更都有对应测试。`packages/verification/src/vv/test-lanes/tiers.ts` 定义以下四种范围：

| tier                  | 选择依据                           | 覆盖率要求 |
| --------------------- | ---------------------------------- | ---------- |
| `fast-smoke`          | 注册表中的固定测试                 | 可选       |
| `changed-file`        | 发现清单中覆盖全部变更的测试       | 必需       |
| `full-vv`             | 发现清单中的全部测试               | 必需       |
| `nightly-real-corpus` | 全部测试，并要求真实语料和夜间标记 | 必需       |

1. **检查输入。** 发现清单只接受仓库相对的 `.test.ts` 文件；只有 `changed-file` 读取变更清单，其中可包含源码等非测试文件。两类路径都裁剪首尾空白、统一分隔符并去掉 `./`，拒绝空白、绝对路径、盘符、`..` 路径段与 NUL。任一清单缺项或含无效路径时，计划在读取测试源码前失败，分别报告 `tier-invalid-test-selection` 或 `tier-invalid-changed-selection`；直接调用候选 helper 也返回空列表，不保留合法前缀。
2. **匹配候选。** 直接变更的测试必须精确命中发现路径。其他变更按有分隔符（`-` / `_` / `.`）的文件名主干或有边界的源码 token 匹配，`target.ts` 不匹配 `targeted.test.ts` 或 `targeted` 标识符。候选匹配不读取非测试文件。
3. **核对完整性。** 变更清单为空、全部未命中、部分未命中分别报告 `tier-empty-changed-files`、`tier-no-changed-tests`、`tier-unmapped-changes`。部分未命中时保留排序后的 `unmappedFiles`。任何失败计划均返回空 `testFiles`，不自动回退到 `full-vv`。

#### 哪份计划决定验收范围

**只有注册策略与提交的计划一致，才开始核对运行记录。** `validateTierRun()` 先保留计划已有的诊断。计划未通过、有诊断或字段不合规时，不读取运行记录，报告的 `summary.total` 为 0。这不同于计划有效但缺少执行结果：后者仍以计划中的 lane 数为总数。

1. **核对策略。** 逐项比较 lane 集合（顺序不限）、覆盖率要求、真实语料与夜间运行标记、慢测阈值及固定 smoke 文件。lane 和测试列表按初始长度读取自有元素，不接受空位。测试选择必须非空、无重复，且均为规范化的 `.test.ts` 路径。
2. **固定范围。** 通过后只保留注册表中的 tier、覆盖率要求和已核对的 lane 顺序。后续输入即使改写原计划，也不能减少必跑项、取消覆盖率要求或改变报告归属。
3. **区分计划与执行。** 动态选择的完整性由 `resolveTierPlan()` 根据原始变更与发现清单判断。计划本身不能证明文件已执行，仍须核对以下两类记录。

- **原始执行证据**：`validateTierRun()` 按 lane ID 配对，不依赖记录顺序或对象身份。每条选中 lane 都须通过且有正数 case；结果和独立遥测必须各有一条。缺失、重复、未选中、失败或 skip 均拒绝。时长允许非负有限小数，计数、seed 和 RSS 按整数校验；RSS 必须为正，fuzz / property 必须有 seed。要求覆盖率时每条 lane 必须有 `coverage === true`，其他 tier 仅接受布尔值或 `null`。
- **遥测一致性**：独立遥测须与结果的 `durationMs`、case 数、`skipped`（缺省 0）和已声明的 `coverageOk` 一致。执行器和校验器按 `cases` → `programs` → `tests` → `checked` → `executed` 取首个非负有限数；显式 0 不能用后续字段补足。若结果内嵌 `telemetry`，其七个字段须与独立记录逐项相等，不重新采样 RSS 或推断 seed。

#### 覆盖率如何影响裁决

**只有 `ok === true` 且诊断完整、无错误时，覆盖率才能记为通过。** `validateTierRun()` 同时保留 tier 裁决和 `summary.coverage`，两者不一定相同。下表假设计划和各条 lane 的执行证据均已通过。

| 覆盖率输入 | `summary.coverage` | 要求覆盖率的 tier | `fast-smoke` |
| --- | --- | --- | --- |
| 未提供 | `null` | `tier-coverage-missing` | 通过 |
| 明确失败，诊断格式有效 | `false` | `tier-coverage-failed` | 通过 |
| 声称通过，只有提示、警告或无诊断 | `true` | 通过 | 通过 |
| 声称通过却含错误、`ok` 不是布尔值，或诊断格式无效 | `false` | `tier-coverage-failed` | `tier-coverage-failed` |

`readLaneFindings()` 按初始长度逐项读取自有元素。列表中途缩短导致未读项消失，或用原型上的值填补空位，都视为无效。覆盖率判定与失败报告复用同一份浅快照，避免第二次读取把错误降为警告或丢失诊断代码。嵌套的 `detail` 和 `evidence` 仍由生产者负责。

**从原始覆盖率到受信报告，还须通过三项检查：**

- **完整性。** `packages/verification/src/vv/test-lanes/coverage.ts` 对照逐包源码清单解析 V8 `coverage-summary.json` 或 Istanbul `coverage-final.json`。缺失或不支持的 provider、空报告、缺包、伪造或重复文件、越界路径、错误总数及 `covered > total` 均不通过。
- **逐包达标。** `core`、`engine`、`analysis`、`restore`、`cj` 分别检查行、分支、函数和语句阈值。全局平均值不能抵消单包缺口。`vitest.config.ts` 镜像同一组 glob 阈值；配置校验拒绝 provider / include / thresholds 中重复、未知、缺失或不符合策略的声明。
- **来源一致。** `evaluateP1dReports()` 逐字段核对同次 `checkCoverageEvidence()` 返回的受信结果。仅有 `ok: true`、伪造的 provider / kind / findings 或不存在的证据路径均不足以通过。

**当前限制：** 覆盖率默认关闭，仍缺少 `@vitest/coverage-v8` 开发依赖。仅设置 `--coverage` 不能产生所需证据，要求覆盖率的 tier 仍会拒绝缺失证据。该汇总尚未接入 CI。

#### lane 结果与报告要满足什么条件

**lane 计数说明执行结果，`report.ok` 才说明整个 tier 是否通过。** 即使 `passed === total`，遥测不一致或缺少必需的覆盖率证据仍会让 tier 失败。

- **配对与计数**：`validateTierRun()` 只读一次每条结果的 `id`，用它检查归属、识别重复并匹配计划。每条选中 lane 只取首条结果，按同一次校验得到的 `status` 生成诊断并计入 `passed`、`failed` 或 `skipped`。缺失结果不计入这三项，重复记录不重复计数。
- **无效结果**：`runLane()` 与 `validateTierRun()` 共用结果校验规则。分层输入的三种状态都必须带 `summary` 和 `findings`；只有 `fail` 可以包含错误级 finding，`pass` 还不能包含 `error` 对象。结果体无法读取或不符合契约时，记录 `tier-lane-result-invalid` 并计入 `failed`，不采信原状态。
- **读取异常**：`runLane()` 用校验过的浅快照生成遥测和汇总，避免 getter / Proxy 在校验后换值或抛异常。若 `validateTierRun()` 连结果 ID 都无法读取，就不能确定记录归属，返回 `tier-run-invalid`，不汇总本次运行。
- **finding 数值稳定性**：finding 的 `line`、数值型 `expected` 和 `actual` 必须是有限数字；`NaN` 与 `±Infinity` 在验证边界直接拒绝，避免先被 JSON 序列化为 `null`、再以不同于已校验值的证据落盘。
- **汇总结论**：运行器、分层输入和三个报告的 finding 列表均不得有空位，`code` 和 `message` 必须是字符串，severity 仅接受 `error` / `warn` / `warning` / `info`。periodic 声称通过时，`escaped`、`invalidOriginals`、`infrastructureFailures`、`notExecuted` 必须为空，`killRate` 与 `executedKillRate` 必须为 1，且 `counts` 必须与非零的 `total` 一致。

#### 如何复现失败

- **seed matrix 与失败证据**：配置的 `test.fuzz.seedMatrix` / `test.property.seedMatrix` 拒绝非法或重复 seed；`packages/verification/src/vv/test-lanes/failure-evidence.ts` 提供 seed matrix 解析、确定性行级 shrink（记录 shrink path / 最小 corpus）与无时间戳的确定性失败证据，原子写入 `cwd/.vv/diagnostics/<family>-failures/` 并限制路径在 cwd 内，拒绝符号链接目录 / 目标并在 rename 前复核。
- **mutation kill-rate 与周期策略**：`packages/verification/src/vv/mutations/harness.ts` 的 `evaluateMutationKillRate()` 只把有效运行中的预期断言失败计为 kill，构建 / 转换 / 语法 / 导入失败、零测试执行、无效原版运行以及含 skipped / pending 断言的原版运行均不计 kill 或中止为无效；`packages/verification/src/vv/mutations/periodic.ts` 提供周期到期判断与 escaped-mutant 报告（默认 7 天、`minKillRate: 1`），而 P1-D periodic gate 还拒绝与 full-kill 结论矛盾的残余集合、kill-rate 或分类计数。定向六条变异仍是每次变更的门禁。
- **清理、并发与诊断重试**：`packages/verification/src/vv/harness/cleanup.ts` 捕获并恢复环境（含已删除键）、生成临时工作区清理证据、并发重复运行并比较结果哈希（保持输入顺序）；并发度大于 1 时使用进程级 env override 或重叠 env override 作用域在修改环境前失败关闭；诊断重试只为记录 slow / flaky，失败 attempt 永远让最终 status 保持 fail。
- **生产表面 smoke**：`packages/verification/src/vv/test-lanes/production-smoke.ts` 固定 `engine` / `analysis` / `restore` / `cj` 包根导出（engine 根不暴露验证探针 / 证明义务），`runNodeScriptSmoke()` 以真实子进程执行构建产物的 `--help` / `--version` / deobfuscate 冒烟；缺失导出、缺失脚本、超时或非零退出失败关闭。测试：`packages/verification/src/vv/improvement-p1d-test-assets.test.ts`、`packages/verification/src/vv/improvement-p1d-production-smoke.test.ts`。
- **残余**：以上计划 / 门禁 / 遥测实现均为本地代码与离线测试；`evaluateP1dReports` 未接入 CI / `vv`，CI 分层接线与覆盖率依赖尚未接入，完整 heavy real-corpus 运行未在本变更中执行。

### 10.2 性能实验（P2-G）

`packages/verification/src/optimization/perf-{metrics,workloads,experiments,capabilities,benchmark}.ts` 提供 `schemaVersion: 1` 的性能实验报告、环境 / 配置 / 载荷哈希、synthetic 与 real 语料分开记录、`n/a` / `inconclusive` 缺失值、最差项门禁与受控只读缓存 / 有界并发实验。校验器按记录、受控实验与显式 opt-in 能力重新计算门禁与 `pass` 严格性，拒绝伪造 `pass` / 资格 / 不一致确定性证据；重复运行确定性证据与首轮 hash 字段绑定；显式 opt-in 的拒绝 / 不确定传播到门禁、状态与 CLI 退出码。峰值 RSS 成本比较只有 baseline / candidate 分别在 `isolated-child-process` 归因时才可判定，当前共享进程实验记 `shared-process` 并使 `peak-rss` 为 `inconclusive`、永不进入 `eligible-for-default-review`。超时 / 截断时延迟为 `inconclusive`；只读缓存实现真实 LRU 与淘汰；真实语料 loader 记录实际 parse 计数；`--max-old-space-mb` 仅记录、不修改当前进程 heap，`--mode fast|heavy` 仅为标签，`--timeout-ms` 为事后判定。`opFacts`、Cut3 默认启用与 CFG frontier 默认状态为 `not-measured` 且 `defaultEligible: false`，只有显式 opt-in 且质量与成本门禁全过才进入 `eligible-for-default-review`，且不会自动改变默认语义。报告细节与运行方式见[真实语料指标](real-bundle-metrics.md) §8；接受 / 拒绝证据在 `packages/verification/src/optimization/perf-benchmark.test.ts`。本变更未执行完整真实语料 heavy 基准，性能结论必须绑定机器 / Node / heap 身份。

### 10.3 分析 / restore 语义与证据绑定（P1-E）

- **保守调用 / 跳转解析**：`packages/analysis/src/call-resolve.ts` 输出结构化 `CALL_REASON_CODES`（多定义、可变绑定、getter / Proxy、call / apply / bind、身份逃逸、动态键、递归、预算超限、动态作用域等）；`packages/analysis/src/reference-dynamic-scope.ts` 统一检测 direct eval / Function 构造器 / with；间接跳转使用 `JUMP_REASONS` / `JUMP_CODES` 与有界预算，未知 / 动态情形失败关闭，简单 transition table 仍可接受。
- **约束收集与 provenance**：`packages/analysis/src/constraint-collection.ts` 收集抽象事实，未完成 / 未收敛 / 带 limitation 的抽象结果补记 unknown 而不是伪装 may-fact；`packages/analysis/src/provenance.ts` 统一 `complete / degraded / contradictory` 与 `bound / unbound / not-applicable`，任何 limitation、截断、unbound 或矛盾都不能报告 complete。`packages/analysis/src/symbolic-concolic-orchestration.ts` 只在显式提供具体输入时运行 concolic，缺失输入不产生证据。
- **trace / dynamic 绑定**：`normalizeTrace` 只有在期望 `sourceHash` 与输入均为非空且相等时才绑定；对 AST / File / Program 输入 `investigate` 必须显式提供匹配的 `options.sourceHash`。`crossValidateTrace` 对预归一化 trace 重新计算绑定，拒绝伪造的 `bound: true` + 空 / 不匹配 `sourceHash`；`dynamic-taint` capability 依赖已绑定 trace。未绑定 dynamic 观察不产生矛盾 findings、计数或 verdict；分析库边界校验 dynamic / trace `schemaVersion`（仅历史可选业务输入缺失版本迁移为 1）。
- **reduction 状态与回退**：`packages/restore/src/verified-reduction.ts` 的 audit 暴露顶层 `state` / `verified` / `complete` 与 provenance；degraded / truncated / 带 limitation 的 reduction 状态为 `unverified` 而不是 `verified`。`restoreProgram` 在 strict 模式回退（`reduction-incomplete` / `reduction-failed`），非 strict 降级 `unverified`，并移除 `verified-reduction` guarantee；只有 `state === "complete"`、`complete === true`、`verified === true` 且无降级条件时才保留该保证。顶层 audit 同样暴露 `state` / `complete` / `verified`。`parseCache` / `metrics` 仍为显式 opt-in，默认关闭。
- **证据**：`packages/verification/src/analysis/improvement-p1e-analysis-semantics.test.ts`、`packages/verification/src/restore/improvement-p1e-restore-semantics.test.ts`、`packages/verification/src/analysis/trace.test.ts`、`packages/verification/src/analysis/dynamic.test.ts`。

### 10.4 定向变异、lane 与检查项扩展

定向变异验证位于 `packages/verification/src/vv/mutations/harness.ts`，首批六条非等价变异登记在 `packages/verification/src/vv/mutations/catalog.ts`。每条变异在隔离临时工作区中执行：只复制 tracked 仓库文件、仅链接 `node_modules` 条目（不修改验收 / 真实工作树，不产生 `.vv` 污染）；先确认原版目标测试完整通过且实际执行测试，再精确应用补丁，随后要求预期断言失败。构建 / 转换 / 语法 / 导入失败与零测试执行均不算识别，原版失败会中止为无效运行。分类逻辑单测见 `packages/verification/src/vv/mutations/harness.test.ts`，六条变异 6/6 检测见 `packages/verification/src/vv/mutations/mutations.test.ts`。验收记录可直接调用 harness 生成诊断：

```bash
node --experimental-strip-types --input-type=module -e "import { runMutationSuite, formatMutationReport } from './packages/verification/src/vv/mutations/harness.ts'; import { TARGETED_MUTATIONS } from './packages/verification/src/vv/mutations/catalog.ts'; const results = runMutationSuite(TARGETED_MUTATIONS, { repoRoot: process.cwd() }); console.log(results.map(formatMutationReport).join('\n\n'));"
```

新增 lane 时：

1. 在 `packages/verification/src/vv/checks/`、`packages/verification/src/vv/test-lanes/` 或 `packages/verification/src/vv/validate/` 新建文件，导出 `{ id, label, category, run(ctx) }`；
2. 在对应目录的 `index.ts` 注册，保持分类数量与顺序；
3. 在 `packages/verification/src/vv/config.ts` 的默认 lane 列表中加入 id；需要仓库特定覆盖时使用 `config.json`，并在 `config.ts` 增加必要的默认值、校验与类型检查；
4. lane 返回 `{ status, summary, findings?, checks? }`；失败用 error finding，不要直接 throw（throw 会被统一记为 `lane-crashed`）；
5. 若它属于新的验收维度，更新 `packages/verification/src/vv/stages/confirm.ts` 的需求矩阵与 `packages/verification/src/vv/stages/accept.ts` 的 criterion；
6. 在 `packages/verification/src/vv.test.ts` 中同时构造“通过”和“应失败”的场景，证明 lane 真的会失败（而不是永远 pass）。

新增阶段内检查项时：

1. 在对应阶段产物中增加结构化字段（必须 JSON-safe）；
2. 失败使用 `fail(name, detail)`，跳过使用 `skip(name, reason)`；
3. 若该检查对应一条产品需求，加入 `packages/verification/src/vv/stages/confirm.ts` 的 `REQUIREMENTS` 或安全 / 证据矩阵；
4. 若它应阻止验收，在 `packages/verification/src/vv/stages/accept.ts` 增加 criterion。

证据格式变更时同步更新 `packages/verification/src/vv/evidence.ts` 的 `EVIDENCE_SCHEMA_VERSION`；旧的证据目录会被 `confirm` / `accept` 按当前配置 / 语料重新校验，配置或语料哈希不匹配时独立运行直接失败关闭且不重写证据，通常应视为失效而不是兼容。

### 第四轮并行精修批次（2026-12-20）

- **阶段门禁**：`packages/verification/src/vv/stages/confirm.ts` 对每个已存在阶段产物校验 evidence 信封；`packages/verification/src/vv/stages/accept.ts` 将 `verify.semantic` 的 `coverage.required` 绑定到 `config.verify.minDifferentialCases` 并要求 `semantic.executed` 不低于该阈值；`packages/verification/src/vv/validate/statistical.ts` 在无合格可重复案例时拒绝静默通过。
- **扫描根**：`packages/verification/src/vv/checks/format.ts` 与 `lint.ts` 复用 `packages/verification/src/vv/harness/files.ts` 的缺失根检查，配置根不存在时输出 `check-root-missing` 失败而不是被工具忽略。
- **CD 与基线理由**：`.github/workflows/cd.yml` 与 `.github/scripts/assert-stage.mjs` 在 CD 中复制可信 `stage-order.json`、对六阶段运行独立断言并要求每阶段 `status === "pass"` 与 `accept.verdict === "ACCEPTED"`；`.github/workflows/reusable-ci.yml` 的 baseline-rationale diff 使用 `--no-renames`，防止通过重命名隐藏受守卫基线路径。
- **测试资产与辅助**：`packages/verification/src/properties/observe.ts` 在隔离上下文中执行观察程序，拒绝 `this.constructor.constructor` 宿主 realm 逃逸；`packages/verification/src/reconstruction/real-corpus.ts` 将 ESM 语料条目按 `excludedModule` 排除而非记为测量错误；`packages/verification/src/optimization/perf-metrics.ts` 拒绝 `n/a` / `inconclusive` 缺失 hash 标记被当作完整确定性证据；`packages/verification/src/agent-text/audit.py` 覆盖被删除的非文本路径，`grade.py` 只接受布尔或 0/1 probe 分数。
- **证据**：`packages/verification/src/vv.test.ts`、`packages/verification/src/refine-vv-gates.test.ts`、`ci-workflow-contract.test.ts`、`improvement-p0b-provenance.test.ts`、`packages/verification/src/properties/observable-equivalence.test.ts`、`packages/verification/src/reconstruction/real-corpus.test.ts`、`packages/verification/src/optimization/perf-benchmark.test.ts`、`improvement-p0c-agent-text.test.ts`。

### 第五轮并行精修批次（2026-12-20）

- **阶段与证据**：`packages/verification/src/vv/stages/accept.ts` 校验 evaluate `minCases` 阈值与 `summary.total` 绑定；`.github/scripts/verify-evidence-run.mjs` 的 clean 模式无论是否提供 `--expected-commit` 都拒绝 dirty 工作树；`packages/verification/src/vv/checks/ontology.ts` 拒绝矛盾 SHACL violation 计数与非计数类型；`packages/verification/src/vv/test-lanes/tiers.ts` 交叉校验 lane telemetry 与 summary 聚合；`.github/scripts/check-action-pins.mjs` 解析引号键、冒号空白、flow mapping 与空 `uses` 变体。
- **重建、性质与能力门禁**：`packages/verification/src/reconstruction/certificate.ts` 将不支持运算符的 `ProofSubsetError` 转为 `proof-subset` 拒绝而不中止重建；`packages/verification/src/properties/observe.ts` / `errors.ts` / `harness.ts` 区分 `-0`、稀疏数组空洞、循环、抛错 getter 与类型感知 canonical 差分；`packages/verification/src/optimization/perf-metrics.ts` 拒绝无效阈值 / 负数指标与伪造能力资格证据；`packages/verification/src/agent-text/audit.py` 检测相对 sibling 读取与单文件 grep / rg 搜索证据。
- **证据**：`packages/verification/src/vv.test.ts`、`packages/verification/src/refine-vv-gates.test.ts`、`packages/verification/src/improvement-p0b-provenance.test.ts`、`packages/verification/src/ci-workflow-contract.test.ts`、`packages/verification/src/vv/improvement-p1d-test-assets.test.ts`、`packages/verification/src/reconstruction/reconstruction.test.ts`、`packages/verification/src/properties/observable-equivalence.test.ts`、`packages/verification/src/properties/harness.test.ts`、`packages/verification/src/optimization/perf-benchmark.test.ts`、`packages/verification/src/improvement-p0c-agent-text.test.ts`。
