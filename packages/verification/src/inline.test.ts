import type { Context } from "node:vm";

import { parse } from "@babel/parser";
import type { NodePath } from "@babel/traverse";
import _traverse from "@babel/traverse";
import type * as t from "@babel/types";
import { resolveInlineFunction } from "@cj/restore/transformer/inline/resolve-function.js";
import { deobfuscate } from "cj";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { normalize, execute, executeWithGlobals } from "./fixture-execution.js";

const traverse = _traverse;

function transform(code: string) {
  return normalize(deobfuscate(code));
}

describe("simple function inlining", () => {
  it("inlines arithmetic helpers with constant arguments", () => {
    expect(
      transform("function add(a, b) { return a + b; } var x = add(1, 2);")
    ).toBe("function add(a, b) { return a + b; } var x = 3;");
  });

  it("inlines identity, string and member lookups", () => {
    expect(transform('function f(x) { return x; } var y = f("s");')).toBe(
      'function f(x) { return x; } var y = "s";'
    );

    expect(transform('const d = (i) => ["a", "b"][i]; var x = d(1);')).toBe(
      'const d = i => ["a", "b"][i]; var x = "b";'
    );

    expect(
      transform("function f(x) { return { a: x }.a; } var y = f(5);")
    ).toBe("function f(x) { return { a: x }.a; } var y = 5;");

    expect(
      transform('function f(s) { return s.length; } var n = f("abc");')
    ).toBe("function f(s) { return s.length; } var n = 3;");
  });

  for (const [title, source, expected] of [
    [
      "applies offset tables through parameter substitution",
      'function d(i) { return table[i - 0x10]; } var table = ["a", "b", "c"]; var x = d(0x12);',
      'function d(i) { return table[i - 16]; } var table = ["a", "b", "c"]; var x = "c";',
    ],
    [
      "chains inner inlining with outer folding",
      'function add(a, b) { return a + b; } function d(i) { return table[i - 1]; } var table = ["x", "y"]; var z = add(d(2), "!");',
      'function add(a, b) { return a + b; } function d(i) { return table[i - 1]; } var table = ["x", "y"]; var z = "y!";',
    ],
    [
      "inlines hoisted functions called before their declaration",
      "var y = h(); function h() { return 1; }",
      "var y = 1; function h() { return 1; }",
    ],
  ] as const) {
    it(title, () => {
      expect(transform(source)).toBe(expected);
    });
  }

  it("does not inline non-constant arguments", () => {
    const code = "function f(x) { return x; } var y = f(z);";

    expect(transform(code)).toBe(code);
  });

  it("does not inline side-effecting arguments", () => {
    const code = "function f(x) { return x; } var y = f(g());";

    expect(transform(code)).toBe(code);
  });

  it("does not inline multi-statement function bodies", () => {
    const code = "function f(x) { var y = x; return y; } var z = f(1);";

    expect(transform(code)).toBe(code);
  });

  it("does not inline impure return expressions", () => {
    for (const code of [
      "function f() { return this; } var z = f();",
      "function f(x) { return arguments[0]; } var z = f(1);",
      "function f(x) { return x = 1; } var z = f(2);",
      "function f(x) { return () => x; } var z = f(2);",
      "function f(x) { return f(x); } var z = f(1);",
    ]) {
      expect(transform(code)).toBe(code);
    }
  });

  it("does not inline before the binding is initialized", () => {
    expect(transform("var y = f(); const f = (x) => x;")).toBe(
      "var y = f(); const f = x => x;"
    );

    const tableTdz =
      'function d(i) { return table[i]; } var x = d(1); var table = ["a", "b"];';

    expect(transform(tableTdz)).toBe(tableTdz);
  });

  it("does not inline when the call site would capture a different binding", () => {
    const code =
      "const x = 1; function f() { return x; } function g() { const x = 2; return f(); } var y = g();";

    expect(transform(code)).toBe(code);
  });

  it("does not inline reassigned function bindings", () => {
    const code = "function f(x) { return x; } f = other; var y = f(1);";

    expect(transform(code)).toBe(code);
  });

  it("does not inline default/rest parameters or arity mismatch", () => {
    for (const code of [
      "function f(x = 1) { return x; } var y = f(2);",
      "function f(...xs) { return 1; } var y = f(1);",
      "function f(x) { return x; } var y = f(1, 2);",
    ]) {
      expect(transform(code)).toBe(code);
    }
  });

  it("does not inline inside with statements", () => {
    const code = "with (o) { f(1); } function f(x) { return x; } var y = 1;";

    expect(transform(code)).toBe(code);
  });

  it("does not resolve mutated tables", () => {
    const code =
      'var table = ["a"]; function d(i) { return table[i]; } table.push("b"); var x = d(1);';

    expect(transform(code)).toBe(code);
  });

  it("does not resolve out-of-range table reads", () => {
    const code =
      'var table = ["a"]; function d(i) { return table[i]; } var x = d(-1);';

    expect(transform(code)).toBe(code);
  });

  it("does not inline into a directive prologue", () => {
    const code =
      'f(); function f() { return "use strict"; } undeclaredInline = 1;';

    const output = deobfuscate(code);

    expect(normalize(output).startsWith("f();")).toBe(true);
    expect(execute(output)).toEqual(execute(code));
  });
});

