import { solveImmediateDominators } from "@cj/core/shared/dominators.js";
import {
  dependencyCycles,
  postorderFrom,
  reachableFrom,
  reversePostorderOf,
} from "@cj/core/shared/graph-traversal.js";
import {
  buildDominatorTree,
  buildPostDominatorTree,
} from "@cj/restore/transformer/control-flow/dominator-tree.js";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

function graph(entries: readonly (readonly [string, string[]])[]) {
  return new Map(entries);
}

describe("dominator tree", () => {
  it("builds the dominator chain of a linear graph", () => {
    const result = buildDominatorTree({
      nodes: ["a", "b", "c"],
      entry: "a",
      successors: graph([
        ["a", ["b"]],
        ["b", ["c"]],
        ["c", []],
      ]),
    });

    expect(result.backEdges).toEqual([]);
    expect([...result.reachable]).toEqual(["a", "b", "c"]);
    expect(result.idom.get("a")).toBeNull();
    expect(result.idom.get("b")).toBe("a");
    expect(result.idom.get("c")).toBe("b");
  });

  it("finds the join of a diamond and detects cycles through back edges", () => {
    const diamond = buildDominatorTree({
      nodes: ["entry", "left", "right", "join", "exit"],
      entry: "entry",
      successors: graph([
        ["entry", ["left", "right"]],
        ["left", ["join"]],
        ["right", ["join"]],
        ["join", ["exit"]],
        ["exit", []],
      ]),
    });

    expect(diamond.backEdges).toEqual([]);
    expect(diamond.idom.get("left")).toBe("entry");
    expect(diamond.idom.get("right")).toBe("entry");
    expect(diamond.idom.get("join")).toBe("entry");
    expect(diamond.idom.get("exit")).toBe("join");

    const cycle = buildDominatorTree({
      nodes: ["a", "b", "c"],
      entry: "a",
      successors: graph([
        ["a", ["b"]],
        ["b", ["c"]],
        ["c", ["b"]],
      ]),
    });

    expect(cycle.backEdges).toEqual([{ from: "c", to: "b" }]);
    expect(cycle.idom.get("b")).toBe("a");
  });

  it("computes post-dominators with the reversed graph", () => {
    const result = buildPostDominatorTree({
      nodes: ["entry", "left", "right", "join", "exit"],
      exit: "exit",
      successors: graph([
        ["entry", ["left", "right"]],
        ["left", ["join"]],
        ["right", ["join"]],
        ["join", ["exit"]],
        ["exit", []],
      ]),
    });

    expect(result.idom.get("exit")).toBeNull();
    expect(result.idom.get("join")).toBe("exit");
    expect(result.idom.get("left")).toBe("join");
    expect(result.idom.get("right")).toBe("join");
    expect(result.idom.get("entry")).toBe("join");
  });

  it("reports nodes that are not reachable from the entry", () => {
    const result = buildDominatorTree({
      nodes: ["a", "b", "orphan"],
      entry: "a",
      successors: graph([
        ["a", ["b"]],
        ["b", []],
        ["orphan", []],
      ]),
    });

    expect(result.unreachable).toEqual(["orphan"]);
    expect(result.reachable.has("orphan")).toBe(false);
  });

  it("is deterministic for the same graph", () => {
    const build = () =>
      buildDominatorTree({
        nodes: ["a", "b", "c", "d"],
        entry: "a",
        successors: graph([
          ["a", ["c", "b"]],
          ["b", ["d"]],
          ["c", ["d"]],
          ["d", []],
        ]),
      });

    const first = build();
    const second = build();

    expect(first.reversePostorder).toEqual(second.reversePostorder);
    expect([...first.idom]).toEqual([...second.idom]);
    expect(first.backEdges).toEqual(second.backEdges);
  });
});

function required<T>(value: T | null | undefined) {
  if (value == null) {
    throw new Error("expected a defined value");
  }

  return value;
}

const smallGraph = fc
  .record({
    size: fc.integer({ min: 1, max: 6 }),
    rootIndex: fc.integer({ min: 0, max: 5 }),
    edges: fc.array(
      fc.tuple(fc.integer({ min: 0, max: 5 }), fc.integer({ min: 0, max: 5 })),
      { maxLength: 18 }
    ),
  })
  .map(({ size, rootIndex, edges }) => {
    const nodes = Array.from({ length: size }, (_, index) =>
      String.fromCharCode(97 + index)
    );
    const root = required(nodes[rootIndex % size]);
    const successors = emptyAdjacency(nodes);

    for (const [from, to] of edges) {
      successors
        .get(required(nodes[from % size]))
        ?.push(required(nodes[to % size]));
    }

    return { nodes, root, successors };
  });

