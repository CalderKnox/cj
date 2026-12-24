import { transformSync } from "@babel/core";
import type { DeobfuscateOptions } from "@cj/restore/deobfuscate.js";
import { mergeDeclarationAndAssignment } from "@cj/restore/transformer/declaration/index.js";
import { deobfuscate } from "cj";
import { describe, expect, it } from "vitest";

import { normalize, execute } from "./fixture-execution.js";

function transform(code: string, options: DeobfuscateOptions = {}) {
  return normalize(deobfuscate(code, options));
}

function mergeOnly(code: string) {
  const result = transformSync(code, {
    configFile: false,
    babelrc: false,
    sourceType: "script",
    parserOpts: { allowReturnOutsideFunction: true },
    plugins: [() => mergeDeclarationAndAssignment()],
  });

  if (result?.code == null) {
    throw new Error("transform produced no code");
  }

  return normalize(result.code);
}

function expectSameSemantics(code: string) {
  const original = execute(code);
  const output = deobfuscate(code);

  expect(execute(output)).toEqual(original);

  return output;
}

describe("mergeDeclarationAndAssignment: var", () => {
  it("merges an adjacent assignment into the declarator", () => {
    expect(transform("var a; a = 1; 0;")).toBe("var a = 1; 0;");
  });

  it("merges several declarators and statements", () => {
    expect(transform("var a, b; a = 1; b = 2; 0;")).toBe(
      "var a = 1; var b = 2; 0;"
    );
  });

  it("splits a following comma expression and merges it", () => {
    expect(transform("var a, b; a = 1, b = 2; 0;")).toBe(
      "var a = 1; var b = 2; 0;"
    );
  });

  it("moves the declaration down to a later assignment", () => {
    expect(transform("var a; foo(); a = 1; 0;")).toBe("foo(); var a = 1; 0;");
  });

  it("moves the declaration into a conditional branch", () => {
    expect(transform("var a; if (cond) { a = f(); } 0;")).toBe(
      "if (cond) { var a = f(); } 0;"
    );
  });

  it("moves the declaration into a loop body", () => {
    expect(transform("var a; while (c) { a = f(); } 0;")).toBe(
      "while (c) { var a = f(); } 0;"
    );
  });

  it("does not touch assignments inside nested functions", () => {
    const code = "var a; function g() { a = 1; }";

    expect(transform(code)).toBe("var a; function g() { a = 1; }");
  });

  it("does not merge when the name resolves to a shadowing binding", () => {
    const code = "var a; { let a; a = f(); }";

    expect(transform(code)).toBe("var a; { let a; a = f(); }");
  });

  it("merges inside a block while keeping the function-scoped var", () => {
    expect(transform("var x; { x = 1; } 0;")).toBe("{ var x = 1; } 0;");
  });

  it("does not merge compound assignments", () => {
    expect(transform("var a; a += 1;")).toBe("var a; a += 1;");
  });

  it("does not merge destructuring assignments", () => {
    expect(transform("var a, b; [a, b] = [1, 2];")).toBe(
      "var a; var b; [a, b] = [1, 2];"
    );
  });

  it("does not merge declarations in for-loop heads", () => {
    expect(transform("for (var i;;) { i = 1; }")).toBe(
      "for (var i;;) { i = 1; }"
    );
  });

  it("preserves evaluation order when later declarators have initializers", () => {
    const code = `(function () {
      var log = [];
      var a, b = (log.push("b"), 2);
      a = (log.push("a"), 3);
      return log.join(",") + "|" + a + "|" + b;
    })()`;

    expect(execute(code)).toEqual({ ok: true, value: "b,a|3|2" });

    expectSameSemantics(code);

    const output = transform(code);

    expect(output).toContain(
      'log.push("b"); var b = 2; log.push("a"); var a = 3;'
    );
  });

  it("keeps the assignment order when the target is not first in a sequence", () => {
    expect(transform("var x; foo(), x = 1, bar();")).toBe(
      "foo(); var x = 1; bar();"
    );
  });

  it("replaces a declaration in a single-statement position with an empty statement", () => {
    // x = 1 之后，局部常量传播会把 return x 折叠成 return 1
    expect(transform("function f(c) { if (c) var x; x = 1; return x; }")).toBe(
      "function f(c) { if (c) ; var x = 1; return 1; }"
    );
  });

  it("handles labeled statements", () => {
    expect(transform("var x; label: x = 1; 0;")).toBe("label: var x = 1; 0;");
  });

  it("removes an emptied declaration used as an if-else body", () => {
    expect(transform("if (c) foo(); else var x; x = 1; 0;")).toBe(
      "if (c) foo(); var x = 1; 0;"
    );
  });

  it("turns an emptied loop-body declaration into an empty statement", () => {
    expect(transform("while (c) var x; x = 1; 0;")).toBe(
      "while (c); var x = 1; 0;"
    );
  });

  it("does not merge declarations under export non-adjacently", () => {
    expect(
      transform("export var a; foo(); a = 1;", { sourceType: "module" })
    ).toBe("export var a; foo(); a = 1;");
  });

  it("merges an adjacent assignment into an exported declaration", () => {
    expect(transform("export var a; a = 1;", { sourceType: "module" })).toBe(
      "export var a = 1;"
    );
  });

  it("keeps directives intact", () => {
    expect(transform('"use strict"; var a; a = 1; 0;')).toBe(
      '"use strict"; var a = 1; 0;'
    );
  });

  it("flattens nested comma expressions while preserving order", () => {
    expect(transform("var x; foo(), (x = 1, bar());")).toBe(
      "foo(); var x = 1; bar();"
    );
  });

  it("merges into a switch case", () => {
    expect(transform("var x; switch (k) { case 1: x = 1; } 0;")).toBe(
      "switch (k) { case 1: var x = 1; } 0;"
    );
  });

  it("merges in a class static block", () => {
    expect(transform("class C { static { var x; x = 1; } }")).toBe(
      "class C { static { var x = 1; } }"
    );
  });

  it("does not merge a var redeclaring a catch parameter", () => {
    expect(transform("var e; try {} catch (e) { e = 1; }")).toBe(
      "var e; try {} catch (e) { e = 1; }"
    );
  });

  it("does not merge a var redeclaring a function parameter", () => {
    expect(transform("function f(x) { var x; x = 1; }")).toBe(
      "function f(x) { var x; x = 1; }"
    );
  });

  it("leaves writes from nested functions alone even when an outer merge happens", () => {
    // 末尾的 `0;` 让脚本完成值由它决定，外层合并才是可观察等价的；
    // 否则 `var x; x = 1; function f() {...}` 的完成值 1 会变成 undefined。
    expect(transform("var x; x = 1; function f() { x = 2; } 0;")).toBe(
      "var x = 1; function f() { x = 2; } 0;"
    );
  });

  it("does not move a var into a nested arrow function", () => {
    expect(transform("var x; const f = () => { x = 1; };")).toBe(
      "var x; const f = () => { x = 1; };"
    );
  });

  it("uses the first statement-position assignment for the move", () => {
    expect(transform("var x; if (a) x = 1; if (b) x = 2;")).toBe(
      "if (a) var x = 1; if (b) x = 2;"
    );
  });
});

