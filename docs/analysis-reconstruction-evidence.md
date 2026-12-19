# CJ 分析与重建证据账本

**用最小反例确定缺口，再用可重复实验判断修复是否成立。这里的历史观测用于设计验收，不授权开启新能力。**

```text
结论：历史观测只用于设计验收，不授权开启新能力
│
├── 方法        最小反例定位缺口 → 可重复实验判断修复；证据分实测 / 源码确认 / 有限证明 / 反例推翻 / 待验证
├── 观测        E01 真实语料调用目标（106 文件 / 75,766 调用点 / 54,617 未解析）；E02–E07 结构恢复、最小反例、测试与成本
└── 放行        十二轮对抗审查与计分规则决定接受或暂停；当前没有任何新能力凭此文档获准发布
```

[计划总纲](analysis-reconstruction-maximization-plan.md) · [并行任务表](analysis-reconstruction-agent-tasks.md)

记录日期为 2026-12-16。审查基点为 `030a804d1654d3d706bfbbb35373a744d6c8cc77`。规划审查由六个独立 Agent 参与，先分领域审查，再交换结论反驳，最后对指标与分工复审。下方十二轮是未来各项能力的验收流程。当前没有任何新能力凭此文档获准发布。

## 证据分级

- **实测**给出具体输入、版本、观察和复现方法。范围限于此次样本。
- **源码确认**说明实现路径与默认开关，不能代替行为测试。
- **有限证明**列明前提、证明方式、适用子集和观察边界。重放相同只能说明给定配置下可见的行为一致。
- **反例推翻**用最小对照否定原命题，保留反例及未被推翻的范围。
- **待验证**列为任务，不计入现有能力。无法复现的历史记录另标来源，禁止算作本次测试。

## E01 · 真实语料与调用目标

**实测。** 真实清单中 106 个文件逐一校验字节数和 SHA-256，全部匹配。默认分析与仅启用调用图两次统计，总调用数和未解析数相同。默认分析期间未创建沙箱，分析后输入哈希仍与清单一致。

| 输入 | 文件数 | 调用点 | 未解析 | 报告错误数 | 报告完整数 |
| ---- | -----: | -----: | -----: | ---------: | ---------: |
| 脚本 |    101 | 74,710 | 53,718 |          0 |          0 |
| 模块 |      5 |  1,056 |    899 |          0 |          0 |
| 合计 |    106 | 75,766 | 54,617 |          0 |          0 |

报告不完整表示仍有已知限制。调用点是静态位置，并非运行次数。未解析数包含外部函数和宿主对象，不能据此推断准确率。

| 未解析原因                 | 位置数 |   涉及文件数 | 首要调查方向            |
| -------------------------- | -----: | -----------: | ----------------------- |
| non-literal-object         | 36,174 |          105 | A04 对象来源和别名      |
| this-member                |  6,938 |           71 | A04、R03 接收者与身份   |
| unbound-identifier         |  3,895 |          104 | X03 外部环境            |
| non-function-initializer   |  3,641 |           86 | A05、X04 赋值与返回来源 |
| parameter-or-local-binding |  1,830 |           85 | A05 调用上下文          |
| 其余六类                   |  2,139 | 不按文件相加 | 逐类保留未知原因        |

从仓库根执行以下复测。先用 `pnpm build` 生成与待测版本相符的包。脚本只将真实输入作为文本交给分析器。调用图统计口径见 [callgraph](../packages/analysis/src/callgraph.ts) 和 [目标解析器](../packages/analysis/src/call-resolve.ts)。

