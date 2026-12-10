import { parse } from "@babel/parser";
import type { ParserOptions } from "@babel/parser";
import traverseModule from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type { Program } from "@babel/types";
import { summarizeDecisions } from "@cj/restore/model/decision.js";
import type { DecisionVerdict } from "@cj/restore/model/decision.js";
import { createStats } from "@cj/restore/model/stats.js";
import type { TransformStats } from "@cj/restore/model/stats.js";
import { runDeadBranches } from "@cj/restore/transformer/statement/dead-branches.js";
import { describe, expect, it } from "vitest";

const traverse = traverseModule;

const PARSER_OPTIONS = {
  sourceType: "script",
  allowReturnOutsideFunction: true,
} satisfies ParserOptions;

interface Span {
  start: number | null | undefined;
  end: number | null | undefined;
}

interface ProgramPathHolder {
  programPath: NodePath<Program> | null;
}

function prepare(code: string) {
  const ast = parse(code, PARSER_OPTIONS);
  const holder: ProgramPathHolder = {
    programPath: null,
  };

  traverse(ast, {
    Program(path) {
      holder.programPath = path;
      path.stop();
    },
  });

  const { programPath } = holder;

  if (programPath === null) {
    throw new Error("parse produced no Program path");
  }

  return programPath;
}

function run(code: string) {
  const programPath = prepare(code);
  const stats = createStats();

  runDeadBranches(programPath, stats);

  return stats;
}

function originalIfSpans(code: string) {
  const programPath = prepare(code);
  const spans: Span[] = [];

  programPath.traverse({
    IfStatement(path) {
      spans.push({ start: path.node.start, end: path.node.end });
    },
  });

  return spans;
}

function decisionsOf(stats: TransformStats, verdict: DecisionVerdict) {
  return stats.decisions.entries.filter((entry) => entry.verdict === verdict);
}

function firstOf<T>(items: readonly T[]) {
  const [first] = items;

  if (first === undefined) {
    throw new Error("expected at least one decision");
  }

  return first;
}

describe("deadBranches adjudication · accept", () => {
  it("records one accept per folded IfStatement using the original span", () => {
    const code =
      'function f() { if (false) { log.push("dead"); } if (true) { return 1; } }';
    const stats = run(code);
    const accepts = decisionsOf(stats, "accept");

    expect(stats.deadBranchFold).toBe(2);
    expect(accepts).toHaveLength(2);

    for (const entry of accepts) {
      expect(entry).toMatchObject({
        pass: "deadBranches",
        kind: "fold-branch",
        nodeType: "IfStatement",
        verdict: "accept",
        check: "constant-test",
        code: null,
      });
      expect(Number.isInteger(entry.start)).toBe(true);
      expect(Number.isInteger(entry.end)).toBe(true);
      expect(entry.path).toBeUndefined();
    }

    expect(summarizeDecisions(stats.decisions)).toMatchObject({
      total: 2,
      accept: 2,
      reject: 0,
      conflicts: 0,
    });

    const recorded = accepts
      .map((entry) => `${entry.start}:${entry.end}`)
      .sort();
    const original = originalIfSpans(code)
      .map((span) => `${span.start}:${span.end}`)
      .sort();

    expect(recorded).toEqual(original);
  });

  it("assigns ordinals in deterministic traversal order", () => {
    const stats = run(
      "function f() { if (x) {} if (false) { var y = 1; } if (true) { log(); } }"
    );
    const rejects = decisionsOf(stats, "reject");
    const accepts = decisionsOf(stats, "accept");

    // 非常量 test 不参与决策序号；拒绝与接受按遍历顺序连续编号。
    expect(rejects).toHaveLength(1);
    expect(accepts).toHaveLength(1);
    expect(firstOf(rejects).ordinal).toBe(0);
    expect(firstOf(accepts).ordinal).toBe(1);
  });

  it("is deterministic across independent runs", () => {
    const code =
      'function f() { if (true) { log.push("kept"); } if (false) { var z = 1; } }';
    const first = run(code);
    const second = run(code);

    expect(first.decisions.entries).toEqual(second.decisions.entries);
    expect(summarizeDecisions(first.decisions)).toEqual(
      summarizeDecisions(second.decisions)
    );
  });
});

