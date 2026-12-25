import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { deobfuscateAsync } from "cj";
import { afterAll, describe, expect, it } from "vitest";

import { codeSmellLane } from "./checks/code-smell.js";
import { hasValidLintReport } from "./checks/lint.js";
import { syntaxLane } from "./checks/syntax.js";
import { parseVvArgs, runVvCli } from "./cli.js";
import type { CorpusCase } from "./corpus/index.js";
import { computePayloadHash } from "./evidence.js";
import type { StageArtifact } from "./evidence.js";
import { collectEnvironment, collectWorktree } from "./harness/environment.js";
import type { VvEnvironment } from "./harness/environment.js";
import { execute } from "./harness/execute.js";
import {
  describeValue,
  hashJson,
  sha256,
  stableStringify,
} from "./harness/stable.js";
import { runVitest } from "./harness/test-runner.js";
import type { RunVitestOptions, TestRunner } from "./harness/test-runner.js";
import {
  DEFAULT_CONFIG,
  STAGE_ORDER,
  buildManifest,
  createContext,
  createEvidenceWriter,
  createTransformCache,
  hashCorpus,
  loadArtifacts,
  loadConfig,
  loadCorpus,
  loadManifest,
  mergeConfig,
  runAccept,
  runStage,
  runStages,
  validateConfig,
} from "./index.js";
import { renderConsoleSummary, renderMarkdown } from "./report.js";
import { collectObfuscationMarkers, runScoreboard } from "./scoreboard.js";
import type { StageName } from "./stage-order.js";
import {
  CORPUS_FLOOR_PATH,
  checkCorpusFloor,
  loadCorpusFloor,
} from "./test-lanes/corpus-floor.js";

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

const FOLD_CASE: CorpusCase = {
  id: "fold/hex",
  kind: "semantic",
  code: "(function () { return 0x10 * 2; })();",
  options: {},
  capabilities: {},
};

const CASES: CorpusCase[] = [FOLD_CASE];

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "cj-vv-hardening-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));

  tempDirs.push(dir);

  return dir;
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

const okRunner: TestRunner = async ({ minTests = 0 } = {}) => ({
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
});

interface WorkflowOptions {
  cases?: CorpusCase[];
  config?: ReturnType<typeof makeConfig>;
  deobfuscate?: typeof deobfuscateAsync;
  testRunner?: TestRunner;
  stages?: readonly StageName[];
  cwd?: string;
  environment?: VvEnvironment;
  updateBaseline?: boolean;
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
  // SAFETY: runStages returns one StageArtifact per requested stage keyed by
  // the stage name; the test reads only stages it requested.
  const results = (await runStages(ctx, stages)) as Record<
    string,
    StageArtifact
  >;

  return { ctx, results, dir, manifest, configHash, corpusHash };
}

