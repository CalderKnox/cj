/**
 * cj 严格 V&V 公共入口。
 *
 * 这是仓库级验证工具，不属于发布库 API。各阶段实现位于
 * `tools/vv/stages/`，跨阶段编排在 `tools/vv/run.js`。
 */
export {
  loadConfig,
  mergeConfig,
  validateConfig,
  DEFAULT_CONFIG,
} from "./config.js";

export { loadCorpus, hashCorpus, assertUniqueIds } from "./corpus/index.js";

export {
  computeChain,
  computePayloadHash,
  createEvidenceWriter,
  findLatestReportDir,
  genesisHash,
  loadArtifacts,
  loadManifest,
} from "./evidence.js";

export { execute } from "./harness/execute.js";

export {
  createAnalyzer,
  analyzeCode,
  parseCode,
} from "./harness/static-analysis.js";

export { createTransformCache } from "./harness/transform.js";

export { renderConsoleSummary, renderMarkdown } from "./report.js";

export { CHECK_LANES } from "./checks/index.js";

export { emptyLaneRun, laneHasFailures, runLane, runLaneSet } from "./lanes.js";

export { TEST_LANES } from "./test-lanes/index.js";

export { VALIDATE_LANES } from "./validate/index.js";

export { buildManifest, createContext, runStage, runStages } from "./run.js";

export { STAGE_META, STAGE_ORDER } from "./stage-order.js";

export { runDetect } from "./stages/detect.js";

export { runTest } from "./stages/test.js";

export { runVerify } from "./stages/verify.js";

export { runEvaluate } from "./stages/evaluate.js";

export { runConfirm } from "./stages/confirm.js";

export { runAccept } from "./stages/accept.js";
