import type { InputOptions } from "@babel/core";
import { transformSync } from "@cj/core/utils/babel.js";
import { createStats } from "@cj/restore/model/stats.js";
import type { TransformStats } from "@cj/restore/model/stats.js";
import { asyncAwaitPass } from "@cj/restore/transformer/async/await.js";
import { classReconstructionPass } from "@cj/restore/transformer/class/class.js";
import { describe, expect, it } from "vitest";

import { asPluginItem, decisions, firstOf } from "./restore/pass-fixtures.js";

const PARSER_OPTIONS: InputOptions = {
  filename: "input.js",
  sourceType: "script",
};

function baseline(code: string) {
  return transformSync(code, { ...PARSER_OPTIONS, plugins: [] })?.code ?? "";
}

function runClass(code: string, stats: TransformStats = createStats()) {
  const result = transformSync(code, {
    ...PARSER_OPTIONS,
    plugins: [asPluginItem(classReconstructionPass({ stats }))],
  });

  return { output: result?.code ?? "", stats };
}

function runAsync(code: string, stats: TransformStats = createStats()) {
  const result = transformSync(code, {
    ...PARSER_OPTIONS,
    plugins: [asPluginItem(asyncAwaitPass({ stats }))],
  });

  return { output: result?.code ?? "", stats };
}

function prototypeProgram(body: string) {
  return `(function () {
  function P(x) { this.x = x; }
  P.prototype.get = function () { return this.x; };
  ${body}
})();`;
}

function asyncChain(prefix = "", suffix = "") {
  return `${prefix}function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
${suffix}f();`;
}

describe("wave 6 class reconstruction hardening", () => {
  it("still accepts the baseline constructor + prototype methods shape", () => {
    const code = prototypeProgram("return new P(1).get();");
    const { output, stats } = runClass(code);

    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({
        verdict: "accept",
        check: "constructor-and-prototype-methods",
      })
    );
    expect(output).toContain("class P");
  });

  it("rejects class binding names that are invalid in strict class syntax", () => {
    for (const name of ["eval", "let", "static", "yield", "package"]) {
      const code = `(function () {
  function ${name}(x) { this.x = x; }
  ${name}.prototype.get = function () { return this.x; };
  return new ${name}(1).get();
})();`;
      const { output, stats } = runClass(code);

      expect(output, name).toBe(baseline(code));
      expect(firstOf(decisions(stats)), name).toMatchObject({
        verdict: "reject",
        check: "strict-mode",
        code: "reserved-identifier",
      });
    }
  });

  it("rejects instance.constructor exposure and destructuring extraction", () => {
    for (const body of [
      "return new P(1).constructor.name;",
      "var C = new P(1).constructor; return C(2);",
      "var { constructor: C } = new P(1); return C(2);",
    ]) {
      const code = prototypeProgram(body);
      const { output, stats } = runClass(code);

      expect(output, body).toBe(baseline(code));
      expect(firstOf(decisions(stats)), body).toMatchObject({
        verdict: "reject",
        check: "constructor-identity",
        code: "constructor-escape",
      });
    }
  });

  it("rejects instance.__proto__ destructuring and dynamic destructuring keys", () => {
    for (const [body, check, code] of [
      [
        "var { __proto__: proto } = new P(1); return proto;",
        "prototype-identity",
        "prototype-reflection",
      ],
      [
        'var key = "get"; var { [key]: fn } = new P(1); return fn;',
        "function-shape",
        "dynamic-member",
      ],
    ] as const) {
      const source = prototypeProgram(body);
      const { output, stats } = runClass(source);

      expect(output, body).toBe(baseline(source));
      expect(firstOf(decisions(stats)), body).toMatchObject({
        verdict: "reject",
        check,
        code,
      });
    }
  });

  it("rejects reflection calls reached through Object / Reflect / global aliases", () => {
    for (const [body, check, code] of [
      [
        "var O = Object; return O.getPrototypeOf(new P(1));",
        "prototype-identity",
        "prototype-reflection",
      ],
      [
        "const g = globalThis; return g.Object.getPrototypeOf(new P(1));",
        "prototype-identity",
        "prototype-reflection",
      ],
      [
        "var R = Reflect; return R.ownKeys(R.getPrototypeOf(new P(1)));",
        "property-descriptor",
        "descriptor-observation",
      ],
      [
        "const { getOwnPropertyDescriptor: d } = Object; return d(new P(1), 'x');",
        "property-descriptor",
        "descriptor-observation",
      ],
      [
        "var get = Object.getPrototypeOf.bind(Object); return get(new P(1));",
        "prototype-identity",
        "prototype-reflection",
      ],
      [
        "var O = Object; return O?.getPrototypeOf(new P(1));",
        "prototype-identity",
        "prototype-reflection",
      ],
      [
        'var O = Object; return O?.["getPrototypeOf"](new P(1));',
        "prototype-identity",
        "prototype-reflection",
      ],
    ] as const) {
      const source = prototypeProgram(body);
      const { output, stats } = runClass(source);

      expect(output, body).toBe(baseline(source));
      expect(firstOf(decisions(stats)), body).toMatchObject({
        verdict: "reject",
        check,
        code,
      });
    }
  });

  it("rejects prototype descriptor writes and accessors through aliases", () => {
    for (const [body, check, code] of [
      [
        'var define = Object.defineProperty; define(P.prototype, "x", { value: 1 }); return new P(1).get();',
        "property-descriptor",
        "descriptor-write",
      ],
      [
        'var define = Object.defineProperty; define(P.prototype, "x", { get: function () { return 1; } }); return new P(1).get();',
        "property-descriptor",
        "accessor",
      ],
    ] as const) {
      const source = prototypeProgram(body);
      const { output, stats } = runClass(source);

      expect(output, body).toBe(baseline(source));
      expect(firstOf(decisions(stats)), body).toMatchObject({
        verdict: "reject",
        check,
        code,
      });
    }
  });

  it("rejects enclosing-scope direct eval and with statements", () => {
    for (const [statement, code] of [
      ['eval("P.prototype.get = function () { return 1; };");', "eval"],
      ["with ({}) { console.log(1); }", "with-statement"],
    ] as const) {
      const source = prototypeProgram(`${statement} return new P(1).get();`);
      const { output, stats } = runClass(source);

      expect(output, code).toBe(baseline(source));
      expect(firstOf(decisions(stats)), code).toMatchObject({
        verdict: "reject",
        check: "dynamic-scope",
        code,
      });
    }
  });
});