function findCheck(
  checks:
    | readonly { name?: string; status?: string; detail?: unknown }[]
    | undefined,
  name: string
) {
  return checks?.find((entry) => entry.name === name);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- criterion detail is an open JSON evidence value
function failuresOf(detail: unknown) {
  if (typeof detail !== "object" || detail === null) {
    return [];
  }

  const failures: unknown = Reflect.get(detail, "failures");

  return Array.isArray(failures) ? failures : [];
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- criterion detail is an open JSON evidence value
function hasFailureCode(detail: unknown, code: string) {
  return failuresOf(detail).some(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      Reflect.get(entry, "code") === code
  );
}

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

describe("config prototype and schema hardening", () => {
  it("rejects unsafe reconstruction integers before running the benchmark", () => {
    const file = path.join(makeTempDir(), "config.json");

    for (const field of ["count", "seed", "bound"] as const) {
      fs.writeFileSync(
        file,
        `{"reconstruction":{"${field}":9007199254740993}}`
      );

      expect(() => loadConfig({ file })).toThrow(`reconstruction.${field}`);

      fs.writeFileSync(
        file,
        `{"reconstruction":{"${field}":9007199254740991}}`
      );

      expect(loadConfig({ file }).config.reconstruction[field]).toBe(
        Number.MAX_SAFE_INTEGER
      );
    }
  });

  it("rejects prototype keys instead of merging them into config", () => {
    expect(() =>
      mergeConfig(
        DEFAULT_CONFIG,
        JSON.parse('{"__proto__":{"strict":false,"polluted":true}}')
      )
    ).toThrow("Forbidden config key: config.__proto__");
    expect(Reflect.get(Object.prototype, "polluted")).toBeUndefined();

    const dir = makeTempDir();
    const file = path.join(dir, "config.json");

    fs.writeFileSync(file, '{"__proto__":{"strict":false},"strict":true}');

    expect(() => loadConfig({ file, cwd: dir })).toThrow(
      "Forbidden config key"
    );
  });

  it("ignores inherited config fields during validation", () => {
    const config = mergeConfig(DEFAULT_CONFIG, {});

    Reflect.deleteProperty(config, "strict");
    Object.setPrototypeOf(config, { strict: true });

    expect(() => validateConfig(config)).toThrow("strict must be a boolean");
  });

  it("rejects unknown or duplicate requireUpstream stages", () => {
    expect(() =>
      validateConfig(
        mergeConfig(DEFAULT_CONFIG, {
          confirm: { requireUpstream: ["detect", "not-a-stage"] },
        })
      )
    ).toThrow("contains unknown stage: not-a-stage");

    expect(() =>
      validateConfig(
        mergeConfig(DEFAULT_CONFIG, {
          confirm: { requireUpstream: ["detect", "detect"] },
        })
      )
    ).toThrow("contains duplicate stage: detect");
  });

  it("rejects blank waiver criteria", () => {
    expect(() =>
      validateConfig(
        mergeConfig(DEFAULT_CONFIG, {
          acceptance: {
            allowWaivers: true,
            waivers: [{ criterion: "   ", reason: "accepted" }],
          },
        })
      )
    ).toThrow("criterion must not be empty");
  });
});

describe("evidence writer and loader hardening", () => {
  it("rejects path traversal and unknown stage names", () => {
    const outDir = makeTempDir();
    const writer = createEvidenceWriter({
      outDir,
      configHash: "config",
      corpusHash: "corpus",
    });

    expect(() => writer.writeText("../escape.txt", "x")).toThrow(
      "Invalid evidence file name"
    );
    expect(fs.existsSync(path.join(path.dirname(outDir), "escape.txt"))).toBe(
      false
    );

    const written = writer.writeText("note.txt", "ok");

    expect(written).toBe(path.join(outDir, "note.txt"));
    expect(fs.readFileSync(written, "utf-8")).toBe("ok");

    // SAFETY: intentionally invalid stage name to verify runtime rejection.
    const bogusStage = "bogus" as StageName;

    expect(() => writer.writeStage(bogusStage, { status: "pass" })).toThrow(
      "Unknown V&V stage"
    );
  });

  it("rejects non-ISO stage envelope timestamps", () => {
    const dir = makeTempDir();
    const digest = "a".repeat(64);

    fs.writeFileSync(
      path.join(dir, "01-detect.json"),
      JSON.stringify({
        evidence: {
          schemaVersion: 1,
          stage: "detect",
          payloadHash: digest,
          chainHash: digest,
          artifact: "01-detect.json",
          writtenAt: "0",
        },
      })
    );

    expect(() => loadArtifacts(dir)).toThrow("ISO timestamp");
  });

  it("fails closed when manifest or artifacts are not JSON objects", () => {
    const dir = makeTempDir();

    fs.writeFileSync(path.join(dir, "run-manifest.json"), "[]");

    expect(() => loadManifest(dir)).toThrow("expected a JSON object");

    fs.writeFileSync(path.join(dir, "run-manifest.json"), "null");

    expect(() => loadManifest(dir)).toThrow("expected a JSON object");

    fs.writeFileSync(path.join(dir, "01-detect.json"), '"tampered"');

    expect(() => loadArtifacts(dir)).toThrow("expected a JSON object");
  });
});

describe("execution sandbox hardening", () => {
  it("does not expose the host process through constructor chains", () => {
    for (const code of [
      'this.constructor.constructor("return typeof process")()',
      'atob.constructor("return typeof process")()',
      'console.log.constructor("return typeof process")()',
      'Function.constructor("return typeof process")()',
      '(function () {}).constructor("return typeof process")()',
      'Object.constructor("return typeof process")()',
    ]) {
      const result = execute(code);

      expect(result.ok, code).toBe(true);
      expect(result.value, code).toBe('"undefined"');
    }

    expect(execute('atob("aGVsbG8=")').value).toBe('"hello"');
  });

  it("keys transform cache entries by source code as well as id", async () => {
    const cache = createTransformCache({
      deobfuscateAsync: async (code) => `out:${code}`,
    });
    const first = await cache.get({ id: "same", code: "a", options: {} });
    const second = await cache.get({ id: "same", code: "b", options: {} });

    expect(first.ok && first.output).toBe("out:a");
    expect(second.ok && second.output).toBe("out:b");
  });

  it("distinguishes sparse array holes from empty arrays and undefined", () => {
    const singleHole: unknown[] = [];
    const holeInMiddle: unknown[] = [1];

    singleHole.length = 1;
    holeInMiddle[2] = 3;

    expect(describeValue([])).toBe("[]");
    expect(describeValue(singleHole)).toBe("[[Hole]]");
    expect(describeValue(holeInMiddle)).toBe("[1,[Hole],3]");
    expect(describeValue([undefined])).toBe("[undefined]");
  });
});

describe("detection stage hardening", () => {
  it("handles unparseable input without crashing or false structural findings", async () => {
    const unparseable: CorpusCase = {
      id: "malformed/input",
      kind: "semantic",
      code: "function (",
      options: {},
      capabilities: {},
    };
    const { results } = await runWorkflow({
      cases: [unparseable],
      deobfuscate: async () => "var a = 1;",
      stages: ["detect"],
    });
    const detect = results.detect;

    expect(detect?.status).toBe("pass");
    expect(
      detect?.findings?.some((entry) => entry.code === "input-unparseable")
    ).toBe(true);
    expect(
      detect?.findings?.some((entry) => entry.code === "parse-error")
    ).toBe(false);
  });

  it("writes a deterministic baseline timestamp from the injected clock", async () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    const config = makeConfig({
      detect: {
        baseline: {
          enabled: true,
          path: baselinePath,
          failOnDrift: false,
        },
      },
    });
    const { results } = await runWorkflow({
      config,
      updateBaseline: true,
      stages: ["detect"],
    });

    expect(results.detect?.status).toBe("pass");

    const baseline: unknown = JSON.parse(
      fs.readFileSync(baselinePath, "utf-8")
    );

    expect(
      typeof baseline === "object" && baseline !== null
        ? Reflect.get(baseline, "generatedAt")
        : undefined
    ).toBe(NOW.toISOString());
  });

  it("fails closed on unsupported baseline schema versions", async () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    const config = makeConfig({
      detect: {
        baseline: {
          enabled: true,
          path: baselinePath,
          failOnDrift: false,
        },
      },
    });

    fs.writeFileSync(
      baselinePath,
      JSON.stringify({
        schemaVersion: 2,
        configHash: hashJson(config),
        corpusHash: "unused",
        cases: {},
      })
    );

    const { results } = await runWorkflow({
      config,
      stages: ["detect"],
    });

    expect(results.detect?.status).toBe("fail");
    expect(
      results.detect?.findings?.find(
        (entry) => entry.code === "baseline-invalid"
      )?.severity
    ).toBe("error");
  });
});

