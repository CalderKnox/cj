import { requireCaseCoordinates } from "../generator.js";
import { testedVariantCase, variantAt } from "./contract.js";
import type { CaseVariant } from "./contract.js";

/**
 * Browserify unpacking 语料模块（P3-E）。
 *
 * 按 P3-C 契约导出 `{ id, kind, resolver, variants, generate }`；P3-J 负责把
 * 它追加到 `packages/verification/src/reconstruction/cases/index.ts`，本文件不修改注册表。
 *
 * 每个 case 仍是 `(original, obfuscated, config)` 三元组：
 * - `obfuscated` 是受限子集的 Browserify bundle；
 * - `original` 是同一行为的直白 script 形态；
 * - `config.verdict` / `config.expected` 描述 `runBrowserifyUnpack` 应有的
 *   accept / refuse 裁决。
 *
 * 只在可静态解释的窄形态上生成语料：固定 shim、字面量模块表、字面量
 * `require` 实参。Refuse 变体覆盖 require 别名 / 非字面量 / 宿主模块 /
 * 动态属性 / 模块表改写 / ESM / 全局属性差异 / 预算。
 */

const RESOLVER = "runBrowserifyUnpack";

/** 超过 `BROWSERIFY_LIMITS.maxModules = 128`。 */
const BUDGET_MODULE_COUNT = 129;

const SHIM_HEAD = `(function (modules, entry) {
  var cache = {};
  function require(id) {
    if (cache[id]) { return cache[id].exports; }
    var module = (cache[id] = { exports: {} });
    modules[id](require, module, module.exports);
    return module.exports;
  }`;

const SHIM_TAIL = `  return require(entry);
})`;

function indent(body: string) {
  return body
    .split("\n")
    .map((line) => (line.length > 0 ? `    ${line}` : line))
    .join("\n");
}

function moduleEntry(id: string, body: string) {
  return `  ${JSON.stringify(id)}: function (require, module, exports) {
${indent(body)}
  }`;
}

/**
 * 构造受限子集 bundle。`shimExtra` 放在 `return require(entry)` 之前，用于
 * 生成“模块表改写”等拒绝形态。
 */
interface BrowserifyDetails {
  value?: number;
  modules?: number;
  edges?: number;
  hostModule?: string;
  key?: string;
  moduleCount?: number;
}

interface BuiltBrowserifyCase {
  original: string;
  obfuscated: string;
  details: BrowserifyDetails;
}

function bundle({
  entries,
  entry,
  shimExtra = "",
}: {
  entries: readonly (readonly [string, string])[];
  entry: string;
  shimExtra?: string;
}) {
  const map = entries.map(([id, body]) => moduleEntry(id, body)).join(",\n");

  return `${SHIM_HEAD}
${shimExtra ? `  ${shimExtra}\n` : ""}${SHIM_TAIL}({
${map}
}, ${JSON.stringify(entry)});`;
}

function valueFor(seed: number, index: number) {
  return 40 + ((seed * 31 + index * 7) % 10);
}

function acceptMinimal(seed: number, index: number) {
  const value = valueFor(seed, index);

  return {
    original: `console.log("answer", ${value});
${value};`,
    obfuscated: bundle({
      entries: [
        [
          "./answer",
          `console.log("answer", ${value});
module.exports = ${value};`,
        ],
      ],
      entry: "./answer",
    }),
    details: { value, modules: 1, edges: 0 },
  };
}

function acceptRequireEdge(seed: number, index: number) {
  const value = valueFor(seed, index);

  return {
    original: `console.log("a");
console.log("b", ${value + 1});
${value + 1};`,
    obfuscated: bundle({
      entries: [
        ["./a", `console.log("a");\nmodule.exports = ${value};`],
        [
          "./b",
          `var a = require("./a");
console.log("b", a + 1);
module.exports = a + 1;`,
        ],
      ],
      entry: "./b",
    }),
    details: { value, modules: 2, edges: 1 },
  };
}

function requireEdge(body: string) {
  return (seed: number, index: number) => {
    const value = valueFor(seed, index);
    return {
      original: `${value + 1};`,
      obfuscated: bundle({
        entries: [
          ["./a", `module.exports = ${value};`],
          ["./b", body],
        ],
        entry: "./b",
      }),
      details: { value },
    };
  };
}

function singleFactory(prefix: string, detail: BrowserifyDetails = {}) {
  return (seed: number, index: number) => {
    const value = valueFor(seed, index);
    const body = `${prefix}\nmodule.exports = ${value};`;
    return {
      original: `${value};`,
      obfuscated: bundle({ entries: [["./b", body]], entry: "./b" }),
      details: { value, ...detail },
    };
  };
}

function valueBundle(value: number, shimExtra = "") {
  return bundle({
    entries: [["./a", `module.exports = ${value};`]],
    entry: "./a",
    shimExtra,
  });
}

