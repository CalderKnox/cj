import * as t from "@babel/types";
import {
  buildControlDependence,
  computePostDominators,
  postDominates,
} from "@cj/analysis/cdg.js";
import type { ControlDependenceEdge } from "@cj/analysis/cdg.js";
import type { FunctionCFG } from "@cj/analysis/cfg.js";
import { describe, expect, it } from "vitest";

import { buildFixture, findFunction } from "./helpers.js";

const defined = <T>(value: T | null | undefined) => {
  if (value == null) {
    throw new Error("expected a defined value");
  }

  return value;
};

function analyze(code: string, name = "f") {
  const fixture = buildFixture(code);
  const cfg = findFunction(fixture.functions, name);

  if (!cfg) {
    throw new Error(`no function named ${name}`);
  }

  return { cfg, result: buildControlDependence(cfg) };
}

function testNode(cfg: FunctionCFG, name?: string) {
  const node = cfg.nodes.find((entry) => {
    if (entry.kind !== "test") {
      return false;
    }

    if (name == null) {
      return true;
    }

    // SAFETY: test nodes wrap a test expression; the fixtures only use
    // identifier tests or a binary expression whose left side is an identifier.
    const ast = entry.node as
      | (t.Node & { name?: unknown; left?: { name?: unknown } })
      | null;

    return ast?.name === name || ast?.left?.name === name;
  });

  if (!node) {
    throw new Error(`no test node${name ? ` for ${name}` : ""}`);
  }

  return node;
}

function nodeOfType(cfg: FunctionCFG, type: string) {
  const node = cfg.nodes.find((entry) => entry.node?.type === type);

  if (!node) {
    throw new Error(`no node of type ${type}`);
  }

  return node;
}

function callStatement(cfg: FunctionCFG, name: string) {
  const node = cfg.nodes.find((entry) => {
    const ast = entry.node;

    if (!ast || ast.type !== "ExpressionStatement") {
      return false;
    }

    const expression = ast.expression;

    return (
      expression.type === "CallExpression" &&
      t.isIdentifier(expression.callee) &&
      expression.callee.name === name
    );
  });

  if (!node) {
    throw new Error(`no call statement ${name}()`);
  }

  return node;
}

function hasEdge(
  edges: readonly ControlDependenceEdge[],
  from: number,
  to: number
) {
  return edges.some((edge) => edge.from === from && edge.to === to);
}

describe(computePostDominators, () => {
  it("puts the merge point and exit after a branch, but not the branch body", () => {
    const { cfg } = analyze("function f(c) { if (c) { x(); } y(); }");
    const test = testNode(cfg, "c");
    const body = callStatement(cfg, "x");
    const result = computePostDominators(cfg);

    expect(result.domain.has(test.id)).toBe(true);
    expect(postDominates(result, body.id, test.id)).toBe(false);
    expect(postDominates(result, cfg.exit, test.id)).toBe(true);
    expect(result.immediatePostDominator.get(cfg.exit)).toBeNull();
  });
});

/**
 * 独立参考实现：集合式后支配不动点 + FOW 直接遍历。
 * 只用于小夹具对照，不进入生产代码。
 */
function setBasedOracle(cfg: FunctionCFG) {
  const ids = cfg.nodes.map((node) => node.id);
  const canReachExit = new Set([cfg.exit]);
  const queue = [cfg.exit];

  for (let index = 0; index < queue.length; index++) {
    for (const edge of cfg.predecessors.get(defined(queue[index])) ?? []) {
      if (!canReachExit.has(edge.from)) {
        canReachExit.add(edge.from);
        queue.push(edge.from);
      }
    }
  }

  const domain = new Set(
    [...cfg.reachable].filter((id) => canReachExit.has(id))
  );
  const sets = new Map<number, Set<number>>();

  for (const id of ids) {
    sets.set(id, canReachExit.has(id) ? new Set(canReachExit) : new Set([id]));
  }

  sets.set(cfg.exit, new Set([cfg.exit]));

  for (
    let iteration = 0;
    iteration < ids.length * ids.length + 100;
    iteration++
  ) {
    let changed = false;

    for (const id of ids) {
      if (!canReachExit.has(id)) {
        continue;
      }

      const successors = (cfg.successors.get(id) ?? [])
        .map((edge) => edge.to)
        .filter((candidate) => canReachExit.has(candidate));
      const next = new Set([id]);
      let first = true;

      for (const successor of successors) {
        const successorSet = defined(sets.get(successor));

        if (first) {
          for (const value of successorSet) {
            if (value !== id) {
              next.add(value);
            }
          }

          first = false;
        } else {
          for (const value of next) {
            if (value !== id && !successorSet.has(value)) {
              next.delete(value);
            }
          }
        }
      }

      if (
        next.size !== defined(sets.get(id)).size ||
        [...next].some((value) => !defined(sets.get(id)).has(value))
      ) {
        sets.set(id, next);
        changed = true;
      }
    }

    if (!changed) {
      break;
    }
  }

  const immediate = new Map<number, number | null>([[cfg.exit, null]]);

  for (const id of ids) {
    if (id === cfg.exit || !domain.has(id)) {
      continue;
    }

    const proper = [...defined(sets.get(id))].filter(
      (candidate) => candidate !== id
    );
    proper.sort(
      (left, right) =>
        defined(sets.get(right)).size - defined(sets.get(left)).size ||
        left - right
    );
    immediate.set(id, proper[0] ?? null);
  }

  const edges = new Set<string>();

  for (const edge of cfg.edges) {
    if (!domain.has(edge.from) || !domain.has(edge.to)) {
      continue;
    }

    if (defined(sets.get(edge.from)).has(edge.to)) {
      continue;
    }

    const stop = immediate.get(edge.from) ?? null;
    const visited = new Set<number>();
    let current: number | null = edge.to;

    while (current != null && current !== stop && !visited.has(current)) {
      visited.add(current);

      if (current !== edge.from) {
        edges.add(`${edge.from}:${current}`);
      }

      current = immediate.get(current) ?? null;
    }
  }

  return { immediate, edges };
}