describe("mergeDeclarationAndAssignment: let", () => {
  it("merges an adjacent static assignment", () => {
    expect(transform("let a; a = 1; 0;")).toBe("let a = 1; 0;");
  });

  it("does not merge an assignment whose RHS reads the binding (TDZ)", () => {
    expect(transform("let a; a = a || 1;")).toBe("let a; a = a || 1;");
  });

  it("does not move a let declaration down (TDZ)", () => {
    expect(transform("let a; foo(); a = 1;")).toBe("let a; foo(); a = 1;");
  });

  it("does not merge an RHS that calls user code", () => {
    expect(transform("let a; a = f();")).toBe("let a; a = f();");
  });

  it("does not merge when the RHS reads a later declarator (TDZ)", () => {
    expect(transform("let a, b; a = b; b = 1;")).toBe(
      "let a; let b; a = b; b = 1;"
    );
  });

  it("merges when the RHS only reads earlier declarators", () => {
    // a 已知为 1，a + 1 会先被折叠成 2
    expect(transform("let a = 1, b; b = a + 1; 0;")).toBe(
      "let a = 1; let b = 2; 0;"
    );
  });

  it("does not merge an RHS that reads the target indirectly through a call", () => {
    expect(transform("let x; function f() { return x; } x = f();")).toBe(
      "let x; function f() { return x; } x = f();"
    );
  });

  it("does not merge typeof/read of the target (TDZ)", () => {
    expect(transform("let a; a = typeof a;")).toBe("let a; a = typeof a;");
  });

  it("does not merge an object literal computed key that reads the target", () => {
    expect(transform("let a; a = { [a]: 1 };")).toBe("let a; a = { [a]: 1 };");
  });

  it("merges an object literal whose getter is not executed", () => {
    expect(transform("let a; a = { get x() { return a; } }; 0;")).toBe(
      "let a = { get x() { return a; } }; 0;"
    );
  });

  it("merges static array/function initializers", () => {
    expect(transform("let a; a = [1, 2]; 0;")).toBe("let a = [1, 2]; 0;");
    expect(transform("let a; a = () => a; 0;")).toBe("let a = () => a; 0;");
  });

  it("merges let declarations inside loops", () => {
    expect(transform("for (var i = 0; i < 3; i++) { let a; a = 1; } 0;")).toBe(
      "for (var i = 0; i < 3; i++) { let a = 1; } 0;"
    );
  });

  it("does not merge unary-wrapped reads of observable globals (TDZ)", () => {
    for (const rhs of ["!rhs", "typeof rhs", "[typeof rhs]"]) {
      const code = `let a; a = ${rhs}; 0;`;

      expect(mergeOnly(code), code).toContain("let a;");
      expect(mergeOnly(code), code).not.toContain("let a =");
    }

    expect(
      mergeOnly("function f(value) { let a; a = value; return a; }")
    ).toContain("let a = value");
  });
});

