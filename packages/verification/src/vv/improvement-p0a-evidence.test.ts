/* oxlint-disable landmines/no-explicit-return-types, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-chained-type-assertions -- evidence tests mutate fixtures, inject symlinks and assert fail-closed verification */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { runVvCli } from "./cli.js";
import { DEFAULT_CONFIG, mergeConfig } from "./config.js";
import {
  collectEvidenceVerification,
  computeChain,
  computeManifestDigest,
  computePayloadHash,
  createEvidenceWriter,
  EvidenceVerificationError,
  genesisHash,
  loadArtifacts,
  loadManifest,
  loadUntrustedArtifacts,
  verifyEvidenceDir,
} from "./evidence.js";
import type {
  ArtifactMap,
  EvidenceManifest,
  StageArtifact,
} from "./evidence.js";
import {
  collectEnvironment,
  WORKTREE_DIGEST_VERSION,
} from "./harness/environment.js";
import { hashJson, sha256 } from "./harness/stable.js";
import { runVitest } from "./harness/test-runner.js";
import { createContext } from "./run.js";
import { STAGE_ORDER, stageFile } from "./stage-order.js";
import { runAccept } from "./stages/accept.js";
import type { SemanticSummary } from "./stages/helpers.js";

const CONFIG_HASH = sha256("p0a-config");
const CORPUS_HASH = sha256("p0a-corpus");
const CONTENT_HASH = sha256("p0a-worktree");
const GIT_COMMIT = "a".repeat(40);
const STARTED_AT = "2026-01-01T00:00:00.000Z";
const RUN_ID = "2026-01-01T00-00-00-000Z";
const NOW = new Date(STARTED_AT);

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  vi.restoreAllMocks();
});

function makeTempDir(prefix = "cj-p0a-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));

  tempDirs.push(dir);

  return dir;
}

function makeManifest(cwd: string, overrides: Partial<EvidenceManifest> = {}) {
  const manifest: EvidenceManifest = {
    schemaVersion: 1,
    runId: RUN_ID,
    command: "all",
    stages: [...STAGE_ORDER],
    startedAt: STARTED_AT,
    writtenAt: STARTED_AT,
    cwd,
    configHash: CONFIG_HASH,
    corpusHash: CORPUS_HASH,
    contentHash: CONTENT_HASH,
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
        commit: GIT_COMMIT,
        branch: "main",
        dirty: false,
        reason: null,
      },
      worktree: {
        available: true,
        digestVersion: WORKTREE_DIGEST_VERSION,
        hash: CONTENT_HASH,
        files: 1,
        reason: null,
      },
    },
    cases: [],
    ...overrides,
  };

  return manifest;
}

function readJson<T>(file: string) {
  return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
}

function writeJson(file: string, value: unknown) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

function initGitRepo(cwd: string) {
  // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
  execFileSync("git", ["init", "-q"], { cwd });
  // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
  execFileSync("git", ["config", "user.email", "p0a@example.invalid"], { cwd });
  // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
  execFileSync("git", ["config", "user.name", "P0A"], { cwd });
  // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
  execFileSync("git", ["add", "-A"], { cwd });
  // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", "init"], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: STARTED_AT,
      GIT_COMMITTER_DATE: STARTED_AT,
    },
  });
}

function makeCliConfig() {
  return mergeConfig(DEFAULT_CONFIG, {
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
    test: {
      timeoutMs: 10_000,
      minTests: 1,
      extraArgs: [],
      lanes: ["test/acceptance"],
    },
    check: { enabled: false, lanes: [] },
    validate: { enabled: false, lanes: [] },
    confirm: {
      replaySamples: 1,
      requireUpstream: ["detect", "test", "verify", "evaluate"],
    },
    acceptance: { allowWaivers: true, waivers: [] },
  });
}

function writeCliConfig(cwd: string) {
  const config = makeCliConfig();
  const configDir = path.join(cwd, "packages", "verification", "src", "vv");

  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "config.json"),
    `${JSON.stringify(config, null, 2)}\n`,
    "utf-8"
  );
}

const CLI_CASES = [
  {
    id: "p0a/case",
    kind: "semantic" as const,
    code: "(function () { return 1; })();",
    options: {},
    capabilities: {},
  },
];

function cliDeps(cwd: string, environment = collectEnvironment({ cwd })) {
  return {
    cwd,
    environment,
    now: () => NOW,
    deobfuscateAsync: async (code: string) => code,
    loadCorpus: async () => ({
      cases: CLI_CASES,
      source: "test",
      corpusHash: sha256("corpus"),
    }),
    testRunner: async () => ({
      status: "pass",
      summary: {
        total: 1,
        executed: 1,
        passed: 1,
        failed: 0,
        pending: 0,
        todo: 0,
        files: 1,
        minTests: 1,
        success: true,
      },
      fileResults: [],
      failedTests: [],
      error: null,
    }),
  };
}

interface ValidEvidenceDir {
  root: string;
  outDir: string;
  manifest: EvidenceManifest;
}

