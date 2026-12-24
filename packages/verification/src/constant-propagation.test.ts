import { deobfuscate } from "cj";
import { describe, expect, it } from "vitest";

import { normalize, run, runOutcome } from "./fixture-execution.js";

function transform(code: string) {
  return normalize(deobfuscate(code));
}

const PEELED = "KT0kPwUoNBUePTg=tqg5&WsW";

describe("local constant propagation", () => {
  it("folds a self-referential initializer chain", () => {
    const code = `var a = (a = (a = "KT0kPwUoNBUePTg=tqg5&WsWjaBE4aNM").slice(0, a.length - 4)).slice(0, a.length - 4); a;`;

    expect(transform(code)).toBe(`var a = "${PEELED}"; "${PEELED}";`);
    expect(run(deobfuscate(code))).toBe(PEELED);
  });

  it("propagates values across straight-line assignments", () => {
    const output = transform(`
      var a = "KT0kPwUoNBUePTg=tqg5&WsWjaBE4aNM";
      a = a.slice(0, a.length - 4);
      a = a.slice(0, a.length - 4);
      a;
    `);

    expect(output).toContain(`a = "KT0kPwUoNBUePTg=tqg5&WsWjaBE";`);
    expect(output).toContain(`a = "${PEELED}";`);
    expect(output).toContain(`"${PEELED}";`);
  });

  it("folds length, index and pure string methods", () => {
    const output = transform(`
      var a = "abcd";
      var length = a.length;
      var second = a[1];
      var upper = a.toUpperCase();
      var part = a.slice(1, 3);
      [length, second, upper, part];
    `);

    expect(output).toContain("var length = 4;");
    expect(output).toContain('var second = "b";');
    expect(output).toContain('var upper = "ABCD";');
    expect(output).toContain('var part = "bc";');
  });

  it("propagates through arithmetic and compound assignments", () => {
    const output = transform(`
      var a = 1;
      a += 2;
      a *= 3;
      var b = a + 1;
      b;
    `);

    expect(output).toContain("var b = 10;");
    expect(
      run(deobfuscate("var a = 1; a += 2; a *= 3; var b = a + 1; b;"))
    ).toBe(10);
  });

  it("keeps postfix update semantics", () => {
    const output = transform(
      "var n = 1; var old = n++; var next = n; [old, next];"
    );

    expect(output).toContain("var old = n++;");
    expect(output).toContain("var next = 2;");
    expect(
      run(deobfuscate("var n = 1; var old = n++; var next = n; [old, next];"))
    ).toEqual([1, 2]);
  });

  it("does not propagate through an unknown call into a captured binding", () => {
    const code = `
      function outer() {
        var a = "abcd";
        function mutate() { a = "zz"; }
        mutate();
        return a;
      }
      outer();
    `;

    expect(transform(code)).toContain("return a;");
    expect(run(deobfuscate(code))).toBe("zz");
  });

  it("does not propagate across a branch that may change the value", () => {
    const code = "var a = 'abcd'; if (cond) a = 'xy'; var b = a; b;";

    expect(transform(code)).toContain("var b = a;");
  });

  it("propagates through a statically taken branch", () => {
    const code = "var a = 'abcd'; if (true) a = a.slice(0, 2); var b = a; b;";

    expect(transform(code)).toContain('var b = "ab";');
    expect(run(deobfuscate(code))).toBe("ab");
  });

  it("does not fold loop-carried values", () => {
    const code = `
      var a = "abcdef";
      for (var i = 0; i < 2; i++) a = a.slice(0, -1);
      var b = a;
      b;
    `;

    const output = transform(code);

    expect(output).toContain("a.slice(0, -1)");
    expect(output).toContain("var b = a;");
    expect(run(deobfuscate(code))).toBe("abcd");
  });

  it("does not fold assignments inside let/const initializers (TDZ)", () => {
    const code = "let a = (a = 1, 2); a;";

    expect(transform(code)).toContain("a = 1");
    expect(() => run(deobfuscate(code))).toThrow(/before initialization/);
  });

  it("does not fold tainted string prototype methods", () => {
    const code = `
      String.prototype.slice = function () { return "x"; };
      var a = "abcd";
      var b = a.slice(0, 2);
      b;
    `;

    expect(transform(code)).toContain("slice(0, 2)");
    expect(run(deobfuscate(code))).toBe("x");
  });

  it("does not fold string prototype methods overridden through a computed key", () => {
    const code = `
      var key = "slice";
      String.prototype[key] = function () { return "X"; };
      var a = "abcd";
      var b = a.slice(0, 2);
      b;
    `;

    expect(transform(code)).toContain(".slice");
    expect(run(deobfuscate(code))).toBe("X");
    expect(run(deobfuscate(code))).toBe(run(code));
  });

  it("does not fold string prototype methods replaced via defineProperty with a computed key", () => {
    const code = `
      var key = "slice";
      Object.defineProperty(String.prototype, key, {
        value: function () { return "Y"; },
      });
      var a = "abcd";
      var b = a.slice(0, 2);
      b;
    `;

    expect(transform(code)).toContain(".slice");
    expect(run(deobfuscate(code))).toBe("Y");
    expect(run(deobfuscate(code))).toBe(run(code));
  });

  it("skips functions with direct eval", () => {
    const code = "var a = 'abcd'; eval('a = 1'); var b = a.slice(0, 2); b;";

    expect(transform(code)).toContain("a.slice(0, 2)");
  });

  it("skips functions that alias arguments", () => {
    const code = `
      function f(a) {
        a = "x";
        arguments[0] = "y";
        return a;
      }
      f("z");
    `;

    expect(transform(code)).toContain("return a;");
    expect(run(deobfuscate(code))).toBe("y");
  });

  it("respects lexical shadowing", () => {
    const code = `
      var a = "outer";
      function f() { var a = "inner"; return a; }
      [f(), a];
    `;

    expect(transform(code)).toContain('return "inner";');
    expect(run(deobfuscate(code))).toEqual(["inner", "outer"]);
  });

  it("keeps null as null", () => {
    const code = "var a = null; var b = a; b;";

    expect(transform(code)).toContain("var b = null;");
    expect(run(deobfuscate(code))).toBeNull();
  });

  it("does not commit writes from an optional-chain short circuit", () => {
    const objectCase = "var o = null; var x = 0; o?.[x = 1]; x;";
    const callCase = "var x = 0; null?.f(x = 1); x;";

    expect(transform(objectCase)).toContain("var x = 0;");
    expect(transform(objectCase).endsWith("0;")).toBe(true);
    expect(transform(callCase).endsWith("0;")).toBe(true);
    expect(run(deobfuscate(objectCase))).toBe(0);
    expect(run(deobfuscate(callCase))).toBe(0);
  });

  it("still evaluates arguments of a non-optional call", () => {
    const code = "var o = { missing() {} }; var x = 0; o.missing(x = 1); x;";

    expect(transform(code)).toContain("o.missing(x = 1);");
    expect(transform(code).endsWith("1;")).toBe(true);
    expect(run(deobfuscate(code))).toBe(1);
  });

  it("syncs branch-pruned environments out of initializers", () => {
    const code = "var x = 0; var a = (cond ? (x = 1) : (x = 2), 3); x;";

    expect(transform(code).endsWith("x;")).toBe(true);
  });

  it("does not propagate past class definition effects", () => {
    const code = "var x = 0; class C { static { x = 1; } } x;";

    expect(transform(code).endsWith("x;")).toBe(true);
    expect(run(deobfuscate(code))).toBe(1);
  });

  it("does not fold prototype methods installed with __defineGetter__", () => {
    const literal = `
      String.prototype.__defineGetter__("slice", function () {
        return function () { return "L"; };
      });
      var a = "abcd";
      var b = a.slice(0, 2);
      b;
    `;

    const computed = `
      var key = "slice";
      String.prototype.__defineGetter__(key, function () {
        return function () { return "C"; };
      });
      var a = "abcd";
      var b = a.slice(0, 2);
      b;
    `;

    expect(transform(literal)).toContain(".slice");
    expect(run(deobfuscate(literal))).toBe("L");
    expect(run(deobfuscate(literal))).toBe(run(literal));

    expect(transform(computed)).toContain(".slice");
    expect(run(deobfuscate(computed))).toBe("C");
    expect(run(deobfuscate(computed))).toBe(run(computed));
  });

  it("does not fold prototype methods copied with Object.assign/defineProperties/setPrototypeOf", () => {
    const snippets = [
      `Object.assign(String.prototype, { slice: function () { return "A"; } });`,
      `Object.defineProperties(String.prototype, {
        slice: { value: function () { return "D"; } },
      });`,
      `Object.setPrototypeOf(String.prototype, { slice: function () { return "P"; } });`,
    ];

    for (const setup of snippets) {
      const code = `${setup} var a = "abcd"; var b = a.slice(0, 2); b;`;

      expect(transform(code)).toContain(".slice");
      expect(run(deobfuscate(code))).toBe(run(code));
    }
  });

  it("still folds own string properties under a wildcard prototype taint", () => {
    const code = `
      var key = "slice";
      String.prototype[key] = function () { return "X"; };
      var a = "abcd";
      var length = a.length;
      var second = a[1];
      [length, second];
    `;

    const output = transform(code);

    expect(output).toContain("var length = 4;");
    expect(output).toContain('var second = "b";');
    expect(run(deobfuscate(code))).toEqual([4, "b"]);
  });

  it("does not delete throwing BigInt/Number coercions in comma expressions", () => {
    const binary = "var a = (1n + 1, 2); a;";
    const unary = "var a = (+1n, 2); a;";

    expect(transform(binary)).toContain("1n + 1");
    expect(transform(unary)).toContain("+1n");
    expect(runOutcome(deobfuscate(binary))).toEqual(runOutcome(binary));
    expect(runOutcome(deobfuscate(unary))).toEqual(runOutcome(unary));
    expect(runOutcome(deobfuscate(binary)).ok).toBe(false);
  });

  it("does not delete throwing calls and member reads in comma expressions", () => {
    const nullRead = "var a = (null.x, 2); a;";
    const knownBadRepeat = 'var a = ("abc".repeat(-1), 2); a;';

    const unknownArg = `
      function f(n) { var a = ("abc".repeat(n), 2); return a; }
      f(Symbol());
    `;

    expect(transform(nullRead)).toContain("null.x");
    expect(transform(knownBadRepeat)).toContain("repeat(-1)");
    expect(transform(unknownArg)).toContain("repeat(n)");
    expect(runOutcome(deobfuscate(nullRead))).toEqual(runOutcome(nullRead));
    expect(runOutcome(deobfuscate(knownBadRepeat))).toEqual(
      runOutcome(knownBadRepeat)
    );
    expect(runOutcome(deobfuscate(unknownArg))).toEqual(runOutcome(unknownArg));
  });

  it("does not delete getter reads on primitives in comma expressions", () => {
    const code = `
      String.prototype.__defineGetter__("foo", function () { hit = 1; return 7; });
      var hit = 0;
      var x = (("ab").foo, 5);
      [x, hit];
    `;

    expect(transform(code)).toContain("foo");
    expect(run(deobfuscate(code))).toEqual([5, 1]);
    expect(run(deobfuscate(code))).toEqual(run(code));
  });

  it("does not delete throwing values nested in array/object literals or spreads", () => {
    const code = `
      var a = ([1n + 1], 2);
      var b = ({ x: 1n + 1 }, 3);
      var c = ([...unknownIterable], 4);
      [a, b, c];
    `;

    const output = transform(code);

    expect(output).toContain("1n + 1");
    expect(output).toContain("...unknownIterable");
    expect(runOutcome(deobfuscate(code))).toEqual(runOutcome(code));
    expect(runOutcome(deobfuscate(code)).ok).toBe(false);
  });

  it("does not fold methods written through a String.prototype alias", () => {
    const snippets = [
      `var p = String.prototype; p.slice = function () { return "V"; };`,
      `var p = String["prototype"]; p.slice = function () { return "L"; };`,
      `const { prototype: p } = String; p.slice = function () { return "D"; };`,
      `const { ["prototype"]: p } = String; p.slice = function () { return "C"; };`,
      `var p; p = String.prototype; p.slice = function () { return "E"; };`,
      `var p; ({ prototype: p } = String); p.slice = function () { return "W"; };`,
      `var p = (0, String.prototype); p.slice = function () { return "S"; };`,
      `var p = String.prototype, r = p; r.slice = function () { return "T"; };`,
      `var q = ("ab").__proto__; q.slice = function () { return "O"; };`,
      `var p = String.prototype; var k = "slice"; p[k] = function () { return "K"; };`,
    ];

    for (const setup of snippets) {
      const code = `${setup} var a = "abcd"; var b = a.slice(0, 2); b;`;

      expect(transform(code)).toContain(".slice");
      expect(run(deobfuscate(code))).toBe(run(code));
    }
  });

  it("does not fold methods installed via defineProperty on a prototype alias", () => {
    const code = `
      var p = String.prototype;
      var key = "slice";
      Object.defineProperty(p, key, { value: function () { return "Z"; } });
      var a = "abcd";
      var b = a.slice(0, 2);
      b;
    `;

    expect(transform(code)).toContain(".slice");
    expect(run(deobfuscate(code))).toBe("Z");
    expect(run(deobfuscate(code))).toBe(run(code));
  });

  it("does not fold methods written through a __proto__ member chain", () => {
    const concrete = `("ab").__proto__.slice = function () { return "Q"; }; var a = "abcd"; var b = a.slice(0, 2); b;`;
    const chain = `String.prototype.__proto__.slice = function () { return "R"; }; var a = "abcd"; var b = a.slice(0, 2); b;`;

    expect(transform(concrete)).toContain(".slice");
    expect(run(deobfuscate(concrete))).toBe("Q");
    expect(run(deobfuscate(concrete))).toBe(run(concrete));

    expect(transform(chain)).toContain(".slice");
    expect(run(deobfuscate(chain))).toBe(run(chain));
  });

  it("does not fold after Object.setPrototypeOf on a prototype alias", () => {
    const code = `
      var methods = {};
      var hit = 0;
      Object.defineProperty(methods, "foo", { get: function () { hit = 1; return 7; } });
      var p = String.prototype;
      Object.setPrototypeOf(p, methods);
      var x = (("ab").foo, 5);
      [x, hit];
    `;

    expect(transform(code)).toContain(".foo");
    expect(run(deobfuscate(code))).toEqual([5, 1]);
    expect(run(deobfuscate(code))).toEqual(run(code));
  });

  it("keeps negative bigint literals parseable on the left of exponentiation", () => {
    const code = "var x = (-1n) ** y; x;";
    const output = deobfuscate(code);

    expect(output).toContain("(-1n) ** y");
    // 两侧都应因未声明的 `y` 抛 ReferenceError；关键是输出仍可解析。
    expect(runOutcome(output)).toEqual(runOutcome(code));
    expect(runOutcome(output).ok).toBe(false);
  });

  it("folds fully constant negative bigint exponentiation", () => {
    expect(run(deobfuscate("var x = (-2n) ** 3n; x;"))).toBe(-8n);
  });

  it("does not fold methods laundered through parameters, holders or constructor aliases", () => {
    const cases = [
      {
        setup: `function f(p) { p.slice = function () { return "I"; }; } f(String.prototype);`,
        expected: "I",
      },
      {
        setup: `var h = { p: String.prototype }; h.p.slice = function () { return "H"; };`,
        expected: "H",
      },
      {
        setup: `var S = String; var p = S.prototype; p.slice = function () { return "C"; };`,
        expected: "C",
      },
    ];

    for (const { setup, expected } of cases) {
      const code = `${setup} var a = "abcd"; var b = a.slice(0, 2); b;`;

      expect(transform(code)).toContain(".slice");
      expect(run(deobfuscate(code))).toBe(expected);
      expect(run(deobfuscate(code))).toBe(run(code));
    }
  });

  it("does not fold computed-key prototype writes laundered through indirect targets", () => {
    const cases = [
      {
        // 参数携带计算键写入：只有调用实参是原型对象时才应触发通配污染。
        setup: `var k = "slice";
          function f(p) { p[k] = function () { return "P"; }; }
          f(String.prototype);`,
        expected: "P",
      },
      {
        setup: `var k = "slice";
          function f(p) { p[k] = function () { return "H"; }; }
          var h = { p: String.prototype };
          f(h.p);`,
        expected: "H",
      },
      {
        setup: `var k = "slice";
          function f(p) { p[k] = function () { return "A"; }; }
          var h = [String.prototype];
          f(h[0]);`,
        expected: "A",
      },
      {
        setup: `var S = String;
          var k = "slice";
          function f(p) { p[k] = function () { return "C"; }; }
          f(S.prototype);`,
        expected: "C",
      },
      {
        // Object.getPrototypeOf(String.prototype) 是 Object.prototype；写入不会改变
        // 字符串方法，但静态上无法把它和字符串原型区分开，必须保守停止折叠。
        setup: `var k = "slice";
          function f(p) { p[k] = function () { return "G"; }; }
          f(Object.getPrototypeOf(String.prototype));`,
        expected: "ab",
      },
      {
        setup: `var k = "slice";
          (function (p) { p[k] = function () { return "I"; }; })(String.prototype);`,
        expected: "I",
      },
      {
        setup: `var S = String;
          var p = S.prototype;
          var k = "slice";
          p[k] = function () { return "T"; };`,
        expected: "T",
      },
      {
        setup: `var h = { p: String.prototype };
          var k = "slice";
          h.p[k] = function () { return "O"; };`,
        expected: "O",
      },
      {
        setup: `var p = Object.getPrototypeOf(String.prototype);
          var k = "slice";
          p[k] = function () { return "D"; };`,
        expected: "ab",
      },
    ];

    for (const { setup, expected } of cases) {
      const code = `${setup} var a = "abcd"; var b = a.slice(0, 2); b;`;

      expect(transform(code)).toContain(".slice");
      expect(run(deobfuscate(code))).toBe(expected);
      expect(run(deobfuscate(code))).toBe(run(code));
    }
  });

  it("keeps folding when computed writes target an ordinary array parameter", () => {
    const code = `
      function set(arr, k, v) { arr[k] = v; }
      set([], 0, 1);
      var a = "abcd";
      var b = a.slice(0, 2);
      b;
    `;

    expect(transform(code)).toContain('var b = "ab";');
    expect(run(deobfuscate(code))).toBe("ab");
    expect(run(deobfuscate(code))).toBe(run(code));
  });

  it("does not fold prototype writes laundered through returns, destructuring or derived prototypes", () => {
    const cases = [
      {
        // defineProperty 通过参数到达原型：调用实参是原型对象。
        setup: `var k = "slice";
          function f(p, key) {
            Object.defineProperty(p, key, { value: function () { return "DP"; } });
          }
          f(String.prototype, k);`,
        expected: "DP",
      },
      {
        // 零参数本地函数返回原型对象。
        setup: `var k = "slice";
          function get() { return String.prototype; }
          var p = get();
          p[k] = function () { return "RV"; };`,
        expected: "RV",
      },
      {
        // 工厂内部先取别名再返回，返回值在其自身作用域内解析。
        setup: `var k = "slice";
          function get() { var inner = String.prototype; return inner; }
          var p = get();
          p[k] = function () { return "FA"; };`,
        expected: "FA",
      },
      {
        // 字符串原始值的原型就是 String.prototype。
        setup: `var k = "slice";
          var p = Object.getPrototypeOf("x");
          p[k] = function () { return "SP"; };`,
        expected: "SP",
      },
      {
        // 递归对象持有者。
        setup: `var k = "slice";
          var h = { a: { p: String.prototype } };
          function f(p) { p[k] = function () { return "NH"; }; }
          f(h.a.p);`,
        expected: "NH",
      },
      {
        // 对象字面量解构。
        setup: `var k = "slice";
          var { p } = { p: String.prototype };
          p[k] = function () { return "DO"; };`,
        expected: "DO",
      },
      {
        // 数组字面量解构。
        setup: `var k = "slice";
          var [p] = [String.prototype];
          p[k] = function () { return "DA"; };`,
        expected: "DA",
      },
      {
        // 成员调用：不解析被调成员，只检查调用实参。
        setup: `var k = "slice";
          var o = { f: function (p) { p[k] = function () { return "MC"; }; } };
          o.f(String.prototype);`,
        expected: "MC",
      },
      {
        // 先声明后赋值的函数绑定。
        setup: `var k = "slice";
          var f;
          f = function (p) { p[k] = function () { return "AF"; }; };
          f(String.prototype);`,
        expected: "AF",
      },
      {
        // Reflect.getPrototypeOf(String.prototype) 是 Object.prototype，运行时不影响
        // 字符串方法；静态上同样保守停止折叠。
        setup: `var k = "slice";
          var p = Reflect.getPrototypeOf(String.prototype);
          p[k] = function () { return "RF"; };`,
        expected: "ab",
      },
      {
        // 原始值的 constructor.prototype 派生。
        setup: `var k = "slice";
          var p = ("x").constructor.prototype;
          p[k] = function () { return "CP"; };`,
        expected: "CP",
      },
      {
        // 原型链上的 constructor.prototype 派生。
        setup: `var k = "slice";
          var p = String.prototype.constructor.prototype;
          p[k] = function () { return "PP"; };`,
        expected: "PP",
      },
      {
        // 先声明后赋值的零参数工厂。
        setup: `var k = "slice";
          var f;
          f = function () { return String.prototype; };
          var p = f();
          p[k] = function () { return "CF"; };`,
        expected: "CF",
      },
      {
        // 两级包装函数。
        setup: `var k = "slice";
          function f(p) { p[k] = function () { return "W"; }; }
          function g(q) { f(q); }
          g(String.prototype);`,
        expected: "W",
      },
    ];

    for (const { setup, expected } of cases) {
      const code = `${setup} var a = "abcd"; var b = a.slice(0, 2); b;`;

      expect(transform(code)).toContain(".slice");
      expect(run(deobfuscate(code))).toBe(expected);
      expect(run(deobfuscate(code))).toBe(run(code));
    }
  });

  it("keeps folding for unrelated defineProperty and plain object setters", () => {
    const cases = [
      `Object.defineProperty({}, "slice", { value: function () { return "N"; } });`,
      `var obj = {}; Object.defineProperty(obj, "slice", { value: function () { return "N"; } });`,
      `function set(o, k, v) { o[k] = v; } set({}, "slice", function () { return "N"; });`,
    ];

    for (const setup of cases) {
      const code = `${setup} var a = "abcd"; var b = a.slice(0, 2); b;`;

      expect(transform(code)).toContain('var b = "ab";');
      expect(run(deobfuscate(code))).toBe("ab");
      expect(run(deobfuscate(code))).toBe(run(code));
    }
  });

  it("does not propagate program-scope undefined / NaN / Infinity variables", () => {
    for (const name of ["undefined", "NaN", "Infinity"]) {
      const code = `var ${name} = "x"; [${name}].join("");`;
      const output = normalize(deobfuscate(code, { hybridFold: false }));

      expect(output).toContain(`[${name}].join("")`);
      expect(runOutcome(deobfuscate(code))).toEqual(runOutcome(code));
    }
  });

  it("still propagates function-local undefined variables", () => {
    const code =
      'function f() { var undefined = "x"; return [undefined].join(""); } f();';
    const output = normalize(deobfuscate(code, { hybridFold: false }));

    expect(output).toContain('return ["x"].join("");');
    expect(run(deobfuscate(code))).toBe("x");
  });

  it("does not propagate program-scope bindings when dynamic code may write them", () => {
    const code =
      'let x = "abc"; globalThis[String.fromCharCode(101, 118, 97, 108)]("x=\'z\'"); x.split("").reverse().join("");';
    const output = normalize(deobfuscate(code, { hybridFold: false }));

    expect(output).toContain("x.split(");
    expect(runOutcome(deobfuscate(code))).toEqual(runOutcome(code));
  });

  it("does not delete coercing expressions on unknown values in comma expressions", () => {
    const cases = [
      {
        marker: "x + 1",
        code: "function f(x) { return (x + 1, 2); } var hits = 0; var obj = { valueOf: function () { hits++; return 1; } }; var out = f(obj); [out, hits];",
      },
      {
        marker: "${x}",
        code: "function f(x) { return (`${x}`, 3); } var hits = 0; var obj = { toString: function () { hits++; return 'z'; } }; var out = f(obj); [out, hits];",
      },
      {
        marker: "[x]",
        code: "function f(x) { return ({ [x]: 1 }, 4); } var hits = 0; var obj = { toString: function () { hits++; return 'k'; } }; var out = f(obj); [out, hits];",
      },
      {
        marker: "+x",
        code: "function f(x) { return (+x, 5); } var hits = 0; var obj = { valueOf: function () { hits++; return 2; } }; var out = f(obj); [out, hits];",
      },
    ];

    for (const { marker, code } of cases) {
      const output = normalize(deobfuscate(code, { hybridFold: false }));

      expect(output).toContain(marker);
      expect(runOutcome(output)).toEqual(runOutcome(code));
    }
  });

  it("handles array literal holes during evaluation", () => {
    const code = "var a = [,,1]; var b = a.length; [b, a[2]];";
    const output = normalize(deobfuscate(code, { hybridFold: false }));

    expect(runOutcome(output)).toEqual(runOutcome(code));
    expect(runOutcome(output).value).toEqual([3, 1]);
  });

  it("does not propagate destructuring defaults that are not evaluated", () => {
    const cases = [
      "function f() { var x = 0; var [a = (x = 1)] = [5]; return x; } f();",
      "function f() { var x = 0; var o = {}; ({ a: o.y = (x = 1) } = { a: 5 }); return x; } f();",
    ];

    for (const code of cases) {
      const output = normalize(deobfuscate(code, { hybridFold: false }));

      expect(output).toContain("return x;");
      expect(runOutcome(output)).toEqual(runOutcome(code));
      expect(runOutcome(output).value).toBe(0);
    }
  });

  it("tracks destructuring computed-key side effects conservatively", () => {
    const declaration =
      'function f() { var x = 0; var { [x = 1]: a } = { "1": 5 }; return [x, a]; } f();';
    const assignment =
      'function f() { var x = 0; var o = {}; ({ [x = 1]: o.y } = { "1": 5 }); return [x, o.y]; } f();';

    for (const [code, expected] of [
      [declaration, [1, 5]],
      [assignment, [1, 5]],
    ] as const) {
      const output = normalize(deobfuscate(code, { hybridFold: false }));

      expect(runOutcome(output)).toEqual(runOutcome(code));
      expect(runOutcome(output).value).toEqual(expected);
    }

    const computedOutput = normalize(
      deobfuscate(declaration, { hybridFold: false })
    );

    expect(computedOutput).toContain("[x, a]");
  });

  it("does not propagate assignments to program-scope undefined / NaN / Infinity", () => {
    for (const name of ["undefined", "NaN", "Infinity"]) {
      const code = `var ${name} = "x"; ${name} = "y"; [${name}].join("");`;
      const output = normalize(deobfuscate(code, { hybridFold: false }));

      expect(output).toContain(`[${name}].join("")`);
      expect(runOutcome(output)).toEqual(runOutcome(code));
    }
  });

  it("does not fold destructuring defaults from pre-destructuring values", () => {
    const cases = [
      'var a = "old"; var arr = ["new"]; var b; [a, b = a] = arr; b;',
      'var a = "old"; var arr = ["new"]; var [a, b = a] = arr; b;',
    ];

    for (const code of cases) {
      const output = normalize(deobfuscate(code, { hybridFold: false }));

      expect(output).toContain("b = a");
      expect(runOutcome(output)).toEqual(runOutcome(code));
      expect(runOutcome(output).value).toBe("new");
    }
  });

  it("does not fold destructuring computed keys from pre-destructuring values", () => {
    const code =
      'var k = "a"; var o = {}; var src = { x: "b", b: 1 }; ({ x: k, [k]: o.v } = src); [k, o.v];';
    const output = normalize(deobfuscate(code, { hybridFold: false }));

    expect(output).toContain("[k]");
    expect(runOutcome(output)).toEqual(runOutcome(code));
    expect(runOutcome(output).value).toEqual(["b", 1]);
  });

  it("does not propagate program-scope assignments after dynamic code may write them", () => {
    const code =
      'let x = "abc"; x = "def"; globalThis[String.fromCharCode(101, 118, 97, 108)]("x=\'z\'"); x.split("").reverse().join("");';
    const output = normalize(deobfuscate(code, { hybridFold: false }));

    expect(output).toContain(".split(");
    expect(runOutcome(output)).toEqual(runOutcome(code));
  });

  it("does not fold local string methods when dynamic code may rewrite prototypes", () => {
    const dynamic = `function f() {
      var a = "abcd";
      Function("String.prototype.slice = function(){return 'X'}")();
      return a.slice(0, 2);
    } f();`;
    const output = normalize(deobfuscate(dynamic, { hybridFold: false }));

    expect(output).toContain(".slice");
    expect(output).not.toContain('return "ab";');
    expect(runOutcome(output)).toEqual(runOutcome(dynamic));

    const plain = `function f() { var a = "abcd"; return a.slice(0, 2); } f();`;

    expect(normalize(deobfuscate(plain, { hybridFold: false }))).toContain(
      'return "ab";'
    );
  });

  it("does not fold aggregate coercions when dynamic code may rewrite prototypes", () => {
    const dynamic = `Function("Array.prototype.toString = function(){return 'X'}")(); var value = [1] + ""; value;`;
    const output = normalize(deobfuscate(dynamic));

    expect(output).toContain('[1] + ""');
    expect(output).not.toContain('var value = "1";');
    expect(runOutcome(output)).toEqual(runOutcome(dynamic));

    const plain = `var value = [1] + ""; value;`;

    expect(normalize(deobfuscate(plain))).toContain('var value = "1";');
  });

  it("does not fold this reads before super() in derived constructors", () => {
    const code =
      "class B {} class C extends B { constructor() { (this, 1); super(); return 2; } } new C();";
    const output = normalize(deobfuscate(code, { hybridFold: false }));

    expect(output).toContain("this");
    expect(runOutcome(output)).toEqual(runOutcome(code));
    expect(runOutcome(output).ok).toBe(false);

    const plain = "function f() { return (this, 1); } f();";

    expect(normalize(deobfuscate(plain, { hybridFold: false }))).toContain(
      "return 1;"
    );
  });

  it("does not fold captured bindings after compound assignment coercion may run user code", () => {
    const rightUnknown = `function f() {
      var a = "abc";
      function mutate() { a = "zz"; }
      var y = { valueOf: function () { mutate(); return 2; } };
      var x = 1;
      x += y;
      return a.slice(0, 2);
    } f();`;
    const leftUnknown = `function f() {
      var a = "abc";
      function mutate() { a = "zz"; }
      var x = { valueOf: function () { mutate(); return 2; } };
      x += "1";
      return a.slice(0, 2);
    } f();`;

    for (const code of [rightUnknown, leftUnknown]) {
      const output = normalize(deobfuscate(code, { hybridFold: false }));

      expect(output).toContain("a.slice(0, 2)");
      expect(runOutcome(output)).toEqual(runOutcome(code));
      expect(runOutcome(output).value).toBe("zz");
    }
  });

  it("does not fold captured bindings after assigning an undeclared global", () => {
    const code = `function f() {
      Object.defineProperty(globalThis, "cjSetterTarget", {
        set: function () { a = "zz"; },
      });
      var a = "abc";
      cjSetterTarget = 1;
      return a.slice(0, 2);
    } f();`;
    const output = normalize(deobfuscate(code, { hybridFold: false }));

    expect(output).toContain("a.slice(0, 2)");
    expect(runOutcome(output)).toEqual(runOutcome(code));
    expect(runOutcome(output).value).toBe("zz");
  });

  it("evaluates destructuring declaration defaults and computed keys in source order", () => {
    const code = `function f() {
      var x = "a";
      var { p = (x = "b"), [x]: q } = { b: 2 };
      return [x, p, q];
    } f();`;
    const output = normalize(deobfuscate(code, { hybridFold: false }));

    expect(output).toContain("[x]: q");
    expect(output).not.toContain("a: q");
    expect(runOutcome(output)).toEqual(runOutcome(code));
    expect(runOutcome(output).value).toEqual(["b", "b", 2]);
  });

  it("evaluates nested destructuring defaults after the outer default", () => {
    const cases = [
      `function f() {
        var x = "old";
        var { a: [b = x] = (x = "new", []) } = { a: undefined };
        return [x, b];
      } f();`,
      `function f() {
        var x = "old";
        var out;
        ({ a: [out = x] = (x = "new", []) } = { a: undefined });
        return [x, out];
      } f();`,
      `function f() {
        var x = "old";
        var out;
        for ({ a: [out = x] = (x = "new", []) } of [{ a: undefined }]) {}
        return [x, out];
      } f();`,
      `function f() {
        var x = "old";
        try { throw { a: undefined }; }
        catch ({ a: [out = x] = (x = "new", []) }) { return [x, out]; }
      } f();`,
    ];

    for (const code of cases) {
      const output = normalize(deobfuscate(code, { hybridFold: false }));

      expect(output).toContain("= x");
      expect(runOutcome(output)).toEqual(runOutcome(code));
      expect(runOutcome(output).value).toEqual(["new", "new"]);
    }
  });

  it("does not fold skipped loop or catch destructuring defaults", () => {
    const cases = [
      `function f() {
        var x = 0;
        for ({ a: y = (x = 1) } of [{ a: 5 }]) {}
        return x;
      } f();`,
      `function f() {
        var x = 0;
        try { throw { a: 5 }; } catch ({ a: y = (x = 1) }) {}
        return x;
      } f();`,
    ];

    for (const code of cases) {
      const output = normalize(deobfuscate(code, { hybridFold: false }));

      expect(output).toContain("return x;");
      expect(runOutcome(output)).toEqual(runOutcome(code));
      expect(runOutcome(output).value).toBe(0);
    }
  });

  it("does not reuse bindings written by for-in/of right expressions inside the loop", () => {
    const cases = [
      `function f() {
        var z = 0;
        var out = [];
        for (var x of (z = 1, [0, 1])) { out.push(z); z = 2; }
        return out;
      } f();`,
      `function f() {
        var z = 0;
        var out = [];
        for (var k in (z = 1, { a: 1, b: 2 })) { out.push(z); z = 2; }
        return out;
      } f();`,
    ];

    for (const code of cases) {
      const output = normalize(deobfuscate(code, { hybridFold: false }));

      expect(output).toContain("out.push(z)");
      expect(runOutcome(output)).toEqual(runOutcome(code));
      expect(runOutcome(output).value).toEqual([1, 2]);
    }
  });
});

