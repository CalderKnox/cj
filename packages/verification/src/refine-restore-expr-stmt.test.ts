import babelGenerate from "@babel/generator";
import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { transformSync } from "@cj/core/utils/babel.js";
import { deobfuscate } from "@cj/restore/deobfuscate.js";
import { createStats } from "@cj/restore/model/stats.js";
import type { TransformStats } from "@cj/restore/model/stats.js";
import { collectUnobservableEffectStarts } from "@cj/restore/reduction-observability.js";
import type { DecoderTaint } from "@cj/restore/transformer/expression/decoder-safety-constants.js";
import { isSandboxSafeFunction } from "@cj/restore/transformer/expression/decoder-safety.js";
import { foldHybridConstants } from "@cj/restore/transformer/expression/fold-hybrid-constants.js";
import { runEs6SyntaxPass } from "@cj/restore/transformer/syntax/es6.js";
import { describe, expect, it } from "vitest";

import { execute, normalize } from "./fixture-execution.js";

interface ProgramPathHolder {
  path: NodePath<t.Program> | null;
}

interface FunctionPathHolder {
  path: NodePath<t.Function> | null;
}

const CLEAN_TAINT: DecoderTaint = {
  tainted: new Set<string>(),
  prototypeTainted: new Set<string>(),
  hasDirectEval: false,
  hasDynamicCode: false,
  hasWith: false,
};

function parseProgram(code: string) {
  return parse(code, {
    sourceType: "script",
    allowReturnOutsideFunction: true,
  });
}

function runEs6(code: string) {
  const stats = createStats();
  const ast = parseProgram(code);
  const holder: ProgramPathHolder = { path: null };

  traverse(ast, {
    Program(path) {
      path.scope.crawl();
      holder.path = path;
      path.stop();
    },
  });

  if (!holder.path) {
    throw new Error("expected a Program path");
  }

  runEs6SyntaxPass(holder.path, stats);

  return { code: babelGenerate(ast).code, stats };
}

function decisionsOf(stats: TransformStats, kind: string) {
  return stats.decisions.entries
    .filter((entry) => entry.kind === kind)
    .map((entry) => ({
      verdict: entry.verdict,
      check: entry.check,
      code: entry.code,
    }));
}

function firstFunction(code: string) {
  const ast = parseProgram(code);
  const holder: FunctionPathHolder = { path: null };

  traverse(ast, {
    Function(path: NodePath<t.Function>) {
      holder.path = path;
      path.stop();
    },
  });

  if (!holder.path) {
    throw new Error("expected a function path");
  }

  return holder.path;
}

function foldHybrid(code: string) {
  const result = transformSync(code, {
    filename: "input.js",
    sourceType: "unambiguous",
    plugins: [() => foldHybridConstants()],
  });

  if (result?.code == null) {
    throw new Error("hybrid fold produced no code");
  }

  return result.code;
}

describe("object destructuring with non-identifier keys", () => {
  it("accepts quoted and numeric member keys without losing the pattern", () => {
    const input = `(function () {
      const o = { "a-b": 1, 7: 2 };
      const a = o["a-b"], b = o[7];
      return a + b;
    })();`;
    const { code, stats } = runEs6(input);

    expect(decisionsOf(stats, "destructure")).toEqual([
      {
        verdict: "accept",
        check: "static-data-source",
        code: "object",
      },
    ]);
    expect(normalize(code)).toContain('const { "a-b": a, 7: b } = o;');
    expect(execute(code)).toEqual(execute(input));
  });

  it("still preserves identifier-key shorthand when key equals target", () => {
    const input = `(function () {
      const o = { x: 1, y: 2 };
      const x = o.x, b = o.y;
      return x + b;
    })();`;
    const { code, stats } = runEs6(input);

    expect(decisionsOf(stats, "destructure")).toEqual([
      {
        verdict: "accept",
        check: "static-data-source",
        code: "object",
      },
    ]);
    expect(normalize(code)).toContain("const { x, y: b } = o;");
    expect(execute(code)).toEqual(execute(input));
  });

  it("rejects a dynamic member key alongside a static one", () => {
    const input = `(function () {
      const o = { "a-b": 1, c: 2 };
      const a = o["a-b"], b = o[k];
      return a + b;
    })();`;
    const { code, stats } = runEs6(input);

    expect(decisionsOf(stats, "destructure")).toEqual([
      {
        verdict: "reject",
        check: "supported-shape",
        code: "non-static-key",
      },
    ]);
    expect(normalize(code)).toContain('const a = o["a-b"]');
  });
});

