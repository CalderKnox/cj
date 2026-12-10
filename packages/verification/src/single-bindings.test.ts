import vm from "node:vm";

import { transformSync } from "@babel/core";
import { normalizeSingleBindings } from "@cj/restore/transformer/declaration/index.js";
import { deobfuscate } from "cj";
import { describe, expect, it } from "vitest";

function transform(
  code: string,
  options: { sourceType?: "script" | "module" | "unambiguous" } = {}
) {
  const result = transformSync(code, {
    configFile: false,
    babelrc: false,
    sourceType: options.sourceType ?? "script",
    parserOpts: { allowReturnOutsideFunction: true },
    plugins: [() => normalizeSingleBindings()],
  });

  if (result?.code == null) {
    throw new Error("transform produced no code");
  }

  return result.code;
}

function normalize(code: string) {
  return code.replaceAll(/\s+/g, " ").trim();
}

function execute(code: string) {
  return vm.runInNewContext(code, {});
}

describe("normalizeSingleBindings: declarations", () => {
  it("splits multi-declarator var/let/const into one declarator each", () => {
    expect(normalize(transform("var a = 1, b = 2;"))).toBe(
      "var a = 1; var b = 2;"
    );
    expect(normalize(transform("let a = 1, b = 2;"))).toBe(
      "let a = 1; let b = 2;"
    );
    expect(normalize(transform("const a = 1, b = 2;"))).toBe(
      "const a = 1; const b = 2;"
    );
  });

  it("splits declarations in single-statement positions only for var", () => {
    expect(normalize(transform("if (c) var a = 1, b = 2;"))).toBe(
      "if (c) { var a = 1; var b = 2; }"
    );
  });

  it("keeps for-head, export and label declarations intact", () => {
    expect(
      normalize(transform("for (var i = 0, j = 0; i < 1; i++) {}"))
    ).toContain("var i = 0, j = 0;");
    expect(
      normalize(transform("export var a = 1, b = 2;", { sourceType: "module" }))
    ).toContain("export var a = 1, b = 2;");
    expect(normalize(transform("label: var a = 1, b = 2;"))).toContain(
      "var a = 1, b = 2;"
    );
  });

  it("still splits around a destructuring declarator", () => {
    const output = normalize(transform("var { a, b } = obj, c = 1;"));

    expect(output).toBe("var { a, b } = obj; var c = 1;");
  });
});

describe("normalizeSingleBindings: assignments", () => {
  it("splits a chained assignment with function-local targets", () => {
    const output = normalize(
      transform(
        "function f() { var a; var b; var c; a = b = c = 1; return [a, b, c]; }"
      )
    );

    expect(output).toContain("c = 1; b = c; a = b;");
  });

  it("preserves evaluation order, write count and result", () => {
    const input = `(function () {
      var log = [];
      function step(value) { log.push(value); return value; }
      var a;
      var b;
      var c;
      a = b = c = step(7);
      return [a, b, c, log];
    })()`;

    const output = deobfuscate(input, { maxRounds: 6 });

    expect(execute(output)).toEqual(execute(input));
    expect(execute(output)).toEqual([7, 7, 7, [7]]);
  });

  it("does not split member targets, global targets, compound assignments or arguments", () => {
    expect(
      normalize(transform("function f(o) { var a; a = o.x = 1; return a; }"))
    ).toContain("a = o.x = 1;");
    expect(normalize(transform("a = b = 1;"))).toContain("a = b = 1;");
    expect(
      normalize(transform("function f() { var a, b; a += b = 1; return a; }"))
    ).toContain("a += b = 1;");
    expect(
      normalize(transform("function f() { arguments[0] = 1; }"))
    ).toContain("arguments[0] = 1;");
  });

  it("leaves assignment chains inside initializers unchanged", () => {
    expect(
      normalize(transform("function f() { var a = (b = 1); return a; }"))
    ).toContain("var a = b = 1;");
    expect(
      normalize(transform("function f() { let a = (b = 1); return a; }"))
    ).toContain("let a = b = 1;");
  });

  it("skips direct eval and with", () => {
    expect(
      normalize(
        transform("function f() { eval('1'); var a; var b; a = b = 1; }")
      )
    ).toContain("a = b = 1;");
    expect(
      normalize(transform("with (o) { var a; var b; a = b = 1; }"))
    ).toContain("a = b = 1;");
  });
});

