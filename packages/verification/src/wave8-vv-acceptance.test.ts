import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import type { CorpusCase } from "./vv/corpus/index.js";
import { hashCorpus } from "./vv/corpus/index.js";
import type { ArtifactMap, EvidenceManifest } from "./vv/evidence.js";
import {
  collectBindingEnvironment,
  computeChain,
  createEvidenceWriter,
  evaluateWorktreeBinding,
  genesisHash,
  loadManifest,
  manifestBaselinePath,
} from "./vv/evidence.js";
import type { VvEnvironment } from "./vv/harness/environment.js";
import { collectEnvironment } from "./vv/harness/environment.js";
import { hashJson } from "./vv/harness/stable.js";
import type { TestFileResult, TestRunner } from "./vv/harness/test-runner.js";
import {
  DEFAULT_CONFIG,
  buildManifest,
  createContext,
  mergeConfig,
  runAccept,
  runConfirm,
  runEvaluate,
  runTest,
  runVerify,
  validateConfig,
} from "./vv/index.js";
import type { JsonValue } from "./vv/stages/helpers.js";

type MergeOverride = Parameters<typeof mergeConfig>[1];

const NOW = new Date("2026-01-01T00:00:00.000Z");
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "cj-wave8-vv-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));

  tempDirs.push(dir);

  return dir;
}

function git(repo: string, args: readonly string[]) {
  // oxlint-disable-next-line sonarjs/no-os-command-from-path -- test fixture requires the local git binary
  execFileSync("git", args, { cwd: repo, stdio: "ignore" });
}

function commitAll(repo: string, message: string) {
  git(repo, ["add", "."]);
  git(repo, [
    "-c",
    "user.name=wave8",
    "-c",
    "user.email=wave8@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    message,
  ]);
}

const DEFAULT_REPO_FILES = { "a.js": "const a = 1;\n" };

function makeRepo(files: { [relative: string]: string } = DEFAULT_REPO_FILES) {
  const dir = makeTempDir("cj-wave8-repo-");

  // oxlint-disable-next-line sonarjs/no-os-command-from-path -- test fixture requires the local git binary
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });

  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(dir, relative);

    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf-8");
  }

  git(dir, ["add", "."]);
  git(dir, [
    "-c",
    "user.name=wave8",
    "-c",
    "user.email=wave8@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    "init",
  ]);

  return { dir, environment: collectEnvironment({ cwd: dir }) };
}

function stageConfig(overrides: MergeOverride = {}) {
  const base = mergeConfig(DEFAULT_CONFIG, {
    strict: true,
    corpus: { includeTargetBundle: false },
    detect: {
      failOnWarnings: true,
      maxGrowthPercent: 100,
      baseline: {
        enabled: false,
        path: "packages/verification/src/vv/baselines/detection.json",
        failOnDrift: false,
      },
    },
    verify: {
      differential: true,
      idempotent: true,
      deterministic: true,
      directives: true,
      parseOutput: true,
      minDifferentialCases: 1,
    },
    test: {
      timeoutMs: 10_000,
      minTests: 1,
      extraArgs: [],
      lanes: ["test/boundary"],
    },
    check: { enabled: true, lanes: ["check/syntax"] },
    validate: {
      enabled: true,
      lanes: ["validate/simulation"],
      simulation: { minExpectedCases: 1 },
    },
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
      replaySamples: 1,
      requireUpstream: ["detect", "test", "verify", "evaluate"],
    },
    acceptance: { allowWaivers: true, waivers: [] },
  });

  return mergeConfig(base, overrides);
}

const FOLD_CASE: CorpusCase = {
  id: "fold/hex",
  kind: "semantic",
  code: "(function () { return 0x10 * 2; })();",
  options: {},
  capabilities: {},
};

function okRunner(fileResults: readonly TestFileResult[] = []) {
  const runner: TestRunner = async ({ minTests = 0 } = {}) => ({
    status: "pass",
    summary: {
      total: 1,
      passed: 1,
      failed: 0,
      pending: 0,
      todo: 0,
      files: fileResults.length,
      minTests,
      success: true,
    },
    fileResults: [...fileResults],
    failedTests: [],
    command: ["fake"],
    exitCode: 0,
    timedOut: false,
    durationMs: 0,
    stdout: "",
    stderr: "",
    error: null,
  });

  return runner;
}

interface ContextOptions {
  dir: string;
  config?: ReturnType<typeof stageConfig>;
  cases?: readonly CorpusCase[];
  environment?: VvEnvironment;
  manifest?: EvidenceManifest | null;
  artifacts?: ArtifactMap | null;
  testRunner?: TestRunner;
}

function makeContext({
  dir,
  config = stageConfig(),
  cases = [],
  environment,
  manifest = null,
  artifacts,
  testRunner = okRunner(),
}: ContextOptions) {
  return createContext({
    cases,
    config,
    configHash: hashJson(config),
    corpusHash: hashCorpus(cases),
    cwd: dir,
    deobfuscateAsync: async (code) => code,
    testRunner,
    environment: environment ?? collectEnvironment({ cwd: dir }),
    manifest,
    artifacts,
    options: { now: () => NOW },
  });
}

