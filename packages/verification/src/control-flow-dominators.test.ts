import {
  buildDominatorTree,
  buildPostDominatorTree,
} from "@cj/restore/transformer/control-flow/dominator-tree.js";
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
