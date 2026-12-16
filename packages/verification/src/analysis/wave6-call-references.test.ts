import { parse } from "@babel/parser";
import type { ParserPlugin } from "@babel/parser";
import _traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { buildCallOps } from "@cj/analysis/call-op.js";
import { resolveCall } from "@cj/analysis/call-resolve.js";
import { calleeIdentityOf } from "@cj/analysis/call-shape.js";
import { buildProgramCFG } from "@cj/analysis/cfg.js";
import {
  accessPathOf,
  collectClosureAccessKeys,
  createBindingTable,
  extractReferences,
} from "@cj/analysis/references.js";
import { describe, expect, it } from "vitest";

const traverse = _traverse;

function fixtureOf(code: string, plugins: readonly ParserPlugin[] = []) {
  const ast = parse(code, {
    sourceType: "unambiguous",
    allowReturnOutsideFunction: true,
    plugins: [...plugins],
  });
  const paths: NodePath<t.Program>[] = [];

  traverse(ast, {
    Program(path: NodePath<t.Program>) {
      paths.push(path);
      path.stop();
    },
  });

  const programPath = paths[0];

  if (!programPath) {
    throw new Error("fixture has no Program");
  }

  return buildProgramCFG(programPath);
}

function resolveAll(code: string) {
  const built = fixtureOf(code);
  const table = createBindingTable();
  const referencesById = new Map<
    number,
    ReturnType<typeof extractReferences>
  >();

  for (const cfg of built.functions) {
    referencesById.set(cfg.id, extractReferences(cfg, table));
  }

  const functionIdByCfgId = new Map(
    built.functions.map((cfg, index) => [cfg.id, `fn${index}`])
  );
  const context = {
    functionByNode: built.functionByNode,
    functionIdByCfgId,
  };
  const results = [];

  for (const cfg of built.functions) {
    const references = referencesById.get(cfg.id);

    if (!references) {
      throw new Error(`missing references for CFG ${cfg.id}`);
    }

    for (const call of references.calls) {
      const identity = calleeIdentityOf(call.path.node, call.path, table);
      results.push({
        call,
        identity,
        outcome: resolveCall(identity, call.path, context),
      });
    }
  }

  return results;
}

function callOutcome(code: string, name: string) {
  const outcome = resolveAll(code).find(
    (entry) => entry.call.name === name
  )?.outcome;

  if (!outcome) {
    throw new Error(`missing call outcome for ${name}`);
  }

  return outcome;
}

function referencesOf(
  code: string,
  name: string,
  plugins: readonly ParserPlugin[] = []
) {
  const built = fixtureOf(code, plugins);
  const table = createBindingTable();
  const cfg = built.functions.find(
    (candidate) => candidate.kind === "function" && candidate.name === name
  );

  if (!cfg) {
    throw new Error(`missing function ${name}`);
  }

  const index = extractReferences(cfg, table);

  return { built, cfg, index, table };
}