function buildTestManifest({
  repo,
  environment,
  config = stageConfig(),
  cases = [],
  options = {},
}: {
  repo: string;
  environment: VvEnvironment;
  config?: ReturnType<typeof stageConfig>;
  cases?: readonly CorpusCase[];
  options?: { updateBaseline?: boolean };
}) {
  return buildManifest({
    command: "all",
    stages: ["detect", "test", "verify", "evaluate", "confirm", "accept"],
    cases,
    config,
    configHash: hashJson(config),
    corpusHash: hashCorpus(cases),
    cwd: repo,
    environment,
    now: () => NOW,
    options,
  });
}

function field(value: JsonValue | undefined, key: string) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? Reflect.get(value, key)
    : undefined;
}

function failuresOf(detail: JsonValue | undefined) {
  const failures = field(detail, "failures");

  return Array.isArray(failures) ? failures : [];
}

function hasFailureCode(detail: JsonValue | undefined, code: string) {
  return failuresOf(detail).some(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      Reflect.get(entry, "code") === code
  );
}

function hasFailureField(detail: JsonValue | undefined, name: string) {
  return failuresOf(detail).some(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      Reflect.get(entry, "field") === name
  );
}

function writeFloor(cwd: string, files: { [name: string]: number }) {
  const target = path.join(
    cwd,
    "packages",
    "verification",
    "src",
    "vv",
    "baselines",
    "test-files.json"
  );

  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    JSON.stringify({ schemaVersion: 1, files }),
    "utf-8"
  );
}

function configError(override: MergeOverride) {
  return () => validateConfig(mergeConfig(DEFAULT_CONFIG, override));
}

describe("protected acceptance criteria waivers", () => {
  it("rejects waivers targeting protected integrity criteria", () => {
    const protectedIds = [
      "evidence.complete",
      "evidence.binding",
      "evidence.chain",
      "requirements.traceability",
      "confirm.integrity",
      "clean.output-lint",
      "clean.acceptance",
      "clean.equivalence",
      "clean.prepare-equivalence",
    ];

    for (const criterion of protectedIds) {
      expect(
        configError({
          acceptance: {
            allowWaivers: true,
            waivers: [{ criterion, reason: "attempted bypass" }],
          },
        }),
        criterion
      ).toThrow(/protected criterion/);
    }
  });

  it("keeps ordinary optimization waivers valid in config", () => {
    expect(() =>
      validateConfig(
        mergeConfig(DEFAULT_CONFIG, {
          acceptance: {
            allowWaivers: true,
            waivers: [
              { criterion: "detect.clean", reason: "known false positive" },
            ],
          },
        })
      )
    ).not.toThrow();
  });

  it("never applies protected waivers at runtime and records them invalid", async () => {
    const ctx = makeContext({
      dir: makeTempDir(),
      config: stageConfig({
        check: { enabled: false, lanes: [] },
        validate: { enabled: false, lanes: [] },
        test: { lanes: [] },
        acceptance: {
          allowWaivers: true,
          waivers: [
            { criterion: "detect.clean", reason: "accepted risk" },
            { criterion: "clean.output-lint", reason: "attempted bypass" },
          ],
        },
      }),
    });
    const result = await runAccept(ctx);
    const detectClean = result.criteria.find(
      (entry) => entry.id === "detect.clean"
    );
    const cleanLint = result.criteria.find(
      (entry) => entry.id === "clean.output-lint"
    );

    expect(detectClean?.status).toBe("waived");
    expect(cleanLint?.status).toBe("fail");
    expect(cleanLint?.waiverInvalid).toBe(true);
    expect(result.verdict).toBe("REJECTED");
  });
});