```bash
node --max-old-space-size=4096 --input-type=module <<'JS'
import fs from "node:fs"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { analyzeProgram } from "@cj/analysis"
import { engineCounters } from "@cj/engine/sandbox.js"
const dir = "corpus/real/"
const { entries } = JSON.parse(fs.readFileSync(dir + "manifest.json", "utf8"))
const sum = {}, reasons = new Map()
const before = engineCounters.sandboxCreations
for (const e of entries) {
  const read = () => fs.readFileSync(dir + e.file)
  const hash = b => createHash("sha256").update(b).digest("hex")
  const bytes = read()
  assert.equal(bytes.length, e.bytes)
  assert.equal(hash(bytes), e.sha256)
  const src = bytes.toString("utf8")
  const a = analyzeProgram(src)
  const g = analyzeProgram(src, { analyses: ["callgraph"] }).callgraph
  assert.equal(g.calls.length, a.summary.callgraph.calls)
  assert.equal(g.unresolvedCalls.length, a.summary.callgraph.unresolved)
  const row = sum[a.sourceType] ??= { files: 0, calls: 0, unknown: 0, errors: 0, complete: 0 }
  row.files++
  row.calls += g.calls.length
  row.unknown += g.unresolvedCalls.length
  row.errors += a.errors.length
  row.complete += Number(a.complete)
  for (const c of g.unresolvedCalls) {
    if (!reasons.has(c.reason)) reasons.set(c.reason, { count: 0, files: new Set() })
    const r = reasons.get(c.reason)
    r.count++
    r.files.add(e.id)
  }
  assert.equal(hash(read()), e.sha256)
}
assert.equal(before, engineCounters.sandboxCreations)
console.table(sum)
console.table([...reasons].map(([reason, r]) => ({ reason, count: r.count, files: r.files.size })))
JS
```

## E02 · “输出改变”与“结构恢复”

**历史记录。** [真实语料基线](../corpus/real/baseline.json)登记了 101 份可执行脚本，其中 100 份通过验证并改变文本。5 份 ESM 单列。静态接受事件 24,061 次，其中 ES6 语法恢复 23,807 次。事件可跨轮重复，变换也可能没有相应的裁决事件。

**实测。** 从历史基线筛出运行时已验证、文本改变且静态接受事件为零的 9 份输入。分别复跑静态重建和封闭还原，9 份封闭还原均验证通过且文本改变。依照[规范化方法](../packages/verification/src/reconstruction/fidelity.ts)，其中 5 份的规范化语法树保持相同，另外 4 份有结构差异。两组都不能单凭这一项判断是否找回目标结构。

```bash
node --input-type=module <<'JS'
import fs from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { normalizeSource } from "./packages/verification/dist/reconstruction/fidelity.js"
import { restoreProgram } from "@cj/restore/restore.js"
import { rebuildBundle } from "@cj/restore/rebuild.js"
const base = JSON.parse(fs.readFileSync("corpus/real/baseline.json", "utf8"))
const tree = s => normalizeSource(s, "program").tree
for (const e of base.results) {
  if (e.runtime?.status !== "verified" || !e.runtime.changed || e.static?.accepts !== 0) continue
  const src = fs.readFileSync("corpus/real/" + e.file, "utf8")
  const opts = { sourceType: "script", adjudication: "full" }
  const r = rebuildBundle(src, opts)
  const v = await restoreProgram(src, { ...opts, replays: 2,
    limits: { maxTimerHorizonMs: 600000, timeoutMs: 5000 } })
  console.log(e.id, v.audit.status, v.audit.equivalence.status, src !== v.code,
    isDeepStrictEqual(tree(src), tree(r.code)), isDeepStrictEqual(tree(src), tree(v.code)))
}
JS
```

完整真实语料复测用 `pnpm reconstruct:real --execute`，省略输出文件参数以保护已有基线。历史数据与新测数据分栏。真实语料缺少配对原文，不能计算原文精确恢复率。详见[真实语料度量](real-bundle-metrics.md)。

## E03 至 E06 · 最小反例

