import fs from "node:fs";
import path from "node:path";

import { readJson } from "../harness/files.js";

/**
 * API 兼容性检查：把 `src/index.js`（库）与 `src/cli.js`（CLI）的导出、
 * 类型与 arity 与基线对比。删除导出、类型变化、arity 变化都视为破坏性变更。
 */
export const apiCompatLane = {
  id: "check/api-compat",
  label: "API 兼容性检查",
  category: "check",
  async run(ctx) {
    const baselinePath = path.resolve(ctx.cwd, ctx.config.check.apiBaseline);
    const current = await captureApi();

    if (!fs.existsSync(baselinePath)) {
      return {
        status: "fail",
        summary: { baseline: ctx.config.check.apiBaseline, exists: false },
        findings: [
          {
            severity: "error",
            code: "api-baseline-missing",
            file: ctx.config.check.apiBaseline,
            message: "缺少 API 基线；请先生成 vv/api-baseline.json",
          },
        ],
      };
    }

    const baseline = readJson(baselinePath);
    const findings = compareSurfaces(baseline.surfaces ?? {}, current.surfaces);

    const errors = findings.filter(
      (entry) => entry.severity === "error"
    ).length;

    return {
      status: errors > 0 ? "fail" : "pass",
      summary: {
        baseline: ctx.config.check.apiBaseline,
        exists: true,
        surfaces: Object.keys(current.surfaces),
        exports: Object.values(current.surfaces).reduce(
          (sum, surface) => sum + Object.keys(surface).length,
          0
        ),
        breaking: errors,
        additions: findings.filter((entry) => entry.code === "api-addition")
          .length,
      },
      findings,
    };
  },
};

/** 生成当前 API 快照；供基线生成与兼容性检查共用。 */
export async function captureApi() {
  const library = await import("../../../src/index.js");
  const cli = await import("../../../src/cli.js");

  return {
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    surfaces: {
      library: describeModule(library),
      cli: describeModule(cli),
    },
  };
}

function describeModule(module) {
  const surface = {};

  for (const name of Object.keys(module).sort()) {
    const value = module[name];
    surface[name] = {
      type: typeof value,
      arity: typeof value === "function" ? value.length : null,
    };
  }

  return surface;
}

function compareSurfaces(baseline, current) {
  const findings = [];

  for (const [surfaceName, baselineSurface] of Object.entries(baseline)) {
    const currentSurface = current[surfaceName];

    if (!currentSurface) {
      findings.push({
        severity: "error",
        code: "api-surface-removed",
        message: `API surface 被删除: ${surfaceName}`,
      });
      continue;
    }

    for (const [name, expected] of Object.entries(baselineSurface)) {
      const actual = currentSurface[name];

      if (!actual) {
        findings.push({
          severity: "error",
          code: "api-export-removed",
          message: `${surfaceName}.${name} 被删除（破坏性变更）`,
          evidence: { surface: surfaceName, name },
        });
        continue;
      }

      if (actual.type !== expected.type) {
        findings.push({
          severity: "error",
          code: "api-type-changed",
          message: `${surfaceName}.${name} 类型从 ${expected.type} 变为 ${actual.type}`,
          evidence: { surface: surfaceName, name, expected, actual },
        });
        continue;
      }

      if (expected.arity != null && actual.arity !== expected.arity) {
        findings.push({
          severity: "error",
          code: "api-arity-changed",
          message: `${surfaceName}.${name} arity 从 ${expected.arity} 变为 ${actual.arity}`,
          evidence: { surface: surfaceName, name, expected, actual },
        });
      }
    }

    for (const name of Object.keys(currentSurface)) {
      if (baselineSurface[name]) {
        continue;
      }

      findings.push({
        severity: "info",
        code: "api-addition",
        message: `${surfaceName}.${name} 是新增导出（非破坏性）`,
        evidence: { surface: surfaceName, name },
      });
    }
  }

  for (const name of Object.keys(current)) {
    if (!baseline[name]) {
      findings.push({
        severity: "info",
        code: "api-surface-added",
        message: `新增 API surface: ${name}`,
      });
    }
  }

  return findings;
}
