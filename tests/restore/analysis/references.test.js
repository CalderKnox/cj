import { describe, expect, it } from "vitest";

import {
  createBindingTable,
  extractReferences,
  accessPathOf,
} from "../../../src/restore/analysis/references.js";
import { buildFixture, findFunction } from "./helpers.js";

describe("references", () => {
  it("records declarations, params and var hoists separately from entry defs", () => {
    const fixture = buildFixture(
      `function f(a) { var x = 1; let y; const z = 3; return x + y + z + a; }`
    );

    const cfg = findFunction(fixture.functions, "f");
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

    const cfg = findFunction(fixture.functions, "f");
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

    const outer = findFunction(fixture.functions, "outer");
    const inner = findFunction(fixture.functions, "inner");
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

    const index = extractReferences(findFunction(fixture.functions, "f"));

    expect(index.defs.map((def) => def.name).sort()).toEqual(["a", "c"]);
  });

  it("records for-in declarations and right-hand reads", () => {
    const fixture = buildFixture(
      `function f(o) { for (var k in o) { total += k; } }`
    );

    const index = extractReferences(findFunction(fixture.functions, "f"));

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

    const index = extractReferences(findFunction(fixture.functions, "f"));
    const call = index.calls[0];

    expect(call.name).toBe("call");
    expect(call.accessPath).toMatch(/^a#b\d+\.call$/);
    expect(call.argumentAccessPaths[1]).toMatch(/^b#b\d+$/);
  });

  it("does not expand nested function bodies", () => {
    const fixture = buildFixture(
      `function f(a) { const g = () => a + secret; const b = a; return g(b); }`
    );

    const index = extractReferences(findFunction(fixture.functions, "f"));
    const names = index.reads.map((read) => read.name);

    expect(names).toContain("a");
    expect(names).toContain("b");
    expect(names).not.toContain("secret");
  });

  it("distinguishes globals from local bindings", () => {
    const fixture = buildFixture(`function f() { return document.cookie; }`);
    const index = extractReferences(findFunction(fixture.functions, "f"));

    expect(index.reads.map((read) => read.accessPath)).toContain(
      "global:document.cookie"
    );
  });

  it("exposes accessPathOf for external consumers", () => {
    const fixture = buildFixture(`function f(o) { return o.a.b; }`);
    const cfg = findFunction(fixture.functions, "f");

    const member = cfg.nodes
      .find((node) => node.kind === "return")
      .path.get("argument");

    expect(accessPathOf(member, createBindingTable())).toMatch(
      /^o#b\d+\.a\.b$/
    );
  });
});
