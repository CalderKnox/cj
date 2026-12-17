import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runBenchmark, wilsonInterval } from "./reconstruction/benchmark.js";
import {
  CaseModuleError,
  createCaseRegistry,
} from "./reconstruction/cases/contract.js";
import {
  checkCertificate,
  createProofContext,
  reconstructExpression,
} from "./reconstruction/certificate.js";
import {
  parseCoreExpression,
  proveExpressionEquivalence,
} from "./reconstruction/expression-core.js";
import { generateCorpus } from "./reconstruction/generator.js";
import { compareOracles, withEnvironment } from "./reconstruction/oracle.js";
import { parseArgs as parseRealArgs } from "./reconstruction/real-cli.js";
import {
  loadRealCorpus,
  measureRealBundle,
  runRealBenchmark,
  summarizeRealResults,
} from "./reconstruction/real-corpus.js";
import type {
  RealBundleResult,
  RealCorpusEntry,
} from "./reconstruction/real-corpus.js";
import { sha256, stableStringify } from "./vv/harness/stable.js";
import { createAnalyzer } from "./vv/harness/static-analysis.js";
import { createTransformCache } from "./vv/harness/transform.js";
import type { DeobfuscateAsync } from "./vv/run.js";
import type { StageContext, TestCase } from "./vv/stages/helpers.js";
import { hasEmptyGuarantees } from "./vv/validate/clean.js";
import { checkDifferential } from "./vv/validate/engine.js";
import type { EngineProbeReport } from "./vv/validate/engine.js";
import { runtimeMonitorLane } from "./vv/validate/runtime-monitor.js";
import { staticAnalysisLane } from "./vv/validate/static-analysis.js";
import { statisticalLane } from "./vv/validate/statistical.js";

let proof: Awaited<ReturnType<typeof createProofContext>>;

beforeAll(async () => {
  proof = await createProofContext("cj-wave6");
});

afterAll(async () => {
  await proof.dispose();
});

