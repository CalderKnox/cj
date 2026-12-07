import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runBenchmark, wilsonInterval } from "./benchmark.js";
import {
  checkCertificate,
  createProofContext,
  reconstructExpression,
} from "./certificate.js";
import {
  collectVariables,
  describeCoreValue,
  evaluateExpression,
  normalizeExpression,
  parseCoreExpression,
  proveExpressionEquivalence,
} from "./expression-core.js";
import { measureReconstruction } from "./fidelity.js";
import {
  generateAliasTableCase,
  generateArrayMethodCase,
  generateArrayProjectionCase,
  generateCase,
  generateCorpus,
  generateCffCase,
  generateCffLoopCase,
  generateFactoryTableCase,
  generateJsonLiteralCase,
  generateNativeSourceCase,
  generateNestedTableCase,
  generateNumericBuiltinCase,
  generateObjectGlobalCase,
  generateSliceTableCase,
  generateSplitStringCase,
  generateSequenceSplitCase,
} from "./generator.js";
import { compareOracles, runNodeOracle, runQuickJSOracle } from "./oracle.js";

let proof;

beforeAll(async () => {
  proof = await createProofContext("cj-reconstruction-test");
});

afterAll(async () => {
  await proof?.dispose();
});

describe("CJ-Core reference semantics", () => {
  const env = { a: 7, b: -3, c: 2 };
  const expressions = [
    "a + b",
    "a - b",
    "a * b",
    "a / b",
    "a % b",
    "a ** b",
    "a | b",
    "a & b",
    "a ^ b",
    "a << b",
    "a >> b",
    "a >>> b",
    "~a",
    "!a",
    "a < b",
    "a === b",
    "a == b",
    "a && b",
    "a || b",
    "a ? b : c",
    "(a, b)",
  ];

  it("matches V8 and QuickJS for every primitive operator", async () => {
    for (const code of expressions) {
      const reference = describeCoreValue(
        evaluateExpression(parseCoreExpression(code), env)
      );
      const node = runNodeOracle(code, { env, wrap: true });
      const quickjs = await runQuickJSOracle(code, { env, wrap: true });

      expect(node.ok).toBe(true);
      expect(quickjs.ok).toBe(true);
      expect(node.value).toBe(reference);
      expect(quickjs.value).toBe(reference);
    }
  });

  it("collects free variables deterministically", () => {
    expect(collectVariables(parseCoreExpression("(b + a) * b"))).toEqual([
      "a",
      "b",
    ]);
  });
});