function writeValidDir(
  overrides: Partial<EvidenceManifest> = {},
  stageTransform?: (stage: string, artifact: StageArtifact) => StageArtifact
): ValidEvidenceDir {
  const root = makeTempDir();
  const outDir = path.join(root, "evidence");
  const manifest = makeManifest(root, overrides);
  const writer = createEvidenceWriter({
    outDir,
    configHash: manifest.configHash ?? CONFIG_HASH,
    corpusHash: manifest.corpusHash ?? CORPUS_HASH,
  });

  writer.writeManifest(manifest);

  const meta = {
    schemaVersion: 1,
    configHash: manifest.configHash ?? CONFIG_HASH,
    corpusHash: manifest.corpusHash ?? CORPUS_HASH,
    toolVersion: "test",
  };
  const artifacts: ArtifactMap = {};
  const upstream = STAGE_ORDER.slice(0, STAGE_ORDER.indexOf("confirm"));

  for (const stage of STAGE_ORDER) {
    let draft: StageArtifact;

    if (stage === "confirm") {
      const chain = computeChain(artifacts, {
        genesis: genesisHash({
          configHash: manifest.configHash ?? CONFIG_HASH,
          corpusHash: manifest.corpusHash ?? CORPUS_HASH,
          manifest,
        }),
        order: upstream,
      });

      draft = {
        stage,
        status: "pass",
        meta,
        chain: {
          genesis: chain.genesis,
          chainHash: chain.chainHash,
          steps: chain.steps.map((step) => ({
            stage: step.stage,
            payloadHash: step.payloadHash,
            chainHash: step.chainHash,
          })),
          artifacts: chain.steps.map((step) => ({
            stage: step.stage,
            payloadHash: step.payloadHash,
            chainHash: step.chainHash,
          })),
          algorithm: "sha256(previousChain + ':' + payloadHash)",
        },
      };
    } else {
      draft = { stage, status: "pass", meta };
    }

    if (stageTransform) {
      draft = stageTransform(stage, draft);
    }

    artifacts[stage] = writer.writeStage(stage, draft).result;
  }

  writer.writeSummary("# cj Verification & Validation Report\n");

  return { root, outDir, manifest };
}

function verifyOptions(root: string) {
  return {
    configHash: CONFIG_HASH,
    corpusHash: CORPUS_HASH,
    expectedCwd: root,
  };
}

function rewriteChain(
  outDir: string,
  manifest: EvidenceManifest,
  options: { preserveConfirmChain?: boolean } = {}
) {
  const genesis = genesisHash({
    configHash: manifest.configHash ?? CONFIG_HASH,
    corpusHash: manifest.corpusHash ?? CORPUS_HASH,
    manifest,
  });
  let chain = genesis;
  const steps: { stage: string; payloadHash: string; chainHash: string }[] = [];

  for (const stage of STAGE_ORDER) {
    const file = path.join(outDir, stageFile(stage));

    if (!fs.existsSync(file)) {
      continue;
    }

    let artifact = readJson<StageArtifact>(file);

    if (stage === "confirm" && options.preserveConfirmChain !== true) {
      artifact = {
        ...artifact,
        chain: {
          genesis,
          chainHash: chain,
          steps: steps.map((step) => ({ ...step })),
          artifacts: steps.map((step) => ({ ...step })),
          algorithm: "sha256(previousChain + ':' + payloadHash)",
        },
      };
    }

    const payloadHash = computePayloadHash(artifact);

    chain = sha256(`${chain}:${payloadHash}`);
    artifact.evidence = {
      ...(artifact.evidence ?? {
        schemaVersion: 1,
        stage,
        artifact: stageFile(stage),
        writtenAt: STARTED_AT,
        worktreeDigestVersion: WORKTREE_DIGEST_VERSION,
      }),
      payloadHash,
      chainHash: chain,
    };
    writeJson(file, artifact);
    steps.push({ stage, payloadHash, chainHash: chain });
  }

  return chain;
}

function issueCodes(error: unknown) {
  if (!(error instanceof EvidenceVerificationError)) {
    throw error;
  }

  return error.issues.map((issue) =>
    typeof issue === "object" && issue !== null && !Array.isArray(issue)
      ? String(Reflect.get(issue, "code") ?? "")
      : ""
  );
}