function emptyAdjacency(ids: Iterable<string>) {
  const adjacency = new Map<string, string[]>();

  for (const id of ids) {
    adjacency.set(id, []);
  }

  return adjacency;
}

function referenceReversePostorder(
  root: string,
  successors: ReadonlyMap<string, readonly string[]>
) {
  const visited = new Set<string>();
  const postorder: string[] = [];

  const visit = (id: string) => {
    if (visited.has(id)) {
      return;
    }

    visited.add(id);

    for (const next of successors.get(id) ?? []) {
      visit(next);
    }

    postorder.push(id);
  };

  visit(root);

  return postorder.reverse();
}

function referenceReachable(
  root: string,
  successors: ReadonlyMap<string, readonly string[]>
) {
  const seen = new Set([root]);
  const queue = [root];

  for (let index = 0; index < queue.length; index++) {
    const id = required(queue[index]);

    for (const next of successors.get(id) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }

  return seen;
}

function referenceHasCycle(
  nodes: readonly string[],
  successors: ReadonlyMap<string, readonly string[]>
) {
  const state = new Map(nodes.map((id) => [id, 0]));

  const visit = (id: string): boolean => {
    const current = state.get(id);

    if (current === 1) {
      return true;
    }

    if (current === 2) {
      return false;
    }

    state.set(id, 1);

    for (const next of successors.get(id) ?? []) {
      if (state.has(next) && visit(next)) {
        return true;
      }
    }

    state.set(id, 2);

    return false;
  };

  return nodes.some((id) => state.get(id) === 0 && visit(id));
}

function referenceImmediateDominators(
  root: string,
  successors: ReadonlyMap<string, readonly string[]>
) {
  const reachable = referenceReachable(root, successors);
  const predecessors = emptyAdjacency(reachable);

  for (const from of reachable) {
    for (const to of successors.get(from) ?? []) {
      if (reachable.has(to)) {
        predecessors.get(to)?.push(from);
      }
    }
  }

  const dominators = new Map(
    [...reachable].map((id) => [id, new Set(reachable)])
  );
  dominators.set(root, new Set([root]));

  let changed = true;

  while (changed) {
    changed = false;

    for (const id of reachable) {
      if (id === root) {
        continue;
      }

      const preds = predecessors.get(id) ?? [];
      const first = preds[0];
      const next =
        first == null ? new Set([id]) : new Set(dominators.get(first) ?? []);

      for (const pred of first == null ? [] : preds.slice(1)) {
        const predDominators = dominators.get(pred) ?? new Set<string>();
        const intersection = new Set(
          [...next].filter((candidate) => predDominators.has(candidate))
        );

        next.clear();

        for (const candidate of intersection) {
          next.add(candidate);
        }
      }

      next.add(id);

      const previous = dominators.get(id) ?? new Set<string>();

      if (
        next.size !== previous.size ||
        [...next].some((candidate) => !previous.has(candidate))
      ) {
        dominators.set(id, next);
        changed = true;
      }
    }
  }

  const idom = new Map<string, string | null>();

  for (const id of reachable) {
    if (id === root) {
      idom.set(id, root);

      continue;
    }

    const strict = [...(dominators.get(id) ?? [])].filter(
      (candidate) => candidate !== id
    );
    const candidate = strict.find((dominator) =>
      strict.every(
        (other) =>
          other === dominator ||
          (dominators.get(dominator)?.has(other) ?? false)
      )
    );

    idom.set(id, candidate ?? null);
  }

  return idom;
}

describe("shared graph traversal and immediate dominators", () => {
  it("handles empty graphs, self-loops and unreachable nodes", () => {
    expect(reversePostorderOf("root", () => [])).toEqual(["root"]);
    expect(postorderFrom("root", () => [], new Set())).toEqual(["root"]);
    expect([...reachableFrom("root", () => [])]).toEqual(["root"]);
    expect([...dependencyCycles(new Map())]).toEqual([]);

    expect(reversePostorderOf("a", (id) => (id === "a" ? ["a"] : []))).toEqual([
      "a",
    ]);
    expect([...dependencyCycles(new Map([["a", ["a"]]]))]).toEqual([
      { target: "a", path: ["a", "a"] },
    ]);

    const successors = new Map([
      ["a", ["b"]],
      ["b", []],
      ["orphan", ["orphan"]],
    ]);

    expect(
      reversePostorderOf<string>("a", (id) => successors.get(id) ?? [])
    ).toEqual(["a", "b"]);
    expect([
      ...reachableFrom<string>("a", (id) => successors.get(id) ?? []),
    ]).toEqual(["a", "b"]);
    expect([...dependencyCycles(successors)]).toEqual([
      { target: "orphan", path: ["orphan", "orphan"] },
    ]);

    const visited = new Set<string>();

    expect(
      postorderFrom("a", (id) => successors.get(id) ?? [], visited)
    ).toEqual(["b", "a"]);
    expect(
      postorderFrom("b", (id) => successors.get(id) ?? [], visited)
    ).toEqual([]);
  });

  it("enumerates cycle paths across multiple DFS roots deterministically", () => {
    const adjacency = new Map([
      ["a", ["b"]],
      ["b", ["a"]],
      ["c", ["c"]],
      ["d", ["a"]],
    ]);

    expect([...dependencyCycles(adjacency)]).toEqual([
      { target: "a", path: ["a", "b", "a"] },
      { target: "c", path: ["c", "c"] },
    ]);
  });

  it("matches a reference DFS order and reachability for random graphs", () => {
    fc.assert(
      fc.property(smallGraph, (small) => {
        const successors = (id: string) => small.successors.get(id) ?? [];
        const order = reversePostorderOf(small.root, successors);
        const reference = referenceReversePostorder(
          small.root,
          small.successors
        );

        expect(order).toEqual(reference);
        expect(new Set(order)).toEqual(
          referenceReachable(small.root, small.successors)
        );

        const reachable = reachableFrom(small.root, successors);

        expect([...reachable].sort()).toEqual(
          [...referenceReachable(small.root, small.successors)].sort()
        );

        const visited = new Set<string>();
        const forest: string[] = [];

        for (const node of small.nodes) {
          forest.push(...postorderFrom(node, successors, visited));
        }

        expect(forest).toHaveLength(small.nodes.length);
        expect(new Set(forest)).toEqual(new Set(small.nodes));
      }),
      { numRuns: 80, seed: 0x66_1a_00 }
    );
  });

  it("reports every cycle edge as a valid closed path and never misses a cycle", () => {
    fc.assert(
      fc.property(smallGraph, (small) => {
        const adjacency = new Map(
          small.nodes.map((id) => [id, small.successors.get(id) ?? []])
        );
        const cycles = [...dependencyCycles(adjacency)];

        expect(cycles.length > 0).toBe(
          referenceHasCycle(small.nodes, small.successors)
        );

        for (const { target, path } of cycles) {
          expect(path.length).toBeGreaterThanOrEqual(2);
          expect(path.at(-1)).toBe(target);
          expect(path.slice(0, -1)).toContain(target);
          expect(new Set(path.slice(0, -1)).size).toBe(path.length - 1);

          for (let index = 0; index < path.length - 1; index++) {
            const from = required(path[index]);
            const to = required(path[index + 1]);

            expect(adjacency.get(from) ?? []).toContain(to);
          }
        }
      }),
      { numRuns: 80, seed: 0x66_1b_00 }
    );
  });

  it("matches reference immediate dominators for random graphs", () => {
    fc.assert(
      fc.property(smallGraph, (small) => {
        const successors = (id: string) => small.successors.get(id) ?? [];
        const order = reversePostorderOf(small.root, successors);
        const predecessors = emptyAdjacency(small.nodes);

        for (const from of small.nodes) {
          for (const to of successors(from)) {
            predecessors.get(to)?.push(from);
          }
        }

        const solved = solveImmediateDominators(
          small.root,
          order,
          (id) => predecessors.get(id) ?? [],
          Number.POSITIVE_INFINITY
        );

        expect(solved.converged).toBe(true);
        expect(solved.workExceeded).toBe(false);
        expect(solved.idom.get(small.root)).toBe(small.root);
        expect(solved.idom.has(small.root)).toBe(true);

        const reference = referenceImmediateDominators(
          small.root,
          small.successors
        );

        for (const [id, expected] of reference) {
          expect(solved.idom.get(id) ?? null).toBe(expected);
        }
      }),
      { numRuns: 80, seed: 0x66_1c_00 }
    );
  });

  it("ignores unreachable prefixes and enforces iteration and work budgets", () => {
    const successors = new Map([
      ["entry", ["left", "right"]],
      ["left", ["join"]],
      ["right", ["join"]],
      ["join", ["exit"]],
      ["exit", []],
      ["orphan", ["orphan"]],
    ]);
    const order = reversePostorderOf<string>(
      "entry",
      (id) => successors.get(id) ?? []
    );
    const predecessors = emptyAdjacency(successors.keys());

    for (const [from, targets] of successors) {
      for (const to of targets) {
        predecessors.get(to)?.push(from);
      }
    }

    const predecessorsOf = (id: string) => predecessors.get(id) ?? [];

    const baseline = solveImmediateDominators(
      "entry",
      order,
      predecessorsOf,
      Number.POSITIVE_INFINITY
    );

    expect(baseline.converged).toBe(true);
    expect(baseline.idom.get("join")).toBe("entry");
    expect(baseline.idom.get("exit")).toBe("join");

    const prefixed = solveImmediateDominators(
      "entry",
      ["orphan", ...order],
      predecessorsOf,
      Number.POSITIVE_INFINITY
    );

    expect(prefixed.converged).toBe(true);
    expect(prefixed.idom.has("orphan")).toBe(false);

    for (const id of order) {
      if (id !== "entry") {
        expect(prefixed.idom.get(id)).toBe(baseline.idom.get(id));
      }
    }

    const empty = solveImmediateDominators(
      "entry",
      [],
      predecessorsOf,
      Number.POSITIVE_INFINITY
    );

    expect(empty).toEqual({
      idom: new Map([["entry", "entry"]]),
      rpoIndex: new Map(),
      iterations: 1,
      converged: true,
      workExceeded: false,
    });

    const oneIteration = solveImmediateDominators(
      "entry",
      order,
      predecessorsOf,
      1
    );

    expect(oneIteration.converged).toBe(false);
    expect(oneIteration.iterations).toBe(1);
    expect(oneIteration.workExceeded).toBe(false);

    const fractional = solveImmediateDominators(
      "entry",
      order,
      predecessorsOf,
      1.5
    );

    expect(fractional.converged).toBe(false);
    expect(fractional.iterations).toBe(1);

    for (const maxIterations of [
      0,
      -1,
      Number.NaN,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      Number.MAX_VALUE,
    ]) {
      const refused = solveImmediateDominators(
        "entry",
        order,
        predecessorsOf,
        maxIterations
      );

      expect(refused.converged).toBe(false);
      expect(refused.iterations).toBe(0);
    }

    const converged = solveImmediateDominators(
      "entry",
      order,
      predecessorsOf,
      2
    );

    expect(converged.converged).toBe(true);
    expect(converged.iterations).toBe(2);

    const noWork = solveImmediateDominators(
      "entry",
      order,
      predecessorsOf,
      Number.POSITIVE_INFINITY,
      0
    );

    expect(noWork.converged).toBe(false);
    expect(noWork.workExceeded).toBe(true);
    expect(noWork.iterations).toBe(1);

    const oneWork = solveImmediateDominators(
      "entry",
      order,
      predecessorsOf,
      Number.POSITIVE_INFINITY,
      1
    );

    expect(oneWork.converged).toBe(false);
    expect(oneWork.workExceeded).toBe(true);
    expect(oneWork.iterations).toBe(1);

    const enoughWork = solveImmediateDominators(
      "entry",
      order,
      predecessorsOf,
      Number.POSITIVE_INFINITY,
      18
    );

    expect(enoughWork.converged).toBe(true);
    expect(enoughWork.workExceeded).toBe(false);

    const invalidWork = solveImmediateDominators(
      "entry",
      order,
      predecessorsOf,
      Number.POSITIVE_INFINITY,
      Number.NaN
    );

    expect(invalidWork.converged).toBe(false);
    expect(invalidWork.workExceeded).toBe(true);

    for (const maxWork of [Number.MAX_SAFE_INTEGER + 1, Number.MAX_VALUE]) {
      const unsafeWork = solveImmediateDominators(
        "entry",
        order,
        predecessorsOf,
        Number.POSITIVE_INFINITY,
        maxWork
      );

      expect(unsafeWork.converged).toBe(false);
      expect(unsafeWork.workExceeded).toBe(true);
      expect(unsafeWork.iterations).toBe(1);
    }
  });
});