describe("local constant propagation control flow", () => {
  it("does not fold reads skipped by a labeled break", () => {
    const code = `function f(cond) {
      var x = 1;
      outer: {
        if (cond) break outer;
        x = 5;
      }
      return x;
    }
    [f(true), f(false)];`;
    const output = normalize(deobfuscate(code, { hybridFold: false }));

    expect(output).toContain("return x;");
    expect(runOutcome(output)).toEqual(runOutcome(code));
    expect(runOutcome(output).value).toEqual([1, 5]);
  });

  it("still folds a labeled block without an escaping jump", () => {
    const code = `function f() {
      var x = 1;
      outer: { x = 5; }
      return x;
    }
    f();`;
    const output = normalize(deobfuscate(code, { hybridFold: false }));

    expect(output).toContain("return 5;");
    expect(runOutcome(output)).toEqual(runOutcome(code));
    expect(runOutcome(output).value).toBe(5);
  });

  it("does not let a for-update write leak into the first iteration body", () => {
    const code = `function f() {
      var y = 1;
      var out = [];
      for (var i = 0; i < 2; i++, y = 2) { out.push(y); }
      return out;
    }
    f();`;
    const output = normalize(deobfuscate(code, { hybridFold: false }));

    expect(output).toContain("out.push(y)");
    expect(runOutcome(output)).toEqual(runOutcome(code));
    expect(runOutcome(output).value).toEqual([1, 2]);
  });

  it("still folds stable loop-body constants with an update clause", () => {
    const code = `function f() {
      var y = 1;
      var out = [];
      for (var i = 0; i < 2; i++) { out.push(y); }
      return out;
    }
    f();`;
    const output = normalize(deobfuscate(code, { hybridFold: false }));

    expect(output).toContain("out.push(1)");
    expect(runOutcome(output)).toEqual(runOutcome(code));
    expect(runOutcome(output).value).toEqual([1, 1]);
  });

  it("does not let a do-while test write leak into the body environment", () => {
    const code = `function f() {
      var x = 1;
      var out = [];
      do { out.push(x); } while ((x = 2, false));
      return out;
    }
    f();`;
    const output = normalize(deobfuscate(code, { hybridFold: false }));

    expect(output).toContain("out.push(x)");
    expect(runOutcome(output)).toEqual(runOutcome(code));
    expect(runOutcome(output).value).toEqual([1]);
  });

  it("still folds stable constants inside a do-while body", () => {
    const code = `function f() {
      var x = 1;
      var out = [];
      do { out.push(x); } while (false);
      return out;
    }
    f();`;
    const output = normalize(deobfuscate(code, { hybridFold: false }));

    expect(output).toContain("out.push(1)");
    expect(runOutcome(output)).toEqual(runOutcome(code));
    expect(runOutcome(output).value).toEqual([1]);
  });
});