describe("paired corpus generator", () => {
  it("is deterministic for a fixed seed", () => {
    const first = generateCorpus({ count: 5, seed: 42 });
    const second = generateCorpus({ count: 5, seed: 42 });
    const different = generateCorpus({ count: 5, seed: 43 });

    expect(first.corpusHash).toBe(second.corpusHash);
    expect(first.corpusHash).not.toBe(different.corpusHash);
    expect(first.cases.map((entry) => entry.obfuscated)).toEqual(
      second.cases.map((entry) => entry.obfuscated)
    );
  });

  it("keeps obfuscated expressions semantically equivalent", async () => {
    const corpus = generateCorpus({ count: 5, seed: 7 });

    for (const testCase of corpus.cases) {
      const oracle = await compareOracles(
        testCase.original,
        testCase.obfuscated,
        { kind: "expression", env: testCase.env }
      );

      expect(oracle.ok).toBe(true);
    }
  });

  it("keeps CFF programs semantically equivalent", async () => {
    const testCase = generateCffCase({ seed: 7, index: 0 });
    const oracle = await compareOracles(
      testCase.original,
      testCase.obfuscated,
      { kind: "program" }
    );

    expect(oracle.ok).toBe(true);
    expect(oracle.reference.status).toBe("skipped");
  });

  it("generates deterministic natural-loop CFF cases", () => {
    const first = generateCffLoopCase({ seed: 7, index: 0 });
    const second = generateCffLoopCase({ seed: 7, index: 0 });

    expect(first.original).toBe(second.original);
    expect(first.obfuscated).toBe(second.obfuscated);
    expect(first.provenance.obfuscatedHash).toBe(
      second.provenance.obfuscatedHash
    );
  });

  it("generates deterministic native-source cases", () => {
    const first = generateNativeSourceCase({ seed: 7, index: 0 });
    const second = generateNativeSourceCase({ seed: 7, index: 0 });
    const different = generateNativeSourceCase({ seed: 7, index: 1 });

    expect(first.original).toBe(second.original);
    expect(first.obfuscated).toBe(second.obfuscated);
    expect(first.provenance.obfuscatedHash).toBe(
      second.provenance.obfuscatedHash
    );
    expect(first.obfuscated).not.toBe(different.obfuscated);
    expect(first.obfuscated).toContain("[].fill");
  });

  it("generates deterministic alias-table cases", () => {
    const first = generateAliasTableCase({ seed: 7, index: 0 });
    const second = generateAliasTableCase({ seed: 7, index: 0 });

    expect(first.original).toBe(second.original);
    expect(first.obfuscated).toBe(second.obfuscated);
    expect(first.provenance.obfuscatedHash).toBe(
      second.provenance.obfuscatedHash
    );
    expect(first.obfuscated).toContain("const U = T");
    expect(first.original).toContain("console.log(T.");
    expect(first.obfuscated).toContain("console.log(U.");
  });

  it("generates deterministic factory-table cases", () => {
    const first = generateFactoryTableCase({ seed: 7, index: 0 });
    const second = generateFactoryTableCase({ seed: 7, index: 0 });

    expect(first.original).toBe(second.original);
    expect(first.obfuscated).toBe(second.obfuscated);
    expect(first.provenance.obfuscatedHash).toBe(
      second.provenance.obfuscatedHash
    );
    expect(first.obfuscated).toContain("const T = make()");
    expect(first.obfuscated).toContain("console.log(T.");
  });

  it("generates deterministic nested-table cases", () => {
    const first = generateNestedTableCase({ seed: 7, index: 0 });
    const second = generateNestedTableCase({ seed: 7, index: 0 });

    expect(first.original).toBe(second.original);
    expect(first.obfuscated).toBe(second.obfuscated);
    expect(first.provenance.obfuscatedHash).toBe(
      second.provenance.obfuscatedHash
    );
    expect(first.obfuscated).toContain("console.log(T.");
  });

  it("generates deterministic slice-table cases", () => {
    const first = generateSliceTableCase({ seed: 7, index: 0 });
    const second = generateSliceTableCase({ seed: 7, index: 0 });

    expect(first.original).toBe(second.original);
    expect(first.obfuscated).toBe(second.obfuscated);
    expect(first.provenance.obfuscatedHash).toBe(
      second.provenance.obfuscatedHash
    );
    expect(first.obfuscated).toContain("T.slice(");
  });

  it("generates deterministic array-method cases", () => {
    const first = generateArrayMethodCase({ seed: 7, index: 0 });
    const second = generateArrayMethodCase({ seed: 7, index: 0 });

    expect(first.original).toBe(second.original);
    expect(first.obfuscated).toBe(second.obfuscated);
    expect(first.provenance.obfuscatedHash).toBe(
      second.provenance.obfuscatedHash
    );
    expect(first.obfuscated).toContain("T.join(");
  });

  it("generates deterministic JSON literal cases", () => {
    const first = generateJsonLiteralCase({ seed: 7, index: 0 });
    const second = generateJsonLiteralCase({ seed: 7, index: 0 });

    expect(first.original).toBe(second.original);
    expect(first.obfuscated).toBe(second.obfuscated);
    expect(first.provenance.obfuscatedHash).toBe(
      second.provenance.obfuscatedHash
    );
    expect(first.obfuscated).toContain("JSON.stringify(");
  });

  it("generates deterministic numeric-builtin cases", () => {
    const first = generateNumericBuiltinCase({ seed: 7, index: 0 });
    const second = generateNumericBuiltinCase({ seed: 7, index: 0 });

    expect(first.original).toBe(second.original);
    expect(first.obfuscated).toBe(second.obfuscated);
    expect(first.provenance.obfuscatedHash).toBe(
      second.provenance.obfuscatedHash
    );
    expect(first.obfuscated).toContain("Math.");
  });

  it("generates deterministic object-global cases", () => {
    const first = generateObjectGlobalCase({ seed: 7, index: 0 });
    const second = generateObjectGlobalCase({ seed: 7, index: 0 });

    expect(first.original).toBe(second.original);
    expect(first.obfuscated).toBe(second.obfuscated);
    expect(first.provenance.obfuscatedHash).toBe(
      second.provenance.obfuscatedHash
    );
    expect(first.obfuscated).toContain("Object.keys(");
  });

  it("generates deterministic split-string cases", () => {
    const first = generateSplitStringCase({ seed: 7, index: 0 });
    const second = generateSplitStringCase({ seed: 7, index: 0 });

    expect(first.original).toBe(second.original);
    expect(first.obfuscated).toBe(second.obfuscated);
    expect(first.provenance.obfuscatedHash).toBe(
      second.provenance.obfuscatedHash
    );
    expect(first.obfuscated).toContain(".split(");
  });

  it("generates deterministic array-projection cases", () => {
    const first = generateArrayProjectionCase({ seed: 7, index: 0 });
    const second = generateArrayProjectionCase({ seed: 7, index: 0 });

    expect(first.original).toBe(second.original);
    expect(first.obfuscated).toBe(second.obfuscated);
    expect(first.provenance.obfuscatedHash).toBe(
      second.provenance.obfuscatedHash
    );
    expect(first.obfuscated).toContain(".flat(");
  });

  it("generates deterministic sequence-split cases", () => {
    const first = generateSequenceSplitCase({ seed: 7, index: 0 });
    const second = generateSequenceSplitCase({ seed: 7, index: 0 });

    expect(first.original).toBe(second.original);
    expect(first.obfuscated).toBe(second.obfuscated);
    expect(first.provenance.obfuscatedHash).toBe(
      second.provenance.obfuscatedHash
    );
    expect(first.obfuscated).toContain("(console.log");
    expect(first.original).not.toContain("(console.log");
  });
});

