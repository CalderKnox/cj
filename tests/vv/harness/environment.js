import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * 证据必须绑定运行环境：同一份代码在不同 Node / 工具版本下可能产生不同
 * 输出。这里记录可复现所需的最小环境指纹。
 *
 * @param {{ cwd?: string }} [options]
 */
export function collectEnvironment(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const packageJson = readPackageJson(cwd);

  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? null,
    package: {
      name: packageJson?.name ?? null,
      version: packageJson?.version ?? null,
    },
    toolVersions: {
      "@babel/core": versionOf(packageJson, "@babel/core"),
      "@babel/parser": versionOf(packageJson, "@babel/parser"),
      vitest: versionOf(packageJson, "vitest"),
      "quickjs-wasi": versionOf(packageJson, "quickjs-wasi"),
    },
    git: collectGit(cwd),
  };
}

/** 当前 git 状态；仓库未初始化 / 无提交 / git 不可用时降级，而不是抛错。 */
export function collectGit(cwd) {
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

  return {
    available: true,
    commit: commit || null,
    branch: branch || null,
    dirty: status === null ? null : status.length > 0,
    reason: commit ? null : "no-commits",
  };
}

function unavailable(reason) {
  return { available: false, commit: null, branch: null, dirty: null, reason };
}

function spawnGit(cwd, args) {
  return spawnSync("git", args, {
    cwd,
    encoding: "utf-8",
    timeout: 5000,
    maxBuffer: 1024 * 1024,
  });
}

function git(cwd, args) {
  const result = spawnGit(cwd, args);

  if (result.error || result.status !== 0) {
    return null;
  }

  return result.stdout.trim();
}

function readPackageJson(cwd) {
  try {
    return JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf-8"));
  } catch {
    return null;
  }
}

function versionOf(packageJson, name) {
  if (!packageJson) {
    return null;
  }

  return (
    packageJson.devDependencies?.[name] ??
    packageJson.dependencies?.[name] ??
    null
  );
}
