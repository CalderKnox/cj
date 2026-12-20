import type { InputOptions } from "@babel/core";
import type { ParserOptions } from "@babel/parser";
import { transformSync } from "@cj/core/utils/babel.js";
import { createStats } from "@cj/restore/model/stats.js";
import type { TransformStats } from "@cj/restore/model/stats.js";
import { asyncAwaitPass } from "@cj/restore/transformer/async/await.js";
import { classReconstructionPass } from "@cj/restore/transformer/class/class.js";
import {
  HELPER_CHECKS,
  HELPER_CODES,
  HELPER_SOURCES,
  typeScriptHelpersPass,
} from "@cj/restore/transformer/typescript/helpers.js";
import { describe, expect, it } from "vitest";

import {
  asPluginItem,
  decisions,
  firstDecision,
  firstOf,
} from "./restore/pass-fixtures.js";

const PARSER_OPTIONS: InputOptions = {
  filename: "input.js",
  sourceType: "script",
};

function baseline(code: string, options: InputOptions = PARSER_OPTIONS) {
  return transformSync(code, { ...options, plugins: [] })?.code ?? "";
}

function runClass(code: string, stats: TransformStats = createStats()) {
  const result = transformSync(code, {
    ...PARSER_OPTIONS,
    plugins: [asPluginItem(classReconstructionPass({ stats }))],
  });

  return { output: result?.code ?? "", stats };
}

function runAsync(
  code: string,
  options: InputOptions = PARSER_OPTIONS,
  stats: TransformStats = createStats()
) {
  const result = transformSync(code, {
    ...options,
    plugins: [asPluginItem(asyncAwaitPass({ stats }))],
  });

  return { output: result?.code ?? "", stats };
}

function runHelpers(code: string, stats: TransformStats = createStats()) {
  const result = transformSync(code, {
    ...PARSER_OPTIONS,
    plugins: [asPluginItem(typeScriptHelpersPass({ stats }))],
  });

  return { output: result?.code ?? "", stats };
}

function resourceParserPlugins() {
  const plugins = ["explicitResourceManagement"];
  // SAFETY: the installed Babel parser supports this plugin even though the
  // published PluginConfig union lags the parser feature.
  return plugins as ParserOptions["plugins"];
}

const MODULE_RESOURCE_OPTIONS: InputOptions = {
  filename: "input.js",
  sourceType: "module",
  parserOpts: { plugins: resourceParserPlugins() },
};

const ASYNC_CHAIN = `function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
f();`;

const CLASS_CALLER_PROGRAM = `(function () {
  function P(x) { this.x = x; this.inner = function () {}; }
  P.prototype.get = function () { return this.x; };
  var inst = new P(1);
  return inst.inner.caller;
})();`;

describe("refine restore async: static template-literal keys", () => {
  it("rejects foreign then/catch calls reached through template keys", () => {
    for (const link of ["then", "catch", "finally"]) {
      const code = `${ASYNC_CHAIN.slice(0, -4)}
function foreign(p, cb) { p[\`${link}\`](cb); }
f();`;
      const { output, stats } = runAsync(code);

      expect(output, link).toBe(baseline(code));
      expect(firstDecision(decisions(stats)), link).toMatchObject({
        verdict: "reject",
        check: "microtask-order",
        code: "tick-sensitive",
      });
    }
  });

  it("still accepts unrelated template-literal member reads", () => {
    const code = `${ASYNC_CHAIN.slice(0, -4)}
var obj = {};
obj[\`value\`];
f();`;
    const { output, stats } = runAsync(code);

    expect(output).toContain("async function f");
    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({
        verdict: "accept",
        check: "native-promise-chain",
      })
    );
  });

  it("rejects Promise reassignment through template-keyed define aliases", () => {
    const code = `var define = Object[\`defineProperty\`];
define(globalThis, "Promise", { value: function () {} });
${ASYNC_CHAIN}`;
    const { output, stats } = runAsync(code);

    expect(output).toBe(baseline(code));
    expect(firstDecision(decisions(stats))).toMatchObject({
      verdict: "reject",
      check: "native-promise",
      code: "promise-reassigned",
    });
  });

  it("rejects custom thenables defined with template-literal then keys", () => {
    for (const statement of [
      "var o = {}; o[`then`] = function () {};",
      "var o = { [`then`]: function () {} };",
      "class C { [`then`]() {} }",
    ]) {
      const code = `${statement}
${ASYNC_CHAIN}`;
      const { output, stats } = runAsync(code);

      expect(output, statement).toBe(baseline(code));
      expect(firstDecision(decisions(stats)), statement).toMatchObject({
        verdict: "reject",
        check: "native-promise",
        code: "custom-thenable",
      });
    }
  });
});

