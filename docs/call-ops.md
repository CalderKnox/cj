# Cut 1 规格：`buildCallOps` 与调用策略（及 verifier 接续）

- 状态：设计；实现待用户确认预算与顺序。
- 基线：`main` = `origin/main` = `4922c8e`，Cut 0 完成；分析模块 **15,103** 行，上限 15,110，余量 **7 行**。
- 原则：Cut 0 的 `net <= 0` 是去重刀的门禁；Cut 1 是能力刀，必须显式决定是否接受文档化预算。不得私自放宽。
- 演进：本规格的 Cut 1a/1b 已作为 IR-0a/IR-0b 吸收进 **CJIR**；长期路径见 [`analysis-ir.md`](analysis-ir.md)。

## 1. 范围

| 切 | 内容 | 不包含 |
| --- | --- | --- |
| **Promotion** | 历史 `src/restore/analysis/` → 当前 `src/insights/`，零语义变化 | 任何新分析能力 |
| **Cut 1a** | `buildCallOps` + `CallOp` 投影 + 调用策略；替换 callgraph/taint/abstract/index 的重复编排 | registry、verifier、planner |
| **Cut 1b** | `verifyOps` 接线；诊断进入 `errors`/`limitations`，失败关闭 | registry（等第二个 op/interface） |
| **Cut 2** | 第二个 op/interface 出现后引入 registry + verifier 查询 | 全量 MLIR dialect 栈、planner |

## 2. `buildCallOps` 契约

```js
buildCallOps(programCFG, { table, referencesById, cfgs, context = null }) -> {
  ops,                       // CallOp[]，全局 id 0..n-1
  byNodeId: Map<number, CallOp[]>,
  byNode: WeakMap<Node, CallOp>,
  byId: Map<number, CallOp>,
  diagnostics: Diagnostic[], // verifier 结果；Cut 1a 为空
}
```

- 遍历顺序：`cfgs` 顺序 → 每个 cfg 的 `referencesById.get(cfg.id).calls` 存储顺序。
- `sourceOrder` = per-cfg 记录下标；`id` = 全局计数器；结果深冻结。
- `identity = calleeIdentityOf(record.path.node, record.path, table)`。
- `resolution = context ? resolveCall(identity, record.path, context) : {resolution:"none", resolved:[], reason:null}`。
- `intrinsicEffects = intrinsicCallEffects(record.node)`。
- `site = record`；`node/path/loc` 来自 record。
- `byNode` 用实时 AST 节点作 key；`byNodeId` 按记录顺序。
- 字段用 `opName: "js.call"`，避免与 callee `name` 冲突。
- 结果只读：不修改 AST，不执行输入。

### CallOp 字段

```text
opName, id, dialect, nodeId, cfgId, caller,
form, calleeKind, computed, optional, optionalMember,
name, patternName, bindingKey, accessPath, receiverPath, property,
keyMayBeObject, argumentPaths, argumentKinds, targetName,
resolution, reason, targets, intrinsicEffects, sourceOrder,
inputs{callee,receiver,key,args}, node, path, loc, site
```

### 投影

- `callSiteRecordOf(op)` → `op.site`（references 记录，含 live node/path/loc）。
- `callGraphFieldsOf(op)` → `{nodeId,name,bindingKey,accessPath,argumentAccessPaths,node,path,loc}`。
- `abstractUnresolvedOf(op)` → `!op.bindingKey || op.bindingKey.startsWith("global:")`；**保持 abstract 语义，不使用 callgraph resolution**。
- `observationTargetOf(op)` → `op.targetName`。

### 策略（op-based，不是 node-based）

- `taintPolicyOf(op)`：sanitizer / source / receiver / override 的匹配结果与 marker。
- `symbolicPolicyOf(op)`：观测 target 与失效范围。
- `abstractPolicyOf(op)`：调用后失效的 captured/global 集合。
- 偏差说明：spec 早期写的是 `...OfNode(node)`；op 已带身份，按 node 重新推导会制造第二权威。Cut 1 统一使用 `...Of(op)`。

