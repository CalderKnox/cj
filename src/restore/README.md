# src/restore — 代码还原层

`restore` 由原变换层升维而来：除了语法变换与分析、建模，还负责编排
`src/engine/` 提供的封闭运行时与等价性验证。

| 目录                                                                            | 职责                                                                         |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `analysis/`                                                                     | MECE 程序分析引擎（CFG、数据流、抽象解释、符号执行、污点、调用图）与效果分类 |
| `model/`                                                                        | directives / module / binding 结构契约、变换统计                             |
| `transformer/{expression,statement,declaration,control-flow,inline,reference}/` | 等价变换 pass                                                                |
| `rebuild.js`                                                                    | 无副作用固定点重建                                                           |
| `clean.js`                                                                      | `cleanBundle()`：一站式 fail-closed 清洁（强制验证）                         |
| `restore.js`                                                                    | `restoreProgram()`：重建 + 闭环境等价 + fail-closed 审计                     |

封闭运行时与等价验证（`closed.js` / `snapshot.js` / `describe.js` /
`equivalence.js`）位于 `src/engine/`，`restore` 只通过
`src/engine/index.js` 使用它们。

```js
import { restoreProgram } from "./src/restore/index.js";

const { code, audit } = await restoreProgram(source, {
  replays: 2,
  runtime: "quickjs", // 默认
});

console.log(audit.status); // verified | reverted | unverified
console.log(audit.equivalence.status); // equivalent | different | unstable | skipped
console.log(audit.runtime.seed); // 固定 seed
```

规格与验收标准见 [`docs/restore-spec.md`](../../docs/restore-spec.md)；重建细节见
[`docs/bundle-rebuild.md`](../../docs/bundle-rebuild.md)。