describe("var arguments does not shadow the implicit arguments object", () => {
  it("skips local constant propagation for a mapped arguments write", () => {
    const input = `function f(a) {
      var arguments;
      a = "ab";
      arguments[0] = "zz";
      return a.slice(0, 1);
    }
    f("a");`;
    const output = normalize(deobfuscate(input));

    expect(output).toContain("a.slice(0, 1)");
    expect(execute(output)).toEqual(execute(input));
    expect(execute(output)).toEqual({ ok: true, value: "z" });
  });

  it("still folds the same function without arguments aliasing", () => {
    const input = `function f(a) {
      a = "ab";
      return a.slice(0, 1);
    }
    f("a");`;
    const output = normalize(deobfuscate(input));

    expect(output).toContain('return "a";');
    expect(execute(output)).toEqual(execute(input));
  });

  it("treats a real parameter shadow as a non-arguments binding", () => {
    const input = `function f(arguments) {
      arguments = "ab";
      return arguments.slice(0, 1);
    }
    f("x");`;
    const output = normalize(deobfuscate(input));

    expect(output).toContain('return "a";');
    expect(execute(output)).toEqual(execute(input));
  });

  it("keeps the decoder mapped-arguments guard active with var arguments", () => {
    const unsafe = firstFunction(
      "function dec(x) { var arguments; arguments[0] = 'z'; return x; }"
    );
    const safe = firstFunction(
      "function dec() { var arguments; return arguments.length; }"
    );
    const shadowed = firstFunction(
      "function dec(arguments) { return arguments.length; }"
    );

    expect(
      isSandboxSafeFunction(unsafe, CLEAN_TAINT, null, {
        allowArguments: true,
      })
    ).toBe(false);
    expect(
      isSandboxSafeFunction(safe, CLEAN_TAINT, null, {
        allowArguments: true,
      })
    ).toBe(true);
    expect(
      isSandboxSafeFunction(shadowed, CLEAN_TAINT, null, {
        allowArguments: true,
      })
    ).toBe(true);
  });

  it("disables hybrid folding when var arguments keeps implicit arguments", () => {
    const input = `function g() {
      var arguments;
      return arguments[0];
    }
    var a = 1;
    use(a);`;
    const output = normalize(foldHybrid(input));

    expect(output).toContain("use(a);");
  });

  it("still folds hybrid constants when no implicit arguments is referenced", () => {
    const output = normalize(foldHybrid("var a = 1;\nuse(a);"));

    expect(output).toContain("use(1);");
  });
});

describe("script-global object bindings are observable from outside", () => {
  it("rejects optional-chain recovery over a top-level script var", () => {
    const { code, stats } = runEs6("var a = { b: 1 }; console.log(a && a.b);");

    expect(decisionsOf(stats, "optional-chain")).toEqual([
      {
        verdict: "reject",
        check: "static-receiver",
        code: "global-alias",
      },
    ]);
    expect(normalize(code)).toContain("a && a.b");
  });

  it("rejects template recovery over a top-level script var", () => {
    const { code, stats } = runEs6('var s = "x"; console.log("a" + s);');

    expect(decisionsOf(stats, "template-literal")).toEqual([
      {
        verdict: "reject",
        check: "string-operand",
        code: "global-alias",
      },
    ]);
    expect(normalize(code)).toContain('"a" + s');
  });

  it("still converts a top-level script const receiver", () => {
    const { code, stats } = runEs6(
      "const a = { b: 1 }; console.log(a && a.b);"
    );

    expect(decisionsOf(stats, "optional-chain")).toEqual([
      {
        verdict: "accept",
        check: "static-receiver",
        code: "object",
      },
    ]);
    expect(normalize(code)).toContain("a?.b");
  });
});

