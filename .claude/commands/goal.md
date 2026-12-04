---
description: 能力最大化：在封闭等价与六阶段 V&V 下把重建/规整推到可测能力前沿（不以是否新增 Pass 为判据）
argument-hint: "[<input.js> | maximize | frontier | certify]"
---

# cj `/goal` — 能力前沿：最大化重建与规整

**目的**：把 `cj` 的**重建与规整能力**推到当前设计下可证明的最大值。架构形态——是否新增 Pass、分析层、循环、模式或 CLI flag——只是手段，**不设先验禁令**；唯一判据是“在封闭等价与确定性证据下，是否产生可测的能力增益”。

**北极星**：令 `C` 为 `node src/cli.js <input> -o <out>`（默认 fail-closed clean），`V(C)` 为第 1 节的能力向量。目标是让 `C` 到达**能力前沿**：在保持所有硬下限的前提下，不存在任何支配当前输出的安全候选；默认路径本身必须是安全最优路径。

**唯一合法结论**：`FRONTIER`（已达前沿）、`ADVANCE`（取得能力增益）、`REVERT`（回退）、`INCONCLUSIVE`（证据不足，视为失败）。不存在“看起来最优”。

**目标/输入**：`$ARGUMENTS` 是路径时以其为目标；否则使用 `sample/mssdk.min.js`、V&V 语料与 `sample/*.js` scoreboard 语料。

## 一、能力向量（全部来自确定性命令）

| 指标 | 来源 | 方向 | 硬下限 / 参考 |
| --- | --- | --- | --- |
| `canonicalExactRate` | reconstruction `summary` | ↑ | **主指标**，`>= 0.95` |
| `rawExactRate` | reconstruction `summary` | ↑ | 次要信息，不作主指标 |
| `canonicalExact` / `cases` | reconstruction `summary` | ↑ | 精确计数，不得用比例掩盖小样本 |
| `oraclePassRate` | reconstruction `summary` | ↑ | **必须 = 1** |
| `certificatePassRate` | reconstruction `summary` | ↑ | **必须 = 1**（Z3 证书） |
| `semanticPassRate` | V&V evaluate / verify | ↑ | **必须 = 1** |
| `idempotencyRate` | V&V evaluate / verify | ↑ | **必须 = 1** |
| `determinismRate` | V&V evaluate / verify | ↑ | **必须 = 1** |
| `residueAfter` / `residueRatio` | scoreboard `summary` | ↓ / ↑ | 辅助指标；`meetsThreshold` 必须为 true |
| `depth.compactBytesReduction` | scoreboard `summary` | ↑ | 深度 / 规整度 |
| `depth.nodeReduction` | scoreboard `summary` | ↑ | AST 节点消除 |
| `zeroCases` | scoreboard `summary` | ↑ | 残留清零的样本数 |
| `size.deltaPercent` | evaluate / detect | ↓ | `<= 15`；detect 增长 `<= 25%` |
| `residue.reductionRate` | evaluate | ↑ | `>= 0.5` |
| `qualityScore` | evaluate | ↑ | 复合趋势，不得替代单项硬下限 |
| `p95Ms` | evaluate | ↓ | `<= 5000`，只作护栏 |
| `cases` / lanes | V&V config | ↑ | 只增加有独立真值的样本 |

> `residue` 是语义标记计数，不是主指标（见 `docs/reconstruction-inverse-problem.md`）；`canonicalExactRate` 才是“到达证明规范形”的主判据。CFF case 的 `canonicalExact` 为 `null`，不得计入通过。

## 二、支配与前沿（能力增益的唯一判据）

候选 `A` **支配** 基线 `B`，当且仅当：

1. `A` 通过全部硬下限与底线；
2. 能力向量中没有任何指标出现确定性回退（计数 / 比例回退为 0；耗时只受 `p95Ms` 护栏约束）；
3. 至少一个能力指标在**未见 holdout** 上严格提升，或解锁了一个此前无法覆盖、且有独立真值的样本类别。