describe("function inlining runtime equivalence", () => {
  it("preserves offset-table decoder behavior", () => {
    const code = `(function () {
      var table = ["a", "b", "c"];
      function d(i) { return table[i - 0x10]; }
      return d(0x10) + d(0x11) + d(0x12);
    })()`;

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain('return "abc";');
  });

  it("preserves TDZ error behavior", () => {
    const code = `(function () {
      try { return f(); }
      catch (error) { return error.name; }
      const f = () => 1;
    })()`;

    expect(execute(deobfuscate(code))).toEqual(execute(code));
  });

  it("preserves capture behavior", () => {
    const code = `(function () {
      const x = 1;
      function f() { return x; }
      function g(x) { return f(); }
      return g(2);
    })()`;

    expect(execute(deobfuscate(code))).toEqual(execute(code));
  });

  it("preserves argument evaluation behavior", () => {
    const code = `(function () {
      var calls = 0;
      function f(x) { return x; }
      function arg() { calls++; return 5; }
      var value = f(arg());
      return value + "|" + calls;
    })()`;

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("f(arg())");
  });
});

function topLevelCall(code: string) {
  const ast = parse(code, { sourceType: "script" });
  let found: NodePath<t.CallExpression> | null = null;

  traverse(ast, {
    CallExpression(path: NodePath<t.CallExpression>) {
      if (found || !path.get("callee").isIdentifier({ name: "dec" })) {
        return;
      }

      if (!path.parentPath?.parentPath?.isProgram()) {
        return;
      }

      found = path;
    },
  });

  if (found === null) {
    throw new Error("fixture has no top-level dec call");
  }

  return found;
}

/** 取已验证为 `dec` 标识符的 callee 路径。 */
function calleePath(call: NodePath<t.CallExpression>) {
  // SAFETY: topLevelCall only returns calls whose callee is the `dec` Identifier.
  return call.get("callee") as NodePath<t.Identifier>;
}

describe("inline resolution: self-memoizing decoders", () => {
  it("accepts only in-body self reassignment when opted in", () => {
    const code =
      'function dec(i) { dec = function (j) { return "x"; }; return dec(i); } dec(1);';
    const call = topLevelCall(code);

    expect(resolveInlineFunction(calleePath(call))).toBeNull();
    expect(
      resolveInlineFunction(calleePath(call), { allowSelfMutation: true })
    ).not.toBeNull();
  });

  it("accepts a self-memoizing function expression binding", () => {
    const code =
      "var dec = function (i) { dec = function () { return 1; }; return i; }; dec(1);";
    const call = topLevelCall(code);

    expect(
      resolveInlineFunction(calleePath(call), { allowSelfMutation: true })
    ).not.toBeNull();
  });

  it("rejects reassignment outside the function body", () => {
    const code =
      "function dec(i) { return i; } dec = function () { return 2; }; dec(1);";
    const call = topLevelCall(code);

    expect(
      resolveInlineFunction(calleePath(call), { allowSelfMutation: true })
    ).toBeNull();
  });

  it("rejects non-function self assignment", () => {
    const code = "function dec(i) { dec = 1; return i; } dec(1);";
    const call = topLevelCall(code);

    expect(
      resolveInlineFunction(calleePath(call), { allowSelfMutation: true })
    ).toBeNull();
  });
});