describe("refine restore async: write-target patterns and global this", () => {
  it("rejects thenable writes through destructuring and for-of targets", () => {
    for (const statement of [
      "var o = {}; [o.then] = [function () {}];",
      "var o = {}; ({ x: o.then } = { x: function () {} });",
      "var o = {}; for (o.then of [function () {}]) {}",
      "var o = {}; for (o.then in { then: function () {} }) {}",
    ]) {
      const code = `${statement}
${ASYNC_CHAIN}`;
      const { output, stats } = runAsync(code);

      expect(output, statement).toBe(baseline(code));
      expect(firstDecision(decisions(stats)), statement).toMatchObject({
        verdict: "reject",
        check: "native-promise",
        code: "custom-thenable",
      });
    }
  });

  it("rejects Promise static rewrites through destructuring and for-of targets", () => {
    for (const statement of [
      "[Promise.resolve] = [function () {}];",
      "for (Promise.resolve of [function () {}]) {}",
    ]) {
      const code = `${statement}
${ASYNC_CHAIN}`;
      const { output, stats } = runAsync(code);

      expect(output, statement).toBe(baseline(code));
      expect(firstDecision(decisions(stats)), statement).toMatchObject({
        verdict: "reject",
        check: "native-promise",
        code: "promise-static-rewritten",
      });
    }
  });

  it("still accepts unrelated destructuring and for-of member writes", () => {
    const code = `var box = {};
[box.value] = [1];
for (box.other of [1]) {}
${ASYNC_CHAIN}`;
    const { output, stats } = runAsync(code);

    expect(output).toContain("async function f");
    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({
        verdict: "accept",
        check: "native-promise-chain",
      })
    );
  });

  it("treats top-level this aliases as global object exposure", () => {
    const code = `${ASYNC_CHAIN.slice(0, -4)}
var self = this;
console.log(self.f.prototype);
f();`;
    const { output, stats } = runAsync(code);

    expect(output).toBe(baseline(code));
    expect(firstDecision(decisions(stats))).toMatchObject({
      verdict: "reject",
      check: "no-identity-escape",
      code: "identity-escape",
    });
  });

  it("rejects Promise / queueMicrotask access through top-level this", () => {
    for (const [statement, check, code] of [
      [
        "this.queueMicrotask(function () {});",
        "microtask-order",
        "tick-sensitive",
      ],
      ["this.Promise.resolve(2);", "microtask-order", "tick-sensitive"],
      [
        "this.Promise.resolve = function () {};",
        "native-promise",
        "promise-static-rewritten",
      ],
    ] as const) {
      const source = `${statement}
${ASYNC_CHAIN}`;
      const { output, stats } = runAsync(source);

      expect(output, statement).toBe(baseline(source));
      expect(firstDecision(decisions(stats)), statement).toMatchObject({
        verdict: "reject",
        check,
        code,
      });
    }
  });

  it("still accepts a top-level this alias without global member exposure", () => {
    const code = `var self = this;
self.box = 1;
${ASYNC_CHAIN}`;
    const { output, stats } = runAsync(code);

    expect(output).toContain("async function f");
    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({
        verdict: "accept",
        check: "native-promise-chain",
      })
    );
  });
});

describe("refine restore async: top-level async constructs", () => {
  it("rejects top-level for-await in modules", () => {
    const code = `for await (const item of []) {}
${ASYNC_CHAIN}`;
    const { output, stats } = runAsync(code, {
      ...PARSER_OPTIONS,
      sourceType: "module",
    });

    expect(output).toBe(
      baseline(code, { ...PARSER_OPTIONS, sourceType: "module" })
    );
    expect(firstDecision(decisions(stats))).toMatchObject({
      verdict: "reject",
      check: "microtask-order",
      code: "tick-sensitive",
    });
  });

  it("rejects top-level await using in modules", () => {
    const code = `await using resource = { [Symbol.asyncDispose]() {} };
${ASYNC_CHAIN}`;
    const { output, stats } = runAsync(code, MODULE_RESOURCE_OPTIONS);

    expect(output).toBe(baseline(code, MODULE_RESOURCE_OPTIONS));
    expect(firstDecision(decisions(stats))).toMatchObject({
      verdict: "reject",
      check: "microtask-order",
      code: "tick-sensitive",
    });
  });

  it("still accepts ordinary synchronous for-of in modules", () => {
    const code = `for (const item of []) {}
${ASYNC_CHAIN}`;
    const { output, stats } = runAsync(code, {
      ...PARSER_OPTIONS,
      sourceType: "module",
    });

    expect(output).toContain("async function f");
    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({
        verdict: "accept",
        check: "native-promise-chain",
      })
    );
  });
});