describe("manifest chain and schema integrity", () => {
  it("binds the manifest digest into genesis and stage chain hashes", () => {
    const { dir, environment } = makeRepo();
    const config = stageConfig();
    const cases: CorpusCase[] = [];
    const configHash = hashJson(config);
    const corpusHash = hashCorpus(cases);
    const manifest = buildTestManifest({
      repo: dir,
      environment,
      config,
      cases,
    });
    const outDir = path.join(dir, ".vv-out");
    const writer = createEvidenceWriter({ outDir, configHash, corpusHash });

    writer.writeManifest(manifest);
    const written = writer.writeStage("detect", { status: "pass" });
    const chain = computeChain(
      { detect: written.result },
      {
        genesis: genesisHash({ configHash, corpusHash, manifest }),
        order: ["detect"],
      }
    );

    expect(written.chainHash).toBe(chain.chainHash);
    expect(chain.genesis).not.toBe(genesisHash({ configHash, corpusHash }));

    manifest.options = { ...manifest.options, note: "tampered" };
    const tampered = computeChain(
      { detect: written.result },
      {
        genesis: genesisHash({ configHash, corpusHash, manifest }),
        order: ["detect"],
      }
    );

    expect(tampered.chainHash).not.toBe(written.chainHash);
  });

  it("requires run-manifest.json before writing stages and forbids manifest rewrite", () => {
    const { dir, environment } = makeRepo();
    const config = stageConfig();
    const configHash = hashJson(config);
    const corpusHash = hashCorpus([]);
    const writer = createEvidenceWriter({
      outDir: path.join(dir, ".vv-out"),
      configHash,
      corpusHash,
    });

    expect(() => writer.writeStage("detect", { status: "pass" })).toThrow(
      "run-manifest.json must be written"
    );

    const manifest = buildTestManifest({
      repo: dir,
      environment,
      config,
    });

    writer.writeManifest(manifest);
    writer.writeStage("detect", { status: "pass" });

    expect(() => writer.writeManifest(manifest)).toThrow(
      "Cannot rewrite run-manifest.json"
    );
  });

  it("validates manifest schema and required binding fields on load", () => {
    const { dir, environment } = makeRepo();
    const config = stageConfig();
    const configHash = hashJson(config);
    const corpusHash = hashCorpus([]);
    const outDir = path.join(dir, ".vv-out");
    const manifest = buildTestManifest({ repo: dir, environment, config });
    const writer = createEvidenceWriter({ outDir, configHash, corpusHash });

    writer.writeManifest(manifest);

    const loaded = loadManifest(outDir);

    expect(loaded?.schemaVersion).toBe(1);
    expect(loaded?.contentHash).toBe(manifest.contentHash);

    const file = path.join(outDir, "run-manifest.json");

    const writeVariant = (mutate: (value: EvidenceManifest) => void) => {
      const document: EvidenceManifest = JSON.parse(
        fs.readFileSync(file, "utf-8")
      );

      mutate(document);
      fs.writeFileSync(file, JSON.stringify(document), "utf-8");
    };

    writeVariant((document) => {
      document.schemaVersion = 2;
    });

    expect(() => loadManifest(outDir)).toThrow(/schemaVersion must be 1/);

    writer.writeManifest(buildTestManifest({ repo: dir, environment, config }));
    writeVariant((document) => {
      delete document.runId;
    });

    expect(() => loadManifest(outDir)).toThrow(/runId/);

    writer.writeManifest(buildTestManifest({ repo: dir, environment, config }));
    writeVariant((document) => {
      delete document.contentHash;
    });

    expect(() => loadManifest(outDir)).toThrow(/contentHash/);

    writer.writeManifest(buildTestManifest({ repo: dir, environment, config }));
    writeVariant((document) => {
      const worktree = document.environment?.worktree;

      if (worktree) {
        worktree.available = false;
      }
    });

    expect(() => loadManifest(outDir)).toThrow(/worktree must be available/);
  });
});

