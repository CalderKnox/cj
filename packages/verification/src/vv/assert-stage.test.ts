import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createEvidenceWriter } from "./evidence.js";

const script = path.resolve(".github/scripts/assert-stage.mjs");
const binding = { configHash: "a".repeat(64), corpusHash: "b".repeat(64) };
const directories: string[] = [];

function startRun(cwd: string, runId: string) {
  const outDir = path.join(cwd, ".vv", "reports", runId);
  const writer = createEvidenceWriter({ outDir, ...binding });
  writer.writeManifest({ ...binding, runId, stages: ["detect", "test"] });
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
});
