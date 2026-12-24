import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { reasonText } from "@cj/restore/transformer/analysis/fact-reason-text.js";
import {
  FACT_REASONS,
  FACT_RESULTS,
  createAnalysisFacts,
} from "@cj/restore/transformer/analysis/facts.js";
import { buildVerdictDecision } from "@cj/restore/transformer/analysis/indirect-shared.js";
import {
  OP_FACT_RESULTS,
  createOpFacts,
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

// SAFETY: buildFact() reads `.node` from the passed value at runtime; CJIR
// origins are AST nodes, which satisfy that documented contract.
const factPath = (origin: t.Node) => origin as FactPath;

function fixture(code: string, sourceType: "script" | "module" = "script") {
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

function readsOf(programPath: NodePath<t.Program>, name: string) {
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

function lastReadOf(programPath: NodePath<t.Program>, name: string) {
  return required(readsOf(programPath, name).at(-1), `${name} read`);
}

function firstReadOf(programPath: NodePath<t.Program>, name: string) {
  return required(readsOf(programPath, name)[0], `${name} read`);
}

describe("wave 6 facts · snapshot isolation and validation", () => {
  it("freezes issued facts and rejects mutated or cloned payloads", () => {
    const { programPath } = fixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x;}"
    );
    const facts = createAnalysisFacts(programPath, { sourceHash: "source-a" });
    const read = firstReadOf(programPath, "x");
    const before = facts.queryConstant(read);

    expect(before.result).toBe(FACT_RESULTS.PROVEN);
    expect(before.value).toBe(7);
    expect(Object.isFrozen(before)).toBe(true);
    expect(Object.isFrozen(before.target)).toBe(true);
    expect(Object.isFrozen(before.dependencies)).toBe(true);
    expect(Reflect.set(before, "value", 9)).toBe(false);
    expect(Reflect.set(before, "result", FACT_RESULTS.UNKNOWN)).toBe(false);
    expect(Reflect.set(before.target, "bindingKey", "b-forged")).toBe(false);
    expect(before.value).toBe(7);
    expect(facts.queryConstant(read).value).toBe(7);
    expect(required(facts.consume(before), "consume").value).toBe(7);

    const forged = { ...before, value: 9 };
    const refused = required(facts.consume(forged), "forged consume");

    expect(refused.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(refused.reasonCode).toBe(FACT_REASONS.STALE_SNAPSHOT);
    expect(refused.value).toBeUndefined();
  });

  it("keeps source fingerprint mismatches sticky and consistent", () => {
    const { programPath } = fixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x;}"
    );
    const facts = createAnalysisFacts(programPath, { sourceHash: "source-a" });
    const read = firstReadOf(programPath, "x");
    const before = facts.queryConstant(read);

    expect(before.result).toBe(FACT_RESULTS.PROVEN);
    expect(facts.checkSource("source-b")).toBe(false);
    expect(facts.checkSource("source-a")).toBe(false);

    const mismatch = required(facts.consume(before), "mismatch fact");

    expect(mismatch.result).toBe(FACT_RESULTS.UNKNOWN);
    expect(mismatch.reasonCode).toBe(FACT_REASONS.SOURCE_FINGERPRINT_MISMATCH);
    expect(facts.queryConstant(read).reasonCode).toBe(
      FACT_REASONS.SOURCE_FINGERPRINT_MISMATCH
    );
  });

  it("falls back to the default iteration budget for invalid values", () => {
    for (const maxIterations of [0, -4, Number.NaN, 1.5]) {
      const { programPath } = fixture(
        "function f(p){let x;if(p){x=7}else{x=7}return x;}"
      );
      const facts = createAnalysisFacts(programPath, { maxIterations });
      const fact = facts.queryConstant(firstReadOf(programPath, "x"));

      expect(fact.result).toBe(FACT_RESULTS.PROVEN);
      expect(fact.value).toBe(7);
    }
  });

  it("reports contradicted facts in statistics and stable reasons", () => {
    const { programPath } = fixture(
      "function f(p){let x;if(p){x=7}else{x=7}return x;}"
    );
    const facts = createAnalysisFacts(programPath);
    const read = firstReadOf(programPath, "x");
    const observation = required(
      facts.recordObservation(read, 9),
      "observation fact"
    );

    expect(observation.result).toBe(FACT_RESULTS.CONTRADICTED);

    const stats = facts.stats();

    expect(stats.contradicted).toBe(1);
    expect(stats.proven).toBe(0);
    expect(stats.unknown).toBe(0);
    expect(stats.reasons[FACT_REASONS.CONTRADICTED]).toBe(1);
    expect(facts.queryConstant(read).result).toBe(FACT_RESULTS.CONTRADICTED);
  });
});