describe("corpus and verification hardening", () => {
  it("rejects malformed expected blocks, capabilities and options", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "corpus.json");
    const documents = [
      {
        pattern: /expected\.value must be a string/,
        cases: [{ id: "a", code: "1;", expected: {} }],
      },
      {
        pattern: /expected\.value must be a string/,
        cases: [{ id: "a", code: "1;", expected: { value: null } }],
      },
      {
        pattern: /capabilities\.differential must be a boolean/,
        cases: [
          {
            id: "a",
            code: "1;",
            capabilities: { differential: "false" },
          },
        ],
      },
      {
        pattern: /options\.sourceType/,
        cases: [{ id: "a", code: "1;", options: { sourceType: "bogus" } }],
      },
    ];

    for (const document of documents) {
      fs.writeFileSync(file, JSON.stringify({ cases: document.cases }));

      await expect(loadCorpus({ file, cwd: dir })).rejects.toThrow(
        document.pattern
      );
    }
  });

  it("fails expected-behavior checks when expected.value is missing", async () => {
    const testCase: CorpusCase = {
      id: "expected/missing",
      kind: "semantic",
      code: "(function () { return 1; })();",
      options: {},
      capabilities: {},
      expected: {},
    };
    const { results } = await runWorkflow({
      cases: [testCase],
      stages: ["verify"],
    });
    const expectedCheck = results.verify?.cases?.[0]?.checks?.find(
      (entry) => entry.name === "expected-behavior"
    );

    expect(results.verify?.status).toBe("fail");
    expect(expectedCheck?.status).toBe("fail");
  });

  it("counts only executed tests toward the test-stage minimum", async () => {
    const runner: TestRunner = async () => ({
      status: "pass",
      summary: {
        total: 10,
        executed: 1,
        passed: 1,
        failed: 0,
        pending: 0,
        todo: 0,
        files: 1,
        minTests: 5,
        success: true,
      },
      fileResults: [],
      failedTests: [],
      command: ["fake"],
      exitCode: 0,
      timedOut: false,
      durationMs: 0,
      stdout: "",
      stderr: "",
      error: null,
    });
    const { results } = await runWorkflow({
      config: makeConfig({ test: { minTests: 5, lanes: [] } }),
      testRunner: runner,
      stages: ["test"],
    });

    expect(results.test?.status).toBe("fail");
    expect(Reflect.get(results.test?.summary ?? {}, "enoughTests")).toBe(false);
  });
});