describe("manifest binding fail-closed behavior", () => {
  it("fails confirm and accept when manifest binding fields are missing or unavailable", async () => {
    const { dir, environment } = makeRepo();
    const config = stageConfig();
    const manifest = buildTestManifest({ repo: dir, environment, config });

    manifest.contentHash = null;
    delete manifest.environment?.worktree;

    if (manifest.environment?.git) {
      manifest.environment.git.available = false;
      manifest.environment.git.commit = null;
    }

    const ctx = makeContext({
      dir,
      config,
      environment,
      manifest,
    });
    const confirm = await runConfirm(ctx);
    const gitCheck = confirm.checks.find(
      (entry) => entry.name === "git-binding"
    );
    const worktreeCheck = confirm.checks.find(
      (entry) => entry.name === "worktree-binding"
    );

    expect(confirm.status).toBe("fail");
    expect(gitCheck?.status).toBe("fail");
    expect(hasFailureCode(gitCheck?.detail, "missing-git")).toBe(true);
    expect(worktreeCheck?.status).toBe("fail");
    expect(hasFailureCode(worktreeCheck?.detail, "missing-content-hash")).toBe(
      true
    );
    expect(hasFailureCode(worktreeCheck?.detail, "missing-worktree")).toBe(
      true
    );

    const accept = await runAccept(ctx);
    const binding = accept.criteria.find(
      (entry) => entry.id === "evidence.binding"
    );

    expect(accept.verdict).toBe("REJECTED");
    expect(binding?.status).toBe("fail");
    expect(hasFailureCode(binding?.detail, "missing-git")).toBe(true);
    expect(hasFailureCode(binding?.detail, "missing-content-hash")).toBe(true);
    expect(hasFailureCode(binding?.detail, "missing-worktree")).toBe(true);
  });

  it("recomputes git and worktree binding at confirm and accept time", async () => {
    const { dir, environment } = makeRepo({ "a.js": "const a = 1;\n" });
    const config = stageConfig();
    const manifest = buildTestManifest({ repo: dir, environment, config });
    const ctx = makeContext({ dir, config, environment, manifest });

    fs.writeFileSync(path.join(dir, "a.js"), "const a = 2;\n", "utf-8");

    const confirm = await runConfirm(ctx);
    const worktreeCheck = confirm.checks.find(
      (entry) => entry.name === "worktree-binding"
    );
    const gitCheck = confirm.checks.find(
      (entry) => entry.name === "git-binding"
    );

    expect(worktreeCheck?.status).toBe("fail");
    expect(hasFailureCode(worktreeCheck?.detail, "content-hash-mismatch")).toBe(
      true
    );
    expect(gitCheck?.status).toBe("pass");

    const accept = await runAccept(ctx);
    const binding = accept.criteria.find(
      (entry) => entry.id === "evidence.binding"
    );

    expect(binding?.status).toBe("fail");
    expect(hasFailureField(binding?.detail, "contentHash")).toBe(true);

    git(dir, ["add", "a.js"]);
    git(dir, [
      "-c",
      "user.name=wave8",
      "-c",
      "user.email=wave8@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "second",
    ]);

    const afterCommit = await runConfirm(ctx);
    const commitCheck = afterCommit.checks.find(
      (entry) => entry.name === "git-binding"
    );

    expect(commitCheck?.status).toBe("fail");
    expect(hasFailureCode(commitCheck?.detail, "git-commit-mismatch")).toBe(
      true
    );
  });

  it("excludes intentional baseline updates only for --update-baseline runs", () => {
    const { dir } = makeRepo({
      "baseline.json": '{"version":1}\n',
      "a.js": "const a = 1;\n",
    });
    const config = stageConfig({
      detect: {
        baseline: { enabled: true, path: "baseline.json", failOnDrift: false },
      },
    });
    const configHash = hashJson(config);
    const corpusHash = hashCorpus([]);
    const envUpdate = collectEnvironment({ cwd: dir });
    const envFixed = collectEnvironment({ cwd: dir });
    const updateManifest = buildTestManifest({
      repo: dir,
      environment: envUpdate,
      config,
      options: { updateBaseline: true },
    });
    const fixedManifest = buildTestManifest({
      repo: dir,
      environment: envFixed,
      config,
      options: { updateBaseline: false },
    });

    const outputRoot = makeTempDir("cj-wave8-baseline-out-");

    createEvidenceWriter({
      outDir: path.join(outputRoot, "update"),
      configHash,
      corpusHash,
    }).writeManifest(updateManifest);
    createEvidenceWriter({
      outDir: path.join(outputRoot, "fixed"),
      configHash,
      corpusHash,
    }).writeManifest(fixedManifest);

    fs.writeFileSync(
      path.join(dir, "baseline.json"),
      '{"version":2}\n',
      "utf-8"
    );

    const updated = collectBindingEnvironment(
      dir,
      manifestBaselinePath(updateManifest)
    );

    expect(evaluateWorktreeBinding(updateManifest, updated.worktree).ok).toBe(
      true
    );

    const fixed = collectBindingEnvironment(
      dir,
      manifestBaselinePath(fixedManifest)
    );

    expect(evaluateWorktreeBinding(fixedManifest, fixed.worktree).ok).toBe(
      false
    );
  });
});