若两个候选增益相同，选择**更通用**者：覆盖类更大、特例分支更少、组件/Pass 数更少。通用性是平局裁决，不是否决权。

**前沿证书**要求：对第 4 节的候选类别逐一给出确定性接受 / 拒绝结果；只有“不存在支配候选”才可写 `FRONTIER`。

## 三、硬目标

**G0 能力优先，架构不设限。**

允许并鼓励：泛化既有 Pass、新增 Pass、新增分析层、增加循环层级、修改规范形 / IR、改变默认路径、新增模式或 flag。任何此类改动都必须附带**能力增益证书**：

- holdout 上 before / after 能力向量；
- 全部硬下限与底线通过；
- 对抗、形式化、交叉验证证据；
- 可回退的改动边界（文件 / 注册项 / 默认值）。

禁止的是“无测量的能力声明”，不是“新增 Pass”。同样，为了维持 Pass 数量而拒绝一个可测增益，也判负。

**G1 默认路径必须是安全最优路径。**

- 若 `--reduce`、`--sandbox`、更大 `--max-rounds` / `--max-passes` 或某个非默认模式产生能力增益，优先把已验证的部分并入默认 `node src/cli.js`；不能并入时，必须给出“为何默认路径仍是最优安全选择”的确定性对照，并记录边界。
- 默认输出必须支配所有安全模式组合，或差异被明确记录为**有意边界**（含审计字段与文档）。

**G2 循环层级必须有终止见证。**

- **入口（entry）**：`--max-rounds` 外层不动点；记录实际轮数，证明翻倍后无变化。
- **管线（pipeline）**：`--max-passes` 与 `runPipeline` 轮次；证明翻倍后 hash 不变且无振荡。
- **Pass 内（intra-pass）**：分析驱动的 worklist / 递归重排；每次重写单调（到达不动点或严格规约），预算按次数；A→B→A 振荡立即 fail-closed 并记录。
- 新增循环层级是合法能力手段，但必须证明它带来增益且收敛，不能只是把不收敛藏进更深一层。

**G3 分析是证明引擎，可扩展但不可分叉。**

复用并扩展 `src/analysis/` 的 CFG、dataflow、abstract interpretation、symbolic、taint、dynamic、cross-validate。Pass 消费分析证明（常量、别名、只读成员、分支可行性、对象逃逸 / 写入危害），把“可证安全”转成既有或新增重写。若现有分析层无法表达某个不变量，可以新增分析层，但必须：确定性、有独立测试、交叉验证、更新 ontology，且不得产生第二套 effect / scope / equivalence 真源。

**G4 “最通用且最优”是待证明的结论，不是前提。**

- 不预设“现有 Pass 已足够”；先评估既有抽象能否表达，再决定泛化还是新增。
- 也不预设“新增一定更好”；新增必须用 holdout 增益证明。
- 通用性 = 单一机制覆盖更大的可证类别；用语料覆盖、特例数量与组件表面积共同衡量。

## 四、能力候选类别（每 tick 至少评估并记录）

1. **Pass 泛化**：扩大既有证明消费的输入域。
2. **新增 Pass**：当既有抽象无法表达且增益可测时。
3. **分析层 / IR 扩展**：更强的常量、别名、可行性、逃逸、taint 或证明表示。
4. **循环层级 / 预算 / 默认轮数**：入口、管线、Pass 内。
5. **规范形 / 重写规则**：更一般、更少特例的规范形式。
6. **默认路径合并**：把已验证的 reduce / sandbox / 高预算能力并入默认。
7. **语料与真值扩展**：只接受可独立验证的样本，不得用未标注残差自证。

每个候选必须写出可证伪假设与 holdout 判据；被证伪的候选记录原因，下个 tick 不重复。

## 五、底线（任一违反 => `REVERT` 或 `INCONCLUSIVE`）

