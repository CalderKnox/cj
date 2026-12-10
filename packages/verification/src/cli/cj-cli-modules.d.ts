/**
 * The published `cj` package only exposes `"."` and `"./cli.js"` subpaths, but
 * the CLI unit tests exercise the internal option registry and adapters. These
 * ambient declarations bind those internal specifiers to the workspace
 * package's generated declarations so the tests typecheck without widening the
 * public package exports.
 */
declare module "cj/cli/options.js" {
  export type { OptionSpec } from "../../../cj/dist/tsc/cli/options.js";
  export {
    CATEGORIES,
    DEFAULT_MODE,
    FLAG_INDEX,
    HELP,
    MODES,
    OPTION_SPECS,
    parseArgs,
  } from "../../../cj/dist/tsc/cli/options.js";
}

declare module "cj/cli/adapters.js" {
  export {
    toAnalyzeProgramOptions,
    toCleanOptions,
    toDeobfuscateOptions,
    toRebuildOptions,
    toRestoreOptions,
  } from "../../../cj/dist/tsc/cli/adapters.js";
}