describe("confirmation stage hardening", () => {
  it("fails git binding when the current commit differs from the manifest", async () => {
    const environment = {
      ...ENVIRONMENT,
      git: { available: true, commit: "aaaa", branch: "main", dirty: false },
    };
    const { ctx } = await runWorkflow({
      environment,
      stages: ["detect", "test", "verify", "evaluate"],
    });

    ctx.writer = null;
    ctx.environment = {
      ...environment,
      git: { available: true, commit: "bbbb", branch: "main", dirty: false },
    };

    const result = await runStage("confirm", ctx);
    const gitCheck = findCheck(result.checks, "git-binding");

    expect(result.status).toBe("fail");
    expect(gitCheck?.status).toBe("fail");
  });

  it("fails corpus binding when a current case is missing from verify", async () => {
    const { ctx } = await runWorkflow({
      stages: ["detect", "test", "verify", "evaluate"],
    });
    const verify = ctx.artifacts.verify;

    if (!verify) {
      throw new Error("verify artifact missing");
    }

    verify.cases = [];
    ctx.writer = null;

    const result = await runStage("confirm", ctx);
    const corpusCheck = findCheck(result.checks, "corpus-binding");

    expect(result.status).toBe("fail");
    expect(corpusCheck?.status).toBe("fail");
    expect(hasFailureCode(corpusCheck?.detail, "case-not-verified")).toBe(true);
  });

  it("does not treat a skipped optimization check as passing", async () => {
    const { ctx } = await runWorkflow({
      stages: ["detect", "test", "verify", "evaluate"],
    });

    ctx.writer = null;
    ctx.config.validate = {
      ...ctx.config.validate,
      enabled: true,
      lanes: ["validate/optimization"],
    };

    const verify = ctx.artifacts.verify;

    if (!verify) {
      throw new Error("verify artifact missing");
    }

    verify.validations = [
      {
        id: "validate/optimization",
        label: "optimization",
        category: "validate",
        status: "pass",
        durationMs: 0,
        checks: [{ name: "A01", status: "skip" }],
      },
    ];

    const result = await runStage("confirm", ctx);
    const requirement = result.requirements?.find(
      (entry) => entry.id === "A01"
    );

    expect(requirement?.status).toBe("not-covered");
    expect(result.status).toBe("fail");
  });
});

describe("acceptance stage hardening", () => {
  it("rejects tampered evidence payload hashes even when the chain matches", async () => {
    const { ctx } = await runWorkflow({
      stages: ["detect", "test", "verify", "evaluate", "confirm"],
    });
    const detect = ctx.artifacts.detect;

    if (!detect?.evidence) {
      throw new Error("detect evidence missing");
    }

    detect.evidence.payloadHash = "tampered";
    ctx.writer = null;

    const result = await runAccept(ctx);
    const binding = result.criteria.find(
      (entry) => entry.id === "evidence.binding"
    );

    expect(result.verdict).toBe("REJECTED");
    expect(binding?.status).toBe("fail");
    expect(
      failuresOf(binding?.detail).some(
        (entry) =>
          typeof entry === "object" &&
          entry !== null &&
          Reflect.get(entry, "field") === "payloadHash"
      )
    ).toBe(true);
  });

  it("rejects evidence when the current worktree content hash drifted", async () => {
    const environment = {
      ...ENVIRONMENT,
      worktree: { available: true, hash: "old-content", files: 1 },
    };
    const { ctx } = await runWorkflow({
      environment,
      stages: ["detect", "test", "verify", "evaluate", "confirm"],
    });

    ctx.writer = null;
    ctx.environment = {
      ...environment,
      worktree: { available: true, hash: "new-content", files: 1 },
    };

    const result = await runAccept(ctx);
    const binding = result.criteria.find(
      (entry) => entry.id === "evidence.binding"
    );

    expect(result.verdict).toBe("REJECTED");
    expect(binding?.status).toBe("fail");
    expect(
      failuresOf(binding?.detail).some(
        (entry) =>
          typeof entry === "object" &&
          entry !== null &&
          Reflect.get(entry, "field") === "contentHash"
      )
    ).toBe(true);
  });

  it("rejects forged semantic counts that do not add up", async () => {
    const { ctx } = await runWorkflow({
      stages: ["detect", "test", "verify", "evaluate", "confirm"],
    });
    const verify = ctx.artifacts.verify;

    if (!verify?.semantic) {
      throw new Error("verify semantic missing");
    }

    verify.semantic = {
      ...verify.semantic,
      executed: 2,
      matched: 1,
    };
    ctx.writer = null;

    const result = await runAccept(ctx);
    const semantic = result.criteria.find(
      (entry) => entry.id === "verify.semantic"
    );

    expect(result.verdict).toBe("REJECTED");
    expect(semantic?.status).toBe("fail");
  });
});

