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

import { programOf } from "./fixtures.js";
import { buildFixture, findFunction } from "./helpers.js";

const traverse = _traverse;

const defined = <T>(value: T | null | undefined) => {
  if (value == null) {
    throw new Error("expected a defined value");
  }

  return value;
};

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

  it("collects declaration and catch pattern defaults, keys and delete writes", () => {
    const declaration = extractReferences(
      functionOf(
        buildFixture(
          `function f(obj) { const { [key()]: x = fallback() } = init(); return x; }`
        ).functions,
        "f"
      )
    );

    expect(declaration.calls.map((call) => call.name)).toEqual([
      "init",
      "key",
      "fallback",
    ]);

    const catchIndex = extractReferences(
      functionOf(
        buildFixture(
          `function f() { try { work(); } catch ({ [handler()]: e }) { return e; } }`
        ).functions,
        "f"
      )
    );

    expect(catchIndex.calls.map((call) => call.name)).toEqual(
      expect.arrayContaining(["work", "handler"])
    );

    const deleted = extractReferences(
      functionOf(
        buildFixture(`function f(o) { delete o.value; }`).functions,
        "f"
      )
    );

    expect(
      deleted.writes.some(
        (write) =>
          write.operator === "delete" && write.accessPath.endsWith(".value")
      )
    ).toBe(true);
    expect(deleted.reads.some((read) => read.field)).toBe(false);

    const loop = extractReferences(
      functionOf(
        buildFixture(`function f(o, xs, k) { for (o[k] of xs); }`).functions,
        "f"
      )
    );

    expect(loop.reads.some((read) => read.name === "o")).toBe(true);
    expect(loop.reads.some((read) => read.name === "k")).toBe(true);
    expect(loop.writes.some((write) => write.accessPath.endsWith("[*]"))).toBe(
      true
    );
  });

  it("does not duplicate defaults or computed keys in assignment patterns", () => {
    const fixture = buildFixture(`
      function f(obj) {
        let x;
        ({ a = helper(), [other()]: x } = obj);
        const { [third()]: y = fourth() } = obj;
        return x + y;
      }
    `);
    const index = extractReferences(functionOf(fixture.functions, "f"));

    expect(index.calls.map((call) => call.name).sort()).toEqual([
      "fourth",
      "helper",
      "other",
      "third",
    ]);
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

  it("registers declarations inside static blocks and with statements", () => {
    const staticBlock = extractReferences(
      functionOf(
        buildFixture(`
          function helper() { return 1; }
          function f() {
            class C { static { let x = helper(); x; } }
          }
        `).functions,
        "f"
      )
    );
    const staticDef = defined(staticBlock.defs.find((def) => def.name === "x"));

    expect(staticDef.defKind).toBe("let");
    expect(staticBlock.calls.some((call) => call.name === "helper")).toBe(true);
    expect(staticBlock.reads.some((read) => read.name === "x")).toBe(true);

    const withBody = extractReferences(
      functionOf(
        buildFixture(`
          function f(o) {
            with (o) { const y = 1; return y; }
          }
        `).functions,
        "f"
      )
    );

    expect(
      withBody.defs.some((def) => def.name === "y" && def.defKind === "const")
    ).toBe(true);

    // 普通声明仍由 CFG 声明节点登记，不能因遍历补充而重复。
    const ordinary = extractReferences(
      functionOf(
        buildFixture(`function f() { let x = 1; return x; }`).functions,
        "f"
      )
    );

    expect(ordinary.defs.filter((def) => def.name === "x")).toHaveLength(1);
  });

  it("registers function and class declarations inside static blocks and with bodies", () => {
    const staticBlock = extractReferences(
      functionOf(
        buildFixture(`
          function f() {
            class C {
              static {
                function inner() { let hidden = 1; return hidden; }
                class D { method() { let nested = 1; return nested; } }
                inner();
                new D();
              }
            }
          }
        `).functions,
        "f"
      )
    );
    const innerDef = defined(
      staticBlock.defs.find((def) => def.name === "inner")
    );
    const nestedClassDef = defined(
      staticBlock.defs.find((def) => def.name === "D")
    );

    expect(innerDef.defKind).toBe("function");
    expect(nestedClassDef.defKind).toBe("class");
    expect(staticBlock.calls.some((call) => call.name === "inner")).toBe(true);
    expect(staticBlock.calls.some((call) => call.name === "D")).toBe(true);
    expect(staticBlock.defs.filter((def) => def.name === "C")).toHaveLength(1);
    expect(staticBlock.defs.filter((def) => def.name === "inner")).toHaveLength(
      1
    );
    expect(staticBlock.defs.filter((def) => def.name === "D")).toHaveLength(1);
    // 函数 / 方法体不由外层 static block 提前展开。
    expect(staticBlock.defs.some((def) => def.name === "hidden")).toBe(false);
    expect(staticBlock.defs.some((def) => def.name === "nested")).toBe(false);

    const withBody = extractReferences(
      functionOf(
        buildFixture(`
          function f(o) {
            with (o) {
              function inherited() {}
              class Local {}
              inherited();
              new Local();
            }
          }
        `).functions,
        "f"
      )
    );

    expect(
      withBody.defs.some(
        (def) => def.name === "inherited" && def.defKind === "function"
      )
    ).toBe(true);
    expect(
      withBody.defs.some(
        (def) => def.name === "Local" && def.defKind === "class"
      )
    ).toBe(true);
    expect(
      withBody.defs.filter((def) => def.name === "inherited")
    ).toHaveLength(1);
    expect(withBody.defs.filter((def) => def.name === "Local")).toHaveLength(1);

    const ordinary = extractReferences(
      functionOf(
        buildFixture(`function f() { class K {} return new K(); }`).functions,
        "f"
      )
    );

    expect(ordinary.defs.filter((def) => def.name === "K")).toHaveLength(1);
  });
});
