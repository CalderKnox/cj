import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { deobfuscateAsync } from "cj";
import { afterAll, describe, expect, it } from "vitest";

import { collectDeadCodeFindings } from "./vv/checks/dead-code.js";
import { parseVvArgs, runVvCli } from "./vv/cli.js";
import type { VvConfig, WaiverConfig } from "./vv/config.js";
import type { CorpusCase } from "./vv/corpus/index.js";
import type { StageArtifact } from "./vv/evidence.js";
import type { VvEnvironment } from "./vv/harness/environment.js";
import {
  collectEnvironment,
  collectWorktree,
} from "./vv/harness/environment.js";
import {
  describeValue,
  hashJson,
  stableStringify,
} from "./vv/harness/stable.js";
import { parseCode } from "./vv/harness/static-analysis.js";
import type { TestRunner } from "./vv/harness/test-runner.js";
import type {
  runConfirm,
  runDetect,
  runEvaluate,
  runTest,
  runVerify,
} from "./vv/index.js";
import {
  CHECK_LANES,
  DEFAULT_CONFIG,
  STAGE_ORDER,
  TEST_LANES,
  VALIDATE_LANES,
  buildManifest,
  computeChain,
  computePayloadHash,
  createAnalyzer,
  createContext,
  createEvidenceWriter,
  createTransformCache,
  execute,
  genesisHash,
  hashCorpus,
  loadConfig,
  loadCorpus,
  mergeConfig,
  runAccept,
  runLane,
  runLaneSet,
  runStage,
  runStages,
  validateConfig,
} from "./vv/index.js";
import type { VvContext } from "./vv/run.js";
import type { StageName } from "./vv/stage-order.js";
import type { CheckRecord } from "./vv/stages/helpers.js";

const NOW = new Date("2026-01-01T00:00:00.000Z");

const ENVIRONMENT: VvEnvironment = collectEnvironment({ cwd: process.cwd() });
const TEST_FILES_BASELINE = path.join(
  process.cwd(),
  "packages",
  "verification",
  "src",
  "vv",
  "baselines",
  "test-files.json"
);

const FOLD_HEX_CASE: CorpusCase = {
  id: "fold/hex",
  kind: "semantic",
  code: "(function () { return 0x10 * 2; })();",
  options: {},
  capabilities: {},
  expected: { value: "32" },
};

const DECLARATION_MERGE_CASE: CorpusCase = {
  id: "declaration/merge",
  kind: "semantic",
  code: "(function () { var a; a = 1; return a; })();",
  options: {},
  capabilities: {},
};

const DIRECTIVE_PARENTHESIZED_CASE: CorpusCase = {
  id: "directive/parenthesized",
  kind: "semantic",
  code: '(function () { ("use strict"); return typeof this; })();',
  options: {},
  capabilities: {},
};

const DECODE_STRINGS_CASE: CorpusCase = {
  id: "decode-strings/intended-divergence",
  kind: "semantic",
  code: '(function () { return "aGVsbG8="; })();',
  options: { decodeStrings: true },
  capabilities: {
    differential: false,
    differentialReason: "heuristic-decode-intentionally-rewrites-literals",
  },
  expected: { value: '"hello"' },
};

const CASES: CorpusCase[] = [
  FOLD_HEX_CASE,
  DECLARATION_MERGE_CASE,
  DIRECTIVE_PARENTHESIZED_CASE,
  DECODE_STRINGS_CASE,
];

/** 验收 happy-path 语料：不含显式声明的差分跳过。 */
const ACCEPTANCE_CASES: CorpusCase[] = CASES.filter(
  (entry) => entry.capabilities?.differential !== false
);

const tempDirs: string[] = [];

function deadCodeFindings(code: string, filename = "fixture.ts") {
  const parsed = parseCode(code, { sourceType: "module", filename });

  expect(parsed.ok).toBe(true);

  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }

  return collectDeadCodeFindings(parsed.ast, filename);
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("dead-code TypeScript bindings", () => {
  it("counts type imports, type aliases and interface references as live", () => {
    const findings = deadCodeFindings(`
      import type { JsonObject } from "@cj/engine/hash.js";
      export interface Payload extends JsonObject { value: LocalValue }
      interface LocalValue { ok: boolean }
      export type Result = LocalValue;
      export const value: LocalValue = { ok: true };
    `);

    expect(findings).toEqual([]);
  });

  it("still reports a genuinely unused type-only import", () => {
    const findings = deadCodeFindings(`
      import type { JsonObject } from "@cj/engine/hash.js";
      export const value = 1;
    `);

    expect(findings).toMatchObject([
      {
        severity: "error",
        code: "unused-import",
        message: "未使用的 import: JsonObject",
      },
    ]);
  });
});

function makeTempDir(prefix = "cj-vv-unit-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);

  return dir;
}

/** 每个阶段实际返回的产物形状，由阶段函数自身推导。 */
interface StageOutputs {
  detect: typeof runDetect;
  test: typeof runTest;
  verify: typeof runVerify;
  evaluate: typeof runEvaluate;
  confirm: typeof runConfirm;
  accept: typeof runAccept;
}

type VvStageResults = {
  [S in keyof StageOutputs]: StageArtifact &
    Awaited<ReturnType<StageOutputs[S]>>;
};

/** 测试用上下文：craftedContext 写入了全部五个上游阶段。 */
interface CraftedContext extends VvContext {
  artifacts: Record<
    "detect" | "test" | "verify" | "evaluate" | "confirm",
    StageArtifact
  >;
}

/** `runWorkflow` 的输入。 */
interface WorkflowOptions {
  cases?: CorpusCase[];
  config?: VvConfig;
  deobfuscate?: typeof deobfuscateAsync;
  testRunner?: TestRunner;
  stages?: readonly StageName[];
  cwd?: string;
  environment?: VvEnvironment;
  updateBaseline?: boolean;
}

/** 读取 case 内嵌 check 容器的最小形状。 */
interface CheckContainer {
  readonly cases?: readonly { readonly checks?: readonly CheckRecord[] }[];
}

function makeConfig(overrides = {}) {
  const base = mergeConfig(DEFAULT_CONFIG, {
    strict: true,
    corpus: { includeTargetBundle: false },
    execute: { timeoutMs: 200, maxDepth: 8, maxEntries: 1000 },
    detect: {
      failOnWarnings: true,
      maxGrowthPercent: 100,
      baseline: {
        enabled: false,
        path: "packages/verification/src/vv/baselines/detection.json",
        failOnDrift: false,
      },
    },
    verify: { minDifferentialCases: 1 },
    test: {
      timeoutMs: 10_000,
      minTests: 1,
      extraArgs: [],
      lanes: ["test/acceptance"],
    },
    check: { enabled: false, lanes: [] },
    validate: { enabled: false, lanes: [] },
    evaluate: {
      thresholds: {
        minCases: 1,
        minSemanticPassRate: 1,
        minIdempotencyRate: 1,
        minDeterminismRate: 1,
        minChangedRate: 0,
        maxSizeDeltaPercent: 100,
        maxP95TransformMs: 10_000,
        minResidueReductionRate: 0,
      },
    },
    confirm: {
      replaySamples: 2,
      requireUpstream: ["detect", "test", "verify", "evaluate"],
    },
    acceptance: { allowWaivers: true, waivers: [] },
  });

  return mergeConfig(base, overrides);
}

function makeFullConfig(overrides = {}) {
  const base = makeConfig({
    check: { enabled: true, lanes: ["check/output-lint"] },
    test: {
      timeoutMs: 10_000,
      minTests: 1,
      extraArgs: [],
      lanes: ["test/acceptance"],
    },
    validate: {
      enabled: true,
      lanes: ["validate/restore", "validate/clean"],
    },
  });

  return mergeConfig(base, overrides);
}

function baselineFileResults() {
  const baseline: unknown = JSON.parse(
    fs.readFileSync(TEST_FILES_BASELINE, "utf-8")
  );
  const files =
    typeof baseline === "object" && baseline !== null
      ? Reflect.get(baseline, "files")
      : null;

  if (typeof files !== "object" || files === null || Array.isArray(files)) {
    throw new Error("invalid test-files baseline fixture");
  }

  return Object.entries(files).map(([name, tests]) => ({
    name,
    status: "pass",
    tests: typeof tests === "number" ? tests : 1,
    failed: 0,
  }));
}

function materializeBaselineTestFiles(cwd: string) {
  const baseline: unknown = JSON.parse(
    fs.readFileSync(TEST_FILES_BASELINE, "utf-8")
  );
  const files =
    typeof baseline === "object" && baseline !== null
      ? Reflect.get(baseline, "files")
      : null;

  if (typeof files !== "object" || files === null || Array.isArray(files)) {
    throw new Error("invalid test-files baseline fixture");
  }

  for (const name of Object.keys(files)) {
    const target = path.join(cwd, name);

    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "// baseline test file fixture\n", "utf-8");
  }
}

async function okRunner({ minTests = 0 } = {}) {
  return {
    status: "pass",
    summary: {
      total: 5,
      passed: 5,
      failed: 0,
      pending: 0,
      todo: 0,
      files: 1,
      minTests,
      success: true,
    },
    fileResults: baselineFileResults(),
    failedTests: [],
    command: ["fake-vitest"],
    exitCode: 0,
    timedOut: false,
    durationMs: 0.5,
    stdout: "",
    stderr: "",
    error: null,
  };
}

async function runWorkflow({
  cases = CASES,
  config = makeConfig(),
  deobfuscate = deobfuscateAsync,
  testRunner = okRunner,
  stages = STAGE_ORDER,
  cwd = process.cwd(),
  environment = ENVIRONMENT,
  updateBaseline = false,
}: WorkflowOptions = {}) {
  const dir = makeTempDir();
  const corpusHash = hashCorpus(cases);
  const configHash = hashJson(config);

  const manifest = buildManifest({
    command: "all",
    stages,
    cases,
    config,
    configHash,
    corpusHash,
    cwd,
    environment,
    now: () => NOW,
    options: {},
  });

  const writer = createEvidenceWriter({ outDir: dir, configHash, corpusHash });
  writer.writeManifest(manifest);

  const ctx = createContext({
    cases,
    config,
    configHash,
    corpusHash,
    cwd,
    deobfuscateAsync: deobfuscate,
    testRunner,
    environment,
    manifest,
    writer,
    options: { now: () => NOW, updateBaseline },
  });

  // SAFETY: runStages spreads each requested stage's return value into the
  // artifact it records; runWorkflow callers only read stages they requested.
  const results = (await runStages(ctx, stages)) as VvStageResults;

  return { ctx, results, dir, manifest, configHash, corpusHash };
}

