import type { InputOptions } from "@babel/core";
import { generate } from "@babel/generator";
import { parse } from "@babel/parser";
import { inlineIifeExpression } from "@cj/restore/iife-reduction.js";
import { mergeDeclarationAndAssignment } from "@cj/restore/transformer/declaration/index.js";
import {
  convertExpressionsToIf,
  splitSequences,
} from "@cj/restore/transformer/statement/index.js";
import {
  collectCandidates,
  reduceVerified,
} from "@cj/restore/verified-reduction.js";
import { describe, expect, it } from "vitest";

import { execute, normalize } from "./fixture-execution.js";
import { asPluginItem, transformCode } from "./restore/pass-fixtures.js";

function transformPass(
  code: string,
  plugin: { name?: string; visitor?: unknown },
  parserOpts: NonNullable<InputOptions["parserOpts"]> = {}
) {
  return transformCode(code, {
    configFile: false,
    babelrc: false,
    sourceType: "script",
    parserOpts: { allowReturnOutsideFunction: true, ...parserOpts },
    plugins: [asPluginItem(plugin)],
  });
}

function parseExpression(code: string) {
  const file = parse(`var __result = (${code});`, {
    sourceType: "script",
  });
  const statement = file.program.body[0];

  if (!statement || statement.type !== "VariableDeclaration") {
    throw new Error("expected a variable declaration fixture");
  }

  const declarator = statement.declarations[0];

  if (!declarator?.init) {
    throw new Error("expected an initializer expression fixture");
  }

  return declarator.init;
}

function inlineOutput(code: string) {
  const expression = inlineIifeExpression(parseExpression(code));
  return expression ? generate(expression).code : null;
}

function candidateKinds(code: string) {
  return collectCandidates(code).map((candidate) => candidate.kind);
}

describe("wave7 split-sequences lexical for-head TDZ", () => {
  it("refuses to hoist a lexical for-head initializer sequence", () => {
    const input =
      "function f() { let x = 0; for (let x = (x = 1, 2); false;) {} return x; }";
    const output = transformPass(input, splitSequences());

    expect(normalize(output)).toContain("for (let x = (x = 1, 2); false;) {}");
    expect(normalize(output)).not.toContain("x = 1;");
  });

  it("refuses to hoist a lexical for-head call sequence", () => {
    const input = "function f() { for (let x = (g(), 2); false;) {} }";
    const output = transformPass(input, splitSequences());

    expect(normalize(output)).toContain("for (let x = (g(), 2); false;) {}");
    expect(normalize(output)).not.toContain("g();");
  });

  it("still splits a plain expression for-head initializer", () => {
    const input = "function f(a) { for ((g(a), a); false;) {} }";
    const output = transformPass(input, splitSequences());

    expect(normalize(output)).toContain("g(a); for (a; false;) {}");
  });

  it("preserves TDZ behavior for a statement-list let initializer", () => {
    const input =
      "(function () { let x = 0; { let x = (x = 1, 2); } return x; })()";
    const output = transformPass(input, splitSequences());

    expect(execute(output)).toEqual(execute(input));
  });
});

describe("wave7 IIFE var-to-let TDZ hardening", () => {
  it.each([
    "(function () { console.log(typeof x); var x; })(); var keep = 1; keep;",
    "(function () { x = 1; var x; console.log(x); })(); var keep = 1; keep;",
    "(function () { var x = (x, 1); console.log(x); })(); var keep = 1; keep;",
  ])("refuses to unwrap a var read before declaration: %s", async (code) => {
    const kinds = candidateKinds(code);

    expect(kinds).not.toContain("unwrap-iife");
    expect(kinds).not.toContain("unwrap-iife-return");

    const result = await reduceVerified(code, { original: code });

    expect(result.code).toContain("function");
    expect(result.code).not.toContain("let x");
  });

  it("statically refuses caught-TDZ var conversion even when replay agrees", async () => {
    const code =
      "(function () { try { typeof x; } catch (error) {} var x = 1; })(); var keep = 1; keep;";
    const kinds = candidateKinds(code);

    expect(kinds).not.toContain("unwrap-iife");

    const result = await reduceVerified(code, { original: code });

    expect(result.code).not.toContain("let x");
    expect(result.audit.attempts).not.toContainEqual(
      expect.objectContaining({ kind: "unwrap-iife", status: "accepted" })
    );
  });

  it("accepts a declaration-first var conversion", async () => {
    const code =
      "(function () { var x = 1; console.log(x); })(); var keep = 1; keep;";
    const kinds = candidateKinds(code);

    expect(kinds).toContain("unwrap-iife");

    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).toContain("let x = 1");
  });

  it("refuses hoisting a let initializer because of TDZ timing", async () => {
    const code = "let x = (function () { console.log(1); return 2; })(); x;";
    const kinds = candidateKinds(code);

    expect(kinds).not.toContain("hoist-iife-initializer");

    const result = await reduceVerified(code, { original: code });

    expect(result.code).toContain("function");
  });

  it("still hoists a var initializer", async () => {
    const code = "var x = (function () { console.log(1); return 2; })(); x;";
    const kinds = candidateKinds(code);

    expect(kinds).toContain("hoist-iife-initializer");

    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
  });
});

