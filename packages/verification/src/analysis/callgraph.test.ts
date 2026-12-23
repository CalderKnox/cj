import { buildCallGraph } from "@cj/analysis/callgraph.js";
import type { CallGraph } from "@cj/analysis/callgraph.js";
import { buildProgramIR } from "@cj/analysis/ir.js";
import {
  createBindingTable,
  extractReferences,
} from "@cj/analysis/references.js";
import { describe, expect, it } from "vitest";

import { buildFixture } from "./helpers.js";

const defined = <T>(value: T | null | undefined) => {
  if (value == null) {
    throw new Error("expected a defined value");
  }

  return value;
};

/** 取图中某个函数（按语法名）。 */
function functionNamed(graph: CallGraph, name: string) {
  const found = graph.functions.find((entry) => entry.name === name);

  if (!found) {
    throw new Error(`missing function ${name}`);
  }

  return found;
}

function callFrom(graph: CallGraph, callerId: string, name: string | null) {
  const found = graph.calls.find(
    (call) => call.caller === callerId && call.name === name
  );

  if (!found) {
    throw new Error(`missing call ${name}`);
  }

  return found;
}

/** 把 Map 序列化为数组，便于 deep-equal 与快照比较。 */
function serializeGraph(graph: CallGraph) {
  return JSON.stringify(graph, (_key, value) =>
    value instanceof Map ? [...value.entries()] : value
  );
}