function checksByName(result: CheckContainer, name: string) {
  return (result.cases ?? [])
    .flatMap((testCase) => testCase.checks ?? [])
    .filter((check) => check.name === name);
}

function findCheck(
  checks: readonly { status?: string }[] | undefined,
  name: string
) {
  return checks?.find((entry) => Reflect.get(entry, "name") === name);
}

describe("stable serialization and execution harness", () => {
  it("normalizes objects and mirrors JSON semantics", () => {
    expect(stableStringify({ b: 1, a: undefined, c: [undefined, 2] })).toBe(
      '{"b":1,"c":[null,2]}'
    );
    expect(describeValue({ b: 1, a: 2 })).toBe("{a:2,b:1}");
    expect(describeValue(-0)).toBe("-0");
    expect(describeValue(Number.NaN)).toBe("NaN");
    expect(describeValue(10n)).toBe("10n");
  });

  it("describes circular values without throwing", () => {
    interface CircularValue {
      name: string;
      self?: CircularValue;
    }

    const value: CircularValue = { name: "root" };
    value.self = value;

    expect(describeValue(value)).toBe('{name:"root",self:[Circular]}');
  });

  it("captures completion value, console output and timeouts", () => {
    const ok = execute(
      'console.log("hello", 1 + 1); (function () { return 42; })();'
    );

    expect(ok.ok).toBe(true);
    expect(ok.value).toBe("42");
    expect(ok.logs).toEqual(['log: "hello" 2']);

    const timeout = execute("while (true) {}", { timeoutMs: 20 });

    expect(timeout.ok).toBe(false);
    expect(timeout.timedOut).toBe(true);
  });

  it("describes cross-realm builtins instead of collapsing them to {}", () => {
    const result = execute(
      "({ d: new Date(0), m: new Map([['a', 1]]), s: new Set([2]), e: new Error('boom') })"
    );

    expect(result.ok).toBe(true);
    expect(result.value).toContain("Date(1970-01-01T00:00:00.000Z)");
    expect(result.value).toContain("Map{");
    expect(result.value).toContain("Set{2}");
    expect(result.value).toContain("Error(Error:boom)");
    expect(result.truncated).toBe(false);
  });

  it("flags truncated comparisons instead of silently comparing prefixes", () => {
    const result = execute(
      "(function () { var x = 1; for (var i = 0; i < 10; i++) x = { x: x }; return x; })();",
      { maxDepth: 3 }
    );

    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(true);
  });
});

describe("corpus loading", () => {
  it("preserves declared expected behavior and capabilities", async () => {
    const corpus = await loadCorpus({ cwd: process.cwd() });

    const testCase = corpus.cases.find(
      (entry) => entry.id === "decode-strings/base64-heuristic"
    );

    if (!testCase) {
      throw new Error("built-in corpus case missing");
    }

    expect(testCase.expected).toEqual({ value: '"hello"' });
    expect(testCase.capabilities.differential).toBe(false);
  });

  it("filters by case id and rejects unknown ids", async () => {
    const filtered = await loadCorpus({
      cwd: process.cwd(),
      includeTargetBundle: false,
      only: ["expression/arithmetic"],
    });

    expect(filtered.cases.map((entry) => entry.id)).toEqual([
      "expression/arithmetic",
    ]);

    await expect(
      loadCorpus({
        cwd: process.cwd(),
        includeTargetBundle: false,
        only: ["missing"],
      })
    ).rejects.toThrow("Unknown corpus case id");
  });

  it("loads a JSON corpus and rejects duplicate ids", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "corpus.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        cases: [
          { id: "a", code: "var a = 1;", options: {}, capabilities: {} },
          { id: "b", code: "var b = 2;" },
        ],
      })
    );

    const corpus = await loadCorpus({ file, cwd: dir });

    expect(corpus.cases).toHaveLength(2);

    fs.writeFileSync(
      file,
      JSON.stringify([
        { id: "dup", code: "1;" },
        { id: "dup", code: "2;" },
      ])
    );

    await expect(loadCorpus({ file, cwd: dir })).rejects.toThrow(
      "Duplicate corpus case id"
    );
  });

  it("hashes cases independently of input order", () => {
    expect(hashCorpus(CASES)).toBe(hashCorpus([...CASES].reverse()));
  });
});

describe("config loading", () => {
  it("validates sections before fields and reports errors in schema order", () => {
    const config = mergeConfig(DEFAULT_CONFIG, {
      reconstruction: { count: 0, typo: true },
    });

    expect(() => validateConfig(config)).toThrow(
      "Unknown config key: config.reconstruction.typo"
    );

    const invalid = mergeConfig(DEFAULT_CONFIG, {
      schemaVersion: 0,
      strict: "yes",
    });

    expect(() => validateConfig(invalid)).toThrow("strict must be a boolean");

    invalid.strict = true;

    expect(() => validateConfig(invalid)).toThrow("schemaVersion must be 1");

    invalid.schemaVersion = 1;

    expect(validateConfig(invalid)).toBe(invalid);
  });

  it("merges defaults and rejects unknown keys", () => {
    const dir = makeTempDir();
    const file = path.join(dir, "config.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ strict: false, verify: { differential: false } })
    );

    const loaded = loadConfig({ file, cwd: dir });

    expect(loaded.config.strict).toBe(false);
    expect(loaded.config.verify.differential).toBe(false);
    expect(loaded.config.detect.baseline.enabled).toBe(true);

    fs.writeFileSync(file, JSON.stringify({ strict: "yes" }));

    expect(() => loadConfig({ file, cwd: dir })).toThrow(
      "strict must be a boolean"
    );

    fs.writeFileSync(file, JSON.stringify({ unknownKey: true }));

    expect(() => loadConfig({ file, cwd: dir })).toThrow("Unknown config key");

    // The output-lint lane reads this knob; it must survive config validation.
    fs.writeFileSync(
      file,
      JSON.stringify({ check: { outputLint: { residueLimit: 3 } } })
    );

    expect(
      loadConfig({ file, cwd: dir }).config.check.outputLint?.residueLimit
    ).toBe(3);

    fs.writeFileSync(
      file,
      JSON.stringify({ check: { outputLint: { residueLimit: -1 } } })
    );

    expect(() => loadConfig({ file, cwd: dir })).toThrow(
      "config.check.outputLint.residueLimit"
    );
  });
});

describe("detection stage", () => {
  it("passes a healthy transformation", async () => {
    const { results } = await runWorkflow({ stages: ["detect"] });

    expect(results.detect.status).toBe("pass");
    expect(results.detect.summary.findings.error).toBe(0);
  });

  it("detects parse errors in output", async () => {
    const { results } = await runWorkflow({
      cases: [FOLD_HEX_CASE],
      deobfuscate: async () => "(",
      stages: ["detect"],
    });

    expect(
      results.detect.findings.some((entry) => entry.code === "parse-error")
    ).toBe(true);
    expect(results.detect.status).toBe("fail");
  });

  it("detects newly introduced eval and directive drift", async () => {
    const evalRun = await runWorkflow({
      cases: [
        {
          id: "safe",
          kind: "semantic",
          code: "var a = 1;",
          options: {},
          capabilities: {},
        },
      ],
      deobfuscate: async () => "var a = 1; eval('x');",
      stages: ["detect"],
    });

    expect(
      evalRun.results.detect.findings.some(
        (entry) => entry.code === "direct-eval-drift"
      )
    ).toBe(true);
    expect(
      evalRun.results.detect.findings.some(
        (entry) => entry.code === "risky-construct-drift"
      )
    ).toBe(true);

    const directiveRun = await runWorkflow({
      cases: [
        {
          id: "safe",
          kind: "semantic",
          code: "var a = 1;",
          options: {},
          capabilities: {},
        },
      ],
      deobfuscate: async () => '"use strict"; var a = 1;',
      stages: ["detect"],
    });

    expect(
      directiveRun.results.detect.findings.some(
        (entry) => entry.code === "directive-drift"
      )
    ).toBe(true);
  });

  it("emits a single baseline-missing finding", async () => {
    const dir = makeTempDir();

    const { results } = await runWorkflow({
      config: makeConfig({
        detect: {
          failOnWarnings: true,
          maxGrowthPercent: 100,
          baseline: {
            enabled: true,
            path: path.join(dir, "missing-baseline.json"),
            failOnDrift: false,
          },
        },
      }),
      stages: ["detect"],
    });

    const missing = results.detect.findings.filter(
      (entry) => entry.code === "baseline-missing"
    );

    expect(missing).toHaveLength(1);
    expect(missing[0]?.severity).toBe("error");
  });

  it("creates a missing baseline when updateBaseline is set", async () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");

    const { results } = await runWorkflow({
      config: makeConfig({
        detect: {
          baseline: {
            enabled: true,
            path: baselinePath,
            failOnDrift: false,
          },
        },
      }),
      updateBaseline: true,
      stages: ["detect"],
    });

    expect(fs.existsSync(baselinePath)).toBe(true);

    const missing = results.detect.findings.filter(
      (entry) => entry.code === "baseline-missing"
    );

    expect(missing).toHaveLength(1);
    expect(missing[0]?.severity).toBe("info");
  });

  it("treats prototype-named case ids as missing baseline cases", async () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    const protoCase: CorpusCase = {
      id: "__proto__",
      kind: "semantic",
      code: "var protoCase = 1;",
      options: {},
      capabilities: {},
    };
    const config = makeConfig({
      detect: {
        failOnWarnings: true,
        maxGrowthPercent: 100,
        baseline: { enabled: true, path: baselinePath, failOnDrift: false },
      },
    });

    fs.writeFileSync(
      baselinePath,
      JSON.stringify({
        schemaVersion: 1,
        configHash: hashJson(config),
        corpusHash: "unused",
        cases: {},
      })
    );

    const { results } = await runWorkflow({
      config,
      cases: [protoCase],
      stages: ["detect"],
    });

    expect(
      results.detect.findings.some(
        (entry) =>
          entry.caseId === "__proto__" && entry.code === "baseline-new-case"
      )
    ).toBe(true);
    expect(
      results.detect.findings.some(
        (entry) => entry.code === "baseline-input-drift"
      )
    ).toBe(false);
  });

  it("fails on a corrupt baseline document", async () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    fs.writeFileSync(baselinePath, "{ not json");

    const { results } = await runWorkflow({
      config: makeConfig({
        detect: {
          failOnWarnings: true,
          maxGrowthPercent: 100,
          baseline: { enabled: true, path: baselinePath, failOnDrift: false },
        },
      }),
      stages: ["detect"],
    });

    expect(results.detect.status).toBe("fail");
    expect(
      results.detect.findings.find((entry) => entry.code === "baseline-invalid")
        ?.severity
    ).toBe("error");
  });

  it("upgrades a stale baseline to a warning when failOnDrift is true", async () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    fs.writeFileSync(
      baselinePath,
      JSON.stringify({
        schemaVersion: 1,
        configHash: "generated-with-another-config",
        corpusHash: "other",
        cases: {},
      })
    );

    const { results } = await runWorkflow({
      config: makeConfig({
        detect: {
          failOnWarnings: true,
          maxGrowthPercent: 100,
          baseline: { enabled: true, path: baselinePath, failOnDrift: true },
        },
      }),
      stages: ["detect"],
    });

    expect(results.detect.status).toBe("fail");
    expect(
      results.detect.findings.find(
        (entry) => entry.code === "baseline-stale-config"
      )?.severity
    ).toBe("warn");
  });
});