describe("normalizeSingleBindings: comma expressions", () => {
  it("splits comma-separated assignments into one statement each", () => {
    const output = normalize(
      transform("function f() { var a, b; a = 1, b = 2; return a + b; }")
    );

    expect(output).toContain("a = 1; b = 2;");
  });

  it("keeps unreachable sequences unsplit", () => {
    for (const code of [
      "function f() { return 1; a = 1, b = 2; }",
      "function f() { throw 1; a = 1, b = 2; }",
      "function f() { while (1) { break; a = 1, b = 2; } }",
      "function f() { outer: while (1) { continue outer; a = 1, b = 2; } }",
      "function f(x) { switch (x) { case 1: return; a = 1, b = 2; } }",
    ]) {
      expect(normalize(transform(code))).toContain("a = 1, b = 2;");
    }
  });

  it("keeps unreachable declarations unsplit", () => {
    expect(
      normalize(transform("function f() { return 1; var a = 1, b = 2; }"))
    ).toContain("var a = 1, b = 2;");
  });

  it("still splits sequences reachable after a conditional terminator", () => {
    expect(
      normalize(transform("function f(c) { if (c) return 1; a = 1, b = 2; }"))
    ).toContain("a = 1; b = 2;");
  });

  it("splits comma expressions without assignments", () => {
    expect(normalize(transform("function f() { foo(), bar(); }"))).toContain(
      "foo(); bar();"
    );
  });

  it("splits a chain nested in a comma expression", () => {
    const output = normalize(
      transform(
        "function f() { var a, b, c; a = b = 1, c = 2; return [a, b, c]; }"
      )
    );

    expect(output).toContain("b = 1; a = b; c = 2;");
  });

  it("wraps a single-statement position in a block", () => {
    expect(normalize(transform("if (c) a = 1, b = 2;"))).toBe(
      "if (c) { a = 1; b = 2; }"
    );
  });

  it("keeps a directive-prologue sequence intact", () => {
    expect(normalize(transform('"use strict", f();'))).toContain(
      '"use strict", f();'
    );
  });

  it("preserves order, result and completion value", () => {
    const input = `(function () {
      var log = [];
      function step(value) { log.push(value); return value; }
      var a;
      var b;
      a = step(1), b = step(2);
      return [a, b, log];
    })()`;

    const output = deobfuscate(input, { maxRounds: 6 });

    expect(execute(output)).toEqual(execute(input));
    expect(execute(output)).toEqual([1, 2, [1, 2]]);
  });

  it("preserves the program completion value", () => {
    const input = "var a; a = 1, 2;";

    expect(execute(deobfuscate(input, { maxRounds: 6 }))).toBe(execute(input));
  });

  it("splits a prologue sequence when the string is not leading", () => {
    const output = normalize(
      transform('function f(a, b) { a = 1, b = 2, "tag"; return a + b; }')
    );

    expect(output).toContain('a = 1; b = 2; "tag";');
  });

  it("splits string-led sequences in plain nested blocks", () => {
    expect(normalize(transform('{ "tag", f(); }'))).toContain('"tag"; f();');
  });

  it("does not split chains targeting an immutable function-expression name", () => {
    const output = normalize(
      transform(
        "var f = function g() { var a; foo(), a = g = 1; return [a, typeof g]; };"
      )
    );

    expect(output).toContain("a = g = 1;");
    expect(output).not.toContain("g = 1; a = g;");
  });

  it("preserves the directive-protection sequence", () => {
    expect(normalize(transform('(0, "use strict");'))).toContain(
      '0, "use strict";'
    );
  });

  it("does not fold reads of an immutable function-expression name", () => {
    const input = `(function () {
      function baz() { return 5; }
      var f = function g() { var a = 0; a = g = baz(); return [a, typeof g]; };
      return f();
    })()`;

    const output = deobfuscate(input, { maxRounds: 8 });

    expect(execute(output)).toEqual(execute(input));
    expect(execute(output)).toEqual([5, "function"]);
  });

  it("does not fold a shadowed function-expression name", () => {
    const samples = [
      "(function g() { var g = 9; g = 1; return g; })()",
      "(function g() { var g = 9; g++; return g; })()",
      "(function g() { var g = 9; g += 5; return g; })()",
      "(function g() { let g = 9; g = 1; return g; })()",
    ];

    for (const sample of samples) {
      const output = deobfuscate(sample, { maxRounds: 8 });

      expect(execute(output)).toEqual(execute(sample));
    }
  });

  it("invalidates pattern and loop writes to shadowed names", () => {
    const samples = [
      '(function g() { var g = 9; [g] = ["s"]; return typeof g; })()',
      '(function g() { var g = 9; ({ g } = { g: "s" }); return typeof g; })()',
      "(function g() { var g = 9; for (g in { s: 1 }); return typeof g; })()",
      '(function g() { var g = 9; for (g of ["s"]); return typeof g; })()',
      '(function g() { var g = 9; for ([g] of [["s"]]); return typeof g; })()',
    ];

    for (const sample of samples) {
      const output = deobfuscate(sample, { maxRounds: 8 });

      expect(execute(output)).toEqual(execute(sample));
    }
  });

  it("skips direct eval and with", () => {
    expect(
      normalize(transform("function f() { eval('1'); foo(), bar(); }"))
    ).toContain("foo(), bar();");
    expect(normalize(transform("with (o) { foo(), bar(); }"))).toContain(
      "foo(), bar();"
    );
  });

  it("does not let declaration merging pull a chain into an initializer", () => {
    const input =
      "(function (step) { var a, b; a = b = step(); return [a, b]; })(function () { return 7; })";

    const output = deobfuscate(input, { maxRounds: 6 });

    expect(normalize(output)).not.toMatch(/var a = b =/);
    expect(execute(output)).toEqual(execute(input));
  });
});