describe("worktree digest v2 revalidation", () => {
  function worktreeBinding(confirm: Awaited<ReturnType<typeof runConfirm>>) {
    return confirm.checks.find((entry) => entry.name === "worktree-binding");
  }

  function evidenceBinding(accept: Awaited<ReturnType<typeof runAccept>>) {
    return accept.criteria.find((entry) => entry.id === "evidence.binding");
  }

  it("keeps link entries stable across external target edits and rejects link text changes", async () => {
    const dir = makeTempDir("cj-wave8-link-repo-");
    const outside = makeTempDir("cj-wave8-link-outside-");
    const targetA = path.join(outside, "a.js");
    const targetB = path.join(outside, "b.js");

    fs.writeFileSync(targetA, "one\n");
    fs.writeFileSync(targetB, "one\n");
    // oxlint-disable-next-line sonarjs/no-os-command-from-path -- test fixture requires the local git binary
    execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
    fs.writeFileSync(path.join(dir, "a.js"), "const a = 1;\n");
    fs.symlinkSync(targetA, path.join(dir, "link.js"));
    commitAll(dir, "init");

    const environment = collectEnvironment({ cwd: dir });
    const config = stageConfig();
    const manifest = buildTestManifest({ repo: dir, environment, config });
    const ctx = makeContext({ dir, config, environment, manifest });

    fs.writeFileSync(targetA, "two\n");

    const acceptedConfirm = await runConfirm(ctx);

    expect(worktreeBinding(acceptedConfirm)?.status).toBe("pass");
    expect(evidenceBinding(await runAccept(ctx))?.status).toBe("pass");

    fs.rmSync(path.join(dir, "link.js"));
    fs.symlinkSync(targetB, path.join(dir, "link.js"));

    const rejectedConfirm = await runConfirm(ctx);
    const check = worktreeBinding(rejectedConfirm);

    expect(check?.status).toBe("fail");
    expect(hasFailureCode(check?.detail, "content-hash-mismatch")).toBe(true);

    const rejectedAccept = await runAccept(ctx);
    const binding = evidenceBinding(rejectedAccept);

    expect(rejectedAccept.verdict).toBe("REJECTED");
    expect(binding?.status).toBe("fail");
    expect(hasFailureField(binding?.detail, "contentHash")).toBe(true);
  });

  it("rejects swapping a file containing symlink:x with a symlink to x", async () => {
    const { dir, environment } = makeRepo({ entry: "symlink:x" });
    const config = stageConfig();
    const manifest = buildTestManifest({ repo: dir, environment, config });
    const ctx = makeContext({ dir, config, environment, manifest });

    expect(worktreeBinding(await runConfirm(ctx))?.status).toBe("pass");
    expect(evidenceBinding(await runAccept(ctx))?.status).toBe("pass");

    fs.rmSync(path.join(dir, "entry"));
    fs.symlinkSync("x", path.join(dir, "entry"));

    const confirm = await runConfirm(ctx);
    const check = worktreeBinding(confirm);

    expect(check?.status).toBe("fail");
    expect(hasFailureCode(check?.detail, "content-hash-mismatch")).toBe(true);

    const accept = await runAccept(ctx);
    const binding = evidenceBinding(accept);

    expect(accept.verdict).toBe("REJECTED");
    expect(binding?.status).toBe("fail");
    expect(hasFailureField(binding?.detail, "contentHash")).toBe(true);
  });

  it("rejects old v1 worktree digest evidence at confirm and accept", async () => {
    const { dir, environment } = makeRepo();
    const config = stageConfig();
    const manifest = buildTestManifest({ repo: dir, environment, config });

    expect(
      worktreeBinding(
        await runConfirm(makeContext({ dir, config, environment, manifest }))
      )?.status
    ).toBe("pass");

    for (const version of [undefined, "cj-worktree-v1"]) {
      const stale: EvidenceManifest = structuredClone(manifest);
      const worktree = stale.environment?.worktree;

      if (worktree) {
        if (version === undefined) {
          delete worktree.digestVersion;
        } else {
          Reflect.set(worktree, "digestVersion", version);
        }
      }

      const ctx = makeContext({
        dir,
        config,
        environment,
        manifest: stale,
      });
      const confirm = await runConfirm(ctx);
      const check = worktreeBinding(confirm);

      expect(check?.status).toBe("fail");
      expect(
        hasFailureCode(check?.detail, "worktree-digest-version-mismatch")
      ).toBe(true);

      const accept = await runAccept(ctx);
      const binding = evidenceBinding(accept);

      expect(accept.verdict).toBe("REJECTED");
      expect(binding?.status).toBe("fail");
      expect(
        hasFailureCode(binding?.detail, "worktree-digest-version-mismatch")
      ).toBe(true);
    }
  });

  it("rejects stage artifacts from a different worktree digest version", async () => {
    const { dir, environment } = makeRepo();
    const config = stageConfig();
    const cases: CorpusCase[] = [];
    const configHash = hashJson(config);
    const corpusHash = hashCorpus(cases);
    const manifest = buildTestManifest({
      repo: dir,
      environment,
      config,
      cases,
    });
    const outDir = makeTempDir("cj-wave8-digest-artifacts-");
    const writer = createEvidenceWriter({ outDir, configHash, corpusHash });

    writer.writeManifest(manifest);

    const meta = {
      schemaVersion: 1,
      configHash,
      corpusHash,
      toolVersion: null,
    };
    const artifacts: ArtifactMap = {};

    for (const stage of ["detect", "test", "verify", "evaluate"] as const) {
      artifacts[stage] = writer.writeStage(stage, {
        status: "pass",
        meta,
      }).result;
    }

    const freshCtx = makeContext({
      dir,
      config,
      environment,
      manifest,
      artifacts,
    });
    const freshConfirm = await runConfirm(freshCtx);

    expect(
      freshConfirm.checks.find((entry) => entry.name === "artifact-binding")
        ?.status
    ).toBe("pass");
    expect(evidenceBinding(await runAccept(freshCtx))?.status).toBe("pass");

    for (const stage of ["detect", "test", "verify", "evaluate"] as const) {
      const evidence = artifacts[stage]?.evidence;

      if (evidence) {
        delete evidence.worktreeDigestVersion;
      }
    }

    const staleCtx = makeContext({
      dir,
      config,
      environment,
      manifest,
      artifacts,
    });
    const confirm = await runConfirm(staleCtx);
    const bindingCheck = confirm.checks.find(
      (entry) => entry.name === "artifact-binding"
    );

    expect(bindingCheck?.status).toBe("fail");
    expect(
      hasFailureCode(bindingCheck?.detail, "worktree-digest-version-mismatch")
    ).toBe(true);

    const accept = await runAccept(staleCtx);
    const binding = evidenceBinding(accept);

    expect(accept.verdict).toBe("REJECTED");
    expect(binding?.status).toBe("fail");
    expect(
      hasFailureCode(binding?.detail, "worktree-digest-version-mismatch")
    ).toBe(true);
  });

  it("rejects path escape during confirm and accept revalidation", async () => {
    const root = makeTempDir("cj-wave8-escape-root-");
    const repo = path.join(root, "repo");
    const outside = path.join(root, "outside");

    fs.mkdirSync(path.join(repo, "linked"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(repo, "linked", "secret.js"), "const a = 1;\n");
    fs.writeFileSync(path.join(outside, "secret.js"), "const a = 1;\n");
    // oxlint-disable-next-line sonarjs/no-os-command-from-path -- test fixture requires the local git binary
    execFileSync("git", ["init", "-q"], { cwd: repo, stdio: "ignore" });
    commitAll(repo, "init");

    const environment = collectEnvironment({ cwd: repo });
    const config = stageConfig();
    const manifest = buildTestManifest({ repo, environment, config });
    const ctx = makeContext({ dir: repo, config, environment, manifest });

    expect(worktreeBinding(await runConfirm(ctx))?.status).toBe("pass");

    fs.rmSync(path.join(repo, "linked"), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(repo, "linked"));

    const confirm = await runConfirm(ctx);
    const check = worktreeBinding(confirm);

    expect(check?.status).toBe("fail");
    expect(hasFailureCode(check?.detail, "worktree-entry-issue")).toBe(true);
    expect(hasFailureCode(check?.detail, "content-hash-mismatch")).toBe(true);

    const accept = await runAccept(ctx);
    const binding = evidenceBinding(accept);

    expect(accept.verdict).toBe("REJECTED");
    expect(binding?.status).toBe("fail");
    expect(hasFailureCode(binding?.detail, "worktree-entry-issue")).toBe(true);
    expect(hasFailureField(binding?.detail, "contentHash")).toBe(true);
  });

  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
    "rejects read failure during confirm and accept revalidation",
    async () => {
      const { dir, environment } = makeRepo({
        "a.js": "const a = 1;\n",
      });
      const config = stageConfig();
      const manifest = buildTestManifest({ repo: dir, environment, config });
      const ctx = makeContext({ dir, config, environment, manifest });

      expect(worktreeBinding(await runConfirm(ctx))?.status).toBe("pass");

      const target = path.join(dir, "a.js");

      fs.chmodSync(target, 0o000);

      try {
        const confirm = await runConfirm(ctx);
        const check = worktreeBinding(confirm);

        expect(check?.status).toBe("fail");
        expect(hasFailureCode(check?.detail, "worktree-entry-issue")).toBe(
          true
        );
        expect(hasFailureCode(check?.detail, "content-hash-mismatch")).toBe(
          true
        );

        const accept = await runAccept(ctx);
        const binding = evidenceBinding(accept);

        expect(accept.verdict).toBe("REJECTED");
        expect(binding?.status).toBe("fail");
        expect(hasFailureCode(binding?.detail, "worktree-entry-issue")).toBe(
          true
        );
        expect(hasFailureField(binding?.detail, "contentHash")).toBe(true);
      } finally {
        fs.chmodSync(target, 0o600);
      }
    }
  );
});

