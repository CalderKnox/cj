import * as t from "@babel/types";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runBenchmark } from "./reconstruction/benchmark.js";
import { generateAsyncAwaitCase } from "./reconstruction/cases/async.js";
import { generateBrowserifyCase } from "./reconstruction/cases/browserify.js";
import { generateClassCase } from "./reconstruction/cases/class.js";
import { generateEs6SyntaxCase } from "./reconstruction/cases/es6.js";
import {
  generateModuleCases,
  generateRegisteredCase,
} from "./reconstruction/cases/index.js";
import { generateTypeScriptHelperCase } from "./reconstruction/cases/typescript.js";
import { generateWebpackCase } from "./reconstruction/cases/webpack.js";
import {
  checkCertificate,
  createProofContext,
  reconstructExpression,
} from "./reconstruction/certificate.js";
import {
  checkCoreExpression,
  evaluateExpression,
  normalizeExpression,
  numberNode,
  parseCoreExpression,
  toSource,
} from "./reconstruction/expression-core.js";
import {
  generateAliasTableCase,
  generateCase,
  generateCffCase,
  generateCorpus,
  generateIndirectCallCase,
  generateNativeSourceCase,
} from "./reconstruction/generator.js";
import { compareOracles, runQuickJSOracle } from "./reconstruction/oracle.js";
import { sha256, stableStringify } from "./vv/harness/stable.js";

let proof: Awaited<ReturnType<typeof createProofContext>>;

beforeAll(async () => {
  proof = await createProofContext("cj-wave8-reconstruction-oracle");
});

afterAll(async () => {
  await proof?.dispose();
});

describe("wave8 oracle failure classification", () => {
  it("includes QuickJS timedOut, droppedLogs and asyncError fields", async () => {
    const result = await runQuickJSOracle("while (true) {}", {
      timeoutMs: 20,
    });

    expect(result.timedOut).toBe(true);
    expect(result.droppedLogs).toBe(0);
    expect(result.asyncError).toBeNull();
  });

  it("does not match two timed-out QuickJS observations", async () => {
    const result = await compareOracles("while (true) {}", "while (true) {}", {
      kind: "program",
      timeoutMs: 20,
    });

    expect(result.quickjs.status).toBe("timeout");
    expect(result.ok).toBe(false);
  });

  it("rejects malformed expressions even when both sides fail identically", async () => {
    const result = await compareOracles("a +", "a +", {
      kind: "expression",
      env: {},
    });

    expect(result.reference.status).toBe("mismatch");
    expect(result.ok).toBe(false);
  });

  it("rejects expression evaluation errors instead of treating them as matches", async () => {
    const result = await compareOracles("missing", "missing", {
      kind: "expression",
      env: {},
    });

    expect(result.reference.status).toBe("mismatch");
    expect(result.ok).toBe(false);
  });
});

describe("wave8 expression-core allowlist", () => {
  it("rejects BigInt and unknown nodes", () => {
    expect(checkCoreExpression(t.bigIntLiteral(1n)).ok).toBe(false);
    expect(
      checkCoreExpression(t.callExpression(t.identifier("f"), [])).ok
    ).toBe(false);
    expect(() => normalizeExpression(t.bigIntLiteral(1n))).toThrow(
      /forbidden node BigIntLiteral/
    );
    expect(() => toSource(t.bigIntLiteral(1n))).toThrow(
      /forbidden node BigIntLiteral/
    );
    expect(() => parseCoreExpression("1n")).toThrow(
      /forbidden node BigIntLiteral/
    );
  });

  it("requires finite safe-integer literals", () => {
    expect(checkCoreExpression(t.numericLiteral(1e300)).ok).toBe(false);
    expect(
      checkCoreExpression(t.numericLiteral(Number.MAX_SAFE_INTEGER + 1)).ok
    ).toBe(false);
    expect(() => parseCoreExpression("9007199254740992")).toThrow(
      /safe integer/
    );
    expect(() => evaluateExpression(t.numericLiteral(1e300), {})).toThrow(
      /finite safe integer/
    );
    expect(() => numberNode(Number.POSITIVE_INFINITY)).toThrow(
      /finite safe integer/
    );
    expect(() => numberNode(Number.MAX_SAFE_INTEGER + 1)).toThrow(
      /finite safe integer/
    );
  });

  it("does not fold numeric overflow into an unsafe literal", async () => {
    const result = await reconstructExpression("9007199254740991 + 1", {
      context: proof.context,
    });

    expect(result.code).not.toContain("Infinity");
    expect(result.certificates).toHaveLength(0);
  });
});

