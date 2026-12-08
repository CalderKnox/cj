export { buildPlugins, deobfuscate, deobfuscateAsync } from "./utils/index.js";

export { mergeDeclarationAndAssignment } from "./restore/transformer/declaration/index.js";

export {
  cleanBundle,
  cleanBundleAsync,
  rebuildBundle,
  restoreProgram,
} from "./restore/index.js";

export { analyzeProgram } from "./insights/index.js";
export { investigate, INSIGHT_SCHEMA_VERSION } from "./insights/insight.js";