describe("verification stage", () => {
  it("passes real transformations and validates declared divergence", async () => {
    const { results } = await runWorkflow({ stages: ["verify"] });

    expect(results.verify.status).toBe("pass");
    expect(results.verify.semantic.executed).toBe(3);
    expect(results.verify.semantic.mismatched).toBe(0);
    expect(results.verify.validation).toEqual({
      checked: 2,
      passed: 2,
      failed: 0,
    });
    expect(
      checksByName(results.verify, "differential").filter(
        (c) => c.status === "pass"
      )
    ).toHaveLength(3);
    expect(checksByName(results.verify, "expected-behavior")[0]?.status).toBe(
      "pass"
    );
  });

  it("fails on semantic drift", async () => {
    const { results } = await runWorkflow({
      cases: [FOLD_HEX_CASE],
      deobfuscate: async () => "(function () { return 999; })();",
      stages: ["verify"],
    });

    expect(results.verify.status).toBe("fail");
    expect(results.verify.semantic.mismatched).toBe(1);
    expect(checksByName(results.verify, "differential")[0]?.status).toBe(
      "fail"
    );
  });

  it("fails on nondeterminism", async () => {
    let call = 0;

    const { results } = await runWorkflow({
      cases: [FOLD_HEX_CASE],
      deobfuscate: async () => `(function () { return ${++call}; })();`,
      stages: ["verify"],
    });

    expect(results.verify.status).toBe("fail");
    expect(checksByName(results.verify, "deterministic")[0]?.status).toBe(
      "fail"
    );
  });

  it("fails when output is not idempotent", async () => {
    const { results } = await runWorkflow({
      config: makeConfig({
        verify: { minDifferentialCases: 1, deterministic: false },
      }),
      cases: [FOLD_HEX_CASE],
      deobfuscate: async (code) => `${code}\n// transformed`,
      stages: ["verify"],
    });

    expect(results.verify.status).toBe("fail");
    expect(checksByName(results.verify, "idempotent")[0]?.status).toBe("fail");
  });

  it("fails when differential coverage is below the threshold", async () => {
    const { results } = await runWorkflow({
      config: makeConfig({ verify: { minDifferentialCases: 2 } }),
      cases: [DECLARATION_MERGE_CASE],
      stages: ["verify"],
    });

    expect(results.verify.coverage.ok).toBe(false);
    expect(results.verify.status).toBe("fail");
  });

  it("fails when expected behavior does not match", async () => {
    const testCase = { ...DECODE_STRINGS_CASE, expected: { value: '"wrong"' } };

    const { results } = await runWorkflow({
      cases: [testCase],
      stages: ["verify"],
    });

    expect(results.verify.status).toBe("fail");
    expect(checksByName(results.verify, "expected-behavior")[0]?.status).toBe(
      "fail"
    );
  });

  it("fails differential when the comparison is truncated", async () => {
    const deepCase = {
      id: "deep/value",
      kind: "semantic",
      code: "(function () { var x = 1; for (var i = 0; i < 10; i++) x = { x: x }; return x; })();",
      options: {},
      capabilities: {},
    };

    const { results } = await runWorkflow({
      cases: [deepCase],
      config: makeConfig({
        execute: { timeoutMs: 200, maxDepth: 3, maxEntries: 1000 },
      }),
      stages: ["verify"],
    });

    const check = checksByName(results.verify, "differential")[0];

    expect(results.verify.status).toBe("fail");
    expect(results.verify.semantic.inconclusive).toBe(1);

    if (!check) {
      throw new Error("differential check missing");
    }

    expect(check.status).toBe("fail");
    expect(
      typeof check.detail === "object" &&
        check.detail !== null &&
        !Array.isArray(check.detail)
        ? Reflect.get(check.detail, "reason")
        : undefined
    ).toBe("comparison-truncated");
  });

  it("fails timed-out differential executions as inconclusive", async () => {
    const infiniteCase: CorpusCase = {
      id: "timeout/infinite",
      kind: "semantic",
      code: "while (true) {}",
      options: {},
      capabilities: {},
    };
    const { results } = await runWorkflow({
      cases: [infiniteCase],
      config: makeConfig({
        execute: { timeoutMs: 20, maxDepth: 8, maxEntries: 1000 },
      }),
      stages: ["verify"],
    });
    const check = checksByName(results.verify, "differential")[0];

    expect(results.verify.status).toBe("fail");
    expect(results.verify.semantic.executed).toBe(1);
    expect(results.verify.semantic.matched).toBe(0);
    expect(results.verify.semantic.inconclusive).toBe(1);
    expect(check?.status).toBe("fail");
    expect(
      typeof check?.detail === "object" &&
        check.detail !== null &&
        !Array.isArray(check.detail)
        ? Reflect.get(check.detail, "reason")
        : undefined
    ).toBe("comparison-timeout");
  });

  it("still passes terminating differential cases with a small timeout", async () => {
    const { results } = await runWorkflow({
      cases: [FOLD_HEX_CASE],
      config: makeConfig({
        execute: { timeoutMs: 20, maxDepth: 8, maxEntries: 1000 },
      }),
      stages: ["verify"],
    });

    expect(results.verify.status).toBe("pass");
    expect(results.verify.semantic.inconclusive).toBe(0);
    expect(results.verify.semantic.matched).toBe(1);
    expect(
      checksByName(results.verify, "differential").every(
        (entry) => entry.status === "pass"
      )
    ).toBe(true);
  });

  it("rejects expectedDivergence cases whose executions time out", async () => {
    const divergentTimeout: CorpusCase = {
      id: "timeout/expected-divergence",
      kind: "semantic",
      code: "while (true) {}",
      options: {},
      capabilities: {
        differential: false,
        differentialReason: "forced-timeout-fixture",
        expectedDivergence: true,
      },
    };
    const { results } = await runWorkflow({
      cases: [divergentTimeout],
      config: makeConfig({
        execute: { timeoutMs: 20, maxDepth: 8, maxEntries: 1000 },
      }),
      stages: ["verify"],
    });
    const check = checksByName(results.verify, "differential")[0];

    expect(results.verify.status).toBe("fail");
    expect(results.verify.semantic.matched).toBe(0);
    expect(results.verify.semantic.inconclusive).toBe(1);
    expect(check?.status).toBe("fail");
    expect(
      typeof check?.detail === "object" &&
        check.detail !== null &&
        !Array.isArray(check.detail)
        ? Reflect.get(check.detail, "reason")
        : undefined
    ).toBe("comparison-timeout");
  });
});

describe("evaluation stage", () => {
  it("computes metrics and passes relaxed thresholds", async () => {
    const { results } = await runWorkflow({ stages: ["verify", "evaluate"] });

    expect(results.evaluate.status).toBe("pass");
    expect(results.evaluate.summary.total).toBe(CASES.length);
    expect(results.evaluate.summary.features.hexLiterals?.after).toBe(0);
    expect(results.evaluate.summary.score).not.toBeNull();
    expect(results.evaluate.summary.thresholds.failed).toBe(0);
  });

  it("fails when the transformation rate is below threshold", async () => {
    const { results } = await runWorkflow({
      config: makeConfig({
        evaluate: {
          thresholds: {
            ...makeConfig().evaluate.thresholds,
            minChangedRate: 1,
          },
        },
      }),
      cases: [DECLARATION_MERGE_CASE],
      deobfuscate: async (code) => code,
      stages: ["verify", "evaluate"],
    });

    expect(results.evaluate.status).toBe("fail");
    expect(
      results.evaluate.thresholds.find((entry) => entry.id === "minChangedRate")
        ?.status
    ).toBe("fail");
  });

  it("fails skipped thresholds in strict mode", async () => {
    const { results } = await runWorkflow({ stages: ["evaluate"] });

    expect(results.evaluate.status).toBe("fail");
    expect(
      results.evaluate.thresholds.find(
        (entry) => entry.id === "minSemanticPassRate"
      )?.status
    ).toBe("skip");
  });
});

