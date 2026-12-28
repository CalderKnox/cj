import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { deobfuscateAsync } from "cj";
import { afterAll, describe, expect, it } from "vitest";

import { parseVvArgs, runVvCli } from "./vv/cli.js";
import type { VvConfig } from "./vv/config.js";
import { DEFAULT_CONFIG, mergeConfig } from "./vv/config.js";
import type { CorpusCase } from "./vv/corpus/index.js";
import { hashCorpus } from "./vv/corpus/index.js";
import type {
  ArtifactCheck,
  ArtifactCriterion,
  EvidenceManifest,
  StageArtifact,
} from "./vv/evidence.js";
import {
  collectBindingEnvironment,
  computePayloadHash,
  createEvidenceWriter,
} from "./vv/evidence.js";
import { collectEnvironment } from "./vv/harness/environment.js";
import type { VvEnvironment } from "./vv/harness/environment.js";
import { hashJson, sha256 } from "./vv/harness/stable.js";
import type { TestRunner } from "./vv/harness/test-runner.js";
import { renderMarkdown } from "./vv/report.js";
import { buildManifest, createContext, runStages } from "./vv/run.js";
import { runScoreboardCli } from "./vv/scoreboard.js";
import { STAGE_ORDER, stageFile } from "./vv/stage-order.js";
import type { StageName } from "./vv/stage-order.js";

const NOW = new Date("2026-02-01T00:00:00.000Z");
const LATER = new Date("2026-03-01T00:00:00.000Z");

const ENVIRONMENT: VvEnvironment = {
  node: "v-test",
  platform: "test",
  arch: "test",
  timezone: "UTC",
  package: { name: "cj", version: "test" },
  toolVersions: {},
  git: { available: false, commit: null, branch: null, dirty: null },
};

const FOLD_CASE: CorpusCase = {
  id: "fold/hex",
  kind: "semantic",
  code: "(function () { return 0x10 * 2; })();",
  options: {},
  capabilities: {},
};

const SECOND_CASE: CorpusCase = {
  id: "fold/string",
  kind: "semantic",
  code: "(function () { return 0x10 + 1; })();",
  options: {},
  capabilities: {},
};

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

function readJson<T>(file: string) {
  // SAFETY: tests parse JSON documents written by the CLI under test; each
  // call site supplies the shape it asserts on.
  return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
}

function parseJson<T>(text: string) {
  // SAFETY: tests parse JSON emitted on stdout by the CLI under test; each
  // call site supplies the shape it asserts on.
  return JSON.parse(text) as T;
}

function checkStatus(result: StageArtifact | undefined, name: string) {
  const checks: unknown = result?.checks;

  if (!Array.isArray(checks)) {
    return null;
  }

  for (const entry of checks) {
    if (
      typeof entry === "object" &&
      entry !== null &&
      Reflect.get(entry, "name") === name
    ) {
      const status: unknown = Reflect.get(entry, "status");

      return typeof status === "string" ? status : null;
    }
  }

  return null;
}

function numericField(value: StageArtifact | undefined, ...path: string[]) {
  let current: unknown = value;

  for (const key of path) {
    current =
      typeof current === "object" && current !== null
        ? Reflect.get(current, key)
        : undefined;
  }

  return typeof current === "number" ? current : null;
}

function failuresFromEntry(
  entry: ArtifactCheck | ArtifactCriterion | undefined
) {
  const detail =
    typeof entry === "object" && entry !== null
      ? Reflect.get(entry, "detail")
      : undefined;
  const failures =
    typeof detail === "object" && detail !== null
      ? Reflect.get(detail, "failures")
      : undefined;

  return Array.isArray(failures) ? failures : [];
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
      lanes: ["test/module"],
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
  fileResults: [
    {
      name: "packages/verification/src/semantics-random.test.ts",
      status: "pass",
      tests: 1,
      failed: 0,
    },
    {
      name: "packages/verification/src/target.test.ts",
      status: "pass",
      tests: 1,
      failed: 0,
    },
  ],
  failedTests: [],
  command: ["fake-vitest"],
  exitCode: 0,
  timedOut: false,
  durationMs: 0.5,
  stdout: "",
  stderr: "",
  error: null,
});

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