describe("wave7 IIFE parameter materialization", () => {
  it("refuses duplicate parameters", () => {
    expect(inlineOutput("(function (a, a) { return a; })(1, 2)")).toBeNull();

    const kinds = candidateKinds(
      "var x = (function (a, a) { return a; })(1, 2); x;"
    );

    expect(kinds).not.toContain("inline-iife-expression");
    expect(kinds).not.toContain("hoist-iife-initializer");
  });

  it("refuses arguments that shadow or reorder parameter bindings", async () => {
    const code =
      "var a = 1; var b = 2; (function (a, b) { console.log(a, b); })(b, a);";
    const kinds = candidateKinds(code);

    expect(kinds).not.toContain("unwrap-iife");

    const result = await reduceVerified(code, { original: code });

    expect(result.code).toContain("function");
  });

  it("refuses direct eval in an argument expression", () => {
    const code = "var a = 1; (function (a) { console.log(a); })(eval('a'));";
    const kinds = candidateKinds(code);

    expect(kinds).not.toContain("unwrap-iife");
  });

  it("refuses hoisting an initializer whose arguments reference parameter names", () => {
    const code =
      "var a = 1; var b = 2; var x = (function (a, b) { return a * 10 + b; })(b, a); x;";
    const candidates = collectCandidates(code);

    expect(
      candidates.some(
        (candidate) =>
          candidate.kind === "hoist-iife-initializer" && candidate.label === "x"
      )
    ).toBe(false);
  });
});

describe("wave7 IIFE inline parameter substitution", () => {
  it.each([
    "(function (a) { return a = 2; })(1)",
    "(function (a) { return ++a; })(1)",
    "(function (a) { return a++; })(1)",
    "(function (a) { return a += 1; })(1)",
    "(function (a) { return ({ b: a } = { b: 3 }); })(1)",
    "(function (a) { return ({ a } = { a: 3 }); })(1)",
    "(function (a) { return [a] = [2]; })(1)",
    "(function (a) { return delete a; })(1)",
    "(function (a) { return a(); })(1)",
    "(function (a) { return a?.(); })(1)",
    "(function (a) { return new a(); })(1)",
    "(function (a) { return a`x`; })(1)",
  ])("refuses unsafe parameter use: %s", (code) => {
    expect(inlineOutput(code)).toBeNull();
  });

  it("still substitutes plain reads and shorthand properties", () => {
    expect(inlineOutput("(function (a) { return a + 1; })(1)")).toBe("1 + 1");
    expect(inlineOutput("(function (a) { return typeof a; })(1)")).toBe(
      "typeof 1"
    );
    expect(inlineOutput("(function (a) { return { a }; })(1)")).toContain(
      "a: 1"
    );
  });

  it("does not discover inline candidates for write or update uses", () => {
    const kinds = candidateKinds(
      "console.log((function (a) { return ++a; })(1));"
    );

    expect(kinds).not.toContain("inline-iife-expression");
  });
});

describe("wave7 declaration let merge TDZ hardening", () => {
  const input =
    "function f() { captured = () => a; let a; a = typeof b; let b = 1; }";

  it("refuses merging a let initializer that reads a later lexical binding", () => {
    const output = transformPass(
      input,
      mergeDeclarationAndAssignment({ maxPasses: 1 })
    );

    expect(normalize(output)).toContain("let a;");
    expect(normalize(output)).toContain("a = typeof b;");
    expect(normalize(output)).not.toContain("let a = typeof b");
  });

  it("still merges a static parameter read", () => {
    const output = transformPass(
      "function f(value) { let a; a = value; return a; }",
      mergeDeclarationAndAssignment({ maxPasses: 1 })
    );

    expect(normalize(output)).toContain("let a = value;");
  });

  it("preserves escaped-closure TDZ observation", () => {
    const program = `
let captured;
function f() {
  captured = () => a;
  let a;
  a = typeof b;
  let b = 1;
}
let first;
try { f(); } catch (error) { first = error.name; }
let second;
try { second = String(captured()); } catch (error) { second = error.name; }
[first, second].join("|");
`;
    const output = transformPass(
      program,
      mergeDeclarationAndAssignment({ maxPasses: 1 })
    );

    expect(execute(output)).toEqual(execute(program));
  });
});

describe("wave7 expression-to-if directive guard", () => {
  it("keeps a parenthesized prologue string inside a sequence unsplit", () => {
    const code = 'function f() { ("use strict", g()); }';
    const output = transformPass(code, convertExpressionsToIf());

    expect(normalize(output)).toContain('"use strict", g();');
  });

  it("still converts a logical expression statement", () => {
    const output = transformPass(
      "function f(a) { a && g(); }",
      convertExpressionsToIf()
    );

    expect(normalize(output)).toContain("if (a) g();");
  });
});
