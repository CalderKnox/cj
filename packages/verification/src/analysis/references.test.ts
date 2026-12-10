import { parse } from "@babel/parser";
import _traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import type { FunctionCFG } from "@cj/analysis/cfg.js";
import {
  createBindingTable,
  extractReferences,
  accessPathOf,
  isDeadBinding,
  isDirectFunctionBody,
} from "@cj/analysis/references.js";
import { describe, expect, it } from "vitest";

import { buildFixture, findFunction } from "./helpers.js";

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

function functionOf(functions: FunctionCFG[], name: string | null) {
  return defined(findFunction(functions, name));
}

describe("dead binding predicates", () => {
  it("treats unreferenced bindings as dead", () => {
    const program = programOf("var used = 1; used; var dead = 2;");

    expect(isDeadBinding(program.scope.getBinding("dead"))).toBe(true);
    expect(isDeadBinding(program.scope.getBinding("used"))).toBe(false);
  });

  it("rejects bindings with constant violations", () => {
    const program = programOf("var x = 1; x = 2;");

    expect(isDeadBinding(program.scope.getBinding("x"))).toBe(false);
  });

  it("recognizes direct function bodies only", () => {
    const declarations = new Map<string, NodePath<t.FunctionDeclaration>>();
    const ast = parse(
      "function outer() { function inner() {} } { function blockLevel() {} }",
      { sourceType: "unambiguous" }
    );

    traverse(ast, {
      FunctionDeclaration(path) {
        declarations.set(defined(path.node.id).name, path);
      },
    });

    expect(isDirectFunctionBody(declarations.get("inner"))).toBe(true);
    expect(isDirectFunctionBody(declarations.get("blockLevel"))).toBe(false);
  });
});

describe("references", () => {
  it("records declarations, params and var hoists separately from entry defs", () => {
    const fixture = buildFixture(
      `function f(a) { var x = 1; let y; const z = 3; return x + y + z + a; }`
    );

    const cfg = functionOf(fixture.functions, "f");
    const index = extractReferences(cfg);

    expect(index.entryDefs.map((def) => `${def.name}:${def.defKind}`)).toEqual(
      expect.arrayContaining(["a:param", "x:var-hoist"])
    );
    expect(index.defs.map((def) => `${def.name}:${def.defKind}`)).toEqual(
      expect.arrayContaining(["x:var", "y:let", "z:const"])
    );
  });

  it("classifies reads and writes with stable access paths", () => {
    const fixture = buildFixture(
      `function f(o) { o.value = 1; o.value += 2; return o.value; }`
    );

    const cfg = functionOf(fixture.functions, "f");
    const index = extractReferences(cfg);

    expect(index.writes.map((write) => write.accessPath)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^o#b\d+\.value$/)])
    );
    expect(
      index.reads.some((read) => read.accessPath?.endsWith(".value"))
    ).toBe(true);
    expect(index.writes.some((write) => write.operator === "+=")).toBe(true);
    expect(
      index.reads.some(
        (read) => read.operator === null && read.accessPath?.endsWith(".value")
      )
    ).toBe(true);
  });

  it("keeps shadowed bindings distinct", () => {
    const fixture = buildFixture(`
      function outer(x) { function inner(x) { return x; } return x + inner(1); }
    `);

    const outer = functionOf(fixture.functions, "outer");
    const inner = functionOf(fixture.functions, "inner");
    const table = createBindingTable();
    const outerIndex = extractReferences(outer, table);
    const innerIndex = extractReferences(inner, table);

    const outerKeys = new Set(
      outerIndex.entryDefs.map((def) => def.bindingKey)
    );

    const innerKeys = new Set(
      innerIndex.entryDefs.map((def) => def.bindingKey)
    );

    for (const key of innerKeys) {
      expect(outerKeys.has(key)).toBe(false);
    }
  });

  it("expands destructuring declarations into individual defs", () => {
    const fixture = buildFixture(
      `function f(o) { const { a, b: [c] } = o; return a + c; }`
    );

    const index = extractReferences(functionOf(fixture.functions, "f"));

    expect(index.defs.map((def) => def.name).sort()).toEqual(["a", "c"]);
  });

  it("records for-in declarations and right-hand reads", () => {
    const fixture = buildFixture(
      `function f(o) { for (var k in o) { total += k; } }`
    );

    const index = extractReferences(functionOf(fixture.functions, "f"));

    expect(
      index.defs.some((def) => def.name === "k" && def.defKind === "var")
    ).toBe(true);
    expect(
      index.entryDefs.some(
        (def) => def.name === "k" && def.defKind === "var-hoist"
      )
    ).toBe(true);
    expect(index.reads.some((read) => read.name === "o")).toBe(true);
  });

  it("records calls with callee and argument access paths", () => {
    const fixture = buildFixture(
      `function f(a, b) { return a.call(null, b); }`
    );

    const index = extractReferences(functionOf(fixture.functions, "f"));
    const call = defined(index.calls[0]);

    expect(call.name).toBe("call");
    expect(call.accessPath).toMatch(/^a#b\d+\.call$/);
    expect(call.argumentAccessPaths[1]).toMatch(/^b#b\d+$/);
  });

  it("does not expand nested function bodies", () => {
    const fixture = buildFixture(
      `function f(a) { const g = () => a + secret; const b = a; return g(b); }`
    );

    const index = extractReferences(functionOf(fixture.functions, "f"));
    const names = index.reads.map((read) => read.name);

    expect(names).toContain("a");
    expect(names).toContain("b");
    expect(names).not.toContain("secret");
  });

  it("distinguishes globals from local bindings", () => {
    const fixture = buildFixture(`function f() { return document.cookie; }`);
    const index = extractReferences(functionOf(fixture.functions, "f"));

    expect(index.reads.map((read) => read.accessPath)).toContain(
      "global:document.cookie"
    );
  });

  it("exposes accessPathOf for external consumers", () => {
    const fixture = buildFixture(`function f(o) { return o.a.b; }`);
    const cfg = functionOf(fixture.functions, "f");

    const returnNode = defined(
      cfg.nodes.find((node) => node.kind === "return")
    );

    const member = defined(returnNode.path).get("argument");

    expect(accessPathOf(member, createBindingTable())).toMatch(
      /^o#b\d+\.a\.b$/
    );
  });

  it("collects executable class parts instead of skipping the class", () => {
    const fixture = buildFixture(`
      function helper() { return 1; }
      function f() {
        class C {
          static { helper(); }
          [helper()]() { return 2; }
          field = helper();
        }
        return C;
      }
    `);
    const index = extractReferences(functionOf(fixture.functions, "f"));

    expect(index.calls.length).toBeGreaterThanOrEqual(3);
  });
});