describe("config validation holes", () => {
  it("requires schemaVersion to be exactly 1", () => {
    expect(configError({ schemaVersion: 0 })).toThrow(
      "schemaVersion must be 1"
    );
    expect(configError({ schemaVersion: 2 })).toThrow(
      "schemaVersion must be 1"
    );
  });

  it("requires an ordered non-empty upstream stage subset", () => {
    expect(configError({ confirm: { requireUpstream: [] } })).toThrow(
      "must not be empty"
    );
    expect(
      configError({ confirm: { requireUpstream: ["detect", "confirm"] } })
    ).toThrow("non-upstream");
    expect(configError({ confirm: { requireUpstream: ["accept"] } })).toThrow(
      "non-upstream"
    );
    expect(
      configError({ confirm: { requireUpstream: ["verify", "detect"] } })
    ).toThrow("ordered");
    expect(() =>
      validateConfig(
        mergeConfig(DEFAULT_CONFIG, {
          confirm: { requireUpstream: ["detect", "verify"] },
        })
      )
    ).not.toThrow();
  });

  it("rejects absolute and escaping baseline paths", () => {
    for (const baselinePath of [
      "/absolute/baseline.json",
      "../escape.json",
      "packages/../../escape.json",
      "C:\\escape.json",
      "",
      ".",
    ]) {
      expect(
        configError({
          detect: { baseline: { path: baselinePath } },
        }),
        baselinePath
      ).toThrow("contained repo-relative path");
    }

    expect(() =>
      validateConfig(
        mergeConfig(DEFAULT_CONFIG, {
          detect: {
            baseline: { path: "packages/verification/src/vv/baselines/x.json" },
          },
        })
      )
    ).not.toThrow();
  });

  it("rejects invalid waiver dates and unknown waiver keys", () => {
    const waiver = (entryJson: string) =>
      configError({
        acceptance: {
          allowWaivers: true,
          waivers: JSON.parse(`[${entryJson}]`),
        },
      });

    expect(() =>
      validateConfig(
        mergeConfig(DEFAULT_CONFIG, {
          acceptance: {
            allowWaivers: true,
            waivers: [
              { criterion: "detect.clean", reason: "ok", expires: null },
            ],
          },
        })
      )
    ).not.toThrow();
    expect(
      waiver(
        '{"criterion":"detect.clean","reason":"ok","expires":"2026-12-31T00:00:00.000Z"}'
      )
    ).not.toThrow();
    expect(
      waiver(
        '{"criterion":"detect.clean","reason":"ok","expires":"not-a-date"}'
      )
    ).toThrow("valid ISO date");
    expect(
      waiver(
        '{"criterion":"detect.clean","reason":"ok","expires":"2026-02-30T00:00:00Z"}'
      )
    ).toThrow("valid ISO date");
    expect(
      waiver('{"criterion":"detect.clean","reason":"ok","expires":123}')
    ).toThrow("string or null");
    expect(
      waiver('{"criterion":"detect.clean","reason":"ok","approver":"someone"}')
    ).toThrow("Unknown waiver key");
  });

  it("requires non-empty enabled lane lists and positive coverage floors", () => {
    expect(configError({ check: { enabled: true, lanes: [] } })).toThrow(
      "check.lanes must not be empty"
    );
    expect(configError({ validate: { enabled: true, lanes: [] } })).toThrow(
      "validate.lanes must not be empty"
    );
    expect(configError({ test: { lanes: [] } })).toThrow(
      "test.lanes must not be empty"
    );
    expect(configError({ test: { minTests: 0 } })).toThrow(
      "minTests must be an integer >= 1"
    );
    expect(configError({ verify: { minDifferentialCases: 0 } })).toThrow(
      "minDifferentialCases must be an integer >= 1"
    );
    expect(configError({ evaluate: { thresholds: { minCases: 0 } } })).toThrow(
      "minCases must be an integer >= 1"
    );

    expect(() =>
      validateConfig(
        mergeConfig(DEFAULT_CONFIG, {
          check: { enabled: false, lanes: [] },
          validate: { enabled: false, lanes: [] },
        })
      )
    ).not.toThrow();
  });
});