describe("refine restore class: strict function identity observations", () => {
  it("still accepts the baseline constructor + prototype methods shape", () => {
    const code = `(function () {
  function P(x) { this.x = x; }
  P.prototype.get = function () { return this.x; };
  return new P(1).get();
})();`;
    const { output, stats } = runClass(code);

    expect(output).toContain("class P");
    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({
        verdict: "accept",
        check: "constructor-and-prototype-methods",
      })
    );
  });

  it("rejects caller/arguments reads on escaped inner functions", () => {
    for (const access of [
      "return inst.inner.caller;",
      "return inst.inner.arguments;",
      "return inst.inner[`caller`];",
      "return Reflect.get(inst.inner, 'caller');",
      "return Reflect.get(inst.inner, 'arguments');",
      "var { caller: captured } = inst.inner; return captured;",
      "var { arguments: captured } = inst.inner; return captured;",
    ]) {
      const code = CLASS_CALLER_PROGRAM.replace(
        "return inst.inner.caller;",
        access
      );
      const { output, stats } = runClass(code);

      expect(output, access).toBe(baseline(code));
      expect(firstOf(decisions(stats)), access).toMatchObject({
        verdict: "reject",
        check: "function-shape",
        code: "method-escape",
      });
    }
  });

  it("rejects Reflect.get with a missing key that could coerce to undefined", () => {
    const code = `(function () {
  function P(x) { this.x = x; }
  P.prototype.undefined = function () { return this.x; };
  var inst = new P(1);
  return Reflect.get(inst);
})();`;
    const { output, stats } = runClass(code);

    expect(output).toBe(baseline(code));
    expect(firstOf(decisions(stats))).toMatchObject({
      verdict: "reject",
      check: "function-shape",
      code: "dynamic-member",
    });
  });

  it("still accepts Reflect.get with a static non-sensitive key", () => {
    const code = `(function () {
  function P(x) { this.x = x; }
  P.prototype.get = function () { return this.x; };
  var inst = new P(1);
  return Reflect.get(inst, "x");
})();`;
    const { output, stats } = runClass(code);

    expect(output).toContain("class P");
    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({
        verdict: "accept",
        check: "constructor-and-prototype-methods",
      })
    );
  });
});

describe("refine restore typescript helpers: static template-literal keys", () => {
  it("rejects dynamic access to a helper name via a template-literal key", () => {
    const code = `(function () {
  var __assign = ${HELPER_SOURCES.__assign};
  globalThis[\`__assign\`];
  console.log(7);
})();`;
    const { output, stats } = runHelpers(code);

    expect(output).toBe(baseline(code));
    expect(firstOf(decisions(stats))).toMatchObject({
      verdict: "reject",
      check: HELPER_CHECKS.noDynamicAccess,
      code: HELPER_CODES.dynamicAccess,
    });
  });

  it("still removes a canonical helper when only unrelated template keys are read", () => {
    const code = `(function () {
  var __assign = ${HELPER_SOURCES.__assign};
  globalThis[\`other\`];
  console.log(7);
})();`;
    const { output, stats } = runHelpers(code);

    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({
        verdict: "accept",
        code: HELPER_CODES.removed,
      })
    );
    expect(output).not.toContain("__assign");
  });
});

describe("refine restore async: dynamic computed then keys", () => {
  it("rejects custom thenables defined with dynamic computed keys", () => {
    for (const statement of [
      'var k = "then"; var o = { [k]: function () {} };',
      'var k = "then"; var o = {}; o[k] = function () {};',
      'var k = "then"; class C { [k]() {} }',
      'var k = "then"; class C { [k] = function () {}; }',
      'var k = "then"; var o = {}; [o[k]] = [function () {}];',
      'var k = "then"; var o = {}; for (o[k] of [function () {}]) {}',
    ]) {
      const code = `${statement}
${ASYNC_CHAIN}`;
      const { output, stats } = runAsync(code);

      expect(output, statement).toBe(baseline(code));
      expect(firstDecision(decisions(stats)), statement).toMatchObject({
        verdict: "reject",
        check: "native-promise",
        code: "custom-thenable",
      });
    }
  });

  it("still accepts statically known non-then computed keys", () => {
    const code = `var o = { ["value"]: 1, [\`other\`]: 2 };
o["value"] = 2;
class C { ["value"]() {} }
${ASYNC_CHAIN}`;
    const { output, stats } = runAsync(code);

    expect(output).toContain("async function f");
    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({
        verdict: "accept",
        check: "native-promise-chain",
      })
    );
  });

  it("rejects custom thenables keyed by arbitrary Symbol properties", () => {
    for (const statement of [
      'Symbol.x = "then"; var o = { [Symbol.x]() {} };',
      'Symbol.x = "then"; var o = { [Symbol.x]: function () {} };',
      'Symbol.x = "then"; class C { [Symbol.x]() {} }',
    ]) {
      const code = `${statement}
${ASYNC_CHAIN}`;
      const { output, stats } = runAsync(code);

      expect(output, statement).toBe(baseline(code));
      expect(firstDecision(decisions(stats)), statement).toMatchObject({
        verdict: "reject",
        check: "native-promise",
        code: "custom-thenable",
      });
    }
  });

  it("still accepts well-known Symbol and Symbol.for / Symbol() keys", () => {
    const code = `var iterable = { [Symbol.iterator]() {} };
var tagged = { [Symbol.toStringTag]: "x" };
var registered = { [Symbol.for("then")]: 1 };
var constructed = { [Symbol()]: 2 };
var computed = { [Symbol["asyncIterator"]]: 3 };
${ASYNC_CHAIN}`;
    const { output, stats } = runAsync(code);

    expect(output).toContain("async function f");
    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({
        verdict: "accept",
        check: "native-promise-chain",
      })
    );
  });
});

