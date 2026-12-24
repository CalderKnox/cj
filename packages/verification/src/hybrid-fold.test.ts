import vm from "node:vm";

import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { transformSync } from "@cj/core/utils/babel.js";
import { buildPlugins } from "@cj/restore/deobfuscate.js";
import { foldHybridConstants } from "@cj/restore/transformer/expression/fold-hybrid-constants.js";
import { createHybridAnalysis } from "@cj/restore/transformer/expression/hybrid-analysis.js";
import { describe, expect, it } from "vitest";

import { normalize } from "./fixture-execution.js";

function fold(code: string, options: { maxReplacements?: number } = {}) {
  const result = transformSync(code, {
    filename: "input.js",
    sourceType: "unambiguous",
    plugins: [() => foldHybridConstants(options)],
  });

  if (result?.code == null) {
    throw new Error("transform produced no code");
  }

  return result.code;
}

const BASE64_GLOBALS = {
  atob: (value: string) => Buffer.from(value, "base64").toString("binary"),
};

function execute(code: string) {
  return vm.runInNewContext(code, BASE64_GLOBALS);
}

describe("pipeline order", () => {
  it("keeps the dispatcher, decoder and cleanup passes in dependency order", () => {
    const names = buildPlugins({
      sandbox: {
        evaluate: () => ({
          ok: false,
          error: { name: "SandboxError", message: "unused" },
        }),
      },
      hybridFold: true,
    }).map((plugin) => plugin.name);

    expect(names.slice(names.indexOf("restore-switch-dispatchers"))).toEqual([
      "restore-switch-dispatchers",
      "execute-decoder-calls",
      "fold-local-constants",
      "fold-hybrid-constants",
      "normalize-single-bindings",
      "merge-declaration-and-assignment",
      "drop-unused-catch-binding",
      "split-sequences",
      "parenthesize-conditions",
      "protect-parenthesized-prologue-strings",
    ]);
  });
});