describe("inline resolution: constant pool methods", () => {
  for (const [title, source, expected] of [
    [
      "inlines pure methods called with constant arguments",
      'const pool = { add: (a, b) => a + b, pick: (t, i) => t[i] }; var out = pool.add(1, 2) + pool.pick("xy", 1);',
      'var out = "3y"',
    ],
    [
      "uses the last duplicate property like JavaScript",
      "const pool = { add: (a) => a + 1, add: (a) => a + 2 }; var out = pool.add(1);",
      "var out = 3;",
    ],
    [
      "resolves pools declared in the same multi-declarator",
      "const pool = { f: (a) => a + 1 }, out = pool.f(1);",
      "out = 2",
    ],
  ] as const) {
    it(title, () => {
      const output = transform(source);

      expect(output).toContain(expected);
    });
  }

  it("does not inline methods that use this or getters", () => {
    for (const code of [
      "const pool = { f: function () { return this.x; } }; var out = pool.f();",
      "const pool = { get f() { return 1; } }; var out = pool.f();",
    ]) {
      expect(transform(code)).toContain("pool.f()");
    }
  });

  it("does not inline mutated or escaped pools", () => {
    for (const code of [
      "const pool = { f: (a) => a + 1 }; pool.f = other; var out = pool.f(1);",
      "const pool = { f: (a) => a + 1 }; use(pool); var out = pool.f(1);",
    ]) {
      expect(transform(code)).toContain("pool.f(1)");
    }
  });

  it("does not inline pools mutated through a method call", () => {
    const code =
      "const pool = { f: (a) => a + 1, m: function (x) { this.f = x; } }; pool.m((a) => a + 10); var out = pool.f(1);";
    const output = transform(code);

    expect(output).toContain("pool.f(1)");
    expect(execute(deobfuscate(code))).toEqual(execute(code));
  });

  it("does not inline destructured pool bindings", () => {
    const code =
      "const { a } = { a: [10, 20], at: function (i) { return i * 100; } }; var out = a.at(1);";
    const output = transform(code);

    expect(output).toContain("a.at(1)");
    expect(execute(deobfuscate(code))).toEqual(execute(code));
  });

  it("does not inline pools when eval or __defineGetter__ can mutate them", () => {
    for (const code of [
      "const P = { m: function () { return 2; } }; eval('P.m = function () { return 999; }'); var out = P.m();",
      "const P = { m: function () { return 2; } }; P.__defineGetter__('m', function () { return 999; }); var out = P.m();",
    ]) {
      expect(transform(code)).toContain("P.m(");
    }
  });

  it("does not inline delete expressions from arithmetic bodies", () => {
    const code =
      "const pool = { f: function (a) { return delete a; } }; var out = pool.f(1);";

    expect(transform(code)).toContain("pool.f(1)");
  });

  it("does not inline pools when dynamic code or global aliases can mutate them", () => {
    const cases = [
      "var P = { m: function (x) { return x + 1; } }; Function('P.m = function () { return 999; }')(); P.m(1);",
      "var P = { m: function (x) { return x + 1; } }; new Function('P.m = function () { return 999; }')(); P.m(1);",
      "var P = { m: function (x) { return x + 1; } }; (0, eval)('P.m = function () { return 999; }'); P.m(1);",
      "var P = { m: function (x) { return x + 1; } }; eval?.('P.m = function () { return 999; }'); P.m(1);",
      "var P = { m: function (x) { return x + 1; } }; globalThis.P = { m: function () { return 999; } }; P.m(1);",
      "var P = { m: function (x) { return x + 1; } }; globalThis.P.m = function () { return 999; }; P.m(1);",
      "const P = { m: function (x) { return x + 1; } }; Function('P.m = function () { return 999; }')(); P.m(1);",
    ];

    for (const code of cases) {
      const output = deobfuscate(code);

      expect(normalize(output)).toContain("P.m(1)");
      expect(execute(output)).toEqual(execute(code));
    }
  });

  it("does not inline function declarations rewritten through the global object", () => {
    const code =
      "function f(a) { return a + 1; } globalThis.f = function () { return 999; }; f(1);";
    const output = deobfuscate(code);

    expect(normalize(output)).toContain("f(1)");
    expect(execute(output)).toEqual(execute(code));
  });

  it("does not inline non-constant arguments", () => {
    const output = normalize(
      transform("const pool = { f: (a) => a + 1 }; var out = pool.f(x);")
    );

    expect(output).toContain("pool.f(x)");
  });

  it("does not let inlining capture a shadowed free reference", () => {
    const code =
      "const x = 1; const pool = { f: () => x }; function g() { const x = 2; return pool.f(); }";
    const output = transform(code);

    expect(output).toContain("pool.f()");
  });
});

