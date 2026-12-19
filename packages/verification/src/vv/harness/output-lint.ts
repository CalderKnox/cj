import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { JsonSerializable } from "@cj/engine/hash.js";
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
import type { OutputLintDiagnostic } from "@cj/restore/output-lint.js";

import type { CommandContext } from "./commands.js";
import { runNodeBin } from "./commands.js";
import type {
  TransformCase,
  TransformOutcome,
  TransformProvider,
} from "./transform.js";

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

/** 隔离的临时 lint 工作区：输入与产物分目录，避免互相污染。 */
export interface LintWorkspace {
  root: string;
  inputDir: string;
  outputDir: string;
  dispose: () => void;
}

/** 写入临时目录的单个变换产物。 */
export interface TransformOutputEntry {
  case: string;
  inputFile: string;
  outputFile: string;
  bytes: number;
}

/** 因失败 / 空输出而声明式跳过的 case。 */
export interface SkippedTransform {
  case: string;
  reason: string;
  message: string | null;
}

/** output-lint lane 读取的上下文（完整 V&V 上下文与 check 上下文均满足）。 */
export interface TransformOutputContext {
  readonly cases?: readonly TransformCase[];
  readonly transforms?: TransformProvider;
}

/** 诊断分类结果；`introduced` 之外的分支都只在证据中记录。 */
export type DiagnosticClassification = ReturnType<typeof classifyDiagnostics>;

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

  const workspace: LintWorkspace = {
    root,
    inputDir,
    outputDir,
    dispose: () => {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };

  return workspace;
}

/**
 * 生成稳定的文件名前缀。
 *
 * - case 序号保证唯一（即使两个 id 清洗后相同）；
 * - 只保留 `[A-Za-z0-9._-]`，其余（包括 `/`、`\`、空格）转成 `_`；
 * - 去掉开头的点 / 横线，避免 `.` / `..` 之类的路径穿越；
 * - 截断长度，避免超长文件名。
 */
export function safeFileStem(caseId: string, index: number) {
  const cleaned = String(caseId ?? "")
    .replaceAll(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._-]+/, "")
    .slice(0, MAX_STEM_LENGTH);

  return `${String(index).padStart(4, "0")}-${cleaned || FALLBACK_STEM}`;
}

/** 把毫秒数四舍五入到三位小数，避免证据中的浮点抖动。 */
export function roundMs(value: number) {
  return Math.round(value * 1000) / 1000;
}

/**
 * 取出每个 case 的变换产物并写入临时目录。
 *
 * 变换失败或产物不是字符串的 case 直接跳过（这是声明式跳过，不是缺陷）。
 * 返回的 entries 保留 case id 与临时路径的对应关系，供诊断回映射。
 */
