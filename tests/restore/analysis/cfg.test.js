import { describe, expect, it } from "vitest";

import { outgoingOfKind } from "../../../src/restore/analysis/cfg.js";
import { buildFixture, findFunction } from "./helpers.js";

describe("cfg", () => {
  it("builds a program CFG and a separate CFG per nested function", () => {
    const fixture = buildFixture(`
      function outer(a) { return inner(a); }
      function inner(b) { return b + 1; }
    `);

    expect(fixture.program.kind).toBe("program");
    expect(fixture.program.nodes.length).toBeGreaterThan(2);
    expect(fixture.functions).toHaveLength(1 + 1 + 1);
    expect(findFunction(fixture.functions, "outer")).toBeTruthy();
    expect(findFunction(fixture.functions, "inner")).toBeTruthy();
    expect(fixture.program.unreachable).toEqual([]);
  });

  it("connects if / else through true, false and merge edges", () => {
    const fixture = buildFixture(`function f(a) { if (a) { return 1; } return 2; }`);
    const cfg = findFunction(fixture.functions, "f");
    const test = cfg.nodes.find((node) => node.kind === "test");

    expect(outgoingOfKind(cfg, test.id, "true")).toHaveLength(1);
    expect(outgoingOfKind(cfg, test.id, "false")).toHaveLength(1);
    expect(cfg.unreachable).toEqual([]);
  });

  it("marks code after an unconditional return as unreachable", () => {
    const fixture = buildFixture(`function f() { return 1; } function g() {}`);
    const f = findFunction(fixture.functions, "f");
    expect(f.unreachable).toEqual([]);

    const dead = buildFixture(`function h() { return 1; return 2; }`);
    const h = findFunction(dead.functions, "h");
    expect(h.unreachable.length).toBeGreaterThan(0);
  });

  it("models loop back edges and break targets", () => {
    const fixture = buildFixture(`
      function f(n) { let total = 0; while (n > 0) { if (n === 3) break; total += n; n--; } return total; }
    `);
    const cfg = findFunction(fixture.functions, "f");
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
    const cfg = findFunction(fixture.functions, "f");

    expect(cfg.nodes.filter((node) => node.kind === "case")).toHaveLength(3);
    expect(cfg.edges.some((edge) => edge.kind === "break")).toBe(true);
    expect(cfg.unreachable).toEqual([]);
  });

  it("keeps catch and finally reachable", () => {
    const fixture = buildFixture(`
      function f() { try { return 1; } catch (e) { return 2; } finally { console.log(3); } }
    `);
    const cfg = findFunction(fixture.functions, "f");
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
    const cfg = findFunction(fixture.functions, "f");

    expect(cfg.edges.some((edge) => edge.kind === "continue")).toBe(true);
    expect(cfg.edges.some((edge) => edge.kind === "break")).toBe(true);
    expect(cfg.unreachable).toEqual([]);
  });

  it("treats an arrow expression body as an implicit return", () => {
    const fixture = buildFixture(`const f = (a) => a + 1;`);
    const cfg = findFunction(fixture.functions, null);

    expect(cfg.nodes.some((node) => node.kind === "return")).toBe(true);
    expect(cfg.edges.some((edge) => edge.kind === "return")).toBe(true);
  });

  it("is deterministic across rebuilds", () => {
    const code = `function f(a) { if (a) { return 1; } for (let i = 0; i < a; i++) { a++; } return a; }`;
    const first = buildProgramCFGFrom(code);
    const second = buildProgramCFGFrom(code);

    expect(first.nodes.map((node) => [node.id, node.kind])).toEqual(
      second.nodes.map((node) => [node.id, node.kind]),
    );
    expect(first.edges).toEqual(second.edges);
  });
});

function buildProgramCFGFrom(code) {
  return buildFixture(code).program;
}