describe("wave8 certificate validation", () => {
  async function validCertificate() {
    const result = await reconstructExpression("a + 0", {
      context: proof.context,
    });
    const certificate = result.certificates[0];

    if (!certificate) {
      throw new Error("expected a certificate");
    }

    return certificate;
  }

  it("rejects unknown rules", async () => {
    const certificate = structuredClone(await validCertificate());

    certificate.rule = "forged";

    await expect(
      checkCertificate(certificate, { context: proof.context })
    ).resolves.toEqual({ ok: false, reason: "invalid-rule" });
  });

  it("rejects mismatched assumptions", async () => {
    const wrongEnvironment = structuredClone(await validCertificate());

    wrongEnvironment.assumptions.environment = "global";

    await expect(
      checkCertificate(wrongEnvironment, { context: proof.context })
    ).resolves.toEqual({ ok: false, reason: "invalid-assumptions" });

    const wrongPurity = structuredClone(await validCertificate());

    wrongPurity.assumptions.purity = "calls-allowed";

    await expect(
      checkCertificate(wrongPurity, { context: proof.context })
    ).resolves.toEqual({ ok: false, reason: "invalid-assumptions" });
  });

  it("recomputes evidence metadata", async () => {
    const wrongSort = structuredClone(await validCertificate());

    wrongSort.evidence.sort =
      wrongSort.evidence.sort === "int" ? "bool" : "int";

    await expect(
      checkCertificate(wrongSort, { context: proof.context })
    ).resolves.toEqual({ ok: false, reason: "invalid-evidence" });

    const wrongVariables = structuredClone(await validCertificate());

    wrongVariables.evidence.variables = [];

    await expect(
      checkCertificate(wrongVariables, { context: proof.context })
    ).resolves.toEqual({ ok: false, reason: "invalid-evidence" });

    const wrongSolver = structuredClone(await validCertificate());

    wrongSolver.evidence.solver = "other";

    await expect(
      checkCertificate(wrongSolver, { context: proof.context })
    ).resolves.toEqual({ ok: false, reason: "invalid-evidence" });
  });

  it("requires safe bounds and treats the verifier bound as an upper limit", async () => {
    const unsafe = structuredClone(await validCertificate());

    unsafe.assumptions.bound = 1e300;

    await expect(
      checkCertificate(unsafe, { context: proof.context })
    ).resolves.toEqual({ ok: false, reason: "invalid-bound" });

    const tooLarge = structuredClone(await validCertificate());

    await expect(
      checkCertificate(tooLarge, { context: proof.context, bound: 1024 })
    ).resolves.toEqual({ ok: false, reason: "invalid-bound" });

    await expect(
      checkCertificate(await validCertificate(), {
        context: proof.context,
        bound: 1e300,
      })
    ).resolves.toEqual({ ok: false, reason: "invalid-bound" });
  });

  it("wraps malformed normalization and parse errors into invalid-certificate", async () => {
    const malformedNormalized = structuredClone(await validCertificate());

    Reflect.set(malformedNormalized.before, "normalized", null);

    await expect(
      checkCertificate(malformedNormalized, { context: proof.context })
    ).resolves.toEqual({ ok: false, reason: "invalid-certificate" });

    const malformedSource = structuredClone(await validCertificate());

    malformedSource.before.source = "1n";

    await expect(
      checkCertificate(malformedSource, { context: proof.context })
    ).resolves.toEqual({ ok: false, reason: "invalid-certificate" });
  });
});

describe("wave8 direct generator bounds", () => {
  const seedFirstGenerators = [
    generateTypeScriptHelperCase,
    generateBrowserifyCase,
    generateAsyncAwaitCase,
    generateClassCase,
    generateEs6SyntaxCase,
    generateWebpackCase,
  ] as const;
  const seedFirstCaseGenerators = [
    generateCase,
    generateCffCase,
    generateNativeSourceCase,
    generateAliasTableCase,
    generateIndirectCallCase,
  ] as const;

  it("rejects unsafe seeds and indexes in case module generators", () => {
    for (const generate of seedFirstGenerators) {
      expect(() => generate({ seed: Number.NaN, index: 0 })).toThrow(/seed/);
      expect(() =>
        generate({ seed: Number.MAX_SAFE_INTEGER + 1, index: 0 })
      ).toThrow(/seed/);
      expect(() => generate({ seed: 1, index: -1 })).toThrow(/index/);
      expect(() => generate({ seed: 1, index: 1.5 })).toThrow(/index/);
    }
  });

  it("rejects unsafe seeds and indexes in generator exports", () => {
    for (const generate of seedFirstCaseGenerators) {
      expect(() =>
        generate({ seed: Number.POSITIVE_INFINITY, index: 0 })
      ).toThrow(/seed/);
      expect(() => generate({ seed: 1, index: -1 })).toThrow(/index/);
    }

    expect(() => generateCorpus({ count: 1e300, seed: 1 })).toThrow(/count/);
    expect(() => generateCorpus({ count: 1, seed: Number.NaN })).toThrow(
      /seed/
    );
  });

  it("validates registry entry points and serializes safe TypeScript seeds", () => {
    expect(() =>
      generateRegisteredCase("typescript-helpers", {
        seed: Number.MAX_SAFE_INTEGER + 1,
      })
    ).toThrow(/seed/);
    expect(() =>
      generateModuleCases("webpack", { seed: 1, count: 1e300 })
    ).toThrow(/count/);

    const generated = generateTypeScriptHelperCase({
      seed: 9_007_199_254_740_991,
      index: 0,
    });

    expect(generated.original).toContain("9007199254740991");
  });
});

