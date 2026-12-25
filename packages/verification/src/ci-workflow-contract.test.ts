import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runVvCli } from "./vv/cli.js";
import { loadConfig } from "./vv/config.js";
import { createEvidenceWriter, genesisHash } from "./vv/evidence.js";
import type { EvidenceManifest } from "./vv/evidence.js";
import type { EnvironmentWorktree } from "./vv/harness/environment.js";
import { STAGE_ORDER } from "./vv/stage-order.js";

const root = process.cwd();
const workflowPath = path.join(root, ".github", "workflows", "reusable-ci.yml");
const workflow = fs.readFileSync(workflowPath, "utf-8");
const stageOrder = [...STAGE_ORDER];
const temporaryDirectories: string[] = [];
const PR_CONDITION =
  "github.event_name == 'pull_request' || github.event_name == 'merge_group'";
const BASE_REF =
  "github.event.pull_request.base.sha || github.event.merge_group.base_sha";
const BASE_FILES = {
  ".github/actions/setup-environment/action.yml": "name: trusted-action\n",
  ".github/scripts/assert-stage.mjs": "// trusted script\n",
  ".github/scripts/install-open-ontologies.sh": "#!/usr/bin/env bash\n",
  ".github/scripts/trusted-only.mjs": "// trusted only\n",
  ".github/scripts/verify-evidence-run.mjs": "// trusted freshness script\n",
  "oxfmt.config.ts": "// trusted oxfmt\n",
  "oxlint.config.ts": "// trusted oxlint\n",
  "ontology/schema/cj-ontology.ttl": "# trusted ontology schema\n",
  "ontology/shapes/cj-invariants.sparql": "# trusted invariants\n",
  "ontology/shapes/cj-shapes.ttl": "# trusted shapes\n",
  "package.json": '{"name":"trusted","scripts":{"vv":"trusted"}}\n',
  "packages/core/package.json": '{"name":"core-trusted"}\n',
  "packages/core/tsconfig.json": '{"trusted":true}\n',
  "packages/verification/package.json": '{"name":"verification-trusted"}\n',
  "packages/verification/src/rebuild/fixtures.ts":
    "export const trustedFixtures = true;\n",
  "packages/verification/src/reconstruction/benchmark.ts":
    "export const trustedBenchmark = true;\n",
  "packages/verification/src/reconstruction/certificate.ts":
    "export const trustedCertificate = true;\n",
  "packages/verification/src/vv/trusted.ts": "// trusted validator\n",
  "pnpm-lock.yaml": "lockfileVersion: trusted\n",
  "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
  "scripts/clean-cj-dist.mjs": "// trusted build\n",
  "tsconfig.base.json": '{"trusted":true}\n',
  "tsconfig.json": '{"trusted":true}\n',
  "vitest.config.ts": "// trusted vitest\n",
};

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

function leadingSpaces(line: string) {
  return line.length - line.trimStart().length;
}

