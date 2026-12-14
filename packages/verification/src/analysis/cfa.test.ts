import { buildCallGraph } from "@cj/analysis/callgraph.js";
import { analyzeControlFlow } from "@cj/analysis/cfa.js";
import type {
  CFAAnalysisOptions,
  CFAAnalysisResult,
  CFAFunctionResult,
} from "@cj/analysis/cfa.js";
import type { FunctionCFG } from "@cj/analysis/cfg.js";
import { describe, expect, it } from "vitest";

import { buildFixture } from "./helpers.js";

const defined = <T>(value: T | null | undefined) => {
  if (value == null) {
    throw new Error("expected a defined value");
  }

  return value;
};

function analyze(code: string, options: CFAAnalysisOptions = {}) {
  const fixture = buildFixture(code);
  const callgraph = buildCallGraph(fixture);

  return {
    fixture,
    cfa: analyzeControlFlow(fixture, { callgraph, ...options }),
  };
}

function functionEntry(cfa: CFAAnalysisResult, name: string) {
  const entry = cfa.functions.find((candidate) => candidate.name === name);

  if (!entry) {
    throw new Error(`missing function ${name}`);
  }

  return entry;
}

/** 沿 immediate-dominator 链判断 `ancestor` 是否支配 `nodeId`。 */
function dominates(entry: CFAFunctionResult, ancestor: number, nodeId: number) {
  let current: number | null | undefined = nodeId;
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
    const cfg = defined(
      fixture.functions.find((candidate) => candidate.name === "f")
    );
    const test = defined(cfg.nodes.find((node) => node.kind === "test"));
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
    expect(defined(entry.loops[0]).size).toBeGreaterThanOrEqual(2);
    expect(defined(entry.loops[0]).latches.length).toBeGreaterThanOrEqual(1);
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

  it("accepts positive CFA budgets and refuses invalid budgets", () => {
    expect(() =>
      analyze("function f() { return 1; }", { maxNodes: 1 })
    ).not.toThrow();

    for (const options of [
      { maxNodes: 0 },
      { maxIterations: 1.5 },
      { maxLoopNodes: -1 },
    ]) {
      expect(() => analyze("function f() { return 1; }", options)).toThrow(
        /positive integer/
      );
    }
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

/**
 * 小图参考实现：经典完整支配集数据流。新实现改成 idom + 区间编号后，
 * 用它做差分验证，确认语义没有随复杂度优化漂移。
 */
function referenceImmediateDominators(cfg: FunctionCFG) {
  const nodes = [...cfg.reachable].sort((left, right) => left - right);
  const allowed = new Set(nodes);
  const predecessors = new Map<number, number[]>();

  for (const nodeId of nodes) {
    predecessors.set(nodeId, []);
  }

  for (const nodeId of nodes) {
    for (const edge of cfg.predecessors.get(nodeId) ?? []) {
      if (allowed.has(edge.from)) {
        defined(predecessors.get(nodeId)).push(edge.from);
      }
    }
  }

  const dominators = new Map(nodes.map((nodeId) => [nodeId, new Set(nodes)]));

  dominators.set(cfg.entry, new Set([cfg.entry]));

  for (let round = 0; round <= nodes.length; round++) {
    let changed = false;

    for (const nodeId of nodes) {
      if (nodeId === cfg.entry) {
        continue;
      }

      const next = new Set([nodeId]);
      const incoming = predecessors.get(nodeId) ?? [];

      if (incoming.length > 0) {
        let intersection = null;

        for (const pred of incoming) {
          const set = dominators.get(pred);

          if (intersection == null) {
            intersection = new Set(defined(set));
          } else {
            for (const value of intersection) {
              if (!defined(set).has(value)) {
                intersection.delete(value);
              }
            }
          }
        }

        for (const value of intersection ?? []) {
          next.add(value);
        }
      }

      if (!sameReferenceSet(next, defined(dominators.get(nodeId)))) {
        dominators.set(nodeId, next);
        changed = true;
      }
    }

    if (!changed) {
      break;
    }
  }

  const idom = new Map<number, number | null>();

  for (const nodeId of nodes) {
    const strict = [...defined(dominators.get(nodeId))]
      .filter((candidate) => candidate !== nodeId)
      .sort((left, right) => left - right);
    let result: number | null = null;

    for (const candidate of strict) {
      const candidateSet = defined(dominators.get(candidate));

      if (
        strict.every((other) => other === candidate || candidateSet.has(other))
      ) {
        result = candidate;
        break;
      }
    }

    idom.set(nodeId, result);
  }

  return idom;
}

function sameReferenceSet(
  left: ReadonlySet<number>,
  right: ReadonlySet<number>
) {
  if (left.size !== right.size) {
    return false;
  }

  for (const value of left) {
    if (!right.has(value)) {
      return false;
    }
  }

  return true;
}

describe("CFA dominators against a reference implementation", () => {
  const samples = [
    "function f(a) { let b = 0; if (a) { b = 1; } else { b = 2; } return b; }",
    "function f(a) { let i = 0; while (i < a) { i = i + 1; } return i; }",
    "function f(a) { for (let i = 0; i < a; i++) { if (i % 2) { continue; } a--; } }",
    "function f(a) { do { a--; } while (a); return a; }",
    "function f(a) { switch (a) { case 1: return 1; case 2: break; default: a++; } return a; }",
    "function f(a) { try { a(); } catch (error) { return 1; } finally { a = 2; } return a; }",
    "function f(a) { while (a) { while (a > 1) { a--; } a--; } }",
  ];

  it.each(samples)("matches the reference for %s", (code) => {
    const { fixture, cfa } = analyze(code);

    for (const cfg of [fixture.program, ...fixture.functions]) {
      const entry = defined(
        cfa.functions.find((candidate) => candidate.cfgId === cfg.id)
      );
      const reference = referenceImmediateDominators(cfg);

      expect(entry).toBeTruthy();

      for (const [nodeId, expected] of [...reference].sort(
        (left, right) => left[0] - right[0]
      )) {
        expect(entry.immediateDominators[String(nodeId)]).toBe(expected);
      }
    }
  });
});
