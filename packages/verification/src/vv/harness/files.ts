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

/**
 * 递归列出文件。默认跳过依赖 / 构建 / 证据目录，并按路径排序保证确定性。
 */
export function listFiles(
  cwd: string,
  roots: string[],
  options: ListFilesOptions = {}
) {
  const extensions = new Set(options.extensions ?? [".js"]);
  const ignoreDirs = options.ignoreDirs ?? DEFAULT_IGNORE_DIRS;
  const files: string[] = [];

  for (const root of roots) {
    const absolute = path.resolve(cwd, root);

    if (!fs.existsSync(absolute)) {
      continue;
    }

    walk(absolute);
  }

  return files.sort();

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

/** 列出源码文件（JS / TS 扩展名），用于质量门禁扫描。 */
export function listSourceFiles(cwd: string, roots: string[] = ["packages"]) {
  return listFiles(cwd, roots, {
    extensions: [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"],
  });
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
  const production: string[] = listSourceFiles(cwd, roots);

  return production.filter(
    (file) => !rel(cwd, file).startsWith("packages/verification/")
  );
}

/** 读取并解析 JSON 文件。 */
export function readJson(file: string) {
  return JSON.parse(fs.readFileSync(file, "utf-8"));
}

/** 返回相对 `cwd` 的路径；同一路径时回退为原值。 */
export function rel(cwd: string, file: string) {
  return path.relative(cwd, file) || file;
}