describe("inline resolution: pool methods with identifier arguments", () => {
  it("inlines arithmetic-only methods with initialized identifier arguments", () => {
    const output = normalize(
      transform(
        "const pool = { lt: (a, b) => a < b, mul: (a, b) => a * b }; for (let i = 0; i < 3; i++) { use(pool.lt(i, 2), pool.mul(i, 2)); }"
      )
    );

    expect(output).toContain("use(i < 2, i * 2)");
    expect(output).not.toContain("pool.lt(");
  });

  it("does not treat member reads or calls as arithmetic bodies", () => {
    for (const code of [
      "const pool = { read: (a) => a.x }; var out = pool.read(obj);",
      "const pool = { call: (a) => f(a) }; var out = pool.call(obj);",
    ]) {
      expect(transform(code)).toContain("pool.");
      expect(transform(code)).toContain("obj");
    }
  });

  it("does not inline uninitialized identifier arguments", () => {
    const code =
      "const pool = { f: (a) => a + 1 }; function g() { return pool.f(x); } let x = 1; g();";
    const output = transform(code);

    expect(output).toContain("pool.f(x)");
  });

  it("does not treat earlier for declarators as initialized", () => {
    const functionCase =
      "(function () { function f(x) { return 1; } var out; for (let a = f(b), b = 1; ; ) { out = b; break; } return out; })()";
    const functionOutput = deobfuscate(functionCase);

    expect(execute(functionOutput)).toEqual(execute(functionCase));
    expect(normalize(functionOutput)).toContain("f(b)");

    const varCase =
      "(function () { var out; for (var U = T[0], T = ['a'];;) { out = typeof U; break; } return out; })()";

    expect(execute(deobfuscate(varCase))).toEqual(execute(varCase));
  });
});

describe("constant pool method inlining properties", () => {
  const OPS = ["+", "-", "*", "&", "|", "^"];
  const TERMS = ["a", "b", "1", "2", "3", "a", "b"];

  const arithmeticBody = fc
    .array(
      fc.record({
        op: fc.constantFrom(...OPS),
        term: fc.constantFrom(...TERMS),
      }),
      { minLength: 1, maxLength: 4 }
    )
    .map((entries) => {
      let expression = "";

      for (const entry of entries) {
        expression =
          expression === ""
            ? entry.term
            : `(${expression} ${entry.op} ${entry.term})`;
      }

      return expression;
    });

  const argument = fc.oneof(
    fc.constantFrom("x", "y"),
    fc.integer({ min: -5, max: 5 }).map(String)
  );

  it("preserves behavior and inlines random arithmetic pool methods", () => {
    fc.assert(
      fc.property(arithmeticBody, argument, argument, (body, left, right) => {
        const code = `(function () {
          let x = 7, y = 3;
          const pool = { f: (a, b) => ${body} };
          return pool.f(${left}, ${right});
        })();`;

        const output = deobfuscate(code);

        expect(execute(output)).toEqual(execute(code));
        expect(normalize(output)).not.toContain("pool.f(");
      }),
      { numRuns: 25, seed: 0x1f_1e_05 }
    );
  });
});

