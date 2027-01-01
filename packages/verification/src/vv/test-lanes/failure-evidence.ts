/* oxlint-disable landmines/no-explicit-return-types -- failure evidence contracts pin deterministic artifact shapes */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { JsonSerializable } from "@cj/engine/hash.js";

import { sha256, stableStringify } from "../harness/stable.js";

/**
 * Fuzz / property failure evidence (P1-D).
 *
 * When a seeded case fails, the lane persists the seed, shrink path and the
 * minimal corpus under `.vv/diagnostics/<family>-failures/` so a failure can be
 * replayed without re-running the whole campaign. Artifact contents are
 * deterministic (no timestamps) so repeated runs produce identical bytes.
 */

/** 失败证据文件 schema 版本。 */
export const FAILURE_EVIDENCE_SCHEMA_VERSION = 1;

/** 失败证据家族。 */
export type FailureFamily = "fuzz" | "property";

/** 落盘的失败证据。 */
export interface FailureArtifact {
  readonly schemaVersion: number;
  readonly family: FailureFamily;
  readonly seed: number;
  readonly caseIndex: number;
  readonly kind: string;
  readonly message: string;
  readonly original: string | null;
  readonly minimalCorpus: readonly JsonSerializable[];
  readonly shrinkPath: readonly string[];
  readonly shrinks: number;
}

/** shrink 结果。 */
export interface ShrinkResult {
  readonly minimal: string;
  readonly shrinkPath: readonly string[];
  readonly shrinks: number;
  readonly originalFailed: boolean;
}

/** seed matrix 解析结果。 */
export interface SeedMatrixResolution {
  readonly seeds: readonly number[];
  readonly invalidIndex: number;
  readonly duplicate: boolean;
}

/**
 * 解析 seed matrix：空 matrix 退回单个基础 seed；原样保留顺序以保持可复现。
 */
export function resolveSeedMatrix(
  baseSeed: number,
  seedMatrix: readonly number[] | undefined
): SeedMatrixResolution {
  const seeds =
    Array.isArray(seedMatrix) && seedMatrix.length > 0
      ? [...seedMatrix]
      : [baseSeed];
  const invalidIndex = seeds.findIndex(
    (seed) =>
      typeof seed !== "number" ||
      !Number.isFinite(seed) ||
      !Number.isInteger(seed) ||
      seed < 0
  );

  return {
    seeds,
    invalidIndex,
    duplicate: new Set(seeds).size !== seeds.length,
  };
}

/**
 * 确定性的行级 shrink：反复尝试删除某一行，若仍满足失败谓词则接受并记录
 * shrink 路径。谓词由调用方提供，必须同时校验候选仍可解析 / 保持同类失败，
 * 避免把语法破坏误当成最小 corpus。
 */
export async function shrinkProgram(
  program: string,
  fails: (candidate: string) => boolean | Promise<boolean>,
  options: { readonly maxSteps?: number } = {}
): Promise<ShrinkResult> {
  const maxSteps =
    typeof options.maxSteps === "number" &&
    Number.isInteger(options.maxSteps) &&
    options.maxSteps >= 0
      ? options.maxSteps
      : 200;
  const originalFailed = await fails(program);

  if (!originalFailed) {
    return {
      minimal: program,
      shrinkPath: [],
      shrinks: 0,
      originalFailed: false,
    };
  }

  let current = program;
  const shrinkPath: string[] = [];
  let steps = 0;
  let changed = true;

  while (changed && steps < maxSteps) {
    changed = false;
    const lines = current.split("\n");

    for (let index = 0; index < lines.length && steps < maxSteps; index++) {
      const line = lines[index];

      if (line === undefined || line.trim() === "") {
        continue;
      }

      const candidate = [
        ...lines.slice(0, index),
        ...lines.slice(index + 1),
      ].join("\n");

      if (candidate === current || candidate.trim() === "") {
        continue;
      }

      steps++;

      if (await fails(candidate)) {
        current = candidate;
        shrinkPath.push(`drop-line:${index}`);
        changed = true;
        break;
      }
    }
  }

  return {
    minimal: current,
    shrinkPath,
    shrinks: shrinkPath.length,
    originalFailed: true,
  };
}

function lstatIfExists(target: string) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return null;
    }

    throw error;
  }
}

