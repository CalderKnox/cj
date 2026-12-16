import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { JsonSerializable } from "@cj/engine/hash.js";

import { hashJson, sha256Bytes } from "./stable.js";

type JsonRecord = Record<string, JsonSerializable>;

/** 包名 / 版本指纹。 */
export interface EnvironmentPackage {
  name: string | null;
  version: string | null;
}

/** git 仓库指纹；仓库缺失或 git 不可用时字段降级为 null。 */
export interface EnvironmentGit {
  available: boolean;
  commit: string | null;
  branch: string | null;
  dirty: boolean | null;
  reason?: string | null;
}

/** 工作树内容指纹；无法计算时记录原因。 */
export interface EnvironmentWorktree {
  available: boolean;
  hash: string | null;
  files: number | null;
  reason?: string | null;
}

/** 一次 V&V 运行的可复现环境指纹。 */
export interface VvEnvironment {
  node: string;
  platform: string;
  arch: string;
  timezone: string | null;
  package: EnvironmentPackage;
  toolVersions: Record<string, string | null>;
  git: EnvironmentGit;
  worktree?: EnvironmentWorktree;
}

/**
 * 本地实时写入、但不参与代码语义的路径。`${CLAUDE_PROJECT_DIR}` 是 agent
 * 工具误建的工作区目录（内含 Open Ontologies 的 SQLite WAL）；把它计入
 * 内容哈希会让证据在运行中自行漂移。
 */
const WORKTREE_EXCLUDES = ["${CLAUDE_PROJECT_DIR}/", ".open-ontologies/"];

/**
 * 证据必须绑定运行环境：同一份代码在不同 Node / 工具版本下可能产生不同
 * 输出。这里记录可复现所需的最小环境指纹。
 */
export function collectEnvironment(options: { readonly cwd?: string } = {}) {
  const cwd = options.cwd ?? process.cwd();
  const packageJson = readPackageJson(cwd);

  const environment: VvEnvironment = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? null,
    package: {
      name: stringOrNull(packageJson?.name),
      version: stringOrNull(packageJson?.version),
    },
    toolVersions: {
      "@babel/core": versionOf(packageJson, "@babel/core"),
      "@babel/parser": versionOf(packageJson, "@babel/parser"),
      vitest: versionOf(packageJson, "vitest"),
      "quickjs-wasi": versionOf(packageJson, "quickjs-wasi"),
    },
    git: collectGit(cwd),
    worktree: collectWorktree(cwd),
  };

  return environment;
}

/**
 * 工作树内容哈希：tracked + untracked（遵守 .gitignore）文件的路径与
 * 内容摘要。commit 相同但文件被改写时，git.commit 不会变，内容哈希会变。
 */
export function collectWorktree(cwd: string = process.cwd()) {
  const listed = spawnGit(cwd, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ]);

  if (listed.error) {
    return unavailableWorktree("git-command-unavailable");
  }

  if (listed.status !== 0) {
    return unavailableWorktree("not-a-git-repository");
  }

  const paths = listed.stdout
    .split("\0")
    .filter((entry) => entry && !isExcluded(entry))
    .sort();

  const root = path.resolve(cwd);
  const entries = paths.map((relative) => {
    try {
      const target = path.resolve(root, relative);

      if (target === root || !target.startsWith(`${root}${path.sep}`)) {
        return { path: relative, hash: "invalid" };
      }

      const stat = fs.lstatSync(target);

      if (stat.isSymbolicLink()) {
        const link = fs.readlinkSync(target);

        return {
          path: relative,
          hash: sha256Bytes(Buffer.from(`symlink:${link}`, "utf-8")),
        };
      }

      if (!stat.isFile()) {
        return { path: relative, hash: "missing" };
      }

      const content = fs.readFileSync(target);

      return { path: relative, hash: sha256Bytes(content) };
    } catch {
      return { path: relative, hash: "missing" };
    }
  });

  const worktree: EnvironmentWorktree = {
    available: true,
    hash: hashJson(entries),
    files: entries.length,
    reason: null,
  };

  return worktree;
}

function isExcluded(relative: string) {
  return WORKTREE_EXCLUDES.some((prefix) => relative.startsWith(prefix));
}

function unavailableWorktree(reason: string) {
  const worktree: EnvironmentWorktree = {
    available: false,
    hash: null,
    files: null,
    reason,
  };

  return worktree;
}

/** 当前 git 状态；仓库未初始化 / 无提交 / git 不可用时降级，而不是抛错。 */
export function collectGit(cwd: string) {
  const inside = spawnGit(cwd, ["rev-parse", "--is-inside-work-tree"]);

  if (inside.error) {
    return unavailable("git-command-unavailable");
  }

  if (inside.status !== 0) {
    return unavailable("not-a-git-repository");
  }

  if (inside.stdout.trim() !== "true") {
    return unavailable("not-a-git-work-tree");
  }

  const commit = git(cwd, ["rev-parse", "HEAD"]);
  const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const status = git(cwd, ["status", "--porcelain"]);

  const fingerprint: EnvironmentGit = {
    available: true,
    commit: commit || null,
    branch: branch || null,
    dirty: status === null ? null : status.length > 0,
    reason: commit ? null : "no-commits",
  };

  return fingerprint;
}

function unavailable(reason: string) {
  const fingerprint: EnvironmentGit = {
    available: false,
    commit: null,
    branch: null,
    dirty: null,
    reason,
  };

  return fingerprint;
}

function spawnGit(cwd: string, args: readonly string[]) {
  return spawnSync("git", args, {
    cwd,
    encoding: "utf-8",
    timeout: 5000,
    maxBuffer: 1024 * 1024,
  });
}

function git(cwd: string, args: readonly string[]) {
  const result = spawnGit(cwd, args);

  if (result.error || result.status !== 0) {
    return null;
  }

  return result.stdout.trim();
}

function readPackageJson(cwd: string) {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(path.join(cwd, "package.json"), "utf-8")
    );

    const packageJson: JsonRecord | null = isRecord(parsed) ? parsed : null;

    return packageJson;
  } catch {
    return null;
  }
}

function versionOf(packageJson: JsonRecord | null, name: string) {
  if (!packageJson) {
    return null;
  }

  return (
    stringOrNull(dependenciesOf(packageJson, "devDependencies")[name]) ??
    stringOrNull(dependenciesOf(packageJson, "dependencies")[name]) ??
    null
  );
}

function dependenciesOf(
  packageJson: JsonRecord,
  field: "devDependencies" | "dependencies"
) {
  const dependencies = packageJson[field];

  return isRecord(dependencies) ? dependencies : {};
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrNull(value: JsonSerializable | undefined) {
  return typeof value === "string" ? value : null;
}