describe("inline resolution: script-global identifier arguments", () => {
  function globalsWithGetter() {
    let calls = 0;
    const globals: Context = {};

    Object.defineProperty(globals, "x", {
      configurable: true,
      enumerable: true,
      get() {
        calls += 1;
        return calls;
      },
    });

    return { globals, calls: () => calls };
  }

  it("does not duplicate script-global var argument reads", () => {
    const code =
      "var x; function add(a) { return a + a; } var out = add(x); out;";
    const output = deobfuscate(code);
    const originalGlobals = globalsWithGetter();
    const outputGlobals = globalsWithGetter();

    expect(executeWithGlobals(output, outputGlobals.globals)).toEqual(
      executeWithGlobals(code, originalGlobals.globals)
    );
    expect(outputGlobals.calls()).toBe(originalGlobals.calls());
    expect(normalize(output)).toContain("add(x)");
  });

  it("does not skip script-global var argument reads in short-circuit bodies", () => {
    const code =
      "var x; function pick(a, b) { return b && a; } var out = pick(x, 0); out;";
    const output = deobfuscate(code);
    const originalGlobals = globalsWithGetter();
    const outputGlobals = globalsWithGetter();

    expect(executeWithGlobals(output, outputGlobals.globals)).toEqual(
      executeWithGlobals(code, originalGlobals.globals)
    );
    expect(outputGlobals.calls()).toBe(originalGlobals.calls());
    expect(normalize(output)).toContain("pick(x, 0)");
  });
});

describe("inline resolution: identity call-through", () => {
  it("inlines an identity call-through function declaration", () => {
    const code = "function call(f, v) { return f(v); } var out = call(fn, 3);";
    const output = transform(code);

    expect(output).toContain("var out = fn(3);");
    expect(output).not.toContain("out = call(");
  });

  it("inlines a zero-argument call-through", () => {
    const code = "function call(f) { return f(); } var out = call(fn);";
    const output = transform(code);

    expect(output).toContain("var out = fn();");
    expect(output).not.toContain("out = call(");
  });

  it("preserves behavior and evaluation order", () => {
    const code = `(function () {
      var log = [];
      function f(x) { log.push("call" + x); return x + 1; }
      var v = 2;
      function call(fn, arg) { return fn(arg); }
      var out = call(f, v);
      return [out, log.join(",")];
    })()`;
    const output = deobfuscate(code);

    expect(normalize(output)).not.toContain("out = call(");
    expect(execute(output)).toEqual(execute(code));
  });

  it("does not widen pool purity through identity call-through methods", () => {
    const code =
      "const pool = { call: function (f, v) { return f(v); } }; var out = pool.call(fn, 3);";
    const output = transform(code);

    expect(output).toContain("pool.call(");
  });

  it("rejects swapped, member, or extra arguments", () => {
    for (const code of [
      "function call(f, v) { return v(f); } var out = call(fn, 3);",
      "function call(f, v) { return f(v); } var out = call(obj.fn, 3);",
      "function call(f) { return f(); } var out = call(fn, 3);",
    ]) {
      expect(transform(code)).toContain("out = call(");
    }
  });

  it("refuses eval-shaped call-through", () => {
    for (const code of [
      "(function () { var eval = globalThis.eval; function w(f, v) { return f(v); } return w(eval, 'typeof this'); })()",
      "function w(a) { return eval(a); } var out = w('typeof this');",
    ]) {
      const output = deobfuscate(code);

      expect(normalize(output)).toContain("w(");
      expect(execute(output)).toEqual(execute(code));
    }
  });

  it("inlines a pure offset call-through wrapper with literal arguments", () => {
    const code =
      "function dec(a, b) { return a; } function w(a, b, c) { return dec(b - 96, a); } var out = w('x', 336, 0);";
    const output = transform(code);

    expect(output).toContain("var out = 240;");
    expect(output).not.toContain("out = w(");
  });

  it("rejects offset call-through with non-literal or impure arguments", () => {
    for (const code of [
      "function dec(a, b) { return a; } function w(a, b) { return dec(b - 96, a); } var out = w(obj.v, 336);",
      "function dec(a, b) { return a; } function w(a, b) { return dec(b.a - 96, a); } var out = w('x', 336);",
      "function dec(a, b) { return a; } function w(a, b) { return dec(f(b), a); } var out = w('x', 336);",
    ]) {
      expect(transform(code)).toContain("out = w(");
    }
  });
});
