import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";
import { describe, expect, it } from "vitest";

import { createStats } from "../../src/restore/model/stats.js";
import { runPureStatements } from "../../src/restore/transformer/statement/pure-statements.js";

const traverse = traverseModule.default ?? traverseModule;

const PARSER_OPTIONS = {
  sourceType: "unambiguous",
  allowReturnOutsideFunction: true,
};

/** 在 Program 路径上运行 pass；`mutate` 用于构造源码无法触发的防御分支。 */
function run(code, mutate) {
  const ast = parse(code, PARSER_OPTIONS);
  let programPath = null;

  traverse(ast, {
    Program(path) {
      programPath = path;
      path.stop();
    },
  });

  if (mutate) {
    mutate(programPath);
  }

  const stats = createStats();
  runPureStatements(programPath, stats);

  return stats;
}

function entriesWithVerdict(stats, verdict) {
  return stats.decisions.entries.filter((entry) => entry.verdict === verdict);
}

describe("runPureStatements adjudication: accept", () => {
  it("records an accept with the removed statement span before removal", () => {
    const code = "function f() { 0; return 1; }";
    const stats = run(code);
    const [entry] = stats.decisions.entries;

    expect(stats.pureStatementRemoval).toBe(1);
    expect(entry).toMatchObject({
      pass: "pureStatements",
      kind: "remove-statement",
      nodeType: "ExpressionStatement",
      ordinal: 0,
      verdict: "accept",
      check: "effect-none",
      code: null,
    });
    expect(code.slice(entry.start, entry.end)).toBe("0;");
    expect(stats.decisions.counts).toEqual({
      accept: 1,
      reject: 0,
      defer: 0,
    });
  });

  it("uses the deterministic statement index as the local ordinal", () => {
    const stats = run("function f() { 0; 1; g(); 2; return 3; }");
    const accepts = entriesWithVerdict(stats, "accept");

    expect(stats.pureStatementRemoval).toBe(3);
    expect(accepts.map((entry) => entry.ordinal)).toEqual([0, 1, 3]);
    expect(accepts.every((entry) => entry.code === null)).toBe(true);
  });

  it("produces identical anchors on repeated runs", () => {
    const code = "function f() { 0; 1; g(); 2; return 3; }";
    const first = run(code).decisions.entries.map((entry) => entry.anchorId);
    const second = run(code).decisions.entries.map((entry) => entry.anchorId);

    expect(first).toEqual(second);
  });
});

describe("runPureStatements adjudication: reject", () => {
  it("records a reject when dynamic scope disables the pass", () => {
    const stats = run("with ({}) { 0; }");
    const [entry] = stats.decisions.entries;

    expect(stats.pureStatementRemoval).toBe(0);
    expect(stats.refusals.map((refusal) => refusal.code)).toContain(
      "with-statement"
    );
    expect(entry).toMatchObject({
      pass: "pureStatements",
      kind: "remove-statement",
      nodeType: "Program",
      start: null,
      end: null,
      path: "Program",
      ordinal: 0,
      verdict: "reject",
      check: "dynamic-scope",
      code: "with-statement",
    });
  });

  it("records a reject for the directive-prefix protection batch", () => {
    // 纯字符串字面量本身总会被判为 pure，正常解析无法让 body 中首条保留
    // 语句是字符串；这里改写节点值，以覆盖这个防御性分支。
    const code = 'function f() { 0; "keep"; }';
    const stats = run(code, (programPath) => {
      const body = programPath.node.body[0].body.body;
      body[1].expression.value = {};
    });
    const rejects = entriesWithVerdict(stats, "reject");

    expect(stats.pureStatementRemoval).toBe(0);
    expect(stats.refusals.map((refusal) => refusal.code)).toContain(
      "directive-prologue"
    );
    expect(rejects).toHaveLength(1);
    expect(rejects[0]).toMatchObject({
      pass: "pureStatements",
      kind: "remove-statement",
      nodeType: "ExpressionStatement",
      ordinal: 0,
      verdict: "reject",
      check: "directive-prologue",
      code: "directive-prologue",
    });
    expect(code.slice(rejects[0].start, rejects[0].end)).toBe("0;");
    expect(stats.decisions.counts.accept).toBe(0);
  });
});
