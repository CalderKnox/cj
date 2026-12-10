import { parse } from "@babel/parser";
import _traverse from "@babel/traverse";
import type { Binding, NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { accessPathOf, rootSymbolOf } from "@cj/analysis/op-symbol.js";
import { createBindingTable } from "@cj/analysis/references.js";
import { describe, expect, it } from "vitest";

const traverse = _traverse;

const defined = <T>(value: T | null | undefined) => {
  if (value == null) {
    throw new Error("expected a defined value");
  }

  return value;
};

function programOf(code: string) {
  const ast = parse(code, {
    sourceType: "unambiguous",
    allowReturnOutsideFunction: true,
  });
  let programPath: NodePath<t.Program> | null = null;

  traverse(ast, {
    Program(path: NodePath<t.Program>) {
      programPath = path;
      path.stop();
    },
  });

  // SAFETY: the Program visitor runs before traverse returns; TypeScript does
  // not observe assignments performed inside the visitor callback.
  const result = programPath as NodePath<t.Program> | null;

  if (result === null) {
    throw new Error("fixture has no Program");
  }

  return result;
}

function membersBySource(programPath: NodePath<t.Program>) {
  const found = new Map<
    string,
    NodePath<t.MemberExpression | t.OptionalMemberExpression>
  >();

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
    let inner: Binding | null | undefined = null;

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
    const aMember = defined(members.get("a.b"));
    const aKey = table.keyOf(aMember.scope.getBinding("a"), "a");

    expect(accessPathOf(aMember, table)).toBe(`a#${aKey}.b`);
    expect(accessPathOf(aMember.get("object"), table)).toBe(`a#${aKey}`);
    expect(accessPathOf(members.get("this.m"), table)).toBe("this.m");
    expect(accessPathOf(members.get("globalThis.document.cookie"), table)).toBe(
      "global:globalThis.document.cookie"
    );
    expect(accessPathOf(members.get("a[k]"), table)).toBe(`a#${aKey}[*]`);
    expect(accessPathOf(program.get("body.0"), table)).toBeNull();
  });

  it("returns the root symbol of an access path", () => {
    const program = programOf("function f(a) { return a.b.c; }");
    const table = createBindingTable();
    const member = defined(membersBySource(program).get("a.b.c"));
    const aKey = table.keyOf(member.scope.getBinding("a"), "a");

    expect(rootSymbolOf(member, table)).toEqual({
      name: "a",
      bindingKey: aKey,
    });
    expect(
      rootSymbolOf(programOf("this.m;").get("body.0.expression"), table)
    ).toEqual({ name: "this", bindingKey: "this" });
    expect(rootSymbolOf(program.get("body.0"), table)).toEqual({
      name: "<unknown>",
      bindingKey: null,
    });
  });
});