describe("wave8 benchmark hardening", { timeout: 60_000 }, () => {
  it("rejects unsafe counts, seeds, bounds, unknown thresholds and zero thresholds", async () => {
    await expect(
      runBenchmark({
        context: proof.context,
        count: Number.MAX_SAFE_INTEGER + 1,
      })
    ).rejects.toThrow(/count/);
    await expect(
      runBenchmark({ context: proof.context, count: 1e300 })
    ).rejects.toThrow(/count/);
    await expect(
      runBenchmark({
        context: proof.context,
        seed: Number.MAX_SAFE_INTEGER + 1,
      })
    ).rejects.toThrow(/seed/);
    await expect(
      runBenchmark({
        context: proof.context,
        bound: Number.MAX_SAFE_INTEGER + 1,
      })
    ).rejects.toThrow(/bound/);
    await expect(
      runBenchmark({
        context: proof.context,
        thresholds: { unknownThreshold: 0.5 },
      })
    ).rejects.toThrow(/threshold/);
    await expect(
      runBenchmark({
        context: proof.context,
        thresholds: { canonicalExactRate: 0 },
      })
    ).rejects.toThrow(/threshold/);
  });

  it("binds provenance, certificate chains and original-canonical oracles", async () => {
    const report = await runBenchmark({
      count: 2,
      seed: 7,
      context: proof.context,
    });

    for (const entry of report.cases) {
      expect(entry.provenance.originalHash).toBe(sha256(entry.original));
      expect(entry.provenance.obfuscatedHash).toBe(sha256(entry.obfuscated));
      expect(entry.provenance.configHash).toMatch(/^[a-f0-9]{64}$/);
      expect(entry.certificateChainValid).toBe(true);
      expect(entry.oracle.originalCanonical?.ok).toBe(true);
      expect(entry.oracle.obfuscatedReconstructed?.ok).toBe(true);
    }

    expect(report.corpusHash).toBe(
      sha256(
        stableStringify(
          report.cases.map((entry) => ({
            id: entry.id,
            originalHash: entry.provenance.originalHash,
            obfuscatedHash: entry.provenance.obfuscatedHash,
            configHash: entry.provenance.configHash,
          }))
        )
      )
    );
    expect(report.summary.oracleApplicableCases).toBe(report.cases.length);
  });

  it("marks indirect refuse reconstruction oracle as not applicable", async () => {
    const report = await runBenchmark({
      count: 1,
      seed: 7,
      includeIndirectCall: true,
      context: proof.context,
    });
    const refuses = report.cases.filter(
      (entry) => entry.kind === "indirect-call" && entry.verdict === "refuse"
    );
    const applicable = report.cases.filter((entry) => {
      const obfuscation = entry.oracleApplicable?.obfuscation !== false;
      const reconstruction = entry.oracleApplicable?.reconstruction !== false;

      if (!obfuscation && !reconstruction) {
        return false;
      }

      return (
        (!obfuscation || typeof entry.obfuscationOracle === "boolean") &&
        (!reconstruction || typeof entry.reconstructionOracle === "boolean")
      );
    });

    expect(refuses.length).toBeGreaterThan(0);

    for (const entry of refuses) {
      expect(entry.reconstructionOracle).toBeNull();
      expect(entry.oracle.reconstruction).toBeNull();
      expect(entry.oracleApplicable?.reconstruction).toBe(false);
    }

    expect(report.summary.oracleApplicableCases).toBe(applicable.length);
  });

  it("marks capability oracle fields as not applicable instead of true", async () => {
    const report = await runBenchmark({
      count: 1,
      seed: 7,
      includeClass: true,
      context: proof.context,
    });
    const capabilityCases = report.cases.filter((entry) => entry.capability);

    expect(capabilityCases.length).toBeGreaterThan(0);

    for (const entry of capabilityCases) {
      expect(entry.obfuscationOracle).toBeNull();
      expect(entry.reconstructionOracle).toBeNull();
      expect(entry.oracle.obfuscation).toBeNull();
      expect(entry.oracle.reconstruction).toBeNull();
      expect(entry.oracleApplicable?.obfuscation).toBe(false);
      expect(entry.oracleApplicable?.reconstruction).toBe(false);
    }

    expect(report.summary.oracleApplicableCases).toBe(
      report.cases.length - capabilityCases.length
    );
  });
});
