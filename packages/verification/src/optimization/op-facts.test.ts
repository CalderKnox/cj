import { parse } from "@babel/parser";
import type { ParserOptions } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { numericLiteral } from "@babel/types";
import type { IRSegment, IRValue } from "@cj/analysis/ir-core.js";
import {
  FACT_REASONS,
  FACT_RESULTS,
  createAnalysisFacts,
} from "@cj/restore/transformer/analysis/facts.js";
import {
  createOpFacts,
  OP_FACT_RESULTS,
} from "@cj/restore/transformer/analysis/op-facts.js";
import { describe, expect, it } from "vitest";

type OpFacts = ReturnType<typeof createOpFacts>;
type FactPath = Parameters<OpFacts["queryConstant"]>[0];

const required: <T>(value: T | null | undefined, label: string) => T = (
  value,
  label
) => {
  if (value == null) {
    throw new Error(`missing ${label}`);
  }

  return value;
};

const segmentValue: (segment: IRSegment | undefined) => IRValue = (segment) => {
  if (segment === null || segment === undefined || !("def" in segment)) {
    throw new TypeError("expected an IR value segment");
  }

  return segment;
};

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- CJIR `origin` is intentionally untyped
const factPath: (origin: unknown) => FactPath = (origin) => {
  // SAFETY: CJIR ops store their originating AST node in `origin`; buildFact()
  // accepts a Node or NodePath at runtime even though the facade is typed as NodePath.
  return origin as FactPath;
};

/**
 * 找出最后一个指定名字的标识符 op（文件末尾的读取点）。
 */
function lastIdentifierOp(facts: OpFacts, name: string) {
  const op = facts.module.ops
    .filter(
      (entry) =>
        entry.name === "jsir.identifier" && entry.attributes.name === name
    )
    .at(-1);

  return required(op, `${name} identifier op`);
}

/**
 * 建立 Program NodePath 与读取点集合。
 */
function prepare(code: string, parserOptions: ParserOptions = {}) {
  const ast = parse(code, { sourceType: "unambiguous", ...parserOptions });
  const found: NodePath<t.Program>[] = [];
  const reads: NodePath<t.Identifier | t.JSXIdentifier>[] = [];

  traverse(ast, {
    Program(path) {
      found.push(path);
      path.stop();
    },
  });

  const programPath = required(found[0], "program path");

  programPath.traverse({
    ReferencedIdentifier(path) {
      if (path.node.type === "Identifier") {
        reads.push(path);
      }
    },
  });

  return { programPath, reads };
}

