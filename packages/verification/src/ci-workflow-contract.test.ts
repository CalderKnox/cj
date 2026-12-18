import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runVvCli } from "./vv/cli.js";
import { loadConfig } from "./vv/config.js";
import { createEvidenceWriter } from "./vv/evidence.js";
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

function runVvLines(job: string) {
  return job
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line === "run: pnpm run vv" || line === "run: pnpm vv");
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
      ...options.env,
    },
  });
}

function git(cwd: string, args: string[]) {
  // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function writeFile(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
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

  writer.writeManifest({ ...binding, runId, stages: [...stages] });

  const meta = { ...binding, schemaVersion: 1, toolVersion: null };

  for (const stage of stages) {
    const artifact =
      stage === "accept"
        ? { stage, status: "pass", verdict: "ACCEPTED", meta }
        : { stage, status: "pass", meta };

    writer.writeStage(stage, artifact);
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
      expect(runVvLines(job)).toHaveLength(1);
      expect(job).not.toMatch(/continue-on-error:\s*true/u);
      expect(job).not.toMatch(/\|\|\s*true/u);
    }

    expect(verify).toContain("needs: vv-candidate");
    expect(verify).toContain("name: vv-evidence-candidate");
    expect(verify).not.toContain("Checkout candidate");
    expect(verify).not.toContain("pnpm run vv");
    expect(verify).not.toContain("pnpm build");
  });

  it("trusted path uses the base setup action and overlays trusted harness after setup", () => {
    const trusted = jobBlock("vv-trusted");
    const indexes = stepOrder(trusted, [
      "Checkout",
      "Remove candidate-controlled trusted paths",
      "Checkout trusted V&V harness",
      "Verify trusted harness layout",
      "Setup environment (trusted base action)",
      "Use trusted V&V harness",
      "Verify action pins",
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
  });

  it("overlays trusted validator, scripts, actions, build configs and package scripts", () => {
    const trusted = jobBlock("vv-trusted");
    const script = stepRun(trusted, "Use trusted V&V harness");

    expect(script).toContain(
      'if [ "$(git -C .trusted rev-parse HEAD)" != "$TRUSTED_SHA" ]'
    );
    expect(script).toContain("git -C .trusted status --porcelain");
    expect(script).toContain(
      "if [ ! -d .trusted/packages/verification/src/vv ]"
    );
    expect(script).toContain(
      "rsync -a --delete .trusted/.github/scripts/ .github/scripts/"
    );
    expect(script).not.toMatch(/\b(?:bootstrap|else)\b/iu);
    expect(script).not.toContain("keeping the PR harness");

    const directory = temporaryDirectory("cj-trusted-overlay-");
    const base = {
      ".github/actions/setup-environment/action.yml": "name: trusted-action\n",
      ".github/scripts/assert-stage.mjs": "// trusted script\n",
      ".github/scripts/trusted-only.mjs": "// trusted only\n",
      "oxfmt.config.ts": "// trusted oxfmt\n",
      "oxlint.config.ts": "// trusted oxlint\n",
      "package.json": '{"name":"trusted","scripts":{"vv":"trusted"}}\n',
      "packages/core/tsconfig.json": '{"trusted":true}\n',
      "packages/verification/src/vv/trusted.ts": "// trusted validator\n",
      "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
      "scripts/clean-cj-dist.mjs": "// trusted build\n",
      "tsconfig.base.json": '{"trusted":true}\n',
      "tsconfig.json": '{"trusted":true}\n',
      "vitest.config.ts": "// trusted vitest\n",
    };
    const trustedRoot = path.join(directory, ".trusted");

    for (const [relative, content] of Object.entries(base)) {
      writeFile(path.join(trustedRoot, relative), content);
    }

    git(trustedRoot, ["init", "-q"]);
    git(trustedRoot, ["config", "user.email", "ci@example.invalid"]);
    git(trustedRoot, ["config", "user.name", "CI"]);
    git(trustedRoot, ["add", "-A"]);
    git(trustedRoot, ["commit", "-q", "-m", "base"]);
    const baseSha = git(trustedRoot, ["rev-parse", "HEAD"]).trim();

    const candidateFiles = {
      ".github/actions/candidate/action.yml": "name: candidate\n",
      ".github/actions/setup-environment/action.yml": "name: candidate\n",
      ".github/scripts/assert-stage.mjs": "// candidate script\n",
      ".github/scripts/candidate-only.mjs": "// candidate only\n",
      ".npmrc": "script-shell=/bin/true\n",
      ".pnpmfile.cjs": "throw new Error('candidate');\n",
      "oxfmt.config.ts": "// candidate oxfmt\n",
      "oxlint.config.ts": "// candidate oxlint\n",
      "package.json": '{"name":"candidate","scripts":{"vv":"true"}}\n',
      "packages/core/tsconfig.json": '{"candidate":true}\n',
      "packages/verification/src/vv/candidate.ts": "// candidate\n",
      "packages/verification/src/vv/trusted.ts": "// candidate override\n",
      "pnpm-workspace.yaml": "packages: []\n",
      "scripts/candidate-only.mjs": "// candidate build\n",
      "scripts/clean-cj-dist.mjs": "// candidate build override\n",
      "tsconfig.base.json": '{"candidate":true}\n',
      "tsconfig.json": '{"candidate":true}\n',
      "vitest.config.ts": "// candidate vitest\n",
    };

    for (const [relative, content] of Object.entries(candidateFiles)) {
      writeFile(path.join(directory, relative), content);
    }

    const result = runBash(script, {
      cwd: directory,
      env: { TRUSTED_SHA: baseSha },
    });

    expect(result.status, result.stderr).toBe(0);
    expect(
      fs.readFileSync(
        path.join(directory, "packages/verification/src/vv/trusted.ts"),
        "utf-8"
      )
    ).toBe("// trusted validator\n");
    expect(
      fs.existsSync(
        path.join(directory, "packages/verification/src/vv/candidate.ts")
      )
    ).toBe(false);
    expect(
      fs.readFileSync(
        path.join(directory, ".github/scripts/assert-stage.mjs"),
        "utf-8"
      )
    ).toBe("// trusted script\n");
    expect(
      fs.existsSync(path.join(directory, ".github/scripts/candidate-only.mjs"))
    ).toBe(false);
    expect(
      fs.readFileSync(
        path.join(directory, ".github/actions/setup-environment/action.yml"),
        "utf-8"
      )
    ).toBe("name: trusted-action\n");
    expect(
      fs.existsSync(
        path.join(directory, ".github/actions/candidate/action.yml")
      )
    ).toBe(false);
    expect(
      fs.readFileSync(
        path.join(directory, "scripts/clean-cj-dist.mjs"),
        "utf-8"
      )
    ).toBe("// trusted build\n");
    expect(
      fs.existsSync(path.join(directory, "scripts/candidate-only.mjs"))
    ).toBe(false);
    expect(fs.readFileSync(path.join(directory, "package.json"), "utf-8")).toBe(
      '{"name":"trusted","scripts":{"vv":"trusted"}}\n'
    );
    expect(
      fs.readFileSync(
        path.join(directory, "packages/core/tsconfig.json"),
        "utf-8"
      )
    ).toBe('{"trusted":true}\n');
    expect(
      fs.readFileSync(path.join(directory, "vitest.config.ts"), "utf-8")
    ).toBe("// trusted vitest\n");
    expect(fs.existsSync(path.join(directory, ".npmrc"))).toBe(false);
    expect(fs.existsSync(path.join(directory, ".pnpmfile.cjs"))).toBe(false);

    writeFile(path.join(trustedRoot, "modified.txt"), "tampered\n");
    const tampered = runBash(script, {
      cwd: directory,
      env: { TRUSTED_SHA: baseSha },
    });

    expect(tampered.status).toBe(1);
    expect(tampered.stderr).toContain("modified during setup");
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
    git(trustedRoot, ["init", "-q"]);
    git(trustedRoot, ["config", "user.email", "ci@example.invalid"]);
    git(trustedRoot, ["config", "user.name", "CI"]);
    git(trustedRoot, ["add", "-A"]);
    git(trustedRoot, ["commit", "-q", "-m", "base"]);
    const baseSha = git(trustedRoot, ["rev-parse", "HEAD"]).trim();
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
    git(trustedRoot, ["add", "-A"]);
    git(trustedRoot, ["commit", "-q", "-m", "missing scripts"]);
    const nextSha = git(trustedRoot, ["rev-parse", "HEAD"]).trim();
    const missingScripts = runBash(script, {
      cwd: directory,
      env: { TRUSTED_SHA: nextSha },
    });

    expect(missingScripts.status).toBe(1);
    expect(missingScripts.stderr).toContain("Trusted CI scripts are missing");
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
    fs.mkdirSync(path.join(directory, ".trusted-real"));

    const result = runBash(script, { cwd: directory });

    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(path.join(directory, ".trusted"))).toBe(false);
    expect(fs.existsSync(path.join(directory, ".trusted-verifier"))).toBe(
      false
    );
    expect(fs.readFileSync(sentinel, "utf-8")).toBe("keep\n");
  });

  it("candidate path runs unmodified candidate V&V and verifies evidence on a clean runner", () => {
    const candidate = jobBlock("vv-candidate");
    const verify = jobBlock("vv-candidate-verify");
    const candidateLines = candidate.split("\n");

    expect(candidateLines).toContain(`    if: \${{ ${PR_CONDITION} }}`);
    expect(candidate).not.toMatch(/path:\s*\.trusted\s*$/mu);
    expect(candidate).not.toMatch(/\brsync\b/u);
    expect(candidate).not.toContain("packages/verification/src/vv/");
    expect(candidate).not.toContain(".trusted-verifier");
    expect(candidate).toContain("name: vv-evidence-candidate");

    const runIndex = candidate.indexOf("run: pnpm run vv");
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

  it("clears stale evidence and rejects pre-existing or multiple run directories", () => {
    const trusted = jobBlock("vv-trusted");
    const candidate = jobBlock("vv-candidate");
    const clearScript = stepRun(trusted, "Clear stale V&V evidence");
    const checkScript = stepRun(trusted, "Verify single V&V evidence run");

    expect(stepRun(candidate, "Clear stale V&V evidence")).toBe(clearScript);
    expect(stepRun(candidate, "Verify single V&V evidence run")).toBe(
      checkScript
    );

    const directory = temporaryDirectory("cj-stale-evidence-");
    const fakeRun = path.join(
      directory,
      ".vv",
      "reports",
      "2099-01-01T00-00-00-000Z"
    );

    writeFile(path.join(fakeRun, "06-accept.json"), "{}\n");
    const cleared = runBash(clearScript, { cwd: directory });

    expect(cleared.status, cleared.stderr).toBe(0);
    expect(fs.existsSync(path.join(directory, ".vv"))).toBe(false);

    const missing = runBash(checkScript, { cwd: directory });

    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("Missing V&V evidence directory");

    const realRun = path.join(
      directory,
      ".vv",
      "reports",
      "2026-01-01T00-00-00-000Z"
    );

    writeFile(path.join(realRun, "06-accept.json"), "{}\n");
    expect(runBash(checkScript, { cwd: directory }).status).toBe(0);

    writeFile(path.join(fakeRun, "06-accept.json"), "{}\n");
    const multiple = runBash(checkScript, { cwd: directory });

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

    const compatibility = jobBlock("compatibility");

    expect(compatibility).toContain("node-version: 22.18.0");
    expect(compatibility).toContain("run: pnpm test");

    const rationale = jobBlock("baseline-rationale");

    expect(rationale).toContain("github.event_name == 'pull_request'");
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

    expect(runVvLines(candidate)).toHaveLength(1);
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
});