describe("CLI hardening", () => {
  function prepareCwd() {
    const cwd = makeTempDir("cj-vv-hardening-cli-");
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
    execFileSync(
      // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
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

  function depsFor(cwd: string, environment: VvEnvironment = ENVIRONMENT) {
    return {
      cwd,
      environment,
      now: () => NOW,
      testRunner: okRunner,
      deobfuscateAsync,
      loadCorpus: async () => ({
        cases: CASES,
        source: "test",
        corpusHash: hashCorpus(CASES),
      }),
    };
  }

  it("rejects an empty --skip value", () => {
    expect(() => parseVvArgs(["all", "--skip", ","])).toThrow(
      "--skip requires at least one stage"
    );
  });

  it("fails instead of succeeding when every stage is skipped", async () => {
    const cwd = makeTempDir("cj-vv-hardening-skip-");
    const io = makeIo();
    const code = await runVvCli(
      ["all", "--skip", "detect,test,verify,evaluate,confirm,accept"],
      io,
      depsFor(cwd)
    );

    expect(code).toBe(2);
    expect(io.stderrText()).toContain("no stages selected");
  });

  it("binds standalone confirm and accept to the current git metadata", async () => {
    const cwd = prepareCwd();
    const outDir = path.join(cwd, "run");
    const envA = collectEnvironment({ cwd });

    await expect(
      runVvCli(["all", "--out", outDir], makeIo(), depsFor(cwd, envA))
    ).resolves.toBe(0);

    fs.writeFileSync(path.join(cwd, "note.txt"), "second\n", "utf-8");
    // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
    execFileSync("git", ["add", "note.txt"], { cwd });
    execFileSync(
      // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
      "git",
      ["-c", "commit.gpgsign=false", "commit", "-qm", "second"],
      {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_DATE: "2026-01-02T00:00:00Z",
          GIT_COMMITTER_DATE: "2026-01-02T00:00:00Z",
        },
      }
    );
    const envB = collectEnvironment({ cwd });

    const confirmIo = makeIo();

    await expect(
      runVvCli(
        ["confirm", "--out", outDir, "--json"],
        confirmIo,
        depsFor(cwd, envB)
      )
    ).resolves.toBe(1);

    const confirmPayload = JSON.parse(confirmIo.stdoutText());

    expect(findCheck(confirmPayload.result.checks, "git-binding")?.status).toBe(
      "fail"
    );

    const acceptIo = makeIo();

    await expect(
      runVvCli(
        ["accept", "--out", outDir, "--json"],
        acceptIo,
        depsFor(cwd, envB)
      )
    ).resolves.toBe(1);

    const acceptPayload = JSON.parse(acceptIo.stdoutText());

    expect(acceptPayload.result.verdict).toBe("REJECTED");
    expect(
      acceptPayload.result.criteria.find(
        (entry: { id: string }) => entry.id === "evidence.binding"
      )?.status
    ).toBe("fail");
  }, 30_000);
});

describe("worktree, lint report, floor and scoreboard hardening", () => {
  it("does not read symlink targets outside the repository when hashing", () => {
    const dir = makeTempDir("cj-vv-symlink-");

    // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
    execFileSync("git", ["init", "-q"], { cwd: dir });
    fs.writeFileSync(path.join(dir, "a.js"), "const a = 1;\n");

    const outsideDir = makeTempDir("cj-vv-outside-");
    const outsideFile = path.join(outsideDir, "secret.js");

    fs.writeFileSync(outsideFile, "first\n");
    fs.symlinkSync(outsideFile, path.join(dir, "link.js"));

    const first = collectWorktree(dir);

    fs.writeFileSync(outsideFile, "second\n");

    const second = collectWorktree(dir);

    expect(first.available).toBe(true);
    expect(second.hash).toBe(first.hash);
  });

  it("fails syntax checks when a configured JSON file is missing", async () => {
    const cwd = makeTempDir();
    const result = await syntaxLane.run({
      cwd,
      config: makeConfig({
        check: {
          syntax: { roots: [], jsonFiles: ["missing.json"] },
        },
      }),
    });

    expect(result.status).toBe("fail");
    expect(
      result.findings.some((entry) => entry.code === "json-file-missing")
    ).toBe(true);
  });

  it("fails syntax and code-smell lanes when a configured root is missing", async () => {
    const cwd = makeTempDir();
    const config = makeConfig({
      check: {
        syntax: { roots: ["packages"], jsonFiles: [] },
        smell: { roots: ["packages"] },
      },
    });

    for (const lane of [syntaxLane, codeSmellLane]) {
      const result = await lane.run({ cwd, config });

      expect(result.status, lane.id).toBe("fail");
      expect(
        result.findings.some(
          (finding) =>
            finding.code === "check-root-missing" &&
            finding.severity === "error"
        ),
        lane.id
      ).toBe(true);
    }
  });

  it("passes syntax and code-smell lanes for an existing root with a file", async () => {
    const cwd = makeTempDir();
    const file = path.join(cwd, "packages", "app", "ok.js");

    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "export function ok() { return 1; }\n", "utf-8");

    const config = makeConfig({
      check: {
        syntax: { roots: ["packages"], jsonFiles: [] },
        smell: { roots: ["packages"] },
      },
    });

    for (const lane of [syntaxLane, codeSmellLane]) {
      const result = await lane.run({ cwd, config });

      expect(result.status, lane.id).toBe("pass");
      expect(result.summary.files, lane.id).toBe(1);
    }
  });

  it("rejects malformed lint JSON reports", () => {
    expect(hasValidLintReport({ diagnostics: [] })).toBe(true);
    expect(hasValidLintReport({})).toBe(false);
    expect(hasValidLintReport([])).toBe(false);
    expect(hasValidLintReport(null)).toBe(false);
    expect(hasValidLintReport({ diagnostics: "nope" })).toBe(false);
  });

  it("preserves prototype-named files in the per-file test floor", () => {
    const cwd = makeTempDir();
    const baselineDir = path.join(
      cwd,
      "packages",
      "verification",
      "src",
      "vv",
      "baselines"
    );

    fs.mkdirSync(baselineDir, { recursive: true });
    fs.writeFileSync(
      path.join(baselineDir, "test-files.json"),
      '{"schemaVersion":1,"files":{"__proto__":2,"packages/verification/src/expression.test.ts":1}}'
    );

    const floor = loadCorpusFloor(cwd);

    expect(floor.available).toBe(true);
    expect(Object.hasOwn(floor.files, "__proto__")).toBe(true);
    expect(Reflect.get(floor.files, "__proto__")).toBe(2);
    expect(
      checkCorpusFloor(
        [
          { name: "__proto__", tests: 2 },
          {
            name: "packages/verification/src/expression.test.ts",
            tests: 1,
          },
        ],
        floor
      )
    ).toEqual([]);
    expect(
      checkCorpusFloor(
        [
          {
            name: "packages/verification/src/expression.test.ts",
            tests: 1,
          },
        ],
        floor
      )
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing-test-file",
          file: "__proto__",
        }),
      ])
    );
  });

  it("detects arrow decoder functions and refuses empty scoreboards", async () => {
    const markers = collectObfuscationMarkers(
      'const table = ["a", "b"]; const decode = (i) => String.fromCharCode(table[i].charCodeAt(0)); decode(0);'
    );

    expect(markers.counts.decoderFunctions).toBe(1);
    expect(markers.counts.decoderCalls).toBe(1);

    const report = await runScoreboard([], {});

    expect(report.summary.meetsThreshold).toBe(false);
    await expect(runScoreboard([], { threshold: Number.NaN })).rejects.toThrow(
      "threshold"
    );
  });
});