describe("test stage", () => {
  it("passes when the injected runner is green", async () => {
    const { results } = await runWorkflow({
      testRunner: okRunner,
      stages: ["test"],
    });

    expect(results.test.status).toBe("pass");
    expect(results.test.summary.total).toBe(5);
  });

  it("fails when too few tests ran", async () => {
    const emptyRunner = async () => ({
      status: "pass",
      summary: {
        total: 0,
        passed: 0,
        failed: 0,
        pending: 0,
        todo: 0,
        files: 0,
        minTests: 1,
        success: true,
      },
      failedTests: [],
    });

    const { results } = await runWorkflow({
      config: makeConfig({ test: { minTests: 1 } }),
      testRunner: emptyRunner,
      stages: ["test"],
    });

    expect(results.test.status).toBe("fail");
    expect(results.test.summary.enoughTests).toBe(false);
  });

  it("fails when the runner throws", async () => {
    const { results } = await runWorkflow({
      testRunner: async () => {
        throw new Error("runner exploded");
      },
      stages: ["test"],
    });

    expect(results.test.status).toBe("fail");
    expect(results.test.error?.code).toBe("runner-threw");
  });
});

describe("lane taxonomy", () => {
  it("registers 13 check, 12 test and 11 validate lanes with unique ids", () => {
    expect(CHECK_LANES).toHaveLength(13);
    expect(TEST_LANES).toHaveLength(12);
    expect(VALIDATE_LANES).toHaveLength(11);

    const lanes = [...CHECK_LANES, ...TEST_LANES, ...VALIDATE_LANES];

    expect(new Set(lanes.map((lane) => lane.id)).size).toBe(lanes.length);
    expect(CHECK_LANES.every((lane) => lane.category === "check")).toBe(true);
    expect(TEST_LANES.every((lane) => lane.category === "test")).toBe(true);
    expect(VALIDATE_LANES.every((lane) => lane.category === "validate")).toBe(
      true
    );
  });

  it("fails the ontology lane when the tool is missing", async () => {
    const lane = CHECK_LANES.find((entry) => entry.id === "check/ontology");

    if (!lane) {
      throw new Error("ontology lane missing");
    }

    const result = await lane.run({
      cwd: process.cwd(),
      config: makeConfig({
        check: {
          ontology: { binary: "cj-missing-ontology-tool", timeoutMs: 1000 },
        },
      }),
    });

    expect(result.status).toBe("fail");
    expect(result.findings[0]?.code).toBe("ontology-tool-missing");
  });

  it("accepts real source evidence and rejects missing or escaping paths", async () => {
    const cwd = makeTempDir("cj-ontology-source-");
    const constraintsDir = path.join(cwd, "ontology", "shapes");
    fs.mkdirSync(constraintsDir, { recursive: true });
    fs.writeFileSync(path.join(constraintsDir, "cj-shapes.ttl"), "");
    fs.writeFileSync(
      path.join(constraintsDir, "cj-invariants.sparql"),
      "ASK {\n}\n".repeat(14)
    );
    fs.writeFileSync(path.join(cwd, "present.js"), "");
    const outside = path.join(makeTempDir("cj-ontology-outside-"), "source.js");
    fs.writeFileSync(outside, "");
    fs.symlinkSync(outside, path.join(cwd, "escape.js"));

    const lane = CHECK_LANES.find((entry) => entry.id === "check/ontology");

    if (!lane) {
      throw new Error("ontology lane missing");
    }

    const binary = path.join(cwd, "ontology-stub");
    const runWithSource = async (sourceFile: string) => {
      const batch = [
        { version: "test" },
        { ok: true },
        { ok: true },
        { ok: true, issue_count: 0, issues: [] },
        { conforms: true },
        { results: [{ file: JSON.stringify(sourceFile) }] },
        ...Array.from({ length: 14 }, () => ({ result: true })),
      ]
        .map((result) => JSON.stringify({ result }))
        .join("\n");
      fs.writeFileSync(
        binary,
        `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(batch)});\n`,
        { mode: 0o755 }
      );
      return lane.run({
        cwd,
        config: makeConfig({
          check: { ontology: { binary, timeoutMs: 5000 } },
        }),
      });
    };

    const presentResult = await runWithSource("present.js");

    expect(presentResult.status).toBe("pass");

    for (const invalid of ["missing.js", "../outside.js", "escape.js"]) {
      const result = await runWithSource(invalid);

      expect(result.status).toBe("fail");
      expect(result.findings).toContainEqual(
        expect.objectContaining({ code: "ontology-source-file-invalid" })
      );
    }
  });

  it("fails the analysis lane when required files or budget are missing", async () => {
    const lane = TEST_LANES.find((entry) => entry.id === "test/analysis");

    if (!lane) {
      throw new Error("analysis lane missing");
    }

    const result = await lane.run({
      config: makeConfig(),
      cases: [],
      transforms: createTransformCache({ deobfuscateAsync }),
      analyze: createAnalyzer(),
      suiteResult: {
        fileResults: [
          {
            name: "packages/verification/src/analysis/ir.test.ts",
            status: "pass",
            tests: 4,
            failed: 0,
          },
        ],
      },
    });

    expect(result.status).toBe("fail");
    expect(
      result.findings.some(
        (finding) => finding.code === "missing-analysis-test"
      )
    ).toBe(true);
    expect(
      result.findings.some((finding) => finding.code === "analysis-test-budget")
    ).toBe(true);
  });

  it("propagates crashes and reports missing lane ids", async () => {
    const healthy = {
      id: "test/healthy",
      label: "healthy",
      category: "test",
      run: async () => ({ status: "pass", summary: { ok: true } }),
    };

    const crashing = {
      id: "test/crashing",
      label: "crashing",
      category: "test",
      run: () => {
        throw new Error("lane exploded");
      },
    };

    const run = await runLaneSet(
      [healthy, crashing],
      {},
      {
        enabled: ["test/healthy", "test/crashing", "test/missing"],
      }
    );

    expect(run.summary.passed).toBe(1);
    expect(run.summary.failed).toBe(1);
    expect(run.summary.missing).toBe(1);

    const crashingLane = run.lanes.find((lane) => lane.id === "test/crashing");

    expect(crashingLane?.status).toBe("fail");
    expect(crashingLane?.findings[0]?.code).toBe("lane-crashed");
  });

  it("uses the first registered id for selection, results and telemetry", async () => {
    for (const enabled of [null, ["test/first", "test/absent"]]) {
      let reads = 0;
      const lane = {
        get id() {
          return ++reads === 1 ? "test/first" : "test/changed";
        },
        label: "first",
        category: "test",
        run() {
          return { status: this === lane ? "pass" : "fail" };
        },
      };
      const run = await runLaneSet([lane], {}, { enabled });

      expect(reads).toBe(1);
      expect(run.missing).toEqual(enabled ? ["test/absent"] : []);
      expect(run.lanes).toMatchObject([{ id: "test/first", status: "pass" }]);
      expect(run.telemetry).toMatchObject([{ laneId: "test/first" }]);
    }
  });

  it("calls the registered method even when it has its own bind property", async () => {
    const run = () => ({ status: "fail" });
    Object.defineProperty(run, "bind", {
      value: () => () => ({ status: "pass" }),
    });
    const lane = { id: "test/method", label: "method", category: "test", run };

    await expect(runLane(lane, {})).resolves.toMatchObject({
      status: "fail",
      findings: [],
    });
  });

  it("captures selected methods before execution and leaves disabled lanes alone", async () => {
    let disabledReads = 0;
    const next = {
      id: "test/next",
      label: "next",
      category: "test",
      run: () => ({ status: "pass" }),
    };
    const run = await runLaneSet(
      [
        {
          ...next,
          id: "test/first",
          run() {
            next.label = "changed";
            next.run = () => ({ status: "fail" });
            return { status: "pass" };
          },
        },
        Object.defineProperty({ ...next, id: "test/disabled" }, "run", {
          get() {
            disabledReads++;
            throw new Error("disabled lane touched");
          },
        }),
        next,
      ],
      {},
      { enabled: ["test/next", "test/first"] }
    );

    expect(disabledReads).toBe(0);
    expect(run.lanes).toMatchObject([
      { id: "test/first", status: "pass" },
      { id: "test/next", label: "next", status: "pass" },
    ]);
  });

  it("isolates unreadable registrations without masking missing ids or running broken lanes", async () => {
    let calls = 0;
    const healthy = {
      id: "test/healthy",
      label: "healthy",
      category: "test",
      run() {
        calls++;
        return { status: "pass" };
      },
    };
    const broken = (field: string) =>
      Object.defineProperty({ ...healthy, id: "test/broken" }, field, {
        get() {
          throw new Error(`${field} unavailable`);
        },
      });
    const run = await runLaneSet(
      [broken("id"), broken("label"), healthy],
      {},
      { enabled: ["test/broken", "test/healthy", "lane/invalid-metadata/0"] }
    );

    expect(calls).toBe(1);
    expect(run.missing).toEqual(["lane/invalid-metadata/0"]);
    expect(run.summary).toMatchObject({ failed: 2, passed: 1, missing: 1 });
    expect(run.lanes).toMatchObject([
      {
        id: "lane/invalid-metadata/0",
        status: "fail",
        findings: [
          {
            code: "lane-invalid-metadata",
            message: expect.stringContaining("id unavailable"),
          },
        ],
      },
      {
        id: "test/broken",
        status: "fail",
        findings: [
          {
            code: "lane-invalid-metadata",
            message: expect.stringContaining("label unavailable"),
          },
        ],
      },
      { id: healthy.id, status: "pass" },
    ]);
    expect(run.telemetry.map((entry) => entry.laneId)).toEqual(
      run.lanes.map((lane) => lane.id)
    );
  });

  it("rejects invalid single-lane metadata before invoking the method", async () => {
    let calls = 0;
    for (const [field, value] of Object.entries({
      id: " ",
      label: null,
      category: 0,
      run: false,
    })) {
      const lane = {
        id: "test/broken",
        label: "broken",
        category: "test",
        run() {
          calls++;
          return { status: "pass" };
        },
      };
      Object.defineProperty(lane, field, { value });
      const result = await runLane(lane, {});

      expect(result).toMatchObject({
        id: field === "id" ? "lane/invalid-metadata" : lane.id,
        status: "fail",
        findings: [{ code: "lane-invalid-metadata" }],
        telemetry: { cases: 0 },
      });
    }

    expect(calls).toBe(0);
  });

  it("uses one reading of the lane body for validation, telemetry and totals", async () => {
    let reads = 0;
    let severityReads = 0;
    const run = await runLaneSet(
      [
        {
          id: "test/once",
          label: "once",
          category: "test",
          run: () => ({
            status: "pass",
            get summary() {
              if (++reads > 1) {
                throw new Error("summary read twice");
              }
              return { cases: 3, skipped: 1, coverageOk: true };
            },
            findings: [
              {
                get severity() {
                  return ++severityReads === 1
                    ? ("warn" as const)
                    : ("error" as const);
                },
                code: "advisory",
                message: "note",
                file: "input.ts",
              },
            ],
          }),
        },
      ],
      { config: { test: { fuzz: { seed: 17 } } } }
    );

    expect(run.lanes[0]).toMatchObject({
      status: "pass",
      summary: { cases: 3, skipped: 1, coverageOk: true },
      findings: [{ severity: "warn", file: "input.ts" }],
    });
    expect(run.telemetry[0]).toMatchObject({
      cases: 3,
      skipped: 1,
      coverage: true,
      seed: 17,
    });
    expect(run.summary.findings).toEqual({ error: 0, warn: 1, info: 0 });
    expect([reads, severityReads]).toEqual([1, 1]);
  });

  it("does not promote a failing status on a later read", async () => {
    let reads = 0;
    const result = await runLane(
      {
        id: "test/unstable",
        label: "unstable",
        category: "test",
        run: () => ({
          get status() {
            return ++reads === 1 ? "fail" : "pass";
          },
        }),
      },
      {}
    );

    expect(result.status).toBe("fail");
    expect(reads).toBe(1);
  });

  it("isolates unreadable summary fields and still runs the next lane", async () => {
    const healthy = {
      id: "test/healthy",
      label: "healthy",
      category: "test",
      run: () => ({ status: "pass", summary: { cases: 2 } }),
    };
    const broken = ["cases", "skipped", "coverageOk"].map((field) => ({
      ...healthy,
      id: `test/${field}`,
      run: () => ({
        status: "pass",
        summary: Object.defineProperty({}, field, {
          enumerable: true,
          get() {
            throw new Error(`cannot read ${field}`);
          },
        }),
      }),
    }));
    const run = await runLaneSet([...broken, healthy], {});

    expect(run.summary).toMatchObject({ failed: 3, passed: 1 });

    for (const lane of run.lanes.slice(0, 3)) {
      expect(lane).toMatchObject({
        status: "fail",
        findings: [
          {
            code: "lane-invalid-result",
            message: expect.stringContaining("cannot read"),
          },
        ],
        telemetry: { cases: 0, coverage: null },
      });
    }

    expect(run.telemetry[3]).toMatchObject({ laneId: healthy.id, cases: 2 });
  });

  it("records a seed read failure without retrying it or losing the next lane", async () => {
    let reads = 0;
    const ctx = {
      config: {
        test: {
          fuzz: {
            get seed() {
              if (++reads === 1) {
                throw new Error("seed unavailable");
              }
              return 19;
            },
          },
        },
      },
    };
    const run = await runLaneSet(
      ["first", "next"].map((id) => ({
        id,
        label: id,
        category: "test",
        run: () => ({ status: "pass", summary: { cases: 2 } }),
      })),
      ctx
    );

    expect(run.lanes[0]).toMatchObject({
      status: "fail",
      findings: [{ code: "lane-crashed", message: "seed unavailable" }],
      telemetry: { seed: null, cases: 0 },
    });
    expect(run.lanes[1]).toMatchObject({
      status: "pass",
      telemetry: { seed: 19, cases: 2 },
    });
    expect(reads).toBe(2);
  });

  it("keeps crash and invalid-result diagnostics when the thrown error is unreadable", async () => {
    const unreadable = new Error("original");
    Object.defineProperty(unreadable, "message", {
      get() {
        throw new Error("message unavailable");
      },
    });
    const crash = {
      id: "test/crash",
      label: "crash",
      category: "test",
      run: () => {
        throw unreadable;
      },
    };
    const run = await runLaneSet(
      [
        crash,
        {
          ...crash,
          id: "test/result",
          run: () =>
            Object.defineProperty({ status: "pass" }, "status", {
              get: crash.run,
            }),
        },
        { ...crash, id: "test/healthy", run: () => ({ status: "pass" }) },
      ],
      {}
    );

    expect(run.summary).toMatchObject({ failed: 2, passed: 1 });
    expect(run.lanes[0]).toMatchObject({
      findings: [{ code: "lane-crashed", message: "unreadable error" }],
      error: { name: "Error", message: "unreadable error" },
    });
    expect(run.lanes[1]?.findings[0]).toMatchObject({
      code: "lane-invalid-result",
      message: "lane result access threw: unreadable error",
    });
  });

  it("rejects non-finite numeric finding fields before aggregation", async () => {
    for (const field of ["line", "expected", "actual"] as const) {
      const lane = await runLane(
        {
          id: `test/non-finite-${field}`,
          label: field,
          category: "test",
          run: () => ({
            status: "pass",
            findings: [
              {
                severity: "warn" as const,
                code: "non-finite-finding",
                message: "malformed numeric evidence",
                [field]: Number.NaN,
              },
            ],
          }),
        },
        {}
      );

      expect(lane).toMatchObject({
        status: "fail",
        findings: [
          {
            code: "lane-invalid-result",
            message: "lane findings must be an array of valid findings",
          },
        ],
      });
    }
  });

  it("preserves finite numeric finding fields", async () => {
    const lane = await runLane(
      {
        id: "test/finite-finding",
        label: "finite finding",
        category: "test",
        run: () => ({
          status: "pass",
          findings: [
            {
              severity: "warn" as const,
              code: "finite-finding",
              message: "valid numeric evidence",
              line: 3,
              expected: 4,
              actual: 3.5,
            },
          ],
        }),
      },
      {}
    );

    expect(lane).toMatchObject({
      status: "pass",
      findings: [
        {
          line: 3,
          expected: 4,
          actual: 3.5,
        },
      ],
    });
  });

  it("normalizes a single lane result", async () => {
    const lane = await runLane(
      {
        id: "test/isolated",
        label: "isolated",
        category: "test",
        run: async () => ({
          status: "skip",
          summary: { reason: "not-applicable" },
        }),
      },
      {}
    );

    expect(lane.status).toBe("skip");
    expect(lane.durationMs).toBeGreaterThanOrEqual(0);
    expect(lane.findings).toEqual([]);
  });
});