describe("refine restore class: reflection methods used as values", () => {
  it("rejects Reflect.apply invocation of descriptor reflection", () => {
    const code = `(function () {
      function P(x) { this.x = x; }
      P.prototype.m = function () { return this.x; };
      var desc = Reflect.apply(Object.getOwnPropertyDescriptor, Object, [new P(1), "x"]);
      return desc.enumerable;
    })();`;
    const { output, stats } = runClass(code);

    expect(output).toBe(baseline(code));
    expect(firstOf(decisions(stats))).toMatchObject({
      verdict: "reject",
      check: "property-descriptor",
      code: "descriptor-observation",
    });
  });

  it("rejects descriptor reflection retrieved via Reflect.get", () => {
    const code = `(function () {
      function P(x) { this.x = x; }
      P.prototype.m = function () { return this.x; };
      var getProto = Reflect.get(Object, "getPrototypeOf");
      var proto = getProto(new P(1));
      var desc = Object.getOwnPropertyDescriptor(proto, "m");
      return desc.enumerable;
    })();`;
    const { output, stats } = runClass(code);

    expect(output).toBe(baseline(code));
    expect(firstOf(decisions(stats))).toMatchObject({
      verdict: "reject",
      check: "prototype-identity",
      code: "prototype-reflection",
    });
  });

  it("rejects destructured reflection aliases passed to Reflect.apply", () => {
    const code = `(function () {
      function P(x) { this.x = x; }
      P.prototype.m = function () { return this.x; };
      const { getOwnPropertyDescriptor: gopd } = Object;
      var desc = Reflect.apply(gopd, Object, [new P(1), "x"]);
      return desc.enumerable;
    })();`;
    const { output, stats } = runClass(code);

    expect(output).toBe(baseline(code));
    expect(firstOf(decisions(stats))).toMatchObject({
      verdict: "reject",
      check: "property-descriptor",
      code: "descriptor-observation",
    });
  });

  it("still accepts Reflect.apply on a plain local function", () => {
    const code = `(function () {
      function P(x) { this.x = x; }
      P.prototype.get = function () { return this.x; };
      function add(x) { return x + 1; }
      var value = Reflect.apply(add, null, [1]);
      return new P(value).get();
    })();`;
    const { output, stats } = runClass(code);

    expect(output).toContain("class P");
    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({
        verdict: "accept",
        check: "constructor-and-prototype-methods",
      })
    );
  });
});

describe("refine restore typescript helpers: Reflect.apply writes", () => {
  it("rejects helper removal when Reflect.apply defines a global getter", () => {
    for (const define of [
      `Reflect.apply(Object.defineProperty, Object, [globalThis, "__assign", { get: function () { return 1; } }]);`,
      `var apply = Reflect.apply;
  apply(Object.defineProperty, Object, [globalThis, "__assign", { get: function () { return 1; } }]);`,
    ]) {
      const code = `(function () {
  ${define}
  var __assign = ${HELPER_SOURCES.__assign};
  console.log(7);
})();`;
      const { output, stats } = runHelpers(code);

      expect(output, define).toBe(baseline(code));
      expect(firstOf(decisions(stats)), define).toMatchObject({
        verdict: "reject",
        check: HELPER_CHECKS.noDynamicAccess,
        code: HELPER_CODES.dynamicGlobalWrite,
      });
    }
  });

  it("still removes a helper when Reflect.apply targets a plain local function", () => {
    const code = `(function () {
  function helper(value) { return value + 1; }
  var x = Reflect.apply(helper, null, [1]);
  var __assign = ${HELPER_SOURCES.__assign};
  console.log(x);
})();`;
    const { output, stats } = runHelpers(code);

    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({
        verdict: "accept",
        code: HELPER_CODES.removed,
      })
    );
    expect(output).not.toContain("__assign");
  });
});
