import { MAX_WEBPACK_MODULES } from "@cj/restore/transformer/bundler/webpack.js";

import { sha256, stableStringify } from "../../vv/harness/stable.js";
import { variantAt } from "./contract.js";
import type { CaseVariant } from "./contract.js";

/**
 * Webpack unpacking 语料模块（P3-C 契约，P3-J 负责注册）。
 *
 * 语料覆盖：
 * - accept：webpack 4 `(function(modules){...})({...})` 与 webpack 5
 *   `(() => { var __webpack_modules__ = {...}; ... })()` 两种自包含形态；
 * - refuse：动态 require、异步 chunk、ESM 输入、模块表运行时改写、
 *   模块体 FunctionDeclaration（全局属性 / Annex B 差异）、宿主模块、
 *   模块数预算。
 *
 * `original` 是语义参考（与 `obfuscated` 的可观测 console 输出一致），
 * 供 benchmark 的规范形比较使用时由 P3-J 决定具体口径；本模块只保证
 * 共享 case 形状与确定性 provenance。
 */

const WEBPACK4_PREFIX = `(function (modules) {
  var installedModules = {};
  function __webpack_require__(moduleId) {
    if (installedModules[moduleId]) {
      return installedModules[moduleId].exports;
    }
    var module = (installedModules[moduleId] = { exports: {} });
    modules[moduleId].call(module.exports, module, module.exports, __webpack_require__);
    return module.exports;
  }
`;

const WEBPACK4_SUFFIX = `  return __webpack_require__(0);
})({`;

function webpack4Bundle(factories: string, extraWrapperStatement = "") {
  return `${WEBPACK4_PREFIX}${extraWrapperStatement}${WEBPACK4_SUFFIX}
${factories}
});`;
}

function webpack5Bundle(factories: string) {
  return `(() => {
  var __webpack_modules__ = {
${factories}
  };
  var __webpack_module_cache__ = {};
  function __webpack_require__(moduleId) {
    var cachedModule = __webpack_module_cache__[moduleId];
    if (cachedModule !== undefined) {
      return cachedModule.exports;
    }
    var module = (__webpack_module_cache__[moduleId] = { exports: {} });
    __webpack_modules__[moduleId](module, module.exports, __webpack_require__);
    return module.exports;
  }
  __webpack_require__(0);
})();`;
}

function budgetBundle(moduleCount: number) {
  const factories = [];

  for (let index = 0; index < moduleCount; index += 1) {
    factories.push(
      `  ${index}: function (module, exports) { module.exports = ${index}; }`
    );
  }

  return webpack4Bundle(factories.join(",\n"));
}

const ACCEPT_WEBPACK4 =
  webpack4Bundle(`  0: function (module, exports, __webpack_require__) {
    var greet = __webpack_require__(1);
    console.log(greet);
    exports.done = true;
  },
  1: function (module, exports) {
    module.exports = "hello";
  }`);

const ACCEPT_WEBPACK5 =
  webpack5Bundle(`    0: (module, exports, __webpack_require__) => {
      const dep = __webpack_require__(1);
      console.log(dep);
    },
    1: (module) => {
      module.exports = "world";
    }`);

const REFUSE_DYNAMIC_REQUIRE =
  webpack4Bundle(`  0: function (module, exports, __webpack_require__) {
    module.exports = __webpack_require__(globalThis.__cj_missing_module_id);
  },
  1: function (module, exports) {
    module.exports = "dep";
  }`);

const REFUSE_ASYNC_CHUNK =
  webpack4Bundle(`  0: function (module, exports, __webpack_require__) {
    module.exports = __webpack_require__.e(1);
  },
  1: function (module, exports) {
    module.exports = "chunk";
  }`);

const REFUSE_MODULE_TABLE_REWRITE = webpack4Bundle(
  `  0: function (module, exports) {
    module.exports = "root";
  }`,
  '  modules[1] = function (module, exports) { module.exports = "late"; };\n'
);

const REFUSE_GLOBAL_PROPERTY = webpack4Bundle(`  0: function (module, exports) {
    function helper() { return "helper"; }
    module.exports = helper;
  }`);

const REFUSE_HOST_MODULE =
  webpack4Bundle(`  0: function (module, exports, __webpack_require__) {
    module.exports = __webpack_require__(1);
  },
  1: function (module, exports) {
    module.exports = require("host-module");
  }`);

const REFUSE_RETURN_NOT_LAST = `${WEBPACK4_PREFIX}  return __webpack_require__(0);
  __webpack_require__(1);
})({
  0: function (module, exports) {
    module.exports = "root";
  },
  1: function (module, exports) {
    module.exports = "late";
  }
});`;

