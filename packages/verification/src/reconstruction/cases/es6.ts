import { sha256, stableStringify } from "../../vv/harness/stable.js";
import { variantAt } from "./contract.js";
import type { CaseVariant, Verdict } from "./contract.js";

/**
 * P3-F ES6+ syntax recovery 语料模块（P3-C 契约）。
 *
 * 每个 case 是 `(original, obfuscated, config)`：`original` 是 ES6+ 目标
 * 规范形，`obfuscated` 是等价的 ES5 形态。`verdict: "accept"` 表示受限 pass
 * 应当在 obfuscated 上恢复对应语法；`verdict: "refuse"` 表示同一类别存在
 * 不可证明的观测面，pass 必须保持原样并记录 reject。
 *
 * `expected.reason` / `check` / `code` 与 `packages/restore/src/transformer/syntax/es6.ts`
 * 的 decision 守卫族逐字一致，供 P3-J 接线后的 benchmark 消费。本模块只是
 * 语料 + 元数据，不注册到 `packages/verification/src/reconstruction/cases/index.ts`（P3-J 负责）。
 */

const KIND = "es6-syntax";
const RESOLVER = "runEs6SyntaxPass";
const SUBSET = "cj-core-stmt-tested-v0";

const CATEGORY = Object.freeze({
  varBinding: "var-binding",
  arrow: "arrow-function",
  template: "template-literal",
  destructuring: "destructuring",
  shorthand: "shorthand-property",
  optional: "optional-chain",
  nullish: "nullish-coalescing",
});

interface BuiltEs6Case {
  original: string;
  obfuscated: string;
}

interface Es6Variant extends CaseVariant {
  readonly category: string;
  readonly build: () => BuiltEs6Case;
}

function variant(
  name: string,
  category: string,
  verdict: Verdict,
  check: string,
  code: string | null,
  reason: string | null,
  built: BuiltEs6Case
) {
  return Object.freeze({
    name,
    category,
    verdict,
    check,
    code,
    reason,
    build: () => built,
  });
}

/**
 * 语料变体。每类至少一个 accept 与一个 refuse；`build()` 返回固定源码，
 * 保证同一 seed / index 得到逐字节稳定的 case。
 */
