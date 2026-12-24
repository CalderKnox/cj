import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createEvidenceWriter } from "./evidence.js";
import type { EvidenceManifest } from "./evidence.js";
import type { EnvironmentWorktree } from "./harness/environment.js";

const script = path.resolve(".github/scripts/assert-stage.mjs");
const binding = { configHash: "a".repeat(64), corpusHash: "b".repeat(64) };
const directories: string[] = [];

interface StartRunOptions {
  omitEnvironment?: boolean;
  omitDigestVersion?: boolean;
  digestVersion?: unknown;
}

function startRun(cwd: string, runId: string, options: StartRunOptions = {}) {
  const outDir = path.join(cwd, ".vv", "reports", runId);
  const writer = createEvidenceWriter({ outDir, ...binding });
  const worktree: EnvironmentWorktree = {
    available: true,
    digestVersion: "cj-worktree-v2",
    hash: "c".repeat(64),
    files: 1,
  };

  if (options.omitDigestVersion) {
    delete worktree.digestVersion;
  } else if ("digestVersion" in options) {
    Reflect.set(worktree, "digestVersion", options.digestVersion);
  }

  const manifest: EvidenceManifest = {
    ...binding,
    schemaVersion: 1,
    runId,
    command: "all",
    stages: ["detect", "test"],
    startedAt: "2026-01-01T00:00:00.000Z",
    writtenAt: "2026-01-01T00:00:00.000Z",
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

  if (options.omitEnvironment) {
    delete manifest.environment;
  }

  writer.writeManifest(manifest);
  const meta = { ...binding, schemaVersion: 1, toolVersion: null };
  writer.writeStage("detect", { stage: "detect", status: "pass", meta });

  return () =>
    writer.writeStage("test", { stage: "test", status: "pass", meta });
}

function assertTestStage(cwd: string) {
  return spawnSync(process.execPath, [script, "test"], {
    cwd,
    encoding: "utf8",
  });
}

describe("CI stage evidence selection", () => {
  afterEach(() => {
    for (const dir of directories.splice(0)) {
      fs.rmSync(dir, { force: true, recursive: true });
    }
  });

  it("never fills a gap in the latest run with an older passing stage", () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cj-stage-"));
    directories.push(cwd);
    const finishOlder = startRun(cwd, "2026-01-01T00-00-00-000Z");
    finishOlder();
    const finish = startRun(cwd, "2026-01-02T00-00-00-000Z");

    const incomplete = assertTestStage(cwd);

    expect(incomplete.status, incomplete.stdout).toBe(1);
    expect(incomplete.stderr).toContain("02-test.json");

    finish();
    const complete = assertTestStage(cwd);

    expect(complete.status, complete.stderr).toBe(0);
    expect(complete.stdout).toContain("evidence=2026-01-02T00-00-00-000Z");
  });

  it("rejects manifests without the current worktree digest version", () => {
    const variants: StartRunOptions[] = [
      { omitEnvironment: true },
      { omitDigestVersion: true },
      { digestVersion: null },
      { digestVersion: 1 },
      { digestVersion: "" },
      { digestVersion: "cj-worktree-v1" },
    ];

    for (const variant of variants) {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cj-stage-version-"));
      directories.push(cwd);
      const finish = startRun(cwd, "2026-01-03T00-00-00-000Z", variant);

      finish();

      const result = assertTestStage(cwd);

      expect(result.status, JSON.stringify(variant)).toBe(1);
      expect(result.stderr, JSON.stringify(variant)).toContain(
        "worktree digest version"
      );
    }
  });

  it("rejects missing manifests and missing upstream artifacts", () => {
    const missingManifestCwd = fs.mkdtempSync(
      path.join(os.tmpdir(), "cj-stage-manifest-")
    );
    directories.push(missingManifestCwd);
    fs.mkdirSync(
      path.join(
        missingManifestCwd,
        ".vv",
        "reports",
        "2026-01-03T00-00-00-000Z"
      ),
      { recursive: true }
    );

    const missingManifest = assertTestStage(missingManifestCwd);

    expect(missingManifest.status, missingManifest.stdout).toBe(1);
    expect(missingManifest.stderr).toContain("Missing V&V manifest");

    const missingUpstreamCwd = fs.mkdtempSync(
      path.join(os.tmpdir(), "cj-stage-upstream-")
    );
    directories.push(missingUpstreamCwd);
    const finish = startRun(missingUpstreamCwd, "2026-01-04T00-00-00-000Z");
    fs.rmSync(
      path.join(
        missingUpstreamCwd,
        ".vv",
        "reports",
        "2026-01-04T00-00-00-000Z",
        "01-detect.json"
      )
    );

    const missingUpstream = assertTestStage(missingUpstreamCwd);

    expect(missingUpstream.status, missingUpstream.stdout).toBe(1);
    expect(missingUpstream.stderr).toContain("01-detect.json");

    finish();
  });
});