describe("normalizeSingleBindings: pipeline", () => {
  it("is idempotent", () => {
    const once = deobfuscate(
      "var a = 1, b = 2; function f(){ var c; var d; c = d = 3; return c; } f();",
      {
        maxRounds: 6,
      }
    );

    const twice = deobfuscate(once, { maxRounds: 6 });

    expect(twice).toBe(once);
  });

  it("keeps behavior identical for declaration and assignment samples", () => {
    const samples = [
      "var a = 1, b = 2; [a, b];",
      "(function () { var a; var b; a = b = 3; return a + b; })()",
      "function f(o) { var a = 1, b = 2; a = o.x = b; return [a, b, o.x]; } f({});",
    ];

    for (const sample of samples) {
      const output = deobfuscate(sample, { maxRounds: 6 });
      expect(execute(output)).toEqual(execute(sample));
    }
  });
});

describe("normalizeSingleBindings: var redeclarations", () => {
  it("collapses a duplicate initialized var into an assignment", () => {
    expect(normalize(transform("var o = 1; var o = o + 1; use(o);"))).toBe(
      "var o = 1; o = o + 1; use(o);"
    );
  });

  it("drops a duplicate uninitialized var", () => {
    expect(normalize(transform("var o = 1; var o; use(o);"))).toBe(
      "var o = 1; use(o);"
    );
  });

  it("keeps distinct bindings and for-head declarations", () => {
    expect(
      normalize(
        transform("function f() { var o = 1; } function g() { var o = 2; }")
      )
    ).toContain("var o = 2;");

    expect(
      normalize(transform("for (var o = 0; o < 1; o++) {} var o = 2; use(o);"))
    ).toBe("for (var o = 0; o < 1; o++) {} o = 2; use(o);");
  });

  it("does not change a program-completion declaration", () => {
    expect(normalize(transform("var o = 1; var o = 2;"))).toBe(
      "var o = 1; var o = 2;"
    );
  });
});

describe("normalizeSingleBindings: return sequences", () => {
  it("splits effectful return sequences into statements", () => {
    expect(normalize(transform("function f(){ return a = 1, a + 1; }"))).toBe(
      "function f() { a = 1; return a + 1; }"
    );
  });

  it("splits multi-element assignment sequences", () => {
    expect(
      normalize(transform("function f(){ return a = 1, b = 2, a + b; }"))
    ).toBe("function f() { a = 1; b = 2; return a + b; }");
  });

  it("keeps sequences whose first element would be an unused expression", () => {
    const code = "function f(){ return a ? 1 : 2, 3; }";
    expect(normalize(transform(code))).toBe(
      "function f() { return a ? 1 : 2, 3; }"
    );
  });

  it("keeps sequences with yield, await or super", () => {
    expect(
      normalize(transform("async function f(){ return await g(), 1; }"))
    ).toContain("return await g(), 1;");
  });

  it("preserves behavior when splitting return sequences", () => {
    const code = `(function () {
      var log = [];
      function f() { return log.push("a"), log.push("b"), log.length; }
      return [f(), log.join("")];
    })()`;
    const output = deobfuscate(code, { maxRounds: 6 });

    expect(execute(output)).toEqual(execute(code));
  });
});

describe("normalizeSingleBindings: return sequence edge cases", () => {
  it("keeps directive-position string sequences", () => {
    for (const code of [
      'function f(){ return ("use strict", typeof this); }',
      'function f(a = 1){ return ("use strict", a); }',
      'function f(a, a){ return ("use strict", a); }',
      'function g(){ return ("use strict", "\\1"); }',
    ]) {
      const output = deobfuscate(code);

      expect(normalize(output)).not.toContain("use strict;");
      expect(execute(output)).toEqual(execute(code));
    }
  });

  it("keeps tagged-template sequences", () => {
    const output = normalize(
      deobfuscate("function f(tag){ return (tag`x`, 2); }")
    );

    expect(output).toContain("return tag`x`, 2;");
    expect(output).not.toContain("tag`x`;");
  });

  it("flattens nested sequences before splitting", () => {
    expect(
      normalize(deobfuscate("function g(){ return ((a(), b()), 2); }"))
    ).toBe("function g() { a(); b(); return 2; }");
  });

  it("keeps unreachable return sequences", () => {
    const output = normalize(
      deobfuscate("function f(){ return 1; return (a(), b); }")
    );

    expect(output).toContain("return a(), b;");
  });

  it("splits assignment-pattern and let-member returns safely", () => {
    for (const code of [
      "function f(o){ return (({ x } = o), o.x); }",
      "var let = { k: 1 }; function f(){ return (let[k] = 7, let[k]); }",
    ]) {
      const output = deobfuscate(code);

      expect(execute(output)).toEqual(execute(code));
    }
  });
});
