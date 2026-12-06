import { describe, expect, it } from "vitest";

import { buildCallGraph } from "../../src/insights/callgraph.js";
import { analyzeControlFlow } from "../../src/insights/cfa.js";
import { buildFixture } from "./helpers.js";

/**
 * @param {string} code
 * @param {object} [options]
 */
function analyze(code, options = {}) {
  const fixture = buildFixture(code);
  const callgraph = buildCallGraph(fixture);

  return {
    fixture,
    cfa: analyzeControlFlow(fixture, { callgraph, ...options }),
  };
}

/**
 * @param {object} cfa
 * @param {string} name
 */
function functionEntry(cfa, name) {
  return cfa.functions.find((entry) => entry.name === name) ?? null;
}

/**
 * 沿 immediate-dominator 链判断 `ancestor` 是否支配 `nodeId`。
 *
 * @param {object} entry
 * @param {number} ancestor
 * @param {number} nodeId
 * @returns {boolean}
 */
function dominates(entry, ancestor, nodeId) {
  let current = nodeId;
  const seen = new Set();

  while (current != null && !seen.has(current)) {
    if (current === ancestor) {
      return true;
    }

    seen.add(current);
    current = entry.immediateDominators[String(current)];
  }

  return false;
}

describe(analyzeControlFlow, () => {
  it("computes immediate dominators and exit reachability", () => {
    const { cfa } = analyze(`
      function f(a) {
        let b = a;
        b = b + 1;
        return b;
      }
    `);
    const entry = functionEntry(cfa, "f");

    expect(entry.complete).toBe(true);
    expect(entry.converged).toBe(true);
    expect(entry.immediateDominators[String(entry.entry)]).toBeNull();
    expect(entry.exitReachable).toContain(entry.entry);
    expect(entry.exitReachable).toContain(entry.exit);

    for (const nodeId of Object.keys(entry.immediateDominators)) {
      if (Number(nodeId) === entry.entry) {
        continue;
      }

      expect(entry.immediateDominators[nodeId]).not.toBeNull();
      expect(entry.dominatorDepth[nodeId]).toBeGreaterThan(0);
    }
  });

  it("makes both if branches dominated by the test", () => {
    const { cfa, fixture } = analyze(`
      function f(a) {
        let b = 0;
        if (a) { b = 1; } else { b = 2; }
        return b;
      }
    `);
    const entry = functionEntry(cfa, "f");
    const cfg = fixture.functions.find((candidate) => candidate.name === "f");
    const test = cfg.nodes.find((node) => node.kind === "test");
    const branches = cfg.nodes.filter((node) => node.kind === "statement");

    expect(test).toBeTruthy();
    expect(branches.length).toBeGreaterThanOrEqual(2);
    expect(entry.immediateDominators[String(entry.exit)]).not.toBeNull();
    expect(entry.cyclicComponents).toEqual([]);

    for (const branch of branches) {
      expect(dominates(entry, test.id, branch.id), `node ${branch.id}`).toBe(
        true
      );
    }
  });

  it("detects a natural loop and its header", () => {
    const { cfa } = analyze(`
      function f(a) {
        let i = 0;
        while (i < a) { i = i + 1; }
        return i;
      }
    `);
    const entry = functionEntry(cfa, "f");

    expect(entry.loops).toHaveLength(1);
    expect(entry.loops[0].size).toBeGreaterThanOrEqual(2);
    expect(entry.loops[0].latches.length).toBeGreaterThanOrEqual(1);
    expect(entry.maxLoopDepth).toBe(1);
    expect(entry.cyclicComponents.length).toBeGreaterThan(0);
    expect(entry.complete).toBe(true);
  });

  it("assigns nesting depth to nested loops", () => {
    const { cfa } = analyze(`
      function f(a) {
        for (let i = 0; i < a; i++) {
          for (let j = 0; j < a; j++) {
            a = a + 1;
          }
        }
      }
    `);
    const entry = functionEntry(cfa, "f");

    expect(entry.loops.length).toBeGreaterThanOrEqual(2);
    expect(entry.maxLoopDepth).toBeGreaterThanOrEqual(2);
  });

  it("tracks call-graph reachability and unreachable functions", () => {
    const { cfa } = analyze(`
      function used() { return 1; }
      function orphan() { return 2; }
      function main() { return used(); }
      main();
    `);
    const calls = cfa.calls;

    expect(calls.available).toBe(true);
    expect(calls.complete).toBe(true);
    expect(calls.reachable.length).toBeGreaterThanOrEqual(3);
    expect(calls.unreachable.some((entry) => entry.name === "orphan")).toBe(
      true
    );
    expect(cfa.limitations).toContain("cfa-unreachable-static-only");
  });

  it("detects recursive call cycles", () => {
    const { cfa } = analyze(`
      function f() { return f(); }
      f();
    `);

    expect(cfa.calls.recursive.length).toBeGreaterThanOrEqual(1);
    expect(
      cfa.calls.recursive.some((cycle) => cycle.functions.includes("fn1"))
    ).toBe(true);
  });

  it("is deterministic", () => {
    const { fixture } = analyze("function f(a) { while (a) { a--; } }");
    const callgraph = buildCallGraph(fixture);
    const first = analyzeControlFlow(fixture, { callgraph });
    const second = analyzeControlFlow(fixture, { callgraph });

    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });

  it("fails closed when the node budget is exhausted", () => {
    const { cfa } = analyze("function f() { return 1; }", {
      maxNodes: 1,
    });

    expect(cfa.complete).toBe(false);
    expect(cfa.truncated).toBe(true);
    expect(cfa.limitations).toContain("cfa-node-budget");
  });

  it("reports missing call-graph evidence instead of guessing", () => {
    const fixture = buildFixture("function f() { return 1; } f();");
    const cfa = analyzeControlFlow(fixture);

    expect(cfa.calls.available).toBe(false);
    expect(cfa.calls.complete).toBe(false);
    expect(cfa.complete).toBe(false);
    expect(cfa.limitations).toContain("cfa-callgraph-missing");
  });
});