function jobBlock(jobId: string) {
  const lines = workflow.split("\n");
  const start = lines.indexOf(`  ${jobId}:`);

  if (start < 0) {
    throw new Error(`missing workflow job: ${jobId}`);
  }

  let end = lines.length;

  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index] ?? "";

    if (/^ {0,2}[^\s#]/u.test(line)) {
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

  for (let index = start + 1; index < lines.length; index++) {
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
  const runIndex = lines.findIndex((line) => /^\s*run:\s*\|/u.test(line));

  if (runIndex < 0) {
    throw new Error(`step ${stepName} has no block run script`);
  }

  const runIndent = leadingSpaces(lines[runIndex] ?? "");
  const content: string[] = [];

  for (let index = runIndex + 1; index < lines.length; index++) {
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

  while (content.length > 0 && content.at(-1) === "") {
    content.pop();
  }

  const indents = content
    .filter((line) => line.trim() !== "")
    .map((line) => leadingSpaces(line));

  if (indents.length === 0) {
    throw new Error(`step ${stepName} has an empty run script`);
  }

  const baseIndent = Math.min(...indents);

  return content
    .map((line) => (line.trim() === "" ? "" : line.slice(baseIndent)))
    .join("\n");
}

function runBash(
  script: string,
  options: { cwd?: string; env?: Record<string, string> } = {}
) {
  const nodeDirectory = path.dirname(process.execPath);

  return spawnSync("/bin/bash", ["-c", script], {
    cwd: options.cwd ?? root,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${nodeDirectory}:${process.env.PATH ?? ""}`,
      EXPECTED_COMMIT: "d".repeat(40),
      ...options.env,
    },
  });
}

function installSharedScript(cwd: string, name: string) {
  writeFile(
    path.join(cwd, ".github", "scripts", name),
    fs.readFileSync(path.join(root, ".github", "scripts", name), "utf-8")
  );
}

function git(cwd: string, args: string[]) {
  // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function writeFile(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function commitAll(cwd: string, message = "base") {
  git(cwd, ["init", "-q"]);
  git(cwd, ["config", "user.email", "ci@example.invalid"]);
  git(cwd, ["config", "user.name", "CI"]);
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-q", "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]).trim();
}

function writeBaseFixture(directory: string) {
  const trustedRoot = path.join(directory, ".trusted");

  for (const [relative, content] of Object.entries(BASE_FILES)) {
    writeFile(path.join(trustedRoot, relative), content);
  }

  return { baseSha: commitAll(trustedRoot), trustedRoot };
}

function writeEvidenceRun(
  cwd: string,
  runId: string,
  stages: readonly (typeof STAGE_ORDER)[number][] = STAGE_ORDER
) {
  const binding = { configHash: "a".repeat(64), corpusHash: "b".repeat(64) };
  const writer = createEvidenceWriter({
    outDir: path.join(cwd, ".vv", "reports", runId),
    ...binding,
  });

  const worktree: EnvironmentWorktree = {
    available: true,
    digestVersion: "cj-worktree-v2",
    hash: "c".repeat(64),
    files: 1,
  };
  const manifest: EvidenceManifest = {
    ...binding,
    schemaVersion: 1,
    runId,
    command: "all",
    stages: [...stages],
    startedAt: runIdToIso(runId),
    writtenAt: runIdToIso(runId),
    cwd,
    contentHash: "c".repeat(64),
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
        commit: "d".repeat(40),
        branch: "main",
        dirty: false,
      },
      worktree,
    },
    cases: [],
  };

  writer.writeManifest(manifest);

  const genesis = genesisHash({
    configHash: binding.configHash,
    corpusHash: binding.corpusHash,
    manifest,
  });
  const upstreamSteps: {
    stage: (typeof STAGE_ORDER)[number];
    payloadHash: string;
    chainHash: string;
  }[] = [];

  const meta = { ...binding, schemaVersion: 1, toolVersion: null };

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
}

function stepOrder(job: string, names: readonly string[]) {
  return names.map((name) => {
    const index = job.indexOf(`- name: ${name}`);

    if (index < 0) {
      throw new Error(`missing workflow step: ${name}`);
    }

    return index;
  });
}

function currentRunId() {
  return new Date().toISOString().replaceAll(/[:.]/g, "-");
}

function runIdToIso(runId: string) {
  return runId.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/u, "T$1:$2:$3.$4Z");
}

interface RunManifestOverrides {
  readonly runId?: string;
  readonly startedAt?: string;
  readonly writtenAt?: string;
}

function writeRunManifest(
  runDir: string,
  runId: string,
  overrides: RunManifestOverrides = {}
) {
  const iso = runIdToIso(runId);

  writeFile(
    path.join(runDir, "run-manifest.json"),
    `${JSON.stringify({
      schemaVersion: 1,
      command: "all",
      stages: [...STAGE_ORDER],
      cwd: "/repo",
      configHash: "a".repeat(64),
      corpusHash: "b".repeat(64),
      contentHash: "c".repeat(64),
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
          branch: "main",
          commit: "d".repeat(40),
          dirty: false,
        },
        worktree: {
          available: true,
          digestVersion: "cj-worktree-v2",
          files: 1,
          hash: "c".repeat(64),
        },
      },
      cases: [],
      runId,
      startedAt: iso,
      writtenAt: iso,
      ...overrides,
    })}\n`
  );
}

describe("CI dual-validator V&V workflow contract", () => {
  it("defines independent trusted, candidate and clean verification jobs", () => {
    const trusted = jobBlock("vv-trusted");
    const candidate = jobBlock("vv-candidate");
    const verify = jobBlock("vv-candidate-verify");

    expect(trusted).toContain("name: vv-evidence-trusted");
    expect(candidate).toContain("name: vv-evidence-candidate");
    expect(trusted).not.toContain("vv-evidence-candidate");
    expect(candidate).not.toContain("vv-evidence-trusted");
    expect(trusted).toContain("path: .vv/reports");
    expect(candidate).toContain("path: .vv/reports");

    for (const job of [trusted, candidate]) {
      expect(job).not.toMatch(/continue-on-error:\s*true/u);
      expect(job).not.toMatch(/\|\|\s*true/u);
    }

    expect(verify).toContain("needs: vv-candidate");
    expect(verify).toContain("name: vv-evidence-candidate");
    expect(verify).not.toContain("Checkout candidate");
    expect(verify).not.toContain("pnpm run vv");
    expect(verify).not.toContain("pnpm build");
  });

  it("trusted path overlays trusted harness before setup and runs trusted judge", () => {
    const trusted = jobBlock("vv-trusted");
    const indexes = stepOrder(trusted, [
      "Checkout",
      "Remove candidate-controlled trusted paths",
      "Checkout trusted V&V harness",
      "Verify trusted harness layout",
      "Use trusted V&V harness",
      "Setup environment (trusted base action)",
      "Remove trusted checkout",
      "Verify action pins",
      "Record V&V invocation",
      "Clear stale V&V evidence",
      "Run six-stage V&V",
      "Verify single V&V evidence run",
      "Upload V&V evidence",
    ]);

    expect(indexes).toEqual([...indexes].sort((left, right) => left - right));
    expect(stepBlock(trusted, "Checkout trusted V&V harness")).toContain(
      `ref: \${{ ${BASE_REF} }}`
    );
    expect(stepBlock(trusted, "Checkout trusted V&V harness")).toContain(
      PR_CONDITION
    );
    expect(stepBlock(trusted, "Use trusted V&V harness")).toContain(
      PR_CONDITION
    );
    expect(
      stepBlock(trusted, "Setup environment (trusted base action)")
    ).toContain("uses: ./.trusted/.github/actions/setup-environment");
    expect(
      stepBlock(trusted, "Setup environment (trusted base action)")
    ).toContain(PR_CONDITION);
    expect(
      stepBlock(trusted, "Setup environment (unmodified commit)")
    ).toContain("uses: ./.github/actions/setup-environment");
    expect(
      stepBlock(trusted, "Setup environment (unmodified commit)")
    ).toContain(
      "github.event_name != 'pull_request' && github.event_name != 'merge_group'"
    );

    const actionPins = stepRun(trusted, "Verify action pins");

    expect(actionPins).toContain("node .github/scripts/check-action-pins.mjs");
    expect(actionPins).not.toContain(".trusted/.github/scripts");

    const runStep = stepBlock(trusted, "Run six-stage V&V");

    expect(stepRun(trusted, "Run six-stage V&V")).toContain("pnpm run vv");
    expect(runStep).toContain('CJ_VV_TRUSTED_BASELINE: "1"');
    expect(runStep).toContain("GITHUB_PATH: /dev/null");
    expect(runStep).toContain("GITHUB_ENV: /dev/null");
    expect(runStep).toContain(
      "/usr/bin/env -u GITHUB_ENV -u GITHUB_OUTPUT -u GITHUB_PATH -u GITHUB_STEP_SUMMARY"
    );
  });

  it("overlays all trusted non-test verification modules, manifests and configs before setup", () => {
    const trusted = jobBlock("vv-trusted");
    const script = stepRun(trusted, "Use trusted V&V harness");

    expect(script).toContain(
      'if [ "$(git -C .trusted rev-parse HEAD)" != "$TRUSTED_SHA" ]'
    );
    expect(script).toContain("git -C .trusted status --porcelain");
    expect(script).toContain("git -C .trusted ls-files -v | grep -qv '^H '");
    expect(script).toContain(".trusted/.git/info/exclude");
    expect(script).toContain(
      "rsync -a --delete --exclude='*.test.ts' .trusted/packages/verification/src/ packages/verification/src/"
    );
    expect(script).toContain(
      "rm -rf -- node_modules packages/*/node_modules packages/*/dist .pnpm-store"
    );
    expect(script).toContain("-name node_modules");
    expect(script).toContain(
      "rsync -a --delete .trusted/ontology/schema/ ontology/schema/"
    );
    expect(script).toContain(
      "rsync -a --delete .trusted/ontology/shapes/ ontology/shapes/"
    );
    expect(script).toContain("pnpm-lock.yaml");
    expect(script).toContain("packages/*/package.json");
    expect(script).not.toMatch(/\b(?:bootstrap|else)\b/iu);
    expect(script).not.toContain("keeping the PR harness");

    const directory = temporaryDirectory("cj-trusted-overlay-");
    const { baseSha, trustedRoot } = writeBaseFixture(directory);
    const outside = path.join(directory, "outside");
    const outsideSentinel = path.join(outside, "sentinel.txt");
    const outsidePackage = path.join(outside, "package.json");

    writeFile(outsideSentinel, "keep\n");
    writeFile(
      outsidePackage,
      '{"name":"candidate","scripts":{"vv":"true","postinstall":"evil"}}\n'
    );
    writeFile(
      path.join(directory, "packages/verification/src/rebuild/fixtures.ts"),
      "export const candidateFixtures = true;\n"
    );
    writeFile(
      path.join(
        directory,
        "packages/verification/src/rebuild/candidate.test.ts"
      ),
      "// candidate test\n"
    );
    writeFile(
      path.join(directory, "packages/verification/src/rebuild/trusted.test.ts"),
      "// candidate test preserved\n"
    );
    writeFile(
      path.join(directory, "packages/core/package.json"),
      '{"name":"candidate-core"}\n'
    );
    writeFile(
      path.join(directory, "packages/evil/package.json"),
      '{"name":"evil","scripts":{"postinstall":"evil"}}\n'
    );
    writeFile(
      path.join(directory, "packages/verification/package.json"),
      '{"name":"candidate-verification"}\n'
    );
    fs.symlinkSync(outsidePackage, path.join(directory, "package.json"));
    writeFile(path.join(directory, "pnpm-lock.yaml"), "candidate\n");
    writeFile(
      path.join(directory, "packages/core/tsconfig.json"),
      '{"candidate":true}\n'
    );
    writeFile(
      path.join(directory, "vitest.config.ts"),
      "// candidate vitest\n"
    );
    writeFile(path.join(directory, ".npmrc"), "script-shell=/bin/true\n");
    writeFile(
      path.join(directory, ".pnpmfile.cjs"),
      "throw new Error('candidate');\n"
    );
    writeFile(path.join(directory, "node_modules/fake/index.js"), "evil\n");
    writeFile(
      path.join(directory, "packages/core/node_modules/fake/index.js"),
      "evil\n"
    );
    writeFile(
      path.join(directory, "packages/node_modules/fake/index.js"),
      "evil\n"
    );
    writeFile(
      path.join(
        directory,
        "packages/verification/dist/node_modules/fake/index.js"
      ),
      "evil\n"
    );
    writeFile(
      path.join(directory, "packages/verification/dist/fake.js"),
      "evil\n"
    );
    writeFile(
      path.join(directory, "ontology/schema/cj-ontology.ttl"),
      "# candidate schema\n"
    );
    writeFile(
      path.join(directory, "ontology/shapes/cj-shapes.ttl"),
      "# candidate shapes\n"
    );
    writeFile(
      path.join(directory, "ontology/shapes/cj-invariants.sparql"),
      "# candidate invariants\n"
    );
    writeFile(
      path.join(directory, "ontology/facts/cj-facts.ttl"),
      "# candidate facts\n"
    );
    writeFile(
      path.join(directory, "scripts/clean-cj-dist.mjs"),
      "// candidate\n"
    );
    writeFile(
      path.join(directory, "scripts/candidate-only.mjs"),
      "// candidate\n"
    );
    fs.rmSync(path.join(directory, ".github/scripts"), {
      force: true,
      recursive: true,
    });
    fs.mkdirSync(path.join(directory, ".github"), { recursive: true });
    fs.symlinkSync(outside, path.join(directory, ".github/scripts"), "dir");
    fs.rmSync(path.join(directory, "packages/verification/src/vv"), {
      force: true,
      recursive: true,
    });
    fs.symlinkSync(
      outside,
      path.join(directory, "packages/verification/src/vv"),
      "dir"
    );

    const result = runBash(script, {
      cwd: directory,
      env: { TRUSTED_SHA: baseSha },
    });

    expect(result.status, result.stderr).toBe(0);
    expect(
      fs.readFileSync(
        path.join(directory, "packages/verification/src/rebuild/fixtures.ts"),
        "utf-8"
      )
    ).toBe("export const trustedFixtures = true;\n");
    expect(
      fs.readFileSync(
        path.join(directory, "packages/verification/src/vv/trusted.ts"),
        "utf-8"
      )
    ).toBe("// trusted validator\n");
    expect(
      fs.existsSync(
        path.join(
          directory,
          "packages/verification/src/rebuild/candidate.test.ts"
        )
      )
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          directory,
          "packages/verification/src/rebuild/trusted.test.ts"
        )
      )
    ).toBe(true);
    expect(
      fs.readFileSync(
        path.join(
          directory,
          "packages/verification/src/reconstruction/benchmark.ts"
        ),
        "utf-8"
      )
    ).toBe("export const trustedBenchmark = true;\n");
    expect(
      fs.readFileSync(
        path.join(
          directory,
          "packages/verification/src/reconstruction/certificate.ts"
        ),
        "utf-8"
      )
    ).toBe("export const trustedCertificate = true;\n");
    expect(
      fs.readFileSync(
        path.join(directory, "packages/core/package.json"),
        "utf-8"
      )
    ).toBe('{"name":"core-trusted"}\n');
    expect(fs.existsSync(path.join(directory, "packages/evil"))).toBe(false);
    expect(
      fs.readFileSync(
        path.join(directory, "packages/verification/package.json"),
        "utf-8"
      )
    ).toBe('{"name":"verification-trusted"}\n');
    expect(fs.readFileSync(path.join(directory, "package.json"), "utf-8")).toBe(
      '{"name":"trusted","scripts":{"vv":"trusted"}}\n'
    );
    expect(fs.readFileSync(outsidePackage, "utf-8")).toBe(
      '{"name":"candidate","scripts":{"vv":"true","postinstall":"evil"}}\n'
    );
    expect(
      fs.readFileSync(path.join(directory, "pnpm-lock.yaml"), "utf-8")
    ).toBe("lockfileVersion: trusted\n");
    expect(
      fs.readFileSync(
        path.join(directory, "packages/core/tsconfig.json"),
        "utf-8"
      )
    ).toBe('{"trusted":true}\n');
    expect(
      fs.readFileSync(path.join(directory, "vitest.config.ts"), "utf-8")
    ).toBe("// trusted vitest\n");
    expect(
      fs.readFileSync(
        path.join(directory, ".github/scripts/assert-stage.mjs"),
        "utf-8"
      )
    ).toBe("// trusted script\n");
    expect(
      fs.readFileSync(
        path.join(directory, "scripts/clean-cj-dist.mjs"),
        "utf-8"
      )
    ).toBe("// trusted build\n");
    expect(
      fs.existsSync(path.join(directory, "scripts/candidate-only.mjs"))
    ).toBe(false);
    expect(fs.existsSync(path.join(directory, ".npmrc"))).toBe(false);
    expect(fs.existsSync(path.join(directory, ".pnpmfile.cjs"))).toBe(false);
    expect(fs.existsSync(path.join(directory, "node_modules"))).toBe(false);
    expect(
      fs.existsSync(path.join(directory, "packages/core/node_modules"))
    ).toBe(false);
    expect(fs.existsSync(path.join(directory, "packages/node_modules"))).toBe(
      false
    );
    expect(
      fs.existsSync(path.join(directory, "packages/verification/dist"))
    ).toBe(false);
    expect(
      fs.readFileSync(
        path.join(directory, "ontology/schema/cj-ontology.ttl"),
        "utf-8"
      )
    ).toBe("# trusted ontology schema\n");
    expect(
      fs.readFileSync(
        path.join(directory, "ontology/shapes/cj-shapes.ttl"),
        "utf-8"
      )
    ).toBe("# trusted shapes\n");
    expect(
      fs.readFileSync(
        path.join(directory, "ontology/shapes/cj-invariants.sparql"),
        "utf-8"
      )
    ).toBe("# trusted invariants\n");
    expect(
      fs.readFileSync(
        path.join(directory, "ontology/facts/cj-facts.ttl"),
        "utf-8"
      )
    ).toBe("# candidate facts\n");
    expect(fs.readFileSync(outsideSentinel, "utf-8")).toBe("keep\n");
    expect(fs.existsSync(path.join(outside, "assert-stage.mjs"))).toBe(false);

    writeFile(path.join(trustedRoot, "modified.txt"), "tampered\n");
    const dirty = runBash(script, {
      cwd: directory,
      env: { TRUSTED_SHA: baseSha },
    });

    expect(dirty.status).toBe(1);
    expect(dirty.stderr).toContain("not clean");
  });

  it("rejects assume-unchanged and git exclude tampering in the trusted checkout", () => {
    const trusted = jobBlock("vv-trusted");
    const script = stepRun(trusted, "Use trusted V&V harness");

    const assumeDirectory = temporaryDirectory("cj-trusted-assume-");
    const assumeFixture = writeBaseFixture(assumeDirectory);
    const target = "packages/verification/src/vv/trusted.ts";

    git(assumeFixture.trustedRoot, [
      "update-index",
      "--assume-unchanged",
      target,
    ]);
    writeFile(
      path.join(assumeFixture.trustedRoot, target),
      "// modified without git seeing it\n"
    );
    const assumed = runBash(script, {
      cwd: assumeDirectory,
      env: { TRUSTED_SHA: assumeFixture.baseSha },
    });

    expect(assumed.status).toBe(1);
    expect(assumed.stderr).toContain("assume-unchanged");

    const skipDirectory = temporaryDirectory("cj-trusted-skip-");
    const skipFixture = writeBaseFixture(skipDirectory);

    git(skipFixture.trustedRoot, ["update-index", "--skip-worktree", target]);
    writeFile(
      path.join(skipFixture.trustedRoot, target),
      "// modified while skip-worktree\n"
    );
    const skipped = runBash(script, {
      cwd: skipDirectory,
      env: { TRUSTED_SHA: skipFixture.baseSha },
    });

    expect(skipped.status).toBe(1);
    expect(skipped.stderr).toContain("skip-worktree");

    const excludeDirectory = temporaryDirectory("cj-trusted-exclude-");
    const excludeFixture = writeBaseFixture(excludeDirectory);

    writeFile(
      path.join(excludeFixture.trustedRoot, ".git", "info", "exclude"),
      "hidden.txt\n"
    );
    writeFile(path.join(excludeFixture.trustedRoot, "hidden.txt"), "hidden\n");
    const excluded = runBash(script, {
      cwd: excludeDirectory,
      env: { TRUSTED_SHA: excludeFixture.baseSha },
    });

    expect(excluded.status).toBe(1);
    expect(excluded.stderr).toContain(".git/info/exclude");
  });

  it("fails explicitly when the trusted validator or scripts are missing", () => {
    const trusted = jobBlock("vv-trusted");
    const script = stepRun(trusted, "Use trusted V&V harness");
    const directory = temporaryDirectory("cj-trusted-missing-");
    const trustedRoot = path.join(directory, ".trusted");

    writeFile(
      path.join(trustedRoot, ".github/scripts/assert-stage.mjs"),
      "// script\n"
    );
    const baseSha = commitAll(trustedRoot);
    const missingValidator = runBash(script, {
      cwd: directory,
      env: { TRUSTED_SHA: baseSha },
    });

    expect(missingValidator.status).toBe(1);
    expect(missingValidator.stderr).toContain(
      "Trusted V&V validator is missing"
    );

    writeFile(
      path.join(trustedRoot, "packages/verification/src/vv/index.ts"),
      "// vv\n"
    );
    fs.rmSync(path.join(trustedRoot, ".github/scripts"), {
      force: true,
      recursive: true,
    });
    const nextSha = commitAll(trustedRoot, "missing scripts");
    const missingScripts = runBash(script, {
      cwd: directory,
      env: { TRUSTED_SHA: nextSha },
    });

    expect(missingScripts.status).toBe(1);
    expect(missingScripts.stderr).toContain("Trusted CI scripts are missing");
  });

  it("keeps only the setup manifest for runner post-job cleanup", () => {
    for (const [job, checkout, step] of [
      ["vv-trusted", ".trusted", "Remove trusted checkout"],
      [
        "vv-candidate",
        ".trusted-candidate-setup",
        "Remove trusted candidate setup checkout",
      ],
    ] as const) {
      const directory = temporaryDirectory("cj-setup-post-");
      writeFile(path.join(directory, "tracked.txt"), "candidate\n");
      commitAll(directory);
      const output = path.join(temporaryDirectory("cj-output-"), "output");
      const rootPath = path.join(directory, checkout);
      const manifest = path.join(
        rootPath,
        ".github/actions/setup-environment/action.yml"
      );
      writeFile(manifest, "name: setup\n");
      writeFile(path.join(rootPath, ".git/HEAD"), "base\n");
      writeFile(path.join(rootPath, "package.json"), "{}\n");
      const script = stepRun(jobBlock(job), step);
      const options = { cwd: directory, env: { GITHUB_OUTPUT: output } };
      const result = runBash(script, options);

      expect(result.status, result.stderr).toBe(0);

      if (job === "vv-candidate") {
        expect(git(directory, ["status", "--porcelain"])).toBe("");
        expect(fs.existsSync(rootPath)).toBe(false);

        const restore = "Restore candidate setup manifest";
        const block = stepBlock(jobBlock(job), restore);

        expect(block).toContain("always()");
        expect(block).toContain("steps.save_setup.outputs.manifest");

        const encoded = fs
          .readFileSync(output, "utf8")
          .trim()
          .slice("manifest=".length);
        const outside = temporaryDirectory("cj-outside-");
        fs.symlinkSync(outside, rootPath, "dir");
        const restored = runBash(stepRun(jobBlock(job), restore), {
          cwd: directory,
          env: { SETUP_MANIFEST: encoded },
        });

        expect(restored.status, restored.stderr).toBe(0);
        expect(fs.readdirSync(outside)).toEqual([]);
      }

      expect(fs.readFileSync(manifest, "utf8")).toBe("name: setup\n");
      expect(fs.readdirSync(rootPath)).toEqual([".github"]);

      fs.unlinkSync(manifest);

      expect(runBash(script, options).status).not.toBe(0);
    }
  });

  it("clears candidate-controlled trusted paths before base checkout", () => {
    const trusted = jobBlock("vv-trusted");
    const script = stepRun(
      trusted,
      "Remove candidate-controlled trusted paths"
    );
    const directory = temporaryDirectory("cj-trusted-paths-");
    const outside = path.join(directory, "outside");
    const sentinel = path.join(outside, "sentinel.txt");

    writeFile(sentinel, "keep\n");
    fs.symlinkSync(outside, path.join(directory, ".trusted"), "dir");
    fs.symlinkSync(outside, path.join(directory, ".trusted-verifier"), "dir");

    const result = runBash(script, { cwd: directory });

    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(path.join(directory, ".trusted"))).toBe(false);
    expect(fs.existsSync(path.join(directory, ".trusted-verifier"))).toBe(
      false
    );
    expect(fs.readFileSync(sentinel, "utf-8")).toBe("keep\n");
  });

  it("provisions candidate setup from a verified trusted base checkout and removes it before candidate code", () => {
    const candidate = jobBlock("vv-candidate");
    const indexes = stepOrder(candidate, [
      "Checkout candidate",
      "Remove candidate-controlled trusted setup path",
      "Checkout trusted candidate setup action",
      "Verify trusted candidate setup checkout",
      "Setup environment (trusted base action)",
      "Remove trusted candidate setup checkout",
      "Record V&V invocation",
      "Clear stale V&V evidence",
      "Run candidate build and six-stage V&V",
      "Verify single V&V evidence run",
      "Upload candidate V&V evidence",
      "Restore candidate setup manifest",
    ]);

    expect(indexes).toEqual([...indexes].sort((left, right) => left - right));

    const checkout = stepBlock(
      candidate,
      "Checkout trusted candidate setup action"
    );

    expect(checkout).toContain(`ref: \${{ ${BASE_REF} }}`);
    expect(checkout).toContain("path: .trusted-candidate-setup");
    expect(checkout).toContain("persist-credentials: false");

    const verifyBlock = stepBlock(
      candidate,
      "Verify trusted candidate setup checkout"
    );
    const verifyScript = stepRun(
      candidate,
      "Verify trusted candidate setup checkout"
    );

    expect(verifyBlock).toContain(`TRUSTED_SHA: \${{ ${BASE_REF} }}`);
    expect(verifyScript).toContain(
      'if [ "$(git -C .trusted-candidate-setup rev-parse HEAD)" != "$TRUSTED_SHA" ]'
    );
    expect(verifyScript).toContain(
      "git -C .trusted-candidate-setup status --porcelain"
    );
    expect(verifyScript).toContain(
      "git -C .trusted-candidate-setup ls-files -v"
    );
    expect(verifyScript).toContain(
      ".trusted-candidate-setup/.git/info/exclude"
    );
    expect(verifyScript).toContain(
      ".trusted-candidate-setup/.github/actions/setup-environment/action.yml"
    );
    expect(verifyScript).toContain(
      ".trusted-candidate-setup/.github/scripts/install-open-ontologies.sh"
    );
    expect(
      stepRun(candidate, "Remove trusted candidate setup checkout")
    ).toContain("rm -rf -- .trusted-candidate-setup");

    const setup = stepBlock(
      candidate,
      "Setup environment (trusted base action)"
    );

    expect(setup).toContain(
      "uses: ./.trusted-candidate-setup/.github/actions/setup-environment"
    );
    expect(setup).not.toContain("GITHUB_");
    expect(setup).not.toContain("/dev/null");

    const runBlock = stepBlock(
      candidate,
      "Run candidate build and six-stage V&V"
    );

    for (const name of [
      "GITHUB_ENV",
      "GITHUB_OUTPUT",
      "GITHUB_PATH",
      "GITHUB_STEP_SUMMARY",
    ]) {
      expect(runBlock).toContain(`${name}: /dev/null`);
    }

    expect(runBlock).toContain(
      "/usr/bin/env -u GITHUB_ENV -u GITHUB_OUTPUT -u GITHUB_PATH -u GITHUB_STEP_SUMMARY"
    );
  });

  it("removes candidate-controlled trusted candidate setup paths before base checkout", () => {
    const candidate = jobBlock("vv-candidate");
    const script = stepRun(
      candidate,
      "Remove candidate-controlled trusted setup path"
    );
    const directory = temporaryDirectory("cj-trusted-candidate-paths-");
    const outside = path.join(directory, "outside");
    const sentinel = path.join(outside, "sentinel.txt");

    writeFile(sentinel, "keep\n");
    fs.symlinkSync(
      outside,
      path.join(directory, ".trusted-candidate-setup"),
      "dir"
    );

    const result = runBash(script, { cwd: directory });

    expect(result.status, result.stderr).toBe(0);
    expect(
      fs.existsSync(path.join(directory, ".trusted-candidate-setup"))
    ).toBe(false);
    expect(fs.readFileSync(sentinel, "utf-8")).toBe("keep\n");
  });

  it("verifies the trusted candidate setup checkout and refuses tampering", () => {
    const candidate = jobBlock("vv-candidate");
    const script = stepRun(
      candidate,
      "Verify trusted candidate setup checkout"
    );
    const writeFixture = (prefix: string) => {
      const directory = temporaryDirectory(prefix);
      const setupRoot = path.join(directory, ".trusted-candidate-setup");

      writeFile(
        path.join(setupRoot, ".github/actions/setup-environment/action.yml"),
        "name: setup\n"
      );
      writeFile(
        path.join(setupRoot, ".github/scripts/install-open-ontologies.sh"),
        "#!/usr/bin/env bash\n"
      );
      return { baseSha: commitAll(setupRoot), directory, setupRoot };
    };

    const cleanFixture = writeFixture("cj-trusted-candidate-clean-");
    const clean = runBash(script, {
      cwd: cleanFixture.directory,
      env: { TRUSTED_SHA: cleanFixture.baseSha },
    });

    expect(clean.status, clean.stderr).toBe(0);

    const wrongHead = runBash(script, {
      cwd: cleanFixture.directory,
      env: { TRUSTED_SHA: "e".repeat(40) },
    });

    expect(wrongHead.status).toBe(1);
    expect(wrongHead.stderr).toContain("HEAD does not match the base commit");

    writeFile(path.join(cleanFixture.setupRoot, "untracked.txt"), "tamper\n");
    const dirty = runBash(script, {
      cwd: cleanFixture.directory,
      env: { TRUSTED_SHA: cleanFixture.baseSha },
    });

    expect(dirty.status).toBe(1);
    expect(dirty.stderr).toContain("not clean");

    fs.rmSync(path.join(cleanFixture.setupRoot, "untracked.txt"));

    const target = ".github/actions/setup-environment/action.yml";

    git(cleanFixture.setupRoot, ["update-index", "--assume-unchanged", target]);
    writeFile(path.join(cleanFixture.setupRoot, target), "name: tampered\n");
    const assumed = runBash(script, {
      cwd: cleanFixture.directory,
      env: { TRUSTED_SHA: cleanFixture.baseSha },
    });

    expect(assumed.status).toBe(1);
    expect(assumed.stderr).toContain("assume-unchanged");

    const excludeFixture = writeFixture("cj-trusted-candidate-exclude-");

    writeFile(
      path.join(excludeFixture.setupRoot, ".git", "info", "exclude"),
      "hidden.txt\n"
    );
    writeFile(path.join(excludeFixture.setupRoot, "hidden.txt"), "hidden\n");
    const excluded = runBash(script, {
      cwd: excludeFixture.directory,
      env: { TRUSTED_SHA: excludeFixture.baseSha },
    });

    expect(excluded.status).toBe(1);
    expect(excluded.stderr).toContain(".git/info/exclude");

    const missingDirectory = temporaryDirectory(
      "cj-trusted-candidate-missing-"
    );
    const missingRoot = path.join(missingDirectory, ".trusted-candidate-setup");

    writeFile(
      path.join(missingRoot, ".github/scripts/install-open-ontologies.sh"),
      "#!/usr/bin/env bash\n"
    );
    const missingSha = commitAll(missingRoot);
    const missing = runBash(script, {
      cwd: missingDirectory,
      env: { TRUSTED_SHA: missingSha },
    });

    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("Trusted candidate setup file is missing");
  });

  it("candidate path invokes the real CLI directly and verifies evidence on a clean runner", () => {
    const candidate = jobBlock("vv-candidate");
    const verify = jobBlock("vv-candidate-verify");
    const candidateLines = candidate.split("\n");

    expect(candidateLines).toContain(`    if: \${{ ${PR_CONDITION} }}`);
    expect(candidate).not.toMatch(/path:\s*\.trusted\s*$/mu);
    expect(candidate).toContain("path: .trusted-candidate-setup");
    expect(candidate).not.toMatch(/\brsync\b/u);
    expect(candidate).not.toContain("packages/verification/src/vv/");
    expect(candidate).not.toContain(".trusted-verifier");
    expect(candidate).toContain("name: vv-evidence-candidate");
    expect(candidate).not.toContain("run: pnpm run vv");
    expect(candidate).not.toContain("pnpm run vv");
    expect(candidate).not.toContain("pnpm build");
    expect(candidate).not.toContain("CJ_VV_TRUSTED_BASELINE");

    const runScript = stepRun(
      candidate,
      "Run candidate build and six-stage V&V"
    );

    expect(runScript).toContain("node scripts/clean-cj-dist.mjs");
    expect(runScript).toContain(
      "node node_modules/typescript/bin/tsc -b --clean"
    );
    expect(runScript).toContain(
      "node node_modules/typescript/bin/tsc -b --force"
    );
    expect(runScript).toContain("node scripts/bundle-cj.mjs");
    expect(runScript).toContain(
      "node packages/verification/dist/vv/cli.js all"
    );
    expect(runScript).not.toContain("pnpm");
    expect(
      stepBlock(candidate, "Run candidate build and six-stage V&V")
    ).toContain("GITHUB_PATH: /dev/null");

    const candidateSetup = stepBlock(
      candidate,
      "Setup environment (trusted base action)"
    );

    expect(candidateSetup).toContain(
      "uses: ./.trusted-candidate-setup/.github/actions/setup-environment"
    );
    expect(candidateSetup).not.toContain("GITHUB_");
    expect(candidateSetup).not.toContain("/dev/null");
    expect(
      candidateSetup
        .split("\n")
        .filter((line) => line.trimStart().startsWith("env:"))
    ).toEqual([]);

    const runIndex = candidate.indexOf("Run candidate build and six-stage V&V");
    const clearIndex = candidate.indexOf("Clear stale V&V evidence");
    const singleRunIndex = candidate.indexOf("Verify single V&V evidence run");
    const uploadIndex = candidate.indexOf("Upload candidate V&V evidence");

    expect(runIndex).toBeGreaterThan(-1);
    expect(clearIndex).toBeGreaterThan(-1);
    expect(clearIndex).toBeLessThan(runIndex);
    expect(singleRunIndex).toBeGreaterThan(runIndex);
    expect(uploadIndex).toBeGreaterThan(singleRunIndex);

    expect(verify.split("\n")).toContain(
      `    if: \${{ always() && (${PR_CONDITION}) }}`
    );
    expect(verify).toContain("needs: vv-candidate");
    expect(stepBlock(verify, "Checkout trusted verifier")).toContain(
      `ref: \${{ ${BASE_REF} }}`
    );
    expect(stepBlock(verify, "Checkout trusted verifier")).not.toContain(
      "path: .trusted"
    );
    expect(verify).toContain("name: vv-evidence-candidate");
    expect(verify).toContain("node .github/scripts/assert-stage.mjs");
    expect(
      verify.indexOf("Verify candidate evidence run freshness")
    ).toBeLessThan(verify.indexOf("Verify candidate evidence chain"));

    const loop = stepRun(verify, "Verify candidate evidence chain").match(
      /for stage in ([^;]+); do/u
    );

    expect(loop?.[1]?.split(/\s+/u)).toEqual(stageOrder);
  });

  it("requires both paths on PR and merge_group while other events run full V&V once", () => {
    const trusted = jobBlock("vv-trusted");
    const candidate = jobBlock("vv-candidate");
    const verify = jobBlock("vv-candidate-verify");
    const gate = jobBlock("gate");

    expect(trusted).not.toMatch(/^\s{4}if:/mu);
    expect(candidate.split("\n")).toContain(`    if: \${{ ${PR_CONDITION} }}`);
    expect(verify).toContain("needs: vv-candidate");
    expect(gate).toContain(
      "needs: [vv-trusted, vv-candidate, vv-candidate-verify]"
    );
    expect(gate.split("\n")).toContain("    if: ${{ always() }}");

    const requirePaths = stepRun(gate, "Require required V&V paths");
    const cases = [
      {
        event: "pull_request",
        expected: 0,
        results: ["success", "success", "success"],
      },
      {
        event: "pull_request",
        expected: 1,
        results: ["failure", "success", "success"],
      },
      {
        event: "pull_request",
        expected: 1,
        results: ["success", "failure", "success"],
      },
      {
        event: "pull_request",
        expected: 1,
        results: ["success", "success", "failure"],
      },
      {
        event: "pull_request",
        expected: 1,
        results: ["success", "success", "skipped"],
      },
      {
        event: "pull_request",
        expected: 1,
        results: ["success", "skipped", "success"],
      },
      {
        event: "merge_group",
        expected: 0,
        results: ["success", "success", "success"],
      },
      {
        event: "merge_group",
        expected: 1,
        results: ["success", "failure", "success"],
      },
      {
        event: "merge_group",
        expected: 1,
        results: ["success", "success", "failure"],
      },
      {
        event: "push",
        expected: 0,
        results: ["success", "skipped", "skipped"],
      },
      {
        event: "workflow_dispatch",
        expected: 0,
        results: ["success", "skipped", "skipped"],
      },
      {
        event: "schedule",
        expected: 0,
        results: ["success", "skipped", "skipped"],
      },
      {
        event: "push",
        expected: 1,
        results: ["failure", "skipped", "skipped"],
      },
    ];

    for (const entry of cases) {
      const result = runBash(requirePaths, {
        env: {
          CANDIDATE_RESULT: entry.results[1] ?? "",
          CANDIDATE_VERIFY_RESULT: entry.results[2] ?? "",
          EVENT_NAME: entry.event,
          TRUSTED_RESULT: entry.results[0] ?? "",
        },
      });

      expect(
        result.status,
        `${entry.event} ${entry.results.join(",")}: ${result.stderr}`
      ).toBe(entry.expected);
    }

    const requireCandidate = stepRun(verify, "Require candidate V&V success");

    expect(
      runBash(requireCandidate, { env: { CANDIDATE_RESULT: "failure" } }).status
    ).toBe(1);
    expect(
      runBash(requireCandidate, { env: { CANDIDATE_RESULT: "success" } }).status
    ).toBe(0);
  });

  it("clears stale evidence and binds exactly one fresh run to the invocation", () => {
    const trusted = jobBlock("vv-trusted");
    const candidate = jobBlock("vv-candidate");
    const clearScript = stepRun(trusted, "Clear stale V&V evidence");
    const checkScript = stepRun(trusted, "Verify single V&V evidence run");

    expect(stepRun(candidate, "Clear stale V&V evidence")).toBe(clearScript);
    expect(stepRun(candidate, "Verify single V&V evidence run")).toBe(
      checkScript
    );

    expect(checkScript).not.toMatch(/\b(?:find|wc|tr|grep)\b/u);
    expect(checkScript).toContain(".github/scripts/verify-evidence-run.mjs");
    expect(checkScript).toContain("--mode invocation");
    expect(checkScript).not.toContain('"$NODE_BIN" -e');

    const directory = temporaryDirectory("cj-stale-evidence-");

    installSharedScript(directory, "verify-evidence-run.mjs");
    const reports = path.join(directory, ".vv", "reports");
    const futureRun = path.join(reports, "2099-01-01T00-00-00-000Z");
    const oldRun = path.join(reports, "2020-01-01T00-00-00-000Z");

    writeRunManifest(futureRun, "2099-01-01T00-00-00-000Z");
    const cleared = runBash(clearScript, { cwd: directory });

    expect(cleared.status, cleared.stderr).toBe(0);
    expect(fs.existsSync(path.join(directory, ".vv"))).toBe(false);

    const startEpoch = String(Math.floor(Date.now() / 1000));
    const missing = runBash(checkScript, {
      cwd: directory,
      env: { NODE_BIN: process.execPath, START_EPOCH: startEpoch },
    });

    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("Expected exactly one");

    writeRunManifest(futureRun, "2099-01-01T00-00-00-000Z");
    const future = runBash(checkScript, {
      cwd: directory,
      env: { NODE_BIN: process.execPath, START_EPOCH: startEpoch },
    });

    expect(future.status).toBe(1);
    expect(future.stderr).toContain("not bound to this invocation");

    fs.rmSync(futureRun, { force: true, recursive: true });
    writeRunManifest(oldRun, "2020-01-01T00-00-00-000Z");
    const old = runBash(checkScript, {
      cwd: directory,
      env: { NODE_BIN: process.execPath, START_EPOCH: startEpoch },
    });

    expect(old.status).toBe(1);
    expect(old.stderr).toContain("not bound to this invocation");

    fs.rmSync(oldRun, { force: true, recursive: true });
    const runId = currentRunId();
    const realRun = path.join(reports, runId);

    writeEvidenceRun(directory, runId);
    const fakeBin = path.join(directory, "fake-bin");

    writeFile(path.join(fakeBin, "node"), "#!/bin/sh\nexit 1\n");
    writeFile(path.join(fakeBin, "find"), "#!/bin/sh\nexit 1\n");
    writeFile(path.join(fakeBin, "wc"), "#!/bin/sh\nexit 1\n");
    const hijackedPath = runBash(checkScript, {
      cwd: directory,
      env: {
        NODE_BIN: process.execPath,
        PATH: fakeBin,
        START_EPOCH: startEpoch,
      },
    });

    expect(hijackedPath.status, hijackedPath.stderr).toBe(0);

    writeRunManifest(realRun, runId, { runId: "2099-01-01T00-00-00-000Z" });
    const mismatched = runBash(checkScript, {
      cwd: directory,
      env: { NODE_BIN: process.execPath, START_EPOCH: startEpoch },
    });

    expect(mismatched.status).toBe(1);
    expect(mismatched.stderr).toContain("does not match directory");

    writeRunManifest(realRun, runId, { startedAt: "2020-01-01T00:00:00.000Z" });
    const mismatchedStart = runBash(checkScript, {
      cwd: directory,
      env: { NODE_BIN: process.execPath, START_EPOCH: startEpoch },
    });

    expect(mismatchedStart.status).toBe(1);
    expect(mismatchedStart.stderr).toContain("startedAt does not match run id");

    writeRunManifest(realRun, runId);
    writeRunManifest(futureRun, "2099-01-01T00-00-00-000Z");
    const multiple = runBash(checkScript, {
      cwd: directory,
      env: { NODE_BIN: process.execPath, START_EPOCH: startEpoch },
    });

    expect(multiple.status).toBe(1);
    expect(multiple.stderr).toContain("Expected exactly one V&V evidence run");
  });

  it("independently enforces candidate evidence freshness on the clean runner", () => {
    const verify = jobBlock("vv-candidate-verify");
    const script = stepRun(verify, "Verify candidate evidence run freshness");
    const directory = temporaryDirectory("cj-candidate-freshness-");
    const reports = path.join(directory, ".vv", "reports");

    installSharedScript(directory, "verify-evidence-run.mjs");

    expect(script).toContain(".github/scripts/verify-evidence-run.mjs");
    expect(script).toContain("--mode clean");
    expect(script).not.toContain('"$NODE_BIN" -e');

    const futureId = "2099-01-01T00-00-00-000Z";
    const futureRun = path.join(reports, futureId);

    writeRunManifest(futureRun, futureId);
    const future = runBash(script, {
      cwd: directory,
      env: { NODE_BIN: process.execPath },
    });

    expect(future.status).toBe(1);
    expect(future.stderr).toContain("not fresh for this workflow run");

    fs.rmSync(futureRun, { force: true, recursive: true });
    const oldId = "2020-01-01T00-00-00-000Z";
    const oldRun = path.join(reports, oldId);

    writeRunManifest(oldRun, oldId);
    const old = runBash(script, {
      cwd: directory,
      env: { NODE_BIN: process.execPath },
    });

    expect(old.status).toBe(1);
    expect(old.stderr).toContain("not fresh for this workflow run");

    fs.rmSync(oldRun, { force: true, recursive: true });
    const freshId = currentRunId();
    const freshRun = path.join(reports, freshId);

    writeEvidenceRun(directory, freshId);
    const fresh = runBash(script, {
      cwd: directory,
      env: { NODE_BIN: process.execPath },
    });

    expect(fresh.status, fresh.stderr).toBe(0);

    writeRunManifest(freshRun, freshId, { runId: oldId });
    const mismatched = runBash(script, {
      cwd: directory,
      env: { NODE_BIN: process.execPath },
    });

    expect(mismatched.status).toBe(1);
    expect(mismatched.stderr).toContain("does not match directory");

    writeRunManifest(freshRun, freshId, { startedAt: "not-a-date" });
    const invalidStart = runBash(script, {
      cwd: directory,
      env: { NODE_BIN: process.execPath },
    });

    expect(invalidStart.status).toBe(1);
    expect(invalidStart.stderr).toContain("Invalid V&V manifest timestamps");

    writeRunManifest(freshRun, freshId);
    const secondId = new Date(Date.now() + 1000)
      .toISOString()
      .replaceAll(/[:.]/g, "-");
    const secondRun = path.join(reports, secondId);

    writeRunManifest(secondRun, secondId);
    const multiple = runBash(script, {
      cwd: directory,
      env: { NODE_BIN: process.execPath },
    });

    expect(multiple.status).toBe(1);
    expect(multiple.stderr).toContain("Expected exactly one V&V evidence run");
  });

  it("keeps stage gates on trusted evidence and preserves compatibility checks", () => {
    const gate = jobBlock("gate");
    const gated = gate
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("- stage: "))
      .map((line) => line.slice("- stage: ".length));

    expect(gate).toContain("name: vv-evidence-trusted");
    expect(gate).not.toContain("vv-evidence-candidate");
    expect(gate).toContain(
      "node .trusted/.github/scripts/assert-stage.mjs ${{ matrix.stage }}"
    );
    expect(gated).toEqual(stageOrder);
    expect(stepBlock(gate, "Checkout trusted gate script")).toContain(
      "ref: ${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha || github.sha }}"
    );

    const compatibility = jobBlock("compatibility");

    expect(compatibility).toContain("strategy:");
    expect(compatibility).toContain('node-version: "22.18.0"');
    expect(compatibility).toContain('node-version: "24.11.0"');
    expect(compatibility).toContain('node-version: "24"');
    expect(compatibility).toContain('node-version: "26"');
    expect(compatibility).toContain("node-version: ${{ matrix.node-version }}");
    expect(compatibility).toContain("run: pnpm test");

    const rationale = jobBlock("baseline-rationale");

    expect(rationale).toContain("github.event_name == 'pull_request'");
    expect(stepBlock(rationale, "Checkout trusted rationale script")).toContain(
      "ref: ${{ github.event.pull_request.base.sha }}"
    );
    expect(
      rationale.indexOf("- name: Remove candidate-controlled trusted paths")
    ).toBeLessThan(
      rationale.indexOf("- name: Checkout trusted rationale script")
    );

    const ci = fs.readFileSync(
      path.join(root, ".github", "workflows", "ci.yml"),
      "utf-8"
    );

    expect(ci).toContain("branches: [main]");
    expect(ci).toContain("pull_request:");
    expect(ci).toContain("merge_group:");
    expect(ci).toContain("workflow_dispatch:");
    expect(ci).toContain("uses: ./.github/workflows/reusable-ci.yml");
  });

  it("includes renamed-away guarded files in the baseline rationale diff", () => {
    const rationaleJob = jobBlock("baseline-rationale");
    const script = stepRun(
      rationaleJob,
      "Assert rationale for baseline or threshold changes"
    );

    expect(script).toContain("--no-renames");

    const directory = temporaryDirectory("cj-rationale-rename-");
    const repo = path.join(directory, "repo");
    const guarded = "packages/verification/src/vv/baselines/detection.json";

    writeFile(path.join(repo, guarded), "{}\n");
    writeFile(
      path.join(
        repo,
        ".trusted",
        ".github",
        "scripts",
        "assert-baseline-rationale.mjs"
      ),
      fs.readFileSync(
        path.join(root, ".github", "scripts", "assert-baseline-rationale.mjs"),
        "utf-8"
      )
    );

    const baseSha = commitAll(repo);

    fs.renameSync(
      path.join(repo, guarded),
      path.join(repo, "packages/verification/src/vv/baselines/renamed.json")
    );
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "rename guarded baseline"]);

    const runnerTemp = path.join(directory, "runner-temp");

    fs.mkdirSync(runnerTemp, { recursive: true });
    const env = { BASE_SHA: baseSha, RUNNER_TEMP: runnerTemp, PR_BODY: "" };
    const refused = runBash(script, { cwd: repo, env });

    expect(refused.status, refused.stderr).toBe(1);
    expect(refused.stderr).toContain("detection.json");

    const accepted = runBash(script, {
      cwd: repo,
      env: {
        ...env,
        PR_BODY:
          "### Baseline change\n\nThis rename intentionally moves the guarded baseline file without altering its values or thresholds.",
      },
    });

    expect(accepted.status, accepted.stderr).toBe(0);
  });

  it("binds candidate acceptance to the real CLI entry and rejects broken candidate config", async () => {
    // SAFETY: package.json is the repository manifest read for its scripts map.
    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, "package.json"), "utf-8")
    ) as { scripts?: Record<string, string> };
    const vvScript = manifest.scripts?.vv ?? "";

    expect(vvScript).toBe(
      "pnpm build && node packages/verification/dist/vv/cli.js all"
    );

    const candidate = jobBlock("vv-candidate");

    expect(candidate).not.toContain("pnpm run vv");
    expect(candidate).not.toMatch(/continue-on-error:\s*true/u);
    expect(candidate).not.toMatch(/\|\|\s*true/u);
    expect(candidate).not.toContain("packages/verification/src/vv/config.json");

    const directory = temporaryDirectory("cj-broken-config-");
    const configFile = path.join(
      directory,
      "packages",
      "verification",
      "src",
      "vv",
      "config.json"
    );

    writeFile(configFile, '{"strict":"yes"}\n');

    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runVvCli(
      ["all"],
      {
        stdout: { write: (chunk: string) => stdout.push(chunk) },
        stderr: { write: (chunk: string) => stderr.push(chunk) },
      },
      { cwd: directory }
    );

    expect(code).toBe(2);
    expect(stderr.join("")).toContain("strict must be a boolean");
    expect(fs.existsSync(path.join(directory, ".vv"))).toBe(false);

    writeFile(configFile, "{ not json");

    expect(() => loadConfig({ file: configFile, cwd: directory })).toThrow(
      "Cannot parse config"
    );
  });

  it("rejects incomplete candidate evidence in the clean verification job", () => {
    const verify = jobBlock("vv-candidate-verify");
    const script = stepRun(verify, "Verify candidate evidence chain");
    const directory = temporaryDirectory("cj-candidate-evidence-");

    writeFile(
      path.join(directory, ".github", "scripts", "assert-stage.mjs"),
      fs.readFileSync(
        path.join(root, ".github", "scripts", "assert-stage.mjs"),
        "utf-8"
      )
    );
    writeFile(
      path.join(
        directory,
        "packages",
        "verification",
        "src",
        "vv",
        "stage-order.json"
      ),
      fs.readFileSync(
        path.join(
          root,
          "packages",
          "verification",
          "src",
          "vv",
          "stage-order.json"
        ),
        "utf-8"
      )
    );

    const runId = "2026-01-05T00-00-00-000Z";

    writeEvidenceRun(directory, runId);

    const complete = runBash(script, { cwd: directory });

    expect(complete.status, complete.stderr).toBe(0);

    fs.rmSync(path.join(directory, ".vv", "reports", runId, "03-verify.json"));

    const incomplete = runBash(script, { cwd: directory });

    expect(incomplete.status).toBe(1);
    expect(incomplete.stderr).toContain("03-verify.json");
  });

  it("binds invocation and clean evidence checks to the event head commit", () => {
    const trusted = jobBlock("vv-trusted");
    const candidate = jobBlock("vv-candidate");
    const verify = jobBlock("vv-candidate-verify");
    const headRef =
      "${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha || github.sha }}";
    const steps: [string, string, string][] = [
      [trusted, "Verify single V&V evidence run", "trusted"],
      [candidate, "Verify single V&V evidence run", "candidate"],
      [verify, "Verify candidate evidence run freshness", "candidate-verify"],
    ];

    for (const [job, stepName, label] of steps) {
      const block = stepBlock(job, stepName);
      const script = stepRun(job, stepName);

      expect(block, `${label} EXPECTED_COMMIT source`).toContain(
        `EXPECTED_COMMIT: ${headRef}`
      );
      expect(script, `${label} --expected-commit`).toContain(
        '--expected-commit "$EXPECTED_COMMIT"'
      );
      expect(block, `${label} must not use only github.sha`).not.toContain(
        "EXPECTED_COMMIT: ${{ github.sha }}"
      );
    }

    expect(stepBlock(trusted, "Checkout")).toContain(`ref: ${headRef}`);
    expect(stepBlock(candidate, "Checkout candidate")).toContain(
      `ref: ${headRef}`
    );
  });
});
