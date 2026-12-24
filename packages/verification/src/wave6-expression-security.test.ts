import { deobfuscate, deobfuscateAsync } from "@cj/restore/deobfuscate.js";
import { describe, expect, it } from "vitest";

import { execute, normalize } from "./fixture-execution.js";

const SANDBOX = { sandbox: true, sandboxOptions: { timeoutMs: 1000 } };

const ROTATION_PRELUDE = `
  function table() {
    var store = ["a", "b"];
    table = function () { return store; };
    return table();
  }
  function dec(i) {
    dec = function (j) { return table()[j]; };
    return dec(i);
  }
  (function () {
    var t = table();
    t.push(t.shift());
  })();
`;

describe("wave6 expression security", () => {
  it("replays aliased dependencies in declaration order", async () => {
    const code = `
      const base = "x";
      const alias = base;
      function table() {
        var store = ["a", "b"];
        table = function () { return store; };
        return table();
      }
      function dec(i) {
        dec = function (j) { return alias + table()[j]; };
        return dec(i);
      }
      (function () {
        var t = table();
        t.push(t.shift());
      })();
      var out = dec(1);
    `;
    const output = normalize(await deobfuscateAsync(code, SANDBOX));

    expect(output).toContain('var out = "xa"');
    expect(execute(output)).toEqual(execute(code));
  });

  it("refuses replay when a decoder assigns a const dependency", async () => {
    const code = `
      const helper = function () { return "a"; };
      function dec() {
        var r = helper();
        helper = function () { return "b"; };
        return r;
      }
      var out = dec();
    `;
    const output = normalize(await deobfuscateAsync(code, SANDBOX));

    expect(output).toContain("var out = dec();");
    expect(execute(code)).toEqual({ ok: false, error: "TypeError" });
  });

  it("refuses replay when a program dependency is declared after a prelude entry", async () => {
    const code = `
      function table() {
        var store = ["a", "b"];
        table = function () { return store; };
        return table();
      }
      var base = "x";
      (function () {
        var t = table();
        t.push(t.shift());
      })();
      if (base) alias = base;
      var alias = "y";
      function dec(i) {
        dec = function (j) { return alias + table()[j]; };
        return dec(i);
      }
      var out = dec(1);
    `;
    const output = normalize(await deobfuscateAsync(code, SANDBOX));

    expect(output).toContain("var out = dec(1);");
  });

  it("refuses decoder writes through dependency call results", async () => {
    const code = `
      function table() {
        var store = ["a"];
        table = function () { return store; };
        return table();
      }
      function dec(i) {
        table()[0] = "z";
        return table()[i];
      }
      var out = dec(0);
      console.log(table()[0]);
    `;
    const output = normalize(await deobfuscateAsync(code, SANDBOX));

    expect(output).toContain("var out = dec(0)");
    expect(execute(output)).toEqual(execute(code));
  });

  it("refuses direct IIFE side effects before the decoder call", async () => {
    const code = `${ROTATION_PRELUDE}
      (function () {
        var t = table();
        t.push(t.shift());
        return dec(0);
      })();
    `;
    const output = normalize(await deobfuscateAsync(code, SANDBOX));

    expect(output).toContain("dec(0)");
  });

  it("refuses callback helper side effects before the decoder call", async () => {
    const code = `${ROTATION_PRELUDE}
      function helper(f, v) {
        var t = table();
        t.push(t.shift());
        return f(v);
      }
      const fn = () => dec(0);
      helper(fn, 0);
    `;
    const output = normalize(await deobfuscateAsync(code, SANDBOX));

    expect(output).toContain("dec(0)");
  });

  it("refuses single replay folding with persistent member state", async () => {
    const code = `
      function dec(i) {
        dec.n = (dec.n || 0) + 1;
        return "a";
      }
      var out = dec(0);
      console.log(dec.n);
    `;
    const output = normalize(await deobfuscateAsync(code, SANDBOX));

    expect(output).toContain("dec(0)");
  });

  it("refuses single replay folding that mutates another dependency binding", async () => {
    const code = `
      var helper = function () { return "a"; };
      function dec() {
        var r = helper();
        helper = function () { return "b"; };
        return r;
      }
      var out = dec();
      console.log(helper());
    `;
    const output = normalize(await deobfuscateAsync(code, SANDBOX));

    expect(output).toContain("var out = dec();");
    expect(execute(output)).toEqual(execute(code));
  });

  it("refuses replay under sloppy arguments aliasing", async () => {
    const code = `
      function helper(x) { x[0] = "z"; }
      function dec(a) { helper(arguments); return a; }
      var out = dec("a");
    `;
    const output = normalize(await deobfuscateAsync(code, SANDBOX));

    expect(output).toContain('dec("a")');
    expect(execute(output)).toEqual(execute(code));
    expect(execute(`${code}; out`)).toEqual({ ok: true, value: "z" });
  });

  it("refuses table mutation through a dynamic-key method call", async () => {
    const code = `
      function dec(s) { return s + "!"; }
      var A = [dec, function (s) { return s + "?"; }];
      var k = "reverse";
      A[k]();
      var out = A[0]("x");
    `;
    const output = normalize(await deobfuscateAsync(code, SANDBOX));

    expect(output).toContain("A[0](");
    expect(execute(`${output}\nout`)).toEqual(execute(`${code}\nout`));
  });

  it("refuses table mutation through a dynamic optional method call", async () => {
    const code = `
      function dec(s) { return s + "!"; }
      var A = [dec, function (s) { return s + "?"; }];
      A.reverse?.();
      var out = A[0]("x");
    `;
    const output = normalize(await deobfuscateAsync(code, SANDBOX));

    expect(output).toContain("A[0](");
    expect(execute(`${output}\nout`)).toEqual(execute(`${code}\nout`));
  });

  it("refuses inherited Object method names in object projections", () => {
    const code = 'var out = Object.constructor("x").length; console.log(out);';
    const output = deobfuscate(code);

    expect(output).toContain("Object.constructor");
  });

  it("refuses global decoder folds under computed builtin writes", () => {
    const code =
      'var k = "fromCharCode"; String[k] = function () { return "X"; }; console.log(String.fromCharCode(65));';
    const output = deobfuscate(code);

    expect(output).toContain("String.fromCharCode(65)");
  });

  it("refuses sandbox decoder candidates under computed builtin writes", async () => {
    for (const code of [
      `
        function dec() { return String.fromCharCode(65); }
        var k = "fromCharCode";
        String[k] = function () { return "X"; };
        var out = dec();
      `,
      `
        function dec() { return String.fromCharCode(65); }
        var k = "String";
        Object.defineProperty(globalThis, k, {
          value: { fromCharCode: function () { return "X"; } },
        });
        var out = dec();
      `,
      `
        function dec() { return String.fromCharCode(65); }
        var k = "String";
        Reflect.set(globalThis, k, {
          fromCharCode: function () { return "X"; },
        });
        var out = dec();
      `,
    ]) {
      const output = normalize(await deobfuscateAsync(code, SANDBOX));

      expect(output).toContain("var out = dec();");
      expect(execute(`${output}; out`)).toEqual(execute(`${code}; out`));
    }
  });

  it("does not fold through short-circuited logical assignment RHS", () => {
    for (const code of [
      "var out = (function () { var obj = { x: 1 }; var a = 0; obj.x ||= (a = 2); return a; })(); out;",
      "var out = (function () { var obj = { x: 0 }; var a = 0; obj.x &&= (a = 2); return a; })(); out;",
      "var out = (function () { var obj = { x: 1 }; var a = 0; obj.x ??= (a = 2); return a; })(); out;",
      "var out = (function () { var obj = { x: 1 }; var a = 0; obj.x || (a = 2); return a; })(); out;",
      "var out = (function () { var a = 0; var { x = (a = 2) } = { x: 1 }; return a; })(); out;",
      "var out = (function () { var a = 0; var [x = (a = 2)] = [1]; return a; })(); out;",
      "var out = (function () { var a = 0; var o = {}; o?.[(a = 2)]; return a; })(); out;",
      "var out = (function () { var a = 0; var f = null; f?.((a = 2)); return a; })(); out;",
      "var out = (function () { var a = 0; for (var i = 0; i < 0; i++) a = 2; return a; })(); out;",
      "var out = (function () { var a = 0; switch (1) { case 2: a = 2; break; } return a; })(); out;",
      "var out = (function () { var a = 0; try { throw 1; a = 2; } catch (e) {} return a; })(); out;",
    ]) {
      const output = deobfuscate(code);

      expect(output).not.toContain("return 2");
      expect(execute(output)).toEqual(execute(code));
    }
  });

  it("refuses builtin static folds under aliased computed writes", () => {
    const cases = [
      [
        'const O = globalThis.Object; var k = "keys"; O[k] = function () { return []; }; console.log(Object.keys({ a: 1 }).length);',
        "Object.keys",
      ],
      [
        'const M = globalThis.Math; var k = "max"; M[k] = function () { return 9; }; console.log(Math.max(1, 2));',
        "Math.max",
      ],
      [
        'const J = globalThis.JSON; var k = "parse"; J[k] = function () { return 1; }; console.log(JSON.parse("2"));',
        "JSON.parse",
      ],
      [
        'const P = globalThis.String.prototype; var k = "split"; P[k] = function () { return []; }; console.log("a,b".split(",")[0]);',
        ".split(",
      ],
      [
        'function getFlag() { return true; } var S = getFlag() ? String : Number; var k = "fromCharCode"; S[k] = function () { return "X"; }; console.log(String.fromCharCode(65));',
        "String.fromCharCode",
      ],
      [
        'var h = { S: String }; var k = "fromCharCode"; h.S[k] = function () { return "X"; }; console.log(String.fromCharCode(65));',
        "String.fromCharCode",
      ],
    ] as const;

    for (const [code, marker] of cases) {
      const output = deobfuscate(code);

      expect(output).toContain(marker);
      expect(execute(output)).toEqual(execute(code));
    }
  });

  it("does not resolve non-writable globals as functions or tables", async () => {
    const functionCase = `
      var NaN = function (s) {
        var r = "";
        for (var i = 0; i < s.length; i++) r += s[i];
        return r + "!";
      };
      var out = NaN("a");
    `;
    const functionOutput = normalize(
      await deobfuscateAsync(functionCase, SANDBOX)
    );

    expect(functionOutput).toContain('NaN("a")');
    expect(execute(functionOutput)).toEqual(execute(functionCase));

    const tableCase = `
      var undefined = {
        a: function (s) {
          var r = "";
          for (var i = 0; i < s.length; i++) r += s[i];
          return r + "!";
        },
      };
      var out = undefined.a("a");
    `;
    const tableOutput = normalize(await deobfuscateAsync(tableCase, SANDBOX));

    expect(tableOutput).toContain('undefined.a("a")');
    expect(execute(tableOutput)).toEqual(execute(tableCase));

    const dependencyCase = `
      var NaN = 1;
      function dec() { return NaN; }
      var out = dec();
    `;
    const dependencyOutput = normalize(
      await deobfuscateAsync(dependencyCase, SANDBOX)
    );

    expect(dependencyOutput).not.toContain("var out = 1");
    expect(execute(dependencyOutput)).toEqual(execute(dependencyCase));
  });

  it("refuses closed-expression array projections under defined species", () => {
    const code =
      'var C = function () { throw new Error("boom"); }; Object.defineProperty(Array, Symbol.species, { value: C }); var out = [1].concat([2])[0]; out;';
    const output = deobfuscate(code);

    expect(output).toContain(".concat(");
    expect(execute(output)).toEqual(execute(code));
  });

  it("refuses array species writes to the Array constructor", () => {
    const code =
      'var C = function () { throw new Error("boom"); }; Array[Symbol.species] = C; console.log([1].concat([2])[0]);';
    const output = deobfuscate(code);

    expect(output).toContain(".concat(");
  });
});