describe("deadBranches adjudication · reject", () => {
  it("records hoisted-binding-in-branch for a removed var", () => {
    const code = "function f() { if (false) { var x = 1; } return typeof x; }";
    const stats = run(code);
    const rejects = decisionsOf(stats, "reject");

    expect(stats.deadBranchFold).toBe(0);
    expect(rejects).toHaveLength(1);
    expect(firstOf(rejects)).toMatchObject({
      pass: "deadBranches",
      kind: "fold-branch",
      nodeType: "IfStatement",
      verdict: "reject",
      check: "hoisting",
      code: "hoisted-binding-in-branch",
    });
    expect(Number.isInteger(firstOf(rejects).start)).toBe(true);
    expect(Number.isInteger(firstOf(rejects).end)).toBe(true);
  });

  it("records hoisted-binding-in-branch for a removed function declaration", () => {
    const stats = run(
      "function f() { if (false) { function g() {} } return typeof g; }"
    );
    const rejects = decisionsOf(stats, "reject");

    expect(rejects).toHaveLength(1);
    expect(firstOf(rejects).code).toBe("hoisted-binding-in-branch");
  });

  it("records declaration-branch for a kept declaration statement", () => {
    const stats = run("function f() { if (true) function g() {} return g; }");
    const rejects = decisionsOf(stats, "reject");

    expect(rejects).toHaveLength(1);
    expect(firstOf(rejects)).toMatchObject({
      verdict: "reject",
      check: "hoisting",
      code: "declaration-branch",
    });
  });

  it("records directive-branch when the kept branch would become a directive", () => {
    const stats = run('function f() { if (true) { "use strict"; log(); } }');
    const rejects = decisionsOf(stats, "reject");

    expect(rejects).toHaveLength(1);
    expect(firstOf(rejects)).toMatchObject({
      verdict: "reject",
      check: "directive-prologue",
      code: "directive-branch",
    });
  });

  it("records completion-value at script completion position", () => {
    const stats = run("if (false) { log(); }");
    const rejects = decisionsOf(stats, "reject");

    expect(stats.deadBranchFold).toBe(0);
    expect(rejects).toHaveLength(1);
    expect(firstOf(rejects)).toMatchObject({
      verdict: "reject",
      check: "completion-value",
      code: "completion-value",
    });
  });

  it("anchors a reject at the original IfStatement span", () => {
    const code = "function f() { if (false) { var x = 1; } return x; }";
    const stats = run(code);
    const reject = firstOf(decisionsOf(stats, "reject"));
    const span = firstOf(originalIfSpans(code));

    expect({ start: reject.start, end: reject.end }).toEqual(span);
  });

  it("records a pass-level reject with a stable Program anchor for dynamic scope", () => {
    const code = "function f(o) { with (o) { x; } }";
    const stats = run(code);
    const rejects = decisionsOf(stats, "reject");

    expect(stats.deadBranchFold).toBe(0);
    expect(rejects).toHaveLength(1);
    expect(firstOf(rejects)).toMatchObject({
      pass: "deadBranches",
      kind: "fold-branch",
      nodeType: "Program",
      start: null,
      end: null,
      path: "Program",
      ordinal: 0,
      verdict: "reject",
      check: "dynamic-scope",
      code: "with-statement",
    });

    const again = run(code);

    expect(firstOf(again.decisions.entries).anchorId).toBe(
      firstOf(rejects).anchorId
    );
  });

  it("does not record a decision when the test is not constant", () => {
    const stats = run("if (x) { log(); }");

    expect(stats.decisions.entries).toHaveLength(0);
    expect(summarizeDecisions(stats.decisions).total).toBe(0);
  });
});
