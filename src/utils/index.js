export { generate, transformSync } from "./babel.js";

export {
  buildPlugins,
  deobfuscate,
  deobfuscateAsync,
  runPipeline,
} from "./deobfuscate.js";

export { readTextFile, writeTextFile } from "./fs.js";

export { collectGlobalTaint, isUnshadowedGlobal } from "./globals.js";

export { isAlive } from "./path.js";

export {
  collectPatternNames,
  getVarScope,
  isSameBinding,
  isScopeInside,
} from "./scope.js";