const REFUSE_ESM = `import { marker } from "./marker.js";
${webpack4Bundle(`  0: function (module, exports) {
    module.exports = marker;
  }`)}`;

/**
 * 语料变体。`sourceType` 只用于 ESM 变体；其余默认 script。
 */
interface WebpackVariant extends CaseVariant {
  readonly source: string;
  readonly original: string;
  readonly sourceType?: "module" | "script";
}

export const WEBPACK_VARIANTS: readonly WebpackVariant[] = Object.freeze([
  {
    name: "webpack4-static-graph",
    verdict: "accept",
    reason: null,
    check: "static-factory-graph",
    code: "unpacked",
    source: ACCEPT_WEBPACK4,
    original: 'var greet = "hello";\nconsole.log(greet);\n',
  },
  {
    name: "webpack5-static-graph",
    verdict: "accept",
    reason: null,
    check: "static-factory-graph",
    code: "unpacked",
    source: ACCEPT_WEBPACK5,
    original: 'var dep = "world";\nconsole.log(dep);\n',
  },
  {
    name: "refuse-dynamic-require",
    verdict: "refuse",
    reason: "dynamic-require",
    check: "static-require",
    code: "require-non-literal",
    source: REFUSE_DYNAMIC_REQUIRE,
    original: 'module.exports = "dep";\n',
  },
  {
    name: "refuse-async-chunk",
    verdict: "refuse",
    reason: "async-chunk",
    check: "no-async-chunk",
    code: "async-chunk",
    source: REFUSE_ASYNC_CHUNK,
    original: 'module.exports = "chunk";\n',
  },
  {
    name: "refuse-esm-source",
    verdict: "refuse",
    reason: "esm",
    check: "script-source",
    code: "module-source",
    source: REFUSE_ESM,
    original:
      'import { marker } from "./marker.js";\nmodule.exports = marker;\n',
    sourceType: "module",
  },
  {
    name: "refuse-module-table-rewrite",
    verdict: "refuse",
    reason: "module-table-mutation",
    check: "immutable-module-table",
    code: "table-write",
    source: REFUSE_MODULE_TABLE_REWRITE,
    original: 'module.exports = "root";\n',
  },
  {
    name: "refuse-global-property",
    verdict: "refuse",
    reason: "unsupported-factory",
    check: "supported-factory",
    code: "factory-function-declaration",
    source: REFUSE_GLOBAL_PROPERTY,
    original: 'function helper() { return "helper"; }\n',
  },
  {
    name: "refuse-host-module",
    verdict: "refuse",
    reason: "host-module",
    check: "no-host-module",
    code: "host-require",
    source: REFUSE_HOST_MODULE,
    original: 'module.exports = require("host-module");\n',
  },
  {
    name: "refuse-return-root-not-last",
    verdict: "refuse",
    reason: "unsupported-runtime",
    check: "supported-runtime",
    code: "return-root-not-last",
    source: REFUSE_RETURN_NOT_LAST,
    original: 'module.exports = "root";\n',
  },
  {
    name: "refuse-budget",
    verdict: "refuse",
    reason: "budget",
    check: "within-budget",
    code: "factory-budget",
    source: budgetBundle(MAX_WEBPACK_MODULES + 1),
    original: "module.exports = 0;\n",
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
 * 生成一个 webpack 语料 case。`index` 选择变体（与 P3-C 其他模块一致）。
 *
 * @param {{ seed?: number, index?: number }} [options]
 * @returns {object}
 */
export function generateWebpackCase({
  seed = 1,
  index = 0,
}: {
  seed?: number;
  index?: number;
} = {}) {
  const variant = variantAt(WEBPACK_VARIANTS, index);
  const config = {
    kind,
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
    resolver,
    sourceType: variant.sourceType ?? "script",
    obfuscations: ["webpack-runtime"],
  };

  return {
    id: `webpack-${variant.name}-${seed}-${index}`,
    kind,
    variant: variant.name,
    tier: "tested",
    verdict: variant.verdict,
    env: {},
    original: variant.original,
    obfuscated: variant.source,
    config,
    provenance: provenanceOf(variant.original, variant.source, config),
  };
}

export const id = "webpack";
export const kind = "webpack";
export const resolver = "webpackPass";
export const variants = WEBPACK_VARIANTS;
export const generate = generateWebpackCase;

/**
 * benchmark 元数据（由 P3-J 决定是否写入 `DEFAULT_THRESHOLDS`）。
 * 这里只声明指标名与建议门槛，不修改任何既有阈值。
 */
export const benchmark = Object.freeze({
  metric: "webpackUnpackCanonicalExactRate",
  threshold: 1,
});

export default {
  id,
  kind,
  resolver,
  variants,
  generate,
  benchmark,
};
