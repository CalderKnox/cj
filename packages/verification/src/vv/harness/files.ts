import fs from "node:fs";
import path from "node:path";

import { compareText } from "./stable.js";

const DEFAULT_IGNORE_DIRS = new Set([
  ".git",
  ".claude",
  ".orca",
  "node_modules",
  "reports",
  "coverage",
  "dist",
  "build",
]);

/** Agent worktrees live under `.claude/` or `.orca/`; skip them when scanning those roots. */
function isAgentWorktreeDir(current: string, name: string) {
  return (
    name === "worktrees" &&
    (path.basename(current) === ".claude" || path.basename(current) === ".orca")
  );
}

interface ListFilesOptions {
  extensions?: string[];
  ignoreDirs?: Set<string>;
}

/** 文件扫描结果；缺失根路径显式返回给门禁决定 fail-closed 行为。 */
export interface FileScanResult {
  files: string[];
  missingRoots: string[];
}

/** 返回不存在于 `cwd` 下的配置扫描根，保持输入顺序与重复项。 */
export function findMissingRoots(cwd: string, roots: readonly string[]) {
  return roots.filter((root) => !fs.existsSync(path.resolve(cwd, root)));
}

/** 配置的扫描根路径不存在时抛出的结构化错误。 */
export class MissingRootsError extends Error {
  readonly roots: readonly string[];

  /** 构造携带缺失根路径列表的错误。 */
  constructor(roots: readonly string[], cwd: string) {
    super(
      `Configured file roots do not exist under ${cwd}: ${roots.join(", ")}`
    );
    this.name = "MissingRootsError";
    this.roots = [...roots];
  }
}

/**
 * 递归收集文件与缺失根路径。默认跳过依赖 / 构建 / 证据目录，并按路径排序
 * 保证确定性；缺失的根不会静默跳过，由调用方决定报错或生成 finding。
 */
export function collectFiles(
  cwd: string,
  roots: string[],
  options: ListFilesOptions = {}
) {
  const extensions = new Set(options.extensions ?? [".js"]);
  const ignoreDirs = options.ignoreDirs ?? DEFAULT_IGNORE_DIRS;
  const files: string[] = [];
  const missingRoots: string[] = [];

  for (const root of roots) {
    const absolute = path.resolve(cwd, root);

    if (!fs.existsSync(absolute)) {
      missingRoots.push(root);
      continue;
    }

    walk(absolute);
  }

  const result: FileScanResult = { files: files.sort(), missingRoots };

  return result;

  function walk(current: string) {
    const stat = fs.statSync(current);

    if (stat.isFile()) {
      if (extensions.has(path.extname(current))) {
        files.push(current);
      }

      return;
    }

    if (!stat.isDirectory()) {
      return;
    }

    const entries = fs
      .readdirSync(current, { withFileTypes: true })
      .sort((left, right) => compareText(left.name, right.name));

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }

      if (entry.isDirectory()) {
        if (
          ignoreDirs.has(entry.name) ||
          isAgentWorktreeDir(current, entry.name)
        ) {
          continue;
        }

        walk(path.join(current, entry.name));
        continue;
      }

      if (entry.isFile() && extensions.has(path.extname(entry.name))) {
        files.push(path.join(current, entry.name));
      }
    }
  }
}

/**
 * 递归列出文件。默认跳过依赖 / 构建 / 证据目录，并按路径排序保证确定性。
 * 任一配置根缺失都会抛出 MissingRootsError，避免门禁在零文件上误通过。
 */
export function listFiles(
  cwd: string,
  roots: string[],
  options: ListFilesOptions = {}
) {
  const result = collectFiles(cwd, roots, options);

  if (result.missingRoots.length > 0) {
    throw new MissingRootsError(result.missingRoots, cwd);
  }

  return result.files;
}

/** 收集源码文件（JS / TS 扩展名）与缺失根，用于质量门禁扫描。 */
export function collectSourceFiles(
  cwd: string,
  roots: string[] = ["packages"]
) {
  const result: FileScanResult = collectFiles(cwd, roots, {
    extensions: [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"],
  });

  return result;
}

/** 列出源码文件（JS / TS 扩展名），用于质量门禁扫描。 */
export function listSourceFiles(cwd: string, roots: string[] = ["packages"]) {
  const result = collectSourceFiles(cwd, roots);

  if (result.missingRoots.length > 0) {
    throw new MissingRootsError(result.missingRoots, cwd);
  }

  return result.files;
}

/**
 * 收集生产源码与缺失根：与旧布局的 `tests/` 边界一致，排除
 * `@cj/verification` 包。
 */
export function collectProductionFiles(
  cwd: string,
  roots: string[] = ["packages"]
) {
  const result = collectSourceFiles(cwd, roots);
  const production: FileScanResult = {
    files: result.files.filter(
      (file) => !rel(cwd, file).startsWith("packages/verification/")
    ),
    missingRoots: result.missingRoots,
  };

  return production;
}

/**
 * 生产源码扫描：与旧布局的 `tests/` 边界一致，排除 `@cj/verification` 包。
 *
 * 质量指标、复杂度、重复代码与 JSDoc 门禁只约束发布包；测试与 V&V harness
 * 现在物理上位于 `packages/verification` 下，因此需要在遍历后按路径排除。
 */
export function listProductionFiles(
  cwd: string,
  roots: string[] = ["packages"]
) {
  const result = collectProductionFiles(cwd, roots);

  if (result.missingRoots.length > 0) {
    throw new MissingRootsError(result.missingRoots, cwd);
  }

  return result.files;
}

/** 读取并解析 JSON 文件。 */
export function readJson(file: string) {
  return JSON.parse(fs.readFileSync(file, "utf-8"));
}

/** 返回相对 `cwd` 的路径；同一路径时回退为原值。 */
export function rel(cwd: string, file: string) {
  return path.relative(cwd, file) || file;
}
