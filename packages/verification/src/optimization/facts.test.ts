import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  FACT_REASONS,
  FACT_RESULTS,
  createAnalysisFacts,
} from "@cj/restore/transformer/analysis/facts.js";
import { describe, expect, it } from "vitest";

type Facts = ReturnType<typeof createAnalysisFacts>;
type Fact = ReturnType<Facts["queryConstant"]>;

const at: <T>(items: readonly T[], index: number) => T = (items, index) => {
  const item = items.at(index);

  if (item === undefined) {
    throw new RangeError(`missing index ${index}`);
  }

  return item;
};

function targetLoc(fact: Fact) {
  if (!fact.target.loc) {
    throw new Error("expected a target location");
  }

  return fact.target.loc;
}

function coverageOf(fact: Fact) {
  if (!fact.coverage) {
    throw new Error("expected coverage");
  }

  return fact.coverage;
}

function candidatesOf(fact: Fact) {
  if (!fact.candidates) {
    throw new Error("expected candidates");
  }

  return fact.candidates;
}

function requiredFact(fact: Fact | null) {
  if (!fact) {
    throw new Error("expected a fact");
  }

  return fact;
}

function parseFixture(code: string) {
  const ast = parse(code, { sourceType: "script" });
  const found: NodePath<t.Program>[] = [];

  traverse(ast, {
    Program(path) {
      found.push(path);
      path.stop();
    },
  });

  const programPath = found[0];

  if (!programPath) {
    throw new Error("fixture did not produce a Program path");
  }

  programPath.scope.crawl();

  return { ast, programPath };
}

function readsOf(programPath: NodePath<t.Program>, name: string) {
  const reads: NodePath<t.Identifier | t.JSXIdentifier>[] = [];

  programPath.traverse({
    ReferencedIdentifier(path) {
      if (path.node.name === name) {
        reads.push(path);
      }
    },
  });

  return reads;
}

describe("analysis facts · snapshot and target identity", () => {
  it("distinguishes two reads on the same line and proves the joined value", () => {
    const { programPath } = parseFixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x+x;}"
    );
    const facts = createAnalysisFacts(programPath, { sourceHash: "source-a" });
    const reads = readsOf(programPath, "x");

    expect(reads).toHaveLength(2);
    expect(at(reads, 0).node).not.toBe(at(reads, 1).node);

    const first = facts.queryConstant(at(reads, 0));
    const second = facts.queryConstant(at(reads, 1));

    expect(first.result).toBe(FACT_RESULTS.PROVEN);
    expect(second.result).toBe(FACT_RESULTS.PROVEN);
    expect(first.value).toBe(7);
    expect(second.value).toBe(7);
    expect(first.target.node).not.toBe(second.target.node);
    expect(targetLoc(first).start.column).not.toBe(
      targetLoc(second).start.column
    );
    expect(first.dependencies.length).toBeGreaterThan(0);
    expect(coverageOf(first).functionName).toBe("f");
    expect(first.snapshotId).toContain("source-a");
  });

  it("rejects facts from a previous snapshot after a committed rewrite", () => {
    const { programPath } = parseFixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x+x;}"
    );
    const facts = createAnalysisFacts(programPath, { sourceHash: "source-a" });
    const reads = readsOf(programPath, "x");
    const before = facts.queryConstant(at(reads, 0));

    expect(before.result).toBe(FACT_RESULTS.PROVEN);

    // 改写第二个分支的赋值，然后推进快照版本。
    const assignments: NodePath<t.AssignmentExpression>[] = [];
    programPath.traverse({
      AssignmentExpression(path) {
        assignments.push(path);
      },
    });
    at(assignments, -1).node.right = t.numericLiteral(9);
    programPath.scope.crawl();
    facts.advance();

    const stale = requiredFact(facts.consume(before));

    expect(stale.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(stale.reasonCode).toBe(FACT_REASONS.STALE_SNAPSHOT);

    const afterFirst = facts.queryConstant(at(reads, 0));
    const afterSecond = facts.queryConstant(at(reads, 1));

    expect(afterFirst.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(afterFirst.reasonCode).toBe(FACT_REASONS.NON_CONSTANT_JOIN);
    expect(afterSecond.reasonCode).toBe(FACT_REASONS.NON_CONSTANT_JOIN);
    expect(afterFirst.snapshotId).not.toBe(before.snapshotId);
  });

  it("keeps shadowed bindings independent", () => {
    const { programPath } = parseFixture(
      "function f(p){let x=7;{let x=9;console.log(x)}return x}"
    );
    const facts = createAnalysisFacts(programPath);
    const reads = readsOf(programPath, "x");

    expect(reads).toHaveLength(2);

    const values = reads.map((read) => facts.queryConstant(read));

    expect(at(values, 0).result).toBe(FACT_RESULTS.PROVEN);
    expect(at(values, 1).result).toBe(FACT_RESULTS.PROVEN);
    expect(new Set(values.map((fact) => fact.value))).toEqual(new Set([9, 7]));
    expect(at(values, 0).target.bindingKey).not.toBe(
      at(values, 1).target.bindingKey
    );
  });
});

