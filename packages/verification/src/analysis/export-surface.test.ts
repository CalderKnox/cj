import fs from "node:fs";

import { analyzeProgram } from "@cj/analysis";
import * as restore from "@cj/restore";
import * as library from "cj";
import { describe, expect, it } from "vitest";

/** `analyze-golden.json` 中单条用例的形状。 */
interface GoldenEntry {
  readonly code: string;
  readonly analyses: readonly string[];
  readonly report: unknown;
}

/** 判定一个 JSON 值是否为 golden 用例。 */
function isGoldenEntry(value: unknown): value is GoldenEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    "code" in value &&
    typeof value.code === "string" &&
    "analyses" in value &&
    Array.isArray(value.analyses) &&
    value.analyses.every((entry) => typeof entry === "string") &&
    "report" in value
  );
}

const LIBRARY_EXPORTS = [
  "INSIGHT_SCHEMA_VERSION",
  "analyzeProgram",
  "buildPlugins",
  "cleanBundle",
  "cleanBundleAsync",
  "deobfuscate",
  "deobfuscateAsync",
  "investigate",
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

const parsedGolden: unknown = JSON.parse(
  fs.readFileSync(
    new URL("fixtures/analyze-golden.json", import.meta.url),
    "utf8"
  )
);

if (!Array.isArray(parsedGolden) || !parsedGolden.every(isGoldenEntry)) {
  throw new Error("analyze-golden.json has an unexpected shape");
}

const golden: GoldenEntry[] = parsedGolden;

describe("public surface", () => {
  it("keeps the library export list", () => {
    expect(Object.keys(library).sort()).toEqual(LIBRARY_EXPORTS);
  });

  it("exposes investigate and its report schema version from the package root", () => {
    const result = library.investigate("function f() { return 1; }", {
      cpg: false,
    });

    expect(result.engine).toBe("cj-insight");
    expect(result.schemaVersion).toBe(library.INSIGHT_SCHEMA_VERSION);
    expect(library.INSIGHT_SCHEMA_VERSION).toBe(1);
  });

  it("validates investigate entry options before analysis", () => {
    // SAFETY: the value is deliberately outside InvestigateOptions to exercise
    // the runtime shape check.
    const notAnObject = "not-an-object" as never;
    // SAFETY: `insight` is deliberately an array (not a tuning object) to
    // exercise the runtime shape check.
    const malformedInsight = [] as never;

    expect(() =>
      library.investigate("function f() { return 1; }", notAnObject)
    ).toThrow(TypeError);
    expect(() =>
      library.investigate("function f() { return 1; }", {
        insight: { maxConstraints: 0 },
      })
    ).toThrow(/positive integer/);
    expect(() =>
      library.investigate("function f() { return 1; }", {
        insight: { maxProbes: 1.5 },
      })
    ).toThrow(/positive integer/);
    expect(() =>
      library.investigate("function f() { return 1; }", {
        insight: malformedInsight,
      })
    ).toThrow(/must be an object/);
  });

  it("keeps the restore export list", () => {
    expect(Object.keys(restore).sort()).toEqual(RESTORE_EXPORTS);
  });

  it("records analyzeProgram in the API baseline", () => {
    const api = JSON.parse(
      fs.readFileSync(
        new URL("../vv/baselines/api.json", import.meta.url),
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
  it.each(golden.map((entry) => [entry.code, entry] as const))(
    "keeps the report for %s",
    (_code: string, entry: GoldenEntry) => {
      const report = JSON.parse(
        JSON.stringify(analyzeProgram(entry.code, { analyses: entry.analyses }))
      );

      expect(report).toEqual(entry.report);
    }
  );
});