function prepareCwd(config = makeConfig()) {
  const cwd = makeTempDir("cj-wave8-vv-cli-");

  fs.mkdirSync(path.join(cwd, "packages", "verification", "src", "vv"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(cwd, "packages", "verification", "src", "vv", "config.json"),
    `${JSON.stringify(config, null, 2)}\n`
  );
  fs.mkdirSync(
    path.join(cwd, "packages", "verification", "src", "vv", "baselines"),
    { recursive: true }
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
      files: {
        "packages/verification/src/semantics-random.test.ts": 1,
        "packages/verification/src/target.test.ts": 1,
      },
    })}\n`
  );

  return cwd;
}

function git(cwd: string, args: string[]) {
  // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
  execFileSync("git", args, { cwd });
}

function prepareGitCwd(config = makeConfig()) {
  const cwd = prepareCwd(config);

  fs.writeFileSync(path.join(cwd, ".gitignore"), ".vv/\n");
  git(cwd, ["init", "-q"]);
  git(cwd, ["config", "user.email", "wave8@example.invalid"]);
  git(cwd, ["config", "user.name", "Wave Eight"]);
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-q", "-m", "init"]);

  return cwd;
}

function depsFor(
  cwd: string,
  {
    cases = [FOLD_CASE],
    environment = ENVIRONMENT,
    deobfuscate = deobfuscateAsync,
  }: {
    cases?: CorpusCase[];
    environment?: VvEnvironment;
    deobfuscate?: typeof deobfuscateAsync;
  } = {}
) {
  return {
    cwd,
    environment,
    now: () => NOW,
    testRunner: okRunner,
    deobfuscateAsync: deobfuscate,
    loadCorpus: async () => ({
      cases,
      source: "test",
      corpusHash: hashCorpus(cases),
    }),
  };
}

interface WorkflowOptions {
  cases?: CorpusCase[];
  config?: VvConfig;
  cwd?: string;
  deobfuscate?: typeof deobfuscateAsync;
  environment?: VvEnvironment;
  now?: () => Date;
  stages?: readonly StageName[];
  updateBaseline?: boolean;
}

async function runWorkflow({
  cases = [FOLD_CASE],
  config = makeConfig(),
  cwd = makeTempDir("cj-wave8-vv-workflow-"),
  deobfuscate = deobfuscateAsync,
  environment = ENVIRONMENT,
  now = () => NOW,
  stages = STAGE_ORDER,
  updateBaseline = false,
}: WorkflowOptions = {}) {
  const outDir = makeTempDir("cj-wave8-vv-out-");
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
    now,
    options: { updateBaseline },
  });
  const writer = createEvidenceWriter({
    outDir,
    configHash,
    corpusHash,
  });

  writer.writeManifest(manifest);

  const ctx = createContext({
    cases,
    config,
    configHash,
    corpusHash,
    cwd,
    deobfuscateAsync: deobfuscate,
    testRunner: okRunner,
    environment,
    manifest,
    writer,
    options: { now, updateBaseline },
  });
  // SAFETY: runStages records one StageArtifact per requested stage keyed by
  // the stage name; callers only read stages they requested.
  const results = (await runStages(ctx, stages)) as Record<
    string,
    StageArtifact
  >;

  return { ctx, results, outDir, manifest, configHash, corpusHash };
}

describe("V&V CLI skip and stale evidence hardening", () => {
  it("rejects --skip for non-all commands and required stages in all", async () => {
    expect(() => parseVvArgs(["detect", "--skip", "detect"])).toThrow(
      "--skip is only supported"
    );

    const cwd = prepareCwd();
    const io = makeIo();
    const nonAll = await runVvCli(
      ["detect", "--skip", "detect", "--out", path.join(cwd, "run")],
      io,
      depsFor(cwd)
    );

    expect(nonAll).toBe(2);
    expect(io.stderrText()).toContain("--skip is only supported");

    for (const skip of ["detect", "test", "accept"]) {
      const skipIo = makeIo();
      const code = await runVvCli(
        ["all", "--skip", skip, "--out", path.join(cwd, `skip-${skip}`)],
        skipIo,
        depsFor(cwd)
      );

      expect(code, skip).toBe(2);
      expect(skipIo.stderrText(), skip).toContain("cannot skip required");
    }
  });

  it("marks partial all runs as non-passing and reports skipped stages", async () => {
    const cwd = prepareGitCwd();
    const outDir = path.join(cwd, "partial");
    const io = makeIo();
    const code = await runVvCli(
      ["all", "--out", outDir, "--skip", "confirm"],
      io,
      depsFor(cwd, { environment: collectEnvironment({ cwd }) })
    );

    expect(code).toBe(1);

    const manifest = readJson<{ stages: string[] }>(
      path.join(outDir, "run-manifest.json")
    );

    expect(manifest.stages).toEqual(
      STAGE_ORDER.filter((stage) => stage !== "confirm")
    );
    expect(fs.existsSync(path.join(outDir, "05-confirm.json"))).toBe(false);

    const summary = fs.readFileSync(path.join(outDir, "summary.md"), "utf-8");

    expect(summary).toContain("Partial run: skipped confirm");
    expect(summary).toContain("| 确认 confirm | SKIPPED |");
  });

  it("removes stale stage artifacts when --force reuses a directory", async () => {
    const cwd = prepareGitCwd();
    const outDir = path.join(cwd, "reuse");

    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(
      path.join(outDir, "06-accept.json"),
      `${JSON.stringify({ status: "pass", verdict: "ACCEPTED" })}\n`
    );
    fs.writeFileSync(path.join(outDir, "05-confirm.json"), "{}\n");
    fs.writeFileSync(path.join(outDir, "keep.txt"), "keep\n");

    const code = await runVvCli(
      ["detect", "--out", outDir, "--force"],
      makeIo(),
      depsFor(cwd, { environment: collectEnvironment({ cwd }) })
    );

    expect(code).toBe(0);
    expect(fs.existsSync(path.join(outDir, "06-accept.json"))).toBe(false);
    expect(fs.existsSync(path.join(outDir, "05-confirm.json"))).toBe(false);
    expect(fs.existsSync(path.join(outDir, "01-detect.json"))).toBe(true);
    expect(fs.readFileSync(path.join(outDir, "keep.txt"), "utf-8")).toBe(
      "keep\n"
    );
  });

  it("binds the default report directory to the manifest runId across a clock tick", async () => {
    const cwd = prepareGitCwd();
    let calls = 0;
    const tickingNow = () => {
      const value = calls === 0 ? NOW : LATER;
      calls += 1;
      return value;
    };
    const io = makeIo();
    const code = await runVvCli(["detect", "--json"], io, {
      ...depsFor(cwd, { environment: collectEnvironment({ cwd }) }),
      now: tickingNow,
    });

    expect(code).toBe(0);
    expect(io.stderrText()).toBe("");

    const reports = path.join(cwd, ".vv", "reports");
    const directories = fs.readdirSync(reports);

    expect(directories).toEqual([NOW.toISOString().replaceAll(/[:.]/g, "-")]);

    const manifest = readJson<{ runId: string; startedAt: string }>(
      path.join(reports, directories[0] ?? "", "run-manifest.json")
    );

    expect(manifest.runId).toBe(directories[0]);
    expect(manifest.startedAt).toBe(NOW.toISOString());
  }, 30_000);
});

describe("V&V standalone evidence persistence", () => {
  it("persists accept and confirm artifacts, manifest options and summary", async () => {
    const cwd = prepareGitCwd();
    const outDir = path.join(cwd, ".vv", "run");
    const deps = depsFor(cwd, { environment: collectEnvironment({ cwd }) });

    const firstCode = await runVvCli(["all", "--out", outDir], makeIo(), deps);

    expect(firstCode).toBeLessThan(2);

    const acceptIo = makeIo();
    const acceptCode = await runVvCli(
      [
        "accept",
        "--out",
        outDir,
        "--approver",
        "Risk Board",
        "--note",
        "ship | now",
        "--json",
      ],
      acceptIo,
      deps
    );

    expect(acceptCode).toBeLessThan(2);

    const accept = readJson<StageArtifact & { approver: string; note: string }>(
      path.join(outDir, "06-accept.json")
    );
    const confirm = readJson<StageArtifact>(
      path.join(outDir, "05-confirm.json")
    );

    expect(accept.approver).toBe("Risk Board");
    expect(accept.note).toBe("ship | now");
    expect(accept.verdict).toBeDefined();
    expect(
      accept.criteria?.find((entry) => entry.id === "evidence.chain")?.status
    ).toBe("pass");
    expect(accept.evidence?.payloadHash).toBe(computePayloadHash(accept));
    expect(accept.evidence?.chainHash).toBe(
      sha256(
        `${confirm.evidence?.chainHash ?? ""}:${accept.evidence?.payloadHash ?? ""}`
      )
    );

    const manifest = readJson<{
      options: { approver: string; note: string };
      stages: string[];
    }>(path.join(outDir, "run-manifest.json"));

    expect(manifest.options.approver).toBe("Risk Board");
    expect(manifest.options.note).toBe("ship | now");
    expect(manifest.stages).toEqual(STAGE_ORDER);

    const summary = fs.readFileSync(path.join(outDir, "summary.md"), "utf-8");

    expect(summary).toContain("Approver: Risk Board");
    expect(summary).toContain("ship \\| now");

    const confirmIo = makeIo();
    const confirmCode = await runVvCli(
      ["confirm", "--out", outDir, "--json"],
      confirmIo,
      deps
    );

    expect(confirmCode).toBeLessThan(2);

    const persistedConfirm = readJson<StageArtifact>(
      path.join(outDir, "05-confirm.json")
    );

    expect(persistedConfirm.evidence?.payloadHash).toBe(
      computePayloadHash(persistedConfirm)
    );

    const confirmResult = parseJson<{ result: StageArtifact }>(
      confirmIo.stdoutText()
    ).result;

    expect(checkStatus(confirmResult, "chain-integrity")).toBe("pass");
  });
});

describe("scoreboard CLI fail-closed behavior", () => {
  it("returns a failure exit code for --json and table output", async () => {
    const cwd = makeTempDir("cj-wave8-scoreboard-");
    const sampleDir = path.join(cwd, "sample");

    fs.mkdirSync(sampleDir, { recursive: true });
    fs.writeFileSync(path.join(sampleDir, "b-bad.js"), "function (");
    fs.writeFileSync(path.join(sampleDir, "a-bad.js"), "function (");

    const jsonOut: string[] = [];
    const jsonCode = await runScoreboardCli(["--json"], {
      cwd,
      stdout: { write: (chunk: string) => jsonOut.push(chunk) },
    });

    expect(jsonCode).toBe(1);

    const report = parseJson<{
      cases: { id: string }[];
      summary: { meetsThreshold: boolean };
    }>(jsonOut.join(""));

    expect(report.summary.meetsThreshold).toBe(false);
    expect(report.cases.map((entry) => entry.id)).toEqual([
      "a-bad.js",
      "b-bad.js",
    ]);

    const tableOut: string[] = [];
    const tableCode = await runScoreboardCli(["--input", "sample/a-bad.js"], {
      cwd,
      stdout: { write: (chunk: string) => tableOut.push(chunk) },
    });

    expect(tableCode).toBe(1);
    expect(tableOut.join("")).toContain("OPEN");
  });

  it("disambiguates colliding basenames from explicit inputs", async () => {
    const cwd = makeTempDir("cj-wave8-scoreboard-collision-");

    for (const dir of ["x", "y"]) {
      fs.mkdirSync(path.join(cwd, dir), { recursive: true });
      fs.writeFileSync(path.join(cwd, dir, "same.js"), "function (");
    }

    const out: string[] = [];
    const code = await runScoreboardCli(
      ["--json", "--input", "x/same.js", "--input", "y/same.js"],
      { cwd, stdout: { write: (chunk: string) => out.push(chunk) } }
    );

    expect(code).toBe(1);

    const report = parseJson<{ cases: { id: string }[] }>(out.join(""));

    expect(report.cases.map((entry) => entry.id)).toEqual([
      "x/same.js",
      "y/same.js",
    ]);
  });
});

describe("V&V orchestration failure handling", () => {
  it("returns exit 2 and writes an aborted summary when JSON output throws", async () => {
    const cwd = prepareGitCwd();
    const outDir = path.join(cwd, ".vv", "aborted");
    const stderr: string[] = [];
    const code = await runVvCli(
      ["all", "--out", outDir, "--json"],
      {
        stdout: {
          write() {
            throw new Error("stdout exploded");
          },
        },
        stderr: { write: (chunk: string) => stderr.push(chunk) },
      },
      depsFor(cwd, { environment: collectEnvironment({ cwd }) })
    );

    expect(code).toBe(2);
    expect(stderr.join("")).toContain("stdout exploded");
    expect(fs.existsSync(path.join(outDir, "summary.md"))).toBe(true);
    expect(fs.readFileSync(path.join(outDir, "summary.md"), "utf-8")).toContain(
      "Aborted"
    );
    expect(fs.readdirSync(outDir).some((name) => /\.tmp-\d+$/.test(name))).toBe(
      false
    );
  });

  it("rejects old worktree digest artifacts without rebasing existing evidence", async () => {
    const cwd = prepareGitCwd();
    const outDir = path.join(cwd, ".vv", "mixed-digest");
    const deps = depsFor(cwd, { environment: collectEnvironment({ cwd }) });
    const firstCode = await runVvCli(["all", "--out", outDir], makeIo(), deps);

    expect(firstCode).toBeLessThan(2);

    const stageFiles = [
      "01-detect.json",
      "02-test.json",
      "03-verify.json",
      "04-evaluate.json",
      "05-confirm.json",
      "06-accept.json",
    ];

    for (const name of stageFiles) {
      const file = path.join(outDir, name);
      const artifact = readJson<{
        evidence?: { worktreeDigestVersion?: string };
      }>(file);

      if (artifact.evidence) {
        delete artifact.evidence.worktreeDigestVersion;
      }

      fs.writeFileSync(file, `${JSON.stringify(artifact, null, 2)}\n`);
    }

    const manifestFile = path.join(outDir, "run-manifest.json");
    const beforeManifest = fs.readFileSync(manifestFile, "utf-8");
    const beforeStages = stageFiles.map((name) =>
      fs.readFileSync(path.join(outDir, name), "utf-8")
    );

    for (const command of ["confirm", "accept"] as const) {
      const io = makeIo();
      const code = await runVvCli(
        [
          command,
          "--out",
          outDir,
          "--approver",
          "Risk Board",
          "--note",
          "mixed digest",
          "--json",
        ],
        io,
        deps
      );

      expect(code, command).toBe(1);
      expect(io.stdoutText(), command).toContain(
        "worktree-digest-version-mismatch"
      );

      const result = parseJson<{ result: StageArtifact }>(
        io.stdoutText()
      ).result;
      const target =
        command === "confirm"
          ? result.checks?.find(
              (entry) => Reflect.get(entry, "name") === "artifact-binding"
            )
          : result.criteria?.find((entry) => entry.id === "evidence.binding");
      const failures = failuresFromEntry(target);
      const keys = failures.map((entry) => hashJson(entry));

      expect(failures.length, command).toBeGreaterThan(0);
      expect(new Set(keys).size, command).toBe(keys.length);
      expect(fs.readFileSync(manifestFile, "utf-8"), command).toBe(
        beforeManifest
      );
      expect(
        stageFiles.map((name) =>
          fs.readFileSync(path.join(outDir, name), "utf-8")
        ),
        command
      ).toEqual(beforeStages);
    }
  });

  it("rejects old downstream artifacts even when confirm would remove them", async () => {
    const cwd = prepareGitCwd();
    const outDir = path.join(cwd, ".vv", "old-accept");
    const deps = depsFor(cwd, { environment: collectEnvironment({ cwd }) });
    const firstCode = await runVvCli(["all", "--out", outDir], makeIo(), deps);

    expect(firstCode).toBeLessThan(2);

    const acceptFile = path.join(outDir, "06-accept.json");
    const accept = readJson<{
      evidence?: { worktreeDigestVersion?: string };
    }>(acceptFile);

    if (accept.evidence) {
      delete accept.evidence.worktreeDigestVersion;
    }

    fs.writeFileSync(acceptFile, `${JSON.stringify(accept, null, 2)}\n`);

    const manifestFile = path.join(outDir, "run-manifest.json");
    const beforeManifest = fs.readFileSync(manifestFile, "utf-8");
    const beforeAccept = fs.readFileSync(acceptFile, "utf-8");
    const io = makeIo();
    const code = await runVvCli(
      [
        "confirm",
        "--out",
        outDir,
        "--approver",
        "Risk Board",
        "--note",
        "old accept",
        "--json",
      ],
      io,
      deps
    );

    expect(code).toBe(1);
    expect(io.stdoutText()).toContain("worktree-digest-version-mismatch");

    const result = parseJson<{ result: StageArtifact }>(io.stdoutText()).result;
    const bindingCheck = result.checks?.find(
      (entry) => Reflect.get(entry, "name") === "artifact-binding"
    );
    const traceabilityCheck = result.checks?.find(
      (entry) => Reflect.get(entry, "name") === "requirements-traceability"
    );
    const failed = numericField(result, "summary", "checks", "failed");
    const passed = numericField(result, "summary", "checks", "passed");
    const total = numericField(result, "summary", "checks", "total");
    const requirement = result.requirements?.find(
      (entry) => entry.id === "VV-EVID-1"
    );

    expect(result.status).toBe("fail");
    expect(failuresFromEntry(bindingCheck)).toHaveLength(1);
    expect(failed).toBeGreaterThanOrEqual(1);
    expect(passed).toBe((total ?? 0) - (failed ?? 0));
    expect(requirement?.status).toBe("fail");
    expect(
      numericField(result, "summary", "requirements", "failed")
    ).toBeGreaterThanOrEqual(1);
    expect(traceabilityCheck?.status).toBe("fail");
    expect(
      failuresFromEntry(traceabilityCheck).some(
        (entry) =>
          typeof entry === "object" &&
          entry !== null &&
          Reflect.get(entry, "id") === "VV-EVID-1"
      )
    ).toBe(true);
    expect(fs.readFileSync(manifestFile, "utf-8")).toBe(beforeManifest);
    expect(fs.readFileSync(acceptFile, "utf-8")).toBe(beforeAccept);

    const textIo = makeIo();
    const textCode = await runVvCli(
      [
        "confirm",
        "--out",
        outDir,
        "--approver",
        "Risk Board",
        "--note",
        "old accept",
      ],
      textIo,
      deps
    );

    expect(textCode).toBe(1);
    expect(textIo.stdoutText()).toContain(
      `Checks: ${passed ?? 0}/${total ?? 0} passed`
    );
    expect(textIo.stdoutText()).toContain("FAIL artifact-binding");
    expect(fs.readFileSync(manifestFile, "utf-8")).toBe(beforeManifest);
    expect(fs.readFileSync(acceptFile, "utf-8")).toBe(beforeAccept);
  });

  it("rejects re-signed old artifacts before rebasing existing evidence", async () => {
    const cwd = prepareGitCwd();
    const outDir = path.join(cwd, ".vv", "resigned");
    const deps = depsFor(cwd, { environment: collectEnvironment({ cwd }) });
    const firstCode = await runVvCli(["all", "--out", outDir], makeIo(), deps);

    expect(firstCode).toBeLessThan(2);

    const manifestFile = path.join(outDir, "run-manifest.json");
    const manifest = readJson<EvidenceManifest>(manifestFile);
    const oldManifest = structuredClone(manifest);

    if (oldManifest.environment?.worktree) {
      delete oldManifest.environment.worktree.digestVersion;
    }

    let chain = sha256(
      `cj-vv/v1:${manifest.configHash}:${manifest.corpusHash}:${hashJson(oldManifest)}`
    );

    for (const stage of STAGE_ORDER) {
      const file = path.join(outDir, stageFile(stage));
      const artifact = readJson<StageArtifact>(file);

      chain = sha256(`${chain}:${computePayloadHash(artifact)}`);

      if (artifact.evidence) {
        artifact.evidence.chainHash = chain;
        artifact.evidence.worktreeDigestVersion = "cj-worktree-v2";
      }

      fs.writeFileSync(file, `${JSON.stringify(artifact, null, 2)}\n`);
    }

    const beforeManifest = fs.readFileSync(manifestFile, "utf-8");
    const beforeStages = STAGE_ORDER.map((stage) =>
      fs.readFileSync(path.join(outDir, stageFile(stage)), "utf-8")
    );
    const io = makeIo();
    const code = await runVvCli(
      [
        "confirm",
        "--out",
        outDir,
        "--approver",
        "Risk Board",
        "--note",
        "resigned",
        "--json",
      ],
      io,
      deps
    );

    expect(code).toBe(1);
    expect(io.stdoutText()).toContain("chain-hash-mismatch");
    expect(fs.readFileSync(manifestFile, "utf-8")).toBe(beforeManifest);
    expect(
      STAGE_ORDER.map((stage) =>
        fs.readFileSync(path.join(outDir, stageFile(stage)), "utf-8")
      )
    ).toEqual(beforeStages);
  });

  it("recomputes accept summary when preflight rejects the last artifact", async () => {
    const cwd = prepareGitCwd();
    const outDir = path.join(cwd, ".vv", "accept-preflight");
    const deps = depsFor(cwd, { environment: collectEnvironment({ cwd }) });
    const firstCode = await runVvCli(["all", "--out", outDir], makeIo(), deps);

    expect(firstCode).toBeLessThan(2);

    const acceptFile = path.join(outDir, "06-accept.json");
    const accept = readJson<StageArtifact>(acceptFile);

    if (accept.evidence) {
      accept.evidence.chainHash = "0".repeat(64);
    }

    fs.writeFileSync(acceptFile, `${JSON.stringify(accept, null, 2)}\n`);

    const manifestFile = path.join(outDir, "run-manifest.json");
    const beforeManifest = fs.readFileSync(manifestFile, "utf-8");
    const beforeAccept = fs.readFileSync(acceptFile, "utf-8");
    const io = makeIo();
    const code = await runVvCli(
      [
        "accept",
        "--out",
        outDir,
        "--approver",
        "Risk Board",
        "--note",
        "bad accept chain",
        "--json",
      ],
      io,
      deps
    );

    expect(code).toBe(1);
    expect(io.stdoutText()).toContain("chain-hash-mismatch");

    const result = parseJson<{ result: StageArtifact }>(io.stdoutText()).result;
    const chainCriterion = result.criteria?.find(
      (entry) => entry.id === "evidence.chain"
    );
    const failed = numericField(result, "summary", "failed");
    const passed = numericField(result, "summary", "passed");
    const waived = numericField(result, "summary", "waived");
    const total = numericField(result, "summary", "total");

    expect(result.status).toBe("fail");
    expect(result.verdict).toBe("REJECTED");
    expect(chainCriterion?.status).toBe("fail");
    expect(failuresFromEntry(chainCriterion).length).toBeGreaterThan(0);
    expect(failed).toBeGreaterThanOrEqual(1);
    expect((passed ?? 0) + (failed ?? 0) + (waived ?? 0)).toBe(total);
    expect(fs.readFileSync(manifestFile, "utf-8")).toBe(beforeManifest);
    expect(fs.readFileSync(acceptFile, "utf-8")).toBe(beforeAccept);

    const textIo = makeIo();
    const textCode = await runVvCli(
      [
        "accept",
        "--out",
        outDir,
        "--approver",
        "Risk Board",
        "--note",
        "bad accept chain",
      ],
      textIo,
      deps
    );

    expect(textCode).toBe(1);
    expect(textIo.stdoutText()).toContain("Verdict: REJECTED");
    expect(textIo.stdoutText()).toContain("FAIL evidence.chain");
  });

  it("rejects tampered last artifact payload hashes before rebasing", async () => {
    const cwd = prepareGitCwd();
    const outDir = path.join(cwd, ".vv", "tampered-last");
    const deps = depsFor(cwd, { environment: collectEnvironment({ cwd }) });
    const firstCode = await runVvCli(["all", "--out", outDir], makeIo(), deps);

    expect(firstCode).toBeLessThan(2);

    const acceptFile = path.join(outDir, "06-accept.json");
    const confirmFile = path.join(outDir, "05-confirm.json");

    fs.rmSync(acceptFile, { force: true });

    const confirm = readJson<StageArtifact>(confirmFile);

    if (confirm.evidence) {
      confirm.evidence.payloadHash = "0".repeat(64);
    }

    fs.writeFileSync(confirmFile, `${JSON.stringify(confirm, null, 2)}\n`);

    const manifestFile = path.join(outDir, "run-manifest.json");
    const beforeManifest = fs.readFileSync(manifestFile, "utf-8");
    const beforeConfirm = fs.readFileSync(confirmFile, "utf-8");
    const io = makeIo();
    const code = await runVvCli(
      [
        "accept",
        "--out",
        outDir,
        "--approver",
        "Risk Board",
        "--note",
        "tampered last",
        "--json",
      ],
      io,
      deps
    );

    expect(code).toBe(1);
    expect(io.stdoutText()).toContain("payload-hash-mismatch");
    expect(fs.readFileSync(manifestFile, "utf-8")).toBe(beforeManifest);
    expect(fs.readFileSync(confirmFile, "utf-8")).toBe(beforeConfirm);
    expect(fs.existsSync(acceptFile)).toBe(false);
  });

  it("returns exit 2 when standalone artifact persistence fails", async () => {
    const cwd = prepareGitCwd();
    const outDir = path.join(cwd, ".vv", "run");
    const deps = depsFor(cwd, { environment: collectEnvironment({ cwd }) });

    const initial = await runVvCli(["all", "--out", outDir], makeIo(), deps);

    expect(initial).toBeLessThan(2);

    fs.rmSync(path.join(outDir, "summary.md"));
    fs.mkdirSync(path.join(outDir, "summary.md"));

    const io = makeIo();
    const code = await runVvCli(
      ["accept", "--out", outDir, "--json"],
      io,
      deps
    );

    expect(code).toBe(2);
    expect(io.stderrText()).not.toBe("");
    expect(fs.readdirSync(outDir).some((name) => /\.tmp-\d+$/.test(name))).toBe(
      false
    );
  });
});

describe("detection baseline hardening", () => {
  function baselineConfig(
    baselinePath: string,
    overrides: Parameters<typeof makeConfig>[0] = {}
  ) {
    return makeConfig({
      detect: {
        failOnWarnings: true,
        maxGrowthPercent: 100,
        baseline: {
          enabled: true,
          path: baselinePath,
          failOnDrift: true,
        },
      },
      ...overrides,
    });
  }

  it("fails drifted output when failOnDrift is true even with strict disabled", async () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    const config = baselineConfig(baselinePath, {
      strict: false,
      detect: {
        failOnWarnings: false,
        maxGrowthPercent: 100,
        baseline: {
          enabled: true,
          path: baselinePath,
          failOnDrift: true,
        },
      },
    });

    const first = await runWorkflow({
      config,
      updateBaseline: true,
      stages: ["detect"],
    });

    expect(first.results.detect?.status).toBe("pass");
    expect(fs.existsSync(baselinePath)).toBe(true);

    const drifted = await runWorkflow({
      config,
      deobfuscate: async () => "(function () { return 99; })();",
      stages: ["detect"],
    });
    const finding = drifted.results.detect?.findings?.find(
      (entry) => entry.code === "output-drift"
    );

    expect(finding?.severity).toBe("warn");
    expect(drifted.results.detect?.status).toBe("fail");
  });

  it("flags corpus hash drift and deleted baseline cases", async () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    const config = baselineConfig(baselinePath);

    await runWorkflow({
      cases: [FOLD_CASE, SECOND_CASE],
      config,
      updateBaseline: true,
      stages: ["detect"],
    });

    const shrunk = await runWorkflow({
      cases: [FOLD_CASE],
      config,
      stages: ["detect"],
    });
    const findings = shrunk.results.detect?.findings ?? [];

    expect(
      findings.some((entry) => entry.code === "baseline-corpus-drift")
    ).toBe(true);
    expect(
      findings.some(
        (entry) =>
          entry.code === "baseline-deleted-case" &&
          entry.caseId === SECOND_CASE.id
      )
    ).toBe(true);
    expect(shrunk.results.detect?.status).toBe("fail");
  });

  it("does not update the baseline when the detect stage fails", async () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    const config = baselineConfig(baselinePath);

    await runWorkflow({ config, updateBaseline: true, stages: ["detect"] });

    const before = fs.readFileSync(baselinePath, "utf-8");
    const drifted = await runWorkflow({
      config,
      deobfuscate: async () => "(function () { return 99; })();",
      updateBaseline: true,
      stages: ["detect"],
    });

    expect(drifted.results.detect?.status).toBe("fail");
    expect(fs.readFileSync(baselinePath, "utf-8")).toBe(before);

    const summary: unknown = drifted.results.detect?.summary;
    const baselineSummary =
      typeof summary === "object" && summary !== null
        ? Reflect.get(summary, "baseline")
        : null;

    expect(
      typeof baselineSummary === "object" && baselineSummary !== null
        ? Reflect.get(baselineSummary, "updated")
        : undefined
    ).toBe(false);
  });

  it("writes a deterministic ordered baseline and preserves generatedAt", async () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, "baseline.json");
    const config = baselineConfig(baselinePath, {
      detect: {
        failOnWarnings: true,
        maxGrowthPercent: 100,
        baseline: {
          enabled: true,
          path: baselinePath,
          failOnDrift: false,
        },
      },
    });

    await runWorkflow({
      cases: [SECOND_CASE, FOLD_CASE],
      config,
      now: () => NOW,
      updateBaseline: true,
      stages: ["detect"],
    });

    const firstText = fs.readFileSync(baselinePath, "utf-8");
    const first = readJson<{
      generatedAt: string;
      cases: Record<string, { inputHash: string }>;
    }>(baselinePath);

    expect(Object.keys(first.cases)).toEqual([FOLD_CASE.id, SECOND_CASE.id]);
    expect(first.generatedAt).toBe(NOW.toISOString());

    await runWorkflow({
      cases: [FOLD_CASE, SECOND_CASE],
      config,
      now: () => LATER,
      updateBaseline: true,
      stages: ["detect"],
    });

    expect(fs.readFileSync(baselinePath, "utf-8")).toBe(firstText);
  });

  it("rejects escaping baseline paths through detect and the CLI", async () => {
    const cwd = makeTempDir("cj-wave8-vv-escape-");
    const config = baselineConfig("../escape-baseline.json", {
      detect: {
        failOnWarnings: true,
        maxGrowthPercent: 100,
        baseline: {
          enabled: true,
          path: "../escape-baseline.json",
          failOnDrift: false,
        },
      },
    });

    const direct = await runWorkflow({
      config,
      cwd,
      updateBaseline: true,
      stages: ["detect"],
    });

    expect(direct.results.detect?.status).toBe("fail");
    expect(
      direct.results.detect?.findings?.some(
        (entry) => entry.code === "baseline-path-invalid"
      )
    ).toBe(true);
    expect(fs.existsSync(path.resolve(cwd, "..", "escape-baseline.json"))).toBe(
      false
    );

    const cliCwd = prepareCwd(makeConfig());
    const io = makeIo();
    const code = await runVvCli(
      [
        "detect",
        "--out",
        path.join(cliCwd, "run"),
        "--baseline",
        "../escape-baseline.json",
        "--update-baseline",
      ],
      io,
      depsFor(cliCwd)
    );

    expect(code).toBe(2);
    expect(io.stderrText()).toContain("escape");
  });

  it("refreshes manifest worktree binding after full all baseline update", async () => {
    const cwd = makeTempDir("cj-wave8-vv-git-");

    fs.writeFileSync(path.join(cwd, "app.js"), "const a = 1;\n");
    fs.mkdirSync(
      path.join(cwd, "packages", "verification", "src", "vv", "baselines"),
      { recursive: true }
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
        files: {
          "packages/verification/src/semantics-random.test.ts": 1,
          "packages/verification/src/target.test.ts": 1,
        },
      })}\n`
    );
    git(cwd, ["init", "-q"]);
    git(cwd, ["config", "user.email", "wave8@example.invalid"]);
    git(cwd, ["config", "user.name", "Wave Eight"]);
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-q", "-m", "init"]);

    const baselinePath = "baselines/detection.json";
    const config = baselineConfig(baselinePath, {
      detect: {
        failOnWarnings: true,
        maxGrowthPercent: 100,
        baseline: {
          enabled: true,
          path: baselinePath,
          failOnDrift: false,
        },
      },
    });
    const environment = collectEnvironment({ cwd });
    const { ctx, results } = await runWorkflow({
      config,
      cwd,
      environment,
      updateBaseline: true,
      stages: STAGE_ORDER,
    });
    const binding = collectBindingEnvironment(cwd, baselinePath);

    expect(results.detect?.status).toBe("pass");
    expect(fs.existsSync(path.join(cwd, baselinePath))).toBe(true);
    expect(ctx.manifest?.contentHash).toBe(binding.worktree.hash);
    expect(ctx.manifest?.environment?.worktree?.hash).toBe(
      binding.worktree.hash
    );
    expect(checkStatus(results.confirm, "worktree-binding")).toBe("pass");
    expect(
      results.accept?.criteria?.find((entry) => entry.id === "evidence.binding")
        ?.status
    ).toBe("pass");
  });
});