describe(buildControlDependence, () => {
  it("makes the if body control dependent on the test", () => {
    const { cfg, result } = analyze("function f(c) { if (c) { x(); } y(); }");
    const test = testNode(cfg, "c");
    const body = callStatement(cfg, "x");

    expect(hasEdge(result.edges, test.id, body.id)).toBe(true);
    expect(result.complete).toBe(true);
  });

  it("makes statements after an early return control dependent on the test", () => {
    const { cfg, result } = analyze(
      "function f(c) { if (c) { return 1; } y(); }"
    );
    const test = testNode(cfg, "c");
    const returned = nodeOfType(cfg, "ReturnStatement");
    const after = callStatement(cfg, "y");

    expect(hasEdge(result.edges, test.id, returned.id)).toBe(true);
    expect(hasEdge(result.edges, test.id, after.id)).toBe(true);
  });

  it("makes the loop body control dependent on the loop test", () => {
    const { cfg, result } = analyze(
      "function f(c) { while (c) { x(); } y(); }"
    );
    const test = testNode(cfg, "c");
    const body = callStatement(cfg, "x");
    const after = callStatement(cfg, "y");

    expect(hasEdge(result.edges, test.id, body.id)).toBe(true);
    expect(hasEdge(result.edges, test.id, after.id)).toBe(false);
  });

  it("models a do-while body as dependent on the back-edge test", () => {
    const { cfg, result } = analyze(
      "function f(c) { do { x(); } while (c); y(); }"
    );
    const test = testNode(cfg, "c");
    const body = callStatement(cfg, "x");

    expect(hasEdge(result.edges, test.id, body.id)).toBe(true);
  });

  it("separates nested test controllers", () => {
    const { cfg, result } = analyze(
      "function f(a, b) { if (a) { if (b) { x(); } } y(); }"
    );
    const outer = testNode(cfg, "a");
    const inner = testNode(cfg, "b");
    const body = callStatement(cfg, "x");

    expect(hasEdge(result.edges, outer.id, inner.id)).toBe(true);
    expect(hasEdge(result.edges, inner.id, body.id)).toBe(true);
  });

  it("reports a reachable node with no path to exit instead of inventing a CDG", () => {
    const { result } = analyze("function f() { for (;;) { x(); } }");

    expect(result.limitations).toContain("cdg-no-exit-path");
    expect(result.complete).toBe(false);
  });

  it("is deterministic and bounded", () => {
    const { cfg } = analyze(
      "function f(a, b) { if (a) { if (b) { x(); } } y(); }"
    );
    const first = buildControlDependence(cfg);
    const second = buildControlDependence(cfg);

    expect(second.edges).toEqual(first.edges);
    expect(second.immediatePostDominator).toEqual(first.immediatePostDominator);

    const bounded = buildControlDependence(cfg, { maxEdges: 0 });

    expect(bounded.edges).toEqual([]);
    expect(bounded.truncated).toBe(true);
    expect(bounded.limitations).toContain("cdg-edge-budget");
    expect(bounded.complete).toBe(false);

    const workBounded = buildControlDependence(cfg, { maxWork: 0 });
    const iterationBounded = buildControlDependence(cfg, { maxIterations: 0 });

    expect(workBounded.converged).toBe(false);
    expect(workBounded.truncated).toBe(true);
    expect(workBounded.complete).toBe(false);
    expect(workBounded.limitations).toContain("cdg-work-budget");
    expect(iterationBounded.converged).toBe(false);
    expect(iterationBounded.truncated).toBe(true);
    expect(iterationBounded.complete).toBe(false);
    expect(iterationBounded.limitations).toContain("cdg-not-converged");
  });

  it("matches a set-based post-dominator oracle on hard shapes", () => {
    const cases = [
      "function f(v){ switch (v) { case 1: a(); break; case 2: b(); break; default: c(); } d(); }",
      "function f(){ outer: for (let i=0;i<3;i++) { for (;;) { break outer; } } y(); }",
      "function f(c){ for (let i=0;i<3;i++) { if (c) { continue; } x(); } y(); }",
      "function f(){ try { a(); } finally { b(); } c(); }",
    ];

    for (const code of cases) {
      const fixture = buildFixture(code);
      const cfg = defined(findFunction(fixture.functions, "f"));
      const got = computePostDominators(cfg);
      const want = setBasedOracle(cfg);
      const gotImmediate = new Map(
        [...got.immediatePostDominator].filter(([id]) => id !== cfg.exit)
      );

      expect(gotImmediate.size, code).toBe(want.immediate.size - 1);

      for (const [id, parent] of gotImmediate) {
        expect(parent, `${code}: ipdom(${id})`).toBe(
          want.immediate.get(id) ?? null
        );
      }

      const gotEdges = new Set(
        buildControlDependence(cfg).edges.map(
          (edge) => `${edge.from}:${edge.to}`
        )
      );

      expect([...gotEdges].sort(), code).toEqual([...want.edges].sort());
    }
  });
});
