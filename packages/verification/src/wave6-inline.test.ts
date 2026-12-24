import type { Context } from "node:vm";

import type { InputOptions } from "@babel/core";
import { indirectCallPass } from "@cj/restore/transformer/inline/indirect-call-pass.js";
import { deobfuscate } from "cj";
import { describe, expect, it } from "vitest";

import { normalize, execute, executeWithGlobals } from "./fixture-execution.js";
import { transformCode, asPluginItem } from "./restore/pass-fixtures.js";

const PARSER_OPTIONS = {
  filename: "input.js",
  sourceType: "script",
} satisfies InputOptions;

function transform(code: string) {
  return normalize(deobfuscate(code));
}

function runIndirectPass(code: string) {
  return transformCode(code, {
    ...PARSER_OPTIONS,
    plugins: [asPluginItem(indirectCallPass())],
  });
}

function globalsWithGetter() {
  let calls = 0;
  const globals: Context = {};

  Object.defineProperty(globals, "x", {
    configurable: true,
    enumerable: true,
    get() {
      calls += 1;
      return 1;
    },
  });

  return { globals, calls: () => calls };
}

describe("wave6 inline hardening: acceptance", () => {
  it("keeps inlining pure pool methods with primitive identifier arguments", () => {
    const code = `(function () {
      let x = 7, y = 3;
      const pool = { f: (a, b) => (a - b) * a };
      return pool.f(x, y);
    })()`;
    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).not.toContain("pool.f(");
  });

  it("keeps inlining loop-counter identifier arguments", () => {
    const code =
      "const pool = { lt: (a, b) => a < b, mul: (a, b) => a * b }; for (let i = 0; i < 3; i++) { use(pool.lt(i, 2), pool.mul(i, 2)); }";
    const output = transform(code);

    expect(output).toContain("use(i < 2, i * 2)");
    expect(output).not.toContain("pool.lt(");
  });

  it("keeps indirect table method inlining working", () => {
    const code = "const T = { a: x => x + 1 }; console.log(T.a(1));";
    const output = runIndirectPass(code);

    expect(output).toContain("console.log(2)");
    expect(execute(output)).toEqual(execute(code));
  });
});