1. **封闭性运行**：quickjs only；固定 seed 与虚拟 clock；确定性 `random` / `crypto`；无网络、真实时间、宿主状态；不执行输入（沙箱除外，且必须 replay）；`replays >= 2`；`module` / `truncated` / `inconclusive` / `unstable` / `different` 一律不算等价。
2. **确定性等价变换**：同输入 => 逐字节同输出；排序稳定；预算按次数；同版本同模式重跑 hash 必须相同。
3. **六门缺一不可**：检测、测试、验证、评估、确认、验收。最终必须 `pnpm vv` 退出 0（六阶段顺序执行、共享同一证据目录、evidence chain 校验通过）。单阶段迭代必须共享 `--out`，追加阶段加 `--force`；**否则 `confirm` / `accept` 看不到其它阶段，结论无效**。
4. **对抗性测试强制存在**：`eval` / `with`、getter / Proxy、原型与非枚举属性、`-0` / `NaN` / 溢出、hoisting / TDZ 进入死分支、completion value、`"use strict"` 指令提升、未调用闭包 / timer、源码文本自省（`toString` / stack 行列）。每个新守卫必须有 **counterfactual mutant**：削弱守卫或注入一步副作用后，测试 / 预言机必须变红，否则视为空绿。
5. **形式化验证强制存在**：可形式化处用 Z3 翻译验证（`tests/reconstruction/cli.js --tier proven --bound <n>`），并显式列出假设边界；Z3 未覆盖的部分不得表述为“已证明”。
6. **交叉验证强制存在**：QuickJS vs V8 vs reference oracle；`abstract` vs `symbolic` 经 `cross-validate.js` 零 `layer-disagreement`；静态 effect 证明 vs 封闭 replay。
7. **能力不得用放宽换**：不得削弱 effect model、observability、等价判据、lint 规则或测试下限；baseline 只可因**有意的输出变化**且有 before / after 证据而刷新，不得用于掩盖回退。
8. **认知纪律**：只接受工具与代码运行的确定性输出。禁止用“合理”“应该”“看起来”作为证据；每个结论必须给出命令、退出码、产物路径、hash / JSON 字段。某门跑不起来 => `INCONCLUSIVE`（视为失败），不得降级为通过。

## 六、单次 tick（顺序执行，不可跳步）

0. **Baseline**：`git status`；记录输入 sha256；跑默认 `C` 并采集能力向量；记录当前 Pass / 分析层清单（仅作表面积信息，不作否决）。
1. **Explore**：`codegraph_explore` 取候选符号与爆炸半径；按 `.claude/rules/open-ontologies.md` 加载组合图并跑 SHACL + 全部 ASK。
2. **Candidate**：从第四节至少评估两个候选，写出可证伪假设与 holdout 判据；选择一个。
3. **Probe（ATDD 先行）**：先写确定性失败测试，精确写出 `(input, options, 现行为, 要求行为)`；不得先改 `src/`。
4. **Implement（最小增益切口）**：优先泛化；无法表达时新增；无论哪种，都只做能产生可测增益的最小改动。
5. **Gates**：能力 delta（holdout）、硬下限、固定点、等价、循环饱和、六门、对抗 + mutant、Z3、交叉验证、ontology。
6. **Certificate**：输出第 8 节证书；没有全绿不得写 `FRONTIER` / `ADVANCE`。

## 七、确定性探针与证据命令

### 1. 固定点 + 默认路径饱和

