import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";
import * as t from "@babel/types";
import { describe, expect, it } from "vitest";

import {
  FACT_REASONS,
  FACT_RESULTS,
  createAnalysisFacts,
} from "../../src/restore/transformer/analysis/facts.js";

const traverse = traverseModule.default ?? traverseModule;

function parseFixture(code) {
  const ast = parse(code, { sourceType: "script" });
  let programPath = null;

  traverse(ast, {
    Program(path) {
      programPath = path;
      path.stop();
    },
  });

  programPath.scope.crawl();

  return { ast, programPath };
}

function readsOf(programPath, name) {
  const reads = [];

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
    expect(reads[0].node).not.toBe(reads[1].node);

    const first = facts.queryConstant(reads[0]);
    const second = facts.queryConstant(reads[1]);

    expect(first.result).toBe(FACT_RESULTS.PROVEN);
    expect(second.result).toBe(FACT_RESULTS.PROVEN);
    expect(first.value).toBe(7);
    expect(second.value).toBe(7);
    expect(first.target.node).not.toBe(second.target.node);
    expect(first.target.loc.start.column).not.toBe(
      second.target.loc.start.column
    );
    expect(first.dependencies.length).toBeGreaterThan(0);
    expect(first.coverage.functionName).toBe("f");
    expect(first.snapshotId).toContain("source-a");
  });

  it("rejects facts from a previous snapshot after a committed rewrite", () => {
    const { programPath } = parseFixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x+x;}"
    );
    const facts = createAnalysisFacts(programPath, { sourceHash: "source-a" });
    const reads = readsOf(programPath, "x");
    const before = facts.queryConstant(reads[0]);

    expect(before.result).toBe(FACT_RESULTS.PROVEN);

    // 改写第二个分支的赋值，然后推进快照版本。
    const assignments = [];
    programPath.traverse({
      AssignmentExpression(path) {
        assignments.push(path);
      },
    });
    assignments.at(-1).node.right = t.numericLiteral(9);
    programPath.scope.crawl();
    facts.advance();

    const stale = facts.consume(before);
    expect(stale.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(stale.reasonCode).toBe(FACT_REASONS.STALE_SNAPSHOT);

    const afterFirst = facts.queryConstant(reads[0]);
    const afterSecond = facts.queryConstant(reads[1]);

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

    expect(values[0].result).toBe(FACT_RESULTS.PROVEN);
    expect(values[1].result).toBe(FACT_RESULTS.PROVEN);
    expect(new Set(values.map((fact) => fact.value))).toEqual(new Set([9, 7]));
    expect(values[0].target.bindingKey).not.toBe(values[1].target.bindingKey);
  });
});

describe("analysis facts · unknown and contradicted", () => {
  it("reports a source fingerprint mismatch", () => {
    const { programPath } = parseFixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x;}"
    );
    const facts = createAnalysisFacts(programPath, { sourceHash: "source-a" });

    expect(facts.checkSource("source-b")).toBe(false);

    const [read] = readsOf(programPath, "x");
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
    expect(ambiguous.candidates.length).toBeGreaterThan(1);

    const exact = facts.queryLocation({ line: 1, column: 46 });
    expect(exact.result).toBe(FACT_RESULTS.PROVEN);
    expect(exact.value).toBe(7);
  });

  it("reports a missing dependency for a write position", () => {
    const { programPath } = parseFixture("function f(){let x;x=7;return x;}");
    const facts = createAnalysisFacts(programPath);
    let target = null;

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
    const [read] = readsOf(programPath, "x");
    const fact = facts.queryConstant(read);

    expect(fact.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(fact.reasonCode).toBe(FACT_REASONS.BUDGET_EXHAUSTED);
  });

  it("turns conflicting independent evidence into contradicted", () => {
    const { programPath } = parseFixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x;}"
    );
    const facts = createAnalysisFacts(programPath);
    const [read] = readsOf(programPath, "x");

    expect(facts.queryConstant(read).result).toBe(FACT_RESULTS.PROVEN);

    facts.recordEvidence(read, { source: "abstract", value: 7 });
    const fact = facts.recordEvidence(read, {
      source: "observation",
      value: 9,
    });

    expect(fact.result).toBe(FACT_RESULTS.CONTRADICTED);
    expect(fact.reasonCode).toBe(FACT_REASONS.CONTRADICTED);
    expect(facts.consume(fact).result).toBe(FACT_RESULTS.CONTRADICTED);
  });

  it("treats a runtime observation that disagrees with static proof as contradicted", () => {
    const { programPath } = parseFixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x;}"
    );
    const facts = createAnalysisFacts(programPath);
    const [read] = readsOf(programPath, "x");
    const fact = facts.recordObservation(read, 9);

    expect(fact.result).toBe(FACT_RESULTS.CONTRADICTED);
    expect(fact.reasonCode).toBe(FACT_REASONS.CONTRADICTED);
  });

  it("refuses TDZ reads and unrepresentable signed-zero joins", () => {
    const tdzFixture = parseFixture("function f(){let x=x+1;return x;}");
    const tdzFacts = createAnalysisFacts(tdzFixture.programPath);
    const [tdzRead] = readsOf(tdzFixture.programPath, "x");
    const tdz = tdzFacts.queryConstant(tdzRead);

    expect(tdz.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(tdz.reasonCode).toBe(FACT_REASONS.UNINITIALIZED);

    const zeroFixture = parseFixture(
      "function f(p){let x;if(p){x=0}else{x=-0}return Object.is(x,-0);}"
    );
    const zeroFacts = createAnalysisFacts(zeroFixture.programPath);
    const zeroRead = readsOf(zeroFixture.programPath, "x")[0];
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
      const [read] = readsOf(programPath, name);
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
    const [read] = readsOf(programPath, "x");
    const fact = facts.queryConstant(read);

    expect(fact.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(fact.reasonCode).toBe(FACT_REASONS.DYNAMIC_CODE_GLOBAL_WRITE);
  });
});
