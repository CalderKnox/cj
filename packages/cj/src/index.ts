export {
  buildPlugins,
  deobfuscate,
  deobfuscateAsync,
} from "@cj/restore/deobfuscate.js";

export { mergeDeclarationAndAssignment } from "@cj/restore/transformer/declaration/index.js";

export {
  cleanBundle,
  cleanBundleAsync,
  rebuildBundle,
  restoreProgram,
} from "@cj/restore";

export { analyzeProgram } from "@cj/analysis";
export { INSIGHT_SCHEMA_VERSION, investigate } from "@cj/analysis/insight.js";