describe("CJIR v2 op facts", () => {
  it("proves a read after a write in the same statement", () => {
    const { programPath } = prepare("let x = 1; (x = 2, x + 1);");
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const binary = required(
      facts.module.ops.find((op) => op.name === "jsir.binary_expression"),
      "binary op"
    );
    const node = segmentValue(binary.segments.left).def.origin;
    const fact = facts.queryConstant(factPath(node));

    expect(fact.result).toBe(OP_FACT_RESULTS.PROVEN);
    expect(fact.value).toBe(2);
  });

  it("refuses a conflicting join", () => {
    const { programPath } = prepare("let x = 1; (p ? (x = 9) : (x = 8)) + x;");
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const binary = required(
      facts.module.ops.find((op) => op.name === "jsir.binary_expression"),
      "binary op"
    );
    const node = segmentValue(binary.segments.right).def.origin;
    const fact = facts.queryConstant(factPath(node));

    expect(fact.result).toBe(OP_FACT_RESULTS.UNKNOWN);
    expect(fact.reasonCode).toBe("not-proven");
  });

  it("refuses dynamic scope", () => {
    const { programPath } = prepare("with (o) { x; }");
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const read = required(
      facts.module.ops.find(
        (op) => op.name === "jsir.identifier" && op.attributes.name === "x"
      ),
      "identifier op"
    );
    const fact = facts.queryConstant(factPath(read.origin));

    expect(fact.result).toBe(OP_FACT_RESULTS.UNKNOWN);
    expect(fact.reasonCode).toBe("dynamic-scope");
  });

  it("invalidates facts after advance", () => {
    const { programPath } = prepare("let x = 1; x;");
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const read = required(
      facts.module.ops.find(
        (op) => op.name === "jsir.identifier" && op.attributes.name === "x"
      ),
      "identifier op"
    );
    const before = facts.snapshotId();

    facts.advance();

    expect(facts.snapshotId()).not.toBe(before);
    expect(facts.queryConstant(factPath(read.origin)).reasonCode).toBe(
      "stale-snapshot"
    );
  });

  it("reports query statistics", () => {
    const { programPath } = prepare("let x = 1; x;");
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const read = required(
      facts.module.ops.find(
        (op) => op.name === "jsir.identifier" && op.attributes.name === "x"
      ),
      "identifier op"
    );

    facts.queryConstant(factPath(read.origin));

    expect(facts.stats()).toMatchObject({ queried: 1, proven: 1 });
  });

  it("refuses the E03 constant after a closure write and a call", () => {
    const { programPath } = prepare(
      "let x = 1; function g() { x = 9 } g(); x;"
    );
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const fact = facts.queryConstant(
      factPath(lastIdentifierOp(facts, "x").origin)
    );

    expect(fact.result).toBe(OP_FACT_RESULTS.UNKNOWN);
    expect(fact.reasonCode).toBe("not-proven");
    expect(["stale-snapshot", "not-converged"]).not.toContain(fact.reasonCode);
  });

  it("keeps a non-captured local constant across a call", () => {
    const { programPath } = prepare("const x = 1; g(); x;");
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const fact = facts.queryConstant(
      factPath(lastIdentifierOp(facts, "x").origin)
    );

    expect(fact.result).toBe(OP_FACT_RESULTS.PROVEN);
    expect(fact.value).toBe(1);
  });

  it("refuses a getter closure write", () => {
    const { programPath } = prepare(
      "let x = 1; const o = { get v() { x = 9; return 0 } }; o.v + x;"
    );
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const fact = facts.queryConstant(
      factPath(lastIdentifierOp(facts, "x").origin)
    );

    expect(fact.result).toBe(OP_FACT_RESULTS.UNKNOWN);
    expect(fact.reasonCode).toBe("closure-write");
  });

  it("refuses a class static-block effect after the class", () => {
    const { programPath } = prepare(
      "let x = 1; class C { static { x = 9 } } x;"
    );
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const fact = facts.queryConstant(
      factPath(lastIdentifierOp(facts, "x").origin)
    );

    expect(fact.result).toBe(OP_FACT_RESULTS.UNKNOWN);
    expect(fact.reasonCode).toBe("class-effect");
  });

  it("refuses non-writable global bindings", () => {
    const { programPath } = prepare('var undefined = "x"; undefined;');
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const fact = facts.queryConstant(
      factPath(lastIdentifierOp(facts, "undefined").origin)
    );

    expect(fact.result).toBe(OP_FACT_RESULTS.UNKNOWN);
    expect(fact.reasonCode).toBe("non-writable-global");
  });

  it("refuses program-scope bindings writable by dynamic code", () => {
    const { programPath } = prepare(
      'let x = "abc"; globalThis[String.fromCharCode(101, 118, 97, 108)]("x=\'z\'"); x;'
    );
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const fact = facts.queryConstant(
      factPath(lastIdentifierOp(facts, "x").origin)
    );

    expect(fact.result).toBe(OP_FACT_RESULTS.UNKNOWN);
    expect(fact.reasonCode).toBe("dynamic-code-global-write");
  });

  it("refuses unmodeled try/switch/loop/destructuring writes", () => {
    for (const code of [
      "let x = 1; try { x = 2 } catch (e) {} x;",
      "let x = 1; switch (p) { case 1: break; default: x = 2 } x;",
      "let x = 1; for (x of [2]) {} x;",
      "let x = 1; [x] = [2]; x;",
    ]) {
      const { programPath } = prepare(code);
      const facts = createOpFacts(programPath, { sourceHash: "source-a" });
      const fact = facts.queryConstant(
        factPath(lastIdentifierOp(facts, "x").origin)
      );

      expect(fact.result).toBe(OP_FACT_RESULTS.UNKNOWN);
      expect(fact.reasonCode).toBe("unsupported-control");
    }
  });

  it("keeps constants when guards target unrelated bindings or positions", () => {
    const readOnlyCapture = prepare("let x = 1; function g() { return x } x;");
    const readOnlyFacts = createOpFacts(readOnlyCapture.programPath, {
      sourceHash: "source-a",
    });
    const captured = readOnlyFacts.queryConstant(
      factPath(lastIdentifierOp(readOnlyFacts, "x").origin)
    );

    expect(captured.result).toBe(OP_FACT_RESULTS.PROVEN);
    expect(captured.value).toBe(1);

    const loop = prepare("let x = 1; for (let y of [2]) { y } x;");
    const loopFacts = createOpFacts(loop.programPath, {
      sourceHash: "source-a",
    });
    const looped = loopFacts.queryConstant(
      factPath(lastIdentifierOp(loopFacts, "x").origin)
    );

    expect(looped.result).toBe(OP_FACT_RESULTS.PROVEN);
    expect(looped.value).toBe(1);

    const beforeClass = prepare("let x = 1; x; class C { static { x = 9 } }");
    const classFacts = createOpFacts(beforeClass.programPath, {
      sourceHash: "source-a",
    });
    const before = classFacts.queryConstant(
      factPath(lastIdentifierOp(classFacts, "x").origin)
    );

    expect(before.result).toBe(OP_FACT_RESULTS.PROVEN);
    expect(before.value).toBe(1);

    const shadowed = prepare("{ let undefined = 'x'; undefined; }");
    const shadowedFacts = createOpFacts(shadowed.programPath, {
      sourceHash: "source-a",
    });
    const local = shadowedFacts.queryConstant(
      factPath(lastIdentifierOp(shadowedFacts, "undefined").origin)
    );

    expect(local.result).toBe(OP_FACT_RESULTS.PROVEN);
    expect(local.value).toBe("x");
  });

  it("refuses top-level script bindings targeted by global member writes", () => {
    for (const code of [
      "var x = 1; globalThis.x = 2; x;",
      "var x = 1; window['x'] = 2; x;",
      'var x = 1; Object.defineProperty(globalThis, "x", { value: 2 }); x;',
      "var x = 1; globalThis[key] = 2; x;",
    ]) {
      const { programPath } = prepare(code);
      const facts = createOpFacts(programPath, { sourceHash: "source-a" });
      const fact = facts.queryConstant(
        factPath(lastIdentifierOp(facts, "x").origin)
      );

      expect(fact.result).toBe(OP_FACT_RESULTS.UNKNOWN);
      expect(fact.reasonCode).toBe("global-alias-write");
    }
  });

  it("keeps constants when global member writes target other bindings", () => {
    for (const [code, parserOptions] of [
      ["var x = 1; globalThis.y = 2; x;", {}],
      ["let x = 1; globalThis.x = 2; x;", {}],
      ["var x = 1; globalThis.x = 2; x;", { sourceType: "module" as const }],
    ] as const) {
      const { programPath } = prepare(code, parserOptions);
      const facts = createOpFacts(programPath, { sourceHash: "source-a" });
      const fact = facts.queryConstant(
        factPath(lastIdentifierOp(facts, "x").origin)
      );

      expect(fact.result).toBe(OP_FACT_RESULTS.PROVEN);
      expect(fact.value).toBe(1);
    }
  });

  it("refuses destructuring pattern writes and declaration targets", () => {
    for (const code of [
      "var x = 1; var {x} = {x: 2}; x;",
      "var x = 1; var [x] = [2]; x;",
      "var x = 1; var { [x = 2]: y } = {}; x;",
      "var x = 1; var { a = (x = 2) } = {a: 1}; x;",
      "var x = 1; ({ a: y = (x = 2) } = {}); x;",
      "var x = 1; for ({ [x = 2]: y } of [{}]) {} x;",
    ]) {
      const { programPath } = prepare(code);
      const facts = createOpFacts(programPath, { sourceHash: "source-a" });
      const fact = facts.queryConstant(
        factPath(lastIdentifierOp(facts, "x").origin)
      );

      expect(fact.result).toBe(OP_FACT_RESULTS.UNKNOWN);
      expect(fact.reasonCode).toBe("unsupported-control");
    }
  });

  it("keeps constants when destructuring patterns only read the binding", () => {
    for (const code of [
      "var x = 1; var { a = x } = {}; x;",
      "var x = 1; var {y} = {y: 2}; x;",
    ]) {
      const { programPath } = prepare(code);
      const facts = createOpFacts(programPath, { sourceHash: "source-a" });
      const fact = facts.queryConstant(
        factPath(lastIdentifierOp(facts, "x").origin)
      );

      expect(fact.result).toBe(OP_FACT_RESULTS.PROVEN);
      expect(fact.value).toBe(1);
    }
  });

  it("refuses writes inside short-circuited optional chains", () => {
    for (const code of [
      "var x = 1; var o = null; o?.(x = 2); x;",
      "var x = 1; var o = null; o?.[x = 2]; x;",
      "var x = 1; var o = null; o?.a(x = 2); x;",
      "var x = 1; var o; o?.(x = 2); x;",
    ]) {
      const { programPath } = prepare(code);
      const facts = createOpFacts(programPath, { sourceHash: "source-a" });
      const fact = facts.queryConstant(
        factPath(lastIdentifierOp(facts, "x").origin)
      );

      expect(fact.result).toBe(OP_FACT_RESULTS.UNKNOWN);
      expect(fact.reasonCode).toBe("unsupported-control");
    }
  });

  it("keeps constants across read-only optional chains", () => {
    for (const code of [
      "var x = 1; var o = null; o?.(x); x;",
      "var x = 1; var o = null; o?.[x]; x;",
    ]) {
      const { programPath } = prepare(code);
      const facts = createOpFacts(programPath, { sourceHash: "source-a" });
      const fact = facts.queryConstant(
        factPath(lastIdentifierOp(facts, "x").origin)
      );

      expect(fact.result).toBe(OP_FACT_RESULTS.PROVEN);
      expect(fact.value).toBe(1);
    }
  });

  it("binds snapshot identity to source hash, ast version and advance", () => {
    const { programPath } = prepare("let x = 1; x;");
    const first = createOpFacts(programPath, {
      sourceHash: "source-a",
      astVersion: 1,
    });
    const second = createOpFacts(programPath, {
      sourceHash: "source-a",
      astVersion: 2,
    });

    expect(first.snapshotId()).not.toBe(second.snapshotId());
    expect(first.advance()).toBe(first.snapshotId());
  });
});