describe("lane integration", () => {
  it("runs a check lane through detection and fails on unknown ids", async () => {
    const healthy = await runWorkflow({
      config: makeConfig({ check: { enabled: true, lanes: ["check/syntax"] } }),
      stages: ["detect"],
    });

    expect(healthy.results.detect.status).toBe("pass");
    expect(healthy.results.detect.summary.checks.passed).toBe(1);

    const missing = await runWorkflow({
      config: makeConfig({
        check: { enabled: true, lanes: ["check/not-real"] },
      }),
      stages: ["detect"],
    });

    expect(missing.results.detect.status).toBe("fail");
    expect(missing.results.detect.summary.checks.missing).toBe(1);
  });

  it("runs the boundary test lane through the test stage", async () => {
    const { results } = await runWorkflow({
      config: makeConfig({ test: { lanes: ["test/boundary"] } }),
      testRunner: okRunner,
      stages: ["test"],
    });

    expect(results.test.status).toBe("pass");
    expect(results.test.lanes).toHaveLength(1);
    expect(results.test.lanes[0]?.id).toBe("test/boundary");
  });

  it("runs a validation lane through the verify stage", async () => {
    const { results } = await runWorkflow({
      config: makeConfig({
        validate: {
          enabled: true,
          lanes: ["validate/simulation"],
          simulation: { minExpectedCases: 1 },
        },
      }),
      stages: ["verify"],
    });

    expect(results.verify.status).toBe("pass");
    expect(results.verify.validations).toHaveLength(1);
    expect(results.verify.validations[0]?.id).toBe("validate/simulation");
  });

  it("fails verification on unknown validation lane ids", async () => {
    const { results } = await runWorkflow({
      config: makeConfig({
        validate: { enabled: true, lanes: ["validate/not-real"] },
      }),
      stages: ["verify"],
    });

    expect(results.verify.status).toBe("fail");
    expect(results.verify.summary.validations.missing).toBe(1);
  });

  it("fails statistical validation when no corpus case is eligible for repeat checks", async () => {
    const sandboxCase: CorpusCase = {
      id: "sandbox/repeat",
      kind: "semantic",
      code: '(function () { return "ok"; })();',
      options: { sandbox: true, sandboxOptions: { timeoutMs: 500 } },
      expected: { value: '"ok"' },
      capabilities: {},
    };
    const { results } = await runWorkflow({
      config: makeConfig({
        validate: {
          enabled: true,
          lanes: ["validate/statistical"],
          statistical: { samples: 2, minPassRate: 0.3, repetitions: 2 },
        },
      }),
      cases: [sandboxCase],
      stages: ["verify"],
    });

    expect(results.verify.status).toBe("fail");
    expect(results.verify.validations).toContainEqual(
      expect.objectContaining({
        id: "validate/statistical",
        findings: expect.arrayContaining([
          expect.objectContaining({ code: "statistical-no-repeat-cases" }),
        ]),
      })
    );
  });
});

describe("evidence chain", () => {
  it("recomputes the recorded chain", async () => {
    const { ctx, dir } = await runWorkflow({ stages: ["detect", "verify"] });
    const genesis = genesisHash(ctx);

    const chain = computeChain(ctx.artifacts, {
      genesis,
      order: ["detect", "verify"],
    });

    const { verify } = ctx.artifacts;

    if (!verify?.evidence) {
      throw new Error("missing verify evidence");
    }

    expect(verify.evidence.chainHash).toBe(chain.chainHash);
    expect(computePayloadHash(verify)).toBe(verify.evidence.payloadHash);
    expect(fs.existsSync(path.join(dir, "03-verify.json"))).toBe(true);
  });

  it("changes when a payload is tampered with", async () => {
    const { ctx } = await runWorkflow({ stages: ["detect"] });
    const detect = ctx.artifacts.detect;

    if (!detect?.summary) {
      throw new Error("missing detect summary");
    }

    const before = computePayloadHash(detect);
    detect.summary.total = (detect.summary.total ?? 0) + 1;

    expect(computePayloadHash(detect)).not.toBe(before);
  });
});

