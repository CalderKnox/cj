import { parse } from "@babel/parser";
import _traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  callSiteOf,
  calleeIdentityOf,
  isCallNode,
  targetNameOf,
} from "@cj/analysis/call-shape.js";
import type { CallNode } from "@cj/analysis/call-shape.js";
import { createBindingTable } from "@cj/analysis/references.js";
import { describe, expect, it } from "vitest";

import { buildFixture } from "./helpers.js";

const traverse = _traverse;

/** 只带 `type` 的替身节点；`isCallNode` 只读取 `node.type`。 */
function nodeOfType(type: t.Node["type"]) {
  // SAFETY: isCallNode inspects only `node.type`; every real node type is
  // assignable to this shape and vice versa.
  return { type } as t.Node;
}

/** 断言夹具值存在并返回它。 */
function requireValue<T>(value: T | null | undefined, label: string) {
  if (value === null || value === undefined) {
    throw new Error(`missing ${label}`);
  }

  return value;
}

function firstCallPath(code: string) {
  const ast = parse(code, {
    sourceType: "unambiguous",
    allowReturnOutsideFunction: true,
  });
  const table = createBindingTable();
  const callPaths: NodePath<CallNode>[] = [];

  traverse(ast, {
    CallExpression(path: NodePath<t.CallExpression>) {
      callPaths.push(path);
      path.stop();
    },
    OptionalCallExpression(path: NodePath<t.OptionalCallExpression>) {
      callPaths.push(path);
      path.stop();
    },
    NewExpression(path: NodePath<t.NewExpression>) {
      callPaths.push(path);
      path.stop();
    },
  });

  const callPath = callPaths[0];

  if (!callPath) {
    throw new Error("fixture has no call");
  }

  return { ast, callPath, table };
}

describe("call-shape", () => {
  it("recognizes exactly the three call node types", () => {
    expect(isCallNode(nodeOfType("CallExpression"))).toBe(true);
    expect(isCallNode(nodeOfType("NewExpression"))).toBe(true);
    expect(isCallNode(nodeOfType("OptionalCallExpression"))).toBe(true);
    expect(isCallNode(nodeOfType("TaggedTemplateExpression"))).toBe(false);
    expect(isCallNode(nodeOfType("ImportExpression"))).toBe(false);
    expect(isCallNode(null)).toBe(false);
  });

  it("names call targets without resolving bindings", () => {
    const named = (code: string) =>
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
    const recorded = requireValue(
      references.calls[0],
      "recorded call reference"
    );
    const callPaths: NodePath<CallNode>[] = [];

    traverse(fixture.ast, {
      CallExpression(path: NodePath<t.CallExpression>) {
        callPaths.push(path);
        path.stop();
      },
    });

    const callPath = callPaths[0];

    if (!callPath) {
      throw new Error("fixture has no call path");
    }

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