describe("wave 6 facts · unmodeled writes and reason text", () => {
  it("refuses destructuring assignment targets and loop write targets", () => {
    for (const code of [
      "function f(){let x=1;({x}={x:2});return x;}",
      "function f(){let x=1;[x]=[2];return x;}",
      "function f(){let x=1;for (x of [2]) {} return x;}",
      "function f(){let x=1;for ({x} of [{x:2}]) {} return x;}",
      "function f(){let x=1;let o=null;o?.({x}={x:2});return x;}",
      "function f(){let x=1;let o=null;o?.({a = (x=2)} = {});return x;}",
    ]) {
      const { programPath } = fixture(code);
      const facts = createAnalysisFacts(programPath);
      const fact = facts.queryConstant(lastReadOf(programPath, "x"));

      expect(fact.result).toBe(FACT_RESULTS.UNKNOWN);
      expect(fact.reasonCode).toBe(FACT_REASONS.UNSUPPORTED_CONTROL);
    }

    const acceptable = fixture(
      "function f(){let x=1;for (let y of [2]) { let z=x; } return x;}"
    );
    const facts = createAnalysisFacts(acceptable.programPath);
    const proven = facts.queryConstant(lastReadOf(acceptable.programPath, "x"));

    expect(proven.result).toBe(FACT_RESULTS.PROVEN);
    expect(proven.value).toBe(1);
  });

  it("maps every stable reason code to distinct audit text", () => {
    const codes = Object.values(FACT_REASONS);
    const texts = codes.map((code) => reasonText(code));
    const fallback = reasonText("__unregistered-reason__");

    expect(codes.length).toBeGreaterThan(0);

    for (const text of texts) {
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toBe(fallback);
    }

    expect(new Set(texts).size).toBe(codes.length);
  });
});

