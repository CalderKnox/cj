import { sha256, stableStringify } from "../../vv/harness/stable.js";
import { variantAt } from "./contract.js";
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

const SUBSET = "cj-core-stmt-tested-v0";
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

function refuseRequireAlias(seed: number, index: number) {
  const value = valueFor(seed, index);

  return {
    original: `${value + 1};`,
    obfuscated: bundle({
      entries: [
        ["./a", `module.exports = ${value};`],
        [
          "./b",
          `var r = require;
module.exports = r("./a") + 1;`,
        ],
      ],
      entry: "./b",
    }),
    details: { value },
  };
}

function refuseRequireNonLiteral(seed: number, index: number) {
  const value = valueFor(seed, index);

  return {
    original: `${value + 1};`,
    obfuscated: bundle({
      entries: [
        ["./a", `module.exports = ${value};`],
        [
          "./b",
          // 不要用可被常量传播折叠的局部别名：否则生产流水线会把
          // `require(id)` 变成字面量并合法解包，refuse 语料就失去意义。
          `module.exports = require(globalThis.__cj_missing_module_id) + 1;`,
        ],
      ],
      entry: "./b",
    }),
    details: { value },
  };
}

function refuseRequireRebinding(seed: number, index: number) {
  const value = valueFor(seed, index);

  return {
    original: `${value};`,
    obfuscated: bundle({
      entries: [
        [
          "./b",
          `require = function () { return 0; };
module.exports = ${value};`,
        ],
      ],
      entry: "./b",
    }),
    details: { value },
  };
}

function refuseHostModule(seed: number, index: number) {
  const value = valueFor(seed, index);

  return {
    original: `${value};`,
    obfuscated: bundle({
      entries: [
        [
          "./b",
          `if (false) { require("fs"); }
module.exports = ${value};`,
        ],
      ],
      entry: "./b",
    }),
    details: { value, hostModule: "fs" },
  };
}

function refuseDynamicProperty(seed: number, index: number) {
  const value = valueFor(seed, index);

  return {
    original: `${value};`,
    obfuscated: bundle({
      entries: [
        [
          "./b",
          `var key = "x";
exports[key] = 1;
module.exports = ${value};`,
        ],
      ],
      entry: "./b",
    }),
    details: { value, key: "x" },
  };
}

function refuseModuleTableRewrite(seed: number, index: number) {
  const value = valueFor(seed, index);

  return {
    original: `${value};`,
    obfuscated: bundle({
      entries: [["./a", `module.exports = ${value};`]],
      entry: "./a",
      shimExtra: "modules.extra = true;",
    }),
    details: { value },
  };
}

function refuseModuleTableEscape(seed: number, index: number) {
  const value = valueFor(seed, index);

  return {
    original: `${value};`,
    obfuscated: bundle({
      entries: [["./a", `module.exports = ${value};`]],
      entry: "./a",
      shimExtra: `function sink(value) { return value; }
  sink(modules);`,
    }),
    details: { value },
  };
}

function refuseEsm(seed: number, index: number) {
  const value = valueFor(seed, index);

  return {
    original: `${value};
export const value = ${value};`,
    obfuscated: `import cue from "./cue";
${bundle({
  entries: [["./a", `module.exports = ${value};`]],
  entry: "./a",
})}`,
    details: { value },
  };
}

function refuseGlobalProperty(seed: number, index: number) {
  const value = valueFor(seed, index);

  return {
    original: `var bundle = ${value};`,
    obfuscated: `var bundle = ${bundle({
      entries: [["./a", `module.exports = ${value};`]],
      entry: "./a",
    })}`,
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
  {
    name: "refuse-require-alias",
    verdict: "refuse",
    reason: "require-binding",
    check: "require-binding",
    code: "alias",
    build: refuseRequireAlias,
  },
  {
    name: "refuse-require-non-literal",
    verdict: "refuse",
    reason: "static-require",
    check: "static-require",
    code: "non-literal",
    build: refuseRequireNonLiteral,
  },
  {
    name: "refuse-require-rebinding",
    verdict: "refuse",
    reason: "require-binding",
    check: "require-binding",
    code: "rebinding",
    build: refuseRequireRebinding,
  },
  {
    name: "refuse-host-module",
    verdict: "refuse",
    reason: "module-graph",
    check: "module-graph",
    code: "host-module",
    build: refuseHostModule,
  },
  {
    name: "refuse-dynamic-property",
    verdict: "refuse",
    reason: "static-property",
    check: "static-property",
    code: "dynamic-property",
    build: refuseDynamicProperty,
  },
  {
    name: "refuse-module-table-rewrite",
    verdict: "refuse",
    reason: "browserify-shim",
    check: "browserify-shim",
    code: "module-table-rewrite",
    build: refuseModuleTableRewrite,
  },
  {
    name: "refuse-module-table-escape",
    verdict: "refuse",
    reason: "browserify-shim",
    check: "browserify-shim",
    code: "module-table-escape",
    build: refuseModuleTableEscape,
  },
  {
    name: "refuse-esm",
    verdict: "refuse",
    reason: "script-only",
    check: "script-only",
    code: "esm-source",
    build: refuseEsm,
  },
  {
    name: "refuse-global-property",
    verdict: "refuse",
    reason: "global-property",
    check: "global-property",
    code: "top-level-var",
    build: refuseGlobalProperty,
  },
  {
    name: "refuse-budget",
    verdict: "refuse",
    reason: "within-budget",
    check: "within-budget",
    code: "module-budget",
    build: refuseBudget,
  },
]);

function provenanceOf<T extends object>(
  original: string,
  obfuscated: string,
  config: T
) {
  return {
    originalHash: sha256(original),
    obfuscatedHash: sha256(obfuscated),
    configHash: sha256(stableStringify(config)),
  };
}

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
  const variant = variantAt(BROWSERIFY_VARIANTS, index);
  const built = variant.build(seed, index);
  const config = {
    ...built.details,
    kind: "browserify",
    tier: "tested",
    seed,
    index,
    variant: variant.name,
    verdict: variant.verdict,
    expected: {
      reason: variant.reason,
      check: variant.check,
      code: variant.code,
    },
    resolver: RESOLVER,
    obfuscations: [variant.name],
    subset: SUBSET,
  };

  return {
    id: `browserify-${variant.name}-${seed}-${index}`,
    kind: "browserify",
    variant: variant.name,
    tier: "tested",
    verdict: variant.verdict,
    env: {},
    original: built.original,
    obfuscated: built.obfuscated,
    config,
    provenance: provenanceOf(built.original, built.obfuscated, config),
  };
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