function shimMutation(shimExtra: string) {
  return (seed: number, index: number) => {
    const value = valueFor(seed, index);
    return {
      original: `${value};`,
      obfuscated: valueBundle(value, shimExtra),
      details: { value },
    };
  };
}

function refuseEsm(seed: number, index: number) {
  const value = valueFor(seed, index);

  return {
    original: `${value};
export const value = ${value};`,
    obfuscated: `import cue from "./cue";
${valueBundle(value)}`,
    details: { value },
  };
}

function refuseGlobalProperty(seed: number, index: number) {
  const value = valueFor(seed, index);

  return {
    original: `var bundle = ${value};`,
    obfuscated: `var bundle = ${valueBundle(value)}`,
    details: { value },
  };
}

function refuseBudget(seed: number, index: number) {
  const value = valueFor(seed, index);
  const entries: [string, string][] = [];

  for (let moduleIndex = 0; moduleIndex < BUDGET_MODULE_COUNT; moduleIndex++) {
    entries.push([
      `./m${moduleIndex}`,
      moduleIndex === 0 ? `module.exports = ${value};` : "module.exports = 0;",
    ]);
  }

  return {
    original: `${value};`,
    obfuscated: bundle({ entries, entry: "./m0" }),
    details: { value, moduleCount: BUDGET_MODULE_COUNT },
  };
}

/**
 * 变体表。`build(seed, index)` 返回 `{ original, obfuscated, details }`。
 */
interface BrowserifyVariant extends CaseVariant {
  readonly build: (seed: number, index: number) => BuiltBrowserifyCase;
}

function refusal(
  name: string,
  check: string,
  code: string,
  build: BrowserifyVariant["build"]
) {
  return {
    name,
    verdict: "refuse" as const,
    reason: check,
    check,
    code,
    build,
  };
}

export const BROWSERIFY_VARIANTS: readonly BrowserifyVariant[] = Object.freeze([
  {
    name: "accept-minimal-single-module",
    verdict: "accept",
    reason: null,
    check: "static-module-graph",
    code: null,
    build: acceptMinimal,
  },
  {
    name: "accept-require-edge",
    verdict: "accept",
    reason: null,
    check: "static-module-graph",
    code: null,
    build: acceptRequireEdge,
  },
  refusal(
    "refuse-require-alias",
    "require-binding",
    "alias",
    requireEdge('var r = require;\nmodule.exports = r("./a") + 1;')
  ),
  refusal(
    "refuse-require-non-literal",
    "static-require",
    "non-literal",
    // Keep the ID dynamic through constant propagation.
    requireEdge(
      "module.exports = require(globalThis.__cj_missing_module_id) + 1;"
    )
  ),
  refusal(
    "refuse-require-rebinding",
    "require-binding",
    "rebinding",
    singleFactory("require = function () { return 0; };")
  ),
  refusal(
    "refuse-host-module",
    "module-graph",
    "host-module",
    singleFactory('if (false) { require("fs"); }', { hostModule: "fs" })
  ),
  refusal(
    "refuse-dynamic-property",
    "static-property",
    "dynamic-property",
    singleFactory('var key = "x";\nexports[key] = 1;', { key: "x" })
  ),
  refusal(
    "refuse-module-table-rewrite",
    "browserify-shim",
    "module-table-rewrite",
    shimMutation("modules.extra = true;")
  ),
  refusal(
    "refuse-module-table-escape",
    "browserify-shim",
    "module-table-escape",
    shimMutation("function sink(value) { return value; }\n  sink(modules);")
  ),
  refusal("refuse-esm", "script-only", "esm-source", refuseEsm),
  refusal(
    "refuse-global-property",
    "global-property",
    "top-level-var",
    refuseGlobalProperty
  ),
  refusal("refuse-budget", "within-budget", "module-budget", refuseBudget),
]);

/**
 * 生成一个 Browserify 语料 case。
 *
 * @param {{ seed?: number, index?: number }} [options]
 * @returns {object}
 */
export function generateBrowserifyCase({
  seed = 1,
  index = 0,
}: {
  seed?: number;
  index?: number;
} = {}) {
  requireCaseCoordinates({ seed, index });
  const variant = variantAt(BROWSERIFY_VARIANTS, index);
  const built = variant.build(seed, index);
  return testedVariantCase(
    built,
    variant,
    { seed, index },
    "browserify",
    RESOLVER
  );
}

const browserifyCaseModule = Object.freeze({
  id: "browserify",
  kind: "browserify",
  resolver: RESOLVER,
  benchmark: Object.freeze({
    metric: "browserifyUnpackCanonicalExactRate",
    threshold: 1,
  }),
  variants: BROWSERIFY_VARIANTS,
  generate: generateBrowserifyCase,
});

export { browserifyCaseModule };
export default browserifyCaseModule;
