import { parse } from "@babel/parser";
import type { ParserOptions } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import type { DecisionEntry } from "@cj/restore/model/decision.js";
import type { TransformStats } from "@cj/restore/model/stats.js";
import { createStats } from "@cj/restore/model/stats.js";
import { runPureStatements } from "@cj/restore/transformer/statement/pure-statements.js";
import { describe, expect, it } from "vitest";

const PARSER_OPTIONS: ParserOptions = {
  sourceType: "unambiguous",
  allowReturnOutsideFunction: true,
};

interface ProgramPathHolder {
  path: NodePath<t.Program> | null;
}

/** 故意把字符串字面量的 value 放宽，以便测试改写防御分支。 */
type MutableStringLiteral = Omit<t.StringLiteral, "value"> & {
  value: unknown;
};

/** 在 Program 路径上运行 pass；`mutate` 用于构造源码无法触发的防御分支。 */
function run(
  code: string,
  mutate?: (programPath: NodePath<t.Program>) => void
) {
  const ast = parse(code, PARSER_OPTIONS);
  const holder: ProgramPathHolder = { path: null };

  traverse(ast, {
    Program(path) {
      holder.path = path;
      path.stop();
    },
  });

  const programPath = holder.path;

  if (!programPath) {
    throw new Error("expected a Program path");
  }

  if (mutate) {
    mutate(programPath);
  }

  const stats = createStats();
  runPureStatements(programPath, stats);

  return stats;
}

function entriesWithVerdict(stats: TransformStats, verdict: string) {
  return stats.decisions.entries.filter((entry) => entry.verdict === verdict);
}

/** 读取裁决条目的数值 span；所有被断言的条目都有原始位置。 */
function spanOf(entry: DecisionEntry) {
  const { start, end } = entry;

  if (start === null || end === null) {
    throw new Error("expected a numeric decision span");
  }

  const span: readonly [number, number] = [start, end];

  return span;
}

describe("runPureStatements adjudication: accept", () => {
  it("records an accept with the removed statement span before removal", () => {
    const code = "function f() { 0; return 1; }";
    const stats = run(code);
    const [entry] = stats.decisions.entries;

    if (!entry) {
      throw new Error("expected an accept entry");
    }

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
    const [start, end] = spanOf(entry);

    expect(code.slice(start, end)).toBe("0;");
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
      const statement = programPath.node.body[0];

      if (!statement || statement.type !== "FunctionDeclaration") {
        throw new Error("expected a function declaration");
      }

      const keep = statement.body.body[1];

      if (
        !keep ||
        keep.type !== "ExpressionStatement" ||
        keep.expression.type !== "StringLiteral"
      ) {
        throw new Error("expected a string literal statement");
      }

      // SAFETY: the test intentionally corrupts the literal value to exercise
      // the defensive directive-prologue branch.
      (keep.expression as MutableStringLiteral).value = {};
    });
    const rejects = entriesWithVerdict(stats, "reject");

    expect(stats.pureStatementRemoval).toBe(0);
    expect(stats.refusals.map((refusal) => refusal.code)).toContain(
      "directive-prologue"
    );
    expect(rejects).toHaveLength(1);
    const reject = rejects[0];

    if (!reject) {
      throw new Error("expected a reject entry");
    }

    expect(reject).toMatchObject({
      pass: "pureStatements",
      kind: "remove-statement",
      nodeType: "ExpressionStatement",
      ordinal: 0,
      verdict: "reject",
      check: "directive-prologue",
      code: "directive-prologue",
    });
    const [rejectStart, rejectEnd] = spanOf(reject);

    expect(code.slice(rejectStart, rejectEnd)).toBe("0;");
    expect(stats.decisions.counts.accept).toBe(0);
  });
});
