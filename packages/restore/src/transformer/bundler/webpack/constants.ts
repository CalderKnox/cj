import { DEFAULT_MAX_EDGES, DEFAULT_MAX_FACTORIES } from "../factory-graph.js";

/** pass 标识与公共预算。 */
export const WEBPACK_PASS = "webpack";

/** Plain JSON object accepted by deterministic evidence records. */
export interface JsonObject {
  [key: string]: JsonSerializable | undefined;
}

/** JSON value accepted by deterministic evidence records. */
export type JsonSerializable =
  | string
  | number
  | boolean
  | null
  | readonly JsonSerializable[]
  | JsonObject;

/** pass 标识与公共预算。 */
export const WEBPACK_KIND = "unpack-bundle";
export const WEBPACK_INTERNAL_PREFIX = "__webpack_unpacked_exports_";
export const MAX_WEBPACK_MODULES = DEFAULT_MAX_FACTORIES;
export const MAX_WEBPACK_EDGES = DEFAULT_MAX_EDGES;

export const PLUGIN_NAME = "unpack-webpack-bundles";
export const REQUIRE_NAME = "__webpack_require__";
export const MODULE_MAP_NAME = "__webpack_modules__";

export const CACHE_NAMES = new Set([
  "__webpack_module_cache__",
  "installedModules",
  "__webpack_require__c",
]);

export const MARKER_NAMES = new Set([
  REQUIRE_NAME,
  MODULE_MAP_NAME,
  "__webpack_module_cache__",
  "__webpack_require__c",
]);

/** runtime 中允许出现的未绑定全局；其余只可能是宿主注入。 */
export const RUNTIME_GLOBALS = new Set([
  "undefined",
  "Object",
  "Array",
  "Error",
  "TypeError",
  "String",
  "Number",
  "Boolean",
  "JSON",
  "Symbol",
  "Promise",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
]);
