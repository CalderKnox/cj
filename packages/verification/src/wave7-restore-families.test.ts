import type { InputOptions } from "@babel/core";
import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { generate, transformSync } from "@cj/core/utils/babel.js";
import { createStats } from "@cj/restore/model/stats.js";
import type { TransformStats } from "@cj/restore/model/stats.js";
import { asyncAwaitPass } from "@cj/restore/transformer/async/await.js";
import { runWebpackPass } from "@cj/restore/transformer/bundler/webpack.js";
import { classReconstructionPass } from "@cj/restore/transformer/class/class.js";
import { deobfuscate } from "cj";
import { describe, expect, it } from "vitest";

import { execute, normalize } from "./fixture-execution.js";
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

function asyncChain(statement = "") {
  return `function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
${statement}f();`;
}

function parseScript(code: string) {
  return parse(code, {
    sourceType: "script",
    allowReturnOutsideFunction: true,
  });
}

function programPathOf(ast: t.File) {
  let programPath: NodePath<t.Program> | null = null;

  traverse(ast, {
    Program(path) {
      programPath = path;
      path.stop();
    },
  });

  if (!programPath) {
    throw new Error("expected a Program path");
  }

  return programPath;
}

function runWebpack(code: string) {
  const ast = parseScript(code);
  const before = generate(parseScript(code));
  const stats = createStats();

  runWebpackPass(programPathOf(ast), stats);

  return { output: generate(ast), baseline: before, stats };
}

describe("wave 7: class strict-mode directive escapes", () => {
  it("rejects legacy octal escapes inside a directive prologue", () => {
    for (const body of [
      `function P(x) { "\\01"; this.x = x; }`,
      `function P(x) { this.x = x; }
      P.prototype.get = function () { "\\8"; return this.x; };`,
    ]) {
      const source = `(function () {
  ${body}
  ${body.includes("get =") ? "" : "P.prototype.get = function () { return this.x; };"}
  return new P(1).get();
})();`;
      const { output, stats } = runClass(source);

      expect(output, body).toBe(baseline(source));
      expect(firstOf(decisions(stats)), body).toMatchObject({
        verdict: "reject",
        check: "strict-mode",
        code: "legacy-octal",
      });
    }
  });
});

describe("wave 7: class reflection.get extraction", () => {
  it("rejects Reflect.get extraction of methods, constructor, and prototype", () => {
    for (const [body, check, code] of [
      [
        'var fn = Reflect.get(new P(1), "get"); return fn;',
        "function-shape",
        "method-escape",
      ],
      [
        'var R = Reflect; return R.get(new P(1), "constructor");',
        "constructor-identity",
        "constructor-escape",
      ],
      [
        'return Reflect.get(new P(1), "__proto__");',
        "prototype-identity",
        "prototype-reflection",
      ],
      [
        'var key = "get"; return Reflect.get(new P(1), key);',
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

  it("still accepts Reflect.get for unrelated static property keys", () => {
    const source = prototypeProgram(
      'return Reflect.get(new P(7), "x") === 7 ? new P(7).get() : 0;'
    );
    const { output, stats } = runClass(source);

    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({ verdict: "accept" })
    );
    expect(output).toContain("class P");
  });
});

describe("wave 7: async parameter evaluation and dynamic code", () => {
  it("rejects default and destructuring parameters with sync-throw differences", () => {
    for (const declaration of [
      "function f(a = fail())",
      "function f({ a })",
      "function f([a])",
    ]) {
      const code = `${declaration} {
  return Promise.resolve(1).then(function (v) { return v; });
}
function fail() { throw new Error("boom"); }
f();`;
      const { output, stats } = runAsync(code);

      expect(output, declaration).toBe(baseline(code));
      expect(firstOf(decisions(stats)), declaration).toMatchObject({
        verdict: "reject",
        check: "supported-body",
        code: "unsupported-parameters",
      });
    }
  });

  it("still accepts simple identifier parameters", () => {
    const code = `function f(a, ...rest) {
  return Promise.resolve(1).then(function (v) { return v; });
}
f(1);`;
    const { stats } = runAsync(code);

    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({
        verdict: "accept",
        check: "native-promise-chain",
      })
    );
  });

  it("rejects indirect eval and Function dynamic code", () => {
    for (const statement of [
      '(0, eval)("f");',
      'Function("return f")();',
      'var e = eval; e("f");',
    ]) {
      const code = asyncChain(statement);
      const { output, stats } = runAsync(code);

      expect(output, statement).toBe(baseline(code));
      expect(firstOf(decisions(stats)), statement).toMatchObject({
        verdict: "reject",
        check: "dynamic-scope",
        code: "dynamic-code",
      });
    }
  });

  it("rejects dynamic keys in define/set APIs that could create thenables", () => {
    const code = `function makeThenable() {
  var define = Object.defineProperty;
  var key = "then";
  var o = {};
  define(o, key, { value: function () {} });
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
});

describe("wave 7: async global reflection and exposure", () => {
  it("rejects Promise and queueMicrotask reads through reflection APIs", () => {
    for (const statement of [
      'var q = Reflect.get(globalThis, "queueMicrotask"); q(function () {});',
      'var d = Object.getOwnPropertyDescriptor(globalThis, "Promise");',
      'var R = Reflect; R.get(globalThis, "Promise");',
      'Reflect.get.call(Reflect, globalThis, "Promise");',
    ]) {
      const code = asyncChain(statement);
      const { output, stats } = runAsync(code);

      expect(output, statement).toBe(baseline(code));
      expect(firstOf(decisions(stats)), statement).toMatchObject({
        verdict: "reject",
        check: "microtask-order",
        code: "tick-sensitive",
      });
    }
  });

  it("rejects top-level function exposure through global reflection reads", () => {
    for (const statement of [
      'Object.getOwnPropertyDescriptor(globalThis, "f");',
      'Reflect.get(window, "f");',
      'var key = "f"; Object.getOwnPropertyDescriptor(globalThis, key);',
      "Object.getOwnPropertyDescriptors(globalThis);",
    ]) {
      const code = asyncChain(statement);
      const { output, stats } = runAsync(code);

      expect(output, statement).toBe(baseline(code));
      expect(firstOf(decisions(stats)), statement).toMatchObject({
        verdict: "reject",
        check: "no-identity-escape",
        code: "identity-escape",
      });
    }
  });

  it("still accepts global reflection reads of unrelated keys", () => {
    const code = asyncChain(
      'var d = Object.getOwnPropertyDescriptor(globalThis, "helper");'
    );
    const { stats } = runAsync(code);

    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({
        verdict: "accept",
        check: "native-promise-chain",
      })
    );
  });
});

describe("wave 7: control-flow dropped block function declarations", () => {
  it("refuses dropped unreachable cases that hoist block function bindings", () => {
    const code = `(function () {
  var state = 0;
  while (true) {
    switch (state) {
      case 0:
        return String(helper);
      case 1:
        { function helper() { return "local"; } }
        return "unused";
    }
  }
})();`;

    expect(execute(code)).toEqual({ ok: true, value: "undefined" });

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("while");
  });
});

describe("wave 7: webpack factories closing over wrapper locals", () => {
  it("refuses factories that reference discarded wrapper bindings", () => {
    const code = `(() => {
  var __webpack_modules__ = {
    0: (module) => {
      module.exports = typeof __webpack_module_cache__;
    }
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
    const { output, baseline: before, stats } = runWebpack(code);

    expect(output).toBe(before);
    expect(firstOf(decisions(stats))).toMatchObject({
      verdict: "reject",
      check: "supported-factory",
      code: "factory-outer-binding",
    });
  });
});