describe("wave 6 op facts · guards, isolation and reasons", () => {
  it("refuses unbound non-writable globals without forging constants", () => {
    for (const [code, name] of [
      ["undefined = 1; undefined;", "undefined"],
      ["NaN = 1; NaN;", "NaN"],
      ["Infinity = 1; Infinity;", "Infinity"],
    ] as const) {
      const { programPath } = fixture(code);
      const facts = createOpFacts(programPath, { sourceHash: "source-a" });
      const fact = facts.queryConstant(
        factPath(lastReadOf(programPath, name).node)
      );

      expect(fact.result).toBe(OP_FACT_RESULTS.UNKNOWN);
      expect(fact.reasonCode).toBe(FACT_REASONS.NON_WRITABLE_GLOBAL);
      expect(fact.value).toBeNull();
    }

    const propagated = fixture("undefined = 1; let y = undefined; y;");
    const propagatedFacts = createOpFacts(propagated.programPath);

    expect(
      propagatedFacts.queryConstant(
        factPath(lastReadOf(propagated.programPath, "y").node)
      ).result
    ).toBe(OP_FACT_RESULTS.UNKNOWN);

    const unrelated = fixture("var x = 1; undefined = 9; x;");
    const unrelatedFacts = createOpFacts(unrelated.programPath);
    const proven = unrelatedFacts.queryConstant(
      factPath(lastReadOf(unrelated.programPath, "x").node)
    );

    expect(proven.result).toBe(OP_FACT_RESULTS.PROVEN);
    expect(proven.value).toBe(1);

    const shadowed = fixture("{ let undefined = 'x'; undefined; }");
    const shadowFacts = createOpFacts(shadowed.programPath);
    const local = shadowFacts.queryConstant(
      factPath(lastReadOf(shadowed.programPath, "undefined").node)
    );

    expect(local.result).toBe(OP_FACT_RESULTS.PROVEN);
    expect(local.value).toBe("x");
  });

  it("ignores mutation of exposed module and flow objects", () => {
    const { programPath } = fixture("let x = 1; x;");
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const read = lastReadOf(programPath, "x");
    const op = required(
      facts.module.ops.find(
        (entry) =>
          entry.name === "jsir.identifier" && entry.origin === read.node
      ),
      "read op"
    );

    facts.module.dynamicScope = true;
    Reflect.set(facts.flow, "converged", false);
    Reflect.set(op.attributes, "binding", "global:undefined");

    const fact = facts.queryConstant(factPath(read.node));

    expect(fact.result).toBe(OP_FACT_RESULTS.PROVEN);
    expect(fact.value).toBe(1);
  });

  it("preserves accessor closure-write evidence for loops and nested closures", () => {
    for (const [code, reason] of [
      [
        "function f(){let x=1;const o={get v(){for (x of [9]) {} return 0}};return o.v+x}",
        FACT_REASONS.UNSUPPORTED_CONTROL,
      ],
      [
        "function f(){let x=1;const o={get v(){const g=()=>{x=9};return 0}};return o.v+x}",
        FACT_REASONS.CLOSURE_WRITE,
      ],
      [
        "function f(){let x=1;const o={set v(v){x=9}};o.v=0;return x}",
        FACT_REASONS.CLOSURE_WRITE,
      ],
    ] as const) {
      const { programPath } = fixture(code);
      const facts = createOpFacts(programPath, { sourceHash: "source-a" });
      const fact = facts.queryConstant(
        factPath(lastReadOf(programPath, "x").node)
      );

      expect(fact.result).toBe(OP_FACT_RESULTS.UNKNOWN);
      expect(fact.reasonCode).toBe(reason);
    }
  });

  it("rejects non-Program paths before building snapshots", () => {
    const { programPath } = fixture("let x = 1; x;");
    const read = lastReadOf(programPath, "x");

    expect(() =>
      createOpFacts(
        // SAFETY: runtime validation is what this refusal test exercises.
        // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- refusal test passes a non-Program path.
        read as unknown as NodePath<t.Program>
      )
    ).toThrow(TypeError);
  });
});

describe("wave 6 shared helpers · verdict anchoring", () => {
  it("falls back to a stable path for malformed spans", () => {
    const malformed = buildVerdictDecision({
      pass: "indirectCall",
      kind: "resolve-callee",
      candidate: {
        nodeType: "Identifier",
        start: Number.NaN,
        end: 4,
        ordinal: 0,
      },
      verdict: "reject",
      check: "callee-resolution",
      code: "unresolved",
    });

    expect(malformed.start).toBeNull();
    expect(malformed.end).toBeNull();
    expect(malformed.path).toBe("Program");
    expect(JSON.parse(JSON.stringify(malformed))).toEqual(malformed);

    const partial = buildVerdictDecision({
      pass: "indirectCall",
      kind: "resolve-callee",
      candidate: {
        nodeType: "Identifier",
        start: 3,
        end: null,
        ordinal: 1,
      },
      verdict: "reject",
      check: "callee-resolution",
      code: "unresolved",
    });

    expect(partial.start).toBeNull();
    expect(partial.end).toBeNull();
    expect(partial.path).toBe("Program");

    const anchored = buildVerdictDecision({
      pass: "indirectCall",
      kind: "resolve-callee",
      candidate: {
        nodeType: "Identifier",
        start: 0,
        end: 4,
        ordinal: 2,
      },
      verdict: "accept",
      check: "callee-resolution",
      code: null,
    });

    expect(anchored.start).toBe(0);
    expect(anchored.end).toBe(4);
    expect(anchored.path).toBeUndefined();
  });
});