describe("reduction observability computed static keys", () => {
  it("tracks hidden accessors through computed static callee and member keys", () => {
    const code = [
      "var sink = {};",
      "var holder = {",
      "  get trap() {",
      '    Object["defineProperty"](sink, "secret", { value: 1 });',
      "    return 2;",
      "  },",
      "};",
      "function wrapper() {",
      "  const value = holder[`trap`];",
      "  return value + 1;",
      "}",
      "wrapper();",
      "sink.visible = 1;",
      '"done";',
    ].join("\n");
    const ast = parseProgram(code);
    const { starts } = collectUnobservableEffectStarts(ast);
    const accessStart = code.indexOf("holder[`trap`]");
    const callStart = code.indexOf("wrapper();");

    expect(accessStart).toBeGreaterThan(-1);
    expect(starts).toContain(accessStart);
    expect(starts).toContain(callStart);
  });

  it("tracks hidden accessors through computed numeric member keys", () => {
    const code = [
      "var sink = {};",
      "var holder = {",
      '  get 0() { Object.defineProperty(sink, "secret", { value: 1 }); return 2; },',
      "};",
      "function wrapper() { return holder[0]; }",
      "wrapper();",
      '"done";',
    ].join("\n");
    const ast = parseProgram(code);
    const { starts } = collectUnobservableEffectStarts(ast);
    const accessStart = code.indexOf("holder[0]");
    const callStart = code.indexOf("wrapper();");

    expect(accessStart).toBeGreaterThan(-1);
    expect(starts).toContain(accessStart);
    expect(starts).toContain(callStart);
  });

  it.each([
    [
      'Object["values"]',
      'function trigger() { return Object["values"](holder); }',
    ],
    [
      'Object["entries"]',
      'function trigger() { return Object["entries"](holder); }',
    ],
    [
      'JSON["stringify"]',
      'function trigger() { return JSON["stringify"](holder); }',
    ],
    [
      'Object["assign"]',
      'function trigger() { return Object["assign"](target, holder); }',
    ],
    [
      'Reflect["set"]',
      'function trigger() { return Reflect["set"](holder, "trap", 1); }',
    ],
  ])(
    "tracks hidden accessors through computed builtin callee %s",
    (_callee, trigger) => {
      const code = [
        "var sink = {};",
        "var target = {};",
        "var holder = {",
        "  get trap() {",
        '    Object.defineProperty(sink, "secret", { value: 1 });',
        "    return 2;",
        "  },",
        "  set trap(value) {",
        '    Object.defineProperty(sink, "other", { value: value });',
        "  },",
        "};",
        trigger,
        "trigger();",
        '"done";',
      ].join("\n");
      const ast = parseProgram(code);
      const { starts } = collectUnobservableEffectStarts(ast);

      expect(starts).toContain(code.indexOf("trigger();"));
    }
  );

  it("keeps computed static keys without accessors unaffected", () => {
    const code =
      'const obj = {}; Object["defineProperty"](obj, "x", { value: 1 }); obj[`x`];';
    const ast = parseProgram(code);
    const { starts } = collectUnobservableEffectStarts(ast);
    const callStart = code.indexOf('Object["defineProperty"]');
    const accessStart = code.indexOf("obj[`x`]");

    expect(callStart).toBeGreaterThan(-1);
    expect(accessStart).toBeGreaterThan(-1);
    expect(starts).toContain(callStart);
    expect(starts).not.toContain(accessStart);
  });

  it("accepts computed key reads without effectful writes", () => {
    const code = 'const obj = {}; obj[`x`]; obj[0]; Object["values"](obj);';
    const ast = parseProgram(code);
    const { starts, unresolvedStarts } = collectUnobservableEffectStarts(ast);

    expect(starts).toEqual([]);
    expect(unresolvedStarts).toEqual([]);
  });

  it("tracks hidden accessors through dynamic computed member keys", () => {
    const code = [
      "var sink = {};",
      "var holder = {",
      "  get trap() {",
      '    Object.defineProperty(sink, "secret", { value: 1 });',
      "    return 2;",
      "  },",
      "};",
      'var k = "trap";',
      "function wrapper() { return holder[k]; }",
      "wrapper();",
      '"done";',
    ].join("\n");
    const ast = parseProgram(code);
    const { starts } = collectUnobservableEffectStarts(ast);
    const accessStart = code.indexOf("holder[k]");
    const callStart = code.indexOf("wrapper();");

    expect(accessStart).toBeGreaterThan(-1);
    expect(callStart).toBeGreaterThan(-1);
    expect(starts).toContain(accessStart);
    expect(starts).toContain(callStart);
  });

  it("keeps dynamic computed keys on objects without accessors unaffected", () => {
    const code = [
      "var sink = {};",
      "var holder = {",
      "  get trap() {",
      '    Object.defineProperty(sink, "secret", { value: 1 });',
      "    return 2;",
      "  },",
      "};",
      "var plain = { value: 1 };",
      'var k = "value";',
      "function wrapper() { return plain[k]; }",
      "wrapper();",
      '"done";',
    ].join("\n");
    const ast = parseProgram(code);
    const { starts } = collectUnobservableEffectStarts(ast);
    const accessStart = code.indexOf("plain[k]");
    const callStart = code.indexOf("wrapper();");

    expect(accessStart).toBeGreaterThan(-1);
    expect(callStart).toBeGreaterThan(-1);
    expect(starts).not.toContain(accessStart);
    expect(starts).not.toContain(callStart);
  });
});

describe("es6 loop-body var bindings keep cross-iteration state", () => {
  it("refuses an uninitialized loop-body var read across iterations", () => {
    const input = `(function () {
      var out = [];
      for (var i = 0; i < 2; i++) {
        var x;
        out.push(x);
        x = i;
      }
      return out;
    })();`;
    const { code, stats } = runEs6(input);

    expect(decisionsOf(stats, "modernize-binding")).toContainEqual({
      verdict: "reject",
      check: "loop-binding",
      code: "loop-closure",
    });
    expect(normalize(code)).toContain("var x;");
    expect(execute(code)).toEqual(execute(input));
  });

  it("accepts an uninitialized loop-body var with no observable reads", () => {
    const input = `(function () {
      var count = 0;
      for (var i = 0; i < 2; i++) {
        var scratch;
        scratch = i;
        count += 1;
      }
      return count;
    })();`;
    const { code, stats } = runEs6(input);

    expect(decisionsOf(stats, "modernize-binding")).toContainEqual({
      verdict: "accept",
      check: "function-local-binding",
      code: "let",
    });
    expect(normalize(code)).toContain("let scratch;");
    expect(execute(code)).toEqual(execute(input));
  });
});