function expectVerificationFailure(
  operation: () => unknown,
  expectedCode?: string
) {
  let caught: unknown;

  try {
    operation();
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(EvidenceVerificationError);

  if (expectedCode !== undefined) {
    expect(issueCodes(caught)).toContain(expectedCode);
  }

  return caught as EvidenceVerificationError;
}

describe("evidence verification separation", () => {
  it("accepts valid v1 evidence and exposes unsigned consistency metadata", () => {
    const { root, outDir } = writeValidDir();
    const verified = verifyEvidenceDir(outDir, verifyOptions(root));

    expect(Object.keys(verified.artifacts)).toEqual([...STAGE_ORDER]);
    expect(verified.manifest.runId).toBe(RUN_ID);
    expect(verified.chain.steps).toHaveLength(STAGE_ORDER.length);
    expect(verified.integrity).toMatchObject({
      algorithm: "sha256-chain",
      signed: false,
      consistencyOnly: true,
      authenticity: "none",
    });
    expect(verified.integrity.notice).toContain(
      "does not defend against an attacker who can rewrite every file"
    );
    expect(verified.integrity.notice).toContain(
      "signatures or external provenance"
    );
    expect(loadArtifacts(outDir)).toEqual(verified.artifacts);
    expect(loadManifest(outDir)?.runId).toBe(RUN_ID);
    expect(fs.statSync(path.join(outDir, "summary.md")).mode & 0o777).toBe(
      0o600
    );
  });

  it("rejects accept evidence without required upstream stages", () => {
    const partial = writeValidDir();

    for (const stage of [
      "detect",
      "test",
      "verify",
      "evaluate",
      "confirm",
    ] as const) {
      fs.rmSync(path.join(partial.outDir, stageFile(stage)));
    }

    const manifestFile = path.join(partial.outDir, "run-manifest.json");
    const manifest = readJson<EvidenceManifest>(manifestFile);
    manifest.stages = ["accept"];
    writeJson(manifestFile, manifest);
    rewriteChain(partial.outDir, manifest);

    expectVerificationFailure(
      () => verifyEvidenceDir(partial.outDir, verifyOptions(partial.root)),
      "missing-stage"
    );
  });

  it("separates untrusted parsing from payload/chain verification", () => {
    const { root, outDir } = writeValidDir();
    const verifyFile = path.join(outDir, stageFile("verify"));
    const artifact = readJson<StageArtifact>(verifyFile);

    artifact.summary = { ...artifact.summary, total: 999 };
    writeJson(verifyFile, artifact);

    expect(() => loadUntrustedArtifacts(outDir)).not.toThrow();
    expect(loadUntrustedArtifacts(outDir).verify?.summary?.total).toBe(999);

    expectVerificationFailure(
      () => loadArtifacts(outDir),
      "payload-hash-mismatch"
    );
    expectVerificationFailure(
      () => verifyEvidenceDir(outDir, verifyOptions(root)),
      "chain-hash-mismatch"
    );
  });

  it("rejects envelope tampering and manifest mutations without rebasing", () => {
    const first = writeValidDir();
    const verifyFile = path.join(first.outDir, stageFile("verify"));
    const artifact = readJson<StageArtifact>(verifyFile);

    artifact.evidence = {
      ...(artifact.evidence ?? {
        schemaVersion: 1,
        stage: "verify",
        artifact: stageFile("verify"),
        writtenAt: STARTED_AT,
      }),
      unknownField: true,
    } as never;
    writeJson(verifyFile, artifact);

    expect(() => loadUntrustedArtifacts(first.outDir)).toThrow(/unknown field/);

    const second = writeValidDir();
    const manifestFile = path.join(second.outDir, "run-manifest.json");
    const manifest = readJson<EvidenceManifest>(manifestFile);

    manifest.options = { ...manifest.options, note: "mutated after run" };
    writeJson(manifestFile, manifest);

    const failure = expectVerificationFailure(
      () => verifyEvidenceDir(second.outDir, verifyOptions(second.root)),
      "chain-hash-mismatch"
    );

    expect(issueCodes(failure)).toContain("chain-hash-mismatch");
  });

  it("rejects stale worktree digest versions", () => {
    const { root, outDir } = writeValidDir();
    const verifyFile = path.join(outDir, stageFile("verify"));
    const artifact = readJson<StageArtifact>(verifyFile);

    if (artifact.evidence) {
      delete artifact.evidence.worktreeDigestVersion;
    }

    writeJson(verifyFile, artifact);
    expectVerificationFailure(
      () => verifyEvidenceDir(outDir, verifyOptions(root)),
      "worktree-digest-version-mismatch"
    );
  });
});

describe("forged, missing, duplicate, cross-worktree and corrupt evidence", () => {
  it("documents and anchors fully recomputed forged directories", () => {
    const { root, outDir, manifest } = writeValidDir();
    const original = verifyEvidenceDir(outDir, verifyOptions(root));

    const forgedDir = path.join(root, "forged");
    const forgedManifest = structuredClone(manifest);

    fs.cpSync(outDir, forgedDir, { recursive: true });
    const detectFile = path.join(forgedDir, stageFile("detect"));
    const detect = readJson<StageArtifact>(detectFile);

    detect.summary = { total: 999 };
    writeJson(detectFile, detect);

    const forgedChain = rewriteChain(forgedDir, forgedManifest);
    const consistent = verifyEvidenceDir(forgedDir, verifyOptions(root));

    expect(consistent.chain.chainHash).toBe(forgedChain);
    expect(consistent.chain.chainHash).not.toBe(original.chain.chainHash);
    expect(consistent.integrity.consistencyOnly).toBe(true);
    expect(consistent.integrity.authenticity).toBe("none");

    expectVerificationFailure(
      () =>
        verifyEvidenceDir(forgedDir, {
          ...verifyOptions(root),
          expectedChainHash: original.chain.chainHash,
        }),
      "chain-hash-mismatch"
    );

    const manifestForgedDir = path.join(root, "manifest-forged");
    const manifestForged = structuredClone(manifest);

    fs.cpSync(outDir, manifestForgedDir, { recursive: true });
    manifestForged.options = {
      ...manifestForged.options,
      note: "rewritten provenance",
    };
    writeJson(
      path.join(manifestForgedDir, "run-manifest.json"),
      manifestForged
    );
    rewriteChain(manifestForgedDir, manifestForged);

    expect(() =>
      verifyEvidenceDir(manifestForgedDir, verifyOptions(root))
    ).not.toThrow();

    expectVerificationFailure(
      () =>
        verifyEvidenceDir(manifestForgedDir, {
          ...verifyOptions(root),
          expectedManifestDigest: computeManifestDigest(manifest),
        }),
      "manifest-digest-mismatch"
    );
  });

  it("rejects duplicate manifest stages and schema-invalid manifests in loadArtifacts", () => {
    const duplicate = writeValidDir();
    const manifestFile = path.join(duplicate.outDir, "run-manifest.json");
    const manifest = readJson<EvidenceManifest>(manifestFile);

    manifest.stages = [
      "detect",
      "test",
      "verify",
      "evaluate",
      "confirm",
      "accept",
      "detect",
    ];
    writeJson(manifestFile, manifest);
    rewriteChain(duplicate.outDir, manifest);

    expect(() => loadArtifacts(duplicate.outDir)).toThrow(/unique|STAGE_ORDER/);
    expect(() =>
      verifyEvidenceDir(duplicate.outDir, verifyOptions(duplicate.root))
    ).toThrow(/unique|STAGE_ORDER/);

    const undeclared = writeValidDir();
    const undeclaredManifestFile = path.join(
      undeclared.outDir,
      "run-manifest.json"
    );
    const undeclaredManifest = readJson<EvidenceManifest>(
      undeclaredManifestFile
    );

    undeclaredManifest.stages = [
      "detect",
      "test",
      "verify",
      "evaluate",
      "confirm",
    ];
    writeJson(undeclaredManifestFile, undeclaredManifest);
    rewriteChain(undeclared.outDir, undeclaredManifest);

    expectVerificationFailure(
      () => loadArtifacts(undeclared.outDir),
      "undeclared-stage"
    );
  });

  it("rejects missing stages and duplicate stage declarations", () => {
    const missing = writeValidDir();

    fs.rmSync(path.join(missing.outDir, stageFile("evaluate")));
    expectVerificationFailure(
      () => verifyEvidenceDir(missing.outDir, verifyOptions(missing.root)),
      "missing-stage"
    );
    expectVerificationFailure(
      () => loadArtifacts(missing.outDir),
      "missing-stage"
    );

    const duplicate = writeValidDir();
    const manifestFile = path.join(duplicate.outDir, "run-manifest.json");
    const manifest = readJson<EvidenceManifest>(manifestFile);

    manifest.stages = ["detect", "detect"];
    writeJson(manifestFile, manifest);

    expect(() =>
      verifyEvidenceDir(duplicate.outDir, verifyOptions(duplicate.root))
    ).toThrow(/unique|STAGE_ORDER/);
  });

  it("rejects duplicate stage entries in the confirm chain record", () => {
    const { root, outDir } = writeValidDir();
    const confirmFile = path.join(outDir, stageFile("confirm"));
    const confirm = readJson<StageArtifact>(confirmFile);
    const detect = readJson<StageArtifact>(
      path.join(outDir, stageFile("detect"))
    );
    const payloadHash =
      detect.evidence?.payloadHash ?? computePayloadHash(detect);
    const stepHash = sha256("step");

    confirm.chain = {
      genesis: sha256("genesis"),
      chainHash: stepHash,
      steps: [
        { stage: "detect", payloadHash, chainHash: stepHash },
        { stage: "detect", payloadHash, chainHash: stepHash },
      ],
    };
    writeJson(confirmFile, confirm);
    rewriteChain(
      outDir,
      readJson<EvidenceManifest>(path.join(outDir, "run-manifest.json")),
      { preserveConfirmChain: true }
    );

    const failure = expectVerificationFailure(
      () => verifyEvidenceDir(outDir, verifyOptions(root)),
      "duplicate-stage"
    );

    expect(issueCodes(failure)).toContain("duplicate-stage");
  });

  it("rejects missing or forged confirm chain records with recomputed envelopes", () => {
    const missing = writeValidDir();
    const missingConfirmFile = path.join(missing.outDir, stageFile("confirm"));
    const missingConfirm = readJson<StageArtifact>(missingConfirmFile);

    delete missingConfirm.chain;
    writeJson(missingConfirmFile, missingConfirm);
    rewriteChain(
      missing.outDir,
      readJson<EvidenceManifest>(
        path.join(missing.outDir, "run-manifest.json")
      ),
      { preserveConfirmChain: true }
    );
    expectVerificationFailure(
      () => verifyEvidenceDir(missing.outDir, verifyOptions(missing.root)),
      "invalid-confirm-chain"
    );

    const { root, outDir } = writeValidDir();
    const confirmFile = path.join(outDir, stageFile("confirm"));
    const confirm = readJson<StageArtifact>(confirmFile);
    const chain = confirm.chain as {
      genesis: string;
      chainHash: string;
      steps: { stage: string; payloadHash: string; chainHash: string }[];
    };

    confirm.chain = {
      ...chain,
      genesis: sha256("forged genesis"),
      chainHash: sha256("forged chain"),
      steps: chain.steps.map((step) => ({
        ...step,
        chainHash: sha256(`forged:${step.stage}`),
      })),
    };
    writeJson(confirmFile, confirm);
    rewriteChain(
      outDir,
      readJson<EvidenceManifest>(path.join(outDir, "run-manifest.json")),
      { preserveConfirmChain: true }
    );

    const failure = expectVerificationFailure(
      () => verifyEvidenceDir(outDir, verifyOptions(root)),
      "chain-hash-mismatch"
    );

    expect(issueCodes(failure)).toContain("chain-hash-mismatch");
  });

  it("rejects cross-worktree evidence directories", () => {
    const { root, outDir, manifest } = writeValidDir();
    const otherRoot = makeTempDir("cj-p0a-other-");
    const movedDir = path.join(otherRoot, "moved");

    fs.cpSync(outDir, movedDir, { recursive: true });
    const movedManifest = structuredClone(manifest);

    movedManifest.cwd = otherRoot;
    writeJson(path.join(movedDir, "run-manifest.json"), movedManifest);
    rewriteChain(movedDir, movedManifest);

    const failure = expectVerificationFailure(
      () => verifyEvidenceDir(movedDir, verifyOptions(root)),
      "cross-worktree"
    );

    expect(issueCodes(failure)).toContain("cross-worktree");
    expect(() =>
      verifyEvidenceDir(movedDir, {
        configHash: CONFIG_HASH,
        corpusHash: CORPUS_HASH,
        expectedCwd: otherRoot,
      })
    ).not.toThrow();
  });

  it("rejects symlinked evidence directories/files and corrupt JSON", () => {
    const { root, outDir } = writeValidDir();
    const verifyFile = path.join(outDir, stageFile("verify"));
    const outside = path.join(root, "outside.json");

    fs.renameSync(verifyFile, outside);
    fs.symlinkSync(outside, verifyFile);

    expect(() => verifyEvidenceDir(outDir, verifyOptions(root))).toThrow(
      /symbolic link/
    );
    expect(() => loadUntrustedArtifacts(outDir)).toThrow(/symbolic link/);

    const linkRoot = path.join(root, "linked-root");

    fs.symlinkSync(outDir, linkRoot, "dir");

    expect(() =>
      verifyEvidenceDir(linkRoot, {
        configHash: CONFIG_HASH,
        corpusHash: CORPUS_HASH,
        expectedCwd: root,
      })
    ).toThrow(/symbolic link/);

    fs.rmSync(verifyFile);

    const corrupt = writeValidDir();

    fs.writeFileSync(
      path.join(corrupt.outDir, stageFile("test")),
      '{"truncated":',
      "utf-8"
    );

    expect(() =>
      verifyEvidenceDir(corrupt.outDir, verifyOptions(corrupt.root))
    ).toThrow(/Cannot read evidence/);
    expect(() => loadArtifacts(corrupt.outDir)).toThrow(/Cannot read evidence/);
  });

  it("fails closed when evidence files change concurrently during read", () => {
    const { root, outDir } = writeValidDir();
    const target = path.join(outDir, stageFile("verify"));
    const replacement = path.join(root, "replacement.json");
    const originalRead = fs.readFileSync.bind(fs);
    let reads = 0;

    fs.copyFileSync(target, replacement);
    vi.spyOn(fs, "readFileSync").mockImplementation(((
      file: fs.PathOrFileDescriptor,
      options?: unknown
    ) => {
      const value = (originalRead as (...args: unknown[]) => unknown)(
        file,
        options
      );

      reads++;

      if (typeof file === "number" && reads === 3) {
        fs.renameSync(replacement, target);
      }

      return value;
    }) as typeof fs.readFileSync);

    expect(() => verifyEvidenceDir(outDir, verifyOptions(root))).toThrow(
      /concurrent modification|file changed/
    );
  });

  it("fails closed on corrupt old manifests and missing manifests", () => {
    const corrupt = writeValidDir();

    fs.writeFileSync(
      path.join(corrupt.outDir, "run-manifest.json"),
      "{not json",
      "utf-8"
    );

    expect(() => loadManifest(corrupt.outDir)).toThrow(/Cannot read evidence/);
    expect(() =>
      verifyEvidenceDir(corrupt.outDir, verifyOptions(corrupt.root))
    ).toThrow(/Cannot read evidence/);

    const missing = writeValidDir();

    fs.rmSync(path.join(missing.outDir, "run-manifest.json"));

    expect(() => loadArtifacts(missing.outDir)).toThrow(
      /run-manifest.json missing/
    );
    expect(() =>
      verifyEvidenceDir(missing.outDir, verifyOptions(missing.root))
    ).toThrow(/run-manifest.json missing/);
  });
});

describe("accept semantic coverage policy", () => {
  function semanticSummary(overrides: Partial<SemanticSummary> = {}) {
    return {
      executed: 2,
      matched: 2,
      mismatched: 0,
      inconclusive: 0,
      declaredSkips: 0,
      empty: 0,
      ...overrides,
    };
  }

  function acceptContext(
    semantic: Partial<SemanticSummary>,
    waivers: { criterion: string; reason: string }[] = []
  ) {
    const config = mergeConfig(DEFAULT_CONFIG, {
      check: { enabled: false, lanes: [] },
      test: { lanes: [] },
      validate: { enabled: false, lanes: [] },
      verify: { minDifferentialCases: 1 },
      acceptance: { allowWaivers: true, waivers },
    });
    const artifacts: ArtifactMap = {
      verify: {
        stage: "verify",
        status: "pass",
        summary: { failed: 0 },
        semantic: semantic as SemanticSummary,
        validation: { checked: 1, passed: 1, failed: 0 },
        coverage: {
          executed: semantic.executed ?? 0,
          required: 1,
          ok: true,
        },
      },
    };

    return createContext({
      cases: [],
      config,
      configHash: hashJson(config),
      corpusHash: CORPUS_HASH,
      cwd: process.cwd(),
      deobfuscateAsync: (code) => Promise.resolve(code),
      artifacts,
      options: { now: () => NOW },
    });
  }

  async function verifyCriterion(semantic: Partial<SemanticSummary>) {
    const result = await runAccept(acceptContext(semantic));

    return result.criteria.find((entry) => entry.id === "verify.semantic");
  }

  it("accepts full non-empty semantic coverage with zero declared skips", async () => {
    const criterion = await verifyCriterion(semanticSummary());

    expect(criterion?.status).toBe("pass");
  });

  it("rejects declared differential skips and semantic-empty coverage", async () => {
    const skipped = await verifyCriterion(
      semanticSummary({ declaredSkips: 1 })
    );

    expect(skipped?.status).toBe("fail");
    expect(skipped?.detail).toMatchObject({ declaredSkips: 1, empty: 0 });

    const empty = await verifyCriterion(
      semanticSummary({ executed: 2, matched: 2, empty: 2 })
    );

    expect(empty?.status).toBe("fail");
    expect(empty?.detail).toMatchObject({ declaredSkips: 0, empty: 2 });

    const noCoverage = await verifyCriterion(
      semanticSummary({ executed: 0, matched: 0 })
    );

    expect(noCoverage?.status).toBe("fail");
  });

  it("rejects fractional, negative and missing semantic counts", async () => {
    for (const semantic of [
      semanticSummary({ executed: 2.5, matched: 2.5 }),
      semanticSummary({ matched: -1 }),
      semanticSummary({ declaredSkips: -1 }),
      semanticsWithoutEmpty(),
    ]) {
      const criterion = await verifyCriterion(semantic);

      expect(criterion?.status).toBe("fail");
    }
  });

  it("does not allow waivers to bypass the semantic coverage barrier", async () => {
    const ctx = acceptContext(semanticSummary({ declaredSkips: 1 }), [
      { criterion: "verify.semantic", reason: "temporary exception" },
    ]);
    const result = await runAccept(ctx);
    const criterion = result.criteria.find(
      (entry) => entry.id === "verify.semantic"
    );

    expect(criterion?.status).toBe("fail");
    expect(criterion?.waiverInvalid).toBe(true);
    expect(result.verdict).toBe("REJECTED");
  });
});

function semanticsWithoutEmpty() {
  return {
    executed: 2,
    matched: 2,
    mismatched: 0,
    inconclusive: 0,
    declaredSkips: 0,
  } as unknown as Partial<SemanticSummary>;
}

describe("test runner structured validation", () => {
  function fakeVitest(cwd: string, body: string) {
    const dir = path.join(cwd, "node_modules", "vitest");

    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "vitest.mjs"), body, "utf-8");
  }

  function reportBody(report: unknown) {
    return `
import fs from "node:fs";
const output = process.argv.find((arg) => arg.startsWith("--outputFile="));
fs.writeFileSync(output.slice("--outputFile=".length), JSON.stringify(${JSON.stringify(report)}));
process.exitCode = 0;
`;
  }

  it("rejects fractional, negative and malformed counts fail-closed", () => {
    for (const [field, value] of [
      ["numTotalTests", 1.5],
      ["numFailedTests", -1],
      ["numPassedTests", "1"],
    ] as const) {
      const cwd = makeTempDir();
      const report = {
        success: true,
        numTotalTests: 1,
        numPassedTests: 1,
        numFailedTests: 0,
        numPendingTests: 0,
        numTodoTests: 0,
        testResults: [
          {
            name: "probe.test.ts",
            status: "passed",
            assertionResults: [{ status: "passed" }],
          },
        ],
        [field]: value,
      };

      fakeVitest(cwd, reportBody(report));
      const result = runVitest({ cwd, minTests: 1 });

      expect(result.status, field).toBe("fail");
      expect(result.error?.code, field).toBe("invalid-test-report");
      expect(result.error?.message, field).toContain(field);
    }

    const cwd = makeTempDir();

    fakeVitest(cwd, reportBody({ success: true, testResults: "nope" }));
    const malformed = runVitest({ cwd, minTests: 1 });

    expect(malformed.status).toBe("fail");
    expect(malformed.error?.code).toBe("invalid-test-report");
  });

  it("reports abnormal child exit and missing report structurally", () => {
    const killed = makeTempDir();

    fakeVitest(killed, 'process.kill(process.pid, "SIGKILL");\n');
    const abnormal = runVitest({ cwd: killed, minTests: 1 });

    expect(abnormal.status).toBe("fail");
    expect(abnormal.error?.code).toBe("test-abnormal-exit");
    expect(abnormal.exitSignal).toBe("SIGKILL");

    const missing = makeTempDir();

    fakeVitest(missing, "process.exitCode = 1;\n");
    const noReport = runVitest({ cwd: missing, minTests: 1 });

    expect(noReport.status).toBe("fail");
    expect(noReport.error?.code).toBe("missing-test-report");
  });
});

