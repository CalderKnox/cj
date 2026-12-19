import fs from "node:fs";
import path from "node:path";

import {
  isSchemaVersionSupported,
  SCHEMA_VERSION_REGISTRY,
} from "@cj/core/schema-versions.js";
import type { JsonSerializable } from "@cj/engine/hash.js";

import { readJson } from "../harness/files.js";
import { truncate } from "../harness/stable.js";
import { errorMessage } from "./shared.js";
import type { CheckContext, CheckLane, Finding } from "./shared.js";

type JsonRecord = Record<string, JsonSerializable>;

interface ApiEntry {
  type: string;
  arity: number | null;
}

type ApiSurface = Record<string, ApiEntry>;

type ApiSurfaces = Record<string, ApiSurface>;

interface ApiBaseline {
  schemaVersion: number;
  surfaces: ApiSurfaces;
}

const API_BASELINE_SCHEMA_VERSION =
  SCHEMA_VERSION_REGISTRY["vv.api-baseline"].current;
const REQUIRED_API_SURFACES = ["library", "cli"] as const;

/**
 * API 兼容性检查：把 `packages/cj/src/index.ts`（库）与 `packages/cj/src/cli.ts`（CLI）的导出、
 * 类型与 arity 与基线对比。删除导出、类型变化、arity 变化都视为破坏性变更。
 */
export const apiCompatLane = {
  id: "check/api-compat",
  label: "API 兼容性检查",
  category: "check",
  async run(ctx: CheckContext) {
    const baselinePath = path.resolve(ctx.cwd, ctx.config.check.apiBaseline);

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

    let rawBaseline: unknown;

    try {
      rawBaseline = readJson(baselinePath);
    } catch (error) {
      return invalidBaseline(
        ctx,
        `cannot parse baseline: ${errorMessage(error)}`
      );
    }

    const baseline = parseApiBaseline(rawBaseline);

    if (!baseline) {
      return invalidBaseline(
        ctx,
        "expected schemaVersion 1 with a valid library / cli surface"
      );
    }

    const current = await captureApi();
    const findings = [
      ...missingRequiredSurfaces(baseline.surfaces),
      ...compareSurfaces(baseline.surfaces, current.surfaces),
    ];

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
} satisfies CheckLane;

function invalidBaseline(ctx: CheckContext, detail: string) {
  return {
    status: "fail" as const,
    summary: {
      baseline: ctx.config.check.apiBaseline,
      exists: true,
      valid: false,
    },
    findings: [
      {
        severity: "error" as const,
        code: "api-baseline-invalid",
        file: ctx.config.check.apiBaseline,
        message: `API 基线 ${ctx.config.check.apiBaseline} 无效`,
        detail: truncate(detail, 500),
      },
    ],
  };
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSON baseline is parsed and validated before use
function parseApiBaseline(value: unknown) {
  if (
    !isRecord(value) ||
    !isSchemaVersionSupported("vv.api-baseline", value.schemaVersion) ||
    value.schemaVersion !== API_BASELINE_SCHEMA_VERSION
  ) {
    return null;
  }

  if (!isRecord(value.surfaces)) {
    return null;
  }

  const surfaceEntries: [string, ApiSurface][] = [];

  for (const [surfaceName, rawSurface] of Object.entries(value.surfaces)) {
    if (!isRecord(rawSurface)) {
      return null;
    }

    const entries: [string, ApiEntry][] = [];

    for (const [entryName, rawEntry] of Object.entries(rawSurface)) {
      if (!isRecord(rawEntry)) {
        return null;
      }

      const { type, arity } = rawEntry;

      if (typeof type !== "string" || type === "") {
        return null;
      }

      if (type === "function") {
        if (
          typeof arity !== "number" ||
          !Number.isFinite(arity) ||
          !Number.isInteger(arity) ||
          arity < 0
        ) {
          return null;
        }

        entries.push([entryName, { type, arity }]);
        continue;
      }

      if (arity !== null) {
        return null;
      }

      entries.push([entryName, { type, arity: null }]);
    }

    if (entries.length === 0) {
      return null;
    }

    surfaceEntries.push([surfaceName, Object.fromEntries(entries)]);
  }

  if (surfaceEntries.length === 0) {
    return null;
  }

  return {
    schemaVersion: API_BASELINE_SCHEMA_VERSION,
    surfaces: Object.fromEntries(surfaceEntries),
  } satisfies ApiBaseline;
}

function missingRequiredSurfaces(baseline: ApiSurfaces) {
  const findings: Finding[] = [];

  for (const surface of REQUIRED_API_SURFACES) {
    if (Object.hasOwn(baseline, surface)) {
      continue;
    }

    findings.push({
      severity: "error",
      code: "api-baseline-surface-missing",
      message: `API 基线缺少必需 surface: ${surface}`,
      evidence: { surface, required: [...REQUIRED_API_SURFACES] },
    });
  }

  return findings;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 生成当前 API 快照；供基线生成与兼容性检查共用。
 *
 * @returns 带 schema 版本、抓取时间与 library / cli surface 的快照。
 */
export async function captureApi() {
  const library = await import("cj");
  const cli = await import("cj/cli.js");

  return {
    schemaVersion: API_BASELINE_SCHEMA_VERSION,
    capturedAt: new Date().toISOString(),
    surfaces: {
      library: describeModule(library),
      cli: describeModule(cli),
    },
  };
}

function describeModule<Module extends object>(module: Module) {
  const surface: ApiSurface = {};

  for (const name of Object.keys(module).sort()) {
    const value: unknown = Reflect.get(module, name);
    surface[name] = {
      type: typeof value,
      arity: typeof value === "function" ? value.length : null,
    };
  }

  return surface;
}

function compareSurfaces(baseline: ApiSurfaces, current: ApiSurfaces) {
  const findings: Finding[] = [];

  for (const [surfaceName, baselineSurface] of Object.entries(baseline)) {
    const currentSurface = Object.hasOwn(current, surfaceName)
      ? current[surfaceName]
      : undefined;

    if (!currentSurface) {
      findings.push({
        severity: "error",
        code: "api-surface-removed",
        message: `API surface 被删除: ${surfaceName}`,
      });
      continue;
    }

    for (const [name, expected] of Object.entries(baselineSurface)) {
      const actual = Object.hasOwn(currentSurface, name)
        ? currentSurface[name]
        : undefined;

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
      if (Object.hasOwn(baselineSurface, name)) {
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
    if (Object.hasOwn(baseline, name)) {
      continue;
    }

    findings.push({
      severity: "info",
      code: "api-surface-added",
      message: `新增 API surface: ${name}`,
    });
  }

  return findings;
}