describe("V&V evidence writer persistence", () => {
  it("only advances the chain after manifest and stage writes succeed", () => {
    const outDir = makeTempDir();
    const configHash = hashJson(makeConfig());
    const corpusHash = hashCorpus(CASES);
    const writer = createEvidenceWriter({ outDir, configHash, corpusHash });
    const contentHash = sha256("hardening-worktree");
    const meta = {
      schemaVersion: 1,
      configHash,
      corpusHash,
      toolVersion: null,
    };
    const manifest = {
      schemaVersion: 1,
      runId: "2026-01-01T00-00-00-000Z",
      command: "detect",
      stages: ["detect"],
      startedAt: NOW.toISOString(),
      cwd: outDir,
      configHash,
      corpusHash,
      contentHash,
      strict: true,
      options: {
        updateBaseline: false,
        baseline: null,
        approver: null,
        note: null,
      },
      environment: {
        node: "v-test",
        platform: "test",
        arch: "test",
        timezone: "UTC",
        package: { name: "cj", version: "test" },
        toolVersions: {},
        git: {
          available: true,
          commit: "a".repeat(40),
          branch: "main",
          dirty: false,
          reason: null,
        },
        worktree: {
          available: true,
          digestVersion: "cj-worktree-v2" as const,
          hash: contentHash,
          files: 0,
          reason: null,
        },
      },
      cases: [],
    };
    const manifestFile = path.join(outDir, "run-manifest.json");
    const stageFile = path.join(outDir, "01-detect.json");
    const detect = { stage: "detect", status: "pass", meta };

    const initial = writer.chainHash;
    fs.mkdirSync(manifestFile);

    expect(() => writer.writeManifest(manifest)).toThrow("run-manifest.json");
    expect(writer.chainHash).toBe(initial);
    expect(fs.readdirSync(outDir)).toEqual(["run-manifest.json"]);
    expect(manifest).not.toHaveProperty("writtenAt");
    expect(() => writer.writeStage("detect", detect)).toThrow(
      "run-manifest.json must be written"
    );

    fs.rmSync(manifestFile, { recursive: true });
    writer.writeManifest(manifest);
    const genesis = writer.chainHash;

    fs.mkdirSync(stageFile);

    expect(() => writer.writeStage("detect", detect)).toThrow("01-detect.json");
    expect(writer.artifacts).toEqual([]);
    expect(writer.chainHash).toBe(genesis);

    fs.rmSync(stageFile, { recursive: true });
    writer.writeStage("detect", detect);
    const persisted = loadArtifacts(outDir).detect;

    expect(writer.artifacts).toEqual(["detect"]);
    expect(writer.chainHash).toBe(
      sha256(`${genesis}:${computePayloadHash(persisted)}`)
    );
    expect(persisted?.evidence?.chainHash).toBe(writer.chainHash);
  });
});