describe("confirmation stage", () => {
  it("confirms a complete passing run", async () => {
    const { results } = await runWorkflow({
      config: makeFullConfig(),
      stages: ["detect", "test", "verify", "evaluate", "confirm"],
    });

    expect(results.confirm.status).toBe("pass");
    expect(results.confirm.summary.checks.failed).toBe(0);
    expect(results.confirm.summary.requirements.failed).toBe(0);
    expect(results.confirm.summary.replay.mismatched).toBe(0);
    expect(
      results.confirm.requirements.every((entry) => entry.status === "pass")
    ).toBe(true);
    expect(results.confirm.chain.steps.map((step) => step.stage)).toEqual([
      "detect",
      "test",
      "verify",
      "evaluate",
    ]);
  }, 30_000);

  it("fails on payload tampering", async () => {
    const { ctx } = await runWorkflow({
      stages: ["detect", "test", "verify", "evaluate", "confirm"],
    });

    ctx.writer = null;

    const verify = ctx.artifacts.verify;

    if (!verify?.summary) {
      throw new Error("missing verify summary");
    }

    verify.summary.total = (verify.summary.total ?? 0) + 1;
    const result = await runStage("confirm", ctx);

    const check = findCheck(result.checks, "payload-integrity");

    expect(result.status).toBe("fail");
    expect(check?.status).toBe("fail");
  });

  it("fails when an upstream artifact is missing", async () => {
    const { ctx } = await runWorkflow({
      stages: ["detect", "test", "verify", "evaluate", "confirm"],
    });

    ctx.writer = null;
    delete ctx.artifacts.evaluate;
    const result = await runStage("confirm", ctx);

    const check = findCheck(result.checks, "evidence-complete");

    expect(result.status).toBe("fail");
    expect(check?.status).toBe("fail");
  });

  it("rejects an invalid stage envelope even when later chain hashes were rebound", async () => {
    const { ctx } = await runWorkflow({
      config: makeFullConfig(),
      stages: ["detect", "test", "verify", "evaluate"],
    });

    ctx.writer = null;
    const detect = ctx.artifacts.detect;

    if (!detect?.evidence) {
      throw new Error("missing detect evidence");
    }

    Reflect.set(detect.evidence, "unexpected", true);

    const genesis = genesisHash({
      configHash: ctx.configHash,
      corpusHash: ctx.corpusHash,
      manifest: ctx.manifest ?? null,
    });
    const chain = computeChain(ctx.artifacts, {
      genesis,
      order: ["detect", "test", "verify", "evaluate"],
    });

    for (const step of chain.steps) {
      const artifact = ctx.artifacts[step.stage];

      if (artifact?.evidence) {
        artifact.evidence = { ...artifact.evidence, chainHash: step.chainHash };
      }
    }

    const result = await runStage("confirm", ctx);
    const check = findCheck(result.checks, "payload-integrity");

    expect(result.status).toBe("fail");
    expect(check?.status).toBe("fail");
  });
});