describe("wave6 call resolution hardening", () => {
  it("fails closed when Annex B block functions overwrite var bindings", () => {
    for (const code of [
      "var f = function () {}; { function f() {} } f();",
      "var f = () => {}; if (cond) { function f() {} } f();",
      "const g = function h() { { function h() {} } h(); };",
      "var o = { m() {} }; { function o() {} } o.m();",
    ]) {
      expect(
        resolveAll(code).some((entry) => entry.outcome.resolved.length > 0),
        code
      ).toBe(false);
    }

    expect(
      callOutcome("var f = function () {}; { function f() {} } f();", "f")
    ).toMatchObject({
      resolution: "unresolved",
      reason: "non-function-initializer",
      resolved: [],
    });
    expect(
      callOutcome("const g = function h() { { function h() {} } h(); };", "h")
    ).toMatchObject({
      resolution: "unresolved",
      reason: "non-function-binding",
      resolved: [],
    });
    expect(
      callOutcome("var o = { m() {} }; { function o() {} } o.m();", "m")
    ).toMatchObject({
      resolution: "unresolved",
      reason: "non-literal-object",
      resolved: [],
    });
  });

  it("keeps lexical bindings and class static blocks outside Annex B shadowing", () => {
    expect(
      callOutcome("let f = () => {}; { function f() {} } f();", "f").resolution
    ).toBe("direct");
    expect(
      callOutcome("let o = { m() {} }; { function o() {} } o.m();", "m")
        .resolution
    ).toBe("method");
    expect(
      callOutcome(
        "var f = function () {}; class C { static { function f() {} } } f();",
        "f"
      ).resolution
    ).toBe("direct");
  });

  it("treats module exports as an escape channel for object receivers", () => {
    for (const code of [
      "export const o = { m() {} }; o.m();",
      "const o = { m() {} }; export { o }; o.m();",
      "const o = { m() {} }; export { o as alias }; o.m();",
      "const o = { m() {} }; export default o; o.m();",
      "const o = { m() {} }; export const p = o; o.m();",
      "const o = { m() {} }; import(o); o.m();",
      "const o = { m() {} }; for (const k in o) {} o.m();",
    ]) {
      expect(callOutcome(code, "m"), code).toMatchObject({
        resolution: "unresolved",
        reason: "non-literal-object",
        resolved: [],
      });
    }
  });

  it("rejects receiver mutation through super, class heritage and computed keys", () => {
    for (const code of [
      "const o = { m() { super.m = g; } }; o.m();",
      "const o = { m() { class C extends (this.m = g) {} }, g() {} }; o.m();",
      "const o = { m() { class C { [this.m = g]() {} } }, g() {} }; o.m();",
      "const o = { m() { const p = { [this.m = g]() {} }; return p; }, g() {} }; o.m();",
      "const o = { m() {} }; o.__defineGetter__('m', () => {}); o.m();",
      "const o = { m() {} }; o.__defineSetter__('m', () => {}); o.m();",
      "const o = { m() { throw this; } }; o.m();",
      "const o = { m() {} }; throw o; o.m();",
    ]) {
      expect(callOutcome(code, "m"), code).toMatchObject({
        resolution: "unresolved",
        reason: "non-literal-object",
        resolved: [],
      });
    }
  });

  it("fails closed on arguments, rest, destructured and default parameters", () => {
    for (const code of [
      "function f(a) { a(); }",
      "function f(a = function () {}) { a(); }",
      "function f(...a) { a(); }",
      "function f({ a }) { a(); }",
      "function f() { arguments(); }",
    ]) {
      expect(
        resolveAll(code).every(
          (entry) =>
            entry.outcome.resolution === "unresolved" &&
            entry.outcome.resolved.length === 0
        ),
        code
      ).toBe(true);
    }
  });

  it("resolves calls inside arrow expression bodies", () => {
    expect(
      callOutcome(
        "function target() {} const f = () => target(); f();",
        "target"
      )
    ).toMatchObject({
      resolution: "direct",
      reason: null,
    });
  });

  it("fails closed when call op reference indexes are missing", () => {
    const built = fixtureOf("function f() {} f();");
    const table = createBindingTable();

    expect(() =>
      buildCallOps(built, {
        table,
        referencesById: new Map(),
      })
    ).toThrow(/missing references for cfg/);
  });

  it("keeps nested method bodies from tainting the receiver", () => {
    for (const code of [
      "const o = { m() { return class { n() { this.m = g; } }; }, g() {} }; o.m();",
      "const o = { m() { return { n() { this.m = g; } }; }, g() {} }; o.m();",
      "const o = { m() { class C { [key]() {} } }, g() {} }; o.m();",
    ]) {
      expect(callOutcome(code, "m"), code).toMatchObject({
        resolution: "method",
        reason: null,
      });
    }
  });
});