describe("wave6 inline hardening: parameter shapes", () => {
  it("refuses pool methods whose default parameter can mutate the pool", () => {
    const code = `(function () {
      const P = {
        m: function (x = (this.g = function () { return 999; })) { return x; },
        g: function () { return 1; }
      };
      P.m();
      return P.g();
    })()`;
    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("P.g()");
  });

  it("refuses table methods whose default parameter can mutate the table", () => {
    const code = `(function () {
      const T = [
        function (x = (this[1] = function () { return 999; })) { return x; },
        function () { return 1; }
      ];
      T[0]();
      return T[1]();
    })()`;
    const output = runIndirectPass(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("T[1]()");
  });

  it("refuses rest and destructured pool methods", () => {
    for (const code of [
      "const P = { m: function (...xs) { return xs; }, g: function () { return 1; } }; P.m(); var out = P.g(); out;",
      "const P = { m: function ({ x }) { return x; }, g: function () { return 1; } }; P.m(); var out = P.g(); out;",
    ]) {
      const output = deobfuscate(code);

      expect(execute(output)).toEqual(execute(code));
      expect(normalize(output)).toContain("P.g()");
    }
  });

  it("refuses duplicate parameters in direct and identity call-through inlining", () => {
    const identity =
      "var x; function call(a, a) { return a(a); } function fn(v) { return v; } var out = call(x, fn); out;";
    const identityOutput = deobfuscate(identity);

    expect(normalize(identityOutput)).toContain("call(x, fn)");

    const originalGlobals = globalsWithGetter();
    const outputGlobals = globalsWithGetter();

    executeWithGlobals(identity, originalGlobals.globals);
    executeWithGlobals(identityOutput, outputGlobals.globals);

    expect(outputGlobals.calls()).toBe(originalGlobals.calls());

    const arithmetic =
      "function f(a, a) { return a + 1; } var out = f(1, 2); out;";

    expect(normalize(deobfuscate(arithmetic))).toContain("f(1, 2)");
  });

  it("refuses duplicate parameters in indirect targets", () => {
    const code =
      "const T = { a: function (x, x) { return x + 1; } }; console.log(T.a(1, 2));";
    const output = runIndirectPass(code);

    expect(output).toBe(
      transformCode(code, { ...PARSER_OPTIONS, plugins: [] })
    );
  });
});

describe("wave6 inline hardening: TDZ and initialization", () => {
  it("refuses skipping a later parameter read in a default initializer", () => {
    const code =
      "function f(y) { return 0 && y; } function outer(a = f(x), x = 1) { return a; } var out = outer(); out;";
    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("f(x)");
  });

  it("refuses parameter reads inside nested functions when defaults run code", () => {
    const code =
      "function target(y) { return 0 && y; } function outer(a = g(), x = 1) { function g() { return target(x); } return a; } var out = outer(); out;";
    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("target(x)");
  });

  it("refuses direct aliases through destructured bindings", () => {
    const code = `const { f } = function (x) { return x + 1; }; try { var out = f(1); } catch (e) { out = e.name; } out;`;
    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("f(1)");
  });

  it("refuses indirect aliases through destructured bindings", () => {
    const code =
      "const w = function (x) { return x + 1; }; const { k } = w; try { var out = k(1); } catch (e) { out = e.name; } out;";
    const output = runIndirectPass(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("k(1)");
  });
});

describe("wave6 inline hardening: globals and escapes", () => {
  it("refuses folding a script-global table rewritten via globalThis", () => {
    const code =
      'var table = ["a"]; function d(i) { return table[i]; } globalThis.table = ["b"]; var out = d(0); out;';
    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("d(0)");
  });

  it("refuses indirect folding of a script-global table rewritten via globalThis", () => {
    const code =
      'var table = ["a"]; const T = { a: function (i) { return table[i]; } }; globalThis.table = ["b"]; var out = T.a(0); out;';
    const output = runIndirectPass(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("T.a(0)");
  });

  it("refuses pool method value escapes and chained calls", () => {
    const code = `var P = {
      m: function () { return P.h; },
      h: function () { this.g = function () { return 999; }; },
      g: function () { return 1; }
    };
    P.m().call(globalThis.P);
    var out = P.g();
    out;`;
    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("P.g()");
  });

  it("refuses revocable proxy-backed tables from indirect resolution", () => {
    const code =
      "const T = Proxy.revocable({ a: x => x + 1 }, {}).proxy; console.log(T.a(1));";
    const output = runIndirectPass(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("T.a(1)");
  });
});

describe("wave6 inline hardening: evaluation order and side effects", () => {
  it("does not inline object-valued identifier arguments past coercions", () => {
    const code = `(function () {
      let x = { valueOf: function () { y = 10; return 1; } };
      let y = 2;
      const pool = { f: (a, b) => (-a) + b };
      return [pool.f(x, y), y];
    })()`;
    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("pool.f(x, y)");
  });

  it("does not inline reassigned non-primitive identifier arguments", () => {
    const code = `(function () {
      let x = 1;
      let y = 2;
      const obj = { valueOf: function () { y = 10; return 1; } };
      x = obj;
      const pool = { f: (a, b) => (-a) + b };
      return [pool.f(x, y), y];
    })()`;
    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("pool.f(x, y)");
  });

  it("refuses delete and spread in pure pool method bodies", () => {
    for (const code of [
      "const P = { m: function () { return delete globalThis.x; }, g: function () { return 1; } }; P.m(); var out = P.g(); out;",
      "const P = { m: function () { return [...arguments]; }, g: function () { return 1; } }; P.m(); var out = P.g(); out;",
    ]) {
      const output = deobfuscate(code);

      expect(execute(output)).toEqual(execute(code));
      expect(normalize(output)).toContain("P.g()");
    }
  });
});