describe("markdown report escaping and partial stages", () => {
  it("escapes verdict and criterion text and marks skipped stages", () => {
    const config = makeConfig();
    const corpusHash = hashCorpus([FOLD_CASE]);
    const configHash = hashJson(config);
    const manifest = buildManifest({
      command: "all",
      stages: ["detect", "test", "verify", "evaluate", "accept"],
      cases: [FOLD_CASE],
      config,
      configHash,
      corpusHash,
      cwd: process.cwd(),
      environment: ENVIRONMENT,
      now: () => NOW,
    });
    const accept = {
      status: "pass",
      verdict: "ACCEPTED | **forged**\n## injected",
      criteria: [
        {
          id: "criterion|id\\|\\\\*\r\nnext<&>",
          status: "pass",
          detail: "value | **bold**\n## injected detail",
        },
      ],
      summary: { total: 1, passed: 1, failed: 0, waived: 0 },
    } satisfies StageArtifact;

    const markdown = renderMarkdown({
      manifest,
      artifacts: { accept },
      outDir: makeTempDir("cj-wave8-report-out-"),
    });

    expect(markdown).toContain("Partial run: skipped confirm");
    expect(markdown).toContain("| 确认 confirm | SKIPPED |");
    expect(markdown).toContain("Verdict: **ACCEPTED \\| \\*\\*forged\\*\\*");
    expect(markdown).toContain(
      String.raw`criterion\|id\\\|\\\\\* next&lt;&amp;&gt;`
    );
    expect(markdown).not.toContain("\r");
    expect(markdown).not.toContain("ACCEPTED | **forged**\n");
    expect(markdown).not.toContain("value | **bold**\n");
  });
});
