import { outgoingOfKind } from "@cj/analysis/cfg.js";
import type { FunctionCFG } from "@cj/analysis/cfg.js";
import { describe, expect, it } from "vitest";

import { buildFixture, findFunction } from "./helpers.js";

const defined = <T>(value: T | null | undefined) => {
  if (value == null) {
    throw new Error("expected a defined value");
  }

  return value;
};

function requireFunction(functions: FunctionCFG[], name: string | null) {
  const found = findFunction(functions, name);

  if (!found) {
    throw new Error(`missing function ${name}`);
  }

  return found;
}

describe("cfg", () => {
  it("builds a program CFG and a separate CFG per nested function", () => {
    const fixture = buildFixture(`
      function outer(a) { return inner(a); }
      function inner(b) { return b + 1; }
    `);

    expect(fixture.program.kind).toBe("program");
    expect(fixture.program.nodes.length).toBeGreaterThan(2);
    expect(fixture.functions).toHaveLength(1 + 1 + 1);
    expect(requireFunction(fixture.functions, "outer")).toBeTruthy();
    expect(requireFunction(fixture.functions, "inner")).toBeTruthy();
    expect(fixture.program.unreachable).toEqual([]);
  });

  it("connects if / else through true, false and merge edges", () => {
    const fixture = buildFixture(
      `function f(a) { if (a) { return 1; } return 2; }`
    );

    const cfg = requireFunction(fixture.functions, "f");
    const test = defined(cfg.nodes.find((node) => node.kind === "test"));

    expect(outgoingOfKind(cfg, test.id, "true")).toHaveLength(1);
    expect(outgoingOfKind(cfg, test.id, "false")).toHaveLength(1);
    expect(cfg.unreachable).toEqual([]);
  });

  it("marks code after an unconditional return as unreachable", () => {
    const fixture = buildFixture(`function f() { return 1; } function g() {}`);
    const f = requireFunction(fixture.functions, "f");
    expect(f.unreachable).toEqual([]);

    const dead = buildFixture(`function h() { return 1; return 2; }`);
    const h = requireFunction(dead.functions, "h");
    expect(h.unreachable.length).toBeGreaterThan(0);
  });

  it("models loop back edges and break targets", () => {
    const fixture = buildFixture(`
      function f(n) { let total = 0; while (n > 0) { if (n === 3) break; total += n; n--; } return total; }
    `);

    const cfg = requireFunction(fixture.functions, "f");
    const backEdges = cfg.edges.filter((edge) => edge.kind === "back");
    const breakEdges = cfg.edges.filter((edge) => edge.kind === "break");

    expect(backEdges.length).toBeGreaterThan(0);
    expect(breakEdges.length).toBeGreaterThan(0);
    expect(cfg.unreachable).toEqual([]);
  });

  it("models switch fallthrough, default and break", () => {
    const fixture = buildFixture(`
      function f(x) { switch (x) { case 1: x = 2; case 2: x = 3; break; default: x = 4; } return x; }
    `);

    const cfg = requireFunction(fixture.functions, "f");

    expect(cfg.nodes.filter((node) => node.kind === "case")).toHaveLength(3);
    expect(cfg.edges.some((edge) => edge.kind === "break")).toBe(true);
    expect(cfg.unreachable).toEqual([]);
  });

  it("keeps catch and finally reachable", () => {
    const fixture = buildFixture(`
      function f() { try { return 1; } catch (e) { return 2; } finally { console.log(3); } }
    `);

    const cfg = requireFunction(fixture.functions, "f");
    const kinds = new Set(cfg.nodes.map((node) => node.kind));

    expect(kinds.has("try")).toBe(true);
    expect(kinds.has("catch")).toBe(true);
    expect(kinds.has("finally")).toBe(true);
    expect(cfg.unreachable).toEqual([]);
  });

  it("resolves labeled break / continue targets", () => {
    const fixture = buildFixture(`
      function f(xs) {
        outer: for (const x of xs) {
          for (const y of xs) {
            if (y) continue outer;
            if (x) break outer;
          }
        }
        return 1;
      }
    `);

    const cfg = requireFunction(fixture.functions, "f");

    expect(cfg.edges.some((edge) => edge.kind === "continue")).toBe(true);
    expect(cfg.edges.some((edge) => edge.kind === "break")).toBe(true);
    expect(cfg.unreachable).toEqual([]);
  });

  it("gives a labeled break target a path to the statement after the loop", () => {
    const fixture = buildFixture(`
      function f(c, xs) {
        let x = 1;
        outer: for (const y of xs) {
          if (c) x = 2;
          break outer;
        }
        return x;
      }
    `);

    const cfg = requireFunction(fixture.functions, "f");
    const breakNode = defined(cfg.nodes.find((node) => node.kind === "break"));
    const target = defined(defined(cfg.successors.get(breakNode.id))[0]?.to);
    const ret = defined(cfg.nodes.find((node) => node.kind === "return"));

    expect(target).toBeDefined();
    expect(defined(cfg.successors.get(target)).length).toBeGreaterThan(0);
    expect(cfg.unreachable).toEqual([]);
    // break 目标必须能到达 return：从 target 做一次可达性检查。
    const seen = new Set([target]);
    const queue = [target];

    while (queue.length > 0) {
      for (const edge of cfg.successors.get(defined(queue.shift())) ?? []) {
        if (seen.has(edge.to)) {
          continue;
        }

        seen.add(edge.to);
        queue.push(edge.to);
      }
    }

    expect(seen.has(ret.id)).toBe(true);
  });

  it("enters a for body from the test before the update", () => {
    const fixture = buildFixture(`
      function f(n) { for (let i = 0; i < n; i = i + 1) { consume(i); } return n; }
    `);

    const cfg = requireFunction(fixture.functions, "f");
    const test = defined(cfg.nodes.find((node) => node.kind === "test"));
    const update = defined(cfg.nodes.find((node) => node.kind === "update"));

    const trueEdge = defined(
      defined(cfg.successors.get(test.id)).find((edge) => edge.kind === "true")
    );

    expect(trueEdge).toBeDefined();
    expect(trueEdge.to).not.toBe(update.id);
    // update 只回到 test。
    expect(
      defined(cfg.successors.get(update.id)).map((edge) => edge.to)
    ).toEqual([test.id]);
  });

  it("labels switch case edges as case predicates, not boolean tests", () => {
    const fixture = buildFixture(`
      function f(x) { switch (x) { case 0: return "zero"; default: return "other"; } }
    `);

    const cfg = requireFunction(fixture.functions, "f");

    const caseTest = defined(
      cfg.nodes.find(
        (node) =>
          node.kind === "test" && node.path?.parentPath?.isSwitchCase?.()
      )
    );

    expect(caseTest).toBeDefined();
    const edges = defined(cfg.successors.get(caseTest.id));
    expect(
      edges.every((edge) => edge.kind === "case" || edge.kind === "false")
    ).toBe(true);
    expect(edges.some((edge) => edge.kind === "true")).toBe(false);
  });

  it("treats an arrow expression body as an implicit return", () => {
    const fixture = buildFixture(`const f = (a) => a + 1;`);
    const cfg = requireFunction(fixture.functions, null);

    expect(cfg.nodes.some((node) => node.kind === "return")).toBe(true);
    expect(cfg.edges.some((edge) => edge.kind === "return")).toBe(true);
  });

  it("registers functions inside parameter defaults and for-of iterables", () => {
    const fixture = buildFixture(`
      function f(cb = () => 1, xs) {
        for (const x of (() => xs)()) { consume(x); }
      }
    `);

    expect(
      fixture.functions.filter((cfg) => cfg.kind === "function")
    ).toHaveLength(3);
    expect(
      fixture.functions.some(
        (cfg) => cfg.kind === "function" && cfg.name === "f"
      )
    ).toBe(true);
  });

  it("is deterministic across rebuilds", () => {
    const code = `function f(a) { if (a) { return 1; } for (let i = 0; i < a; i++) { a++; } return a; }`;
    const first = buildProgramCFGFrom(code);
    const second = buildProgramCFGFrom(code);

    expect(first.nodes.map((node) => [node.id, node.kind])).toEqual(
      second.nodes.map((node) => [node.id, node.kind])
    );
    expect(first.edges).toEqual(second.edges);
  });
});

function buildProgramCFGFrom(code: string) {
  return buildFixture(code).program;
}
