import fs from "node:fs";

import { describe, expect, it } from "vitest";

import * as library from "../../../src/index.js";
import { analyzeProgram } from "../../../src/restore/analysis/index.js";
import * as restore from "../../../src/restore/index.js";

const LIBRARY_EXPORTS = [
  "analyzeProgram",
  "buildPlugins",
  "cleanBundle",
  "cleanBundleAsync",
  "deobfuscate",
  "deobfuscateAsync",
  "mergeDeclarationAndAssignment",
  "rebuildBundle",
  "restoreProgram",
].sort();

const RESTORE_EXPORTS = [
  "ANALYSIS_IDS",
  "ANALYSIS_LAYERS",
  "DEFAULT_BUDGETS",
  "DEFAULT_SEAL",
  "EFFECT_CATEGORIES",
  "analyzeProgram",
  "buildContract",
  "checkContract",
  "classifyExpression",
  "classifyExpressionEffects",
  "classifyStatement",
  "cleanBundle",
  "cleanBundleAsync",
  "createClosedRuntime",
  "fingerprintResult",
  "isPureExpression",
  "rebuildBundle",
  "replayProgram",
  "restoreProgram",
  "validateAnalysisLayers",
  "verifyEquivalence",
].sort();

const golden = JSON.parse(
  fs.readFileSync(
    new URL("fixtures/analyze-golden.json", import.meta.url),
    "utf8"
  )
);

describe("public surface", () => {
  it("keeps the library export list", () => {
    expect(Object.keys(library).sort()).toEqual(LIBRARY_EXPORTS);
  });

  it("keeps the restore export list", () => {
    expect(Object.keys(restore).sort()).toEqual(RESTORE_EXPORTS);
  });

  it("records analyzeProgram in the API baseline", () => {
    const api = JSON.parse(
      fs.readFileSync(
        new URL("../../vv/baselines/api.json", import.meta.url),
        "utf8"
      )
    );

    expect(api.surfaces.library.analyzeProgram).toEqual({
      type: "function",
      arity: 1,
    });
  });
});

describe("analyzeProgram golden", () => {
  it.each(golden.map((entry) => [entry.code, entry]))(
    "keeps the report for %s",
    (_code, entry) => {
      const report = JSON.parse(
        JSON.stringify(analyzeProgram(entry.code, { analyses: entry.analyses }))
      );

      expect(report).toEqual(entry.report);
    }
  );
});