describe("coverage floors and disabled stages fail closed", () => {
  it("fails test stage on zero minTests or empty lanes", async () => {
    const cwd = makeTempDir("cj-wave8-test-");
    const fixtureFile = "packages/verification/src/a.test.ts";
    const fileResult = {
      name: fixtureFile,
      status: "pass",
      tests: 1,
      failed: 0,
    };

    const fixturePath = path.join(cwd, fixtureFile);
    fs.mkdirSync(path.dirname(fixturePath), { recursive: true });
    fs.writeFileSync(fixturePath, "// test file fixture\n", "utf-8");
    writeFloor(cwd, { [fixtureFile]: 1 });

    const passing = await runTest(
      makeContext({
        dir: cwd,
        config: stageConfig({
          test: { minTests: 1, lanes: ["test/boundary"] },
        }),
        testRunner: okRunner([fileResult]),
      })
    );

    expect(passing.status).toBe("pass");

    const zeroFloor = await runTest(
      makeContext({
        dir: cwd,
        config: stageConfig({
          test: { minTests: 0, lanes: ["test/boundary"] },
        }),
        testRunner: okRunner([fileResult]),
      })
    );

    expect(zeroFloor.status).toBe("fail");
    expect(Reflect.get(zeroFloor.summary, "minTestsValid")).toBe(false);
    expect(zeroFloor.summary.enoughTests).toBe(false);

    const noLanes = await runTest(
      makeContext({
        dir: cwd,
        config: stageConfig({ test: { minTests: 1, lanes: [] } }),
        testRunner: okRunner([fileResult]),
      })
    );

    expect(noLanes.status).toBe("fail");
    expect(noLanes.summary.lanes.configured).toBe(0);
    expect(noLanes.summary.lanes.enabled).toBe(true);
  });

  it("fails verify stage on zero differential floor or enabled empty lanes", async () => {
    const cases = [FOLD_CASE];
    const zeroFloor = await runVerify(
      makeContext({
        dir: makeTempDir(),
        cases,
        config: stageConfig({
          verify: { minDifferentialCases: 0 },
          validate: { enabled: false, lanes: [] },
        }),
      })
    );

    expect(zeroFloor.status).toBe("fail");
    expect(zeroFloor.coverage.ok).toBe(false);
    expect(Reflect.get(zeroFloor.coverage, "validMinimum")).toBe(false);

    const emptyLanes = await runVerify(
      makeContext({
        dir: makeTempDir(),
        cases,
        config: stageConfig({
          validate: { enabled: true, lanes: [] },
        }),
      })
    );

    expect(emptyLanes.status).toBe("fail");
    expect(emptyLanes.summary.validations.enabled).toBe(true);
  });

  it("fails skipped evaluate thresholds even outside strict mode and rejects minCases 0", async () => {
    const nonStrict = await runEvaluate(
      makeContext({
        dir: makeTempDir(),
        cases: [FOLD_CASE],
        config: stageConfig({ strict: false }),
      })
    );

    expect(nonStrict.status).toBe("fail");
    expect(nonStrict.summary.thresholds.skipped).toBeGreaterThan(0);

    const zeroCases = await runEvaluate(
      makeContext({
        dir: makeTempDir(),
        cases: [FOLD_CASE],
        config: stageConfig({
          evaluate: { thresholds: { minCases: 0 } },
        }),
      })
    );
    const minCases = zeroCases.thresholds.find(
      (entry) => entry.id === "minCases"
    );

    expect(zeroCases.status).toBe("fail");
    expect(minCases?.status).toBe("fail");
    expect(minCases?.detail).toBe("invalid minimum");
  });

  it("does not count disabled or skipped requirements and criteria as passing", async () => {
    const disabledConfig = stageConfig({
      check: { enabled: false, lanes: [] },
      validate: { enabled: false, lanes: [] },
      test: { lanes: [] },
    });
    const confirm = await runConfirm(
      makeContext({ dir: makeTempDir(), config: disabledConfig })
    );
    const requirement = (id: string) =>
      confirm.requirements?.find((entry) => entry.id === id);

    for (const id of [
      "VV-CHECK-1",
      "VV-TEST-1",
      "VV-VALIDATE-1",
      "VV-CLEAN-1",
      "VV-CLEAN-2",
    ]) {
      expect(requirement(id)?.status, id).not.toBe("pass");
    }

    expect(field(requirement("VV-CHECK-1")?.evidence, "enabled")).toBe(false);
    expect(field(requirement("VV-VALIDATE-1")?.evidence, "enabled")).toBe(
      false
    );

    const skippedArtifacts = {
      detect: {
        status: "pass",
        summary: {
          checks: { total: 1, passed: 1, failed: 0, skipped: 1, missing: 0 },
        },
      },
      test: {
        status: "pass",
        summary: {
          lanes: { total: 1, passed: 1, failed: 0, skipped: 1, missing: 0 },
        },
      },
      verify: {
        status: "pass",
        cases: [],
        summary: {
          validations: {
            total: 1,
            passed: 1,
            failed: 0,
            skipped: 1,
            missing: 0,
          },
        },
      },
    };
    const skippedConfirm = await runConfirm(
      makeContext({ dir: makeTempDir(), artifacts: skippedArtifacts })
    );

    for (const id of ["VV-CHECK-1", "VV-TEST-1", "VV-VALIDATE-1"]) {
      const row = skippedConfirm.requirements?.find((entry) => entry.id === id);

      expect(row?.status, id).toBe("fail");
      expect(field(row?.evidence, "skipped"), id).toBe(1);
    }

    const evidenceRequirement = skippedConfirm.requirements?.find(
      (entry) => entry.id === "VV-EVID-1"
    );

    expect(
      skippedConfirm.checks.some((entry) => entry.name === "git-binding")
    ).toBe(true);
    expect(field(evidenceRequirement?.evidence, "required")).toBe(10);
    expect(evidenceRequirement?.status).not.toBe("pass");

    const disabledAccept = await runAccept(
      makeContext({ dir: makeTempDir(), config: disabledConfig })
    );
    const criterion = (id: string) =>
      disabledAccept.criteria.find((entry) => entry.id === id);

    for (const id of [
      "check.categories",
      "test.categories",
      "validate.categories",
      "clean.output-lint",
      "clean.acceptance",
      "clean.equivalence",
      "clean.prepare-equivalence",
    ]) {
      expect(criterion(id)?.status, id).toBe("fail");
    }

    const skippedAccept = await runAccept(
      makeContext({
        dir: makeTempDir(),
        artifacts: skippedArtifacts,
        config: stageConfig(),
      })
    );

    for (const id of [
      "check.categories",
      "test.categories",
      "validate.categories",
    ]) {
      const entry = skippedAccept.criteria.find((item) => item.id === id);

      expect(entry?.status, id).toBe("fail");
      expect(field(entry?.detail, "skipped"), id).toBe(1);
    }
  });
});