| 编号 | 原命题与对照 | 已观察到的结果 | 裁决 |
| --- | --- | --- | --- |
| E03 | 闭包执行前后都能沿用旧常量 | 函数将 x 改为 9，内部 op 事实仍报告 proven 1（基线 `030a804`）。默认重建保留读取，替成 1 的重放出现差异。A01 后在 `Call` / `New` / `OptionalCall` / `TaggedTemplate` 后返回 `unknown` / `not-proven`，回归见 `packages/verification/src/optimization/op-facts.test.ts` 与 `packages/verification/src/analysis/ir-dataflow.test.ts` | 推翻内部事实总可靠的假设。未证明默认路径误改，保留捕获守卫；op 级事实的调用边界已由 A01 修复 |
| E04 | 未调用函数的重放足以证明函数体等价 | 返回 1 和 2 的函数只声明时相同，调用后不同 | 未观测调用不能证明未来行为 |
| E05 | 两侧同样超出时间窗仍可判等价 | 500 ms 时间窗内等待 2000 ms 的计时器，两侧均截断，结果不确定 | 保留拒绝路径 |
| E06 | 固定点会自动发现所有嵌套跳表 | 同一生成样例单独运行可消除跳表，包入一次普通外循环后仍保留，第二次重建不变 | 确认覆盖缺口，未证明可以直接取消守卫 |

E03 的源码依据为[数据流转移](../packages/analysis/src/ir-dataflow.ts)、[事实查询](../packages/restore/src/transformer/analysis/op-facts.ts)、[传播守卫](../packages/restore/src/transformer/expression/scalar-propagation.ts)和[默认变换](../packages/restore/src/rebuild.ts)。E04、E05 对照[等价判定](../packages/engine/src/equivalence.ts)及[证明边界](engine-verification.md)。E06 对照[跳表候选收集](../packages/restore/src/transformer/control-flow/indirect-jump-pass.ts)和[已有自然循环测试](../packages/verification/src/control-flow.test.ts)。

```bash
node --input-type=module <<'JS'
import { parse } from "@babel/parser"
import traverse from "@babel/traverse"
import { createOpFacts } from "@cj/restore/transformer/analysis/op-facts.js"
import { rebuildBundle } from "@cj/restore/rebuild.js"
import { verifyEquivalence } from "@cj/engine/equivalence.js"
import { generateIndirectJumpCase } from "./packages/verification/dist/reconstruction/generator.js"
const src = "let x=1; function g(){x=9} g(); x;"
let program, read
traverse(parse(src), {
  Program(p) { program = p },
  ReferencedIdentifier(p) { if (p.node.name === "x") read = p }
})
console.log(createOpFacts(program, { sourceHash: "diagnostic" }).queryConstant(read))
console.log(rebuildBundle(src).code)
const f = "function f(){return 1}", g = "function f(){return 2}"
const timer = "setTimeout(()=>{},2000);"
for (const [a,b] of [[src, src.replace(/x;$/, "1;")], [src, src.replace(/x;$/, "9;")],
  [f,g], [f+" f()",g+" f()"], [timer,timer]]) {
  const r = await verifyEquivalence(a,b,{ replays: 2, limits: { maxTimerHorizonMs: 500 } })
  console.log(r.status, r.original.truncated)
}
const base = generateIndirectJumpCase({ seed: 7, index: 0 }).obfuscated
const nested = base.replace("  const J", "  for(let k=0;k<1;k++){\n  const J")
  .replace("\n}\nconsole", "\n}}\nconsole")
for (const code of [base, nested]) {
  const r = rebuildBundle(code, { adjudication: "full" })
  const eq = await verifyEquivalence(code, r.code, { replays: 2 })
  console.log(r.code, eq.status, rebuildBundle(r.code).code === r.code)
}
JS
```

## E07 · 测试、基线和成本

规划阶段共执行两批定向测试，17 个文件 265 项、22 个文件 442 项，合计 707 项通过。另读取同一提交下已有本地报告 `.vv/reports/2026-12-16T06-31-28-356Z/summary.md`，其六阶段结论为 ACCEPTED，测试 3,073 项通过。该目录属于本地生成物，其他工作区应重新执行，不能将旧证据作为新变更的验收。