function expectCaseError(run: () => void, code: string) {
  let caught: unknown;

  try {
    run();
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(CaseModuleError);

  if (!(caught instanceof CaseModuleError)) {
    throw new Error("expected CaseModuleError");
  }

  expect(caught.code).toBe(code);
}

describe("wave6 oracle soundness", () => {
  it("wraps expressions even when the environment is empty", () => {
    expect(withEnvironment("1 + 2", { wrap: true })).toBe("(1 + 2);");
    expect(withEnvironment("1 + 2", { wrap: true, env: {} })).toBe("(1 + 2);");
  });

  it("rejects malformed environment identifiers", () => {
    expect(() =>
      withEnvironment("a", { wrap: true, env: { "1bad": 1 } })
    ).toThrow(/invalid environment identifier/);
  });

  it("treats QuickJS infrastructure failures as oracle errors, not matches", async () => {
    const result = await compareOracles("1", "1", {
      kind: "program",
      maxStringLength: -1,
    });

    expect(result.quickjs.status).toBe("error");
    expect(result.ok).toBe(false);
  });

  it("refuses truncated node oracle observations", async () => {
    const code = "var a=[];for(var i=0;i<2000;i++)a.push(i);a";
    const result = await compareOracles(code, code, {
      kind: "program",
      timeoutMs: 2000,
    });

    expect(result.node.status).toBe("truncated");
    expect(result.ok).toBe(false);
  });

  it("accepts equivalent expressions without an explicit environment", async () => {
    const result = await compareOracles("1 + 2", "3", {
      kind: "expression",
    });

    expect(result.ok).toBe(true);
  });
});

describe("wave6 certificate bounds", () => {
  it("rejects non-positive proof bounds", async () => {
    await expect(
      proveExpressionEquivalence(
        proof.context,
        parseCoreExpression("a + 1"),
        parseCoreExpression("a + 2"),
        { bound: -1 }
      )
    ).rejects.toThrow(/positive integer/);

    await expect(
      reconstructExpression("a + 0", { context: proof.context, bound: 0 })
    ).rejects.toThrow(/positive integer/);
  });

  it("rejects certificates with invalid bounds", async () => {
    const result = await reconstructExpression("a + 0", {
      context: proof.context,
    });
    const certificate = result.certificates[0];

    expect(certificate).toBeDefined();

    if (!certificate) {
      throw new Error("expected certificate");
    }

    const forged = structuredClone(certificate);
    forged.assumptions.bound = -1;

    await expect(
      checkCertificate(forged, { context: proof.context })
    ).resolves.toEqual({ ok: false, reason: "invalid-bound" });

    const valid = structuredClone(certificate);

    await expect(
      checkCertificate(valid, { context: proof.context, bound: -1 })
    ).resolves.toEqual({ ok: false, reason: "invalid-bound" });
  });
});

describe("wave6 benchmark options and hashes", () => {
  it("rejects malformed benchmark options", async () => {
    await expect(
      runBenchmark({ context: proof.context, count: 0 })
    ).rejects.toThrow(/count/);
    await expect(
      runBenchmark({ context: proof.context, seed: 1.5 })
    ).rejects.toThrow(/seed/);
    await expect(
      runBenchmark({ context: proof.context, bound: 0 })
    ).rejects.toThrow(/bound/);
    await expect(
      runBenchmark({
        context: proof.context,
        thresholds: { canonicalExactRate: Number.NaN },
      })
    ).rejects.toThrow(/threshold/);
  });

  it("binds the expression corpus hash compatibly", async () => {
    const report = await runBenchmark({
      count: 2,
      seed: 3,
      context: proof.context,
    });
    const corpus = generateCorpus({ count: 2, seed: 3 });

    expect(report.corpusHash).toBe(corpus.corpusHash);
    expect(report.summary.status).toBe("pass");
  });

  it("guards Wilson intervals against invalid totals", () => {
    expect(wilsonInterval(5, 2)).toEqual({
      low: 0,
      high: 1,
      centre: 0,
    });
  });
});

describe("wave6 case provenance binding", () => {
  const variant = {
    name: "accept-shape",
    verdict: "accept" as const,
    reason: null,
    check: "check",
    code: null,
  };

  function makeCase(
    overrides: {
      provenance?: {
        originalHash: string;
        obfuscatedHash: string;
        configHash: string;
      };
      verdict?: string;
    } = {}
  ) {
    const config = { kind: "synthetic", seed: 1, index: 0 };
    const original = "1 + 1";
    const obfuscated = "2";
    const testCase = {
      id: "synthetic-accept-shape-1-0",
      kind: "synthetic",
      variant: "accept-shape",
      verdict: "accept",
      original,
      obfuscated,
      config,
      provenance: {
        originalHash: sha256(original),
        obfuscatedHash: sha256(obfuscated),
        configHash: sha256(stableStringify(config)),
      },
      ...overrides,
    };

    return {
      id: "synthetic",
      kind: "synthetic",
      resolver: "resolveSynthetic",
      variants: [variant],
      generate: () => testCase,
    };
  }

  it("accepts matching provenance and variant metadata", () => {
    const registry = createCaseRegistry([makeCase()]);

    expect(registry.generateCases("synthetic", { seed: 1 })).toHaveLength(1);
  });

  it("rejects provenance hashes that do not match the case content", () => {
    expectCaseError(
      () =>
        createCaseRegistry([
          makeCase({
            provenance: {
              originalHash: "0".repeat(64),
              obfuscatedHash: sha256("2"),
              configHash: sha256(
                stableStringify({ kind: "synthetic", seed: 1, index: 0 })
              ),
            },
          }),
        ]),
      "case-module-case-provenance-mismatch"
    );
  });

  it("rejects verdicts that contradict the named variant", () => {
    expectCaseError(
      () => createCaseRegistry([makeCase({ verdict: "refuse" })]),
      "case-module-case-verdict-mismatch"
    );
  });

  it("rejects malformed generation counts", () => {
    const registry = createCaseRegistry([makeCase()]);

    expect(() =>
      registry.generateCases("synthetic", { seed: 1, count: -1 })
    ).toThrow(CaseModuleError);
  });
});

describe("wave6 real corpus integrity", () => {
  function tempRoot() {
    return mkdtempSync(path.join(os.tmpdir(), "cj-wave6-"));
  }

  function entryFor(
    file: string,
    content: string,
    overrides: Partial<RealCorpusEntry> = {}
  ) {
    return {
      id: "pkg@1.0.0",
      package: "pkg",
      version: "1.0.0",
      license: "MIT",
      licenseExpression: "MIT",
      licenseSource: "https://registry.npmjs.org/pkg",
      resolvedPath: "index.js",
      resolvedVia: "main",
      source: {
        kind: "npm-dist",
        url: "https://example.com/a.js",
        registryUrl: "https://registry.npmjs.org/pkg",
        fetchedAt: "2026-01-01T00:00:00.000Z",
      },
      file,
      sha256: sha256(content),
      bytes: Buffer.byteLength(content),
      notes: null,
      ...overrides,
    } satisfies RealCorpusEntry;
  }

  it("refuses corpus files whose content does not match the manifest", async () => {
    const root = tempRoot();

    try {
      mkdirSync(path.join(root, "corpus/real/bundles"), { recursive: true });
      writeFileSync(path.join(root, "corpus/real/bundles/a.js"), "var a = 2;");
      const entry = entryFor("bundles/a.js", "var a = 1;");

      await expect(
        measureRealBundle(root, entry, {
          execute: false,
          replays: 2,
          maxTimerHorizonMs: 1000,
          timeoutMs: 1000,
        })
      ).rejects.toThrow(/sha256 mismatch/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses corpus paths that escape corpus/real", async () => {
    const root = tempRoot();

    try {
      const entry = entryFor("../escape.js", "var a = 1;");

      await expect(
        measureRealBundle(root, entry, {
          execute: false,
          replays: 2,
          maxTimerHorizonMs: 1000,
          timeoutMs: 1000,
        })
      ).rejects.toThrow(/escapes corpus\/real/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses malformed manifests and configs", async () => {
    const root = tempRoot();

    try {
      mkdirSync(path.join(root, "corpus/real"), { recursive: true });
      writeFileSync(
        path.join(root, "corpus/real/manifest.json"),
        JSON.stringify({
          schemaVersion: 2,
          generatedAt: "2026-01-01T00:00:00.000Z",
          maxBytes: 100,
          minBytes: 1,
          entries: [],
          failures: [],
        })
      );

      expect(() => loadRealCorpus(root)).toThrow(/schemaVersion/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    await expect(
      runRealBenchmark({ execute: true, replays: 1 })
    ).rejects.toThrow(/replays >= 2/);
    await expect(runRealBenchmark({ timeoutMs: Number.NaN })).rejects.toThrow(
      /timeoutMs/
    );
  });

  it("counts only eligible bundles in per-family verification metrics", () => {
    const result = {
      id: "ineligible",
      package: "pkg",
      version: "1.0.0",
      license: "MIT",
      file: "bundles/a.js",
      sha256: "0".repeat(64),
      bytes: 1,
      classification: {
        family: "rollup",
        packaging: "unknown",
        signals: [],
        parseOk: false,
        moduleSyntax: false,
        scriptEligible: false,
      },
      static: null,
      runtime: {
        status: "verified",
        equivalence: "equivalent",
        changed: true,
        outputBytes: 1,
        reason: null,
      },
      error: null,
    } satisfies RealBundleResult;
    const metrics = summarizeRealResults([result]);

    expect(metrics.eligible).toBe(0);
    expect(metrics.verified).toBe(0);
    expect(metrics.families[0]?.verified).toBe(0);
    expect(metrics.families[0]?.recovered).toBe(0);
  });

  it("rejects unknown or malformed real-cli arguments", () => {
    expect(() => parseRealArgs(["--execut"])).toThrow(/unknown argument/);
    expect(() => parseRealArgs(["--root"])).toThrow(/requires a value/);
    expect(() => parseRealArgs(["--limit", "--execute"])).toThrow(
      /non-negative integer/
    );
    expect(() => parseRealArgs(["--replays", "0"])).toThrow(/positive integer/);
    expect(
      parseRealArgs(["--execute", "--limit", "0", "--replays", "2"])
    ).toMatchObject({ execute: true, limit: 0, replays: 2 });
  });
});

describe("wave6 validate lane hardening", () => {
  function makeMonitorCase(
    id: string,
    code: string,
    options: TestCase["options"]
  ) {
    return { id, code, options, capabilities: {} };
  }

  function monitorContext(
    cases: readonly TestCase[],
    deobfuscateAsync: DeobfuscateAsync
  ) {
    // SAFETY: runtimeMonitorLane only reads cases, transforms and deobfuscateAsync.
    return {
      cases,
      deobfuscateAsync,
      transforms: createTransformCache({ deobfuscateAsync }),
    } as StageContext & {
      deobfuscateAsync: DeobfuscateAsync;
    };
  }

  it("detects option mutation on every monitored case", async () => {
    const cases = [
      makeMonitorCase("first", "var a = 1;", {}),
      makeMonitorCase("second", "var b = 2;", { maxPasses: 2 }),
    ];
    const ctx = monitorContext(cases, async (code, options) => {
      if (code === "var b = 2;") {
        Reflect.set(options ?? {}, "maxPasses", 99);
      }

      return code;
    });
    const result = await runtimeMonitorLane.run(ctx);

    expect(result.status).toBe("fail");
    expect(result.findings).toContainEqual(
      expect.objectContaining({ code: "options-mutated", file: "second" })
    );
  });

  it("classifies option clone failures", async () => {
    const options = {};

    Object.defineProperty(options, "maxPasses", {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error("clone boom");
      },
    });
    // SAFETY: TestCase options accepts the same enumerable record shape; the
    // throwing getter is the malformed input under test.
    const testCase = makeMonitorCase(
      "clone-fail",
      "var a = 1;",
      options as TestCase["options"]
    );
    const ctx = monitorContext([testCase], async (code) => code);
    const result = await runtimeMonitorLane.run(ctx);

    expect(result.status).toBe("fail");
    expect(result.findings).toContainEqual(
      expect.objectContaining({ code: "options-clone-failed" })
    );
  });

  it("detects builtin method replacement", async () => {
    const original = Math.abs;
    const ctx = monitorContext(
      [makeMonitorCase("builtin", "var a = 1;", {})],
      async (code) => {
        Math.abs = function abs() {
          return 0;
        };

        return code;
      }
    );

    try {
      const result = await runtimeMonitorLane.run(ctx);

      expect(result.status).toBe("fail");
      expect(result.findings).toContainEqual(
        expect.objectContaining({ code: "builtin-mutation", file: "Math" })
      );
    } finally {
      Math.abs = original;
    }
  });

  it("fails static-analysis on output parse failures and transform errors", async () => {
    const analyze = createAnalyzer();

    function staticContext(deobfuscateAsync: DeobfuscateAsync) {
      // SAFETY: staticAnalysisLane only reads cases, transforms and analyze.
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- partial lane context.
      return {
        cases: [makeMonitorCase("static", "var a = 1;", {})],
        analyze,
        transforms: createTransformCache({ deobfuscateAsync }),
        // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- partial lane context.
      } as unknown as StageContext;
    }

    const parseFailure = await staticAnalysisLane.run(
      staticContext(async () => "var = ;")
    );

    expect(parseFailure.status).toBe("fail");
    expect(parseFailure.findings).toContainEqual(
      expect.objectContaining({ code: "static-analysis-output-parse-error" })
    );

    const transformFailure = await staticAnalysisLane.run(
      staticContext(async () => {
        throw new Error("transform boom");
      })
    );

    expect(transformFailure.status).toBe("fail");
    expect(transformFailure.findings).toContainEqual(
      expect.objectContaining({ code: "static-analysis-transform-error" })
    );
  });

  function statisticalContext(
    deobfuscateAsync: DeobfuscateAsync,
    statistical: {
      samples: number;
      minPassRate: number;
      repetitions: number;
    }
  ) {
    // SAFETY: statisticalLane reads only config.validate.statistical,
    // config.test.fuzz.seed, config.execute limits, cases and transforms.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- partial lane context.
    return {
      config: {
        validate: { statistical },
        test: { fuzz: { seed: 1 } },
        execute: { timeoutMs: 1000, maxDepth: 8, maxEntries: 1000 },
      },
      cases: [makeMonitorCase("corpus", "corpus-code", {})],
      transforms: createTransformCache({ deobfuscateAsync }),
    } as unknown as StageContext;
  }

  it("fails statistical stability on repeated transform errors", async () => {
    const result = await statisticalLane.run(
      statisticalContext(
        async (code) => {
          if (code === "corpus-code") {
            throw new Error("repeat boom");
          }

          return code;
        },
        { samples: 2, minPassRate: 0.3, repetitions: 2 }
      )
    );

    expect(result.status).toBe("fail");
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        code: "statistical-repeat-error",
        file: "corpus",
      })
    );
  });

  it("fails statistical lane on insufficient repetitions or samples", async () => {
    const oneRepetition = await statisticalLane.run(
      statisticalContext(async (code) => code, {
        samples: 2,
        minPassRate: 0.3,
        repetitions: 1,
      })
    );

    expect(oneRepetition.status).toBe("fail");
    expect(oneRepetition.findings).toContainEqual(
      expect.objectContaining({ code: "statistical-insufficient-repetitions" })
    );

    const zeroSamples = await statisticalLane.run(
      statisticalContext(async (code) => code, {
        samples: 0,
        minPassRate: 0,
        repetitions: 2,
      })
    );

    expect(zeroSamples.status).toBe("fail");
    expect(zeroSamples.findings).toContainEqual(
      expect.objectContaining({ code: "statistical-insufficient-samples" })
    );
  });

  it("passes statistical lane for deterministic identity transforms", async () => {
    const result = await statisticalLane.run(
      statisticalContext(async (code) => code, {
        samples: 2,
        minPassRate: 0.3,
        repetitions: 2,
      })
    );

    expect(result.status).toBe("pass");
  });

  function probeResult(id: string, category: string, actual: string) {
    return {
      id,
      category,
      description: "",
      status: "pass" as const,
      expected: "",
      actual,
      valuesHash: "",
      reason: null,
      durationMs: 0,
      truncated: false,
      timedOut: false,
      asyncError: null,
    };
  }

  function probeReport(results: ReturnType<typeof probeResult>[]) {
    return {
      runtime: "quickjs",
      configHash: "cfg",
      environmentHash: "env",
      probeSetHash: "set",
      total: results.length,
      passed: results.length,
      failed: 0,
      status: "pass",
      durationMs: 0,
      groups: {},
      results,
      digest: JSON.stringify(results),
    } satisfies EngineProbeReport;
  }

  it("fails engine differential when shared probes are missing", () => {
    const findings: Parameters<typeof checkDifferential>[1] = [];
    const checks: Parameters<typeof checkDifferential>[2] = [];
    const status = checkDifferential(
      {
        quickjs: probeReport([
          probeResult("a", "shared", "1"),
          probeResult("b", "shared", "2"),
        ]),
        vm: probeReport([probeResult("a", "shared", "1")]),
      },
      findings,
      checks
    );

    expect(status).toBe("fail");
    expect(findings).toContainEqual(
      expect.objectContaining({ code: "engine-runtime-divergence" })
    );
  });

  it("fails engine differential on shared probe ordering divergence", () => {
    const findings: Parameters<typeof checkDifferential>[1] = [];
    const checks: Parameters<typeof checkDifferential>[2] = [];
    const status = checkDifferential(
      {
        quickjs: probeReport([
          probeResult("a", "shared", "1"),
          probeResult("b", "shared", "2"),
        ]),
        vm: probeReport([
          probeResult("b", "shared", "2"),
          probeResult("a", "shared", "1"),
        ]),
      },
      findings,
      checks
    );

    expect(status).toBe("fail");
    expect(findings).toContainEqual(
      expect.objectContaining({ code: "engine-runtime-divergence" })
    );
  });

  it("ignores isolation-only probe divergence across runtimes", () => {
    const findings: Parameters<typeof checkDifferential>[1] = [];
    const checks: Parameters<typeof checkDifferential>[2] = [];
    const status = checkDifferential(
      {
        quickjs: probeReport([
          probeResult("a", "shared", "1"),
          probeResult("isolation", "isolation", "x"),
        ]),
        vm: probeReport([
          probeResult("a", "shared", "1"),
          probeResult("isolation", "isolation", "y"),
        ]),
      },
      findings,
      checks
    );

    expect(status).toBe("pass");
    expect(findings).toEqual([]);
  });

  it("requires reverted clean results to carry empty guarantees", () => {
    expect(hasEmptyGuarantees({ guarantees: [] })).toBe(true);
    expect(hasEmptyGuarantees({ guarantees: ["unsafe"] })).toBe(false);
    expect(hasEmptyGuarantees({})).toBe(false);
  });
});
