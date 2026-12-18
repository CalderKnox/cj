import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadConfig } from "./vv/config.js";

const root = process.cwd();
const workflowPath = path.join(root, ".github", "workflows", "reusable-ci.yml");
const workflow = fs.readFileSync(workflowPath, "utf-8");
// SAFETY: stage-order.json is the repository's canonical six-stage contract.
const stageOrder = (
  JSON.parse(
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
  ) as { order: string[] }
).order;
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { force: true, recursive: true });
  }
});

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

describe("CI dual-validator V&V workflow contract", () => {
  it("defines independent trusted and candidate V&V jobs with separate evidence artifacts", () => {
    const trusted = jobBlock("vv-trusted");
    const candidate = jobBlock("vv-candidate");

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
  });

  it("overlays the base validator on PR and merge_group and fails explicitly when missing", () => {
    const trusted = jobBlock("vv-trusted");
    const condition =
      "github.event_name == 'pull_request' || github.event_name == 'merge_group'";

    expect(stepBlock(trusted, "Checkout trusted V&V harness")).toContain(
      condition
    );
    expect(stepBlock(trusted, "Use trusted V&V harness")).toContain(condition);
    expect(trusted).toContain("path: .trusted");

    const script = stepRun(trusted, "Use trusted V&V harness");

    expect(script).toContain(
      "if [ ! -d .trusted/packages/verification/src/vv ]; then"
    );
    expect(script).not.toMatch(/\b(?:bootstrap|else)\b/iu);
    expect(script).not.toContain("keeping the PR harness");

    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "cj-trusted-harness-")
    );

    temporaryDirectories.push(directory);

    const missingValidator = spawnSync("/bin/bash", ["-c", script], {
      cwd: directory,
      encoding: "utf8",
    });

    expect(missingValidator.status).toBe(1);
    expect(missingValidator.stderr).toContain(
      "Trusted V&V validator is missing"
    );

    fs.mkdirSync(
      path.join(directory, ".trusted", "packages", "verification", "src", "vv"),
      { recursive: true }
    );

    const missingScripts = spawnSync("/bin/bash", ["-c", script], {
      cwd: directory,
      encoding: "utf8",
    });

    expect(missingScripts.status).toBe(1);
    expect(missingScripts.stderr).toContain("Trusted CI scripts are missing");
  });

  it("runs the candidate validator from an unmodified checkout on PR and merge_group", () => {
    const candidate = jobBlock("vv-candidate");

    expect(candidate).toMatch(
      /^\s{4}if:\s*\$\{\{\s*github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group'\s*\}\}$/mu
    );
    expect(candidate).not.toMatch(/path:\s*\.trusted\s*$/mu);
    expect(candidate).not.toMatch(/\brsync\b/u);
    expect(candidate).not.toContain("packages/verification/src/vv/");
    expect(candidate).toContain("name: vv-evidence-candidate");

    const runIndex = candidate.indexOf("run: pnpm run vv");
    const verifyIndex = candidate.indexOf(
      ".trusted-verifier/.github/scripts/assert-stage.mjs"
    );

    expect(runIndex).toBeGreaterThan(-1);
    expect(verifyIndex).toBeGreaterThan(runIndex);

    const loop = candidate.match(/for stage in ([^;]+); do/u);

    expect(loop?.[1]?.split(/\s+/u)).toEqual(stageOrder);
  });

  it("requires both paths on PR and merge_group while other events run full V&V once", () => {
    const trusted = jobBlock("vv-trusted");
    const candidate = jobBlock("vv-candidate");
    const gate = jobBlock("gate");

    expect(trusted).not.toMatch(/^\s{4}if:/mu);
    expect(candidate).toMatch(/^\s{4}if:/mu);
    expect(gate).toContain("needs: [vv-trusted, vv-candidate]");
    expect(gate).toContain("always()");
    expect(gate).toContain("needs.vv-trusted.result == 'success'");
    expect(gate).toContain("needs.vv-candidate.result == 'success'");
    expect(gate).toContain("github.event_name != 'pull_request'");
    expect(gate).toContain("github.event_name != 'merge_group'");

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
    expect(jobBlock("baseline-rationale")).toContain(
      "github.event_name == 'pull_request'"
    );
  });

  it("binds candidate acceptance to the real CLI entry and candidate config", () => {
    // SAFETY: package.json is the repository manifest read for its scripts map.
    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, "package.json"), "utf-8")
    ) as { scripts?: Record<string, string> };
    const vvScript = manifest.scripts?.vv ?? "";

    expect(vvScript).toContain(
      "pnpm build && node packages/verification/dist/vv/cli.js all"
    );

    const candidate = jobBlock("vv-candidate");

    expect(runVvLines(candidate)).toHaveLength(1);
    expect(candidate).not.toMatch(/continue-on-error:\s*true/u);
    expect(candidate).not.toMatch(/\|\|\s*true/u);
    expect(candidate).not.toContain("packages/verification/src/vv/config.json");
  });

  it("rejects a broken candidate config before V&V can pass", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-config-"));
    temporaryDirectories.push(directory);
    const file = path.join(directory, "config.json");

    fs.writeFileSync(file, '{"strict":"yes"}\n');
    expect(() => loadConfig({ file, cwd: directory })).toThrow(
      "strict must be a boolean"
    );

    fs.writeFileSync(file, "{ not json");
    expect(() => loadConfig({ file, cwd: directory })).toThrow(
      "Cannot parse config"
    );
  });
});