该报告中的标量传播试验冷、热 P95 比值约为 1.316 和 2.844，成本检查未达标。按[现行试验门槛](../packages/verification/src/vv/validate/optimization.ts)，20 对交替测量中，冷、热 P95 比值均须不超过 1.10，RSS 比值均须不超过 1.15。超限保留试验状态。其他能力单独冻结成本标准，缺失测量时不得默认开放。

## 十二轮对抗审查

每轮登记任务编号、源码与样本哈希、配置、复核人、预期、实际、反证、结论和复现命令。结论为通过、退回或证据不足。修复后从受影响最早一轮开始重跑，保留原失败记录。

| 轮次 | 独立审查动作 | 阻断条件 |
| --- | --- | --- |
| 01 | 在实际输入或最小例中重复问题 | 无法定位或复现 |
| 02 | 核对默认路径、试验选项和旧测试 | 已有能力被重复计作新增 |
| 03 | 核对分层、接口、本体和文件所有权 | 反向依赖、共享写冲突 |
| 04 | 写出必要前提，再逐一去掉 | 前提缺失仍输出确定结论 |
| 05 | 正例验证目标位置和实际结果 | 只改变排版或由无关变换代劳 |
| 06 | 反例核对拒绝位置、原因和保留行为 | 同文件其他拒绝被误当命中 |
| 07 | 手工预期、独立解释或有界证明交叉验证 | 以实现自身作为唯一答案 |
| 08 | 固定次序组合变换，独立二次重建并注入失败 | 不幂等、旧事实复用、应回退却交付 |
| 09 | 在冻结真实语料上逐点比较 | 丢失已有成功位置、漏报异常或改动分母 |
| 10 | 按模板族隔离留出集，盲判后解封 | 同源模板泄漏或针对答案调参 |
| 11 | 固定机器和版本，冷热配对记录时间及内存 | 预算不足却宣称完成，超限仍要求默认上线 |
| 12 | 独立反方复核证据链、已知限制与回滚 | 关键反例未解决或证据无法绑定集成快照 |

## 计分与放行

- 冻结机会点 ID，使用输入哈希、方向、源位置和目标角色区分。跨轮追踪变换来源，无法匹配时标记未知。开发前去除恒等对和重复模板，冻结后不删失败、跳过和拒绝项。
- 分析精确率为正确确定结论数除以全部确定结论数，召回率为正确命中数除以全部应命中数。按方向分别比较，两项均不得退化。空分母标记不适用，未知单列。
- 重建深度为已验证且目标结构恢复的位置数除以全部应恢复位置数。应恢复却拒绝计零。单列必须拒绝的位置并要求全部命中。格式变化、无关删除、重复事件均不加分。
- [成对基准](../packages/verification/src/reconstruction/benchmark.ts)中的规范形、独立行为比较、封闭重放、拒绝和证书有不同分母。每种证据分别报告适用、实测、通过、失败和跳过数。新增不适用案例不得抬高实测通过率。
- 只有严格路径全局失败才按对应入口契约回退，局部拒绝允许其他独立变换继续。检查截断、超时、不稳定、反例、非收敛及 lint 失败。默认分析零执行，静态重建不执行输入。真实样本执行仅限封闭 QuickJS。
- 集成负责人在同一干净快照上依次运行下列命令。显式核对工作树哈希、配置、语料、各阶段证据链和跳过项。若涉及运行时，再运行 `pnpm engine:verify`。不得拼接分支报告。

```bash
pnpm typecheck
pnpm test
pnpm reconstruct:bench
pnpm reconstruct:real --execute
pnpm vv
```

具体流程遵循[六阶段验收契约](verification-validation.md)和[混合分析规格](hybrid-analysis-optimization-spec.md)。全量通过后仍需逐项核对上述发布门槛。