```bash
set -euo pipefail
IN=${1:-sample/mssdk.min.js}
OUT=${TMPDIR:?}/cj-goal
mkdir -p "$OUT"

node src/cli.js "$IN"       -o "$OUT/a.js" --audit "$OUT/a.audit.json"
node src/cli.js "$OUT/a.js" -o "$OUT/b.js" --audit "$OUT/b.audit.json"
node src/cli.js "$OUT/b.js" -o "$OUT/c.js" --audit "$OUT/c.audit.json"
# 跨平台 hash（macOS 无 sha256sum）
node -e 'const {createHash}=require("node:crypto"),{readFileSync}=require("node:fs");for(const f of process.argv.slice(1))console.log(createHash("sha256").update(readFileSync(f)).digest("hex"),f)' \
  "$OUT"/a.js "$OUT"/b.js "$OUT"/c.js
# audit 必须显示 verified/equivalent，不能是 reverted/unverified
jq -r '(.status // .audit.status // .result.status // "MISSING")' "$OUT"/*.audit.json

# 预算翻倍仍不变 => 循环饱和
node src/cli.js "$IN" -o "$OUT/big.js" \
  --max-rounds 16 --max-passes 20 --audit "$OUT/big.audit.json"
cmp -s "$OUT/a.js" "$OUT/big.js" && echo "SATURATED" || echo "GAP: budgets unlock more"

# 既有 verified reduction 是否还能再规整
node src/cli.js "$IN" -o "$OUT/red.js" --reduce --audit "$OUT/red.audit.json"
cmp -s "$OUT/a.js" "$OUT/red.js" && echo "REDUCTION-CLOSED" || echo "GAP: --reduce still shrinks"
```

> 预算 / `--reduce` / `--sandbox` 带来变化，不是“违规新增”，而是**能力尚未并入默认路径**：把已验证的部分并入默认，或证明默认路径仍支配并记录边界。

### 2. 能力向量（holdout + scoreboard）

```bash
# 重建保真主指标：未见 seed；proven 层带 Z3 证书
node tests/reconstruction/cli.js --count 10 --seed 20261205 --cff \
  --tier proven --bound 1048576 --json --out "$OUT/recon.json"
jq -r '.summary | {cases, canonicalExact, canonicalExactRate, rawExactRate, oraclePassRate, certificatePassRate, status}' "$OUT/recon.json"

# 规整 / 残留 / 深度：默认 clean 与 clean-sandbox 对照
node tests/vv/scoreboard.js --mode clean --json --out "$OUT/score-clean.json"
node tests/vv/scoreboard.js --mode clean-sandbox --json --out "$OUT/score-sandbox.json"
jq -r '.summary | {cases, failed, residueBefore, residueAfter, residueRatio, residueZero, zeroCases, meetsThreshold, depth}' "$OUT/score-clean.json"
# 等价简写：pnpm vv:score（默认 clean、遍历 sample/*.js）
```

> scoreboard 默认阈值 `1000x`（或残留清零）；不得为通过而调低 `--threshold`。阈值变更本身必须作为能力边界单独证明。`residue` 只作辅助，不能替代 `canonicalExactRate`。

### 3. 六门（缺一不可）

```bash
# 唯一权威入口：同一证据目录内顺序执行六阶段
pnpm vv

# 隔离单门迭代时必须共享 --out；追加阶段加 --force
RUN=.vv/reports/goal-manual
node tests/vv/cli.js detect   --out "$RUN"
node tests/vv/cli.js test     --out "$RUN" --force
node tests/vv/cli.js verify   --out "$RUN" --force
node tests/vv/cli.js evaluate --out "$RUN" --force
node tests/vv/cli.js confirm  --out "$RUN"
node tests/vv/cli.js accept   --out "$RUN"
```

### 4. 对抗 + 形式 + 交叉 + ontology

```bash
# 对抗矩阵：第五节第 4 条的全部形态；每个新守卫配 mutant
# 形式验证：记录 Z3 假设边界；不可形式化处标注“仅差分佐证”
# 交叉验证：三 oracle 一致；layer-disagreement = 0；静态证明与 replay 一致
# ontology：SHACL conforms=true；cj-invariants.sparql 全部 ASK true；validate/lint 无错
```

## 八、验收证书（输出模板）