export const ES6_SYNTAX_VARIANTS: readonly Es6Variant[] = Object.freeze([
  variant(
    "accept-var-const",
    CATEGORY.varBinding,
    "accept",
    "function-local-binding",
    "const",
    null,
    {
      original: "(function () { const x = 1; return x + 2; })();",
      obfuscated: "(function () { var x = 1; return x + 2; })();",
    }
  ),
  variant(
    "accept-var-let",
    CATEGORY.varBinding,
    "accept",
    "function-local-binding",
    "let",
    null,
    {
      original: "(function () { let x = 1; x = x + 1; return x; })();",
      obfuscated: "(function () { var x = 1; x = x + 1; return x; })();",
    }
  ),
  variant(
    "refuse-var-program-scope",
    CATEGORY.varBinding,
    "refuse",
    "top-level-scope",
    "program-scope",
    "top-level-var-creates-global-property",
    {
      original: "var x = 1; console.log(x);",
      obfuscated: "var x = 1; console.log(x);",
    }
  ),
  variant(
    "refuse-var-loop-closure",
    CATEGORY.varBinding,
    "refuse",
    "loop-binding",
    "loop-closure",
    "per-iteration-binding-captured",
    {
      original:
        "(function () { const fns = []; for (let i = 0; i < 2; i++) { let x = i; fns.push(function () { return x; }); } return fns[0](); })();",
      obfuscated:
        "(function () { const fns = []; for (let i = 0; i < 2; i++) { var x = i; fns.push(function () { return x; }); } return fns[0](); })();",
    }
  ),
  variant(
    "accept-arrow-local-call",
    CATEGORY.arrow,
    "accept",
    "lexical-this-safe",
    "local-call",
    null,
    {
      original: "(function () { const f = (a) => a + 1; return f(2); })();",
      obfuscated:
        "(function () { const f = function (a) { return a + 1; }; return f(2); })();",
    }
  ),
  variant(
    "refuse-arrow-this",
    CATEGORY.arrow,
    "refuse",
    "lexical-this",
    "this",
    "lexical-this-differs",
    {
      original:
        "(function () { const o = { x: 1, f: function () { return this.x; } }; return o.f(); })();",
      obfuscated:
        "(function () { const o = { x: 1, f: function () { return this.x; } }; return o.f(); })();",
    }
  ),
  variant(
    "refuse-arrow-constructor",
    CATEGORY.arrow,
    "refuse",
    "constructibility",
    "new-call",
    "function-used-with-new",
    {
      original:
        "(function () { const F = function () { return 1; }; return new F(); })();",
      obfuscated:
        "(function () { const F = function () { return 1; }; return new F(); })();",
    }
  ),
  variant(
    "accept-template",
    CATEGORY.template,
    "accept",
    "all-operands-string",
    null,
    null,
    {
      original: "console.log(`ab`);",
      obfuscated: 'console.log("a" + "b");',
    }
  ),
  variant(
    "refuse-template-non-string",
    CATEGORY.template,
    "refuse",
    "string-operand",
    "non-string-operand",
    "operand-not-proven-string",
    {
      original: '(function (n) { return "a" + n; })(1);',
      obfuscated: '(function (n) { return "a" + n; })(1);',
    }
  ),
  variant(
    "accept-destructure-array",
    CATEGORY.destructuring,
    "accept",
    "static-data-source",
    "array",
    null,
    {
      original:
        "(function () { const arr = [1, 2]; const [a, b] = arr; return a + b; })();",
      obfuscated:
        "(function () { const arr = [1, 2]; const a = arr[0], b = arr[1]; return a + b; })();",
    }
  ),
  variant(
    "accept-destructure-object",
    CATEGORY.destructuring,
    "accept",
    "static-data-source",
    "object",
    null,
    {
      original:
        "(function () { const o = { x: 1, y: 2 }; const { x: a, y: b } = o; return a + b; })();",
      obfuscated:
        "(function () { const o = { x: 1, y: 2 }; const a = o.x, b = o.y; return a + b; })();",
    }
  ),
  variant(
    "refuse-destructure-accessor",
    CATEGORY.destructuring,
    "refuse",
    "descriptor-difference",
    "accessor-source",
    "source-has-getter",
    {
      original:
        "(function () { const o = { get x() { return 1; }, y: 2 }; const a = o.x, b = o.y; return a + b; })();",
      obfuscated:
        "(function () { const o = { get x() { return 1; }, y: 2 }; const a = o.x, b = o.y; return a + b; })();",
    }
  ),
  variant(
    "refuse-destructure-iterator-tampered",
    CATEGORY.destructuring,
    "refuse",
    "iterator-protocol",
    "iterator-tampered",
    "array-iterator-rewritten",
    {
      original:
        "Array.prototype[Symbol.iterator] = function () {}; (function () { const arr = [1, 2]; const a = arr[0], b = arr[1]; return a + b; })();",
      obfuscated:
        "Array.prototype[Symbol.iterator] = function () {}; (function () { const arr = [1, 2]; const a = arr[0], b = arr[1]; return a + b; })();",
    }
  ),
  variant(
    "accept-shorthand",
    CATEGORY.shorthand,
    "accept",
    "identifier-key-value",
    null,
    null,
    {
      original: "const x = 1; const o = { x }; console.log(o.x);",
      obfuscated: "const x = 1; const o = { x: x }; console.log(o.x);",
    }
  ),
  variant(
    "refuse-shorthand-proto",
    CATEGORY.shorthand,
    "refuse",
    "descriptor-difference",
    "proto-key",
    "proto-property-not-data-property",
    {
      original:
        "(function () { const x = {}; const o = { __proto__: x }; return o; })();",
      obfuscated:
        "(function () { const x = {}; const o = { __proto__: x }; return o; })();",
    }
  ),
  variant(
    "refuse-shorthand-method",
    CATEGORY.shorthand,
    "refuse",
    "descriptor-difference",
    "method-shorthand",
    "method-constructibility-differs",
    {
      original:
        "(function () { const o = { x() { return 1; } }; return o.x(); })();",
      obfuscated:
        "(function () { const o = { x() { return 1; } }; return o.x(); })();",
    }
  ),
  variant(
    "accept-optional-chain",
    CATEGORY.optional,
    "accept",
    "static-receiver",
    "object",
    null,
    {
      original: "(function () { const a = { b: 1 }; return a?.b; })();",
      obfuscated: "(function () { const a = { b: 1 }; return a && a.b; })();",
    }
  ),
  variant(
    "refuse-optional-falsy",
    CATEGORY.optional,
    "refuse",
    "static-receiver",
    "falsy-non-nullish",
    "falsy-non-nullish-receiver",
    {
      original: "(function () { const a = 0; return a && a.b; })();",
      obfuscated: "(function () { const a = 0; return a && a.b; })();",
    }
  ),
  variant(
    "accept-nullish-coalescing",
    CATEGORY.nullish,
    "accept",
    "static-receiver",
    "undefined",
    null,
    {
      original: "(function () { const a = undefined; return a ?? 5; })();",
      obfuscated: "(function () { const a = undefined; return a || 5; })();",
    }
  ),
  variant(
    "refuse-nullish-truthy-primitive",
    CATEGORY.nullish,
    "refuse",
    "static-receiver",
    "non-nullish-primitive",
    "receiver-not-proven-nullish",
    {
      original: '(function () { const a = "x"; return a || 5; })();',
      obfuscated: '(function () { const a = "x"; return a || 5; })();',
    }
  ),
]);

/** 建议由 P3-J 接入 `DEFAULT_THRESHOLDS` 的程序级指标。 */
export const ES6_SYNTAX_BENCHMARK = Object.freeze({
  metric: "es6SyntaxCanonicalExactRate",
  threshold: 1,
  refuseMetric: "es6SyntaxRefuseDecisionRate",
  refuseThreshold: 1,
});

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
 * 生成单个 ES6 语法恢复 case。`index` 选择变体，`seed` 写入 config。
 *
 * @param {{ seed?: number, index?: number }} [options]
 * @returns {object}
 */
export function generateEs6SyntaxCase({
  seed = 1,
  index = 0,
}: {
  seed?: number;
  index?: number;
} = {}) {
  const variant = variantAt(ES6_SYNTAX_VARIANTS, index);
  const built = variant.build();
  const config = {
    kind: KIND,
    tier: "tested",
    seed,
    index,
    variant: variant.name,
    category: variant.category,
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
    id: `${KIND}-${variant.name}-${seed}-${index}`,
    kind: KIND,
    variant: variant.name,
    verdict: variant.verdict,
    tier: "tested",
    env: {},
    original: built.original,
    obfuscated: built.obfuscated,
    config,
    provenance: provenanceOf(built.original, built.obfuscated, config),
  };
}

/**
 * P3-C 语料模块导出。注册由 P3-J 在 `cases/index.js` 显式追加；本文件
 * 不修改注册表。
 */
const es6SyntaxCaseModule = Object.freeze({
  id: KIND,
  kind: KIND,
  resolver: RESOLVER,
  variants: ES6_SYNTAX_VARIANTS,
  generate: generateEs6SyntaxCase,
  benchmark: ES6_SYNTAX_BENCHMARK,
});

export default es6SyntaxCaseModule;
