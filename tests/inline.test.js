import vm from "node:vm";

import { parse } from "@babel/parser";
import _traverse from "@babel/traverse";
import { describe, expect, it } from "vitest";

import { deobfuscate } from "../src/index.js";
import { resolveInlineFunction } from "../src/restore/transformer/inline/resolve-function.js";

const traverse = _traverse.default ?? _traverse;

function normalize(code) {
  return code.replaceAll(/\s+/g, " ").trim();
}

function transform(code) {
  return normalize(deobfuscate(code));
}

function execute(code) {
  try {
    return { ok: true, value: vm.runInNewContext(code) };
  } catch (error) {
    return { ok: false, error: error.name };
  }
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

  it("applies offset tables through parameter substitution", () => {
    expect(
      transform(
        'function d(i) { return table[i - 0x10]; } var table = ["a", "b", "c"]; var x = d(0x12);'
      )
    ).toBe(
      'function d(i) { return table[i - 16]; } var table = ["a", "b", "c"]; var x = "c";'
    );
  });

  it("chains inner inlining with outer folding", () => {
    expect(
      transform(
        'function add(a, b) { return a + b; } function d(i) { return table[i - 1]; } var table = ["x", "y"]; var z = add(d(2), "!");'
      )
    ).toBe(
      'function add(a, b) { return a + b; } function d(i) { return table[i - 1]; } var table = ["x", "y"]; var z = "y!";'
    );
  });

  it("inlines hoisted functions called before their declaration", () => {
    expect(transform("var y = h(); function h() { return 1; }")).toBe(
      "var y = 1; function h() { return 1; }"
    );
  });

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
      "function f(x) { return g(x); } var z = f(1);",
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

function topLevelCall(code) {
  const ast = parse(code, { sourceType: "script" });
  let found = null;

  traverse(ast, {
    CallExpression(path) {
      if (found || !path.get("callee").isIdentifier({ name: "dec" })) {
        return;
      }

      if (!path.parentPath?.parentPath?.isProgram()) {
        return;
      }

      found = path;
    },
  });

  return found;
}

describe("inline resolution: self-memoizing decoders", () => {
  it("accepts only in-body self reassignment when opted in", () => {
    const code =
      'function dec(i) { dec = function (j) { return "x"; }; return dec(i); } dec(1);';
    const call = topLevelCall(code);

    expect(resolveInlineFunction(call.get("callee"))).toBeNull();
    expect(
      resolveInlineFunction(call.get("callee"), { allowSelfMutation: true })
    ).not.toBeNull();
  });

  it("accepts a self-memoizing function expression binding", () => {
    const code =
      "var dec = function (i) { dec = function () { return 1; }; return i; }; dec(1);";
    const call = topLevelCall(code);

    expect(
      resolveInlineFunction(call.get("callee"), { allowSelfMutation: true })
    ).not.toBeNull();
  });

  it("rejects reassignment outside the function body", () => {
    const code =
      "function dec(i) { return i; } dec = function () { return 2; }; dec(1);";
    const call = topLevelCall(code);

    expect(
      resolveInlineFunction(call.get("callee"), { allowSelfMutation: true })
    ).toBeNull();
  });

  it("rejects non-function self assignment", () => {
    const code = "function dec(i) { dec = 1; return i; } dec(1);";
    const call = topLevelCall(code);

    expect(
      resolveInlineFunction(call.get("callee"), { allowSelfMutation: true })
    ).toBeNull();
  });
});