describe(buildCallGraph, () => {
  it("resolves a function declaration call as a direct edge", () => {
    const graph = buildCallGraph(
      buildFixture(`
        function target() {}
        function caller() { target(); }
        caller();
      `)
    );

    const target = functionNamed(graph, "target");
    const caller = functionNamed(graph, "caller");
    const call = callFrom(graph, caller.id, "target");

    expect(call.resolution).toBe("direct");
    expect(call.resolved).toEqual([target.id]);
    expect(call.caller).toBe(caller.id);
    expect(call.reason).toBeNull();

    const edge = graph.edges.find((candidate) => candidate.callId === call.id);

    expect(edge).toEqual({
      caller: caller.id,
      callee: target.id,
      callId: call.id,
      kind: "direct",
    });

    // 顶层调用也属于 Program 这个“函数”。
    expect(defined(graph.functions[0]).kind).toBe("program");
    expect(
      callFrom(graph, defined(graph.functions[0]).id, "caller").resolved
    ).toEqual([caller.id]);
    expect(graph.stats.resolved).toBe(2);
  });

  it("keeps caller/callee ids correct for nested function calls", () => {
    const graph = buildCallGraph(
      buildFixture(`
        function outer() {
          function inner() {}
          inner();
        }
      `)
    );

    const outer = functionNamed(graph, "outer");
    const inner = functionNamed(graph, "inner");
    const call = callFrom(graph, outer.id, "inner");

    expect(call.resolution).toBe("direct");
    expect(call.resolved).toEqual([inner.id]);
    expect(call.resolved).not.toContain(outer.id);

    // 嵌套函数在父图中拥有对应的 function-declaration 节点。
    expect(inner.nodeId).not.toBeNull();
    expect(
      defined(graph.functions.find((fn) => fn.id === inner.id)).cfgId
    ).toBeGreaterThan(outer.cfgId);
  });

  it("resolves an arrow assigned to const before being called", () => {
    const graph = buildCallGraph(
      buildFixture(`
        const handler = () => {};
        handler();
      `)
    );

    const arrow = defined(graph.functions.find((fn) => fn.kind === "function"));
    const program = defined(graph.functions[0]);
    const call = callFrom(graph, program.id, "handler");

    expect(arrow).toBeDefined();
    expect(arrow.name).toBeNull();
    expect(arrow.bindingKey).toMatch(/^b\d+$/);
    expect(call.resolution).toBe("direct");
    expect(call.resolved).toEqual([arrow.id]);
  });

  it("resolves IIFEs", () => {
    const graph = buildCallGraph(
      buildFixture(`
        (function () { return 1; })();
        (() => 2)();
      `)
    );

    const iifes = graph.functions
      .filter((fn) => fn.kind === "function")
      .map((fn) => fn.id);

    const program = defined(graph.functions[0]);
    const calls = graph.calls.filter((call) => call.caller === program.id);

    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call.resolution)).toEqual(["iife", "iife"]);
    expect(calls.map((call) => call.resolved.length)).toEqual([1, 1]);
    expect(new Set(calls.flatMap((call) => call.resolved))).toEqual(
      new Set(iifes)
    );
    expect(graph.edges.filter((edge) => edge.kind === "iife")).toHaveLength(2);
  });

  it("resolves object literal methods and reports non-function properties", () => {
    const graph = buildCallGraph(
      buildFixture(`
        const obj = {
          method: function () {},
          shorthand() {},
          value: 1,
        };
        obj.method();
        obj.shorthand();
        obj.value();
      `)
    );

    const shorthand = functionNamed(graph, "shorthand");
    const program = defined(graph.functions[0]);
    const methodCall = callFrom(graph, program.id, "method");
    const shorthandCall = callFrom(graph, program.id, "shorthand");
    const valueCall = callFrom(graph, program.id, "value");

    expect(methodCall.resolution).toBe("method");
    expect(methodCall.resolved).toHaveLength(1);
    expect(shorthandCall.resolution).toBe("method");
    expect(shorthandCall.resolved).toEqual([shorthand.id]);
    expect(graph.edges.some((edge) => edge.kind === "method")).toBe(true);

    expect(valueCall.resolution).toBe("unresolved");
    expect(valueCall.resolved).toEqual([]);
    expect(valueCall.reason).toBe("non-function-property");
    expect(graph.unresolvedCalls).toContain(valueCall);
  });

  it("keeps unresolved dynamic calls explicit without invalidating the graph", () => {
    const graph = buildCallGraph(
      buildFixture(`
        function dispatch() {
          const table = {};
          table[key]();
        }
      `)
    );

    const dispatch = functionNamed(graph, "dispatch");
    const dynamicCall = defined(
      graph.calls.find((call) => call.caller === dispatch.id)
    );

    expect(dynamicCall.resolution).toBe("dynamic");
    expect(dynamicCall.reason).toBe("computed-property");
    expect(dynamicCall.name).toBeNull();
    expect(dynamicCall.resolved).toEqual([]);
    expect(graph.unresolvedCalls).toContain(dynamicCall);
    expect(graph.stats.unresolved).toBe(1);

    // 没有 eval / with 时，未解析调用不会让整张图标记为不完整。
    expect(graph.complete).toBe(true);
    expect(graph.limitations).toEqual([]);
    expect(graph.edges.find((edge) => edge.callId === dynamicCall.id)).toEqual({
      caller: dispatch.id,
      callee: null,
      callId: dynamicCall.id,
      kind: "unresolved",
    });
  });

  it("produces a self-edge for recursion", () => {
    const graph = buildCallGraph(
      buildFixture(`
        function recurse(n) {
          if (n > 0) recurse(n - 1);
        }
      `)
    );

    const recurse = functionNamed(graph, "recurse");
    const call = callFrom(graph, recurse.id, "recurse");

    expect(call.resolution).toBe("direct");
    expect(call.resolved).toEqual([recurse.id]);
    expect(graph.edges).toContainEqual({
      caller: recurse.id,
      callee: recurse.id,
      callId: call.id,
      kind: "direct",
    });
  });

  it("marks the graph incomplete for direct eval and with", () => {
    const evalGraph = buildCallGraph(
      buildFixture(`
        function dynamic() { eval("1 + 1"); }
      `)
    );

    expect(evalGraph.complete).toBe(false);
    expect(evalGraph.limitations).toEqual(["direct-eval"]);

    const withGraph = buildCallGraph(
      buildFixture(`
        function scoped() {
          with (obj) { unknownCall(); }
        }
      `)
    );

    expect(withGraph.complete).toBe(false);
    expect(withGraph.limitations).toEqual(["with-statement"]);
  });

  it("marks indirect eval and Function constructor programs incomplete", () => {
    const indirect = buildCallGraph(
      buildFixture(`
        function target() {}
        function caller() { (0, eval)("target()"); target(); }
      `)
    );

    expect(indirect.complete).toBe(false);
    expect(indirect.limitations).toEqual(["function-constructor"]);
    expect(
      indirect.calls.some((call) => call.reason === "function-constructor")
    ).toBe(true);
    expect(
      indirect.unresolvedCalls.some((call) => call.name === "target")
    ).toBe(true);

    const constructed = buildCallGraph(
      buildFixture(`
        function target() {}
        function caller(source) { new Function(source); target(); }
      `)
    );

    expect(constructed.complete).toBe(false);
    expect(constructed.limitations).toEqual(["function-constructor"]);
    expect(
      constructed.unresolvedCalls.some((call) => call.name === "target")
    ).toBe(true);

    const shadowed = buildCallGraph(
      buildFixture(`
        function f(eval, Function) { eval("1"); return new Function("2"); }
      `)
    );

    expect(shadowed.complete).toBe(true);
    expect(shadowed.limitations).toEqual([]);
  });

  it("builds syntactic summaries without evaluating values", () => {
    const graph = buildCallGraph(
      buildFixture(`
        function sum(a, b) {
          let total = a;
          total = total + b;
          if (total) {
            return total;
          }
          throw new Error("boom");
        }
      `)
    );

    const sum = functionNamed(graph, "sum");
    const summary = defined(graph.summaries.get(sum.id));

    expect(summary).toBeDefined();
    expect(summary.id).toBe(sum.id);
    expect(summary.name).toBe("sum");
    expect(summary.parameterKeys).toHaveLength(2);
    expect(summary.returnExpressions).toBe(1);
    expect(summary.mayThrow).toBe(true);
    expect(summary.writes.some((path) => path.startsWith("total#"))).toBe(true);
    expect(summary.calls).toHaveLength(1);

    const summarizedCall = defined(
      graph.calls.find((call) => call.id === summary.calls[0])
    );

    expect(summarizedCall.name).toBe("Error");
    expect(summarizedCall.caller).toBe(sum.id);

    const programSummary = defined(
      graph.summaries.get(defined(graph.functions[0]).id)
    );

    expect(programSummary.calls).toEqual([]);
    expect(programSummary.mayThrow).toBe(false);
  });

  it("does not resolve a rebound identifier or a mutated object method", () => {
    const rebound = buildCallGraph(
      buildFixture(`
        function a() {}
        function b() {}
        var h = a;
        h = b;
        h();
      `)
    );

    const reboundCall = defined(
      rebound.calls.find((call) => call.name === "h")
    );

    expect(reboundCall).toBeTruthy();
    expect(reboundCall.resolution).not.toBe("direct");

    const mutated = buildCallGraph(
      buildFixture(`
        function a() {}
        function b() {}
        const o = { m: a };
        o.m = b;
        o.m();
      `)
    );

    const methodCall = defined(mutated.calls.find((call) => call.name === "m"));

    expect(methodCall).toBeTruthy();
    expect(methodCall.resolution).not.toBe("method");
  });

  it("keeps a named function expression on its own binding key", () => {
    const fixture = buildFixture("const g = 1; foo(function g() {});");
    const table = createBindingTable();

    for (const cfg of fixture.functions) {
      extractReferences(cfg, table);
    }

    const outerKey = table.keyOf(
      fixture.program.path.scope.getBinding("g"),
      "g"
    );
    const named = defined(
      fixture.functions.find(
        (cfg) => cfg.kind === "function" && cfg.name === "g"
      )
    );
    const ownKey = table.keyOf(named.path.scope.getBinding("g"), "g");
    const graph = buildCallGraph(fixture);
    const fn = functionNamed(graph, "g");

    expect(fn.bindingKey).toBe(ownKey);
    expect(fn.bindingKey).not.toBe(outerKey);
  });

  it("applies maxCalls to a caller-supplied IR and reports truncation", () => {
    const fixture = buildFixture("f(); g(); h();");
    const graph = buildCallGraph(fixture, {
      ir: buildProgramIR(fixture),
      maxCalls: 1,
    });

    expect(graph.calls).toHaveLength(1);
    expect(graph.limitations).toContain("call-budget");
    expect(graph.complete).toBe(false);
  });

  it("is deterministic for identical input", () => {
    const source = `
      function a() { b(); return 1; }
      function b() { a(); }
      const c = function () { c(); };
      a();
      c();
      (function () { b(); })();
    `;

    const first = buildCallGraph(buildFixture(source));
    const second = buildCallGraph(buildFixture(source));

    expect(serializeGraph(first)).toBe(serializeGraph(second));
    expect(first.calls.map((call) => call.id)).toEqual(
      second.calls.map((call) => call.id)
    );
    expect(first.functions.map((fn) => fn.id)).toEqual(
      second.functions.map((fn) => fn.id)
    );
  });
});
