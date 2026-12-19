import path from "node:path";

import * as analysis from "@cj/analysis";
import * as engine from "@cj/engine";
import * as restore from "@cj/restore";
import * as library from "cj";
import { describe, expect, it } from "vitest";

import {
  evaluateCleanupEvidence,
  withTempWorkspace,
} from "./harness/cleanup.js";
import { runNodeScriptSmoke } from "./harness/process-smoke.js";
import {
  evaluateExportSurface,
  getProductionSmokeSurface,
  PRODUCTION_SMOKE_SURFACES,
  REAL_CLI_SMOKE,
} from "./test-lanes/production-smoke.js";

describe("near-production package smoke coverage", () => {
  it("keeps engine, analysis, restore and cj package-root exports intact", () => {
    const namespaces = [
      ["engine", engine],
      ["analysis", analysis],
      ["restore", restore],
      ["cj", library],
    ] as const;

    expect(PRODUCTION_SMOKE_SURFACES).toHaveLength(namespaces.length);

    for (const [name, namespace] of namespaces) {
      const surface = getProductionSmokeSurface(name);

      if (!surface) {
        throw new Error(`production smoke surface missing: ${name}`);
      }

      expect(evaluateExportSurface(surface, namespace), name).toEqual([]);
    }

    const surface = getProductionSmokeSurface("cj");

    if (!surface) {
      throw new Error("cj smoke surface missing");
    }

    const missing = evaluateExportSurface(surface, {});

    expect(missing).toHaveLength(surface.requiredExports.length);
    expect(missing[0]).toEqual(
      expect.objectContaining({
        code: "production-export-missing",
        file: "cj",
      })
    );
  });

  it("runs real engine, analysis and restore entry points", async () => {
    const replay = await engine.replayProgram(
      "(function () { return 1 + 1; })();",
      { replays: 1 }
    );

    expect(replay.stable).toBe(true);
    expect(replay.fingerprints).toHaveLength(1);
    expect(replay.truncated).toBe(false);

    const report = analysis.analyzeProgram(
      "(function () { var a = 1; return a + 1; })();"
    );

    expect(report.engine).toBe("cj-analysis");
    expect(report.schemaVersion).toBe(1);
    expect(report.functions.length).toBeGreaterThan(0);

    const rebuilt = restore.rebuildBundle("var a = 0x10; console.log(a);");

    expect(rebuilt.code).toBeTypeOf("string");
    expect(rebuilt.audit.status).toBeTypeOf("string");

    const restoredReport = restore.analyzeProgram(
      "(function () { return 0x10; })();",
      { analyses: ["dataflow"] }
    );

    expect(restoredReport.engine).toBe("cj-analysis");
  });

  it("runs the published cj library surface", () => {
    const deobfuscated = library.deobfuscate(
      "(function () { return 0x20; })();"
    );

    expect(deobfuscated).toContain("32");
    expect(library.INSIGHT_SCHEMA_VERSION).toBe(1);

    const insight = library.investigate("function f() { return 1; }", {
      cpg: false,
    });

    expect(insight.engine).toBe("cj-insight");
    expect(insight.schemaVersion).toBe(library.INSIGHT_SCHEMA_VERSION);
  });

  it("runs the real cj CLI subprocess and fails closed when missing", async () => {
    const root = process.cwd();
    const result = await withTempWorkspace(
      { prefix: "cj-p1d-cli-" },
      async (workspace) => {
        const input = workspace.path("input.js");

        const help = runNodeScriptSmoke(
          REAL_CLI_SMOKE.script,
          REAL_CLI_SMOKE.helpArgs,
          { cwd: root }
        );

        expect(help.ok, help.error ?? "").toBe(true);
        expect(help.stdout).toContain(REAL_CLI_SMOKE.expectedHelp);

        const version = runNodeScriptSmoke(
          REAL_CLI_SMOKE.script,
          REAL_CLI_SMOKE.versionArgs,
          { cwd: root }
        );

        expect(version.ok, version.error ?? "").toBe(true);
        expect(version.stdout.trim().length).toBeGreaterThan(0);

        const { writeFileSync } = await import("node:fs");

        writeFileSync(input, "var a = 0x10;\n", "utf-8");

        const deobfuscate = runNodeScriptSmoke(
          REAL_CLI_SMOKE.script,
          REAL_CLI_SMOKE.deobfuscateArgs(input),
          { cwd: root }
        );

        expect(deobfuscate.ok, deobfuscate.error ?? "").toBe(true);
        expect(deobfuscate.stdout).toContain("16");
        expect(deobfuscate.stderr).toBe("");
        expect(deobfuscate.durationMs).toBeGreaterThanOrEqual(0);

        const missing = runNodeScriptSmoke(
          path.join("packages", "cj", "dist", "missing-cli.js"),
          REAL_CLI_SMOKE.helpArgs,
          { cwd: root }
        );

        expect(missing.ok).toBe(false);
        expect(missing.error).toContain("not found");

        return { deobfuscate, missing };
      }
    );

    expect(evaluateCleanupEvidence(result.cleanup)).toEqual([]);
    expect(result.cleanup.ok).toBe(true);
    expect(result.value.deobfuscate.ok).toBe(true);
    expect(result.value.missing.ok).toBe(false);
  });
});
