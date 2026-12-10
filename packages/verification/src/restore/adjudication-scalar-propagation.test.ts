import { parse } from "@babel/parser";
import type { ParserOptions } from "@babel/parser";
import traverseModule from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type { Program } from "@babel/types";
import { summarizeDecisions, toAudit } from "@cj/restore/model/decision.js";
import type { DecisionVerdict } from "@cj/restore/model/decision.js";
import { createStats } from "@cj/restore/model/stats.js";
import type { TransformStats } from "@cj/restore/model/stats.js";
import { runScalarPropagation } from "@cj/restore/transformer/expression/scalar-propagation.js";
import { describe, expect, it } from "vitest";

const traverse = traverseModule;

const PARSER_OPTIONS = {
  sourceType: "script",
  allowReturnOutsideFunction: true,
} satisfies ParserOptions;

type ScalarOptions = NonNullable<Parameters<typeof runScalarPropagation>[2]>;

interface Span {
  start: number | null | undefined;
  end: number | null | undefined;
}

interface ProgramPathHolder {
  programPath: NodePath<Program> | null;
}

function prepare(code: string) {
  const ast = parse(code, PARSER_OPTIONS);
  const holder: ProgramPathHolder = { programPath: null };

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

function run(code: string, options: ScalarOptions = {}) {
  const programPath = prepare(code);
  const stats = createStats();
  const result = runScalarPropagation(programPath, stats, options);

  return { stats, result };
}

function decisionsOf(stats: TransformStats, verdict: DecisionVerdict) {
  return stats.decisions.entries.filter((entry) => entry.verdict === verdict);
}

function decisionWith(stats: TransformStats, code: string) {
  const entry = stats.decisions.entries.find(
    (candidate) => candidate.code === code
  );

  if (entry === undefined) {
    throw new Error(`missing decision ${code}`);
  }

  return entry;
}

function firstOf<T>(items: readonly T[]) {
  const [first] = items;

  if (first === undefined) {
    throw new Error("expected at least one item");
  }

  return first;
}

function requireNumber(value: number | null) {
  if (value === null) {
    throw new Error("expected a numeric span");
  }

  return value;
}

function referencedSpans(code: string) {
  const programPath = prepare(code);
  const spans: Span[] = [];

  programPath.traverse({
    ReferencedIdentifier(path) {
      spans.push({ start: path.node.start, end: path.node.end });
    },
  });

  return spans;
}

describe("scalarPropagation adjudication · accept", () => {
  it("records a committed replacement with the replaced identifier span", () => {
    const code = "let x = 1; x + 1;";
    const { stats, result } = run(code);
    const accepts = decisionsOf(stats, "accept");

    expect(result.committed).toBe(1);
    expect(accepts).toHaveLength(1);

    const [entry] = accepts;

    if (entry === undefined) {
      throw new Error("expected an accepted replacement decision");
    }

    expect(entry).toMatchObject({
      pass: "scalarPropagation",
      kind: "replace-identifier",
      nodeType: "Identifier",
      verdict: "accept",
      check: "single-reaching-definition",
      code: null,
      ordinal: 0,
    });
    expect({ start: entry.start, end: entry.end }).toEqual(
      referencedSpans(code)[0]
    );
    expect(entry.path).toBeUndefined();
    expect(entry.evidenceHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("keeps decisions pure JSON without AST nodes or NodePaths", () => {
    const { stats } = run("let x = 1; x + 1;");

    for (const entry of stats.decisions.entries) {
      expect(() => JSON.stringify(entry)).not.toThrow();
      expect(JSON.parse(JSON.stringify(entry))).toEqual(entry);
    }
  });

  it("uses the op-facts check when op facts prove the read", () => {
    const code = "let x = 1; x + 1;";
    const analysis = run(code);
    const op = run(code, { opFacts: true });
    const entry = firstOf(decisionsOf(op.stats, "accept"));

    expect(entry.check).toBe("op-facts");
    expect(entry.evidenceHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(op.result.committed).toBe(1);
    expect(entry.evidenceHash).not.toBe(
      firstOf(decisionsOf(analysis.stats, "accept")).evidenceHash
    );
  });
});

describe("scalarPropagation adjudication · reject", () => {
  it("records a non-constant join with the refusal code", () => {
    const { stats } = run("function f(p){let x;if(p){x=7}else{x=9}return x+1}");
    const entry = decisionWith(stats, "scalar-non-constant-join");

    expect(entry).toMatchObject({
      pass: "scalarPropagation",
      kind: "replace-identifier",
      nodeType: "Identifier",
      verdict: "reject",
      check: "single-reaching-definition",
      code: "scalar-non-constant-join",
    });
    expect(Number.isInteger(entry.start)).toBe(true);
    expect(Number.isInteger(entry.end)).toBe(true);
  });

  it("records a captured closure write with scalar-closure-write", () => {
    const { stats } = run(
      "function f(p){let x=1;const g=()=>{x=9};if(p){g()}return x+1}"
    );
    const entry = decisionWith(stats, "scalar-closure-write");

    expect(entry).toMatchObject({
      verdict: "reject",
      check: "single-reaching-definition",
      code: "scalar-closure-write",
    });
  });

  it("records an unrepresentable constant", () => {
    const { stats } = run("function f(){ let x = 1/0; return x; }");
    const entry = decisionWith(stats, "scalar-unrepresentable");

    expect(entry).toMatchObject({
      verdict: "reject",
      check: "representability",
      code: "scalar-unrepresentable",
    });
  });

  it("records a string replacement that would expose directive semantics", () => {
    const { stats } = run("function f(){ let s = 'x'; { s; } }");
    const entry = decisionWith(stats, "scalar-string-literal");

    expect(entry).toMatchObject({
      verdict: "reject",
      check: "directive-prologue",
      code: "scalar-string-literal",
    });
  });

  it("records a top-level member-write alias refusal", () => {
    const { stats } = run("var x = 1; var o = {}; o.x = 2; x;");
    const entry = decisionWith(stats, "scalar-global-alias");

    expect(entry).toMatchObject({
      verdict: "reject",
      check: "observable-write",
      code: "scalar-global-alias",
    });
  });

  it("anchors a dynamic-scope refusal on a stable Program path", () => {
    const { stats } = run("function f(){let x=1;eval('');return x}");
    const entry = decisionWith(stats, "scalar-dynamic-scope");

    expect(entry).toMatchObject({
      pass: "scalarPropagation",
      kind: "program",
      nodeType: "Program",
      start: null,
      end: null,
      path: "Program",
      verdict: "reject",
      check: "dynamic-scope",
      code: "scalar-dynamic-scope",
      ordinal: 0,
    });

    const again = run("function f(){let x=1;eval('');return x}");
    expect(decisionWith(again.stats, "scalar-dynamic-scope").anchorId).toBe(
      entry.anchorId
    );
  });
});

describe("scalarPropagation adjudication · budget", () => {
  it("records replacement-budget without losing the committed count", () => {
    const code = "function f(p){let x;if(p){x=7}else{x=7}return x+x}";
    const { stats, result } = run(code, { maxReplacements: 1 });
    const entry = decisionWith(stats, "scalar-replacement-budget");

    expect(result.candidates).toBe(1);
    expect(result.committed).toBe(1);
    expect(decisionsOf(stats, "accept")).toHaveLength(1);
    expect(entry).toMatchObject({
      kind: "program",
      nodeType: "Program",
      verdict: "reject",
      check: "single-reaching-definition",
      code: "scalar-replacement-budget",
    });
  });

  it("truncates only the serialized output, never the counts", () => {
    const code = "function f(p){let x;if(p){x=7}else{x=7}return x+x}";
    const programPath = prepare(code);
    const stats = createStats();

    stats.decisions.maxDecisions = 1;

    runScalarPropagation(programPath, stats, { maxReplacements: 1 });

    const summary = summarizeDecisions(stats.decisions);
    const audit = toAudit(stats.decisions, { full: true });

    expect(summary.total).toBe(stats.decisions.entries.length);
    expect(summary.total).toBeGreaterThan(1);
    expect(summary.truncated).toBe(true);
    expect(audit.summary).toMatchObject(summary);
    expect(audit.decisions).toHaveLength(1);
  });
});

describe("scalarPropagation adjudication · stable ordinals", () => {
  it("numbers repeated occurrences of the same identifier in source order", () => {
    const code = "let x = 1; x + x;";
    const { stats } = run(code);
    const accepts = decisionsOf(stats, "accept");

    expect(accepts).toHaveLength(2);
    expect(accepts.map((entry) => entry.ordinal)).toEqual([0, 1]);
    expect(requireNumber(firstOf(accepts).start)).toBeLessThan(
      requireNumber(firstOf(accepts.slice(1)).start)
    );
  });

  it("is deterministic across independent runs", () => {
    const code = "function f(p){let x;if(p){x=7}else{x=7}return x+x}";
    const first = run(code);
    const second = run(code);

    expect(first.stats.decisions.entries).toEqual(
      second.stats.decisions.entries
    );
    expect(summarizeDecisions(first.stats.decisions)).toEqual(
      summarizeDecisions(second.stats.decisions)
    );
    expect(toAudit(first.stats.decisions, { full: true })).toEqual(
      toAudit(second.stats.decisions, { full: true })
    );
  });
});

describe("scalarPropagation adjudication · null stats", () => {
  it("does not record decisions and still returns the same result", () => {
    const programPath = prepare("let x = 1; x + 1;");
    const result = runScalarPropagation(programPath, null, {});

    expect(result).toEqual({
      candidates: 1,
      committed: 1,
      facts: null,
    });
  });
});
