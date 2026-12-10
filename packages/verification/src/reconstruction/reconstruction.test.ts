import type { DecisionLog } from "@cj/restore/model/decision.js";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { sha256, stableStringify } from "../vv/harness/stable.js";
import { runBenchmark, wilsonInterval } from "./benchmark.js";
import {
  CASE_COUNT,
  CASE_MODULES,
  CASES,
  generateCaseCorpus,
  generateModuleCases,
  generateRegisteredCase,
  hashCorpus,
} from "./cases/index.js";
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
  INDIRECT_CALL_VARIANTS,
  INDIRECT_JUMP_VARIANTS,
} from "./generator.js";
import { compareOracles, runNodeOracle, runQuickJSOracle } from "./oracle.js";

let proof: Awaited<ReturnType<typeof createProofContext>>;

beforeAll(async () => {
  proof = await createProofContext("cj-reconstruction-test");
});

afterAll(async () => {
  await proof?.dispose();
});

/** 按 id 取已注册模块；缺失即测试配置错误。 */
function requireModule(id: string) {
  const module = CASE_MODULES.find((entry) => entry.id === id);

  if (!module) {
    throw new Error(`missing case module: ${id}`);
  }

  return module;
}

function isDecisionLog(value: unknown): value is DecisionLog {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray(Reflect.get(value, "entries"))
  );
}

/** 读取 `rebuildBundle()` 在运行时挂载的非枚举裁决日志。 */
function decisionLogOf(result: ReturnType<typeof rebuildBundle>) {
  const log = Reflect.get(result, "decisionLog");

  if (!isDecisionLog(log)) {
    throw new Error("missing decision log");
  }

  return log;
}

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