describe("wave 6 async/await hardening", () => {
  it("rejects Promise tampering through promise namespace aliases", () => {
    for (const statement of [
      "var P = Promise; P.resolve = function () {};",
      "var P = Promise; P.prototype = {};",
      "var O = Object; O.defineProperty(Promise, 'resolve', { value: function () {} });",
      "var R = Reflect; R.defineProperty(Promise.prototype, 'then', { value: function () {} });",
    ]) {
      const { output, stats } = runAsync(asyncChain("", statement));
      const reject = firstOf(decisions(stats));

      expect(output, statement).toBe(baseline(asyncChain("", statement)));
      expect(reject, statement).toMatchObject({
        verdict: "reject",
        check: "native-promise",
      });
      expect(reject.code, statement).toMatch(
        /^promise-(?:static|prototype)-rewritten$/
      );
    }
  });

  it("rejects Promise and global object tampering through global aliases and dynamic keys", () => {
    for (const statement of [
      "var g = globalThis; g.Promise = function () {};",
      'var key = "Promise"; globalThis[key] = function () {};',
      "var key = 'Promise'; var g = globalThis; g[key] = function () {};",
    ]) {
      const { output, stats } = runAsync(asyncChain("", statement));

      expect(output, statement).toBe(baseline(asyncChain("", statement)));
      expect(firstOf(decisions(stats)), statement).toMatchObject({
        verdict: "reject",
        check: "native-promise",
        code: "promise-reassigned",
      });
    }
  });

  it("rejects Promise tampering through detached define / set method aliases", () => {
    for (const statement of [
      'var define = Object.defineProperty; define(globalThis, "Promise", { value: function () {} });',
      'const { defineProperty: define } = Object; define(globalThis, "Promise", { value: function () {} });',
      'var set = Reflect.set; set(globalThis, "Promise", function () {});',
      'var O = Object; var define = O.defineProperty; define(globalThis, "Promise", { value: function () {} });',
      'var define = Object.defineProperty; define.bind(Object)(globalThis, "Promise", { value: function () {} });',
    ]) {
      const { output, stats } = runAsync(asyncChain("", statement));

      expect(output, statement).toBe(baseline(asyncChain("", statement)));
      expect(firstOf(decisions(stats)), statement).toMatchObject({
        verdict: "reject",
        check: "native-promise",
        code: "promise-reassigned",
      });
    }
  });

  it("rejects Promise tampering through dynamic define method dispatch", () => {
    const statement =
      'var key = "defineProperty"; Object[key](globalThis, "Promise", { value: function () {} });';
    const { output, stats } = runAsync(asyncChain("", statement));

    expect(output).toBe(baseline(asyncChain("", statement)));
    expect(firstOf(decisions(stats))).toMatchObject({
      verdict: "reject",
      check: "native-promise",
      code: "promise-reassigned",
    });
  });

  it("rejects Promise tampering through call / apply on define APIs", () => {
    for (const statement of [
      'Object.defineProperty.call(Object, globalThis, "Promise", { value: function () {} });',
      'Object.defineProperty.apply(Object, [globalThis, "Promise", { value: function () {} }]);',
      'Reflect.set.call(Reflect, globalThis, "Promise", function () {});',
    ]) {
      const { output, stats } = runAsync(asyncChain("", statement));

      expect(output, statement).toBe(baseline(asyncChain("", statement)));
      expect(firstOf(decisions(stats)), statement).toMatchObject({
        verdict: "reject",
        check: "native-promise",
        code: "promise-reassigned",
      });
    }
  });

  it("rejects custom thenable definitions through define API aliases", () => {
    const code = `function makeThenable() {
  var define = Object.defineProperty;
  var o = {};
  define(o, "then", { value: function () {} });
  return o;
}
function f() {
  return Promise.resolve(1).then(function (v) { return makeThenable(); });
}
f();`;
    const { output, stats } = runAsync(code);

    expect(output).toBe(baseline(code));
    expect(firstOf(decisions(stats))).toMatchObject({
      verdict: "reject",
      check: "native-promise",
      code: "custom-thenable",
    });
  });

  it("rejects queueMicrotask and Promise access through aliases and indirect calls", () => {
    for (const statement of [
      "var g = globalThis; g.queueMicrotask(function () {});",
      "(0, queueMicrotask)(function () {});",
      "queueMicrotask.call(null, function () {});",
      "globalThis.queueMicrotask.call(null, function () {});",
      "var g = globalThis; g.Promise.resolve(2);",
      "var g = globalThis; new g.Promise(function () {});",
    ]) {
      const { output, stats } = runAsync(asyncChain("", statement));

      expect(output, statement).toBe(baseline(asyncChain("", statement)));
      expect(firstOf(decisions(stats)), statement).toMatchObject({
        verdict: "reject",
        check: "microtask-order",
        code: "tick-sensitive",
      });
    }

    // 计算键全局分派无法静态排除 eval / Function：更保守的 native-promise
    // 动态代码拒绝码会先命中，但同样必须拒绝。
    const computed = "var g = globalThis; g['queueMicrotask'](function () {});";
    const computedRun = runAsync(asyncChain("", computed));

    expect(computedRun.output).toBe(baseline(asyncChain("", computed)));
    expect(firstOf(decisions(computedRun.stats))).toMatchObject({
      verdict: "reject",
      check: "native-promise",
      code: "promise-prototype-rewritten",
    });
  });

  it("rejects dynamic global member access outside the candidate chain", () => {
    const code = `(function () {
  function f() {
    return Promise.resolve(1).then(function (v) { return v; });
  }
  var key = "Promise";
  globalThis[key].resolve(2);
  f();
})();`;
    const { output, stats } = runAsync(code);

    expect(output).toBe(baseline(code));
    expect(firstOf(decisions(stats))).toMatchObject({
      verdict: "reject",
      check: "microtask-order",
      code: "tick-sensitive",
    });
  });

  it("rejects global destructuring aliases of Promise and queueMicrotask", () => {
    for (const statement of [
      "const { Promise: P } = globalThis; P.resolve(2);",
      "var g = globalThis; const { queueMicrotask: q } = g; q(function () {});",
    ]) {
      const { output, stats } = runAsync(asyncChain("", statement));

      expect(output, statement).toBe(baseline(asyncChain("", statement)));
      expect(firstOf(decisions(stats)), statement).toMatchObject({
        verdict: "reject",
        check: "microtask-order",
        code: "tick-sensitive",
      });
    }
  });

  it("rejects unary plus on BigInt root arguments", () => {
    const code = `function f() {
  return Promise.resolve(+1n).then(function (v) { return v; });
}
f();`;
    const { output, stats } = runAsync(code);

    expect(output).toBe(baseline(code));
    expect(firstOf(decisions(stats))).toMatchObject({
      verdict: "reject",
      check: "native-promise",
      code: "unsafe-root-argument",
    });
  });

  it("rejects top-level script function exposure through global object members", () => {
    for (const statement of [
      "console.log(window.f.prototype);",
      "console.log(globalThis['f'].name);",
      "var g = globalThis; console.log(g.f.length);",
      "const { f: captured } = globalThis; console.log(captured);",
      "console.log(this.f.prototype);",
      "var key = 'f'; console.log(globalThis[key]);",
    ]) {
      const code = asyncChain("", statement);
      const { output, stats } = runAsync(code);

      expect(output, statement).toBe(baseline(code));
      expect(firstOf(decisions(stats)), statement).toMatchObject({
        verdict: "reject",
        check: "no-identity-escape",
        code: "identity-escape",
      });
    }
  });

  it("still accepts top-level functions without global property exposure", () => {
    const code = asyncChain(
      "",
      "Object.defineProperty(globalThis, 'helper', { value: 1 });"
    );
    const { output, stats } = runAsync(code);

    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({
        verdict: "accept",
        check: "native-promise-chain",
      })
    );
    expect(output).toContain("async function f");
  });

  it("still accepts detached define API aliases for unrelated keys", () => {
    const code = asyncChain(
      "",
      "var define = Object.defineProperty; define(globalThis, 'helper', { value: 1 });"
    );
    const { output, stats } = runAsync(code);

    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({
        verdict: "accept",
        check: "native-promise-chain",
      })
    );
    expect(output).toContain("async function f");
  });
});