```text
target:            <input path + sha256>
capability before: canonicalExactRate=<n> rawExactRate=<n> oraclePassRate=<n>
                   certificatePassRate=<n> semanticPassRate=<n>
                   idempotencyRate=<n> determinismRate=<n>
                   residueAfter=<n> residueRatio=<n> meetsThreshold=<bool>
                   compactBytesReduction=<n> nodeReduction=<n>
                   sizeDeltaPercent=<n> residueReductionRate=<n> qualityScore=<n>
capability after:  <同一向量>
holdout:           seed=<unseen> cases=<n> dominance=YES/NO
fixed point:       a=<hash> b=<hash> c=<hash>  equal=YES/NO
audit status:      <verified|equivalent|reverted|unverified>  replays=<n>
default path:      reduce=changed=YES/NO  sandbox=changed=YES/NO
                   budgets 2x=changed=YES/NO
architecture:      passes <n>-><n>  analysis layers <n>-><n>  flags <n>-><n>
                   (信息性：只记录增益/表面积，不作否决)
V&V:               检测=PASS 测试=PASS 验证=PASS 评估=PASS 确认=PASS 验收=PASS
                   run-id=<.vv/reports/...>  exit=0
adversarial:       cases=<n> failed=0  mutants-killed=<n>/<n>
formal:            z3 tier=proven bound=<n>  assumptions=<...>
cross-validation:  oracle-agreement=YES  layer-disagreement=0
ontology:          shacl=true  ask=<all true>  validate/lint=clean
verdict:           FRONTIER | ADVANCE | REVERT | INCONCLUSIVE
remaining limits:  <audit.limitations 摘要>
```

## 九、结论规则

- **`FRONTIER`**：能力向量在 holdout 上饱和；第 4 节候选类别逐一评估且无支配候选；默认路径支配所有安全替代或差异已被证明为有意边界；全部底线 / 六门 / 对抗 / 形式 / 交叉验证通过。到此停止，声明“当前设计下的能力前沿”。
- **`ADVANCE`**：至少一个候选产生严格能力增益、无回退、全绿。保留改动，继续下一 tick。
- **`REVERT`**：任一底线失败、任一能力指标确定性回退、或增益只在训练语料成立。回退 `src/`；若暴露真实缺陷，保留失败测试并记录反例。
- **`INCONCLUSIVE`**：某门无法运行或输出不可确定。视为失败，不得写成通过；报告阻塞门与复现命令。

**停止规则**：只有 `FRONTIER` 可以结束一次调用；连续两次 `INCONCLUSIVE` 立即停止并报告阻塞门。禁止把“未跑”写成“通过”，禁止用推理替代命令输出，禁止伪造 hash。

## 十、反模式（出现即判负）

- 新增 Pass / 分析层 / flag 却没有 holdout 能力增益与全绿证据。
- 为了维持“零新增 Pass”而拒绝可测增益（把手段当成目的）。
- 放宽 effect model / observability / 等价判据，让某次重写“合法”。
- 刷新 baseline、降低 `minTests`、加 waiver 来让 `pnpm vv` 变绿以掩盖回退。
- 只跑 `vv:detect` 或单元测试就宣称六门通过；或分开跑六门导致 evidence chain 缺失。
- 用 `residue` 替代 `canonicalExactRate` 作为主指标；把 CFF 的 `canonicalExact = null` 计入通过。
- 调低 scoreboard `--threshold`、换更宽的执行模式或只挑有利样本来制造 PASS。
- 只在见过的 seed / 语料上调参，或用未标注残差自证能力。
- 用墙钟预算、随机顺序或未固定 seed 制造不可复现结果。
- 把 fail-closed 回退得到的相同字节当作“不动点”。
- 用“分析表明 / 看起来 / 应该”替代命令、退出码、hash 与 artifact。

## 十一、安全卫生

未经明确授权：不 commit、不 push、不创建 / 评论 PR、不改写 git 历史、不删除未跟踪的用户文件；不对目标输出使用 `--fix`；不削弱测试、基线或守卫来换取绿色。
