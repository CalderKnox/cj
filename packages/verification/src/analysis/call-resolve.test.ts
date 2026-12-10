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

const traverse = _traverse;

/** 断言夹具值存在并返回它。 */
function requireValue<T>(value: T | null | undefined, label: string) {
  if (value === null || value === undefined) {
    throw new Error(`missing ${label}`);
  }

  return value;
}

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
