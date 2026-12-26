import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  computePayloadHash,
  createEvidenceWriter,
  genesisHash,
} from "./vv/evidence.js";
import type { EnvironmentWorktree } from "./vv/harness/environment.js";
import { STAGE_ORDER, stageFile } from "./vv/stage-order.js";
import type { StageName } from "./vv/stage-order.js";

const root = process.cwd();
const scriptsDir = path.join(root, ".github", "scripts");
const temporaryDirectories: string[] = [];

const COMMIT = "a".repeat(40);
const OTHER_COMMIT = "b".repeat(40);

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { force: true, recursive: true });
  }
});

function temporaryDirectory(prefix: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));

  temporaryDirectories.push(directory);
  return directory;
}

function writeFile(file: string, content: string | Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function sha256(content: string | Buffer) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function runNode(
  script: string,
  args: string[],
  options: { cwd?: string; env?: Record<string, string> } = {}
) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd ?? root,
    encoding: "utf8",
    env: { ...process.env, ...options.env },
  });
}

function runBash(
  script: string,
  options: {
    cwd?: string;
    env?: Record<string, string>;
    pathPrefix?: string;
  } = {}
) {
  const pathValue = options.pathPrefix ?? path.dirname(process.execPath);

  return spawnSync("/bin/bash", ["-c", script], {
    cwd: options.cwd ?? root,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${pathValue}:${options.env?.PATH ?? process.env.PATH ?? ""}`,
      ...options.env,
    },
  });
}

function read(relative: string) {
  return fs.readFileSync(path.join(root, relative), "utf-8");
}

function leadingSpaces(line: string) {
  return line.length - line.trimStart().length;
}

function jobBlock(workflow: string, jobId: string) {
  const lines = workflow.split("\n");
  const start = lines.indexOf(`  ${jobId}:`);

  if (start < 0) {
    throw new Error(`missing workflow job: ${jobId}`);
  }

  let end = lines.length;

  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^ {0,2}[^\s#]/u.test(lines[index] ?? "")) {
      end = index;
      break;
    }
  }

  return lines.slice(start, end).join("\n");
}

function stepBlock(job: string, stepName: string) {
  const lines = job.split("\n");
  const start = lines.findIndex(
    (line) => line.trim() === `- name: ${stepName}`
  );

  if (start < 0) {
    throw new Error(`missing workflow step: ${stepName}`);
  }

  const indent = leadingSpaces(lines[start] ?? "");
  let end = lines.length;

  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    if (line.trim() === "") {
      continue;
    }

    if (leadingSpaces(line) < indent) {
      end = index;
      break;
    }

    if (leadingSpaces(line) === indent && line.trimStart().startsWith("- ")) {
      end = index;
      break;
    }
  }

  return lines.slice(start, end).join("\n");
}

function stepRun(job: string, stepName: string) {
  const lines = stepBlock(job, stepName).split("\n");
  const runIndex = lines.findIndex((line) =>
    /^\s*run:\s*(?:&[\w-]+\s+)?\|/u.test(line)
  );

  if (runIndex < 0) {
    throw new Error(`step ${stepName} has no block run script`);
  }

  const runIndent = leadingSpaces(lines[runIndex] ?? "");
  const content: string[] = [];

  for (let index = runIndex + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    if (line.trim() === "") {
      content.push("");
      continue;
    }

    if (leadingSpaces(line) <= runIndent) {
      break;
    }

    content.push(line);
  }

  while (content.at(-1) === "") {
    content.pop();
  }

  const baseIndent = Math.min(
    ...content.filter((line) => line.trim() !== "").map(leadingSpaces)
  );

  return content
    .map((line) => (line.trim() === "" ? "" : line.slice(baseIndent)))
    .join("\n");
}

function commentless(text: string) {
  return text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
}

function assertWorkflowStructure(relative: string) {
  const text = read(relative);
  const lines = text.split("\n");

  expect(text, `${relative} uses CRLF`).not.toContain("\r");
  expect(text, `${relative} uses tabs`).not.toContain("\t");
  expect(lines[0], `${relative} must start with a name key`).toMatch(
    /^name: /u
  );
  expect(lines, `${relative} must define on:`).toContain("on:");
  expect(lines, `${relative} must define jobs:`).toContain("jobs:");

  let blockIndent: number | null = null;

  for (const line of lines) {
    if (blockIndent !== null) {
      if (line.trim() === "") {
        continue;
      }

      if (leadingSpaces(line) > blockIndent) {
        continue;
      }

      blockIndent = null;
    }

    if (/:\s*(?:&[\w-]+\s+)?[|>][-+]?\s*$/u.test(line)) {
      blockIndent = leadingSpaces(line);
      continue;
    }

    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      continue;
    }

    expect(
      leadingSpaces(line) % 2,
      `${relative}: odd indentation in line: ${line}`
    ).toBe(0);
  }

  const jobsIndex = lines.indexOf("jobs:");
  const jobIds: string[] = [];

  for (let index = jobsIndex + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    if (/^[^\s#]/u.test(line)) {
      break;
    }

    const match = /^ {2}([A-Za-z0-9_-]+):\s*$/u.exec(line);
    const jobId = match?.[1];

    if (jobId) {
      jobIds.push(jobId);
    }
  }

  expect(jobIds.length, `${relative} must define jobs`).toBeGreaterThan(0);
  expect(new Set(jobIds).size, `${relative} has duplicate job ids`).toBe(
    jobIds.length
  );

  for (const jobId of jobIds) {
    const job = commentless(jobBlock(text, jobId));

    if (job.includes("uses: ./.github/workflows/")) {
      expect(job, `${relative}:${jobId} reusable workflow job`).toContain(
        "uses: ./.github/workflows/"
      );
    } else {
      expect(job, `${relative}:${jobId} needs runs-on`).toMatch(
        /^\s{4}runs-on:/mu
      );
      expect(job, `${relative}:${jobId} needs steps`).toContain("steps:");
    }
  }

  expect(
    runNode(path.join(scriptsDir, "check-action-pins.mjs"), []).status,
    `${relative} action pins`
  ).toBe(0);
}

interface CiRunFixture {
  conclusion: string | null;
  event: string;
  head_branch: string;
  head_repository: { full_name?: string } | null;
  head_sha: string;
  id: number;
  path: string;
  repository: { full_name?: string } | null;
  status: string | null;
}

interface CiArtifactFixture {
  expired?: boolean;
  id: number;
  name: string;
  size_in_bytes: number;
  workflow_run?: { id?: number } | null;
}

interface CiProvenanceFixture {
  artifacts: {
    artifacts: CiArtifactFixture[];
    total_count: number;
  };
  run: CiRunFixture;
}

interface CiProvenanceOverrides {
  artifact?: Partial<CiArtifactFixture>;
  artifacts?: CiArtifactFixture[];
  run?: Partial<CiRunFixture>;
}

function ciProvenanceFixture(overrides: CiProvenanceOverrides = {}) {
  const artifacts = overrides.artifacts ?? [
    {
      expired: false,
      id: 77,
      name: "vv-evidence-trusted",
      size_in_bytes: 4096,
      workflow_run: { id: 4242 },
      ...overrides.artifact,
    },
  ];
  const fixture: CiProvenanceFixture = {
    artifacts: {
      artifacts,
      total_count: artifacts.length,
    },
    run: {
      conclusion: "success",
      event: "push",
      head_branch: "main",
      head_repository: { full_name: "owner/repo" },
      head_sha: COMMIT,
      id: 4242,
      path: ".github/workflows/ci.yml",
      repository: { full_name: "owner/repo" },
      status: "completed",
      ...overrides.run,
    },
  };

  return fixture;
}

interface CiProvenanceOptions {
  checkoutSha?: string;
  event?: string;
  mainSha?: string;
  repository?: string;
  requestedSha?: string;
  runId?: string;
}

function verifyCiProvenance(
  directory: string,
  metadata: CiProvenanceFixture | string,
  options: CiProvenanceOptions = {}
) {
  const metadataFile = path.join(
    directory,
    `ci-metadata-${String(Math.random()).slice(2)}.json`
  );

  writeFile(
    metadataFile,
    typeof metadata === "string" ? metadata : JSON.stringify(metadata)
  );

  return runNode(path.join(scriptsDir, "verify-ci-provenance.mjs"), [
    "--event",
    options.event ?? "workflow_run",
    "--requested-sha",
    options.requestedSha ?? COMMIT,
    "--run-id",
    options.runId ?? "4242",
    "--main-sha",
    options.mainSha ?? COMMIT,
    "--checkout-sha",
    options.checkoutSha ?? COMMIT,
    "--repository",
    options.repository ?? "owner/repo",
    "--metadata",
    metadataFile,
  ]);
}

interface EvidenceManifestFixture {
  cases: {
    capabilities: Record<string, string | number | boolean | null>;
    id: string;
    inputHash: string;
    kind: string;
    optionsHash: string;
  }[];
  command: string;
  configHash: string;
  contentHash: string;
  corpusHash: string;
  cwd: string;
  environment: {
    arch: string;
    git: {
      available: boolean;
      branch: string;
      commit: string;
      dirty: boolean | null;
      reason?: string | null;
    };
    node: string;
    package: { name: string | null; version: string | null };
    platform: string;
    timezone: string | null;
    toolVersions: Record<string, string>;
    worktree: {
      available: boolean;
      digestVersion?: EnvironmentWorktree["digestVersion"];
      files: number;
      hash: string;
      reason?: string | null;
    };
  };
  options: {
    approver: string | null;
    baseline: string | null;
    note: string | null;
    updateBaseline: boolean;
  };
  runId: string;
  schemaVersion: number;
  stages: string[];
  startedAt: string;
  strict: boolean;
  writtenAt: string;
}

function runIdToIso(runId: string) {
  return runId.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/u, "T$1:$2:$3.$4Z");
}

function freshRunId() {
  return new Date().toISOString().replaceAll(/[:.]/gu, "-");
}

function makeManifest(
  runId: string,
  overrides: Partial<EvidenceManifestFixture> = {}
) {
  const iso = runIdToIso(runId);
  const manifest: EvidenceManifestFixture = {
    schemaVersion: 1,
    runId,
    command: "all",
    stages: [...STAGE_ORDER],
    startedAt: iso,
    writtenAt: iso,
    cwd: "/repo",
    configHash: "1".repeat(64),
    corpusHash: "2".repeat(64),
    contentHash: "3".repeat(64),
    strict: true,
    options: {
      updateBaseline: false,
      baseline: null,
      approver: null,
      note: null,
    },
    environment: {
      node: "v-test",
      platform: "linux",
      arch: "x64",
      timezone: "UTC",
      package: { name: "cj", version: "2.0.1" },
      toolVersions: {},
      git: {
        available: true,
        branch: "main",
        commit: COMMIT,
        dirty: false,
        reason: null,
      },
      worktree: {
        available: true,
        digestVersion: "cj-worktree-v2",
        files: 1,
        hash: "3".repeat(64),
        reason: null,
      },
    },
    cases: [],
    ...overrides,
  };

  return manifest;
}

function writeEvidenceRun(
  reportsDir: string,
  runId: string,
  manifest: EvidenceManifestFixture = makeManifest(runId)
) {
  const runDir = path.join(reportsDir, runId);

  writeFile(
    path.join(runDir, "run-manifest.json"),
    `${JSON.stringify(manifest)}\n`
  );
  return runDir;
}

interface EvidenceEnvelopeFixture {
  evidence?: {
    artifact?: string;
    chainHash?: string;
    payloadHash?: string;
    schemaVersion?: number;
    stage?: string;
    worktreeDigestVersion?: string;
    writtenAt?: string;
  };
}

interface MutableConfirmFixture extends EvidenceEnvelopeFixture {
  chain?: {
    chainHash?: string;
    steps?: { stage?: string }[];
  };
}

interface ConfirmChainMutation {
  expected: string;
  label: string;
  mutate: (confirm: MutableConfirmFixture) => void;
}

function rewriteEvidenceEnvelopes(
  runDir: string,
  manifest: EvidenceManifestFixture
) {
  let chain = genesisHash({
    configHash: manifest.configHash,
    corpusHash: manifest.corpusHash,
    manifest,
  });

  for (const stage of STAGE_ORDER) {
    const file = path.join(runDir, stageFile(stage));
    // SAFETY: every file comes from STAGE_ORDER and was written by the fixture writer.
    const artifact = JSON.parse(
      fs.readFileSync(file, "utf-8")
    ) as EvidenceEnvelopeFixture;
    const payloadHash = computePayloadHash(artifact);

    chain = sha256(`${chain}:${payloadHash}`);
    artifact.evidence = {
      ...artifact.evidence,
      payloadHash,
      chainHash: chain,
    };
    writeFile(file, `${JSON.stringify(artifact)}\n`);
  }
}

function runEvidenceVerifier(directory: string, args: string[]) {
  return runNode(path.join(scriptsDir, "verify-evidence-run.mjs"), args, {
    cwd: directory,
  });
}

function writeEvidenceChain(
  reportsDir: string,
  runId: string,
  manifest: EvidenceManifestFixture = makeManifest(runId),
  stages: readonly StageName[] = STAGE_ORDER
) {
  const runDir = path.join(reportsDir, runId);
  const writer = createEvidenceWriter({
    outDir: runDir,
    configHash: manifest.configHash,
    corpusHash: manifest.corpusHash,
  });

  writer.writeManifest(manifest);

  const genesis = genesisHash({
    configHash: manifest.configHash,
    corpusHash: manifest.corpusHash,
    manifest,
  });
  const upstreamSteps: {
    stage: (typeof STAGE_ORDER)[number];
    payloadHash: string;
    chainHash: string;
  }[] = [];

  const meta = {
    schemaVersion: 1,
    configHash: manifest.configHash,
    corpusHash: manifest.corpusHash,
    toolVersion: "test",
  };

  for (const stage of stages) {
    const baseArtifact =
      stage === "accept"
        ? { stage, status: "pass", verdict: "ACCEPTED", meta }
        : { stage, status: "pass", meta };
    const artifact =
      stage === "confirm"
        ? {
            ...baseArtifact,
            chain: {
              genesis,
              chainHash: writer.chainHash,
              steps: upstreamSteps.map((step) => ({ ...step })),
            },
          }
        : baseArtifact;
    const saved = writer.writeStage(stage, artifact);

    if (stage !== "confirm") {
      upstreamSteps.push({
        stage,
        payloadHash: saved.result.evidence?.payloadHash ?? "",
        chainHash: saved.chainHash,
      });
    }
  }

  return runDir;
}

function runAssertStage(directory: string, stage = "test") {
  return runNode(path.join(scriptsDir, "assert-stage.mjs"), [stage], {
    cwd: directory,
  });
}

function writeArtifactFixture(directory: string) {
  const packageVersion = "2.0.1";
  const tarballName = `cj-${packageVersion}.tgz`;
  const tarballPath = path.join(directory, "dist", tarballName);
  const sbomPath = path.join(directory, "dist", "sbom.cdx.json");

  writeFile(
    path.join(directory, "packages", "cj", "package.json"),
    `${JSON.stringify({ name: "cj", version: packageVersion })}\n`
  );
  writeFile(
    path.join(directory, "package.json"),
    `${JSON.stringify({ name: "monorepo", packageManager: "pnpm@12.26.0" })}\n`
  );
  writeFile(path.join(directory, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  writeFile(
    path.join(
      directory,
      ".github",
      "actions",
      "setup-environment",
      "action.yml"
    ),
    [
      "name: setup",
      "runs:",
      "  using: composite",
      "  steps:",
      "    - run: echo",
      "      env:",
      "        OPEN_ONTOLOGIES_VERSION: v2.1.0",
      `        OPEN_ONTOLOGIES_SHA256: ${"e".repeat(64)}`,
      "",
    ].join("\n")
  );
  writeFile(tarballPath, `tarball-${packageVersion}`);
  writeFile(sbomPath, '{"bomFormat":"CycloneDX"}\n');

  return {
    lockfile: "pnpm-lock.yaml",
    packageJson: "packages/cj/package.json",
    sbomPath,
    setupAction: ".github/actions/setup-environment/action.yml",
    tarballName,
    tarballPath,
  };
}

const VV_RUN_ID = "2026-12-19T00-00-00-000Z";

function writeManifestForFixture(
  directory: string,
  mode: "cd-release-candidate" | "release-rebuild",
  options: { ciRunId?: string; tag?: string; vvRunId?: string } = {}
) {
  const fixture = writeArtifactFixture(directory);
  const args = [
    "--dist",
    "dist",
    "--commit",
    COMMIT,
    "--ref",
    mode === "release-rebuild" ? "refs/tags/v2.0.1" : "refs/heads/main",
    "--tag",
    options.tag ?? (mode === "release-rebuild" ? "v2.0.1" : ""),
    "--package-json",
    fixture.packageJson,
    "--lockfile",
    fixture.lockfile,
    "--vv-run-id",
    options.vvRunId ?? VV_RUN_ID,
    "--artifact-mode",
    mode,
    "--root-package-json",
    "package.json",
    "--install-open-ontologies",
    mode === "release-rebuild" ? "true" : "false",
    "--setup-action",
    fixture.setupAction,
    "--repository",
    "owner/repo",
  ];

  if (mode === "cd-release-candidate") {
    args.push("--ci-run-id", options.ciRunId ?? "4242");
  }

  const written = runNode(
    path.join(scriptsDir, "write-artifact-manifest.mjs"),
    args,
    { cwd: directory }
  );

  expect(written.status, written.stderr).toBe(0);

  return fixture;
}

function writeChecksums(directory: string) {
  const dist = path.join(directory, "dist");
  const entries = fs
    .readdirSync(dist)
    .filter((name) => name !== "SHA256SUMS")
    .sort();
  const lines = entries.map(
    (name) => `${sha256(fs.readFileSync(path.join(dist, name)))}  ./${name}`
  );

  writeFile(path.join(dist, "SHA256SUMS"), `${lines.join("\n")}\n`);
  return entries;
}

interface ArtifactManifestDocument {
  artifactMode: string;
  ciRunId: string | null;
  commit: string;
  lockfile: { path: string; sha256: string };
  package: { name: string; version: string };
  publishable: boolean;
  ref: string;
  sbom: { name: string; sha256: string; bytes: number };
  tag: string | null;
  tarball: { name: string; sha256: string; bytes: number };
  toolchain: {
    arch: string;
    node: string;
    openOntologies: { version: string; sha256: string } | null;
    platform: string;
    pnpm: string;
  };
  vvRunId: string;
}

function readManifestObject(directory: string) {
  // SAFETY: the manifest is produced by write-artifact-manifest.mjs in these
  // fixture tests; malformed manifests are written and rejected separately.
  return JSON.parse(
    fs.readFileSync(
      path.join(directory, "dist", "artifact-manifest.json"),
      "utf-8"
    )
  ) as ArtifactManifestDocument;
}

function updateManifestAndChecksums(
  directory: string,
  mutate: (manifest: ReturnType<typeof readManifestObject>) => void
) {
  const manifestPath = path.join(directory, "dist", "artifact-manifest.json");
  const manifest = readManifestObject(directory);

  mutate(manifest);
  writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  writeChecksums(directory);
}

function verifyManifest(
  directory: string,
  mode: "cd-release-candidate" | "release-rebuild",
  options: {
    ciRunId?: string;
    commit?: string;
    nodeVersion?: string;
    openOntologiesSha256?: string;
    openOntologiesVersion?: string;
    pnpmVersion?: string;
    ref?: string;
    repository?: string;
    tag?: string;
    vvRunId?: string;
  } = {}
) {
  const args = [
    "--dist",
    "dist",
    "--artifact-mode",
    mode,
    "--expected-commit",
    options.commit ?? COMMIT,
    "--expected-ref",
    options.ref ??
      (mode === "release-rebuild" ? "refs/tags/v2.0.1" : "refs/heads/main"),
    "--expected-vv-run-id",
    options.vvRunId ?? VV_RUN_ID,
    "--expected-repository",
    options.repository ?? "owner/repo",
    "--expected-node-version",
    options.nodeVersion ?? process.version,
    "--expected-pnpm-version",
    options.pnpmVersion ?? "12.26.0",
    "--expected-open-ontologies-version",
    options.openOntologiesVersion ?? "v2.1.0",
    "--expected-open-ontologies-sha256",
    options.openOntologiesSha256 ?? "e".repeat(64),
    "--package-json",
    "packages/cj/package.json",
    "--lockfile",
    "pnpm-lock.yaml",
  ];

  if (mode === "release-rebuild") {
    args.push("--expected-tag", options.tag ?? "v2.0.1");
  }

  if (options.ciRunId !== undefined) {
    args.push("--expected-ci-run-id", options.ciRunId);
  }

  return runNode(path.join(scriptsDir, "assert-artifact-manifest.mjs"), args, {
    cwd: directory,
  });
}

function createFakeOpenOntologiesEnv(
  directory: string,
  options: {
    arch?: string;
    checksumOk?: boolean;
    platform?: string;
  } = {}
) {
  const fakeBin = path.join(directory, "fake-bin");

  temporaryDirectories.push(directory);
  writeFile(
    path.join(fakeBin, "uname"),
    [
      "#!/bin/sh",
      'if [ "$1" = "-s" ]; then',
      `  printf '%s' '${options.platform ?? "Linux"}'`,
      "else",
      `  printf '%s' '${options.arch ?? "x86_64"}'`,
      "fi",
      "",
    ].join("\n")
  );
  writeFile(
    path.join(fakeBin, "curl"),
    [
      "#!/bin/sh",
      "out=''",
      "while [ $# -gt 0 ]; do",
      '  case "$1" in',
      '    -o) out="$2"; shift 2 ;;',
      "    *) shift ;;",
      "  esac",
      "done",
      "printf '%s\\n' '#!/bin/sh' 'exit 0' > \"$out\"",
      "",
    ].join("\n")
  );
  writeFile(
    path.join(fakeBin, "sha256sum"),
    // Consume the checksum line like sha256sum -c - so pipefail cannot see SIGPIPE.
    [
      "#!/bin/sh",
      "IFS= read -r checksum || exit 1",
      `exit ${options.checksumOk === false ? 1 : 0}`,
      "",
    ].join("\n")
  );

  for (const entry of fs.readdirSync(fakeBin)) {
    // oxlint-disable-next-line sonarjs/file-permissions -- fixture stubs must be executable
    fs.chmodSync(path.join(fakeBin, entry), 0o700);
  }

  const runnerTemp = path.join(directory, "runner-temp");
  const installDir = path.join(directory, "install");

  fs.mkdirSync(runnerTemp, { recursive: true });
  fs.mkdirSync(installDir, { recursive: true });

  return { fakeBin, installDir, runnerTemp };
}

describe("workflow YAML structure", () => {
  for (const workflow of [
    "ci.yml",
    "cd.yml",
    "reusable-ci.yml",
    "release.yml",
    "publish.yml",
    "codeql.yml",
    "dependency-review.yml",
  ]) {
    it(`is structurally valid: ${workflow}`, () => {
      assertWorkflowStructure(`.github/workflows/${workflow}`);
    });
  }
});

describe("action pin enforcement", () => {
  function runPins(files: Record<string, string>) {
    const directory = temporaryDirectory("cj-action-pins-");
    const script = path.join(
      directory,
      ".github",
      "scripts",
      "check-action-pins.mjs"
    );

    writeFile(
      script,
      fs.readFileSync(path.join(scriptsDir, "check-action-pins.mjs"))
    );

    for (const [relative, content] of Object.entries(files)) {
      writeFile(path.join(directory, relative), content);
    }

    return runNode(script, [], { cwd: directory });
  }

  it("accepts pinned, quoted, flow-style and local action references", () => {
    const result = runPins({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  ci:",
        "    steps:",
        "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
        '      - "uses": "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce"',
        "      - 'uses' : actions/cache@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce",
        "      - { uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 }",
        "      - uses: ./.github/actions/local",
        "",
      ].join("\n"),
    });

    expect(result.status, result.stderr).toBe(0);
  });

  it("rejects unpinned or empty uses keys in quoted, spaced and flow form", () => {
    const variants: [string, string][] = [
      ["quoted key", '      - "uses": actions/checkout@v4'],
      ["single-quoted key", "      - 'uses': actions/checkout@v4"],
      ["space before colon", "      - uses : actions/checkout@v4"],
      ["flow mapping", "      - { uses: actions/checkout@v4 }"],
      ["empty value", "      - uses:"],
    ];

    for (const [label, line] of variants) {
      const result = runPins({
        ".github/workflows/ci.yml": [
          "jobs:",
          "  ci:",
          "    steps:",
          line,
          "",
        ].join("\n"),
      });

      expect(result.status, label).toBe(1);
    }
  });
});

describe("npm publishing from a signed release", () => {
  const workflow = read(".github/workflows/publish.yml");
  const prepare = jobBlock(workflow, "prepare");
  const publish = jobBlock(workflow, "publish");

  it("isolates OIDC from package execution and excludes failed or dry runs", () => {
    expect(workflow).toContain("workflows: [Release]");
    expect(prepare).toContain(
      "github.event.workflow_run.conclusion == 'success'"
    );
    expect(prepare).toContain(
      "github.event.workflow_run.head_repository.full_name == github.repository"
    );
    expect(prepare).toContain("github.ref == 'refs/heads/main'");
    expect(prepare).not.toContain("id-token: write");
    expect(publish).toContain(
      "needs.prepare.outputs.publish == 'true' && !inputs.dry_run"
    );
    expect(publish).toContain("id-token: write");
    expect(publish).toContain("environment: npm");
    expect(publish).not.toContain("actions/checkout");
    expect(publish).not.toContain("npm install");
    expect(publish).toContain(
      'npm publish "$archive" --access public --ignore-scripts --provenance'
    );
  });

  it("requires the latest tag, upstream commit and both valid attestations", () => {
    const cwd = temporaryDirectory("cj-npm-source-");
    const script = stepRun(prepare, "Verify stable release and its assets");
    const run = (changes: Record<string, string>) =>
      runBash(
        `git() { if [[ $1 == rev-parse ]]; then echo '${COMMIT}'; else [[ $1 == merge-base ]]; fi; }
       gh() {
         case $1 in
           api) echo v2.1.0 ;;
           release) [[ $2 == download ]] ;;
           attestation) echo "$3"; [[ "$3" != */"$REJECT" ]] ;;
           *) return 2 ;;
         esac
       }
       ${script}`,
        {
          cwd,
          env: {
            GITHUB_EVENT_NAME: "workflow_run",
            GITHUB_REPOSITORY: "owner/repo",
            GITHUB_OUTPUT: path.join(cwd, "output"),
            RUNNER_TEMP: cwd,
            TAG: "v2.1.0",
            RUN_COMMIT: COMMIT,
            REJECT: "none",
            ...changes,
          },
        }
      );

    const result = run({});

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("/release/artifact-manifest.json");
    expect(result.stdout).toContain("/release/cj-2.1.0.tgz");
    expect(run({ TAG: "v2.0.0" }).status).toBe(1);
    expect(run({ RUN_COMMIT: OTHER_COMMIT }).status).toBe(1);
    expect(run({ REJECT: "artifact-manifest.json" }).status).toBe(1);
    expect(run({ REJECT: "cj-2.1.0.tgz" }).status).toBe(1);
  });

  const version = "2.2.0";
  const integrity = `sha512-${crypto.createHash("sha512").update("tested").digest("base64")}`;

  it("rechecks the registry before an OIDC retry and isolates read-only verification", () => {
    const verify = jobBlock(workflow, "verify");
    const guard = stepBlock(prepare, "Check registry before publishing");

    const preview = stepBlock(prepare, "Preview the new version");

    expect(guard).toContain("run: &registry_check |");

    expect(preview).toContain("if: steps.check.outputs.publish == 'true'");
    expect(preview).toContain("--ignore-scripts --dry-run");
    expect(guard).toContain("MODE: plan");
    expect(publish).toContain("MODE: plan");
    expect(publish).toContain("run: *registry_check");
    expect(publish.indexOf("run: *registry_check")).toBeLessThan(
      publish.indexOf("npm publish")
    );
    expect(stepBlock(publish, "Publish scoped archive")).toContain(
      "if: steps.recheck.outputs.publish == 'true'"
    );
    expect(verify).toContain("needs: [prepare, publish]");
    expect(verify).toContain("!cancelled()");
    expect(verify).toContain("needs.prepare.result == 'success'");
    expect(verify).toContain("needs.publish.result == 'success'");
    expect(verify).toContain("needs.publish.result == 'skipped'");
    expect(verify).toContain("needs.prepare.outputs.publish == 'false'");
    expect(verify).toContain("permissions: {}");
    expect(verify).toContain("MODE: verify");
    expect(verify).toContain("run: *registry_check");
    expect(verify).not.toMatch(/id-token|npm publish|environment: npm/u);
  });

  it("permits manual verification without running the publishing path", () => {
    const verify = jobBlock(workflow, "verify");
    const disabled = "if: ${{ !inputs.verify_only }}";

    expect(workflow).toMatch(
      /verify_only:\n +description: [^\n]+\n +type: boolean\n +default: false/u
    );
    expect(stepBlock(prepare, "Check registry before publishing")).toContain(
      disabled
    );
    expect(stepBlock(prepare, "Smoke-test the scoped CLI and API")).toContain(
      disabled
    );
    expect(
      stepBlock(prepare, "Pack scoped CLI from verified release")
    ).not.toContain("if:");
    expect(publish).toContain("!inputs.dry_run && !inputs.verify_only");
    expect(verify).toContain(
      "needs.publish.result == 'skipped' && (inputs.verify_only ||"
    );
    expect(verify).toContain(
      "INTEGRITY: ${{ needs.prepare.outputs.integrity }}"
    );
  });

  it("checks the downloaded archive before the only npm write", () => {
    const cwd = temporaryDirectory("cj-npm-oidc-");
    const script = stepRun(publish, "Publish scoped archive");
    const archive = `./calderknox-cj-${version}.tgz`;
    const run = (content: string) => {
      writeFile(path.join(cwd, archive), content);
      return runBash(
        `npm() { [[ $1 == publish && $2 == '${archive}' ]] || return 2; echo published; }
         ${script}`,
        { cwd, env: { INTEGRITY: integrity, VERSION: version } }
      );
    };

    const tampered = run("changed");

    expect(tampered.status).toBe(1);
    expect(tampered.stdout).not.toContain("published");

    const success = run("tested");

    expect(success.status).toBe(0);
    expect(success.stdout.trim()).toBe("published");
  });

  function registry(latest: string, hash?: string | null) {
    return JSON.stringify({
      name: "@calderknox/cj",
      "dist-tags": { latest },
      versions: {
        ...(latest !== version && {
          [latest]: { version: latest, dist: { integrity: "sha512-other" } },
        }),
        ...(hash !== undefined && {
          [version]: { version, dist: { integrity: hash } },
        }),
      },
    });
  }

  // Replay the actual shared workflow script, including its retry schedule, offline.
  function checkRegistry(mode: "plan" | "verify", ...responses: string[]) {
    const cwd = temporaryDirectory("cj-npm-registry-");
    const output = path.join(cwd, "output");
    const script = stepRun(prepare, "Check registry before publishing");

    for (const [index, response] of responses.entries()) {
      writeFile(path.join(cwd, `response-${index}`), response);
    }
    writeFile(output, "");
    const result = runBash(
      `index=0
       sleep() {
         echo "sleep=$1"
         if [[ -f response-$((index + 1)) ]]; then index=$((index + 1)); fi
       }
       npm() { echo 'unexpected npm call' >&2; return 2; }
       curl() {
         [[ -s response-$index ]] || return 28
         printf '%s' "$(<"response-$index")"
       }
       ${script}`,
      {
        cwd,
        env: {
          GITHUB_OUTPUT: output,
          MODE: mode,
          VERSION: version,
          INTEGRITY: integrity,
        },
      }
    );

    expect(result.stderr).not.toContain("unexpected npm call");

    return { ...result, output: fs.readFileSync(output, "utf8").trim() };
  }

  const old = registry("2.1.0");
  const lagging = registry("2.1.0", integrity);
  const ready = registry(version, integrity);

  it("requires the prepared version and SHA-512 before any registry request", () => {
    const script = stepRun(prepare, "Check registry before publishing");

    for (const env of [
      { VERSION: "", INTEGRITY: integrity },
      { VERSION: version, INTEGRITY: "sha512-short" },
    ]) {
      const result = runBash(
        `curl() { return 2; }\nsleep() { :; }\n${script}`,
        {
          env: { ...env, MODE: "plan" },
        }
      );

      expect(result.status).toBe(1);
      expect(result.stdout).toContain("invalid expected version or SHA-512");
    }
  });

  it("only authorizes a missing newer version, never an exact retry or uncertain state", () => {
    expect(checkRegistry("plan", old)).toMatchObject({
      status: 0,
      output: "publish=true",
    });

    for (const snapshot of [lagging, ready]) {
      expect(checkRegistry("plan", snapshot)).toMatchObject({
        status: 0,
        output: "publish=false",
      });
    }
    for (const snapshot of [
      "",
      "{}",
      registry("2.10.0"),
      registry(version),
      registry(version, "wrong"),
    ]) {
      const result = checkRegistry("plan", snapshot);

      expect(result.status).not.toBe(0);
      expect(result.output).toBe("");
    }
  });

  it("reports every observation and waits for both the target hash and latest", () => {
    const result = checkRegistry("verify", "", old, lagging, ready);

    expect(result.status).toBe(0);
    expect(result.output).toBe("");
    expect(result.stdout.match(/expected=2\.2\.0/gu)).toHaveLength(4);
    expect(result.stdout).toContain("latest=unknown integrity=unknown");
    expect(result.stdout).toContain("latest=2.1.0 integrity=absent");
    expect(result.stdout).toContain("latest=2.1.0 integrity=match");
    expect(result.stdout).toContain("latest=2.2.0 integrity=match");
  });

  it("blocks conflicting target bytes immediately even while latest lags", () => {
    for (const latest of ["2.1.0", version]) {
      const result = checkRegistry("verify", registry(latest, "wrong"), ready);

      expect(result.status).not.toBe(0);
      expect(result.stdout).toContain("integrity=conflict");
      expect(result.stdout).not.toContain("sleep=");
    }
  });

  it("rejects malformed metadata and newer tags without retrying or writing", () => {
    for (const snapshot of [
      registry(version, null),
      registry(`${version} `, integrity),
      registry("2.10.0", integrity),
      ready + old,
    ]) {
      const result = checkRegistry("verify", snapshot, ready);

      expect(result.status).not.toBe(0);
      expect(result.stdout).not.toContain("sleep=");
      expect(result.output).toBe("");
    }
  });

  it("accepts a registry that converges after the previous 75-second limit", () => {
    const result = checkRegistry(
      "verify",
      old,
      old,
      lagging,
      lagging,
      lagging,
      ready
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("sleep=45");
    expect(result.stdout).toContain("latest=2.2.0 integrity=match");
  });

  it("bounds the propagation window and never promotes a stale latest to success", () => {
    const result = checkRegistry("verify", lagging);
    const seconds = [...result.stdout.matchAll(/sleep=(\d+)/gu)].reduce(
      (sum, entry) => sum + Number(entry[1]),
      0
    );

    expect(seconds).toBeGreaterThanOrEqual(300);
    expect(seconds).toBeLessThanOrEqual(600);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("timed out");
  });
});

describe("CD provenance enforcement", () => {
  it("requires explicit workflow_dispatch SHA and CI run inputs without github.sha fallback", () => {
    const workflow = read(".github/workflows/cd.yml");
    const body = commentless(workflow);

    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).toContain("sha:");
    expect(workflow).toContain("ci_run_id:");
    expect(body).toContain("required: true");
    expect(body).not.toContain("github.sha");
    expect(body).toContain("steps.request.outputs.sha");
    expect(body).toContain("steps.request.outputs.ci_run_id");
    expect(body).toContain("github.event.workflow_run.head_sha");
    expect(body).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(body).toContain("github.event.workflow_run.event == 'push'");
    expect(body).toContain("github.event.workflow_run.head_branch == 'main'");
    expect(body).toContain("ref: main");
    expect(body).toContain("verify-ci-provenance.mjs");
    expect(body).toContain("verify-evidence-run.mjs");
    expect(body).toContain("--mode clean");
    expect(body).toContain("--expected-commit");
    expect(body).toContain("vv-evidence-trusted");
    expect(body).toContain("write-artifact-manifest.mjs");
    expect(body).toContain("assert-artifact-manifest.mjs");
    expect(body).toContain("--artifact-mode cd-release-candidate");

    for (const flag of [
      "--expected-repository",
      "--expected-node-version",
      "--expected-pnpm-version",
      "--expected-open-ontologies-version",
      "--expected-open-ontologies-sha256",
    ]) {
      expect(body, `cd manifest ${flag}`).toContain(flag);
    }

    expect(body).not.toContain("contents: write");
    expect(body).not.toContain("id-token");
    expect(body).not.toContain("gh release create");
    expect(body).not.toContain("cj-release-candidate-${{ github.sha }}");
    expect(body).toContain("release rebuild");

    const job = jobBlock(workflow, "package");
    const names = [
      "Remove candidate-controlled trusted paths",
      "Resolve requested commit",
      "Checkout trusted CD scripts from main",
      "Prepare trusted scripts and remove trusted checkout",
      "Checkout the verified commit",
      "Verify CI provenance",
      "Download verified CI evidence",
      "Verify CI evidence run",
      "Setup environment",
      "Resolve installed Node executable",
      "Build and pack the CLI",
      "Generate SBOM",
      "Write artifact manifest",
      "Write checksums",
      "Verify artifact manifest",
      "Smoke-test the packed artifact",
      "Upload release candidate",
      "Job summary",
    ];
    const indexes = names.map((name) => {
      const index = job.indexOf(`- name: ${name}`);

      expect(index, `missing CD step: ${name}`).toBeGreaterThan(-1);

      return index;
    });

    expect(indexes).toEqual([...indexes].sort((left, right) => left - right));

    const writeManifest = stepBlock(job, "Write artifact manifest");
    const verifyManifest = stepBlock(job, "Verify artifact manifest");

    for (const block of [writeManifest, verifyManifest]) {
      expect(block).toContain("steps.installed_node.outputs.node_bin");
      expect(block).not.toContain("steps.provenance.outputs.node_bin");
    }
  });

  it("resolves workflow_run and workflow_dispatch inputs fail-closed in the request step", () => {
    const workflow = read(".github/workflows/cd.yml");
    const script = stepRun(
      jobBlock(workflow, "package"),
      "Resolve requested commit"
    );
    const cases = [
      {
        env: {
          EVENT_NAME: "workflow_run",
          EVENT_RUN_ID: "4242",
          EVENT_SHA: COMMIT,
          INPUT_RUN_ID: "",
          INPUT_SHA: "",
        },
        expected: 0,
        expectedOutput: `sha=${COMMIT}`,
      },
      {
        env: {
          EVENT_NAME: "workflow_dispatch",
          EVENT_RUN_ID: "",
          EVENT_SHA: "",
          INPUT_RUN_ID: "4242",
          INPUT_SHA: COMMIT,
        },
        expected: 0,
        expectedOutput: `sha=${COMMIT}`,
      },
      {
        env: {
          EVENT_NAME: "workflow_dispatch",
          EVENT_RUN_ID: "",
          EVENT_SHA: "",
          INPUT_RUN_ID: "4242",
          INPUT_SHA: "",
        },
        expected: 1,
      },
      {
        env: {
          EVENT_NAME: "workflow_dispatch",
          EVENT_RUN_ID: "",
          EVENT_SHA: "",
          INPUT_RUN_ID: "",
          INPUT_SHA: COMMIT,
        },
        expected: 1,
      },
      {
        env: {
          EVENT_NAME: "workflow_run",
          EVENT_RUN_ID: "4242",
          EVENT_SHA: "",
          INPUT_RUN_ID: "",
          INPUT_SHA: "",
        },
        expected: 1,
      },
      {
        env: {
          EVENT_NAME: "workflow_dispatch",
          EVENT_RUN_ID: "",
          EVENT_SHA: "",
          INPUT_RUN_ID: "4242",
          INPUT_SHA: OTHER_COMMIT.toUpperCase(),
        },
        expected: 1,
      },
      {
        env: {
          EVENT_NAME: "workflow_dispatch",
          EVENT_RUN_ID: "",
          EVENT_SHA: "",
          INPUT_RUN_ID: "0",
          INPUT_SHA: COMMIT,
        },
        expected: 1,
      },
      {
        env: {
          EVENT_NAME: "push",
          EVENT_RUN_ID: "",
          EVENT_SHA: COMMIT,
          INPUT_RUN_ID: "4242",
          INPUT_SHA: COMMIT,
        },
        expected: 1,
      },
    ];

    for (const entry of cases) {
      const directory = temporaryDirectory("cj-cd-request-");
      const outputFile = path.join(directory, "github-output.txt");

      writeFile(outputFile, "");
      const result = runBash(script, {
        cwd: directory,
        env: {
          ...entry.env,
          GITHUB_OUTPUT: outputFile,
        },
      });

      expect(
        result.status,
        `${JSON.stringify(entry.env)}: ${result.stderr}`
      ).toBe(entry.expected);

      if (entry.expectedOutput) {
        expect(fs.readFileSync(outputFile, "utf-8")).toContain(
          entry.expectedOutput
        );
      }
    }
  });

  it("asserts every V&V stage verdict before building the CD artifact", () => {
    const workflow = read(".github/workflows/cd.yml");
    const job = jobBlock(workflow, "package");
    const prepare = stepBlock(
      job,
      "Prepare trusted scripts and remove trusted checkout"
    );
    const step = stepBlock(job, "Assert V&V stage verdicts");
    const run = stepRun(job, "Assert V&V stage verdicts");

    expect(prepare).toContain("packages/verification/src/vv/stage-order.json");
    expect(step).toContain("steps.provenance.outputs.node_bin");
    expect(run).toContain("assert-stage.mjs");
    expect(run).toContain("--reports-dir");
    expect(run).toContain("ci-evidence");

    for (const stage of STAGE_ORDER) {
      expect(run, `missing CD stage assertion: ${stage}`).toContain(stage);
    }

    expect(job.indexOf("- name: Verify CI evidence run")).toBeLessThan(
      job.indexOf("- name: Assert V&V stage verdicts")
    );
    expect(job.indexOf("- name: Assert V&V stage verdicts")).toBeLessThan(
      job.indexOf("- name: Setup environment")
    );
  });

  it("enforces stage status and ACCEPTED verdict from an explicit reports directory", () => {
    const directory = temporaryDirectory("cj-cd-stage-assert-");
    const scriptDir = path.join(directory, "cd-scripts");
    const script = path.join(scriptDir, "assert-stage.mjs");

    writeFile(
      script,
      fs.readFileSync(path.join(scriptsDir, "assert-stage.mjs"))
    );
    writeFile(
      path.join(scriptDir, "stage-order.json"),
      fs.readFileSync(
        path.join(
          root,
          "packages",
          "verification",
          "src",
          "vv",
          "stage-order.json"
        )
      )
    );

    const acceptedReports = path.join(directory, "accepted");
    const acceptedRunId = "2026-01-05T00-00-00-000Z";
    const acceptedManifest = makeManifest(acceptedRunId);

    writeEvidenceChain(acceptedReports, acceptedRunId, acceptedManifest);
    const accepted = runNode(
      script,
      ["accept", "--reports-dir", acceptedReports],
      { cwd: directory }
    );

    expect(accepted.status, accepted.stderr).toBe(0);

    const rejectedReports = path.join(directory, "rejected");
    const rejectedRunId = "2026-01-05T00-00-01-000Z";
    const rejectedManifest = makeManifest(rejectedRunId);
    const writer = createEvidenceWriter({
      outDir: path.join(rejectedReports, rejectedRunId),
      configHash: rejectedManifest.configHash,
      corpusHash: rejectedManifest.corpusHash,
    });

    writer.writeManifest(rejectedManifest);
    const genesis = genesisHash({
      configHash: rejectedManifest.configHash,
      corpusHash: rejectedManifest.corpusHash,
      manifest: rejectedManifest,
    });
    const upstreamSteps: {
      stage: (typeof STAGE_ORDER)[number];
      payloadHash: string;
      chainHash: string;
    }[] = [];
    const meta = {
      schemaVersion: 1,
      configHash: rejectedManifest.configHash,
      corpusHash: rejectedManifest.corpusHash,
      toolVersion: "test",
    };

    for (const stage of STAGE_ORDER) {
      const baseArtifact =
        stage === "accept"
          ? { stage, status: "pass", verdict: "REJECTED", meta }
          : stage === "test"
            ? { stage, status: "fail", meta }
            : { stage, status: "pass", meta };
      const artifact =
        stage === "confirm"
          ? {
              ...baseArtifact,
              chain: {
                genesis,
                chainHash: writer.chainHash,
                steps: upstreamSteps.map((step) => ({ ...step })),
              },
            }
          : baseArtifact;
      const saved = writer.writeStage(stage, artifact);

      if (stage !== "confirm") {
        upstreamSteps.push({
          stage,
          payloadHash: saved.result.evidence?.payloadHash ?? "",
          chainHash: saved.chainHash,
        });
      }
    }

    const refusedAccept = runNode(
      script,
      ["accept", "--reports-dir", rejectedReports],
      { cwd: directory }
    );

    expect(refusedAccept.status).toBe(1);
    expect(refusedAccept.stderr).toContain("gate failed");

    const refusedTest = runNode(
      script,
      ["test", "--reports-dir", rejectedReports],
      { cwd: directory }
    );

    expect(refusedTest.status).toBe(1);
    expect(refusedTest.stderr).toContain("gate failed");
  });

  it("accepts a successful main CI run and rejects missing or forged proof", () => {
    const directory = temporaryDirectory("cj-provenance-");
    const baseOptions: CiProvenanceOptions = {
      event: "workflow_run",
      runId: "4242",
    };
    const rejected: [
      string,
      CiProvenanceFixture | string,
      CiProvenanceOptions,
    ][] = [
      [
        "failed conclusion",
        ciProvenanceFixture({ run: { conclusion: "failure" } }),
        baseOptions,
      ],
      [
        "cancelled conclusion",
        ciProvenanceFixture({ run: { conclusion: "cancelled" } }),
        baseOptions,
      ],
      [
        "missing conclusion",
        ciProvenanceFixture({ run: { conclusion: null } }),
        baseOptions,
      ],
      [
        "incomplete run",
        ciProvenanceFixture({ run: { status: "in_progress" } }),
        baseOptions,
      ],
      [
        "missing run status",
        ciProvenanceFixture({ run: { status: null } }),
        baseOptions,
      ],
      [
        "pull_request run",
        ciProvenanceFixture({ run: { event: "pull_request" } }),
        baseOptions,
      ],
      [
        "non-main branch",
        ciProvenanceFixture({ run: { head_branch: "feature" } }),
        baseOptions,
      ],
      [
        "wrong workflow path",
        ciProvenanceFixture({
          run: { path: ".github/workflows/codeql.yml" },
        }),
        baseOptions,
      ],
      [
        "wrong run head_sha",
        ciProvenanceFixture({ run: { head_sha: OTHER_COMMIT } }),
        baseOptions,
      ],
      ["wrong run id", ciProvenanceFixture({ run: { id: 9999 } }), baseOptions],
      [
        "wrong repository",
        ciProvenanceFixture({
          run: { repository: { full_name: "fork/repo" } },
        }),
        baseOptions,
      ],
      [
        "wrong head repository",
        ciProvenanceFixture({
          run: { head_repository: { full_name: "fork/repo" } },
        }),
        baseOptions,
      ],
      [
        "missing repository binding",
        ciProvenanceFixture({ run: { repository: null } }),
        baseOptions,
      ],
      [
        "repository missing full_name",
        ciProvenanceFixture({ run: { repository: {} } }),
        baseOptions,
      ],
      [
        "missing head repository binding",
        ciProvenanceFixture({ run: { head_repository: null } }),
        baseOptions,
      ],
      [
        "head repository missing full_name",
        ciProvenanceFixture({ run: { head_repository: {} } }),
        baseOptions,
      ],
      [
        "missing trusted artifact",
        ciProvenanceFixture({ artifacts: [] }),
        baseOptions,
      ],
      [
        "artifact from another run",
        ciProvenanceFixture({
          artifact: { workflow_run: { id: 9999 } },
        }),
        baseOptions,
      ],
      [
        "artifact missing workflow_run binding",
        ciProvenanceFixture({
          artifact: { workflow_run: null },
        }),
        baseOptions,
      ],
      [
        "artifact workflow_run missing id",
        ciProvenanceFixture({
          artifact: { workflow_run: {} },
        }),
        baseOptions,
      ],
      [
        "expired artifact",
        ciProvenanceFixture({ artifact: { expired: true } }),
        baseOptions,
      ],
      [
        "artifact missing expiry status",
        ciProvenanceFixture({ artifact: { expired: undefined } }),
        baseOptions,
      ],
      [
        "missing artifact list",
        JSON.stringify({ run: ciProvenanceFixture().run }),
        baseOptions,
      ],
      ["malformed metadata", JSON.stringify({ run: [] }), baseOptions],
      ["non-object metadata", '"not-metadata"', baseOptions],
    ];

    expect(
      verifyCiProvenance(directory, ciProvenanceFixture(), baseOptions).status
    ).toBe(0);
    expect(
      verifyCiProvenance(directory, ciProvenanceFixture(), {
        ...baseOptions,
        event: "workflow_dispatch",
      }).status
    ).toBe(0);

    for (const [label, metadata, options] of rejected) {
      const result = verifyCiProvenance(directory, metadata, options);

      expect(result.status, `${label}: ${result.stdout}`).toBe(1);
    }

    const wrongShaCases: [string, CiProvenanceOptions][] = [
      [
        "requested commit is not main tip",
        { ...baseOptions, mainSha: OTHER_COMMIT },
      ],
      [
        "checkout HEAD differs from requested commit",
        { ...baseOptions, checkoutSha: OTHER_COMMIT },
      ],
      [
        "requested commit differs from CI head_sha",
        { ...baseOptions, requestedSha: OTHER_COMMIT },
      ],
    ];

    for (const [label, options] of wrongShaCases) {
      expect(
        verifyCiProvenance(directory, ciProvenanceFixture(), options).status,
        label
      ).toBe(1);
    }

    const invalidInputs: [string, string][] = [
      ["--requested-sha", "ABC"],
      ["--run-id", "0"],
      ["--run-id", "../12"],
      ["--main-sha", "not-a-sha"],
      ["--checkout-sha", "short"],
    ];

    for (const [flag, value] of invalidInputs) {
      const result = runNode(
        path.join(scriptsDir, "verify-ci-provenance.mjs"),
        [
          "--event",
          "workflow_dispatch",
          "--requested-sha",
          COMMIT,
          "--run-id",
          "4242",
          "--main-sha",
          COMMIT,
          "--checkout-sha",
          COMMIT,
          "--metadata",
          path.join(directory, "ci-metadata.json"),
          flag,
          value,
        ]
      );

      expect(result.status, `${flag}=${value}`).not.toBe(0);
    }
  }, 30_000);

  it("rejects malformed run ids in the provenance fetch helper before any network call", () => {
    for (const runId of ["0", "../1", "abc", ""]) {
      const directory = temporaryDirectory("cj-fetch-");
      const result = runNode(
        path.join(scriptsDir, "fetch-ci-provenance.mjs"),
        ["--run-id", runId, "--out", path.join(directory, "run.json")],
        {
          env: {
            GITHUB_REPOSITORY: "owner/repo",
            GITHUB_TOKEN: "token",
          },
        }
      );

      expect(result.status, runId).toBe(2);
    }
  });
});

describe("shared evidence freshness and manifest validation", () => {
  it("accepts a fresh invocation-bound run and a fresh clean-runner run", () => {
    const directory = temporaryDirectory("cj-evidence-accept-");
    const reports = path.join(directory, ".vv", "reports");
    const runId = freshRunId();

    writeEvidenceChain(reports, runId);
    const started = String(Math.floor(Date.now() / 1000));
    const invocation = runEvidenceVerifier(directory, [
      "--reports-dir",
      ".vv/reports",
      "--mode",
      "invocation",
      "--start-epoch",
      started,
    ]);

    expect(invocation.status, invocation.stderr).toBe(0);
    expect(invocation.stdout.trim()).toBe(runId);

    const clean = runEvidenceVerifier(directory, [
      "--reports-dir",
      ".vv/reports",
      "--mode",
      "clean",
      "--expected-commit",
      COMMIT,
    ]);

    expect(clean.status, clean.stderr).toBe(0);
    expect(clean.stdout.trim()).toBe(runId);

    const cleanWithoutCommit = runEvidenceVerifier(directory, [
      "--reports-dir",
      ".vv/reports",
      "--mode",
      "clean",
    ]);

    expect(cleanWithoutCommit.status, cleanWithoutCommit.stderr).toBe(0);
    expect(cleanWithoutCommit.stdout.trim()).toBe(runId);
  });

  it("rejects missing evidence and usage errors", () => {
    const directory = temporaryDirectory("cj-evidence-missing-");
    const missing = runEvidenceVerifier(directory, [
      "--reports-dir",
      ".vv/reports",
      "--mode",
      "clean",
    ]);

    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("Expected exactly one");

    const badMode = runEvidenceVerifier(directory, [
      "--reports-dir",
      ".vv/reports",
      "--mode",
      "other",
    ]);

    expect(badMode.status).toBe(2);

    const missingStart = runEvidenceVerifier(directory, [
      "--reports-dir",
      ".vv/reports",
      "--mode",
      "invocation",
    ]);

    expect(missingStart.status).toBe(2);
  });

  it("rejects symlinked, stale, duplicated or forged evidence", () => {
    interface EvidenceCase {
      args: string[];
      expected: string;
      label: string;
      setup: (directory: string, reports: string, runId: string) => void;
    }
    const cases: EvidenceCase[] = [
      {
        args: ["--mode", "clean"],
        expected: "Expected exactly one",
        label: "multiple runs",
        setup: (_directory, reports, runId) => {
          writeEvidenceRun(reports, runId);
          writeEvidenceRun(
            reports,
            new Date(Date.now() + 1000).toISOString().replaceAll(/[:.]/gu, "-")
          );
        },
      },
      {
        args: ["--mode", "clean"],
        expected: "not a regular run directory",
        label: "run symlink",
        setup: (directory, reports, runId) => {
          const outside = path.join(directory, "outside");
          const target = writeEvidenceRun(outside, runId);

          fs.mkdirSync(reports, { recursive: true });
          fs.symlinkSync(target, path.join(reports, runId), "dir");
        },
      },
      {
        args: ["--mode", "clean"],
        expected: "not a regular run directory",
        label: "run entry is a file",
        setup: (_directory, reports, runId) => {
          writeFile(path.join(reports, runId), "not-a-directory\n");
        },
      },
      {
        args: ["--mode", "clean"],
        expected: "Invalid V&V run id",
        label: "invalid run id",
        setup: (_directory, reports) => {
          writeFile(
            path.join(reports, "not-a-run", "run-manifest.json"),
            "{}\n"
          );
        },
      },
      {
        args: ["--mode", "clean"],
        expected: "Missing V&V manifest",
        label: "missing manifest",
        setup: (_directory, reports, runId) => {
          const runDir = writeEvidenceRun(reports, runId);

          fs.rmSync(path.join(runDir, "run-manifest.json"));
        },
      },
      {
        args: ["--mode", "clean"],
        expected: "Cannot parse V&V manifest",
        label: "malformed manifest JSON",
        setup: (_directory, reports, runId) => {
          const runDir = writeEvidenceRun(reports, runId);

          writeFile(path.join(runDir, "run-manifest.json"), "{");
        },
      },
      {
        args: ["--mode", "clean"],
        expected: "Malformed V&V manifest",
        label: "manifest array",
        setup: (_directory, reports, runId) => {
          const runDir = writeEvidenceRun(reports, runId);

          writeFile(path.join(runDir, "run-manifest.json"), "[]\n");
        },
      },
      {
        args: ["--mode", "clean"],
        expected: "does not match directory",
        label: "manifest runId mismatch",
        setup: (_directory, reports, runId) => {
          writeEvidenceRun(
            reports,
            runId,
            makeManifest(runId, { runId: "2099-01-01T00-00-00-000Z" })
          );
        },
      },
      {
        args: ["--mode", "clean"],
        expected: "Invalid V&V manifest timestamps",
        label: "invalid manifest timestamps",
        setup: (_directory, reports, runId) => {
          writeEvidenceRun(
            reports,
            runId,
            makeManifest(runId, { startedAt: "not-a-date" })
          );
        },
      },
      {
        args: ["--mode", "clean"],
        expected: "startedAt does not match run id",
        label: "startedAt mismatch",
        setup: (_directory, reports, runId) => {
          writeEvidenceRun(
            reports,
            runId,
            makeManifest(runId, { startedAt: "2020-01-01T00:00:00.000Z" })
          );
        },
      },
      {
        args: ["--mode", "clean"],
        expected: "writtenAt is not plausible",
        label: "writtenAt before startedAt",
        setup: (_directory, reports, runId) => {
          writeEvidenceRun(
            reports,
            runId,
            makeManifest(runId, { writtenAt: "2020-01-01T00:00:00.000Z" })
          );
        },
      },
      {
        args: ["--mode", "clean"],
        expected: "Malformed V&V manifest hashes",
        label: "forged config hash",
        setup: (_directory, reports, runId) => {
          writeEvidenceRun(
            reports,
            runId,
            makeManifest(runId, { configHash: "not-a-hash" })
          );
        },
      },
      {
        args: ["--mode", "clean"],
        expected: "Malformed V&V manifest hashes",
        label: "forged corpus hash",
        setup: (_directory, reports, runId) => {
          writeEvidenceRun(
            reports,
            runId,
            makeManifest(runId, { corpusHash: "A".repeat(64) })
          );
        },
      },
      {
        args: ["--mode", "clean"],
        expected: "worktree digest version",
        label: "missing worktree digest version",
        setup: (_directory, reports, runId) => {
          const manifest = makeManifest(runId);

          delete manifest.environment.worktree.digestVersion;
          writeEvidenceRun(reports, runId, manifest);
        },
      },
      {
        args: ["--mode", "clean", "--expected-commit", OTHER_COMMIT],
        expected: "does not match expected",
        label: "expected commit mismatch",
        setup: (_directory, reports, runId) => {
          writeEvidenceChain(reports, runId);
        },
      },
      {
        args: ["--mode", "clean", "--expected-commit", COMMIT],
        expected: "worktree is dirty",
        label: "dirty worktree for expected commit",
        setup: (_directory, reports, runId) => {
          const manifest = makeManifest(runId);

          manifest.environment.git.dirty = true;
          writeEvidenceChain(reports, runId, manifest);
        },
      },
      {
        args: ["--mode", "clean"],
        expected: "worktree is dirty",
        label: "dirty worktree without expected commit",
        setup: (_directory, reports, runId) => {
          const manifest = makeManifest(runId);

          manifest.environment.git.dirty = true;
          writeEvidenceChain(reports, runId, manifest);
        },
      },
      {
        args: ["--mode", "clean"],
        expected: "not fresh for this workflow run",
        label: "old run (clean mode)",
        setup: (_directory, reports) => {
          writeEvidenceRun(reports, "2020-01-01T00-00-00-000Z");
        },
      },
      {
        args: ["--mode", "clean"],
        expected: "not fresh for this workflow run",
        label: "future run (clean mode)",
        setup: (_directory, reports) => {
          writeEvidenceRun(reports, "2099-01-01T00-00-00-000Z");
        },
      },
      {
        args: [
          "--mode",
          "invocation",
          "--start-epoch",
          String(Math.floor(Date.now() / 1000)),
        ],
        expected: "not bound to this invocation",
        label: "future run (invocation mode)",
        setup: (_directory, reports) => {
          writeEvidenceRun(reports, "2099-01-01T00-00-00-000Z");
        },
      },
      {
        args: [
          "--mode",
          "invocation",
          "--start-epoch",
          String(Math.floor(Date.now() / 1000)),
        ],
        expected: "not bound to this invocation",
        label: "old run (invocation mode)",
        setup: (_directory, reports) => {
          writeEvidenceRun(reports, "2020-01-01T00-00-00-000Z");
        },
      },
    ];

    for (const entry of cases) {
      const directory = temporaryDirectory("cj-evidence-case-");
      const reports = path.join(directory, ".vv", "reports");
      const runId = freshRunId();

      entry.setup(directory, reports, runId);
      const result = runEvidenceVerifier(directory, [
        "--reports-dir",
        ".vv/reports",
        ...entry.args,
      ]);

      expect(result.status, `${entry.label}: ${result.stderr}`).toBe(1);
      expect(result.stderr, entry.label).toContain(entry.expected);
    }
  }, 30_000);

  it("accepts a complete confirmation chain in both evidence scripts", () => {
    const directory = temporaryDirectory("cj-evidence-confirm-valid-");
    const reports = path.join(directory, ".vv", "reports");
    const runId = freshRunId();

    writeEvidenceChain(reports, runId, makeManifest(runId));

    const verify = runEvidenceVerifier(directory, [
      "--reports-dir",
      ".vv/reports",
      "--mode",
      "clean",
      "--expected-commit",
      COMMIT,
    ]);
    const stage = runAssertStage(directory, "accept");

    expect(verify.status, verify.stderr).toBe(0);
    expect(stage.status, stage.stderr).toBe(0);
  }, 30_000);

  it("rejects missing or contradictory confirm chains in both evidence scripts", () => {
    const cases: readonly ConfirmChainMutation[] = [
      {
        label: "missing confirm chain",
        mutate: (confirm) => {
          Reflect.deleteProperty(confirm, "chain");
        },
        expected: "Malformed confirm chain record",
      },
      {
        label: "stale confirm head",
        mutate: (confirm) => {
          if (confirm.chain) {
            confirm.chain.chainHash = "f".repeat(64);
          }
        },
        expected: "Confirm chain head mismatch",
      },
      {
        label: "reordered upstream step",
        mutate: (confirm) => {
          if (confirm.chain?.steps && confirm.chain.steps.length >= 2) {
            const first = confirm.chain.steps[0];
            const second = confirm.chain.steps[1];

            if (first && second) {
              confirm.chain.steps[0] = second;
              confirm.chain.steps[1] = first;
            }
          }
        },
        expected: "Confirm chain step mismatch",
      },
    ];

    for (const entry of cases) {
      const directory = temporaryDirectory(`cj-confirm-chain-${entry.label}-`);
      const reports = path.join(directory, ".vv", "reports");
      const runId = freshRunId();
      const manifest = makeManifest(runId);
      const runDir = writeEvidenceChain(reports, runId, manifest);
      const confirmFile = path.join(runDir, stageFile("confirm"));
      // SAFETY: this fixture file was just created by writeEvidenceChain.
      const confirm = JSON.parse(
        fs.readFileSync(confirmFile, "utf-8")
      ) as MutableConfirmFixture;

      entry.mutate(confirm);
      writeFile(confirmFile, `${JSON.stringify(confirm)}\n`);
      // SAFETY: the fixture writer emits the complete EvidenceManifestFixture shape.
      const writtenManifest = JSON.parse(
        fs.readFileSync(path.join(runDir, "run-manifest.json"), "utf-8")
      ) as EvidenceManifestFixture;
      rewriteEvidenceEnvelopes(runDir, writtenManifest);

      const verify = runEvidenceVerifier(directory, [
        "--reports-dir",
        ".vv/reports",
        "--mode",
        "clean",
        "--expected-commit",
        COMMIT,
      ]);
      const stage = runAssertStage(directory, "accept");

      expect(verify.status, `${entry.label}: ${verify.stderr}`).toBe(1);
      expect(verify.stderr, entry.label).toContain(entry.expected);
      expect(stage.status, `${entry.label}: ${stage.stderr}`).toBe(1);
      expect(stage.stderr, entry.label).toContain(entry.expected);
    }
  }, 30_000);

  it("rejects manifest-only and partial evidence chains in the shared verifier", () => {
    const manifestOnlyDirectory = temporaryDirectory(
      "cj-evidence-manifest-only-"
    );
    const manifestOnlyReports = path.join(
      manifestOnlyDirectory,
      ".vv",
      "reports"
    );
    const manifestOnlyRunId = freshRunId();

    writeEvidenceRun(manifestOnlyReports, manifestOnlyRunId);

    const manifestOnly = runEvidenceVerifier(manifestOnlyDirectory, [
      "--reports-dir",
      ".vv/reports",
      "--mode",
      "clean",
      "--expected-commit",
      COMMIT,
    ]);

    expect(manifestOnly.status).toBe(1);
    expect(manifestOnly.stderr).toContain("No V&V stage artifacts found");
    expect(manifestOnly.stdout.trim()).toBe("");

    const invocation = runEvidenceVerifier(manifestOnlyDirectory, [
      "--reports-dir",
      ".vv/reports",
      "--mode",
      "invocation",
      "--start-epoch",
      String(Math.floor(Date.now() / 1000)),
    ]);

    expect(invocation.status).toBe(1);
    expect(invocation.stderr).toContain("No V&V stage artifacts found");

    const partialDirectory = temporaryDirectory(
      "cj-evidence-partial-declared-"
    );
    const partialReports = path.join(partialDirectory, ".vv", "reports");
    const partialRunId = freshRunId();
    const partialManifest = makeManifest(partialRunId, { stages: ["detect"] });

    writeEvidenceChain(partialReports, partialRunId, partialManifest, [
      "detect",
    ]);

    const partialDeclared = runEvidenceVerifier(partialDirectory, [
      "--reports-dir",
      ".vv/reports",
      "--mode",
      "clean",
      "--expected-commit",
      COMMIT,
    ]);

    expect(partialDeclared.status).toBe(1);
    expect(partialDeclared.stderr).toContain("must declare all six stages");
    expect(partialDeclared.stderr).toContain("test");

    const missingDirectory = temporaryDirectory("cj-evidence-missing-stage-");
    const missingReports = path.join(missingDirectory, ".vv", "reports");
    const missingRunId = freshRunId();

    writeEvidenceChain(missingReports, missingRunId);
    fs.rmSync(path.join(missingReports, missingRunId, "03-verify.json"));

    const missingStage = runEvidenceVerifier(missingDirectory, [
      "--reports-dir",
      ".vv/reports",
      "--mode",
      "clean",
      "--expected-commit",
      COMMIT,
    ]);

    expect(missingStage.status).toBe(1);
    expect(missingStage.stderr).toContain("Missing declared V&V artifact");
    expect(missingStage.stderr).toContain("03-verify.json");
  }, 30_000);

  it("rejects minimal and partial manifests in both evidence scripts", () => {
    const minimalManifest = (runId: string) => ({
      configHash: "1".repeat(64),
      corpusHash: "2".repeat(64),
      environment: {
        git: {
          available: true,
          branch: "main",
          commit: COMMIT,
          dirty: false,
        },
        worktree: {
          available: true,
          digestVersion: "cj-worktree-v2",
          files: 1,
          hash: "3".repeat(64),
        },
      },
      runId,
      startedAt: runIdToIso(runId),
      writtenAt: runIdToIso(runId),
    });
    const mutations: {
      label: string;
      mutate: (manifest: EvidenceManifestFixture) => void;
    }[] = [
      {
        label: "missing schemaVersion",
        mutate: (manifest) => {
          Reflect.deleteProperty(manifest, "schemaVersion");
        },
      },
      {
        label: "wrong schemaVersion",
        mutate: (manifest) => {
          manifest.schemaVersion = 2;
        },
      },
      {
        label: "missing command",
        mutate: (manifest) => {
          Reflect.deleteProperty(manifest, "command");
        },
      },
      {
        label: "empty command",
        mutate: (manifest) => {
          manifest.command = "   ";
        },
      },
      {
        label: "missing cwd",
        mutate: (manifest) => {
          Reflect.deleteProperty(manifest, "cwd");
        },
      },
      {
        label: "missing strict",
        mutate: (manifest) => {
          Reflect.deleteProperty(manifest, "strict");
        },
      },
      {
        label: "non-boolean strict",
        mutate: (manifest) => {
          Reflect.set(manifest, "strict", "true");
        },
      },
      {
        label: "missing options",
        mutate: (manifest) => {
          Reflect.deleteProperty(manifest, "options");
        },
      },
      {
        label: "missing options.updateBaseline",
        mutate: (manifest) => {
          Reflect.deleteProperty(manifest.options, "updateBaseline");
        },
      },
      {
        label: "malformed options.note",
        mutate: (manifest) => {
          Reflect.set(manifest.options, "note", 7);
        },
      },
      {
        label: "missing cases",
        mutate: (manifest) => {
          Reflect.deleteProperty(manifest, "cases");
        },
      },
      {
        label: "non-array cases",
        mutate: (manifest) => {
          Reflect.set(manifest, "cases", {});
        },
      },
      {
        label: "duplicate case ids",
        mutate: (manifest) => {
          manifest.cases = [
            {
              id: "dup",
              kind: "semantic",
              inputHash: "4".repeat(64),
              optionsHash: "5".repeat(64),
              capabilities: {},
            },
            {
              id: "dup",
              kind: "semantic",
              inputHash: "4".repeat(64),
              optionsHash: "5".repeat(64),
              capabilities: {},
            },
          ];
        },
      },
      {
        label: "malformed case hash",
        mutate: (manifest) => {
          manifest.cases = [
            {
              id: "case-1",
              kind: "semantic",
              inputHash: "not-a-hash",
              optionsHash: "5".repeat(64),
              capabilities: {},
            },
          ];
        },
      },
      {
        label: "non-object case capabilities",
        mutate: (manifest) => {
          manifest.cases = [
            {
              id: "case-1",
              kind: "semantic",
              inputHash: "4".repeat(64),
              optionsHash: "5".repeat(64),
              capabilities: {},
            },
          ];
          Reflect.set(manifest.cases[0] ?? {}, "capabilities", []);
        },
      },
      {
        label: "missing stages",
        mutate: (manifest) => {
          Reflect.deleteProperty(manifest, "stages");
        },
      },
      {
        label: "duplicate stages",
        mutate: (manifest) => {
          manifest.stages = ["detect", "detect"];
        },
      },
      {
        label: "out-of-order stages",
        mutate: (manifest) => {
          manifest.stages = ["test", "detect"];
        },
      },
      {
        label: "unknown stage",
        mutate: (manifest) => {
          manifest.stages = ["detect", "bogus"];
        },
      },
      {
        label: "missing environment",
        mutate: (manifest) => {
          Reflect.deleteProperty(manifest, "environment");
        },
      },
      {
        label: "git unavailable",
        mutate: (manifest) => {
          manifest.environment.git.available = false;
        },
      },
      {
        label: "missing git.available",
        mutate: (manifest) => {
          Reflect.deleteProperty(manifest.environment.git, "available");
        },
      },
      {
        label: "missing git.commit",
        mutate: (manifest) => {
          Reflect.deleteProperty(manifest.environment.git, "commit");
        },
      },
      {
        label: "empty git.commit",
        mutate: (manifest) => {
          manifest.environment.git.commit = "";
        },
      },
      {
        label: "non-boolean git.dirty",
        mutate: (manifest) => {
          Reflect.set(manifest.environment.git, "dirty", "false");
        },
      },
      {
        label: "worktree unavailable",
        mutate: (manifest) => {
          manifest.environment.worktree.available = false;
        },
      },
      {
        label: "missing worktree.files",
        mutate: (manifest) => {
          Reflect.deleteProperty(manifest.environment.worktree, "files");
        },
      },
      {
        label: "negative worktree.files",
        mutate: (manifest) => {
          manifest.environment.worktree.files = -1;
        },
      },
      {
        label: "missing worktree.hash",
        mutate: (manifest) => {
          Reflect.deleteProperty(manifest.environment.worktree, "hash");
        },
      },
      {
        label: "malformed worktree.hash",
        mutate: (manifest) => {
          manifest.environment.worktree.hash = "not-a-hash";
        },
      },
      {
        label: "contentHash mismatch",
        mutate: (manifest) => {
          manifest.environment.worktree.hash = "6".repeat(64);
        },
      },
      {
        label: "missing contentHash",
        mutate: (manifest) => {
          Reflect.deleteProperty(manifest, "contentHash");
        },
      },
      {
        label: "malformed environment.node",
        mutate: (manifest) => {
          Reflect.deleteProperty(manifest.environment, "node");
        },
      },
      {
        label: "missing environment.worktree",
        mutate: (manifest) => {
          Reflect.deleteProperty(manifest.environment, "worktree");
        },
      },
    ];

    for (const entry of mutations) {
      const verifyDirectory = temporaryDirectory("cj-partial-verify-");
      const verifyReports = path.join(verifyDirectory, ".vv", "reports");
      const verifyRunId = freshRunId();
      const partial = structuredClone(makeManifest(verifyRunId));

      entry.mutate(partial);
      writeEvidenceRun(verifyReports, verifyRunId, partial);

      const verify = runEvidenceVerifier(verifyDirectory, [
        "--reports-dir",
        ".vv/reports",
        "--mode",
        "clean",
        "--expected-commit",
        COMMIT,
      ]);

      expect(verify.status, `verify ${entry.label}: ${verify.stderr}`).toBe(1);

      const stageDirectory = temporaryDirectory("cj-partial-stage-");
      const stageReports = path.join(stageDirectory, ".vv", "reports");
      const stageRunId = freshRunId();

      writeEvidenceChain(stageReports, stageRunId, makeManifest(stageRunId));
      const partialForStage = structuredClone(makeManifest(stageRunId));

      entry.mutate(partialForStage);
      writeFile(
        path.join(stageReports, stageRunId, "run-manifest.json"),
        `${JSON.stringify(partialForStage)}\n`
      );

      const stage = runAssertStage(stageDirectory, "test");

      expect(stage.status, `assert-stage ${entry.label}: ${stage.stderr}`).toBe(
        1
      );
    }

    for (const label of ["verify", "assert-stage"]) {
      const directory = temporaryDirectory(`cj-minimal-${label}-`);
      const reports = path.join(directory, ".vv", "reports");
      const runId = freshRunId();

      writeFile(
        path.join(reports, runId, "run-manifest.json"),
        `${JSON.stringify(minimalManifest(runId))}\n`
      );

      const result =
        label === "verify"
          ? runEvidenceVerifier(directory, [
              "--reports-dir",
              ".vv/reports",
              "--mode",
              "clean",
              "--expected-commit",
              COMMIT,
            ])
          : runAssertStage(directory, "test");

      expect(result.status, `${label} minimal manifest: ${result.stderr}`).toBe(
        1
      );
    }
  }, 60_000);
});

describe("artifact manifest binding", () => {
  it("writes and verifies release-rebuild and CD candidate manifests", () => {
    const releaseDirectory = temporaryDirectory("cj-manifest-release-");
    const releaseFixture = writeManifestForFixture(
      releaseDirectory,
      "release-rebuild"
    );
    const releaseManifestPath = path.join(
      releaseDirectory,
      "dist",
      "artifact-manifest.json"
    );
    const firstManifest = fs.readFileSync(releaseManifestPath, "utf-8");
    const manifest = readManifestObject(releaseDirectory);

    expect(manifest.artifactMode).toBe("release-rebuild");
    expect(manifest.publishable).toBe(true);
    expect(manifest.commit).toBe(COMMIT);
    expect(manifest.tag).toBe("v2.0.1");
    expect(manifest.ref).toBe("refs/tags/v2.0.1");
    expect(manifest.package).toEqual({ name: "cj", version: "2.0.1" });
    expect(manifest.lockfile.path).toBe("pnpm-lock.yaml");
    expect(manifest.lockfile.sha256).toBe(
      sha256(fs.readFileSync(path.join(releaseDirectory, "pnpm-lock.yaml")))
    );
    expect(manifest.tarball.sha256).toBe(
      sha256(fs.readFileSync(releaseFixture.tarballPath))
    );
    expect(manifest.sbom.sha256).toBe(
      sha256(fs.readFileSync(releaseFixture.sbomPath))
    );
    expect(manifest.vvRunId).toBe(VV_RUN_ID);
    expect(manifest.ciRunId).toBeNull();
    expect(manifest.toolchain.platform).toBe(process.platform);
    expect(manifest.toolchain.arch).toBe(process.arch);
    expect(manifest.toolchain.openOntologies?.version).toBe("v2.1.0");
    expect(firstManifest).not.toContain("generatedAt");

    // Rewriting the same inputs yields a deterministic manifest.
    fs.rmSync(releaseManifestPath);
    const rewritten = runNode(
      path.join(scriptsDir, "write-artifact-manifest.mjs"),
      [
        "--dist",
        "dist",
        "--commit",
        COMMIT,
        "--ref",
        "refs/tags/v2.0.1",
        "--tag",
        "v2.0.1",
        "--package-json",
        releaseFixture.packageJson,
        "--lockfile",
        releaseFixture.lockfile,
        "--vv-run-id",
        VV_RUN_ID,
        "--artifact-mode",
        "release-rebuild",
        "--root-package-json",
        "package.json",
        "--install-open-ontologies",
        "true",
        "--setup-action",
        releaseFixture.setupAction,
        "--repository",
        "owner/repo",
      ],
      { cwd: releaseDirectory }
    );

    expect(rewritten.status, rewritten.stderr).toBe(0);
    expect(fs.readFileSync(releaseManifestPath, "utf-8")).toBe(firstManifest);

    writeChecksums(releaseDirectory);

    expect(verifyManifest(releaseDirectory, "release-rebuild").status).toBe(0);

    const cdDirectory = temporaryDirectory("cj-manifest-cd-");
    writeManifestForFixture(cdDirectory, "cd-release-candidate");
    writeChecksums(cdDirectory);

    expect(verifyManifest(cdDirectory, "cd-release-candidate").status).toBe(0);

    const cdManifest = readManifestObject(cdDirectory);

    expect(cdManifest.tag).toBeNull();
    expect(cdManifest.publishable).toBe(false);
    expect(cdManifest.ciRunId).toBe("4242");
    expect(cdManifest.toolchain.openOntologies).toBeNull();
  }, 30_000);

  it("rejects tampered, missing, wrong-platform or mis-bound artifacts", () => {
    interface ManifestCase {
      label: string;
      mode: "cd-release-candidate" | "release-rebuild";
      mutate?: (
        directory: string,
        manifest: ReturnType<typeof readManifestObject>
      ) => void;
      options?: Parameters<typeof verifyManifest>[2];
    }
    const cases: ManifestCase[] = [
      {
        label: "tampered tarball without checksum update",
        mode: "release-rebuild",
        mutate: (directory, manifest) => {
          writeFile(
            path.join(directory, "dist", manifest.tarball.name),
            "tampered"
          );
        },
      },
      {
        label: "tampered tarball with checksum update",
        mode: "release-rebuild",
        mutate: (directory, manifest) => {
          const dist = path.join(directory, "dist");

          writeFile(path.join(dist, manifest.tarball.name), "tampered");
          writeChecksums(directory);
        },
      },
      {
        label: "tampered SBOM with checksum update",
        mode: "release-rebuild",
        mutate: (directory) => {
          writeFile(
            path.join(directory, "dist", "sbom.cdx.json"),
            '{"tampered":true}\n'
          );
          writeChecksums(directory);
        },
      },
      {
        label: "missing SBOM",
        mode: "release-rebuild",
        mutate: (directory) => {
          fs.rmSync(path.join(directory, "dist", "sbom.cdx.json"));
          writeChecksums(directory);
        },
      },
      {
        label: "missing manifest",
        mode: "release-rebuild",
        mutate: (directory) => {
          fs.rmSync(path.join(directory, "dist", "artifact-manifest.json"));
          writeChecksums(directory);
        },
      },
      {
        label: "missing SHA256SUMS",
        mode: "release-rebuild",
        mutate: (directory) => {
          fs.rmSync(path.join(directory, "dist", "SHA256SUMS"));
        },
      },
      {
        label: "tampered SHA256SUMS hash",
        mode: "release-rebuild",
        mutate: (directory) => {
          const sumsPath = path.join(directory, "dist", "SHA256SUMS");
          const sums = fs.readFileSync(sumsPath, "utf-8");

          writeFile(
            sumsPath,
            sums.replace(/^[0-9a-f]/u, (char) => (char === "0" ? "1" : "0"))
          );
        },
      },
      {
        label: "extra unbound dist file",
        mode: "release-rebuild",
        mutate: (directory) => {
          writeFile(path.join(directory, "dist", "extra.txt"), "extra\n");
          writeChecksums(directory);
        },
      },
      {
        label: "wrong manifest commit",
        mode: "release-rebuild",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            manifest.commit = OTHER_COMMIT;
          });
        },
      },
      {
        label: "wrong expected commit",
        mode: "release-rebuild",
        options: { commit: OTHER_COMMIT },
      },
      {
        label: "wrong manifest tag",
        mode: "release-rebuild",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            manifest.tag = "v9.9.9";
          });
        },
      },
      {
        label: "wrong expected tag",
        mode: "release-rebuild",
        options: { tag: "v9.9.9" },
      },
      {
        label: "wrong manifest ref",
        mode: "release-rebuild",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            manifest.ref = "refs/heads/main";
          });
        },
      },
      {
        label: "wrong vv run id",
        mode: "release-rebuild",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            manifest.vvRunId = "2026-12-18T00-00-00-000Z";
          });
        },
      },
      {
        label: "wrong expected vv run id",
        mode: "release-rebuild",
        options: { vvRunId: "2026-12-18T00-00-00-000Z" },
      },
      {
        label: "release manifest claims CI candidate run",
        mode: "release-rebuild",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            manifest.ciRunId = "4242";
          });
        },
      },
      {
        label: "CD manifest carries release tag",
        mode: "cd-release-candidate",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            manifest.tag = "v2.0.1";
          });
        },
      },
      {
        label: "wrong expected CI run id",
        mode: "cd-release-candidate",
        options: { ciRunId: "9999" },
      },
      {
        label: "toolchain architecture mismatch",
        mode: "release-rebuild",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            manifest.toolchain.arch =
              manifest.toolchain.arch === "x64" ? "arm64" : "x64";
          });
        },
      },
      {
        label: "toolchain platform mismatch",
        mode: "release-rebuild",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            manifest.toolchain.platform =
              manifest.toolchain.platform === "linux" ? "darwin" : "linux";
          });
        },
      },
      {
        label: "missing open-ontologies toolchain binding",
        mode: "release-rebuild",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            manifest.toolchain.openOntologies = null;
          });
        },
      },
      {
        label: "forged manifest repository",
        mode: "release-rebuild",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            Reflect.set(manifest, "repository", "evil/repo");
          });
        },
      },
      {
        label: "missing manifest repository",
        mode: "release-rebuild",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            Reflect.deleteProperty(manifest, "repository");
          });
        },
      },
      {
        label: "wrong expected repository",
        mode: "release-rebuild",
        options: { repository: "evil/repo" },
      },
      {
        label: "forged toolchain node version",
        mode: "release-rebuild",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            manifest.toolchain.node = "v0.0.0";
          });
        },
      },
      {
        label: "missing toolchain node version",
        mode: "release-rebuild",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            Reflect.deleteProperty(manifest.toolchain, "node");
          });
        },
      },
      {
        label: "wrong expected node version",
        mode: "release-rebuild",
        options: { nodeVersion: "v0.0.0" },
      },
      {
        label: "forged toolchain pnpm version",
        mode: "release-rebuild",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            manifest.toolchain.pnpm = "1.2.3";
          });
        },
      },
      {
        label: "missing toolchain pnpm version",
        mode: "release-rebuild",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            Reflect.deleteProperty(manifest.toolchain, "pnpm");
          });
        },
      },
      {
        label: "wrong expected pnpm version",
        mode: "release-rebuild",
        options: { pnpmVersion: "1.2.3" },
      },
      {
        label: "forged open-ontologies version",
        mode: "release-rebuild",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            if (manifest.toolchain.openOntologies) {
              manifest.toolchain.openOntologies.version = "v9.9.9";
            }
          });
        },
      },
      {
        label: "forged open-ontologies checksum",
        mode: "release-rebuild",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            if (manifest.toolchain.openOntologies) {
              manifest.toolchain.openOntologies.sha256 = "f".repeat(64);
            }
          });
        },
      },
      {
        label: "missing open-ontologies version",
        mode: "release-rebuild",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            if (manifest.toolchain.openOntologies) {
              Reflect.deleteProperty(
                manifest.toolchain.openOntologies,
                "version"
              );
            }
          });
        },
      },
      {
        label: "wrong expected open-ontologies version",
        mode: "release-rebuild",
        options: { openOntologiesVersion: "v9.9.9" },
      },
      {
        label: "wrong expected open-ontologies checksum",
        mode: "release-rebuild",
        options: { openOntologiesSha256: "f".repeat(64) },
      },
      {
        label: "CD manifest forges open-ontologies binding",
        mode: "cd-release-candidate",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            manifest.toolchain.openOntologies = {
              sha256: "e".repeat(64),
              version: "v2.1.0",
            };
          });
        },
      },
      {
        label: "manifest publishable policy tamper",
        mode: "release-rebuild",
        mutate: (directory) => {
          updateManifestAndChecksums(directory, (manifest) => {
            manifest.publishable = false;
          });
        },
      },
      {
        label: "package version changed after manifest",
        mode: "release-rebuild",
        mutate: (directory) => {
          writeFile(
            path.join(directory, "packages", "cj", "package.json"),
            `${JSON.stringify({ name: "cj", version: "9.9.9" })}\n`
          );
        },
      },
      {
        label: "lockfile changed after manifest",
        mode: "release-rebuild",
        mutate: (directory) => {
          writeFile(
            path.join(directory, "pnpm-lock.yaml"),
            "lockfileVersion: '9.1'\n"
          );
        },
      },
    ];

    for (const entry of cases) {
      const directory = temporaryDirectory("cj-manifest-case-");

      writeManifestForFixture(directory, entry.mode);
      writeChecksums(directory);
      entry.mutate?.(directory, readManifestObject(directory));

      if (!entry.mutate) {
        writeChecksums(directory);
      }

      const result = verifyManifest(directory, entry.mode, entry.options);

      expect(result.status, `${entry.label}: ${result.stdout}`).toBe(1);
    }
  }, 60_000);

  it("rejects invalid write inputs and unbound dist files", () => {
    const directory = temporaryDirectory("cj-manifest-write-reject-");
    const fixture = writeArtifactFixture(directory);

    writeFile(path.join(directory, "dist", "extra.txt"), "extra\n");
    const extra = runNode(
      path.join(scriptsDir, "write-artifact-manifest.mjs"),
      [
        "--dist",
        "dist",
        "--commit",
        COMMIT,
        "--ref",
        "refs/tags/v2.0.1",
        "--tag",
        "v2.0.1",
        "--package-json",
        fixture.packageJson,
        "--lockfile",
        fixture.lockfile,
        "--vv-run-id",
        VV_RUN_ID,
        "--artifact-mode",
        "release-rebuild",
        "--install-open-ontologies",
        "true",
        "--setup-action",
        fixture.setupAction,
      ],
      { cwd: directory }
    );

    expect(extra.status).toBe(1);
    expect(extra.stderr).toContain("Unexpected unbound artifact");

    const secondDirectory = temporaryDirectory("cj-manifest-write-reject-2-");
    const secondFixture = writeArtifactFixture(secondDirectory);
    const missingToolchain = runNode(
      path.join(scriptsDir, "write-artifact-manifest.mjs"),
      [
        "--dist",
        "dist",
        "--commit",
        COMMIT,
        "--ref",
        "refs/tags/v2.0.1",
        "--tag",
        "v2.0.1",
        "--package-json",
        secondFixture.packageJson,
        "--lockfile",
        secondFixture.lockfile,
        "--vv-run-id",
        VV_RUN_ID,
        "--artifact-mode",
        "release-rebuild",
        "--install-open-ontologies",
        "true",
        "--setup-action",
        path.join(secondDirectory, "missing-action.yml"),
      ],
      { cwd: secondDirectory }
    );

    expect(missingToolchain.status).toBe(1);
    expect(missingToolchain.stderr).toContain("setup action");

    const thirdDirectory = temporaryDirectory("cj-manifest-write-reject-3-");
    const thirdFixture = writeArtifactFixture(thirdDirectory);
    const missingCiRun = runNode(
      path.join(scriptsDir, "write-artifact-manifest.mjs"),
      [
        "--dist",
        "dist",
        "--commit",
        COMMIT,
        "--ref",
        "refs/heads/main",
        "--tag",
        "",
        "--package-json",
        thirdFixture.packageJson,
        "--lockfile",
        thirdFixture.lockfile,
        "--vv-run-id",
        VV_RUN_ID,
        "--artifact-mode",
        "cd-release-candidate",
        "--install-open-ontologies",
        "false",
      ],
      { cwd: thirdDirectory }
    );

    expect(missingCiRun.status).toBe(1);
    expect(missingCiRun.stderr).toContain("--ci-run-id");
  }, 30_000);
});

describe("setup-environment tool platform boundary", () => {
  it("installs the pinned asset on Linux x86_64", () => {
    const directory = temporaryDirectory("cj-open-ontologies-ok-");
    const env = createFakeOpenOntologiesEnv(directory);
    const result = spawnSync(
      "/bin/bash",
      [path.join(scriptsDir, "install-open-ontologies.sh")],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          OPEN_ONTOLOGIES_ASSET: "open-ontologies-x86_64-unknown-linux-gnu",
          OPEN_ONTOLOGIES_INSTALL_DIR: env.installDir,
          OPEN_ONTOLOGIES_SHA256: "f".repeat(64),
          OPEN_ONTOLOGIES_VERSION: "v2.1.0",
          PATH: `${env.fakeBin}:${process.env.PATH ?? ""}`,
          RUNNER_TEMP: env.runnerTemp,
        },
      }
    );

    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(path.join(env.installDir, "open-ontologies"))).toBe(
      true
    );
  }, 30_000);

  it("rejects non-Linux, non-x86_64 and mismatched asset installs", () => {
    const cases = [
      {
        env: {},
        expected: "pinned for Linux x86_64",
        label: "macOS",
        options: { arch: "x86_64", platform: "Darwin" },
      },
      {
        env: {},
        expected: "pinned for Linux x86_64",
        label: "Linux arm64",
        options: { arch: "aarch64", platform: "Linux" },
      },
      {
        env: {
          OPEN_ONTOLOGIES_ASSET: "open-ontologies-aarch64-unknown-linux-gnu",
        },
        expected: "Unsupported pinned open-ontologies asset",
        label: "asset mismatch",
        options: {},
      },
      {
        env: {},
        expected: "checksum verification failed",
        label: "checksum failure",
        options: { checksumOk: false },
      },
    ];

    for (const entry of cases) {
      const directory = temporaryDirectory("cj-open-ontologies-reject-");
      const fake = createFakeOpenOntologiesEnv(directory, entry.options);
      const result = spawnSync(
        "/bin/bash",
        [path.join(scriptsDir, "install-open-ontologies.sh")],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            OPEN_ONTOLOGIES_ASSET: "open-ontologies-x86_64-unknown-linux-gnu",
            OPEN_ONTOLOGIES_INSTALL_DIR: fake.installDir,
            OPEN_ONTOLOGIES_SHA256: "f".repeat(64),
            OPEN_ONTOLOGIES_VERSION: "v2.1.0",
            PATH: `${fake.fakeBin}:${process.env.PATH ?? ""}`,
            RUNNER_TEMP: fake.runnerTemp,
            ...entry.env,
          },
        }
      );

      expect(result.status, `${entry.label}: ${result.stdout}`).toBe(1);
      expect(result.stderr, entry.label).toContain(entry.expected);
      expect(fs.existsSync(path.join(fake.installDir, "open-ontologies"))).toBe(
        false
      );
    }
  }, 30_000);

  it("documents the platform limitation and alternative install strategy", () => {
    const action = read(".github/actions/setup-environment/action.yml");
    const script = read(".github/scripts/install-open-ontologies.sh");

    expect(action).toContain("install-open-ontologies.sh");
    expect(action).toContain(
      'bash "${{ github.action_path }}/../../scripts/install-open-ontologies.sh"'
    );
    expect(action).not.toContain(
      "bash .github/scripts/install-open-ontologies.sh"
    );

    for (const checkout of [".", ".trusted", ".trusted-candidate-setup"]) {
      const actionPath = path.resolve(
        root,
        checkout,
        ".github",
        "actions",
        "setup-environment"
      );

      expect(
        path.resolve(actionPath, "../../scripts/install-open-ontologies.sh"),
        checkout
      ).toBe(
        path.resolve(
          root,
          checkout,
          ".github",
          "scripts",
          "install-open-ontologies.sh"
        )
      );
    }

    expect(action).toContain("OPEN_ONTOLOGIES_VERSION: v2.1.0");
    expect(action).toContain(
      "OPEN_ONTOLOGIES_ASSET: open-ontologies-x86_64-unknown-linux-gnu"
    );
    expect(action).toContain(
      "OPEN_ONTOLOGIES_SHA256: ead03c7148a66ea0fe01cbdaa289d47361c2a4d54619a60f805a72a2c57e81bb"
    );
    expect(action).toContain("OPEN_ONTOLOGIES_BIN");
    expect(action).toContain("Linux x86_64");
    expect(action).toContain("never silently");
    expect(script).toContain("uname -s");
    expect(script).toContain("uname -m");
    expect(script).toContain("OPEN_ONTOLOGIES_BIN");
    expect(script).toContain("never skipped");
  });
});

describe("reusable CI trust boundary and release policy contract", () => {
  it("states the same-runner threat boundary and preserves trusted/candidate separation", () => {
    const workflow = read(".github/workflows/reusable-ci.yml");
    const trusted = jobBlock(workflow, "vv-trusted");
    const candidate = jobBlock(workflow, "vv-candidate");
    const verify = jobBlock(workflow, "vv-candidate-verify");
    const gate = jobBlock(workflow, "gate");

    expect(workflow).toContain("not a hostile-code sandbox");
    expect(workflow).toContain("Hostile PRs are out of scope");
    expect(workflow).toContain("dedicated isolated");
    expect(workflow).toContain("runner or container");
    expect(commentless(workflow)).not.toContain("container:");

    expect(trusted).toContain("name: vv-evidence-trusted");
    expect(candidate).toContain("name: vv-evidence-candidate");
    expect(gate).toContain("name: vv-evidence-trusted");
    expect(gate).not.toContain("vv-evidence-candidate");
    expect(commentless(candidate)).not.toMatch(
      /\.trusted(?!-candidate-setup)/u
    );
    expect(commentless(candidate)).not.toContain("CJ_VV_TRUSTED_BASELINE");
    expect(commentless(verify)).not.toContain("Checkout candidate");
    expect(commentless(verify)).not.toContain("pnpm run vv");
    expect(verify).toContain(
      "ref: ${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}"
    );

    const overlay = stepRun(trusted, "Use trusted V&V harness");

    expect(overlay).toContain(
      "rsync -a --delete .trusted/.github/scripts/ .github/scripts/"
    );
    expect(overlay).toContain(
      "rsync -a --delete .trusted/.github/actions/ .github/actions/"
    );

    const layout = stepRun(trusted, "Verify trusted harness layout");

    expect(layout).toContain(
      ".trusted/.github/scripts/verify-evidence-run.mjs"
    );
    expect(layout).toContain(
      ".trusted/.github/scripts/install-open-ontologies.sh"
    );

    for (const name of [
      "Verify single V&V evidence run",
      "Verify candidate evidence run freshness",
    ]) {
      expect(workflow).toContain(name);
    }

    expect(stepRun(trusted, "Verify single V&V evidence run")).toContain(
      ".github/scripts/verify-evidence-run.mjs"
    );
    expect(stepRun(candidate, "Verify single V&V evidence run")).toContain(
      ".github/scripts/verify-evidence-run.mjs"
    );
    expect(
      stepRun(verify, "Verify candidate evidence run freshness")
    ).toContain(".github/scripts/verify-evidence-run.mjs");
    expect(
      stepRun(verify, "Verify candidate evidence run freshness")
    ).toContain("--mode clean");

    for (const [job, step] of [
      [trusted, "Verify single V&V evidence run"],
      [candidate, "Verify single V&V evidence run"],
      [verify, "Verify candidate evidence run freshness"],
    ] as const) {
      const block = stepBlock(job, step);

      expect(block, `${step} env`).toContain(
        "EXPECTED_COMMIT: ${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha || github.sha }}"
      );
      expect(stepRun(job, step), `${step} run`).toContain(
        '--expected-commit "$EXPECTED_COMMIT"'
      );
      expect(block, `${step} commit source`).not.toContain(
        "EXPECTED_COMMIT: ${{ github.sha }}"
      );
    }

    expect(stepBlock(trusted, "Checkout")).toContain(
      "ref: ${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha || github.sha }}"
    );
    expect(stepBlock(candidate, "Checkout candidate")).toContain(
      "ref: ${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha || github.sha }}"
    );
    expect(stepBlock(gate, "Assert ${{ matrix.stage }} stage")).toContain(
      ".trusted/.github/scripts/assert-stage.mjs"
    );
  });

  it("covers the declared Node engines range in the compatibility matrix", () => {
    const workflow = read(".github/workflows/reusable-ci.yml");
    const compatibility = jobBlock(workflow, "compatibility");

    expect(compatibility).toContain("strategy:");
    expect(compatibility).toContain("fail-fast: false");

    for (const version of ['"22.18.0"', '"24.11.0"', '"24"', '"26"']) {
      expect(compatibility).toContain(`node-version: ${version}`);
    }

    expect(compatibility).toContain("node-version: ${{ matrix.node-version }}");
    expect(compatibility).toContain("run: pnpm build");
    expect(compatibility).toContain("run: pnpm test");
    expect(compatibility).toContain("install-open-ontologies: false");
  });

  it("verifies one release asset per gh call and stops on failure", () => {
    const cwd = temporaryDirectory("cj-release-attest-");
    const publish = jobBlock(read(".github/workflows/release.yml"), "publish");
    const script = stepRun(publish, "Verify build provenance attestation");
    const check = (reject = "") =>
      runBash(
        `gh() {
          [[ $# == 5 && $1 == attestation && $2 == verify && $4 == --repo && $5 == owner/repo ]] || return 2
          printf '%s\\n' "$3"
          [[ $3 != "$REJECT" ]] || return 7
        }
        ${script}`,
        { cwd, env: { GITHUB_REPOSITORY: "owner/repo", REJECT: reject } }
      );

    expect(check().status).toBe(1);

    const assets = ["dist/a.tgz", "dist/b manifest.json", "dist/c.json"];

    for (const asset of assets) {
      writeFile(path.join(cwd, asset), "fixture");
    }
    const success = check();

    expect(success.status).toBe(0);
    expect(success.stdout.trim().split("\n")).toEqual(assets);

    const failure = check("dist/b manifest.json");

    expect(failure.status).toBe(7);
    expect(failure.stdout.trim().split("\n")).toEqual(assets.slice(0, 2));
  });

  it("codifies the release-rebuild policy and verifies attestations before publishing", () => {
    const release = read(".github/workflows/release.yml");
    const releaseBody = commentless(release);
    const verifyJob = jobBlock(release, "verify");
    const publishJob = jobBlock(release, "publish");

    expect(release).toContain("release rebuild");
    expect(release).toContain("never downloads or");
    expect(release).toContain(
      "generation alone is not independent authenticity"
    );
    expect(releaseBody).not.toContain("cj-release-candidate");
    expect(releaseBody).toContain("name: cj-dist");
    expect(releaseBody).toContain("run: pnpm run vv");
    expect(releaseBody).toContain("verify-evidence-run.mjs");
    expect(releaseBody).toContain("--expected-commit");
    expect(releaseBody).toContain("write-artifact-manifest.mjs");
    expect(releaseBody).toContain("--artifact-mode release-rebuild");
    expect(releaseBody).toContain("assert-artifact-manifest.mjs");
    expect(releaseBody).toContain("gh attestation verify");

    const verifyNames = [
      "Resolve and validate the tag",
      "Setup environment",
      "Run six-stage V&V",
      "Verify V&V evidence run",
      "Pack the CLI",
      "Generate SBOM",
      "Write artifact manifest",
      "Write checksums",
      "Verify artifact manifest",
      "Smoke-test the packed artifact",
      "Upload release candidate",
    ];
    const verifyIndexes = verifyNames.map((name) => {
      const index = verifyJob.indexOf(`- name: ${name}`);

      expect(index, `missing release verify step: ${name}`).toBeGreaterThan(-1);

      return index;
    });

    expect(verifyIndexes).toEqual([...verifyIndexes].sort((a, b) => a - b));

    const tagStep = stepRun(verifyJob, "Resolve and validate the tag");
    const tagIndex = verifyJob.indexOf("- name: Resolve and validate the tag");
    const setupIndex = verifyJob.indexOf("- name: Setup environment");

    expect(tagIndex).toBeGreaterThan(-1);
    expect(setupIndex).toBeGreaterThan(tagIndex);
    expect(tagStep).toContain('if [ "${tag}" != "v${version}" ]');
    expect(tagStep).toContain("git merge-base --is-ancestor");
    expect(tagStep).toContain('echo "commit=${commit}"');
    expect(tagStep).not.toContain("pnpm");
    expect(tagStep).not.toContain("npm ");

    const publishNames = [
      "Download release candidate",
      "Verify released artifact manifest",
      "Attest build provenance",
      "Verify build provenance attestation",
      "Create GitHub Release",
    ];
    const publishIndexes = publishNames.map((name) => {
      const index = publishJob.indexOf(`- name: ${name}`);

      expect(index, `missing release publish step: ${name}`).toBeGreaterThan(
        -1
      );

      return index;
    });

    expect(publishIndexes).toEqual([...publishIndexes].sort((a, b) => a - b));
    expect(publishJob).toContain("needs.verify.outputs.vv_run_id");
    expect(publishJob).toContain("needs.verify.outputs.commit");
    expect(publishJob).toContain("needs.verify.outputs.tag");
    expect(stepBlock(publishJob, "Checkout the verified commit")).toContain(
      "ref: ${{ needs.verify.outputs.commit }}"
    );
    expect(stepBlock(publishJob, "Checkout the verified commit")).not.toContain(
      "ref: ${{ needs.verify.outputs.tag }}"
    );
    expect(publishJob).toContain("Verify checked-out commit");
    expect(stepRun(publishJob, "Verify checked-out commit")).toContain(
      'if [ "${head}" != "${EXPECTED_COMMIT}" ]'
    );
    expect(verifyJob).toContain("name: vv-evidence-release");
    expect(stepBlock(verifyJob, "Upload V&V evidence")).toContain(
      "path: .vv/reports"
    );

    for (const job of [verifyJob, publishJob]) {
      const manifestVerification = stepRun(
        job,
        job === verifyJob
          ? "Verify artifact manifest"
          : "Verify released artifact manifest"
      );

      for (const flag of [
        "--expected-repository",
        "--expected-node-version",
        "--expected-pnpm-version",
        "--expected-open-ontologies-version",
        "--expected-open-ontologies-sha256",
      ]) {
        expect(
          manifestVerification,
          `${job === verifyJob ? "verify" : "publish"} ${flag}`
        ).toContain(flag);
      }
    }
  });
});