describe("indirect case modules", { timeout: 60_000 }, () => {
  it("registers explicit modules without widening the generator", () => {
    expect(CASE_MODULES.map((module) => module.id)).toEqual([
      "indirect-call",
      "indirect-jump",
      "webpack",
      "browserify",
      "es6-syntax",
      "async-await",
      "class",
      "typescript-helpers",
    ]);
    expect(CASE_COUNT).toBe(CASES.length);
    expect(CASE_COUNT).toBe(
      CASE_MODULES.reduce((total, module) => total + module.variants.length, 0)
    );

    for (const module of CASE_MODULES) {
      expect(module.kind).toBe(module.id);
      expect(module.generate).toBeTypeOf("function");
      expect(module.variants.length).toBeGreaterThan(0);

      const names = module.variants.map((variant) => variant.name);

      expect(new Set(names).size).toBe(names.length);

      for (const variant of module.variants) {
        expect(["accept", "refuse"]).toContain(variant.verdict);
      }

      expect(generateRegisteredCase(module.id, { seed: 7, index: 0 })).toEqual(
        module.generate({ seed: 7, index: 0 })
      );
    }
  });

  it("emits the shared case shape for every variant", () => {
    for (const module of CASE_MODULES) {
      const cases = generateModuleCases(module.id, { seed: 7 });

      expect(cases).toHaveLength(module.variants.length);

      cases.forEach((testCase, index) => {
        const variant = module.variants[index];

        if (!variant) {
          throw new Error(`missing variant at index ${index}`);
        }

        const { expected } = testCase.config;

        expect(testCase.id).toBe(`${module.id}-${variant.name}-7-${index}`);
        expect(testCase.kind).toBe(module.kind);
        expect(testCase.tier).toBe("tested");
        expect(testCase.env).toEqual({});
        expect(testCase.variant).toBe(variant.name);
        expect(testCase.verdict).toBe(variant.verdict);
        expect(testCase.original).toBeTypeOf("string");
        expect(testCase.original.length).toBeGreaterThan(0);
        expect(testCase.obfuscated).toBeTypeOf("string");
        expect(testCase.obfuscated.length).toBeGreaterThan(0);
        // refuse 语料经常用 original === obfuscated 表达“必须保持原样”；
        // 只有 accept 变体必须证明输入确实被改写。
        if (testCase.verdict === "accept") {
          expect(testCase.obfuscated).not.toBe(testCase.original);
        }
        expect(testCase.config.kind).toBe(module.kind);
        expect(testCase.config.seed).toBe(7);
        expect(testCase.config.index).toBe(index);
        expect(testCase.config.variant).toBe(variant.name);
        expect(testCase.config.verdict).toBe(variant.verdict);
        expect(testCase.provenance.originalHash).toMatch(/^[a-f0-9]{64}$/);
        expect(testCase.provenance.obfuscatedHash).toMatch(/^[a-f0-9]{64}$/);
        expect(testCase.provenance.configHash).toMatch(/^[a-f0-9]{64}$/);

        if (testCase.verdict === "accept") {
          expect(expected.reason).toBeNull();
          expect(expected.check).toBeTypeOf("string");
          expect(expected.check.length).toBeGreaterThan(0);
          expect(
            expected.code === null || typeof expected.code === "string"
          ).toBe(true);
        } else {
          for (const key of ["reason", "check", "code"] as const) {
            expect(expected[key]).toBeTypeOf("string");
            expect(expected[key]?.length).toBeGreaterThan(0);
          }
        }
      });
    }
  });

  it("covers the accept and refuse forms from the A2 case tables", () => {
    for (const module of CASE_MODULES) {
      const verdicts = new Set(
        generateModuleCases(module.id, { seed: 7 }).map(
          (testCase) => testCase.verdict
        )
      );

      expect(verdicts).toContain("accept");
      expect(verdicts).toContain("refuse");
    }

    const callNames = new Set(
      requireModule("indirect-call").variants.map((variant) => variant.name)
    );

    for (const name of [
      "object-pool-static-key",
      "object-pool-numeric-key",
      "array-table-index",
      "factory-table",
      "alias-table",
      "pure-offset-call-through",
      "refuse-mutable-table",
      "refuse-proxy",
      "refuse-dynamic-scope",
    ]) {
      expect(callNames.has(name)).toBe(true);
    }

    const jumpNames = new Set(
      requireModule("indirect-jump").variants.map((variant) => variant.name)
    );

    for (const name of [
      "selector-table-linear",
      "transition-table-linear",
      "entry-through-table",
      "diamond-through-table",
      "refuse-non-primitive-value",
      "refuse-fallthrough",
    ]) {
      expect(jumpNames.has(name)).toBe(true);
    }
  });

  it("keeps multi-key and identity-name cases diagnosable", () => {
    const callCases = generateModuleCases("indirect-call", { seed: 7 });

    const multipleKey = callCases.find(
      (testCase) => testCase.variant === "refuse-multiple-key-defs"
    );

    if (!multipleKey) {
      throw new Error("missing refuse-multiple-key-defs case");
    }

    expect(multipleKey.obfuscated).toContain("function run(flag)");
    expect(multipleKey.obfuscated).toContain("if (flag)");
    expect(multipleKey.obfuscated).not.toContain("if (0)");

    const identityName = callCases.find(
      (testCase) => testCase.variant === "refuse-identity-name"
    );

    if (!identityName) {
      throw new Error("missing refuse-identity-name case");
    }

    expect(identityName.obfuscated).toMatch(/T\["a"\]\(3\)/);
  });

  it("keeps runtime-unknown jump refusals unchanged in the full pipeline", () => {
    const disabled = Object.freeze({
      transforms: { indirectCall: false, indirectJump: false },
    });
    const jumpCases = generateModuleCases("indirect-jump", { seed: 7 });

    for (const name of ["refuse-mutable-table", "refuse-multiple-state-defs"]) {
      const testCase = jumpCases.find((entry) => entry.variant === name);

      if (!testCase) {
        throw new Error(`missing jump case: ${name}`);
      }

      const enabled = rebuildBundle(testCase.obfuscated, {
        adjudication: "full",
      });
      const baseline = rebuildBundle(testCase.obfuscated, disabled);
      const entries = decisionLogOf(enabled).entries.filter(
        (entry) => entry.pass === "indirectJump"
      );

      expect(enabled.audit.status, name).toBe("verified");
      expect(enabled.code, name).toBe(baseline.code);
      expect(entries.length, name).toBeGreaterThan(0);
      expect(entries.at(-1), name).toMatchObject({
        verdict: "reject",
        check: testCase.config.expected.check,
        code: testCase.config.expected.code,
      });
    }
  });

  it("hashes deterministically per seed and differs across seeds", () => {
    const first = generateCaseCorpus({ seed: 7 });
    const second = generateCaseCorpus({ seed: 7 });
    const different = generateCaseCorpus({ seed: 8 });

    expect(first.count).toBe(CASE_COUNT);
    expect(first.corpusHash).toMatch(/^[a-f0-9]{64}$/);
    expect(first.corpusHash).toBe(second.corpusHash);
    expect(first.corpusHash).not.toBe(different.corpusHash);
    expect(first.cases.map((entry) => entry.original)).toEqual(
      second.cases.map((entry) => entry.original)
    );
    expect(first.cases.map((entry) => entry.obfuscated)).toEqual(
      second.cases.map((entry) => entry.obfuscated)
    );
    expect(hashCorpus(first.cases)).toBe(first.corpusHash);
  });

  it("keeps provenance recomputable by the certificate evidence pipeline", () => {
    const corpus = generateCaseCorpus({ seed: 7 });

    for (const testCase of corpus.cases) {
      expect(testCase.provenance.originalHash).toBe(sha256(testCase.original));
      expect(testCase.provenance.obfuscatedHash).toBe(
        sha256(testCase.obfuscated)
      );
      expect(testCase.provenance.configHash).toBe(
        sha256(stableStringify(testCase.config))
      );
      expect(stableStringify(JSON.parse(JSON.stringify(testCase.config)))).toBe(
        stableStringify(testCase.config)
      );
    }
  });

  it("is consumable by the differential oracle", async () => {
    // Phase 3 capability 语料的 original 是语义参考而非等价配对，其等价性
    // 由 benchmark 的 capability evaluator（closed-runtime verified）单独
    // 证明；这里只对 Phase 2 的配对 indirect 语料做行为差分。
    const corpus = generateCaseCorpus({
      seed: 7,
      modules: ["indirect-call", "indirect-jump"],
    });

    for (const testCase of corpus.cases) {
      const oracle = await compareOracles(
        testCase.original,
        testCase.obfuscated,
        { kind: "program" }
      );

      expect(oracle.kind).toBe("program");
      expect(oracle.reference.status).toBe("skipped");
      expect(oracle.ok).toBe(true);
    }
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
    const pairs: readonly (readonly [string, string])[] = [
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
    const cases: readonly (readonly [string, string])[] = [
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
    const firstCertificate = result.certificates[0];

    if (!firstCertificate) {
      throw new Error("expected a certificate");
    }

    const certificate = structuredClone(firstCertificate);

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
        sort: "int" as const,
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
      expect(entry.programEvidence?.canonicalStatus).toBe("verified");
      expect(entry.programEvidence?.reconstructedStatus).toBe("verified");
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
      expect(entry.programEvidence?.canonicalStatus).toBe("verified");
      expect(entry.programEvidence?.reconstructedStatus).toBe("verified");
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
      expect(entry.programEvidence?.canonicalStatus).toBe("verified");
      expect(entry.programEvidence?.reconstructedStatus).toBe("verified");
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
      expect(entry.programEvidence?.canonicalStatus).toBe("verified");
      expect(entry.programEvidence?.reconstructedStatus).toBe("verified");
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
      expect(entry.programEvidence?.canonicalStatus).toBe("verified");
      expect(entry.programEvidence?.reconstructedStatus).toBe("verified");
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
      expect(entry.programEvidence?.canonicalStatus).toBe("verified");
      expect(entry.programEvidence?.reconstructedStatus).toBe("verified");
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
      expect(entry.programEvidence?.canonicalStatus).toBe("verified");
      expect(entry.programEvidence?.reconstructedStatus).toBe("verified");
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
      expect(entry.programEvidence?.canonicalStatus).toBe("verified");
      expect(entry.programEvidence?.reconstructedStatus).toBe("verified");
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
      expect(entry.programEvidence?.canonicalStatus).toBe("verified");
      expect(entry.programEvidence?.reconstructedStatus).toBe("verified");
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
      expect(entry.programEvidence?.canonicalStatus).toBe("verified");
      expect(entry.programEvidence?.reconstructedStatus).toBe("verified");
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
      expect(entry.programEvidence?.canonicalStatus).toBe("verified");
      expect(entry.programEvidence?.reconstructedStatus).toBe("verified");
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
      expect(entry.programEvidence?.canonicalStatus).toBe("verified");
      expect(entry.programEvidence?.reconstructedStatus).toBe("verified");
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
      expect(entry.programEvidence?.canonicalStatus).toBe("verified");
      expect(entry.programEvidence?.reconstructedStatus).toBe("verified");
      expect(entry.programCanonicalExact).toBe(true);
      expect(entry.reconstructionOracle).toBe(true);
    }

    expect(report.summary.sequenceSplitCanonicalExactRate).toBe(1);
    expect(report.summary.status).toBe("pass");
  });

  it("recovers indirect-call canonical forms and refuse decisions", async () => {
    const report = await runBenchmark({
      count: 5,
      seed: 20_261_210,
      includeIndirectCall: true,
      context: proof.context,
    });
    const cases = report.cases.filter(
      (entry) => entry.kind === "indirect-call"
    );
    const accepts = cases.filter((entry) => entry.verdict === "accept");
    const refuses = cases.filter((entry) => entry.verdict === "refuse");

    expect(accepts).toHaveLength(
      INDIRECT_CALL_VARIANTS.filter((variant) => variant.verdict === "accept")
        .length
    );
    expect(refuses).toHaveLength(
      INDIRECT_CALL_VARIANTS.filter((variant) => variant.verdict === "refuse")
        .length
    );

    for (const entry of accepts) {
      expect(entry.programCanonicalForm, entry.id).toBe(
        "closed-runtime-verified"
      );
      expect(entry.programCanonicalExact, entry.id).toBe(true);
      expect(entry.reconstructionOracle, entry.id).toBe(true);
    }

    for (const entry of refuses) {
      expect(entry.refuseDecisionMatched, entry.id).toBe(true);
      expect(entry.passOutputUnchanged, entry.id).toBe(true);
      expect(entry.passDecisions, entry.id).toBeGreaterThan(0);
      expect(entry.oracle.obfuscation?.ok, entry.id).toBe(true);
    }

    expect(report.summary.indirectCallCanonicalExactRate).toBe(1);
    expect(report.summary.indirectCallRefuseDecisionRate).toBe(1);
    expect(report.summary.status).toBe("pass");
  });

  it("recovers indirect-jump canonical forms and refuse decisions", async () => {
    const report = await runBenchmark({
      count: 5,
      seed: 20_261_210,
      includeIndirectJump: true,
      context: proof.context,
    });
    const cases = report.cases.filter(
      (entry) => entry.kind === "indirect-jump"
    );
    const accepts = cases.filter((entry) => entry.verdict === "accept");
    const refuses = cases.filter((entry) => entry.verdict === "refuse");

    expect(accepts).toHaveLength(
      INDIRECT_JUMP_VARIANTS.filter((variant) => variant.verdict === "accept")
        .length
    );
    expect(refuses).toHaveLength(
      INDIRECT_JUMP_VARIANTS.filter((variant) => variant.verdict === "refuse")
        .length
    );

    for (const entry of accepts) {
      expect(entry.programCanonicalForm, entry.id).toBe(
        "closed-runtime-verified"
      );
      expect(entry.programCanonicalExact, entry.id).toBe(true);
      expect(entry.reconstructionOracle, entry.id).toBe(true);
    }

    for (const entry of refuses) {
      expect(entry.refuseDecisionMatched, entry.id).toBe(true);
      expect(entry.passOutputUnchanged, entry.id).toBe(true);
      expect(entry.passDecisions, entry.id).toBeGreaterThan(0);
      expect(entry.oracle.obfuscation?.ok, entry.id).toBe(true);
    }

    expect(report.summary.indirectJumpCanonicalExactRate).toBe(1);
    expect(report.summary.indirectJumpRefuseDecisionRate).toBe(1);
    expect(report.summary.status).toBe("pass");
  });

  it("computes a bounded Wilson interval", () => {
    const interval = wilsonInterval(10, 10);

    expect(interval.low).toBeLessThan(1);
    expect(interval.high).toBe(1);
    expect(interval.centre).toBeGreaterThan(0.8);
  });
});
