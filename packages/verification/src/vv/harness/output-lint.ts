import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  OUTPUT_LINT_ARGS,
  OUTPUT_LINT_RESIDUE_RULES,
  assertReadOnlyArgs,
  classifyDiagnostics,
  isValidLintReport,
  normalizeResidueLimit,
  outputLintConfigHash,
  resolveOxlintInfo,
} from "@cj/restore/output-lint.js";

import { runNodeBin } from "./commands.js";

/**
 * 输出 lint 的固定配置来自 `packages/restore/src/output-lint.ts`，保证 CLI 的
 * clean 门禁与 V&V lane 使用同一份 profile 和差分判定。
 */
export {
  OUTPUT_LINT_ARGS,
  classifyDiagnostics,
  isValidLintReport,
  normalizeResidueLimit,
};

export const RESIDUE_RULES = OUTPUT_LINT_RESIDUE_RULES;

const MAX_STEM_LENGTH = 96;
const FALLBACK_STEM = "case";

/**
 * 创建一个隔离的临时工作区：`input/` 放语料原始源码，`output/` 放变换产物。
 * 二者分开，保证对产物目录执行 lint 时不会把输入也算进去。
 */
export function createLintWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cj-vv-output-lint-"));
  const inputDir = path.join(root, "input");
  const outputDir = path.join(root, "output");
  fs.mkdirSync(inputDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });

  return {
    root,
    inputDir,
    outputDir,
    dispose() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/**
 * 生成稳定的文件名前缀。
 *
 * - case 序号保证唯一（即使两个 id 清洗后相同）；
 * - 只保留 `[A-Za-z0-9._-]`，其余（包括 `/`、`\`、空格）转成 `_`；
 * - 去掉开头的点 / 横线，避免 `.` / `..` 之类的路径穿越；
 * - 截断长度，避免超长文件名。
 */
export function safeFileStem(caseId, index) {
  const cleaned = String(caseId ?? "")
    .replaceAll(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._-]+/, "")
    .slice(0, MAX_STEM_LENGTH);

  return `${String(index).padStart(4, "0")}-${cleaned || FALLBACK_STEM}`;
}

export function roundMs(value) {
  return Math.round(value * 1000) / 1000;
}

/**
 * 取出每个 case 的变换产物并写入临时目录。
 *
 * 变换失败或产物不是字符串的 case 直接跳过（这是声明式跳过，不是缺陷）。
 * 返回的 entries 保留 case id 与临时路径的对应关系，供诊断回映射。
 */
export async function writeTransformOutputs(ctx, workspace) {
  const entries = [];
  const skipped = [];
  let index = 0;

  for (const testCase of ctx.cases ?? []) {
    let outcome;

    try {
      outcome = await ctx.transforms.get(testCase);
    } catch (error) {
      skipped.push({
        case: testCase.id,
        reason: "transform-threw",
        message: error?.message ?? String(error),
      });
      continue;
    }

    if (!outcome || outcome.ok !== true || typeof outcome.output !== "string") {
      skipped.push({
        case: testCase.id,
        reason: outcome?.ok ? "non-string-output" : "transform-failed",
        message: outcome?.ok ? null : (outcome?.error?.message ?? null),
      });
      continue;
    }

    const stem = safeFileStem(testCase.id, index++);
    const inputFile = path.join(workspace.inputDir, `${stem}.js`);
    const outputFile = path.join(workspace.outputDir, `${stem}.js`);
    fs.writeFileSync(inputFile, testCase.code, "utf-8");
    fs.writeFileSync(outputFile, outcome.output, "utf-8");

    entries.push({
      case: testCase.id,
      inputFile,
      outputFile,
      bytes: Buffer.byteLength(outcome.output, "utf-8"),
    });
  }

  return { entries, skipped };
}

/**
 * 解析 pinned 的 oxlint 版本，供 lane 证据记录。
 *
 * 正常情况下直接从 `oxlint/package.json` 读取；若解析失败再回退到
 * `oxlint --version`，避免把版本静默写成 null。
 */
export function resolveLintVersion(ctx, timeoutMs) {
  const info = resolveOxlintInfo();

  if (info?.version) {
    return info.version;
  }

  const result = runNodeBin(ctx, "oxlint", ["--version"], { timeoutMs });
  const match = /Version:\s*(\S+)/.exec(result.stdout);

  return match ? match[1] : null;
}

/** 与 clean 门禁一致的 profile / 版本 / 残留上限绑定哈希。 */
export function lintConfigHash(version, residueLimit = null) {
  return outputLintConfigHash({
    version,
    profileArgs: OUTPUT_LINT_ARGS,
    residueLimit,
  });
}

/**
 * 用 `runNodeBin` 执行 oxlint，并解析 `-f json` 的 stdout。
 *
 * 解析失败时 `report` 为 null，由 lane 决定如何上报，而不是在这里抛错。
 */
export function runOutputLint(ctx, directory, timeoutMs) {
  const args = [...OUTPUT_LINT_ARGS, directory];
  assertReadOnlyArgs(args);
  const result = runNodeBin(ctx, "oxlint", args, {
    cwd: path.dirname(directory),
    timeoutMs,
  });

  let report = null;

  try {
    report = JSON.parse(result.stdout);
  } catch {
    report = null;
  }

  return {
    ...result,
    directory,
    report,
    diagnostics: isValidLintReport(report) ? report.diagnostics : [],
  };
}

/** 把 oxlint 诊断转成 lane findings；只有新引入的才可能是 error / warn。 */
export function toFindings(outputDiagnostics, classification, caseByFile) {
  const kindByDiagnostic = new Map();

  for (const diagnostic of classification.inherited) {
    kindByDiagnostic.set(diagnostic, "inherited");
  }

  for (const diagnostic of classification.allowed) {
    kindByDiagnostic.set(diagnostic, "residue");
  }

  for (const diagnostic of classification.residueOverLimit ?? []) {
    kindByDiagnostic.set(diagnostic, "residue-limit");
  }

  for (const diagnostic of classification.introduced) {
    if (!kindByDiagnostic.has(diagnostic)) {
      kindByDiagnostic.set(diagnostic, "introduced");
    }
  }

  return outputDiagnostics.map((diagnostic) => {
    const kind = kindByDiagnostic.get(diagnostic) ?? "introduced";

    const severity =
      kind === "introduced" || kind === "residue-limit"
        ? diagnostic.severity === "error"
          ? "error"
          : "warn"
        : "info";

    const code =
      kind === "residue-limit"
        ? "output-lint-residue-limit"
        : kind === "introduced"
          ? "output-lint-introduced"
          : kind === "residue"
            ? "output-lint-residue"
            : "output-lint-inherited";

    return {
      severity,
      code,
      rule: diagnostic.code ?? "unknown",
      case: caseByFile.get(diagnostic.filename) ?? null,
      file: diagnostic.filename ? path.basename(diagnostic.filename) : null,
      line: diagnostic.labels?.[0]?.span?.line ?? null,
      message: diagnostic.message ?? "oxlint diagnostic",
      evidence: diagnostic.help ? { help: diagnostic.help } : undefined,
    };
  });
}

/** 把 oxlint 返回的绝对路径映射回 case id；路径解析兜底相对路径。 */
export function buildCaseMap(entries, field) {
  const map = new Map();

  for (const entry of entries) {
    const file = path.resolve(entry[field]);
    map.set(file, entry.case);
    map.set(entry[field], entry.case);
  }

  return map;
}
