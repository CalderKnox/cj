import { parse } from "@babel/parser";
import _traverse from "@babel/traverse";
import * as t from "@babel/types";
import { describe, expect, it } from "vitest";

import {
  callSiteOf,
  calleeIdentityOf,
  isCallNode,
  targetNameOf,
} from "../../../src/restore/analysis/call-shape.js";
import { createBindingTable } from "../../../src/restore/analysis/references.js";
import { buildFixture } from "./helpers.js";

const traverse = _traverse.default ?? _traverse;

function firstCallPath(code) {
  const ast = parse(code, {
    sourceType: "unambiguous",
    allowReturnOutsideFunction: true,
  });
  const table = createBindingTable();
  let callPath = null;

  traverse(ast, {
    CallExpression(path) {
      callPath = path;
      path.stop();
    },
    OptionalCallExpression(path) {
      callPath = path;
      path.stop();
    },
    NewExpression(path) {
      callPath = path;
      path.stop();
    },
  });

  return { ast, callPath, table };
}

describe("call-shape", () => {
  it("recognizes exactly the three call node types", () => {
    expect(isCallNode({ type: "CallExpression" })).toBe(true);
    expect(isCallNode({ type: "NewExpression" })).toBe(true);
    expect(isCallNode({ type: "OptionalCallExpression" })).toBe(true);
    expect(isCallNode({ type: "TaggedTemplateExpression" })).toBe(false);
    expect(isCallNode({ type: "ImportExpression" })).toBe(false);
    expect(isCallNode(null)).toBe(false);
  });

  it("names call targets without resolving bindings", () => {
    const named = (code) =>
      targetNameOf(firstCallPath(code).callPath.node.callee);

    expect(named("f()")).toBe("f");
    expect(named("a.b.c()")).toBe("a.b.c");
    expect(named("a['b']()")).toBe("a.b");
    expect(named("a[k]()")).toBe("a");
    expect(named("f()()")).toBe("f");
    expect(named("(0, f)()")).toBeNull();
    expect(targetNameOf(t.super())).toBe("super");
  });

  it("builds an identifier callee identity", () => {
    const { callPath, table } = firstCallPath("function f() {} f();");
    const callee = calleeIdentityOf(callPath.node, callPath, table);
    const key = table.keyOf(callPath.scope.getBinding("f"), "f");

    expect(callee).toMatchObject({
      form: "call",
      calleeKind: "identifier",
      computed: false,
      optional: false,
      optionalMember: false,
      name: "f",
      patternName: "f",
      bindingKey: key,
      accessPath: `f#${key}`,
      receiverPath: null,
      property: null,
      keyMayBeObject: false,
      argumentPaths: [],
      argumentKinds: [],
      targetName: "f",
    });
  });

  it("builds a member callee identity with receiver and pattern views", () => {
    const { callPath, table } = firstCallPath("const o = { m() {} }; o.m();");
    const key = table.keyOf(callPath.scope.getBinding("o"), "o");
    const callee = calleeIdentityOf(callPath.node, callPath, table);

    expect(callee).toMatchObject({
      form: "call",
      calleeKind: "member",
      computed: false,
      optional: false,
      optionalMember: false,
      name: "m",
      patternName: "m",
      bindingKey: null,
      accessPath: `o#${key}.m`,
      receiverPath: `o#${key}`,
      property: "m",
      keyMayBeObject: false,
      argumentPaths: [],
      argumentKinds: [],
      targetName: "o.m",
    });
  });

  it("unwraps spread arguments and keeps optional flags", () => {
    const { callPath, table } = firstCallPath("f(g, ...xs);");
    const callee = calleeIdentityOf(callPath.node, callPath, table);

    expect(callee.argumentKinds).toEqual(["value", "spread"]);
    expect(callee.argumentPaths).toEqual(["global:g", "global:xs"]);

    const optional = firstCallPath("o?.m?.();");
    const optionalCallee = calleeIdentityOf(
      optional.callPath.node,
      optional.callPath,
      optional.table
    );

    expect(optionalCallee.form).toBe("optional-call");
    expect(optionalCallee.optional).toBe(true);
    expect(optionalCallee.optionalMember).toBe(true);
  });

  it("reproduces the references call record field-for-field", () => {
    const fixture = buildFixture("const o = { m() {} }; o.m(x);");
    const table = createBindingTable();
    const references = fixture.referencesFor(fixture.program, table);
    const recorded = references.calls[0];
    let callPath = null;

    traverse(fixture.ast, {
      CallExpression(path) {
        callPath = path;
        path.stop();
      },
    });

    const site = callSiteOf(callPath, table, recorded.nodeId);

    expect({
      name: site.name,
      bindingKey: site.bindingKey,
      accessPath: site.accessPath,
      argumentAccessPaths: site.argumentAccessPaths,
      loc: site.loc,
    }).toEqual({
      name: recorded.name,
      bindingKey: recorded.bindingKey,
      accessPath: recorded.accessPath,
      argumentAccessPaths: recorded.argumentAccessPaths,
      loc: recorded.loc,
    });
    expect(site.node).toBe(callPath.node);
    expect(site.path).toBe(callPath);
  });
});