describe("stable JSON evidence", () => {
  it("hashes indexed entries even when an array shadows map", () => {
    const results = Object.assign([{ status: "fail", id: 1 }], {
      map: () => [],
    });

    expect(stableStringify(results)).toBe('[{"id":1,"status":"fail"}]');
    expect(hashJson(results)).toBe(hashJson([{ id: 1, status: "fail" }]));
    expect(hashJson(results)).not.toBe(hashJson([]));
  });

  it("coerces a fractional array proxy length like JSON", () => {
    const array = new Proxy([1, 2], {
      get: (target, key) => (key === "length" ? 1.5 : Reflect.get(target, key)),
    });

    expect(stableStringify(array)).toBe(JSON.stringify(array));

    const invalid = new Proxy([], {
      get: (_, key) => (key === "length" ? Infinity : undefined),
    });

    expect(() => stableStringify(invalid)).toThrow(TypeError);
  });
});

describe("Vitest execution accounting", () => {
  it.each([
    // A terminated worker leaves both the running and unstarted tests pending
    // in assertionResults, but only the running test in numPendingTests.
    {
      statuses: ["passed", "pending", "pending"],
      pending: 1,
      executed: 1,
      error: "skipped-tests",
    },
    {
      statuses: ["passed"],
      pending: 0,
      executed: 1,
      error: "insufficient-tests",
    },
    {
      statuses: ["passed", "passed"],
      pending: 0,
      executed: 2,
      total: 1,
      error: "invalid-test-report",
    },
    {
      statuses: ["passed", "failed"],
      pending: 0,
      executed: 2,
      error: "tests-failed",
    },
    { statuses: ["passed", "passed"], pending: 0, executed: 2, error: null },
  ])(
    "counts only completed tests for $statuses ($error)",
    ({ statuses, pending, executed, total, error }) => {
      const cwd = makeTempDir();
      const dir = path.join(cwd, "node_modules", "vitest");
      const success = statuses.every((status) => status === "passed");
      const report = {
        success,
        numTotalTests: total ?? statuses.length,
        numPassedTests: statuses.filter((status) => status === "passed").length,
        numFailedTests: statuses.filter((status) => status === "failed").length,
        numPendingTests: pending,
        numTodoTests: 0,
        testResults: [
          {
            name: "probe.test.ts",
            status: success ? "passed" : "failed",
            assertionResults: statuses.map((status) => ({ status })),
          },
        ],
      };

      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "vitest.mjs"),
        `
      import fs from "node:fs";
      const output = process.argv.find(arg => arg.startsWith("--outputFile="));
      fs.writeFileSync(output.slice("--outputFile=".length), JSON.stringify(${JSON.stringify(report)}));
      process.exitCode = ${success ? 0 : 1};
    `
      );

      expect(runVitest({ cwd, minTests: 2 })).toMatchObject({
        status: error ? "fail" : "pass",
        error: error ? { code: error } : null,
        summary: { executed },
        fileResults: [{ tests: executed }],
      });
    }
  );

  it("fails closed on invalid direct test-runner options", () => {
    const invalidExtraArgs: RunVitestOptions = { extraArgs: [] };

    Reflect.set(invalidExtraArgs, "extraArgs", [42]);

    const invalidOptions: readonly {
      label: string;
      options: RunVitestOptions;
    }[] = [
      { label: "zero minTests", options: { minTests: 0 } },
      { label: "negative minTests", options: { minTests: -1 } },
      { label: "NaN minTests", options: { minTests: Number.NaN } },
      {
        label: "infinite minTests",
        options: { minTests: Number.POSITIVE_INFINITY },
      },
      { label: "fractional minTests", options: { minTests: 1.5 } },
      { label: "zero timeoutMs", options: { timeoutMs: 0 } },
      { label: "negative timeoutMs", options: { timeoutMs: -1 } },
      { label: "NaN timeoutMs", options: { timeoutMs: Number.NaN } },
      { label: "invalid extraArgs", options: invalidExtraArgs },
    ];

    for (const { label, options } of invalidOptions) {
      const result = runVitest({
        cwd: makeTempDir(),
        ...options,
      });

      expect(result.status, label).toBe("fail");
      expect(result.error, label).toMatchObject({
        code: "invalid-test-options",
      });
    }
  });

  it.each([
    { code: "// comment only", actual: null, status: "skip", display: "n/a" },
    { code: "const value = 1;", actual: 0, status: "pass", display: "0%" },
  ])(
    "distinguishes missing size change from $display for $code",
    async ({ code, actual, status, display }) => {
      const { results } = await runWorkflow({
        cases: [{ ...FOLD_CASE, code }],
        stages: ["evaluate"],
        deobfuscate: async (source) => source,
      });

      expect(
        results.evaluate?.thresholds?.find(
          (entry) => entry.id === "maxSizeDeltaPercent"
        )
      ).toMatchObject({ actual, status });
      expect(renderMarkdown({ artifacts: results, manifest: null })).toContain(
        `compact size Δ ${display} ·`
      );
      expect(renderConsoleSummary({ artifacts: results })).toContain(
        `Δ=${display} `
      );
    }
  );
});

