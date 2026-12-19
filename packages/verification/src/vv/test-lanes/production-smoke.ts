import type { LaneFinding } from "../lanes.js";

/**
 * Near-production smoke coverage hooks (P1-D).
 *
 * Verification keeps the final end-to-end integration suites; these hooks pin
 * the package-root export surfaces plus a real CLI subprocess smoke without
 * duplicating the integration assertions. Tests import the real packages and
 * feed their namespace here; missing exports fail closed.
 */

/** 需要稳定导出的生产包根表面。 */
export interface ProductionSmokeSurface {
  readonly name: string;
  readonly moduleSpecifier: string;
  readonly requiredExports: readonly string[];
  readonly rationale: string;
}

export const PRODUCTION_SMOKE_SURFACES: readonly ProductionSmokeSurface[] = [
  {
    name: "engine",
    moduleSpecifier: "@cj/engine",
    requiredExports: [
      "createClosedRuntime",
      "replayProgram",
      "verifyEquivalence",
      "hashJson",
      "sha256",
      "stableStringify",
      "createQuickJSSandbox",
    ],
    rationale:
      "closed runtime and equivalence evidence are production trust anchors",
  },
  {
    name: "analysis",
    moduleSpecifier: "@cj/analysis",
    requiredExports: [
      "analyzeProgram",
      "runAnalysis",
      "validateAnalysisLayers",
      "ANALYSIS_IDS",
      "ANALYSIS_LAYERS",
      "DEFAULT_BUDGETS",
      "sortFindings",
    ],
    rationale: "analysis root barrel feeds restore decisions and investigate",
  },
  {
    name: "restore",
    moduleSpecifier: "@cj/restore",
    requiredExports: [
      "restoreProgram",
      "rebuildBundle",
      "cleanBundle",
      "cleanBundleAsync",
      "analyzeProgram",
      "buildContract",
      "checkContract",
      "verifyEquivalence",
      "createClosedRuntime",
    ],
    rationale: "restore orchestration and fail-closed audit entry points",
  },
  {
    name: "cj",
    moduleSpecifier: "cj",
    requiredExports: [
      "deobfuscate",
      "deobfuscateAsync",
      "analyzeProgram",
      "investigate",
      "INSIGHT_SCHEMA_VERSION",
      "restoreProgram",
      "rebuildBundle",
      "cleanBundle",
      "cleanBundleAsync",
    ],
    rationale: "published library barrel consumed by external callers",
  },
];

/** 真实 CLI smoke 规格：调用构建产物入口而不是 mocked 模块。 */
export const REAL_CLI_SMOKE = {
  script: "packages/cj/dist/cli.js",
  helpArgs: ["--help"],
  versionArgs: ["--version"],
  deobfuscateArgs: (inputFile: string) => [inputFile, "--deobfuscate"],
  expectedHelp: "Usage: cj",
} as const;

/** 检查一个包根 namespace 是否包含约定的导出符号。 */
export function evaluateExportSurface(
  surface: ProductionSmokeSurface,
  // oxlint-disable-next-line anti-slop/no-object-parameters -- module namespaces are dynamic objects whose own exports are inspected
  namespace: object
) {
  const findings: LaneFinding[] = [];

  for (const name of surface.requiredExports) {
    const value = Object.hasOwn(namespace, name)
      ? Reflect.get(namespace, name)
      : undefined;

    if (value === undefined) {
      findings.push({
        severity: "error",
        code: "production-export-missing",
        file: surface.moduleSpecifier,
        message: `missing production export ${surface.moduleSpecifier}.${name}`,
        evidence: { package: surface.name, rationale: surface.rationale },
      });
    }
  }

  return findings;
}

/** 按名称取 smoke surface；未知名称返回 null。 */
export function getProductionSmokeSurface(name: string) {
  return PRODUCTION_SMOKE_SURFACES.find((entry) => entry.name === name) ?? null;
}