function factsFixture(
  code: string,
  sourceType: "script" | "module" = "script"
) {
  const ast = parse(code, { sourceType });
  const found: NodePath<t.Program>[] = [];

  traverse(ast, {
    Program(path) {
      found.push(path);
      path.stop();
    },
  });

  const programPath = required(found[0], "program path");
  programPath.scope.crawl();

  return { programPath };
}

function factsReadsOf(programPath: NodePath<t.Program>, name: string) {
  const reads: NodePath<t.Identifier>[] = [];

  programPath.traverse({
    ReferencedIdentifier(path) {
      if (path.isIdentifier() && path.node.name === name) {
        reads.push(path);
      }
    },
  });

  return reads;
}

function firstReadOf(programPath: NodePath<t.Program>, name: string) {
  return required(factsReadsOf(programPath, name)[0], `${name} read`);
}

describe("analysis facts · soundness guards", () => {
  it("refuses a getter closure write and a try control effect", () => {
    const getter = factsFixture(
      "function f(){let x=1;const o={get v(){x=9;return 0}};return o.v+x}"
    );
    const getterFacts = createAnalysisFacts(getter.programPath);
    const getterRead = firstReadOf(getter.programPath, "x");
    const closure = getterFacts.queryConstant(getterRead);

    expect(closure.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(closure.reasonCode).toBe(FACT_REASONS.CLOSURE_WRITE);

    const tried = factsFixture("function f(){let x=1;try{}finally{}return x;}");
    const tryFacts = createAnalysisFacts(tried.programPath);
    const tryRead = firstReadOf(tried.programPath, "x");
    const tryFact = tryFacts.queryConstant(tryRead);

    expect(tryFact.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(tryFact.reasonCode).toBe(FACT_REASONS.UNSUPPORTED_CONTROL);
  });

  it("keeps local constants when closures do not write the binding", () => {
    const { programPath } = factsFixture(
      "function f(){let x=1;const g=()=>{let y=2;return y};return x;}"
    );
    const facts = createAnalysisFacts(programPath);
    const read = firstReadOf(programPath, "x");
    const fact = facts.queryConstant(read);

    expect(fact.result).toBe(FACT_RESULTS.PROVEN);
    expect(fact.value).toBe(1);

    const shadow = factsFixture(
      "function f(){var undefined = 'x'; return undefined;}"
    );
    const shadowFacts = createAnalysisFacts(shadow.programPath);
    const shadowRead = firstReadOf(shadow.programPath, "undefined");
    const shadowFact = shadowFacts.queryConstant(shadowRead);

    expect(shadowFact.result).toBe(FACT_RESULTS.PROVEN);
    expect(shadowFact.value).toBe("x");
  });

  it("refuses a same-node write when the read position is unavailable", () => {
    const { programPath } = factsFixture(
      "function f(p){let x=1;return (p ? x=9 : x=8)+x;}"
    );
    const facts = createAnalysisFacts(programPath);
    const read = firstReadOf(programPath, "x");

    read.node.start = null;
    read.node.end = null;
    read.node.loc = null;

    const fact = facts.queryConstant(read);

    expect(fact.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(fact.reasonCode).toBe(FACT_REASONS.SAME_NODE_WRITE);

    const plain = factsFixture("function f(){let x=1;return x;}");
    const plainFacts = createAnalysisFacts(plain.programPath);
    const plainRead = firstReadOf(plain.programPath, "x");

    plainRead.node.start = null;
    plainRead.node.end = null;
    plainRead.node.loc = null;

    const accepted = plainFacts.queryConstant(plainRead);

    expect(accepted.result).toBe(FACT_RESULTS.PROVEN);
    expect(accepted.value).toBe(1);
  });

  it("refuses TDZ reads when the read position is unavailable", () => {
    const { programPath } = factsFixture("function f(){let x=x+1;return x;}");
    const facts = createAnalysisFacts(programPath);
    const read = firstReadOf(programPath, "x");

    read.node.start = null;
    read.node.end = null;
    read.node.loc = null;

    const fact = facts.queryConstant(read);

    expect(fact.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(fact.reasonCode).toBe(FACT_REASONS.UNINITIALIZED);
  });

  it("treats static proof conflicts and same-source conflicts as contradictions", () => {
    const staticConflict = factsFixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x;}"
    );
    const staticFacts = createAnalysisFacts(staticConflict.programPath);
    const staticRead = firstReadOf(staticConflict.programPath, "x");
    const staticProof = staticFacts.queryConstant(staticRead);

    expect(staticProof.result).toBe(FACT_RESULTS.PROVEN);

    const againstProof = required(
      staticFacts.recordEvidence(staticRead, {
        source: "external",
        value: 9,
      }),
      "evidence fact"
    );

    expect(againstProof.result).toBe(FACT_RESULTS.CONTRADICTED);
    expect(againstProof.value).toBeUndefined();

    const sameSource = factsFixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x;}"
    );
    const sameFacts = createAnalysisFacts(sameSource.programPath);
    const sameRead = firstReadOf(sameSource.programPath, "x");
    const matching = required(
      sameFacts.recordEvidence(sameRead, { source: "same", value: 7 }),
      "matching evidence"
    );

    expect(matching.result).toBe(FACT_RESULTS.PROVEN);

    const conflicting = required(
      sameFacts.recordEvidence(sameRead, { source: "same", value: 9 }),
      "conflicting evidence"
    );

    expect(conflicting.result).toBe(FACT_RESULTS.CONTRADICTED);
    expect(conflicting.value).toBeUndefined();
  });

  it("ignores evidence recorded on a previous snapshot", () => {
    const { programPath } = factsFixture(
      "function f(p){let x;if(p){x=9}else{x=9}return x;}"
    );
    const facts = createAnalysisFacts(programPath, { sourceHash: "source-a" });
    const read = firstReadOf(programPath, "x");

    expect(facts.queryConstant(read).value).toBe(9);

    facts.recordEvidence(read, { source: "old", value: 9 });

    programPath.traverse({
      AssignmentExpression(path) {
        path.node.right = numericLiteral(7);
      },
    });
    programPath.scope.crawl();
    facts.advance();

    expect(facts.queryConstant(read).value).toBe(7);

    const current = required(
      facts.recordEvidence(read, { source: "current", value: 7 }),
      "current evidence"
    );

    expect(current.result).toBe(FACT_RESULTS.PROVEN);
    expect(current.value).toBe(7);
  });

  it("refuses stale, mismatched and foreign facts and clears stale values", () => {
    const { programPath } = factsFixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x;}"
    );
    const facts = createAnalysisFacts(programPath, { sourceHash: "source-a" });
    const read = firstReadOf(programPath, "x");
    const before = facts.queryConstant(read);

    expect(before.result).toBe(FACT_RESULTS.PROVEN);
    expect(facts.checkSource(null)).toBe(false);

    const mismatch = required(facts.consume(before), "mismatch fact");

    expect(mismatch.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(mismatch.reasonCode).toBe(FACT_REASONS.SOURCE_FINGERPRINT_MISMATCH);
    expect(mismatch.value).toBeUndefined();
    expect(facts.queryLocation({ line: 1 }).reasonCode).toBe(
      FACT_REASONS.SOURCE_FINGERPRINT_MISMATCH
    );

    const staleFixture = factsFixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x;}"
    );
    const staleFacts = createAnalysisFacts(staleFixture.programPath);
    const staleRead = firstReadOf(staleFixture.programPath, "x");
    const proven = staleFacts.queryConstant(staleRead);

    staleFacts.advance();
    const stale = required(staleFacts.consume(proven), "stale fact");

    expect(stale.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(stale.reasonCode).toBe(FACT_REASONS.STALE_SNAPSHOT);
    expect(stale.value).toBeUndefined();
    expect(stale.dependencies).toEqual([]);
    expect(stale.coverage).toBeNull();

    const foreignFixture = factsFixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x;}"
    );
    const foreignFacts = createAnalysisFacts(foreignFixture.programPath);
    const foreign = required(foreignFacts.consume(proven), "foreign fact");

    expect(foreign.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(foreign.reasonCode).toBe(FACT_REASONS.STALE_SNAPSHOT);
  });

  it("refuses top-level var bindings targeted by global member writes", () => {
    for (const code of [
      "var x = 1; globalThis.x = 2; x;",
      "var x = 1; window['x'] = 2; x;",
      'var x = 1; Object.defineProperty(globalThis, "x", { value: 2 }); x;',
      "var x = 1; globalThis[key] = 2; x;",
    ]) {
      const { programPath } = factsFixture(code);
      const facts = createAnalysisFacts(programPath);
      const read = firstReadOf(programPath, "x");
      const fact = facts.queryConstant(read);

      expect(fact.result).toBe(FACT_RESULTS.UNKNOWN);
      expect(fact.reasonCode).toBe(FACT_REASONS.GLOBAL_ALIAS_WRITE);
    }
  });

  it("keeps lexical, module and unrelated constants under member writes", () => {
    for (const [code, sourceType] of [
      ["var x = 1; globalThis.y = 2; x;", "script"],
      ["let x = 1; globalThis.x = 2; x;", "script"],
      ["var x = 1; globalThis.x = 2; x;", "module"],
      ["function f(){var x=1;globalThis.x=2;return x;}", "script"],
    ] as const) {
      const { programPath } = factsFixture(code, sourceType);
      const facts = createAnalysisFacts(programPath);
      const read = firstReadOf(programPath, "x");
      const fact = facts.queryConstant(read);

      expect(fact.result).toBe(FACT_RESULTS.PROVEN);
      expect(fact.value).toBe(1);
    }
  });

  it("refuses destructuring pattern writes in declarations and assignments", () => {
    for (const code of [
      "function f(){let x=1;let { [x = 2]: y } = {};return x;}",
      "function f(){let x=1;let { a = (x = 2) } = {a: 1};return x;}",
      "function f(){let x=1;({ a: y = (x = 2) } = {});return x;}",
      "function f(){let x=1;for ({ [x = 2]: y } of [{}]) {} return x;}",
    ]) {
      const { programPath } = factsFixture(code);
      const facts = createAnalysisFacts(programPath);
      const fact = facts.queryConstant(firstReadOf(programPath, "x"));

      expect(fact.result).toBe(FACT_RESULTS.UNKNOWN);
      expect(fact.reasonCode).toBe(FACT_REASONS.UNSUPPORTED_CONTROL);
    }
  });

  it("keeps constants when destructuring patterns do not write the binding", () => {
    for (const code of [
      "function f(){let x=1;let { a = x } = {};return x;}",
      "function f(){let x=1;let { y } = { y: 2 };return x;}",
    ]) {
      const { programPath } = factsFixture(code);
      const facts = createAnalysisFacts(programPath);
      const fact = facts.queryConstant(firstReadOf(programPath, "x"));

      expect(fact.result).toBe(FACT_RESULTS.PROVEN);
      expect(fact.value).toBe(1);
    }
  });

  it("fails closed when the fact budget is exhausted", () => {
    const { programPath } = factsFixture("let x = 1; x + x;");
    const facts = createAnalysisFacts(programPath, { maxFacts: 1 });
    const reads = factsReadsOf(programPath, "x");

    expect(reads).toHaveLength(2);

    const first = facts.queryConstant(required(reads[0], "first read"));
    const second = facts.queryConstant(required(reads[1], "second read"));

    expect(first.result).toBe(FACT_RESULTS.PROVEN);
    expect(first.value).toBe(1);
    expect(second.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(second.reasonCode).toBe(FACT_REASONS.BUDGET_EXHAUSTED);
    expect(second.value).toBeUndefined();
  });
});