describe("wave6 reference hardening", () => {
  it("defines named function and class expression self-bindings", () => {
    const namedFunction = referencesOf(
      "const f = function g() { return g; };",
      "g"
    ).index;
    const functionDef = namedFunction.entryDefs.find((def) => def.name === "g");
    const functionRead = namedFunction.reads.find((read) => read.name === "g");

    expect(functionDef?.bindingKey).toBe(functionRead?.bindingKey);

    const namedClass = referencesOf(
      "function outer() { const K = class Inner { static { Inner; } }; }",
      "outer"
    ).index;
    const classDef = namedClass.defs.find((def) => def.name === "Inner");
    const classRead = namedClass.reads.find((read) => read.name === "Inner");

    expect(classDef?.bindingKey).toBe(classRead?.bindingKey);
  });

  it("collects reads, writes and calls in arrow expression bodies", () => {
    const built = fixtureOf(
      "const f = (a) => a + helper(a); const g = () => (target = 1);"
    );
    const table = createBindingTable();
    const arrows = built.functions.filter(
      (cfg) => cfg.kind === "function" && cfg.path.isArrowFunctionExpression()
    );
    const first = arrows[0];
    const second = arrows[1];

    if (!first || !second) {
      throw new Error("missing arrow CFGs");
    }

    const firstIndex = extractReferences(first, table);
    const secondIndex = extractReferences(second, table);

    expect(firstIndex.calls.map((call) => call.name)).toEqual(["helper"]);
    expect(firstIndex.reads.filter((read) => read.name === "a")).toHaveLength(
      2
    );
    expect(secondIndex.writes.some((write) => write.name === "target")).toBe(
      true
    );
  });

  it("emits a single read for update expressions on identifiers", () => {
    const { index } = referencesOf(
      "function f() { let x = 0; x++; ++x; return x; }",
      "f"
    );
    const reads = index.reads.filter((read) => read.name === "x");
    const writes = index.writes.filter((write) => write.name === "x");

    expect(reads).toHaveLength(3);
    expect(writes).toHaveLength(2);
    expect(writes.every((write) => write.operator === "++")).toBe(true);
  });

  it("records destructuring assignments in evaluation order without duplicates", () => {
    const { index } = referencesOf(
      "function f(obj) { let x; ({ [key()]: x = fallback() } = init()); return x; }",
      "f"
    );

    expect(index.calls.map((call) => call.name)).toEqual([
      "init",
      "key",
      "fallback",
    ]);
  });

  it("evaluates for-in and for-of right-hand sides before targets", () => {
    const loop = referencesOf(
      "function f(xs, o, k) { for (o[k()] of xs()) { body(); } }",
      "f"
    ).index;
    const target = loop.writes.find((write) => write.field);

    expect(loop.calls.map((call) => call.name)).toEqual(["xs", "k", "body"]);
    expect(target?.accessPath).toMatch(/^o#b\d+\[\*\]$/);

    const keyed = referencesOf(
      "function f(xs, o, k) { for (o[k()] in xs()) {} }",
      "f"
    ).index;

    expect(keyed.calls.map((call) => call.name)).toEqual(["xs", "k"]);
  });

  it("registers catch bindings and loop writes inside class static blocks", () => {
    const { index } = referencesOf(
      `function f(xs, o, k) {
        class C {
          static {
            try { work(); } catch ({ [handler()]: e }) { use(e); }
            for (o[k()] of xs()) { body(); }
          }
        }
      }`,
      "f"
    );
    const catchDef = index.defs.find((def) => def.name === "e");
    const catchRead = index.reads.find((read) => read.name === "e");
    const loopWrite = index.writes.find((write) => write.field);

    expect(catchDef?.defKind).toBe("catch");
    expect(catchRead?.bindingKey).toBe(catchDef?.bindingKey);
    expect(index.calls.map((call) => call.name)).toEqual([
      "work",
      "handler",
      "use",
      "xs",
      "k",
      "body",
    ]);
    expect(loopWrite?.accessPath).toMatch(/^o#b\d+\[\*\]$/);
  });

  it("handles catch bindings and loop writes inside with bodies", () => {
    const { index } = referencesOf(
      `function f(o, xs) {
        with (o) {
          try {} catch (e) { use(e); }
          for (o.m in xs()) { body(); }
        }
      }`,
      "f"
    );

    expect(index.defs.some((def) => def.name === "e")).toBe(true);
    expect(index.reads.some((read) => read.name === "e")).toBe(true);
    expect(index.calls.map((call) => call.name)).toEqual(["use", "xs", "body"]);
    expect(
      index.writes.some(
        (write) => write.field && write.accessPath.endsWith(".m")
      )
    ).toBe(true);
  });

  it("records delete writes inside static blocks", () => {
    const { index } = referencesOf(
      "function f(o) { class C { static { delete o.m; } } }",
      "f"
    );

    expect(
      index.writes.some(
        (write) =>
          write.operator === "delete" && write.accessPath.endsWith(".m")
      )
    ).toBe(true);
  });

  it("collects class accessor initializers as executable class parts", () => {
    const { index } = referencesOf(
      "function f() { class C { accessor x = helper(); } }",
      "f",
      ["decoratorAutoAccessors"]
    );

    expect(index.calls.map((call) => call.name)).toEqual(["helper"]);
  });

  it("keeps this-member writes bound and global writes external", () => {
    const local = referencesOf("function f() { this.x = 1; }", "f").index;
    const global = referencesOf("function f() { window.x = 1; }", "f").index;

    expect(local.writes.some((write) => write.field)).toBe(true);
    expect(
      local.externalWrites.some((write) => write.accessPath === "this.x")
    ).toBe(false);
    expect(
      global.externalWrites.some(
        (write) => write.accessPath === "global:window.x"
      )
    ).toBe(true);
  });
});

describe("wave6 closure access hardening", () => {
  it("treats member writes in nested functions as captured binding writes", () => {
    const built = fixtureOf(
      "function outer() { let o = {}; function inner() { o.x = 1; } return inner; }"
    );
    const table = createBindingTable();
    const outer = built.functions.find(
      (cfg) => cfg.kind === "function" && cfg.name === "outer"
    );

    if (!outer) {
      throw new Error("missing outer");
    }

    const key = table.keyOf(outer.path.scope.getBinding("o"), "o");
    const closure = collectClosureAccessKeys(
      outer,
      (path, name) => accessPathOf(path, table) ?? `global:${name}`
    );

    expect(closure.writes.has(`o#${key}`)).toBe(true);
  });

  it("does not treat class static blocks as nested functions", () => {
    const built = fixtureOf(
      "function outer() { let o = {}; class C { static { o.x = 1; } } }"
    );
    const table = createBindingTable();
    const outer = built.functions.find(
      (cfg) => cfg.kind === "function" && cfg.name === "outer"
    );

    if (!outer) {
      throw new Error("missing outer");
    }

    const closure = collectClosureAccessKeys(
      outer,
      (path, name) => accessPathOf(path, table) ?? `global:${name}`
    );

    expect(closure.reads.size).toBe(0);
    expect(closure.writes.size).toBe(0);
  });

  it("still captures static blocks inside nested functions", () => {
    const built = fixtureOf(
      "function outer() { let o = {}; function inner() { class C { static { o.x = 1; } } } }"
    );
    const table = createBindingTable();
    const outer = built.functions.find(
      (cfg) => cfg.kind === "function" && cfg.name === "outer"
    );

    if (!outer) {
      throw new Error("missing outer");
    }

    const key = table.keyOf(outer.path.scope.getBinding("o"), "o");
    const closure = collectClosureAccessKeys(
      outer,
      (path, name) => accessPathOf(path, table) ?? `global:${name}`
    );

    expect(closure.writes.has(`o#${key}`)).toBe(true);
  });

  it("does not treat computed method keys as nested function bodies", () => {
    const built = fixtureOf(
      "function outer() { let o = {}; return { [o.x]() {} }; }"
    );
    const outer = built.functions.find(
      (cfg) => cfg.kind === "function" && cfg.name === "outer"
    );

    if (!outer) {
      throw new Error("missing outer");
    }

    const closure = collectClosureAccessKeys(outer, (_path, name) =>
      name === "o" ? "captured" : `other:${name}`
    );

    expect(closure.reads.has("captured")).toBe(false);
    expect(closure.writes.has("captured")).toBe(false);

    const nested = fixtureOf(
      "function outer() { let o = {}; function inner() { return { [o.x]() {} }; } }"
    );
    const outerNested = nested.functions.find(
      (cfg) => cfg.kind === "function" && cfg.name === "outer"
    );

    if (!outerNested) {
      throw new Error("missing outer");
    }

    const captured = collectClosureAccessKeys(outerNested, (_path, name) =>
      name === "o" ? "captured" : `other:${name}`
    );

    expect(captured.reads.has("captured")).toBe(true);
  });

  it("does not capture global reads performed in top-level static blocks", () => {
    const built = fixtureOf("class C { static { globalThisValue; } }");
    const table = createBindingTable();
    const closure = collectClosureAccessKeys(
      built.program,
      (path, name) => accessPathOf(path, table) ?? `global:${name}`
    );

    expect(closure.reads.has("global:globalThisValue")).toBe(false);
  });
});
