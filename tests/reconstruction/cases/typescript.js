import {
  HELPER_CHECKS,
  HELPER_CODES,
  HELPER_SOURCES,
} from "../../../src/restore/transformer/typescript/helpers.js";
import { sha256, stableStringify } from "../../vv/harness/stable.js";

/**
 * TypeScript helper recovery 语料模块（P3-I，按 P3-C 契约）。
 *
 * 每个变体是一对 `(original, obfuscated)`：
 * - `original` 是 helper 已消除 / 不存在的目标代码；
 * - `obfuscated` 是仍然带有 TS emitter helper 的输入。
 *
 * `verdict` 记录本 pass 的期望裁决：`accept` 变体必须在函数 / IIFE 作用域内、
 * 形态精确匹配且零外部引用；`refuse` 变体覆盖排除清单、顶层作用域、别名、
 * 重绑定、导出、动态访问、形态不匹配与未知变体。
 *
 * `expected.reason` 固定为 `null`；`expected.check` / `expected.code` 直接
 * 复用生产 pass 的稳定守卫码，避免语料与实现漂移。
 *
 * 本模块**不注册**到 `tests/reconstruction/cases/index.js`：P3-J 负责接线。
 * `benchmark` 只是能力声明，供后续基准聚合读取。
 */

const SUBSET = "cj-core-stmt-tested-v0";

const PASS_RESOLVER = "runTypeScriptHelpersPass";

function scriptCase(original, obfuscated) {
  return { original, obfuscated, sourceType: "script" };
}

function acceptBuild(name, seed, index) {
  const log = `console.log(${seed});`;
  const original = `(function () {
  ${log}
  return ${seed};
})();`;
  const obfuscated = `(function () {
  var ${name} = ${HELPER_SOURCES[name]};
  ${log}
  return ${seed};
})();`;

  return {
    ...scriptCase(original, obfuscated),
    details: { helper: name, index },
  };
}

function excludedBuild(name, seed) {
  const original = `(function () {
  console.log(${seed});
})();`;
  const obfuscated = `(function () {
  var ${name} = function () { return undefined; };
  console.log(${seed});
})();`;

  return {
    ...scriptCase(original, obfuscated),
    details: { helper: name },
  };
}

/**
 * 语料变体。`check` / `code` 与生产 pass 的 `HELPER_CHECKS` / `HELPER_CODES`
 * 完全一致；`accept` 的 `code` 是 `helper-removed`。
 */
