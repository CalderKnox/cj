import { requireCaseCoordinates } from "../generator.js";
import { unchangedCases, testedVariantCase, variantAt } from "./contract.js";
import type { CaseVariant } from "./contract.js";

/**
 * Async/await reconstruction 语料模块（P3-G，P3-C 契约）。
 *
 * 每个变体给出 `(original, obfuscated)` 成对程序：
 * - `accept`：`obfuscated` 是原生 Promise 链，期望被 pass 还原成
 *   `async` / `await`，并与 `original` 在封闭运行时等价；
 * - `refuse`：程序里存在必须拒绝的形态（自定义 thenable、Promise 改写、
 *   遮蔽、`this`、tick 敏感、函数形态观察、异常参数、generator /
 *   `__awaiter`、`arguments` / `new.target` 等），期望原样保留并记录
 *   对应 `check` / `code`。
 *
 * 本模块只描述语料，不注册到 `cases/index.js`（由 P3-C / P3-J 统一接线）。
 */

export const ASYNC_AWAIT_CASE_ID = "async-await";
export const ASYNC_AWAIT_KIND = "async-await";
export const ASYNC_AWAIT_RESOLVER = "runAsyncAwait";
export const ASYNC_AWAIT_SUBSET = "cj-core-stmt-tested-v0";

/** 建议的 benchmark 指标声明；实际接线与阈值由 P3-C / P3-J 维护。 */
export const ASYNC_AWAIT_BENCHMARK = Object.freeze({
  metric: "asyncAwaitCanonicalExactRate",
  status: "open",
  lane: "semantic",
  acceptMetric: "asyncAwaitAcceptEquivalentRate",
  refuseMetric: "asyncAwaitRefuseDecisionRate",
});

/**
 * 语料变体。`build` 返回 `{ original, obfuscated, details }`；
 * `details` 只包含可序列化的标量，进入 `config`。
 */
interface BuiltAsyncCase {
  original: string;
  obfuscated: string;
  details: Record<string, never>;
}

interface AsyncVariant extends CaseVariant {
  readonly build: () => BuiltAsyncCase;
}

const refusal = unchangedCases((source) => ({
  original: source,
  obfuscated: source,
  details: {},
}));

