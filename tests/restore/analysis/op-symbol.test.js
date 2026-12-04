import { parse } from "@babel/parser";
import _traverse from "@babel/traverse";
import { describe, expect, it } from "vitest";

import {
  accessPathOf,
  rootSymbolOf,
} from "../../../src/restore/analysis/op-symbol.js";
import { createBindingTable } from "../../../src/restore/analysis/references.js";

const traverse = _traverse.default ?? _traverse;

function programOf(code) {
  const ast = parse(code, {
    sourceType: "unambiguous",
    allowReturnOutsideFunction: true,
  });
  let programPath = null;

  traverse(ast, {
    Program(path) {
      programPath = path;
      path.stop();
    },
  });

  return programPath;
}

function membersBySource(programPath) {
  const found = new Map();

  programPath.traverse({
    MemberExpression(path) {
      found.set(path.toString(), path);
    },
    OptionalMemberExpression(path) {
      found.set(path.toString(), path);
    },
  });

  return found;
}

describe("op-symbol", () => {
  it("assigns bare, stable binding keys and global fallbacks", () => {
    const program = programOf("const x = 1; { const x = 2; x; } x;");
    const table = createBindingTable();
    const outer = program.scope.getBinding("x");
    let inner = null;

    program.traverse({
      BlockStatement(path) {
        inner = path.scope.getBinding("x");
      },
    });

    const outerKey = table.keyOf(outer, "x");
    const innerKey = table.keyOf(inner, "x");

    expect(outerKey).toMatch(/^b\d+$/);
    expect(innerKey).toMatch(/^b\d+$/);
    expect(innerKey).not.toBe(outerKey);
    expect(table.keyOf(outer, "x")).toBe(outerKey);
    expect(table.keyOf(null, "console")).toBe("global:console");
  });

  it("composes access paths with binding keys and wildcard members", () => {
    const program = programOf(
      "function f(a, k) { a.b; this.m; globalThis.document.cookie; a[k]; }"
    );
    const table = createBindingTable();
    const members = membersBySource(program);
    const aMember = members.get("a.b");
    const aKey = table.keyOf(aMember.scope.getBinding("a"), "a");

    expect(accessPathOf(aMember, table)).toBe(`a#${aKey}.b`);
    expect(accessPathOf(aMember.get("object"), table)).toBe(`a#${aKey}`);
    expect(accessPathOf(members.get("this.m"), table)).toBe("this.m");
    expect(accessPathOf(members.get("globalThis.document.cookie"), table)).toBe(
      "global:globalThis.document.cookie"
    );
    expect(accessPathOf(members.get("a[k]"), table)).toBe(`a#${aKey}[*]`);
    expect(
      accessPathOf({ node: { type: "NumericLiteral" } }, table)
    ).toBeNull();
  });

  it("returns the root symbol of an access path", () => {
    const program = programOf("function f(a) { return a.b.c; }");
    const table = createBindingTable();
    const member = membersBySource(program).get("a.b.c");
    const aKey = table.keyOf(member.scope.getBinding("a"), "a");

    expect(rootSymbolOf(member, table)).toEqual({
      name: "a",
      bindingKey: aKey,
    });
    expect(
      rootSymbolOf(programOf("this.m;").get("body.0.expression"), table)
    ).toEqual({ name: "this", bindingKey: "this" });
    expect(rootSymbolOf({ node: { type: "NumericLiteral" } }, table)).toEqual({
      name: "<unknown>",
      bindingKey: null,
    });
  });
});