describe("atomic evidence writes and rerun rollback", () => {
  it("writes restricted atomic files without leaving temp files", () => {
    const outDir = makeTempDir();
    const writer = createEvidenceWriter({
      outDir,
      configHash: CONFIG_HASH,
      corpusHash: CORPUS_HASH,
    });
    const target = writer.writeText("note.txt", "hello");

    expect(fs.readFileSync(target, "utf-8")).toBe("hello");
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    expect(
      fs.readdirSync(outDir).filter((name) => name.endsWith(".tmp"))
    ).toEqual([]);

    fs.mkdirSync(path.join(outDir, "directory.txt"));

    expect(() => writer.writeText("directory.txt", "x")).toThrow(/directory/);
    expect(
      fs.readdirSync(outDir).filter((name) => name.endsWith(".tmp"))
    ).toEqual([]);

    const outside = path.join(makeTempDir(), "outside.txt");

    fs.writeFileSync(outside, "original", "utf-8");
    fs.symlinkSync(outside, path.join(outDir, "link.txt"));

    expect(() => writer.writeText("link.txt", "overwrite")).toThrow(
      "Invalid evidence file name"
    );
    expect(fs.readFileSync(outside, "utf-8")).toBe("original");
  });

  it("preserves old evidence and writes aborted status when a rerun fails", async () => {
    const cwd = makeTempDir("cj-p0a-cli-");
    const outDir = path.join(cwd, "run");

    writeCliConfig(cwd);
    initGitRepo(cwd);
    const deps = cliDeps(cwd);
    const firstStderr: string[] = [];
    const first = await runVvCli(
      ["detect", "--out", outDir],
      {
        stdout: { write() {} },
        stderr: { write: (chunk: string) => firstStderr.push(chunk) },
      },
      deps
    );

    if (first >= 2) {
      throw new Error(`first run failed: ${firstStderr.join("")}`);
    }

    expect(first).toBeLessThan(2);

    const managed = ["run-manifest.json", "summary.md", stageFile("detect")];
    const before = new Map(
      managed.map((name) => [
        name,
        fs.readFileSync(path.join(outDir, name), "utf-8"),
      ])
    );
    const stderr: string[] = [];
    const failingCode = await runVvCli(
      ["detect", "--out", outDir, "--force", "--json"],
      {
        stdout: {
          write() {
            throw new Error("stdout exploded during rerun");
          },
        },
        stderr: { write: (chunk: string) => stderr.push(chunk) },
      },
      deps
    );

    expect(failingCode).toBe(2);
    expect(stderr.join("")).toContain("stdout exploded");

    for (const name of managed) {
      expect(fs.readFileSync(path.join(outDir, name), "utf-8"), name).toBe(
        before.get(name)
      );
    }

    const aborted = readJson<{
      status: string;
      error: string;
      integrity: { signed: boolean; consistencyOnly: boolean };
    }>(path.join(outDir, "aborted.json"));

    expect(aborted.status).toBe("aborted");
    expect(aborted.error).toContain("stdout exploded");
    expect(aborted.integrity.signed).toBe(false);
    expect(aborted.integrity.consistencyOnly).toBe(true);
    expect(fs.readdirSync(outDir).some((name) => name.endsWith(".tmp"))).toBe(
      false
    );
  }, 30_000);

  it("rejects fresh runs that fail strict verification on a non-git cwd", async () => {
    const cwd = makeTempDir("cj-p0a-nongit-");
    const outDir = path.join(cwd, "run");

    writeCliConfig(cwd);
    const stderr: string[] = [];
    const code = await runVvCli(
      ["detect", "--out", outDir],
      {
        stdout: { write() {} },
        stderr: { write: (chunk: string) => stderr.push(chunk) },
      },
      cliDeps(cwd, collectEnvironment({ cwd }))
    );

    expect(code).toBe(2);
    expect(stderr.join("")).toMatch(/contentHash|must be available|worktree/);

    const aborted = readJson<{ status: string; error: string }>(
      path.join(outDir, "aborted.json")
    );

    expect(aborted.status).toBe("aborted");
    expect(aborted.error).toMatch(/contentHash|must be available|worktree/);
  }, 30_000);

  it("refuses symlinked --out without writing or cleaning outside the root", async () => {
    const cwd = makeTempDir("cj-p0a-link-cwd-");
    const outside = makeTempDir("cj-p0a-link-out-");
    const outsideTmp = path.join(outside, "stale.tmp-123");
    const outsideSummary = path.join(outside, "summary.md");

    fs.writeFileSync(outsideTmp, "keep\n", "utf-8");
    fs.writeFileSync(outsideSummary, "original summary\n", "utf-8");
    writeCliConfig(cwd);
    const outDir = path.join(cwd, "run");

    fs.symlinkSync(outside, outDir, "dir");

    const stderr: string[] = [];
    const code = await runVvCli(
      ["detect", "--out", outDir, "--force"],
      {
        stdout: { write() {} },
        stderr: { write: (chunk: string) => stderr.push(chunk) },
      },
      cliDeps(cwd, collectEnvironment({ cwd }))
    );

    expect(code).toBe(2);
    expect(stderr.join("")).toMatch(/symbolic link/);
    expect(fs.existsSync(outsideTmp)).toBe(true);
    expect(fs.existsSync(path.join(outside, "aborted.json"))).toBe(false);
    expect(fs.readFileSync(outsideSummary, "utf-8")).toBe("original summary\n");
  }, 30_000);

  it("rejects --out paths through a symlinked ancestor or outside cwd", async () => {
    const cwd = makeTempDir("cj-p0a-ancestor-cwd-");
    const outside = makeTempDir("cj-p0a-ancestor-out-");
    const existingOutside = path.join(outside, "existing");

    fs.mkdirSync(existingOutside, { recursive: true });
    fs.writeFileSync(path.join(existingOutside, "keep.txt"), "keep\n", "utf-8");
    writeCliConfig(cwd);
    fs.symlinkSync(outside, path.join(cwd, "link"), "dir");

    const deps = cliDeps(cwd, collectEnvironment({ cwd }));

    for (const target of ["link/run", "link/existing"]) {
      const stderr: string[] = [];
      const code = await runVvCli(
        ["detect", "--out", target, "--force"],
        {
          stdout: { write() {} },
          stderr: { write: (chunk: string) => stderr.push(chunk) },
        },
        deps
      );

      expect(code, target).toBe(2);
      expect(stderr.join(""), target).toMatch(/symbolic link/);
    }

    expect(fs.existsSync(path.join(outside, "run"))).toBe(false);
    expect(fs.existsSync(path.join(existingOutside, "aborted.json"))).toBe(
      false
    );
    expect(
      fs.readFileSync(path.join(existingOutside, "keep.txt"), "utf-8")
    ).toBe("keep\n");

    const stderr: string[] = [];
    const absoluteTarget = path.join(outside, "absolute");
    const code = await runVvCli(
      ["detect", "--out", absoluteTarget],
      {
        stdout: { write() {} },
        stderr: { write: (chunk: string) => stderr.push(chunk) },
      },
      deps
    );

    expect(code).toBe(2);
    expect(stderr.join("")).toMatch(/escapes cwd/);
    expect(fs.existsSync(absoluteTarget)).toBe(false);
  }, 30_000);
});

describe("evidence verification result collector", () => {
  it("returns structured issues without throwing for integrity failures", () => {
    const { root, outDir } = writeValidDir();
    const verifyFile = path.join(outDir, stageFile("verify"));
    const artifact = readJson<StageArtifact>(verifyFile);

    artifact.status = "fail";
    writeJson(verifyFile, artifact);

    const result = collectEvidenceVerification(outDir, verifyOptions(root));

    expect(result.ok).toBe(false);
    expect(result.issues).not.toEqual([]);
    expect(result.manifest?.runId).toBe(RUN_ID);
    expect(result.integrity.consistencyOnly).toBe(true);
  });
});