describe("acceptance stage", () => {
  /** `craftedContext` 的输入。 */
  interface CraftedOptions {
    detectStatus?: string;
    errorCount?: number;
    waivers?: WaiverConfig[];
    allowWaivers?: boolean;
  }

  function craftedContext({
    detectStatus = "pass",
    errorCount = 0,
    waivers = [],
    allowWaivers = true,
  }: CraftedOptions = {}) {
    const dir = makeTempDir();
    const config = makeFullConfig({ acceptance: { allowWaivers, waivers } });
    const corpusHash = hashCorpus(CASES);
    const configHash = hashJson(config);

    const manifest = buildManifest({
      command: "all",
      stages: STAGE_ORDER,
      cases: CASES,
      config,
      configHash,
      corpusHash,
      cwd: process.cwd(),
      environment: ENVIRONMENT,
      now: () => NOW,
      options: {},
    });

    const writer = createEvidenceWriter({
      outDir: dir,
      configHash,
      corpusHash,
    });

    writer.writeManifest(manifest);

    const ctx = createContext({
      cases: CASES,
      config,
      configHash,
      corpusHash,
      cwd: process.cwd(),
      deobfuscateAsync,
      testRunner: okRunner,
      environment: ENVIRONMENT,
      manifest,
      writer: null,
      options: { now: () => NOW },
    });

    const meta = {
      schemaVersion: 1,
      configHash,
      corpusHash,
      toolVersion: "test",
    };

    const drafts = {
      detect: {
        meta,
        status: detectStatus,
        findings: errorCount
          ? [
              {
                id: "x",
                caseId: "x",
                code: "parse-error",
                severity: "error" as const,
                message: "x",
              },
            ]
          : [],
        checks: [
          {
            id: "check/output-lint",
            label: "output-lint",
            category: "check",
            status: "pass",
            durationMs: 0,
            summary: {
              total: 1,
              passed: 1,
              failed: 0,
              skipped: 0,
              missing: 0,
              profile: "-D correctness --deny-warnings -f json",
            },
          },
        ],
        summary: {
          findings: { error: errorCount, warn: 0, info: 0 },
          baseline: { drift: 0 },
          checks: {
            total: 1,
            passed: 1,
            failed: 0,
            skipped: 0,
            missing: 0,
          },
        },
      },
      test: {
        meta,
        status: "pass",
        summary: {
          total: 5,
          executed: 5,
          passed: 5,
          failed: 0,
          pending: 0,
          todo: 0,
          minTests: 1,
          lanes: {
            total: 1,
            passed: 1,
            failed: 0,
            skipped: 0,
            missing: 0,
          },
        },
        lanes: [
          {
            id: "test/acceptance",
            label: "acceptance",
            category: "test",
            status: "pass",
            durationMs: 0,
          },
        ],
      },
      verify: {
        meta,
        status: "pass",
        cases: [],
        summary: {
          failed: 0,
          checksByName: {},
          validations: {
            total: 2,
            passed: 2,
            failed: 0,
            skipped: 0,
            missing: 0,
          },
        },
        semantic: {
          executed: 2,
          matched: 2,
          mismatched: 0,
          inconclusive: 0,
          declaredSkips: 0,
          empty: 0,
        },
        validation: { checked: 1, passed: 1, failed: 0 },
        validations: [
          {
            id: "validate/restore",
            label: "restore",
            category: "validate",
            status: "pass",
            durationMs: 0,
          },
          {
            id: "validate/clean",
            label: "clean",
            category: "validate",
            status: "pass",
            durationMs: 0,
          },
        ],
        coverage: { executed: 2, required: 1, ok: true },
      },
      evaluate: {
        meta,
        status: "pass",
        thresholds: [
          {
            id: "minCases",
            actual: 5,
            comparator: ">=",
            limit: 1,
            status: "pass",
          },
          ...Array.from({ length: 7 }, (_, index) => ({
            id: `threshold-${index + 2}`,
            actual: 1,
            comparator: ">=",
            limit: 1,
            status: "pass",
          })),
        ],
        summary: {
          total: 5,
          thresholds: { passed: 8, failed: 0, skipped: 0 },
          errors: 0,
          score: 100,
        },
      },
      confirm: {
        meta,
        status: "pass",
        requirements: [
          "VV-SEM-1",
          "VV-IDEM-1",
          "VV-DET-1",
          "VV-SYN-1",
          "VV-DIR-1",
          "VV-SAFE-1",
          "VV-EVID-1",
          "VV-CHECK-1",
          "VV-TEST-1",
          "VV-VALIDATE-1",
          "VV-CLEAN-1",
          "VV-CLEAN-2",
        ].map((id) => ({
          id,
          text: id,
          status: "pass",
          evidence: null,
        })),
        summary: {
          checks: {
            total: 10,
            passed: 10,
            failed: 0,
            skipped: 0,
            missing: 0,
          },
          requirements: {
            total: 12,
            passed: 12,
            failed: 0,
            notCovered: 0,
          },
          replay: { total: 2, matched: 2, mismatched: 0, samples: [] },
        },
      },
    };

    for (const stage of [
      "detect",
      "test",
      "verify",
      "evaluate",
      "confirm",
    ] as const) {
      ctx.artifacts[stage] = writer.writeStage(stage, drafts[stage]).result;
    }

    // SAFETY: the loop above writes an artifact for every upstream stage, so
    // the partial map is complete for the acceptance tests that consume it.
    return ctx as CraftedContext;
  }

  it("accepts a fully green evidence bundle", async () => {
    const result = await runAccept(craftedContext());

    expect(result.verdict).toBe("ACCEPTED");
    expect(result.criteria.every((entry) => entry.status === "pass")).toBe(
      true
    );
  });

  function resignEvidence(ctx: CraftedContext) {
    const stages = ["detect", "test", "verify", "evaluate", "confirm"] as const;

    for (const stage of stages) {
      const artifact = ctx.artifacts[stage];

      if (artifact.evidence) {
        artifact.evidence.payloadHash = computePayloadHash(artifact);
      }
    }

    const chain = computeChain(ctx.artifacts, {
      genesis: genesisHash({
        configHash: ctx.configHash,
        corpusHash: ctx.corpusHash,
        manifest: ctx.manifest ?? null,
      }),
      order: stages,
    });

    for (const stage of stages) {
      const artifact = ctx.artifacts[stage];
      const step = chain.steps.find((entry) => entry.stage === stage);

      if (artifact?.evidence && step) {
        artifact.evidence.chainHash = step.chainHash;
      }
    }
  }

  it("rejects malformed stage envelopes even with recomputed hashes", async () => {
    const tamperings: readonly ((
      evidence: NonNullable<StageArtifact["evidence"]>
    ) => void)[] = [
      (evidence) => {
        evidence.schemaVersion = 2;
      },
      (evidence) => {
        evidence.stage = "evaluate";
      },
      (evidence) => {
        evidence.artifact = "03-verify.json";
      },
      (evidence) => {
        evidence.writtenAt = "not-a-timestamp";
      },
    ];

    for (const tamper of tamperings) {
      const ctx = craftedContext();
      const confirm = ctx.artifacts.confirm;
      const evaluate = ctx.artifacts.evaluate;

      if (!confirm.evidence || !evaluate?.evidence) {
        throw new Error("crafted evidence missing");
      }

      tamper(confirm.evidence);
      confirm.evidence.chainHash = evaluate.evidence.chainHash;
      confirm.evidence.payloadHash = computePayloadHash(confirm);

      const result = await runAccept(ctx);
      const binding = result.criteria.find(
        (entry) => entry.id === "evidence.binding"
      );
      const chain = result.criteria.find(
        (entry) => entry.id === "evidence.chain"
      );

      expect(result.verdict).toBe("REJECTED");
      expect(binding?.status).toBe("fail");
      expect(chain?.status).toBe("fail");
      expect(
        typeof binding?.detail === "object" &&
          binding.detail !== null &&
          !Array.isArray(binding.detail)
          ? Reflect.get(binding.detail, "failures")
          : undefined
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "invalid-stage-evidence" }),
        ])
      );
    }
  });

  it("rejects verify coverage below or mismatched with minDifferentialCases", async () => {
    for (const required of [0, 2]) {
      const ctx = craftedContext();
      const verify = ctx.artifacts.verify;

      if (!verify?.coverage) {
        throw new Error("crafted verify coverage missing");
      }

      verify.coverage.required = required;
      resignEvidence(ctx);

      const result = await runAccept(ctx);
      const semantic = result.criteria.find(
        (entry) => entry.id === "verify.semantic"
      );

      expect(result.verdict, `required=${required}`).toBe("REJECTED");
      expect(semantic?.status, `required=${required}`).toBe("fail");
    }
  });

  it("rejects requirements missing a mandatory id even with matching totals", async () => {
    const ctx = craftedContext();
    const confirm = ctx.artifacts.confirm;
    const summary = confirm.summary?.requirements;

    if (!confirm.requirements || !summary) {
      throw new Error("crafted confirm requirements missing");
    }

    confirm.requirements = confirm.requirements.filter(
      (entry) => entry.id !== "VV-CHECK-1"
    );
    const total = confirm.requirements.length;

    summary.total = total;
    summary.passed = total;
    summary.failed = 0;
    summary.notCovered = 0;

    resignEvidence(ctx);

    const result = await runAccept(ctx);
    const traceability = result.criteria.find(
      (entry) => entry.id === "requirements.traceability"
    );

    expect(result.verdict).toBe("REJECTED");
    expect(traceability?.status).toBe("fail");
    expect(
      typeof traceability?.detail === "object" &&
        traceability.detail !== null &&
        !Array.isArray(traceability.detail)
        ? Reflect.get(traceability.detail, "missing")
        : undefined
    ).toContain("VV-CHECK-1");
  });

  it("rejects malformed evaluate threshold counts", async () => {
    const malformed = [
      { passed: -1, failed: 0, skipped: 0 },
      { passed: 1.5, failed: 0, skipped: 0 },
      { passed: Number.NaN, failed: 0, skipped: 0 },
      { passed: 1, failed: 0, skipped: 0 },
    ];

    for (const thresholds of malformed) {
      const ctx = craftedContext();
      const evaluate = ctx.artifacts.evaluate;

      if (!evaluate?.summary) {
        throw new Error("crafted evaluate summary missing");
      }

      evaluate.summary.thresholds = thresholds;

      resignEvidence(ctx);

      const result = await runAccept(ctx);

      expect(result.verdict).toBe("REJECTED");
      expect(
        result.criteria.find((entry) => entry.id === "evaluate.thresholds")
          ?.status
      ).toBe("fail");
    }
  });

  it("rejects evaluate artifacts without a consistent minCases binding", async () => {
    const tamperings = [
      {
        label: "total below minCases",
        apply: (evaluate: StageArtifact) => {
          evaluate.summary = { ...evaluate.summary, total: 0 };
          evaluate.thresholds = (evaluate.thresholds ?? []).map((entry) =>
            entry.id === "minCases" ? { ...entry, actual: 0 } : entry
          );
        },
      },
      {
        label: "missing minCases threshold",
        apply: (evaluate: StageArtifact) => {
          evaluate.thresholds = (evaluate.thresholds ?? []).filter(
            (entry) => entry.id !== "minCases"
          );
          evaluate.summary = {
            ...evaluate.summary,
            thresholds: { passed: 7, failed: 0, skipped: 0 },
          };
        },
      },
      {
        label: "minCases limit does not match config",
        apply: (evaluate: StageArtifact) => {
          evaluate.thresholds = (evaluate.thresholds ?? []).map((entry) =>
            entry.id === "minCases" ? { ...entry, limit: 2 } : entry
          );
        },
      },
      {
        label: "minCases actual does not match summary total",
        apply: (evaluate: StageArtifact) => {
          evaluate.thresholds = (evaluate.thresholds ?? []).map((entry) =>
            entry.id === "minCases" ? { ...entry, actual: 4 } : entry
          );
        },
      },
      {
        label: "minCases comparator is wrong",
        apply: (evaluate: StageArtifact) => {
          evaluate.thresholds = (evaluate.thresholds ?? []).map((entry) =>
            entry.id === "minCases" ? { ...entry, comparator: "<=" } : entry
          );
        },
      },
    ];

    for (const { label, apply } of tamperings) {
      const ctx = craftedContext();
      const evaluate = ctx.artifacts.evaluate;

      if (!evaluate) {
        throw new Error("crafted evaluate artifact missing");
      }

      apply(evaluate);
      resignEvidence(ctx);

      const result = await runAccept(ctx);

      expect(result.verdict, label).toBe("REJECTED");
      expect(
        result.criteria.find((entry) => entry.id === "evaluate.thresholds")
          ?.status,
        label
      ).toBe("fail");
    }
  });

  it("rejects malformed test summary counts", async () => {
    const malformed = [
      { passed: -1 },
      { passed: 1.5 },
      { passed: Number.NaN },
      { passed: 4, executed: 5 },
      { executed: 6 },
    ];

    for (const overrides of malformed) {
      const ctx = craftedContext();
      const test = ctx.artifacts.test;

      if (!test?.summary) {
        throw new Error("crafted test summary missing");
      }

      test.summary = { ...test.summary, ...overrides };

      resignEvidence(ctx);

      const result = await runAccept(ctx);

      expect(result.verdict).toBe("REJECTED");
      expect(
        result.criteria.find((entry) => entry.id === "test.green")?.status
      ).toBe("fail");
    }
  });

  it("fails clean.output-lint when the output-lint lane failed", async () => {
    const ctx = craftedContext();
    ctx.config.check = {
      ...ctx.config.check,
      enabled: true,
      lanes: ["check/output-lint"],
    };
    ctx.artifacts.detect.checks = [
      {
        id: "check/output-lint",
        label: "output-lint",
        category: "check",
        status: "fail",
        durationMs: 0,
      },
    ];

    const result = await runAccept(ctx);

    expect(
      result.criteria.find((entry) => entry.id === "clean.output-lint")?.status
    ).toBe("fail");
  });

  it("fails clean.acceptance when the ATDD lane failed", async () => {
    const ctx = craftedContext();
    ctx.config.test = { ...ctx.config.test, lanes: ["test/acceptance"] };
    ctx.artifacts.test.lanes = [
      {
        id: "test/acceptance",
        label: "acceptance",
        category: "test",
        status: "fail",
        durationMs: 0,
      },
    ];

    const result = await runAccept(ctx);

    expect(
      result.criteria.find((entry) => entry.id === "clean.acceptance")?.status
    ).toBe("fail");
  });

  it("fails clean.equivalence when closed-runtime restore validation failed", async () => {
    const ctx = craftedContext();
    ctx.config.validate = {
      ...ctx.config.validate,
      enabled: true,
      lanes: ["validate/restore"],
    };
    ctx.artifacts.verify.validations = [
      {
        id: "validate/restore",
        label: "restore",
        category: "validate",
        status: "fail",
        durationMs: 0,
      },
    ];

    const result = await runAccept(ctx);

    expect(
      result.criteria.find((entry) => entry.id === "clean.equivalence")?.status
    ).toBe("fail");
  });

  it("rejects a failed criterion", async () => {
    const result = await runAccept(
      craftedContext({ detectStatus: "fail", errorCount: 1 })
    );

    expect(result.verdict).toBe("REJECTED");
    expect(
      result.criteria.find((entry) => entry.id === "detect.clean")?.status
    ).toBe("fail");
  });

  it("applies a valid waiver", async () => {
    const result = await runAccept(
      craftedContext({
        detectStatus: "fail",
        errorCount: 1,
        waivers: [
          { criterion: "detect.clean", reason: "accepted risk", expires: null },
        ],
      })
    );

    expect(result.verdict).toBe("ACCEPTED");
    expect(
      result.criteria.find((entry) => entry.id === "detect.clean")?.status
    ).toBe("waived");
  });

  it("ignores an expired waiver", async () => {
    const result = await runAccept(
      craftedContext({
        detectStatus: "fail",
        errorCount: 1,
        waivers: [
          {
            criterion: "detect.clean",
            reason: "accepted risk",
            expires: "2000-01-01T00:00:00.000Z",
          },
        ],
      })
    );

    const criterion = result.criteria.find(
      (entry) => entry.id === "detect.clean"
    );

    if (!criterion) {
      throw new Error("detect.clean criterion missing");
    }

    expect(result.verdict).toBe("REJECTED");
    expect(criterion.status).toBe("fail");
    expect(criterion.waiverExpired).toBe(true);
  });

  it("ignores waivers when disabled", async () => {
    const result = await runAccept(
      craftedContext({
        detectStatus: "fail",
        errorCount: 1,
        allowWaivers: false,
        waivers: [
          { criterion: "detect.clean", reason: "accepted risk", expires: null },
        ],
      })
    );

    expect(result.verdict).toBe("REJECTED");
    expect(
      result.criteria.find((entry) => entry.id === "detect.clean")?.status
    ).toBe("fail");
  });
});

