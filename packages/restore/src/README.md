# packages/restore/src — 代码还原层

**结论：`restore` 负责把守卫式变换、候选重建和封闭验证编排成 fail-closed 流程；证据不足时保留原始输入，不能把快速去混淆误当作已验证交付。**

```text
交付目标：把守卫式变换、候选重建与封闭验证编排成 fail-closed 流程
│
├── 1. 变换与重建     守卫式 pass、共享固定点驱动与 rebuild 候选生成
├── 2. 还原与清洁     restore 动态证据裁决、clean 强制严格验证与输出 lint
└── 3. 证据与回退     证据不足保留原始输入；快速去混淆不等于已验证交付
```

阅读顺序：先看流水线与回退边界，再按[还原规格](../../../docs/restore-spec.md)核对引擎验证，最后定位各变换目录的实现。

`restore` 由原变换层升维而来：除了语法变换与分析、建模，还负责编排 `packages/engine/src` 提供的封闭运行时与等价性验证。各文件的职责不在本文件重复：分层职责见[还原规格 §2](../../../docs/restore-spec.md#2-分层架构)，包级定位见根 [README → 目录结构](../../../README.md#目录结构)。

固定点驱动位于 `packages/core/src/shared/fixpoint.ts`：所有流水线共用 `Object.is(上一轮输出, 本轮输出)` 的终止语义（区分 `+0` / `-0`、`NaN` 自反）；`rebuild` 在振荡或 `maxRounds` 未收敛时回退输入。`packages/restore/src/rebuild.ts` 的 `DEFAULT_TRANSFORMS` 与 `REBUILD_PASSES` 分别是 rebuild 开关和可选 pass 顺序的单一事实源；case 分支 / 状态表达式、全局引用与 inline 应用等共享逻辑由 transformer 内的 helper 拥有，Scope / 绑定解析由 `packages/core/src/utils/scope.ts` 的 core 工具拥有，不改变各 pass 的接受 / 拒绝契约。动态求值只接收 `packages/engine/src` 提供的沙箱执行器，`rebuildBundle()` 仍然从不执行输入。

`cleanBundle()` 的沙箱与非沙箱路径共用 `restoreForClean()` 强制 strict / verify / replays 下限，并在 `checkCleanOutput()` 汇合到同一输出 lint 门禁；这是 clean 审计、revert 与最终输出语义的唯一编排路径。

封闭运行时与等价验证（`closed.ts` / `snapshot.ts` / `describe.ts` / `equivalence.ts`）位于 `packages/engine/src`，`restore` 经 `@cj/engine` 的根入口及其子路径（`equivalence.js`、`closed.js`、`hash.js` 等）使用它们。

```js
import { restoreProgram } from "@cj/restore";

const { code, audit } = await restoreProgram(source, {
  replays: 2,
  runtime: "quickjs", // 默认
});

console.log(audit.status); // verified | reverted | unverified
console.log(audit.equivalence.status); // equivalent | different | unstable | inconclusive | skipped | error
console.log(audit.runtime?.seed); // 有运行时证据时显示 seed；跳过验证时可能为 null
```

规格与验收标准见 [`docs/restore-spec.md`](../../../docs/restore-spec.md)；重建细节见 [`docs/bundle-rebuild.md`](../../../docs/bundle-rebuild.md)。

## 洞察证据（可选）

`rebuildBundle()` / `restoreProgram()` / `cleanBundle()` 接受 `insight: true` 或 `insight: { ... }`。它会调用 `packages/analysis/src/restore-evidence.ts` 的单一门面，
把 `investigate()` 压缩成 `audit.insight`；`restore` 的审计还在 `audit.rebuild.insight` 保留重建阶段的同一证据：

- `judgement` / `counts` / `limitations`：总体评估与预算截断；
- `candidates`：疑似死定义、不可达函数、递归环、不可调用调用、矛盾；
- `probes` / `seeds`：动态执行器可消费的探针与 concolic 输入计划。
- `--runtime-trace`：`runtime-instrument.ts` 对内存副本插桩，在 quickjs 封闭运行时采集调用 / 分支 / 参数值 / 值流污点，写入 `audit.runtimeTrace`；未插桩对照运行带有 `call` 目标时只对合并后的源码求值一次。
- `--fuzz`：执行 concolic campaign，记录异常（crash）与真实分支覆盖到 `audit.fuzz`；差分比较中两侧均为 `asyncOnlyTruncated` 时按可比较处理，而不是判为不完整。

证据默认关闭，不直接决定删除或等价判定。启用验证驱动的 `--reduce` 时，洞察候选可调整尝试顺序；每个候选仍须通过封闭运行时等价验证。CLI 入口是 `--rebuild/--restore/--clean --insight`（`--insight` 与 `--analyze` 组合时输出洞察 JSON）。
