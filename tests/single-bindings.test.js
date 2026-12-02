import vm from "node:vm";

import { transformSync } from "@babel/core";
import { describe, expect, it } from "vitest";

import { deobfuscate } from "../src/index.js";
import { normalizeSingleBindings } from "../src/restore/transformer/declaration/index.js";

function transform(code, options = {}) {
  return transformSync(code, {
    configFile: false,
    babelrc: false,
    sourceType: options.sourceType ?? "script",
    parserOpts: { allowReturnOutsideFunction: true },
    plugins: [normalizeSingleBindings()],
  }).code;
}

function normalize(code) {
  return code.replaceAll(/\s+/g, " ").trim();
}

function execute(code) {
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