export async function writeTransformOutputs(
  ctx: TransformOutputContext,
  workspace: LintWorkspace
) {
  const entries: TransformOutputEntry[] = [];
  const skipped: SkippedTransform[] = [];
  let index = 0;

  const transforms = ctx.transforms;

  if (!transforms) {
    throw new Error(
      "V&V context is missing the transform cache required for output lint"
    );
  }

  for (const testCase of ctx.cases ?? []) {
    let outcome: TransformOutcome;

    try {
      outcome = await transforms.get(testCase);
    } catch (error) {
      skipped.push({
        case: testCase.id,
        reason: "transform-threw",
        message: errorMessage(error),
      });
      continue;
    }

    if (!outcome || outcome.ok !== true) {
      skipped.push({
        case: testCase.id,
        reason: "transform-failed",
        message: outcome?.error?.message ?? null,
      });
      continue;
    }

    if (typeof outcome.output !== "string") {
      skipped.push({
        case: testCase.id,
        reason: "non-string-output",
        message: null,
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
export function resolveLintVersion(ctx: CommandContext, timeoutMs?: number) {
  const info = resolveOxlintInfo();

  if (info?.version) {
    return info.version;
  }

  const result = runNodeBin(ctx, "oxlint", ["--version"], { timeoutMs });
  const match = /Version:\s*(\S+)/.exec(result.stdout);

  return match?.[1] ?? null;
}

/** 与 clean 门禁一致的 profile / 版本 / 残留上限绑定哈希。 */
export function lintConfigHash(
  version: string | null,
  residueLimit: number | null = null
) {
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
export function runOutputLint(
  ctx: CommandContext,
  directory: string,
  timeoutMs?: number
) {
  const args = [...OUTPUT_LINT_ARGS, directory];
  assertReadOnlyArgs(args);
  const result = runNodeBin(ctx, "oxlint", args, {
    cwd: path.dirname(directory),
    timeoutMs,
  });

  const report = parseReport(result.stdout);
  const signal: unknown = Reflect.get(result, "signal");

  return {
    ...result,
    directory,
    report,
    diagnostics: isValidLintReport(report) ? report.diagnostics : [],
    signal: typeof signal === "string" && signal.length > 0 ? signal : null,
  };
}

/**
 * 判断一次 oxlint 执行是否与它的 JSON 报告一致。
 *
 * 与 clean 门禁的 `isUsableLintRun` 保持同一纪律：崩溃（error / signal）、
 * 非 0/1 退出码、status 0 带诊断或 status 1 无诊断都无法证明“零新增诊断”，
 * 必须 fail-closed。
 */
export function isUsableLintRun(run: {
  report: JsonSerializable;
  diagnostics: readonly OutputLintDiagnostic[];
  status: number | null;
  error: { code: string; message: string } | null;
  signal?: string | null;
}) {
  if (!isValidLintReport(run.report) || run.error) {
    return false;
  }

  if (run.signal !== null && run.signal !== undefined && run.signal !== "") {
    return false;
  }

  if (typeof run.status !== "number" || !Number.isInteger(run.status)) {
    return false;
  }

  if (run.status === 0) {
    return run.diagnostics.length === 0;
  }

  if (run.status === 1) {
    return run.diagnostics.length > 0;
  }

  return false;
}

/** 把 oxlint 诊断转成 lane findings；只有新引入的才可能是 error / warn。 */
export function toFindings(
  outputDiagnostics: readonly OutputLintDiagnostic[],
  classification: DiagnosticClassification,
  caseByFile: ReadonlyMap<string, string>
) {
  const kindByDiagnostic = new Map<OutputLintDiagnostic, string>();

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
    const filename = diagnosticExtra(diagnostic, "filename");
    const help = diagnosticExtra(diagnostic, "help");

    let severity: "error" | "warn" | "info";

    if (kind === "introduced" || kind === "residue-limit") {
      severity = diagnostic.severity === "error" ? "error" : "warn";
    } else {
      severity = "info";
    }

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
      case: filename === null ? null : (caseByFile.get(filename) ?? null),
      file: filename === null ? null : path.basename(filename),
      line: diagnostic.labels?.[0]?.span?.line ?? null,
      message: diagnostic.message ?? "oxlint diagnostic",
      evidence: help ? { help } : undefined,
    };
  });
}

/** 把 oxlint 返回的绝对路径映射回 case id；路径解析兜底相对路径。 */
export function buildCaseMap(
  entries: readonly TransformOutputEntry[],
  field: "inputFile" | "outputFile"
) {
  const map = new Map<string, string>();

  for (const entry of entries) {
    const file = path.resolve(entry[field]);
    map.set(file, entry.case);
    map.set(entry[field], entry.case);
  }

  return map;
}

function parseReport(stdout: string) {
  try {
    const parsed: unknown = JSON.parse(stdout);

    // SAFETY: JSON.parse either throws or returns a JSON value; the concrete
    // lint-report contract is validated immediately by isValidLintReport().
    return parsed as JsonSerializable;
  } catch {
    return null;
  }
}

function diagnosticExtra(
  diagnostic: OutputLintDiagnostic,
  field: "filename" | "help"
) {
  const value: unknown = Reflect.get(diagnostic, field);

  return typeof value === "string" ? value : null;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