function ensureDirectoryComponent(rootReal: string, component: string) {
  if (!component.startsWith(`${rootReal}${path.sep}`)) {
    throw new Error(`failure evidence directory escapes cwd: ${component}`);
  }

  let stat = lstatIfExists(component);

  if (stat === null) {
    try {
      fs.mkdirSync(component);
    } catch (error) {
      if (!(
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "EEXIST"
      )) {
        throw error;
      }
    }

    stat = fs.lstatSync(component);
  }

  if (stat.isSymbolicLink()) {
    throw new Error(
      `failure evidence path component is a symbolic link: ${component}`
    );
  }

  if (!stat.isDirectory()) {
    throw new Error(
      `failure evidence path component is not a directory: ${component}`
    );
  }

  const real = fs.realpathSync(component);

  if (real !== component || !real.startsWith(`${rootReal}${path.sep}`)) {
    throw new Error(
      `failure evidence directory escapes cwd through a link: ${component}`
    );
  }

  return real;
}

/**
 * 写入失败证据并返回仓库内相对路径。目标路径被限制在 `<cwd>/.vv/diagnostics`
 * 之下；拒绝任何符号链接组件或符号链接目标，使用独占临时文件 + 原子 rename
 * 写入，写入失败直接抛出，由 lane 转成 fail finding。
 */
export function saveFailureArtifact(input: {
  readonly cwd: string;
  readonly artifact: FailureArtifact;
}) {
  const lexicalRoot = path.resolve(input.cwd);
  let rootReal: string;

  try {
    rootReal = fs.realpathSync(lexicalRoot);
  } catch (error) {
    throw new Error(`failure evidence cwd is not accessible: ${lexicalRoot}`, {
      cause: error,
    });
  }

  if (!fs.statSync(rootReal).isDirectory()) {
    throw new Error(`failure evidence cwd is not a directory: ${lexicalRoot}`);
  }

  const { family } = input.artifact;

  if (family !== "fuzz" && family !== "property") {
    throw new Error(`invalid failure evidence family: ${String(family)}`);
  }

  const key = sha256(
    stableStringify({
      family: input.artifact.family,
      seed: input.artifact.seed,
      caseIndex: input.artifact.caseIndex,
      original: input.artifact.original,
      minimalCorpus: input.artifact.minimalCorpus,
    })
  ).slice(0, 16);
  let directory = rootReal;

  for (const segment of [".vv", "diagnostics", `${family}-failures`]) {
    directory = ensureDirectoryComponent(
      rootReal,
      path.resolve(directory, segment)
    );
  }

  const file = path.resolve(directory, `${key}.json`);

  if (!file.startsWith(`${directory}${path.sep}`)) {
    throw new Error(`failure evidence path escapes directory: ${file}`);
  }

  const existing = lstatIfExists(file);

  if (existing !== null) {
    if (existing.isSymbolicLink()) {
      throw new Error(`failure evidence target is a symbolic link: ${file}`);
    }

    if (!existing.isFile()) {
      throw new Error(`failure evidence target is not a regular file: ${file}`);
    }

    const targetReal = fs.realpathSync(file);

    if (!targetReal.startsWith(`${directory}${path.sep}`)) {
      throw new Error(`failure evidence target escapes directory: ${file}`);
    }
  }

  const content = `${JSON.stringify(input.artifact, null, 2)}\n`;
  const tempFile = path.join(
    directory,
    `.${key}.${process.pid}.${randomUUID()}.tmp`
  );
  let tempCreated = false;

  try {
    const fd = fs.openSync(tempFile, "wx", 0o600);
    tempCreated = true;

    try {
      fs.writeFileSync(fd, content, "utf-8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    // Re-check immediately before atomic rename so a swapped symlink cannot
    // redirect the write outside cwd.
    const directoryStat = fs.lstatSync(directory);

    if (
      directoryStat.isSymbolicLink() ||
      !directoryStat.isDirectory() ||
      fs.realpathSync(directory) !== directory
    ) {
      throw new Error(
        `failure evidence directory changed before write: ${directory}`
      );
    }

    const preRename = lstatIfExists(file);

    if (preRename !== null && !preRename.isFile()) {
      throw new Error(`failure evidence target is not a regular file: ${file}`);
    }

    if (preRename !== null && preRename.isSymbolicLink()) {
      throw new Error(`failure evidence target is a symbolic link: ${file}`);
    }

    fs.renameSync(tempFile, file);
    tempCreated = false;
  } finally {
    if (tempCreated) {
      try {
        fs.unlinkSync(tempFile);
      } catch {
        // Best-effort cleanup of the exclusive temp file.
      }
    }
  }

  if (!fs.realpathSync(file).startsWith(`${directory}${path.sep}`)) {
    throw new Error(`failure evidence target escapes directory: ${file}`);
  }

  const lexicalFile = path.join(
    lexicalRoot,
    ".vv",
    "diagnostics",
    `${family}-failures`,
    `${key}.json`
  );

  return {
    path: lexicalFile,
    relativePath: path
      .relative(lexicalRoot, lexicalFile)
      .split(path.sep)
      .join("/"),
    key,
  };
}