describe("evidence path containment", () => {
  it("rejects symlink parent and target escapes in writeText", () => {
    const root = makeTempDir("cj-wave8-symlink-");
    const outDir = path.join(root, "out");
    const outside = path.join(root, "outside");

    fs.mkdirSync(outDir, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const writer = createEvidenceWriter({
      outDir,
      configHash: "config",
      corpusHash: "corpus",
    });

    fs.symlinkSync(outside, path.join(outDir, "link"), "dir");

    expect(() => writer.writeText("link/escape.txt", "x")).toThrow(
      "Invalid evidence file name"
    );
    expect(fs.existsSync(path.join(outside, "escape.txt"))).toBe(false);

    fs.writeFileSync(path.join(outside, "secret.txt"), "original", "utf-8");
    fs.symlinkSync(
      path.join(outside, "secret.txt"),
      path.join(outDir, "target.txt")
    );

    expect(() => writer.writeText("target.txt", "overwritten")).toThrow(
      "Invalid evidence file name"
    );
    expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf-8")).toBe(
      "original"
    );

    const target = writer.writeText("nested.txt", "ok");

    expect(target).toBe(path.join(outDir, "nested.txt"));
    expect(fs.readFileSync(target, "utf-8")).toBe("ok");
  });
});

describe("shared entry points", () => {
  it("still expose the stage runners used above", async () => {
    const result = await runAccept(makeContext({ dir: makeTempDir() }));
    const confirm = await runConfirm(makeContext({ dir: makeTempDir() }));

    expect(result.verdict).toBe("REJECTED");
    expect(confirm.status).toBe("fail");
  });
});