describe("analysis facts · unknown and contradicted", () => {
  it("reports a source fingerprint mismatch", () => {
    const { programPath } = parseFixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x;}"
    );
    const facts = createAnalysisFacts(programPath, { sourceHash: "source-a" });

    expect(facts.checkSource("source-b")).toBe(false);

    const read = at(readsOf(programPath, "x"), 0);
    const fact = facts.queryConstant(read);

    expect(fact.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(fact.reasonCode).toBe(FACT_REASONS.SOURCE_FINGERPRINT_MISMATCH);
  });

  it("reports an ambiguous location when several reads share the line", () => {
    const { programPath } = parseFixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x+x;}"
    );
    const facts = createAnalysisFacts(programPath);
    const ambiguous = facts.queryLocation({ line: 1 });

    expect(ambiguous.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(ambiguous.reasonCode).toBe(FACT_REASONS.AMBIGUOUS_LOCATION);
    expect(candidatesOf(ambiguous).length).toBeGreaterThan(1);

    const exact = facts.queryLocation({ line: 1, column: 46 });

    expect(exact.result).toBe(FACT_RESULTS.PROVEN);
    expect(exact.value).toBe(7);
  });

  it("reports a missing dependency for a write position", () => {
    const { programPath } = parseFixture("function f(){let x;x=7;return x;}");
    const facts = createAnalysisFacts(programPath);
    let target: NodePath | null = null;

    programPath.traverse({
      AssignmentExpression(path) {
        if (!target) {
          target = path.get("left");
        }
      },
    });

    const fact = facts.queryConstant(target);

    expect(fact.result).toBe(FACT_RESULTS.UNKNOWN);
    expect([
      FACT_REASONS.UNMAPPED_READ,
      FACT_REASONS.MISSING_DEPENDENCY,
    ]).toContain(fact.reasonCode);
  });

  it("reports budget exhaustion instead of a stale proven verdict", () => {
    const { programPath } = parseFixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x;}"
    );
    const facts = createAnalysisFacts(programPath, { maxIterations: 1 });
    const read = at(readsOf(programPath, "x"), 0);
    const fact = facts.queryConstant(read);

    expect(fact.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(fact.reasonCode).toBe(FACT_REASONS.BUDGET_EXHAUSTED);
  });

  it("turns conflicting independent evidence into contradicted", () => {
    const { programPath } = parseFixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x;}"
    );
    const facts = createAnalysisFacts(programPath);
    const read = at(readsOf(programPath, "x"), 0);

    expect(facts.queryConstant(read).result).toBe(FACT_RESULTS.PROVEN);

    facts.recordEvidence(read, { source: "abstract", value: 7 });
    const fact = requiredFact(
      facts.recordEvidence(read, {
        source: "observation",
        value: 9,
      })
    );

    expect(fact.result).toBe(FACT_RESULTS.CONTRADICTED);
    expect(fact.reasonCode).toBe(FACT_REASONS.CONTRADICTED);
    expect(requiredFact(facts.consume(fact)).result).toBe(
      FACT_RESULTS.CONTRADICTED
    );
  });

  it("treats a runtime observation that disagrees with static proof as contradicted", () => {
    const { programPath } = parseFixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x;}"
    );
    const facts = createAnalysisFacts(programPath);
    const read = at(readsOf(programPath, "x"), 0);
    const fact = requiredFact(facts.recordObservation(read, 9));

    expect(fact.result).toBe(FACT_RESULTS.CONTRADICTED);
    expect(fact.reasonCode).toBe(FACT_REASONS.CONTRADICTED);
  });

  it("refuses TDZ reads and unrepresentable signed-zero joins", () => {
    const tdzFixture = parseFixture("function f(){let x=x+1;return x;}");
    const tdzFacts = createAnalysisFacts(tdzFixture.programPath);
    const tdzRead = at(readsOf(tdzFixture.programPath, "x"), 0);
    const tdz = tdzFacts.queryConstant(tdzRead);

    expect(tdz.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(tdz.reasonCode).toBe(FACT_REASONS.UNINITIALIZED);

    const zeroFixture = parseFixture(
      "function f(p){let x;if(p){x=0}else{x=-0}return Object.is(x,-0);}"
    );
    const zeroFacts = createAnalysisFacts(zeroFixture.programPath);
    const zeroRead = at(readsOf(zeroFixture.programPath, "x"), 0);
    const zero = zeroFacts.queryConstant(zeroRead);

    expect(zero.result).toBe(FACT_RESULTS.UNKNOWN);
    expect([
      FACT_REASONS.SIGNED_ZERO_AMBIGUITY,
      FACT_REASONS.NON_CONSTANT_JOIN,
    ]).toContain(zero.reasonCode);
  });

  it("rejects program-scope undefined / NaN / Infinity bindings", () => {
    for (const name of ["undefined", "NaN", "Infinity"]) {
      const { programPath } = parseFixture(`var ${name} = "x"; ${name};`);
      const facts = createAnalysisFacts(programPath);
      const read = at(readsOf(programPath, name), 0);
      const fact = facts.queryConstant(read);

      expect(fact.result).toBe(FACT_RESULTS.UNKNOWN);
      expect(fact.reasonCode).toBe(FACT_REASONS.NON_WRITABLE_GLOBAL);
    }
  });

  it("rejects program-scope reads when computed dynamic code may write them", () => {
    const { programPath } = parseFixture(
      'let x = "abc"; globalThis[String.fromCharCode(101, 118, 97, 108)]("x=\'z\'"); x;'
    );
    const facts = createAnalysisFacts(programPath);
    const read = at(readsOf(programPath, "x"), 0);
    const fact = facts.queryConstant(read);

    expect(fact.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(fact.reasonCode).toBe(FACT_REASONS.DYNAMIC_CODE_GLOBAL_WRITE);
  });

  it("refuses writes hidden in short-circuited optional chains", () => {
    for (const code of [
      "function f(){let x=1;let o=null;o?.(x=2);return x;}",
      "function f(){let x=1;let o=null;o?.[x=2];return x;}",
      "function f(){let x=1;let o=null;o?.a(x=2);return x;}",
      "function f(){let x=1;let o;o?.(x=2);return x;}",
    ]) {
      const { programPath } = parseFixture(code);
      const facts = createAnalysisFacts(programPath);
      const fact = facts.queryConstant(at(readsOf(programPath, "x"), 0));

      expect(fact.result).toBe(FACT_RESULTS.UNKNOWN);
      expect(fact.reasonCode).toBe(FACT_REASONS.UNSUPPORTED_CONTROL);
    }
  });

  it("keeps constants across read-only optional chains", () => {
    for (const code of [
      "function f(){let x=1;let o=null;o?.(x);return x;}",
      "function f(){let x=1;let o=null;o?.[x];return x;}",
    ]) {
      const { programPath } = parseFixture(code);
      const facts = createAnalysisFacts(programPath);
      const read = at(
        readsOf(programPath, "x"),
        readsOf(programPath, "x").length - 1
      );
      const fact = facts.queryConstant(read);

      expect(fact.result).toBe(FACT_RESULTS.PROVEN);
      expect(fact.value).toBe(1);
    }
  });
});