describe("CLI parsing", () => {
  it("parses the workflow command and options", () => {
    expect(
      parseVvArgs([
        "all",
        "--corpus",
        "corpus.json",
        "--out",
        "out",
        "--only",
        "a,b",
        "--skip",
        "test,accept",
        "--timeout",
        "50",
        "--no-strict",
        "--json",
        "--force",
      ])
    ).toMatchObject({
      command: "all",
      corpus: "corpus.json",
      out: "out",
      only: ["a", "b"],
      skip: ["test", "accept"],
      timeout: 50,
      strict: false,
      json: true,
      force: true,
    });
  });

  it("rejects invalid commands and options", () => {
    expect(() => parseVvArgs([])).toThrow("Missing command");
    expect(() => parseVvArgs(["nope"])).toThrow("Unknown command");
    expect(() => parseVvArgs(["all", "--skip", "nope"])).toThrow(
      "Unknown stage"
    );
    expect(() => parseVvArgs(["all", "--timeout", "0"])).toThrow(
      "positive integer"
    );
    expect(() => parseVvArgs(["all", "--wat"])).toThrow("Unknown option");
  });

  it("returns help without IO", () => {
    expect(parseVvArgs(["--help"])).toEqual({ help: true });
  });
});

describe("CLI end-to-end", () => {
  function makeIo() {
    const stdout: string[] = [];
    const stderr: string[] = [];

    return {
      stdout: { write: (chunk: string) => stdout.push(chunk) },
      stderr: { write: (chunk: string) => stderr.push(chunk) },
      stdoutText: () => stdout.join(""),
      stderrText: () => stderr.join(""),
    };
  }

  function prepareCwd() {
    const cwd = makeTempDir("cj-vv-cli-");
    const vvDir = path.join(cwd, "packages", "verification", "src", "vv");
    const baselineDir = path.join(vvDir, "baselines");

    fs.mkdirSync(baselineDir, { recursive: true });
    fs.writeFileSync(
      path.join(vvDir, "config.json"),
      `${JSON.stringify(makeFullConfig(), null, 2)}\n`
    );
    fs.copyFileSync(
      TEST_FILES_BASELINE,
      path.join(baselineDir, "test-files.json")
    );
    materializeBaselineTestFiles(cwd);
    fs.writeFileSync(path.join(cwd, ".gitignore"), "run/\n", "utf-8");
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "seed\n", "utf-8");
    // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
    execFileSync("git", ["init", "-q"], { cwd });
    // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
    execFileSync("git", ["config", "user.email", "test@example.invalid"], {
      cwd,
    });
    // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
    execFileSync("git", ["config", "user.name", "Test"], { cwd });
    // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
    execFileSync("git", ["add", "."], { cwd });
    // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
    execFileSync(
      "git",
      ["-c", "commit.gpgsign=false", "commit", "-qm", "init"],
      {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
          GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
        },
      }
    );

    return cwd;
  }

  function depsFor(cwd: string) {
    return {
      cwd,
      environment: collectEnvironment({ cwd }),
      now: () => NOW,
      testRunner: okRunner,
      deobfuscateAsync,
      loadCorpus: async () => ({
        cases: ACCEPTANCE_CASES,
        source: "test",
        corpusHash: hashCorpus(ACCEPTANCE_CASES),
      }),
    };
  }

  it("runs all stages, writes evidence and reports acceptance", async () => {
    const cwd = prepareCwd();
    const outDir = path.join(cwd, "run");
    const io = makeIo();

    const code = await runVvCli(
      ["all", "--out", outDir, "--json"],
      io,
      depsFor(cwd)
    );

    expect(code).toBe(0);

    const summary = JSON.parse(io.stdoutText());

    expect(summary.verdict).toBe("ACCEPTED");
    expect(Object.keys(summary.stages)).toEqual(STAGE_ORDER);

    for (const file of [
      "01-detect.json",
      "02-test.json",
      "03-verify.json",
      "04-evaluate.json",
      "05-confirm.json",
      "06-accept.json",
      "run-manifest.json",
      "summary.md",
    ]) {
      expect(fs.existsSync(path.join(outDir, file))).toBe(true);
    }

    const second = makeIo();

    await expect(
      runVvCli(["all", "--out", outDir], second, depsFor(cwd))
    ).resolves.toBe(2);
    expect(second.stderrText()).toContain("not empty");
  }, 30_000);

  it("confirms and accepts an existing evidence directory", async () => {
    const cwd = prepareCwd();
    const outDir = path.join(cwd, "run");

    await expect(
      runVvCli(["all", "--out", outDir], makeIo(), depsFor(cwd))
    ).resolves.toBe(0);

    const acceptIo = makeIo();

    await expect(
      runVvCli(["accept", "--out", outDir, "--json"], acceptIo, depsFor(cwd))
    ).resolves.toBe(0);
    expect(JSON.parse(acceptIo.stdoutText()).result.verdict).toBe("ACCEPTED");

    const confirmIo = makeIo();

    await expect(
      runVvCli(["confirm", "--out", outDir, "--json"], confirmIo, depsFor(cwd))
    ).resolves.toBe(0);
    expect(JSON.parse(confirmIo.stdoutText()).result.status).toBe("pass");
  }, 30_000);

  it("rejects tampered evidence", async () => {
    const cwd = prepareCwd();
    const outDir = path.join(cwd, "run");

    await expect(
      runVvCli(["all", "--out", outDir], makeIo(), depsFor(cwd))
    ).resolves.toBe(0);

    const verifyFile = path.join(outDir, "03-verify.json");
    const verify = JSON.parse(fs.readFileSync(verifyFile, "utf-8"));
    verify.summary.total += 1;
    fs.writeFileSync(verifyFile, `${JSON.stringify(verify, null, 2)}\n`);

    const io = makeIo();

    await expect(
      runVvCli(["confirm", "--out", outDir, "--json"], io, depsFor(cwd))
    ).resolves.toBe(1);

    const { result } = JSON.parse(io.stdoutText());
    const check = findCheck(result.checks, "payload-integrity");

    expect(check?.status).toBe("fail");
  }, 30_000);

  it("returns a usage error when no evidence exists", async () => {
    const cwd = prepareCwd();
    const io = makeIo();

    await expect(runVvCli(["accept"], io, depsFor(cwd))).resolves.toBe(2);
    expect(io.stderrText()).toContain("no evidence run found");
  });
});

describe("worktree content binding", () => {
  it("hashes tracked and untracked files deterministically and detects edits", () => {
    const dir = makeTempDir("cj-vv-worktree-");
    execFileSync("git", ["init", "-q"], { cwd: dir });
    fs.writeFileSync(path.join(dir, "a.js"), "const a = 1;\n");
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "b.js"), "const b = 2;\n");

    const first = collectWorktree(dir);

    expect(first.available).toBe(true);
    expect(first.files).toBe(2);
    expect(collectWorktree(dir).hash).toBe(first.hash);

    fs.writeFileSync(path.join(dir, "src", "b.js"), "const b = 3;\n");

    expect(collectWorktree(dir).hash).not.toBe(first.hash);
  });

  it("degrades when the directory is not a git work tree", () => {
    const worktree = collectWorktree(makeTempDir());

    expect(worktree.available).toBe(false);
    expect(worktree.hash).toBeNull();
  });

  it("fails confirmation when the recorded worktree hash no longer matches", async () => {
    const environment = {
      ...ENVIRONMENT,
      worktree: { available: true, hash: "stale", files: 1 },
    };
    const { results } = await runWorkflow({ environment });
    const check = findCheck(results.confirm.checks, "worktree-binding");

    expect(check?.status).toBe("fail");
  });

  it("fails worktree binding when the manifest has no content hash", async () => {
    const { results } = await runWorkflow({
      environment: { ...ENVIRONMENT, worktree: undefined },
    });
    const check = findCheck(results.confirm.checks, "worktree-binding");

    expect(check?.status).toBe("fail");
  });
});

describe("test corpus floor", () => {
  it("pins minTests near the current suite size", () => {
    const { config } = loadConfig({ cwd: process.cwd() });

    expect(config.test.minTests).toBeGreaterThanOrEqual(4400);
  });

  it("rejects acceptance when the suite shrinks below the floor", async () => {
    const { results } = await runWorkflow({
      config: makeConfig({ test: { minTests: 1750, lanes: [] } }),
    });
    const criterion = results.accept.criteria.find(
      (entry) => entry.id === "test.green"
    );

    if (!criterion) {
      throw new Error("test.green criterion missing");
    }

    const detail = criterion.detail;

    expect(criterion.status).toBe("fail");
    expect(
      typeof detail === "object" && detail !== null && !Array.isArray(detail)
        ? Reflect.get(detail, "total")
        : undefined
    ).toBe(5);
    expect(
      typeof detail === "object" && detail !== null && !Array.isArray(detail)
        ? Reflect.get(detail, "minTests")
        : undefined
    ).toBe(1750);
  });

  it("fails the test stage when a baseline file runs fewer tests", async () => {
    const cwd = makeTempDir("cj-vv-floor-");
    fs.mkdirSync(
      path.join(cwd, "packages", "verification", "src", "vv", "baselines"),
      {
        recursive: true,
      }
    );
    fs.writeFileSync(
      path.join(
        cwd,
        "packages",
        "verification",
        "src",
        "vv",
        "baselines",
        "test-files.json"
      ),
      `${JSON.stringify({
        schemaVersion: 1,
        files: { "packages/verification/src/expression.test.ts": 54 },
      })}\n`
    );

    const { results } = await runWorkflow({
      cwd,
      config: makeConfig({ test: { minTests: 1, lanes: [] } }),
      stages: ["test"],
    });

    expect(results.test.status).toBe("fail");
    expect(results.test.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "test-file-budget",
          file: "packages/verification/src/expression.test.ts",
          expected: 54,
          actual: 53,
        }),
      ])
    );
  });

  it("fails when the per-file baseline is missing on a real corpus", async () => {
    const { results } = await runWorkflow({
      cwd: makeTempDir("cj-vv-floor-missing-"),
      config: makeConfig({ test: { minTests: 1, lanes: [] } }),
      stages: ["test"],
    });

    expect(results.test.status).toBe("fail");
    expect(results.test.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "test-baseline-missing" }),
      ])
    );
  });
});
