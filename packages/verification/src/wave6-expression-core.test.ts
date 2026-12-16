import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { deobfuscate } from "@cj/restore/deobfuscate.js";
import { resolveConstantArray } from "@cj/restore/transformer/expression/constant-array.js";
import { decodeEncodedString } from "@cj/restore/transformer/expression/string-decoders.js";
import { callPureStringMethod } from "@cj/restore/transformer/expression/string-methods.js";
import { describe, expect, it } from "vitest";

import { normalize, runOutcome } from "./fixture-execution.js";

function resolveSpreadArray(code: string) {
  const ast = parse(code, { sourceType: "script" });
  let outcome = "unset";

  traverse(ast, {
    ArrayExpression(path: NodePath<t.ArrayExpression>) {
      if (
        !path.node.elements.some((element) => element?.type === "SpreadElement")
      ) {
        return;
      }

      try {
        const value = resolveConstantArray(path);

        outcome = value === null ? "null" : (JSON.stringify(value) ?? "null");
      } catch (error) {
        outcome = error instanceof Error ? error.name : "error";
      }
    },
  });

  return outcome;
}

describe("wave 6 expression core hardening", () => {
  it("does not fold captured bindings in destructuring defaults after getters", () => {
    const declaration = `
      var out = (function () {
        var a = 1;
        var result;
        var { x, y = a } = { get x() { a = 2; return 0; } };
        result = [y, a];
        return result;
      })();
      out;
    `;
    const declarationOutput = deobfuscate(declaration);

    expect(normalize(declarationOutput)).toContain("y = a");
    expect(runOutcome(declarationOutput)).toEqual(runOutcome(declaration));
    expect(runOutcome(declarationOutput).value).toEqual([2, 2]);

    const assignment = `
      var out = (function () {
        var a = 1;
        var x, y;
        ({ x, y = a } = { get x() { a = 2; return 0; } });
        return [y, a];
      })();
      out;
    `;
    const assignmentOutput = deobfuscate(assignment);

    expect(normalize(assignmentOutput)).toContain("y = a");
    expect(runOutcome(assignmentOutput)).toEqual(runOutcome(assignment));
    expect(runOutcome(assignmentOutput).value).toEqual([2, 2]);
  });

  it("does not fold captured destructuring computed keys after getters", () => {
    const declaration = `
      var out = (function () {
        var key = "a";
        var source = {
          get x() { key = "b"; return 0; },
          b: 7,
        };
        var { x, [key]: value } = source;
        return [key, value];
      })();
      out;
    `;
    const declarationOutput = deobfuscate(declaration);

    expect(normalize(declarationOutput)).toContain("[key]: value");
    expect(runOutcome(declarationOutput)).toEqual(runOutcome(declaration));
    expect(runOutcome(declarationOutput).value).toEqual(["b", 7]);

    const assignment = `
      var out = (function () {
        var key = "a";
        var source = {
          get x() { key = "b"; return 0; },
          b: 7,
        };
        var value;
        ({ x, [key]: value } = source);
        return [key, value];
      })();
      out;
    `;
    const assignmentOutput = deobfuscate(assignment);

    expect(normalize(assignmentOutput)).toContain("[key]: value");
    expect(runOutcome(assignmentOutput)).toEqual(runOutcome(assignment));
    expect(runOutcome(assignmentOutput).value).toEqual(["b", 7]);
  });

  it("does not commit right-hand writes on short-circuited logical assignments", () => {
    const cases = [
      { statement: "obj.x ||= (a = 2);", initializer: "x: 1" },
      { statement: "obj.x &&= (a = 2);", initializer: "x: 0" },
      { statement: "obj.x ??= (a = 2);", initializer: "x: 1" },
    ];

    for (const { statement, initializer } of cases) {
      const code = `
        var out = (function () {
          var obj = { ${initializer} };
          var a = 0;
          ${statement}
          return a;
        })();
        out;
      `;
      const output = normalize(deobfuscate(code, { hybridFold: false }));

      expect(output).toContain("return a;");
      expect(runOutcome(output)).toEqual(runOutcome(code));
      expect(runOutcome(output).value).toBe(0);
    }

    const executed = `
      var out = (function () {
        var obj = { x: 1 };
        var a = 0;
        obj.x &&= (a = 2);
        return a;
      })();
      out;
    `;
    const executedOutput = deobfuscate(executed, { hybridFold: false });

    expect(runOutcome(executedOutput)).toEqual(runOutcome(executed));
    expect(runOutcome(executedOutput).value).toBe(2);
  });

  it("does not commit right-hand writes for immutable name logical assignments", () => {
    const code = `
      var out = (function f() {
        var a = 0;
        f ||= (a = 2);
        f ??= (a = 3);
        return a;
      })();
      out;
    `;
    const output = deobfuscate(code, { hybridFold: false });

    expect(normalize(output)).toContain("return a;");
    expect(runOutcome(output)).toEqual(runOutcome(code));
    expect(runOutcome(output).value).toBe(0);
  });

  it("refuses RegExp desugaring under dynamic code or with", () => {
    const dynamic = `
      new Function("globalThis.RegExp = function () { return /X/; };")();
      var out = new RegExp("abc");
      out.source;
    `;
    const withCode = `
      with ({}) {}
      var out = new RegExp("abc");
      out.source;
    `;

    for (const code of [dynamic, withCode]) {
      const output = normalize(deobfuscate(code));

      expect(output).toContain('new RegExp("abc")');
    }
  });

  it("refuses string methods that would allocate oversized results", () => {
    expect(callPureStringMethod("repeat", "a", [2_000_000])).toEqual({
      ok: false,
    });
    expect(callPureStringMethod("padStart", "a", [2_000_000, "b"])).toEqual({
      ok: false,
    });
    expect(callPureStringMethod("padEnd", "a", [2_000_000, "b"])).toEqual({
      ok: false,
    });
    expect(callPureStringMethod("repeat", "ab", [3])).toEqual({
      ok: true,
      value: "ababab",
    });
    expect(callPureStringMethod("padStart", "ab", [4, "x"])).toEqual({
      ok: true,
      value: "xxab",
    });

    const code = 'var out = "x".padStart(2000000, "y"); out;';
    const output = deobfuscate(code, { hybridFold: false });

    expect(normalize(output)).toContain("padStart");
    expect(runOutcome(output)).toEqual(runOutcome(code));
  });

  it("hardens constant array slice and helper resolution", () => {
    expect(resolveSpreadArray("var T = [1, 2, 3]; [...T.slice(1n)];")).toBe(
      "null"
    );
    expect(
      resolveSpreadArray(
        "const T = [1, 2]; const h = (a, b) => T.slice(a, b); [...h(0, 1)];"
      )
    ).toBe("[1]");
    expect(
      resolveSpreadArray(
        "const T = [1, 2]; const h = async (a, b) => T.slice(a, b); [...h(0, 1)];"
      )
    ).toBe("null");
    expect(resolveSpreadArray("const [T] = [[1, 2]]; [...T];")).toBe("null");
  });

  it("rejects malformed numeric HTML entities", () => {
    expect(decodeEncodedString("&#12a;&amp;")).toBeNull();
    expect(decodeEncodedString("&#xD800;&amp;")).toBeNull();
    expect(decodeEncodedString("&unknown;&amp;")).toBeNull();
    expect(decodeEncodedString("&#65;&#x42;&#X43;")).toBe("ABC");
  });

  it("does not decode module resolution specifiers", () => {
    const code =
      'require.resolve("aGVsbG8="); require["resolve"]("aGVsbG8="); module.require("aGVsbG8="); import.meta.resolve("aGVsbG8=");';
    const output = normalize(
      deobfuscate(code, { decodeStrings: true, sourceType: "module" })
    );

    expect(output).not.toContain('"hello"');
    expect(output.match(/aGVsbG8=/g)).toHaveLength(4);

    const decoded = normalize(
      deobfuscate('var out = "aGVsbG8="; out;', { decodeStrings: true })
    );

    expect(decoded).toContain('var out = "hello"');
  });
});
