import { sha256, stableStringify } from "../../vv/harness/stable.js";
import { variantAt } from "./contract.js";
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
  {
    name: "refuse-custom-thenable",
    verdict: "refuse",
    reason: "custom-thenable",
    check: "native-promise",
    code: "custom-thenable",
    build() {
      return {
        original: `function makeThenable() {
  return { then: function (resolve) { resolve(1); } };
}
function f() {
  return Promise.resolve(1).then(function (v) {
    return makeThenable();
  });
}
f();`,
        obfuscated: `function makeThenable() {
  return { then: function (resolve) { resolve(1); } };
}
function f() {
  return Promise.resolve(1).then(function (v) {
    return makeThenable();
  });
}
f();`,
        details: {},
      };
    },
  },
  {
    name: "refuse-promise-shadowed",
    verdict: "refuse",
    reason: "promise-shadowed",
    check: "native-promise",
    code: "promise-shadowed",
    build() {
      return {
        original: `function f(Promise) {
  return Promise.resolve(1).then(function (v) { return v + 1; });
}
f(globalThis.Promise);`,
        obfuscated: `function f(Promise) {
  return Promise.resolve(1).then(function (v) { return v + 1; });
}
f(globalThis.Promise);`,
        details: {},
      };
    },
  },
  {
    name: "refuse-promise-prototype-rewritten",
    verdict: "refuse",
    reason: "promise-prototype-rewritten",
    check: "native-promise",
    code: "promise-prototype-rewritten",
    build() {
      return {
        original: `Promise.prototype.then = Promise.prototype.then;
function f() {
  return Promise.resolve(1).then(function (v) { return v + 1; });
}
f();`,
        obfuscated: `Promise.prototype.then = Promise.prototype.then;
function f() {
  return Promise.resolve(1).then(function (v) { return v + 1; });
}
f();`,
        details: {},
      };
    },
  },
  {
    name: "refuse-this-sensitive",
    verdict: "refuse",
    reason: "this-sensitive",
    check: "this-stable",
    code: "this-sensitive",
    build() {
      return {
        original: `function f() {
  return Promise.resolve(1).then(function (v) {
    return this.value + v;
  });
}
f();`,
        obfuscated: `function f() {
  return Promise.resolve(1).then(function (v) {
    return this.value + v;
  });
}
f();`,
        details: {},
      };
    },
  },
  {
    name: "refuse-tick-sensitive",
    verdict: "refuse",
    reason: "tick-sensitive",
    check: "microtask-order",
    code: "tick-sensitive",
    build() {
      return {
        original: `function f() {
  return Promise.resolve(1).then(function (v) { console.log(v); return v; });
}
f();
Promise.resolve(2).then(function (v) { console.log(v); });`,
        obfuscated: `function f() {
  return Promise.resolve(1).then(function (v) { console.log(v); return v; });
}
f();
Promise.resolve(2).then(function (v) { console.log(v); });`,
        details: {},
      };
    },
  },
  {
    name: "refuse-function-name",
    verdict: "refuse",
    reason: "function-name-observed",
    check: "function-shape",
    code: "name",
    build() {
      return {
        original: `function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
console.log(f.name);`,
        obfuscated: `function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
console.log(f.name);`,
        details: {},
      };
    },
  },
  {
    name: "refuse-function-length",
    verdict: "refuse",
    reason: "function-length-observed",
    check: "function-shape",
    code: "length",
    build() {
      return {
        original: `function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
console.log(f.length);`,
        obfuscated: `function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
console.log(f.length);`,
        details: {},
      };
    },
  },
  {
    name: "refuse-exception-arity",
    verdict: "refuse",
    reason: "unsupported-arity",
    check: "exception-semantics",
    code: "unsupported-arity",
    build() {
      return {
        original: `function f() {
  return Promise.resolve(1).then(
    function (v) { return v + 1; },
    function (e) { return e; }
  );
}
f();`,
        obfuscated: `function f() {
  return Promise.resolve(1).then(
    function (v) { return v + 1; },
    function (e) { return e; }
  );
}
f();`,
        details: {},
      };
    },
  },
  {
    name: "refuse-computed-link",
    verdict: "refuse",
    reason: "computed-link",
    check: "exception-semantics",
    code: "computed-link",
    build() {
      return {
        original: `function f() {
  return Promise.resolve(1)["then"](function (v) { return v; });
}
f();`,
        obfuscated: `function f() {
  return Promise.resolve(1)["then"](function (v) { return v; });
}
f();`,
        details: {},
      };
    },
  },
  {
    name: "refuse-unsupported-body",
    verdict: "refuse",
    reason: "unsupported-body",
    check: "supported-body",
    code: "unsupported-body",
    build() {
      return {
        original: `function f() {
  console.log("before");
  return Promise.resolve(1).then(function (v) { return v; });
}
f();`,
        obfuscated: `function f() {
  console.log("before");
  return Promise.resolve(1).then(function (v) { return v; });
}
f();`,
        details: {},
      };
    },
  },
  {
    name: "refuse-generator",
    verdict: "refuse",
    reason: "generator",
    check: "generator-interop",
    code: "generator",
    build() {
      return {
        original: `function* f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
f();`,
        obfuscated: `function* f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
f();`,
        details: {},
      };
    },
  },
  {
    name: "refuse-awaiter-interop",
    verdict: "refuse",
    reason: "ts-helper-interop",
    check: "generator-interop",
    code: "ts-helper-interop",
    build() {
      return {
        original: `function f() {
  return __awaiter(this, void 0, void 0, function* () { return 1; });
}
function __awaiter() {
  return 1;
}
f();`,
        obfuscated: `function f() {
  return __awaiter(this, void 0, void 0, function* () { return 1; });
}
function __awaiter() {
  return 1;
}
f();`,
        details: {},
      };
    },
  },
  {
    name: "refuse-arguments",
    verdict: "refuse",
    reason: "arguments",
    check: "lexical-bindings",
    code: "arguments",
    build() {
      return {
        original: `function f() {
  return Promise.resolve(1).then(function (v) {
    return arguments.length + v;
  });
}
f();`,
        obfuscated: `function f() {
  return Promise.resolve(1).then(function (v) {
    return arguments.length + v;
  });
}
f();`,
        details: {},
      };
    },
  },
  {
    name: "refuse-new-target",
    verdict: "refuse",
    reason: "new-target",
    check: "lexical-bindings",
    code: "new-target",
    build() {
      return {
        original: `function f() {
  return Promise.resolve(1).then(function (v) {
    return new.target ? 0 : v;
  });
}
f();`,
        obfuscated: `function f() {
  return Promise.resolve(1).then(function (v) {
    return new.target ? 0 : v;
  });
}
f();`,
        details: {},
      };
    },
  },
]);

function hashOf<T>(value: T) {
  return sha256(stableStringify(value));
}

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
  const variant = variantAt(ASYNC_AWAIT_VARIANTS, index);
  const built = variant.build();
  const original = built.original;
  const obfuscated = built.obfuscated;
  const config = {
    ...built.details,
    kind: ASYNC_AWAIT_KIND,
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
    resolver: ASYNC_AWAIT_RESOLVER,
    obfuscations: [variant.name],
    subset: ASYNC_AWAIT_SUBSET,
  };

  return {
    id: `${ASYNC_AWAIT_CASE_ID}-${variant.name}-${seed}-${index}`,
    kind: ASYNC_AWAIT_KIND,
    variant: variant.name,
    tier: "tested",
    verdict: variant.verdict,
    env: {},
    original,
    obfuscated,
    config,
    provenance: {
      originalHash: sha256(original),
      obfuscatedHash: sha256(obfuscated),
      configHash: hashOf(config),
    },
  };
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