export const ASYNC_AWAIT_VARIANTS: readonly AsyncVariant[] = Object.freeze([
  {
    name: "accept-native-resolve-then",
    verdict: "accept",
    reason: null,
    check: "native-promise-chain",
    code: null,
    build() {
      return {
        original: `async function f() {
  var v = await Promise.resolve(1);
  v = v + 1;
  console.log(v);
  return v;
}
f();`,
        obfuscated: `function f() {
  return Promise.resolve(1).then(function (v) {
    console.log(v + 1);
    return v + 1;
  });
}
f();`,
        details: {},
      };
    },
  },
  {
    name: "accept-native-chain",
    verdict: "accept",
    reason: null,
    check: "native-promise-chain",
    code: null,
    build() {
      return {
        original: `async function f() {
  var a = await Promise.resolve(2);
  console.log("a" + a);
  a = a + 1;
  var b = a;
  console.log("b" + b);
  return b * 2;
}
f();`,
        obfuscated: `function f() {
  return Promise.resolve(2)
    .then(function (a) {
      console.log("a" + a);
      return a + 1;
    })
    .then(function (b) {
      console.log("b" + b);
      return b * 2;
    });
}
f();`,
        details: {},
      };
    },
  },
  {
    name: "accept-native-catch",
    verdict: "accept",
    reason: null,
    check: "native-promise-chain",
    code: null,
    build() {
      return {
        original: `async function f() {
  try {
    var v = await Promise.reject(1);
    return v;
  } catch (e) {
    console.log("caught" + e);
    return e + 1;
  }
}
f();`,
        obfuscated: `function f() {
  return Promise.reject(1).catch(function (e) {
    console.log("caught" + e);
    return e + 1;
  });
}
f();`,
        details: {},
      };
    },
  },
  {
    name: "accept-native-finally",
    verdict: "accept",
    reason: null,
    check: "native-promise-chain",
    code: null,
    build() {
      return {
        original: `async function f() {
  var v;
  try {
    v = await Promise.resolve(3);
    console.log("then" + v);
  } finally {
    console.log("finally");
  }
  return v;
}
f();`,
        obfuscated: `function f() {
  return Promise.resolve(3)
    .then(function (v) {
      console.log("then" + v);
      return v;
    })
    .finally(function () {
      console.log("finally");
    });
}
f();`,
        details: {},
      };
    },
  },
  refusal(
    {
      name: "refuse-custom-thenable",
      reason: "custom-thenable",
      check: "native-promise",
    },
    `function makeThenable() {
  return { then: function (resolve) { resolve(1); } };
}
function f() {
  return Promise.resolve(1).then(function (v) {
    return makeThenable();
  });
}
f();`
  ),
  refusal(
    {
      name: "refuse-promise-shadowed",
      reason: "promise-shadowed",
      check: "native-promise",
    },
    `function f(Promise) {
  return Promise.resolve(1).then(function (v) { return v + 1; });
}
f(globalThis.Promise);`
  ),
  refusal(
    {
      name: "refuse-promise-prototype-rewritten",
      reason: "promise-prototype-rewritten",
      check: "native-promise",
    },
    `Promise.prototype.then = Promise.prototype.then;
function f() {
  return Promise.resolve(1).then(function (v) { return v + 1; });
}
f();`
  ),
  refusal(
    {
      name: "refuse-this-sensitive",
      reason: "this-sensitive",
      check: "this-stable",
    },
    `function f() {
  return Promise.resolve(1).then(function (v) {
    return this.value + v;
  });
}
f();`
  ),
  refusal(
    {
      name: "refuse-tick-sensitive",
      reason: "tick-sensitive",
      check: "microtask-order",
    },
    `function f() {
  return Promise.resolve(1).then(function (v) { console.log(v); return v; });
}
f();
Promise.resolve(2).then(function (v) { console.log(v); });`
  ),
  refusal(
    {
      name: "refuse-function-name",
      reason: "function-name-observed",
      check: "function-shape",
      code: "name",
    },
    `function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
console.log(f.name);`
  ),
  refusal(
    {
      name: "refuse-function-length",
      reason: "function-length-observed",
      check: "function-shape",
      code: "length",
    },
    `function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
console.log(f.length);`
  ),
  refusal(
    {
      name: "refuse-exception-arity",
      reason: "unsupported-arity",
      check: "exception-semantics",
    },
    `function f() {
  return Promise.resolve(1).then(
    function (v) { return v + 1; },
    function (e) { return e; }
  );
}
f();`
  ),
  refusal(
    {
      name: "refuse-computed-link",
      reason: "computed-link",
      check: "exception-semantics",
    },
    `function f() {
  return Promise.resolve(1)["then"](function (v) { return v; });
}
f();`
  ),
  refusal(
    {
      name: "refuse-unsupported-body",
      reason: "unsupported-body",
      check: "supported-body",
    },
    `function f() {
  console.log("before");
  return Promise.resolve(1).then(function (v) { return v; });
}
f();`
  ),
  refusal(
    {
      name: "refuse-generator",
      reason: "generator",
      check: "generator-interop",
    },
    `function* f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
f();`
  ),
  refusal(
    {
      name: "refuse-awaiter-interop",
      reason: "ts-helper-interop",
      check: "generator-interop",
    },
    `function f() {
  return __awaiter(this, void 0, void 0, function* () { return 1; });
}
function __awaiter() {
  return 1;
}
f();`
  ),
  refusal(
    {
      name: "refuse-arguments",
      reason: "arguments",
      check: "lexical-bindings",
    },
    `function f() {
  return Promise.resolve(1).then(function (v) {
    return arguments.length + v;
  });
}
f();`
  ),
  refusal(
    {
      name: "refuse-new-target",
      reason: "new-target",
      check: "lexical-bindings",
    },
    `function f() {
  return Promise.resolve(1).then(function (v) {
    return new.target ? 0 : v;
  });
}
f();`
  ),
]);

/**
 * 生成一个语料 case（共享 case 形状）。
 *
 * @param {{ seed?: number, index?: number }} [options]
 * @returns {object}
 */
export function generateAsyncAwaitCase({
  seed = 1,
  index = 0,
}: {
  seed?: number;
  index?: number;
} = {}) {
  requireCaseCoordinates({ seed, index });
  const variant = variantAt(ASYNC_AWAIT_VARIANTS, index);
  const built = variant.build();
  return testedVariantCase(
    built,
    variant,
    { seed, index },
    ASYNC_AWAIT_KIND,
    ASYNC_AWAIT_RESOLVER
  );
}

/** P3-C 语料模块；注册由 P3-C / P3-J 负责。 */
export const ASYNC_AWAIT_CASE_MODULE = Object.freeze({
  id: ASYNC_AWAIT_CASE_ID,
  kind: ASYNC_AWAIT_KIND,
  resolver: ASYNC_AWAIT_RESOLVER,
  variants: ASYNC_AWAIT_VARIANTS,
  generate: generateAsyncAwaitCase,
  benchmark: ASYNC_AWAIT_BENCHMARK,
});