describe("proof-carrying reconstruction", () => {
  it("recovers the proof normal form exactly", async () => {
    const corpus = generateCorpus({ count: 10, seed: 7 });
    let exact = 0;

    for (const testCase of corpus.cases) {
      const canonical = await reconstructExpression(testCase.original, {
        context: proof.context,
      });
      const reconstructed = await reconstructExpression(testCase.obfuscated, {
        context: proof.context,
      });

      expect(reconstructed.code).toBe(canonical.code);
      exact += 1;
    }

    expect(exact).toBe(10);
  });

  it("verifies every emitted certificate independently", async () => {
    const testCase = generateCase({ seed: 7, index: 0 });
    const result = await reconstructExpression(testCase.obfuscated, {
      context: proof.context,
    });

    expect(result.certificates.length).toBeGreaterThan(0);

    for (const certificate of result.certificates) {
      const check = await checkCertificate(certificate, {
        context: proof.context,
      });

      expect(check.ok).toBe(true);
    }
  });

  it("normalizes nested comma expressions to one canonical sequence", () => {
    const pairs = [
      ["(a, b), c", "a, b, c"],
      ["a, (b, c)", "a, b, c"],
      ["((a, b), c), d", "a, b, c, d"],
      ["a, (b, (c, d))", "a, b, c, d"],
    ];

    for (const [nested, flat] of pairs) {
      expect(normalizeExpression(parseCoreExpression(nested))).toEqual(
        normalizeExpression(parseCoreExpression(flat))
      );
    }
  });

  it("verifies certificates for a parenthesized comma rewrite", async () => {
    const result = await reconstructExpression("(-819,948- -5)-0,-58", {
      context: proof.context,
    });

    expect(result.code).toBe("-819,953,-58");
    expect(result.certificates.length).toBeGreaterThan(0);

    for (const certificate of result.certificates) {
      const check = await checkCertificate(certificate, {
        context: proof.context,
      });

      expect(check.ok).toBe(true);
    }
  });

  it("proves unary numeric coercion of boolean expressions", async () => {
    const source =
      "- -(!(c>=-3)&&965===5)?!(8<- -b)?233+-2231:52>a?c:8964:b<=(75<a?b:c)?c*1:1";
    const result = await reconstructExpression(source, {
      context: proof.context,
    });

    expect(result.code).toBeTypeOf("string");
    expect(result.certificates.length).toBeGreaterThan(0);

    for (const certificate of result.certificates) {
      const check = await checkCertificate(certificate, {
        context: proof.context,
      });

      expect(check.ok).toBe(true);
    }
  });

  it("proves unary plus and minus over boolean operands", async () => {
    const cases = [
      ["+(a<b)", "(a<b)?1:0"],
      ["-(a<b)", "(a<b)?-1:0"],
      ["- -(a<b)", "(a<b)?1:0"],
    ];

    for (const [before, after] of cases) {
      const check = await proveExpressionEquivalence(
        proof.context,
        parseCoreExpression(before),
        parseCoreExpression(after)
      );

      expect(check.status).toBe("proved");
    }
  });

  it("rejects a tampered certificate", async () => {
    const testCase = generateCase({ seed: 7, index: 0 });
    const result = await reconstructExpression(testCase.obfuscated, {
      context: proof.context,
    });
    const certificate = structuredClone(result.certificates[0]);

    certificate.after.source = "1 + 2";

    const check = await checkCertificate(certificate, {
      context: proof.context,
    });

    expect(check.ok).toBe(false);
    expect(check.reason).toBe("after-normalized-mismatch");
  });

  it("rejects a certificate whose rewrite is not equivalent", async () => {
    const before = "a + 1";
    const after = "a + 2";
    const certificate = {
      schemaVersion: 1,
      rule: "forged",
      before: {
        source: before,
        normalized: normalizeExpression(parseCoreExpression(before)),
      },
      after: {
        source: after,
        normalized: normalizeExpression(parseCoreExpression(after)),
      },
      assumptions: {
        semantics: "integer-arithmetic",
        bound: 1_048_576,
        environment: "predefined-primitive-identifiers",
        purity: "no-calls-no-members-no-writes",
      },
      evidence: {
        solver: "z3",
        result: "unsat",
        sort: "int",
        variables: ["a"],
      },
    };

    const check = await checkCertificate(certificate, {
      context: proof.context,
    });

    expect(check.ok).toBe(false);
    expect(check.reason).toBe("proof-failed");
  });
});