## 3. 消费者契约

### callgraph

- `buildCallOps` 在 `buildCallGraph` 内调用；`selected = ops.slice(0, maxCalls)`。
- 删除原始 `rawCalls` 收集/排序（约 19 行）和逐 call 的 `calleeIdentityOf`/`resolveCall`（约 6 行）。
- `callRecord` 用 `callGraphFieldsOf(op)` + `op.resolution`/`op.targets`。
- `buildSummaries`、`bindingKeyOfFunction`、`parentNodeIdOf`、`parentCFGOf` 保留。

### taint-flow / taint-findings

- `evalCall` 用 `taintPolicyOf(op)`；保持“先求全部实参 → sanitizer 短路 → source 匹配 → receiver → override”的顺序。
- `taint-findings` 用同一 policy 的 sanitizer/sink 结果。
- 删除本地 `isFunctionNode`/`isClassNode`（改用 `op-ast`）、`staticName`（改用 `staticKeyOf`）、`evalReceiver`（用 `receiverPath`）、`taint-spec.calleeIdentity`（消费者改用 op 字段）。

### symbolic-evaluate / abstract-interpretation / index

- symbolic：保留 `isCallNode`/`targetNameOf`；只接 `observationTargetOf`，不引入 op 级 plumbing。
- abstract：`countCalls` 接收 `references`，去掉二次 `extractReferences`；使用 `abstractUnresolvedOf`。
- index：把 `taintCallGraph` 的 `cfg` 补全移入 `buildCallGraph`；只构建一次 ops，传给 callgraph/taint。

## 4. verifier（Cut 1b）

- `verifyOps(ops)` 在 build 时运行，**返回诊断，不抛异常**。
- `buildCallGraph` 把诊断并入 `errors`/`limitations`，并置 `complete=false`；非法 op 不得静默丢弃。
- 结构检查：form、calleeKind、receiver、argument paths/kinds、effects 顺序、resolution/targets、sourceOrder、attribute 中不得含 AST 节点。
- **registry 延后到 Cut 2**：当前只有 `js.call`；一-entry registry 是 shadow surface。verifier 可独立运行，不依赖 registry。
- 本体：Cut 1a 落地后，`cj:OpDefinition` 出现第一个真实个体（`js.call`），INV-10（零个体）必须替换；`VerifierRule` 只在 Cut 1b 成为生产代码后加入。

## 5. LOC 预算

| 方案 | 新增 | 删除 | 净变化 | 门禁 |
| --- | --: | --: | --: | --- |
| Promotion | 0 | 0 | 0 | 全量 `pnpm vv`，报告逐字节一致 |
| Cut 1a | 145–205 | 80–100 | **+45 ~ +125** | 需用户批准 `+≤120` 预算 |
| Cut 1b | 120–180 | 0–20 | **+120 ~ +180** | 需独立预算或额外删除 |
| Cut 2 registry | 100–150 | 0 | **+100 ~ +150** | 等第二个 op/interface |

当前余量 7 行；Cut 1a 必须显式批准预算，否则不应开始。

## 6. 验收门禁

- 单元/行为：`pnpm exec vitest run tests/analysis ...`，全绿。
- 静态：`loc-budget`、`export-surface`、`taxonomy`；报告 golden 不变；公共导出不变。
- 全量：`pnpm vv` 六阶段 ACCEPTED。
- 留出/敏感性：`node tests/reconstruction/cli.js --count 10 --seed 12345 --cff` 与 `--seed 777 --cff`，均 PASS。
- 反事实 mutant：删 `call` 效果、删 eval/Function meta、忽略 member mutation，必须打破测试。
- 本体（Cut 1a/Cut 1b）：`validate`/`lint`/SHACL/12 ASK；INV-10 替换为真实的 `js.call` op 事实。

## 7. 需要用户拍板

1. Cut 1a 是否接受 **+≤120** 的文档化预算？
2. registry/verifier 是否按“Cut 1b verifier、Cut 2 registry”拆分？
3. 机械升格是否先做（推荐是）？