describe("hybrid constant folding", () => {
  it("is opt-in for direct buildPlugins callers and on for the fast path", () => {
    expect(
      buildPlugins({ hybridFold: true }).map((plugin) => plugin.name)
    ).toContain("fold-hybrid-constants");
    expect(buildPlugins({}).map((plugin) => plugin.name)).not.toContain(
      "fold-hybrid-constants"
    );
  });

  it("folds a read whose binding is a declared constant", () => {
    expect(fold("var a = 1;\nuse(a);")).toContain("use(1);");
  });

  it("folds composed constants", () => {
    expect(fold('var s = "he" + "llo";\nuse(s);')).toContain('use("hello");');
  });

  it("folds a binding with exactly one assignment", () => {
    expect(fold("var a;\na = 2;\nuse(a);")).toContain("use(2);");
  });

  it("does not fold a may-reachable second definition", () => {
    const output = fold("var a = 1;\nif (cond) a = 2;\nuse(a);");

    expect(output).toContain("use(a);");
  });

  it("leaves same-statement read/write pairs to the local propagator", () => {
    // 语句级 before state 看不到同一语句内的写入；混合折叠保守放弃。
    const output = fold("var a = 1;\na = a + 1;");

    expect(output).toContain("a = a + 1;");
  });

  it("keeps object shorthand syntactically valid", () => {
    const output = fold("var a = 1;\nvar o = { a };");

    expect(normalize(output)).toContain("{ a }");
    expect(() => new Function(output)).not.toThrow();
  });

  it("does not rewrite compound-assignment targets", () => {
    const output = fold("var a = 1;\na += 1;\nuse(a);");

    expect(output).toContain("a += 1;");
    expect(() => new Function(output)).not.toThrow();
  });

  it("keeps export specifiers intact", () => {
    const output = fold("const a = 1;\nexport { a };");

    expect(output).toContain("export { a }");
  });

  it("folds known global decoder calls with proven arguments", () => {
    const output = normalize(fold('var x = "aGVsbG8=";\nuse(atob(x));'));

    expect(output).toContain('use("hello");');
  });

  it("folds String.fromCharCode with proven arguments", () => {
    const output = normalize(fold("var c = 65;\nuse(String.fromCharCode(c));"));

    expect(output).toContain('use("A");');
  });

  it("does not fold a shadowed decoder name", () => {
    const output = normalize(
      fold('function atob(x) { return x; }\nvar x = "aGVsbG8=";\nuse(atob(x));')
    );

    expect(output).toContain("atob(x)");
  });

  it("refuses aggregate syntax constants under dynamic code", () => {
    const resolveLength = (code: string) => {
      const ast = parse(code, { sourceType: "script" });
      const programs: NodePath<t.Program>[] = [];

      traverse(ast, {
        Program(path) {
          programs.push(path);
          path.stop();
        },
      });

      const program = programs[0];

      if (!program) {
        throw new Error("fixture did not produce a Program path");
      }

      const analysis = createHybridAnalysis(program);
      const members: NodePath<t.MemberExpression>[] = [];

      program.traverse({
        MemberExpression(path) {
          if (path.node.property.type === "Identifier") {
            members.push(path);
          }
        },
      });

      const member = members[0];

      if (!analysis || !member) {
        throw new Error("fixture did not produce a hybrid analysis member");
      }

      return analysis.resolveConstant(member);
    };

    const dynamic = `Function("Array.prototype.toString = function(){return 'X'}")(); var value = [1].length; use(value);`;

    expect(resolveLength(dynamic)).toBeNull();

    const plain = "var value = [1].length; use(value);";

    expect(resolveLength(plain)?.value).toBe(1);
  });

  it("skips programs with unbound arguments aliasing", () => {
    const output = fold("function f(a) { arguments[0] = 2; return a + 1; }");

    expect(output).toContain("return a + 1;");
  });

  it("skips bindings captured by nested functions", () => {
    const output = fold("var a = 1;\nfunction f() { return a; }");

    expect(output).toContain("return a;");
  });

  it("skips programs with direct eval", () => {
    const output = fold('var a = 1;\neval("a = 2");\nuse(a);');

    expect(output).toContain("use(a);");
  });

  it("does not fold across a class static block", () => {
    const output = fold("var x = 0;\nclass C { static { x = 1; } }\nuse(x);");

    expect(output).toContain("use(x);");
  });

  it("folds reads that precede a class definition", () => {
    const output = fold("var x = 1;\nuse(x);\nclass C { static { x = 2; } }");

    expect(output).toContain("use(1);");
  });

  it("does not fold a duplicate declaration initializer", () => {
    const output = fold(
      'var b = "x";\nvar b = String(a), a = b + "x";\nuse(b);'
    );

    expect(output).toContain('b + "x"');
  });

  it("does not fold a read after an in-statement write", () => {
    const output = fold('var c = true;\nvar out = (c = "x", use(c));');

    expect(output).toContain("use(c)");
  });

  it("skips bindings whose global name is statically rewritten", () => {
    const output = fold("var a = 1;\nwindow.a = 2;\nuse(a);");

    expect(output).toContain("use(a);");
  });

  it("folds module-scoped vars despite a same-named global write", () => {
    const output = fold("var a = 1;\nwindow.a = 2;\nuse(a);\nexport {};");

    expect(output).toContain("use(1);");
  });

  it("ignores member writes to unrelated names", () => {
    const output = fold("var a = 1;\nobj.b = 2;\nuse(a);");

    expect(output).toContain("use(1);");
  });

  it("respects the replacement budget", () => {
    const output = fold("var a = 1;\nuse(a, a, a);", { maxReplacements: 1 });

    expect(output).toContain("use(1, a, a);");
  });

  it("does not fold a decoder call whose argument is rewritten through window", () => {
    // `var s` 在脚本中同时是全局属性；`window.s = ...` 会改写它。调用实参
    // 分支必须与标识符分支共用同一份全局别名证据。
    const code = [
      "var window = globalThis;",
      'var s = "aGVsbG8=";',
      'window.s = "eA==";',
      "var out = atob(s);",
      "out;",
    ].join("\n");

    const output = normalize(fold(code));

    expect(output).toContain("atob(s)");
    expect(execute(output)).toBe(execute(code));
  });

  it("does not fold a binding rewritten by Object.assign(globalThis, ...)", () => {
    const code = [
      "var log = [];",
      "function use(value) { log.push(value); }",
      "var s = 1;",
      "Object.assign(globalThis, { s: 2 });",
      "use(s);",
      "JSON.stringify(log);",
    ].join("\n");

    const output = normalize(fold(code));

    expect(output).toContain("use(s)");
    expect(execute(output)).toBe(execute(code));
    expect(execute(output)).toBe("[2]");
  });

  it("does not fold a binding rewritten by Reflect.set(globalThis, ...)", () => {
    const code = [
      "var log = [];",
      "function use(value) { log.push(value); }",
      "var s = 1;",
      'Reflect.set(globalThis, "s", 2);',
      "use(s);",
      "JSON.stringify(log);",
    ].join("\n");

    const output = normalize(fold(code));

    expect(output).toContain("use(s)");
    expect(execute(output)).toBe(execute(code));
    expect(execute(output)).toBe("[2]");
  });

  it("does not fold program-scope undefined / NaN / Infinity variables", () => {
    for (const name of ["undefined", "NaN", "Infinity"]) {
      const code = `var ${name} = "x"; var out = [${name}].join("");`;
      const output = normalize(fold(code));

      expect(output).toContain(`[${name}].join("")`);
      expect(execute(output)).toBe(execute(code));
    }
  });

  it("does not fold through a transitive global-object alias", () => {
    const code =
      'var a = "abc"; globalThis.a = "xyz"; var b = a; var out = b.split("").reverse().join("");';
    const output = normalize(fold(code));

    expect(output).toContain(".split(");
    expect(execute(output)).toBe(execute(code));
  });

  it("folds function-local undefined variables from their initializer", () => {
    const code =
      'function f() { var undefined = "x"; return [undefined].join(""); } f();';
    const output = normalize(fold(code));

    expect(output).toContain('return ["x"].join("");');
    expect(execute(output)).toBe("x");
  });

  it("does not fold array/object coercion when prototypes are tainted", () => {
    const code =
      'Array.prototype.join = function () { return "X"; }; var s = [] + ""; s;';
    const output = normalize(fold(code));

    expect(output).toContain("s;");
    expect(execute(output)).toBe(execute(code));
  });

  it("still folds primitive syntax constants when prototypes are tainted", () => {
    const code =
      'Array.prototype.join = function () { return "X"; }; var s = "ab" + "c"; s;';
    const output = normalize(fold(code));

    expect(output).toContain('"abc";');
  });

  it("does not fold through a computed global-object alias write", () => {
    const code =
      'var s = "abc"; var w = globalThis; var k = "s"; w[k] = "xyz"; s;';
    const output = normalize(fold(code));

    expect(output).toContain("s;");
    expect(execute(output)).toBe(execute(code));
  });

  it("does not fold a hoisted global rewritten by dynamic code", () => {
    const code =
      'function f() {} f = 1; globalThis[String.fromCharCode(101, 118, 97, 108)]("f = 2"); f;';
    const output = normalize(fold(code));

    expect(output).toContain("f;");
    expect(execute(output)).toBe(2);
  });

  it("does not prove destructured declaration bindings from their initializer", () => {
    const code = 'const [a] = "xy"; use(a);';
    const output = normalize(fold(code));

    expect(output).toContain("use(a)");
  });

  it("does not fold decoder calls when dynamic code may rewrite the global", () => {
    const cases = [
      {
        code: "Function(\"String.fromCharCode = function(){return 'X'}\")(); var x = String.fromCharCode(65); x;",
        call: "String.fromCharCode(65)",
        expected: "X",
      },
      {
        code: 'Function("decodeURIComponent = function(){return \'X\'}")(); var x = decodeURIComponent("%41"); x;',
        call: 'decodeURIComponent("%41")',
        expected: "X",
      },
    ];

    for (const { code, call, expected } of cases) {
      const output = normalize(fold(code));

      expect(output).toContain(call);
      expect(execute(output)).toBe(execute(code));
      expect(execute(output)).toBe(expected);
    }
  });
});
