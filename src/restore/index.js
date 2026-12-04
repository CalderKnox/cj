/**
 * `src/restore` 公共入口。
 *
 * 内部分层：
 * - 顶层 `../analysis/`：效果分类与纯度；
 * - `model/`：结构契约、变换统计；
 * - 各 pass 目录：等价变换；
 * - `runtime/`：封闭运行时；
 * - `verify/`：闭环境差分与重放；
 * - `restore.js`：编排与 fail-closed 审计。
 */

export {
  EFFECT_CATEGORIES,
  classifyExpression,
  classifyExpressionEffects,
  classifyStatement,
  isPureExpression,
} from "../analysis/effect-model.js";

export {
  ANALYSIS_IDS,
  ANALYSIS_LAYERS,
  DEFAULT_BUDGETS,
  analyzeProgram,
  validateAnalysisLayers,
} from "../analysis/index.js";

export { buildContract, checkContract } from "./model/contract.js";

export { rebuildBundle } from "./rebuild.js";

export { cleanBundle, cleanBundleAsync } from "./clean.js";

export { restoreProgram } from "./restore.js";

export {
  DEFAULT_SEAL,
  createClosedRuntime,
  fingerprintResult,
  replayProgram,
  verifyEquivalence,
} from "../engine/index.js";