describe("mergeDeclarationAndAssignment: semantics", () => {
  it("keeps basic var behavior", () => {
    expectSameSemantics("(function () { var a; a = 1; return a; })()");
  });

  it("keeps reads-before-assignment behavior", () => {
    expectSameSemantics(
      `(function () {
        var x;
        var before = x;
        x = 1;
        return String(before) + "|" + x;
      })()`
    );
  });

  it("keeps conditional assignment behavior", () => {
    expectSameSemantics(
      `(function (cond) {
        var x;
        if (cond) { x = 5; }
        return String(x);
      })(true)`
    );
    expectSameSemantics(
      `(function (cond) {
        var x;
        if (cond) { x = 5; }
        return String(x);
      })(false)`
    );
  });

  it("keeps loop behavior", () => {
    expectSameSemantics(
      `(function () {
        var x, sum = 0;
        for (var i = 0; i < 3; i++) { x = i; sum += x; }
        return sum;
      })()`
    );
  });

  it("keeps nested-function writes behavior", () => {
    expectSameSemantics(
      `(function () {
        var x;
        function set() { x = 7; }
        set();
        return x;
      })()`
    );
  });

  it("keeps shadowing behavior", () => {
    expectSameSemantics(
      `(function () {
        var x = 1;
        { let x; x = 2; }
        return x;
      })()`
    );
  });

  it("keeps with-statement behavior", () => {
    const code = `(function () {
      var o = { x: 99 };
      var x;
      with (o) { x = 1; }
      return o.x + "|" + String(x);
    })()`;

    const output = expectSameSemantics(code);

    expect(normalize(output)).toContain("with (o) { var x = 1; }");
  });

  it("keeps duplicate-declaration behavior", () => {
    expectSameSemantics("(function () { var a; var a; a = 1; return a; })()");
  });

  it("keeps let TDZ behavior", () => {
    expectSameSemantics(
      `(function () {
        let a;
        try { a = a || 1; return a; }
        catch (error) { return error.name; }
      })()`
    );
  });

  it("keeps loop and switch behavior", () => {
    expectSameSemantics(
      `(function () {
        var total = 0;
        for (var i = 0; i < 3; i++) {
          var a;
          a = i;
          let b;
          b = i * 2;
          total += a + b;
        }
        return total;
      })()`
    );

    expectSameSemantics(
      `(function (k) {
        var x;
        switch (k) {
          case 1: x = "one"; break;
          case 2: x = "two"; break;
          default: x = "other";
        }
        return x;
      })(2)`
    );
  });

  it("keeps catch-clause behavior", () => {
    expectSameSemantics(
      `(function () {
        var e = "outer";
        try { throw "thrown"; }
        catch (e) { e = e + "!"; }
        return e;
      })()`
    );
  });

  it("keeps static-block behavior", () => {
    expectSameSemantics(
      `(function () {
        class C { static { var x; x = 41; this.value = x + 1; } }
        return C.value;
      })()`
    );
  });

  it("keeps first-assignment ordering with multiple candidates", () => {
    expectSameSemantics(
      `(function (a, b) {
        var x;
        if (a) { x = 1; }
        if (b) { x = 2; }
        return String(x);
      })(true, true)`
    );
  });
});
