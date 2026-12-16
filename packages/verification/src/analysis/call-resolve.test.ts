import { parse } from "@babel/parser";
import _traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { resolveCall } from "@cj/analysis/call-resolve.js";
import { calleeIdentityOf } from "@cj/analysis/call-shape.js";
import { buildProgramCFG } from "@cj/analysis/cfg.js";
import {
  createBindingTable,
  extractReferences,
} from "@cj/analysis/references.js";
import { describe, expect, it } from "vitest";

import { requireValue } from "./fixtures.js";

const traverse = _traverse;

function resolveAll(code: string) {
  const ast = parse(code, {
    sourceType: "unambiguous",
    allowReturnOutsideFunction: true,
  });
  const programPaths: NodePath<t.Program>[] = [];

  traverse(ast, {
    Program(path: NodePath<t.Program>) {
      programPaths.push(path);
      path.stop();
    },
  });

  const programPath = programPaths[0];

  if (!programPath) {
    throw new Error("fixture has no Program");
  }

  const programCFG = buildProgramCFG(programPath);
  const table = createBindingTable();
  const referencesById = new Map<
    number,
    ReturnType<typeof extractReferences>
  >();

  for (const cfg of programCFG.functions) {
    referencesById.set(cfg.id, extractReferences(cfg, table));
  }

  const functionIdByCfgId = new Map(
    programCFG.functions.map((cfg, index) => [cfg.id, `fn${index}`])
  );
  const context = {
    functionByNode: programCFG.functionByNode,
    functionIdByCfgId,
  };
  const results = [];

  for (const cfg of programCFG.functions) {
    const references = requireValue(
      referencesById.get(cfg.id),
      `references for CFG ${cfg.id}`
    );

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

function first(code: string) {
  const entry = requireValue(resolveAll(code)[0], "resolved call");

  return entry.outcome;
}

function calleeType(code: string, type: string) {
  return resolveAll(code).find(
    (entry) => entry.call.path?.node?.callee?.type === type
  )?.outcome;
}

describe("call-resolve: resolved edges", () => {
  it("resolves direct function bindings", () => {
    expect(first("function f() {} f();")).toMatchObject({
      resolution: "direct",
      reason: null,
    });
    expect(first("const h = () => {}; h();").resolution).toBe("direct");
    expect(first("const e = function () {}; e();").resolution).toBe("direct");
    expect(first("function f(a) { f(a); }").resolution).toBe("direct");
  });

  it("resolves IIFEs", () => {
    expect(first("(function () {})();").resolution).toBe("iife");
    expect(first("(() => 2)();").resolution).toBe("iife");
    expect(first("new function () {}();").resolution).toBe("iife");
  });

  it("resolves object-literal methods", () => {
    expect(first("const o = { m() {} }; o.m();").resolution).toBe("method");
    expect(first("const o = { m: function () {} }; o.m();").resolution).toBe(
      "method"
    );
    expect(first("({ m() {} }).m();").resolution).toBe("method");
    expect(
      first("const o = { ...s, m: function () {} }; o.m();").resolution
    ).toBe("method");
    expect(
      first("const o = { m: function () {}, m: function () {} }; o.m();")
        .resolution
    ).toBe("method");
    expect(
      resolveAll(
        "const o = { m() {} }; Object.assign(o, { m: g }); o.m();"
      ).find((entry) => entry.call.name === "m")?.outcome
    ).toMatchObject({
      resolution: "unresolved",
      reason: "non-literal-object",
      resolved: [],
    });
    expect(
      resolveAll("const o = { m() {} }; const p = o; p.m = g; o.m();").find(
        (entry) => entry.call.name === "m"
      )?.outcome
    ).toMatchObject({
      resolution: "unresolved",
      reason: "non-literal-object",
      resolved: [],
    });
    expect(
      resolveAll("const o = { m() {} }; Reflect.set(o, 'm', g); o.m();").find(
        (entry) => entry.call.name === "m"
      )?.outcome
    ).toMatchObject({
      resolution: "unresolved",
      reason: "non-literal-object",
      resolved: [],
    });
    expect(
      resolveAll(
        "const o = { m() {} }; Object.defineProperty(o, 'm', { value: g }); o.m();"
      ).find((entry) => entry.call.name === "m")?.outcome
    ).toMatchObject({
      resolution: "unresolved",
      reason: "non-literal-object",
      resolved: [],
    });
    expect(
      resolveAll("const o = { m() {} }; mutate(o); o.m();").find(
        (entry) => entry.call.name === "m"
      )?.outcome
    ).toMatchObject({
      resolution: "unresolved",
      reason: "non-literal-object",
      resolved: [],
    });
    expect(
      resolveAll("const o = { m() {} }; new Mutator(o); o.m();").find(
        (entry) => entry.call.name === "m"
      )?.outcome
    ).toMatchObject({
      resolution: "unresolved",
      reason: "non-literal-object",
      resolved: [],
    });
    expect(
      resolveAll("const o = { m() {} }; let p; p = o; p.m = g; o.m();").find(
        (entry) => entry.call.name === "m"
      )?.outcome
    ).toMatchObject({
      resolution: "unresolved",
      reason: "non-literal-object",
      resolved: [],
    });
    expect(
      resolveAll(
        "const o = { m() {} }; function leak() { return o; } o.m();"
      ).find((entry) => entry.call.name === "m")?.outcome
    ).toMatchObject({
      resolution: "unresolved",
      reason: "non-literal-object",
      resolved: [],
    });
    expect(
      resolveAll("const o = { m() {} }; const box = [o]; o.m();").find(
        (entry) => entry.call.name === "m"
      )?.outcome
    ).toMatchObject({
      resolution: "unresolved",
      reason: "non-literal-object",
      resolved: [],
    });
  });
});

describe("call-resolve: unresolved and dynamic edges", () => {
  it("fails closed on unbound identifiers and non-function bindings", () => {
    expect(first("h();").reason).toBe("unbound-identifier");
    expect(first("var h = a; h = b; h();").reason).toBe(
      "non-function-initializer"
    );
    expect(first("function f() {} f = 1; f();").reason).toBe(
      "non-function-binding"
    );
    expect(first("function f() {} const g = f; g();").reason).toBe(
      "non-function-initializer"
    );
    expect(first("class C {} new C();").reason).toBe("non-function-binding");
    expect(first("function f(eval) { eval('1'); }").reason).toBe(
      "parameter-or-local-binding"
    );
  });

  it("fails closed on member shapes it cannot prove", () => {
    expect(first("const o = { get x() {} }; o.x();").reason).toBe(
      "accessor-property"
    );
    expect(first("const o = { m: 1 }; o.m();").reason).toBe(
      "non-function-property"
    );
    expect(first("const o = { m: function () {}, ...s }; o.m();").reason).toBe(
      "dynamic-object-shape"
    );
    expect(
      first("const o = { m: function () {}, [k]: g }; o.m();").reason
    ).toBe("dynamic-object-shape");
    expect(first("const o = { m: function () {} }; o.q();").reason).toBe(
      "property-not-found"
    );
    expect(first("this.m();").reason).toBe("this-member");
    expect(first("function f(obj) { obj.m(); }").reason).toBe(
      "non-literal-object"
    );
    expect(first("const o = { m() {} }; o.m = b; o.m();").reason).toBe(
      "non-literal-object"
    );
  });

  it("rejects tampering and escapes that can change object methods", () => {
    const methodReason = (code: string) =>
      resolveAll(code).find((entry) => entry.call.name === "m")?.outcome;

    for (const code of [
      "const o = { m() {} }; const leak = () => o; leak().m = g; o.m();",
      "const o = { m() {} }; mutate((0, o)); o.m();",
      "const o = { m() {} }; mutate?.(o); o.m();",
      "const o = { m() {} }; tag`${o}`; o.m();",
      "const o = { m() {} }; [o.m] = [g]; o.m();",
      "const o = { m() {} }; for (o.m of xs); o.m();",
      "const o = { m() {} }; ({ a: o.m } = x); o.m();",
      "const o = { m() {} }; delete o?.m; o.m();",
      "const o = { m() {} }; o.m.x = g; o.m();",
      "const o = { m() {} }; const x = { m() {} }; (0, o).m = g; o.m();",
      "const o = { m() {} }; const x = { m() {} }; (c ? o : x).m = g; o.m();",
      "const o = { m() {} }; (o || x).m = g; o.m();",
      "const o = { m() {} }; for (const x of o) {} o.m();",
      "const o = { m() { this.m = g; }, g() {} }; o.m();",
      "const o = { get x() { this.m = g; }, m() {} }; o.m();",
      "const o = { m() { return this; } }; o.m();",
      "const o = { m() { const self = this; return self; } }; o.m();",
      "const o = { m() {} }; const { p = o } = x; p.m = g; o.m();",
      "const o = { m() {} }; class C { x = o; } const c = new C(); c.x.m = g; o.m();",
      "const o = { m() {} }; const k = { [o]: 1 }; o.m();",
      "const o = { m() {} }; const s = o + ''; o.m();",
      "const o = { m() {} }; const n = +o; o.m();",
      "const o = { m() {} }; const t = {}; t[o] = 1; o.m();",
    ]) {
      expect(methodReason(code), code).toMatchObject({
        resolution: "unresolved",
        reason: "non-literal-object",
        resolved: [],
      });
    }
  });

  it("keeps safe receiver reads and later static keys resolvable", () => {
    expect(
      first("const o = { m() { return this.x; }, x: 1 }; o.m();").resolution
    ).toBe("method");
    expect(
      first("const o = { [k]: g, m: function () {} }; o.m();").resolution
    ).toBe("method");
    expect(
      first("const o = { m() {} }; const x = o.m; o.m();").resolution
    ).toBe("method");
    expect(
      first("const o = { m() {} }; const f = { m: 1 }; (o, f).m = g; o.m();")
        .resolution
    ).toBe("method");
  });

  it("fails closed on calls under dynamic scope", () => {
    const reasonOf = (code: string, name: string) =>
      resolveAll(code).find((entry) => entry.call.name === name)?.outcome;

    expect(first("function target() {} target();").resolution).toBe("direct");
    expect(
      reasonOf("function target() {} with (o) { target(); }", "target")
    ).toMatchObject({
      resolution: "unresolved",
      reason: "with-statement",
      resolved: [],
    });
    expect(
      reasonOf('function target() {} eval("1"); target();', "target")
    ).toMatchObject({
      resolution: "unresolved",
      reason: "direct-eval",
      resolved: [],
    });
    expect(
      reasonOf('function target() {} (0, eval)("1"); target();', "target")
    ).toMatchObject({
      resolution: "unresolved",
      reason: "function-constructor",
      resolved: [],
    });
    expect(
      reasonOf("function target() {} new Function('1'); target();", "target")
    ).toMatchObject({
      resolution: "unresolved",
      reason: "function-constructor",
      resolved: [],
    });
    expect(
      reasonOf(
        "function o() {} function target() {} ({}).constructor('1'); target();",
        "target"
      )
    ).toMatchObject({
      resolution: "unresolved",
      reason: "function-constructor",
      resolved: [],
    });
    // 被参数遮蔽的 eval 不是动态代码入口。
    expect(first("function f(eval) { eval('1'); }").reason).toBe(
      "parameter-or-local-binding"
    );
  });

  it("fails closed on Annex B block function shadowing", () => {
    expect(first("function f() {} { function f() {} } f();")).toMatchObject({
      resolution: "unresolved",
      reason: "non-function-binding",
      resolved: [],
    });
    expect(first("function f() {} { function g() {} } f();").resolution).toBe(
      "direct"
    );
  });

  it("classifies dynamic-shape and binding reasons precisely", () => {
    expect(first("const o = { [k]: g }; o.m();").reason).toBe(
      "dynamic-object-shape"
    );
    expect(first("const o = { ...s }; o.m();").reason).toBe(
      "dynamic-object-shape"
    );
    expect(first("function f({ a }) { a(); }").reason).toBe(
      "parameter-or-local-binding"
    );
    expect(first("function f(a = 1) { a(); }").reason).toBe(
      "parameter-or-local-binding"
    );
    expect(first("try {} catch (e) { e(); }").reason).toBe(
      "parameter-or-local-binding"
    );
    expect(first("try {} catch ({ a }) { a(); }").reason).toBe(
      "parameter-or-local-binding"
    );
  });

  it("marks computed and optional calls dynamic", () => {
    expect(first("const o = {}; o[k]();").reason).toBe("computed-property");
    expect(first("o?.m();").reason).toBe("optional-chaining");
    expect(first("f?.();").reason).toBe("optional-chaining");
  });

  it("refuses unsupported callee expressions", () => {
    expect(first("(0, f)();").reason).toBe("unsupported-callee");
    expect(calleeType("f()();", "CallExpression")?.reason).toBe(
      "unsupported-callee"
    );
  });

  it("resolves super conservatively", () => {
    const outcomes = resolveAll(
      "class C extends B { constructor() { super(); super.m(); } }"
    );
    const superCall = outcomes.find(
      (entry) => entry.call.path.node.callee.type === "Super"
    );
    const superMember = outcomes.find(
      (entry) =>
        entry.call.path.node.callee.type === "MemberExpression" &&
        entry.call.path.node.callee.object.type === "Super"
    );

    expect(superCall?.outcome.reason).toBe("unsupported-callee");
    expect(superMember?.outcome.reason).toBe("non-literal-object");
  });
});