describe("fidelity metric", () => {
  it("reports exact recovery for identical expressions", () => {
    const metrics = measureReconstruction("a + 1", "a + 1");

    expect(metrics.exact).toBe(true);
    expect(metrics.ast.distance).toBe(0);
    expect(metrics.tokens.distance).toBe(0);
  });

  it("reports positive distance for a changed expression", () => {
    const metrics = measureReconstruction("a + 1", "a + 2");

    expect(metrics.exact).toBe(false);
    expect(metrics.ast.distance).toBeGreaterThan(0);
    expect(metrics.tokens.distance).toBeGreaterThan(0);
    expect(metrics.ast.recovery).toBeLessThan(1);
  });
});

describe("benchmark evidence", { timeout: 30_000 }, () => {
  it("passes the canonical-exact, oracle and certificate thresholds", async () => {
    const report = await runBenchmark({
      count: 5,
      seed: 7,
      context: proof.context,
    });

    expect(report.summary.status).toBe("pass");
    expect(report.summary.oraclePassRate).toBe(1);
    expect(report.summary.certificatePassRate).toBe(1);
    expect(report.summary.canonicalExactRate).toBe(1);
    expect(report.corpusHash).toMatch(/^[a-f0-9]{64}$/);
    expect(report.configHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("recovers the program canonical form for both CFF variants", async () => {
    const report = await runBenchmark({
      count: 5,
      seed: 7,
      includeCff: true,
      context: proof.context,
    });
    const cffCases = report.cases.filter((entry) => entry.kind === "cff");

    expect(cffCases).toHaveLength(2);
    expect(cffCases.some((entry) => entry.variant === "natural-loop")).toBe(
      true
    );

    for (const entry of cffCases) {
      expect(entry.programCanonicalForm).toBe("closed-runtime-verified");
      expect(entry.programEvidence.canonicalStatus).toBe("verified");
      expect(entry.programEvidence.reconstructedStatus).toBe("verified");
      expect(entry.programCanonicalExact).toBe(true);
    }

    expect(report.summary.programCanonicalExact).toBe(2);
    expect(report.summary.programCanonicalExactRate).toBe(1);
    expect(report.summary.status).toBe("pass");
  });

  it("recovers the sandbox canonical form for native-source programs", async () => {
    const report = await runBenchmark({
      count: 10,
      seed: 20_261_219,
      includeNativeSource: true,
      context: proof.context,
    });
    const cases = report.cases.filter(
      (entry) => entry.kind === "native-source"
    );

    expect(cases.length).toBeGreaterThan(0);

    for (const entry of cases) {
      expect(entry.obfuscated).toContain("[].fill");
      expect(entry.programCanonicalForm).toBe("closed-runtime-sandbox");
      expect(entry.programEvidence.canonicalStatus).toBe("verified");
      expect(entry.programEvidence.reconstructedStatus).toBe("verified");
      expect(entry.programCanonicalExact).toBe(true);
      expect(entry.reconstructionOracle).toBe(true);
    }

    expect(report.summary.nativeSourceCanonicalExactRate).toBe(1);
    expect(report.summary.status).toBe("pass");
  });

  it("recovers the canonical form for constant-alias table reads", async () => {
    const report = await runBenchmark({
      count: 10,
      seed: 20_261_219,
      includeAliasTable: true,
      context: proof.context,
    });
    const cases = report.cases.filter((entry) => entry.kind === "alias-table");

    expect(cases.length).toBeGreaterThan(0);

    for (const entry of cases) {
      expect(entry.obfuscated).toContain("const U = T");
      expect(entry.programCanonicalForm).toBe("closed-runtime-verified");
      expect(entry.programEvidence.canonicalStatus).toBe("verified");
      expect(entry.programEvidence.reconstructedStatus).toBe("verified");
      expect(entry.programCanonicalExact).toBe(true);
      expect(entry.reconstructionOracle).toBe(true);
    }

    expect(report.summary.aliasTableCanonicalExactRate).toBe(1);
    expect(report.summary.status).toBe("pass");
  });

  it("recovers the canonical form for factory-table reads", async () => {
    const report = await runBenchmark({
      count: 10,
      seed: 20_261_219,
      includeFactoryTable: true,
      context: proof.context,
    });
    const cases = report.cases.filter(
      (entry) => entry.kind === "factory-table"
    );

    expect(cases.length).toBeGreaterThan(0);

    for (const entry of cases) {
      expect(entry.obfuscated).toContain("const T = make()");
      expect(entry.programCanonicalForm).toBe("closed-runtime-verified");
      expect(entry.programEvidence.canonicalStatus).toBe("verified");
      expect(entry.programEvidence.reconstructedStatus).toBe("verified");
      expect(entry.programCanonicalExact).toBe(true);
      expect(entry.reconstructionOracle).toBe(true);
    }

    expect(report.summary.factoryTableCanonicalExactRate).toBe(1);
    expect(report.summary.status).toBe("pass");
  });

  it("recovers the canonical form for nested-table chains", async () => {
    const report = await runBenchmark({
      count: 10,
      seed: 20_261_219,
      includeNestedTable: true,
      context: proof.context,
    });
    const cases = report.cases.filter((entry) => entry.kind === "nested-table");

    expect(cases.length).toBeGreaterThan(0);

    for (const entry of cases) {
      expect(entry.obfuscated).toContain("console.log(T.");
      expect(entry.programCanonicalForm).toBe("closed-runtime-verified");
      expect(entry.programEvidence.canonicalStatus).toBe("verified");
      expect(entry.programEvidence.reconstructedStatus).toBe("verified");
      expect(entry.programCanonicalExact).toBe(true);
      expect(entry.reconstructionOracle).toBe(true);
    }

    expect(report.summary.nestedTableCanonicalExactRate).toBe(1);
    expect(report.summary.status).toBe("pass");
  });

  it("recovers the canonical form for slice-table projections", async () => {
    const report = await runBenchmark({
      count: 10,
      seed: 20_261_219,
      includeSliceTable: true,
      context: proof.context,
    });
    const cases = report.cases.filter((entry) => entry.kind === "slice-table");

    expect(cases.length).toBeGreaterThan(0);

    for (const entry of cases) {
      expect(entry.obfuscated).toContain("T.slice(");
      expect(entry.programCanonicalForm).toBe("closed-runtime-verified");
      expect(entry.programEvidence.canonicalStatus).toBe("verified");
      expect(entry.programEvidence.reconstructedStatus).toBe("verified");
      expect(entry.programCanonicalExact).toBe(true);
      expect(entry.reconstructionOracle).toBe(true);
    }

    expect(report.summary.sliceTableCanonicalExactRate).toBe(1);
    expect(report.summary.status).toBe("pass");
  });

  it("recovers the canonical form for array-method projections", async () => {
    const report = await runBenchmark({
      count: 10,
      seed: 20_261_219,
      includeArrayMethodTable: true,
      context: proof.context,
    });
    const cases = report.cases.filter(
      (entry) => entry.kind === "array-method-table"
    );

    expect(cases.length).toBeGreaterThan(0);

    for (const entry of cases) {
      expect(entry.obfuscated).toMatch(
        /T\.(join|at|indexOf|lastIndexOf|includes)\(/
      );
      expect(entry.programCanonicalForm).toBe("closed-runtime-verified");
      expect(entry.programEvidence.canonicalStatus).toBe("verified");
      expect(entry.programEvidence.reconstructedStatus).toBe("verified");
      expect(entry.programCanonicalExact).toBe(true);
      expect(entry.reconstructionOracle).toBe(true);
    }

    expect(report.summary.arrayMethodTableCanonicalExactRate).toBe(1);
    expect(report.summary.status).toBe("pass");
  });

  it("recovers the canonical form for JSON literal projections", async () => {
    // 35 个 expression case 会生成 7 个 JSON 变体，覆盖
    // `JSON.stringify(JSON.parse(constant).path)` 与对象 / 数组结果。
    const report = await runBenchmark({
      count: 35,
      seed: 20_261_219,
      includeJsonLiteral: true,
      context: proof.context,
    });
    const cases = report.cases.filter((entry) => entry.kind === "json-literal");

    expect(cases.length).toBeGreaterThan(0);

    for (const entry of cases) {
      expect(entry.obfuscated).toContain("JSON.stringify(");
      expect(entry.programCanonicalForm).toBe("closed-runtime-verified");
      expect(entry.programEvidence.canonicalStatus).toBe("verified");
      expect(entry.programEvidence.reconstructedStatus).toBe("verified");
      expect(entry.programCanonicalExact).toBe(true);
      expect(entry.reconstructionOracle).toBe(true);
    }

    expect(report.summary.jsonLiteralCanonicalExactRate).toBe(1);
    expect(report.summary.status).toBe("pass");
  });

  it("recovers the canonical form for numeric builtin calls", async () => {
    const report = await runBenchmark({
      count: 10,
      seed: 20_261_219,
      includeNumericBuiltin: true,
      context: proof.context,
    });
    const cases = report.cases.filter(
      (entry) => entry.kind === "numeric-builtin"
    );

    expect(cases.length).toBeGreaterThan(0);

    for (const entry of cases) {
      expect(entry.obfuscated).toMatch(
        /Math\.|parseInt|Number\(|isNaN|isFinite/
      );
      expect(entry.programCanonicalForm).toBe("closed-runtime-verified");
      expect(entry.programEvidence.canonicalStatus).toBe("verified");
      expect(entry.programEvidence.reconstructedStatus).toBe("verified");
      expect(entry.programCanonicalExact).toBe(true);
      expect(entry.reconstructionOracle).toBe(true);
    }

    expect(report.summary.numericBuiltinCanonicalExactRate).toBe(1);
    expect(report.summary.status).toBe("pass");
  });

  it("recovers the canonical form for Object global projections", async () => {
    const report = await runBenchmark({
      count: 10,
      seed: 20_261_219,
      includeObjectGlobal: true,
      context: proof.context,
    });
    const cases = report.cases.filter(
      (entry) => entry.kind === "object-global"
    );

    expect(cases.length).toBeGreaterThan(0);

    for (const entry of cases) {
      expect(entry.obfuscated).toContain("Object.");
      expect(entry.programCanonicalForm).toBe("closed-runtime-verified");
      expect(entry.programEvidence.canonicalStatus).toBe("verified");
      expect(entry.programEvidence.reconstructedStatus).toBe("verified");
      expect(entry.programCanonicalExact).toBe(true);
      expect(entry.reconstructionOracle).toBe(true);
    }

    expect(report.summary.objectGlobalCanonicalExactRate).toBe(1);
    expect(report.summary.status).toBe("pass");
  });

  it("recovers the canonical form for split-string projections", async () => {
    const report = await runBenchmark({
      count: 10,
      seed: 20_261_219,
      includeSplitString: true,
      context: proof.context,
    });
    const cases = report.cases.filter((entry) => entry.kind === "split-string");

    expect(cases.length).toBeGreaterThan(0);

    for (const entry of cases) {
      expect(entry.obfuscated).toContain(".split(");
      expect(entry.programCanonicalForm).toBe("closed-runtime-verified");
      expect(entry.programEvidence.canonicalStatus).toBe("verified");
      expect(entry.programEvidence.reconstructedStatus).toBe("verified");
      expect(entry.programCanonicalExact).toBe(true);
      expect(entry.reconstructionOracle).toBe(true);
    }

    expect(report.summary.splitStringCanonicalExactRate).toBe(1);
    expect(report.summary.status).toBe("pass");
  });

  it("recovers the canonical form for inline array projections", async () => {
    const report = await runBenchmark({
      count: 10,
      seed: 20_261_219,
      includeArrayProjection: true,
      context: proof.context,
    });
    const cases = report.cases.filter(
      (entry) => entry.kind === "array-projection"
    );

    expect(cases.length).toBeGreaterThan(0);

    for (const entry of cases) {
      expect(entry.obfuscated).toMatch(/\.(flat|concat)\(/);
      expect(entry.programCanonicalForm).toBe("closed-runtime-verified");
      expect(entry.programEvidence.canonicalStatus).toBe("verified");
      expect(entry.programEvidence.reconstructedStatus).toBe("verified");
      expect(entry.programCanonicalExact).toBe(true);
      expect(entry.reconstructionOracle).toBe(true);
    }

    expect(report.summary.arrayProjectionCanonicalExactRate).toBe(1);
    expect(report.summary.status).toBe("pass");
  });

  it("recovers the canonical form for comma-sequence splits", async () => {
    const report = await runBenchmark({
      count: 20,
      seed: 20_261_219,
      includeSequenceSplit: true,
      context: proof.context,
    });
    const cases = report.cases.filter(
      (entry) => entry.kind === "sequence-split"
    );

    expect(cases.length).toBeGreaterThan(0);
    expect(cases.some((entry) => entry.obfuscated.includes("for (("))).toBe(
      true
    );

    for (const entry of cases) {
      expect(entry.obfuscated).toMatch(/\((?:console\.log\(|o\.x = 1,)/);
      expect(entry.programCanonicalForm).toBe("closed-runtime-verified");
      expect(entry.programEvidence.canonicalStatus).toBe("verified");
      expect(entry.programEvidence.reconstructedStatus).toBe("verified");
      expect(entry.programCanonicalExact).toBe(true);
      expect(entry.reconstructionOracle).toBe(true);
    }

    expect(report.summary.sequenceSplitCanonicalExactRate).toBe(1);
    expect(report.summary.status).toBe("pass");
  });

  it("computes a bounded Wilson interval", () => {
    const interval = wilsonInterval(10, 10);

    expect(interval.low).toBeLessThan(1);
    expect(interval.high).toBe(1);
    expect(interval.centre).toBeGreaterThan(0.8);
  });
});