export const TYPESCRIPT_HELPER_VARIANTS = Object.freeze([
  ...[
    "__awaiter",
    "__generator",
    "__assign",
    "__rest",
    "__spreadArray",
    "__read",
    "__extends",
  ].map((name) => ({
    name: `accept-${name.slice(2)}`,
    helper: name,
    verdict: "accept",
    reason: null,
    check: HELPER_CHECKS.canonicalProfile,
    code: HELPER_CODES.removed,
    build: ({ seed, index }) => acceptBuild(name, seed, index),
  })),
  ...[
    ["refuse-excluded-decorate", "__decorate"],
    ["refuse-excluded-param", "__param"],
    ["refuse-excluded-metadata", "__metadata"],
  ].map(([variantName, helper]) => ({
    name: variantName,
    helper,
    verdict: "refuse",
    reason: "excluded-helper",
    check: HELPER_CHECKS.allowlist,
    code: HELPER_CODES.excludedHelper,
    build: ({ seed }) => excludedBuild(helper, seed),
  })),
  {
    name: "refuse-top-level",
    helper: "__assign",
    verdict: "refuse",
    reason: "top-level-scope",
    check: HELPER_CHECKS.scope,
    code: HELPER_CODES.topLevelScope,
    build({ seed }) {
      return {
        ...scriptCase(
          `console.log(${seed});`,
          `var __assign = ${HELPER_SOURCES.__assign};\nconsole.log(${seed});`
        ),
        details: { helper: "__assign" },
      };
    },
  },
  {
    name: "refuse-aliased",
    helper: "__assign",
    verdict: "refuse",
    reason: "aliased",
    check: HELPER_CHECKS.noAlias,
    code: HELPER_CODES.aliased,
    build({ seed }) {
      return {
        ...scriptCase(
          `(function () {\n  console.log(${seed});\n})();`,
          `(function () {\n  var __assign = ${HELPER_SOURCES.__assign};\n  var alias = __assign;\n  console.log(${seed});\n})();`
        ),
        details: { helper: "__assign" },
      };
    },
  },
  {
    name: "refuse-rebound",
    helper: "__assign",
    verdict: "refuse",
    reason: "rebound",
    check: HELPER_CHECKS.immutableBinding,
    code: HELPER_CODES.rebound,
    build({ seed }) {
      return {
        ...scriptCase(
          `(function () {\n  console.log(${seed});\n})();`,
          `(function () {\n  var __assign = ${HELPER_SOURCES.__assign};\n  __assign = function () {};\n  console.log(${seed});\n})();`
        ),
        details: { helper: "__assign" },
      };
    },
  },
  {
    name: "refuse-exported",
    helper: "__assign",
    verdict: "refuse",
    reason: "exported",
    check: HELPER_CHECKS.notExported,
    code: HELPER_CODES.exported,
    build({ seed }) {
      return {
        original: `console.log(${seed});`,
        obfuscated: `var __assign = ${HELPER_SOURCES.__assign};\nexport { __assign };\nconsole.log(${seed});`,
        sourceType: "module",
        details: { helper: "__assign" },
      };
    },
  },
  {
    name: "refuse-dynamic-access",
    helper: "__assign",
    verdict: "refuse",
    reason: "dynamic-access",
    check: HELPER_CHECKS.noDynamicAccess,
    code: HELPER_CODES.dynamicAccess,
    build({ seed }) {
      return {
        ...scriptCase(
          `(function () {\n  console.log(${seed});\n})();`,
          `(function () {\n  var __assign = ${HELPER_SOURCES.__assign};\n  globalThis["__assign"];\n  console.log(${seed});\n})();`
        ),
        details: { helper: "__assign" },
      };
    },
  },
  {
    name: "refuse-profile-mismatch",
    helper: "__assign",
    verdict: "refuse",
    reason: "profile-mismatch",
    check: HELPER_CHECKS.emitterProfile,
    code: HELPER_CODES.profileMismatch,
    build({ seed }) {
      return {
        ...scriptCase(
          `(function () {\n  console.log(${seed});\n})();`,
          `(function () {\n  var __assign = function (target) { return target; };\n  console.log(${seed});\n})();`
        ),
        details: { helper: "__assign" },
      };
    },
  },
  {
    name: "refuse-unknown-variant",
    helper: "__assign2",
    verdict: "refuse",
    reason: "unknown-variant",
    check: HELPER_CHECKS.allowlist,
    code: HELPER_CODES.unknownHelper,
    build({ seed }) {
      return {
        ...scriptCase(
          `(function () {\n  console.log(${seed});\n})();`,
          `(function () {\n  var __assign2 = ${HELPER_SOURCES.__assign};\n  console.log(${seed});\n})();`
        ),
        details: { helper: "__assign2" },
      };
    },
  },
]);

/** 校验生成器：按 index 选择变体，按 seed 决定常量。 */
export function generateTypeScriptHelperCase({ seed = 1, index = 0 } = {}) {
  const variant =
    TYPESCRIPT_HELPER_VARIANTS[index % TYPESCRIPT_HELPER_VARIANTS.length];
  const built = variant.build({ seed, index });
  const config = {
    ...built.details,
    kind: "typescript-helpers",
    tier: "tested",
    seed,
    index,
    variant: variant.name,
    verdict: variant.verdict,
    sourceType: built.sourceType,
    expected: {
      reason: variant.reason,
      check: variant.check,
      code: variant.code,
    },
    resolver: PASS_RESOLVER,
    obfuscations: [variant.name],
    subset: SUBSET,
  };

  return {
    id: `typescript-helpers-${variant.name}-${seed}-${index}`,
    kind: "typescript-helpers",
    variant: variant.name,
    tier: "tested",
    verdict: variant.verdict,
    env: {},
    original: built.original,
    obfuscated: built.obfuscated,
    config,
    provenance: {
      originalHash: sha256(built.original),
      obfuscatedHash: sha256(built.obfuscated),
      configHash: sha256(stableStringify(config)),
    },
  };
}

/** P3-C 模块对象；由后续 P3-J 显式注册。 */
export const typescriptHelpersCaseModule = Object.freeze({
  id: "typescript-helpers",
  kind: "typescript-helpers",
  resolver: PASS_RESOLVER,
  variants: TYPESCRIPT_HELPER_VARIANTS,
  generate: generateTypeScriptHelperCase,
  benchmark: Object.freeze({
    metric: "typescriptHelpersCanonicalExactRate",
    threshold: 1,
    status: "open",
  }),
});

export default typescriptHelpersCaseModule;
