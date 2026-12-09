/** P3-E Browserify pass：公开常量、内部绑定前缀与宿主模块清单。 */

const BROWSERIFY_PASS = "browserify";

const BROWSERIFY_BUNDLE_KIND = "unpack-bundle";

const BROWSERIFY_MODULE_KIND = "expose-module";

/** 受限子集的预算；超过即拒绝，不截断。 */
const BROWSERIFY_LIMITS = Object.freeze({
  maxModules: 128,
  maxRequireEdges: 4096,
  maxFactoryNodes: 50_000,
});

const NAME_PREFIX = "__browserify_";

/** 宿主 / 外部模块名：自包含 bundle 内不允许解析到这些 id。 */
const HOST_MODULES = new Set([
  "assert",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "constants",
  "crypto",
  "dgram",
  "diagnostics_channel",
  "dns",
  "domain",
  "events",
  "fs",
  "fs/promises",
  "http",
  "http2",
  "https",
  "inspector",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "repl",
  "stream",
  "string_decoder",
  "sys",
  "timers",
  "timers/promises",
  "tls",
  "trace_events",
  "tty",
  "url",
  "util",
  "v8",
  "vm",
  "wasi",
  "worker_threads",
  "zlib",
  "__dirname",
  "__filename",
  "global",
  "window",
  "document",
  "Buffer",
]);

const DYNAMIC_SCOPE_NAMES = new Set(["eval", "Function"]);

export {
  BROWSERIFY_PASS,
  BROWSERIFY_BUNDLE_KIND,
  BROWSERIFY_MODULE_KIND,
  BROWSERIFY_LIMITS,
  NAME_PREFIX,
  HOST_MODULES,
  DYNAMIC_SCOPE_NAMES,
};