describe("test floor snapshot", () => {
  it("uses the total and per-file floors in effect before the suite starts", async () => {
    const cwd = makeTempDir();
    const file = path.join(cwd, CORPUS_FLOOR_PATH);
    const config = makeConfig({ test: { minTests: 6 } });
    const [first] = baselineFileResults();
    if (!first) throw new Error("Missing baseline fixture");
    const fixtureFile = path.join(cwd, first.name);
    fs.mkdirSync(path.dirname(fixtureFile), { recursive: true });
    fs.writeFileSync(fixtureFile, "// baseline test file fixture\n", "utf-8");
    const writeFloor = (count: number) =>
      fs.writeFileSync(
        file,
        JSON.stringify({
          schemaVersion: 1,
          files: { [first.name]: count },
        })
      );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFloor(first.tests + 1);
    const { results } = await runWorkflow({
      cwd,
      config,
      stages: ["test"],
      testRunner: (options) => {
        config.test.minTests = 1;
        writeFloor(first.tests);
        return okRunner(options);
      },
    });

    expect(results.test).toMatchObject({
      status: "fail",
      summary: { minTests: 6, enoughTests: false },
      findings: [
        {
          code: "test-file-budget",
          expected: first.tests + 1,
          actual: first.tests,
        },
      ],
    });

    const next = await runWorkflow({ cwd, config, stages: ["test"] });

    expect(next.results.test?.status).toBe("pass");
  });
});
