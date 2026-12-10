import fs from "node:fs";
import path from "node:path";

const DEFAULT_IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  "reports",
  "coverage",
  "dist",
  "build",
]);

/**
 * 递归列出文件。默认跳过依赖 / 构建 / 证据目录，并按路径排序保证确定性。
 *
 * @param {string} cwd
 * @param {string[]} roots 相对 cwd 的目录或文件
 * @param {{ extensions?: string[], ignoreDirs?: Set<string> }} [options]
 */
export function listFiles(cwd, roots, options = {}) {
  const extensions = new Set(options.extensions ?? [".js"]);
  const ignoreDirs = options.ignoreDirs ?? DEFAULT_IGNORE_DIRS;
  const files = [];

  for (const root of roots) {
    const absolute = path.resolve(cwd, root);

    if (!fs.existsSync(absolute)) {
      continue;
    }

    walk(absolute);
  }

  return files.sort();

  function walk(current) {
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
      .sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }

      if (entry.isDirectory()) {
        if (ignoreDirs.has(entry.name)) {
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

export function listSourceFiles(cwd, roots = ["packages", "tests"]) {
  return listFiles(cwd, roots, {
    extensions: [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"],
  });
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf-8"));
}

export function rel(cwd, file) {
  return path.relative(cwd, file) || file;
}
