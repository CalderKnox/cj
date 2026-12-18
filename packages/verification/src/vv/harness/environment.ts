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

/** 单个工具链版本的解析来源。 */
export interface ToolVersionProvenance {
  declared: string | null;
  resolved: string | null;
  source: "installed" | "missing" | "invalid";
  path: string | null;
}

/** git 仓库指纹；仓库缺失或 git 不可用时字段降级为 null。 */
export interface EnvironmentGit {
  available: boolean;
  commit: string | null;
  branch: string | null;
  dirty: boolean | null;
  reason?: string | null;
}

/** 工作树摘要算法版本；版本变化时旧摘要证据必须整链重新生成。 */
export const WORKTREE_DIGEST_VERSION = "cj-worktree-v2" as const;

/** 工作树摘要版本字面量。 */
export type WorktreeDigestVersion = typeof WORKTREE_DIGEST_VERSION;

/** 工作树条目类型；文件与符号链接不能仅凭内容 / 链接文本字节区分。 */
export type WorktreeEntryKind = "file" | "symlink" | "issue";

/** 进入工作树摘要的单个条目。 */
export interface WorktreeEntry {
  path: string;
  kind: WorktreeEntryKind;
  hash: string | null;
  reason?: string;
}

/** 工作树中单个路径的不可读原因。 */
export interface EnvironmentWorktreeIssue {
  path: string;
  reason: string;
}

/** 工作树内容指纹；无法计算时记录原因。 */
export interface EnvironmentWorktree {
  available: boolean;
  digestVersion?: WorktreeDigestVersion;
  hash: string | null;
  files: number | null;
  reason?: string | null;
  issues?: EnvironmentWorktreeIssue[];
}

/** 工作树摘要版本 / 条目问题；旧版本或问题条目不能通过重验。 */
export interface WorktreeRevalidationIssue {
  [key: string]: string | null;
  stage: "manifest" | "current";
  field: "digestVersion" | "issues";
  code: "worktree-digest-version-mismatch" | "worktree-entry-issue";
  expected: WorktreeDigestVersion | null;
  actual: string | null;
  path: string | null;
  reason: string | null;
}

/** manifest 中工作树快照的可重验视图（兼容旧版缺少 digestVersion 的文档）。 */
export interface WorktreeRevalidationSnapshot {
  available?: boolean;
  hash?: string | null;
  files?: number | null;
  reason?: string | null;
  digestVersion?: string | null;
  issues?: readonly { path?: string; reason?: string }[];
}

/** 一次 V&V 运行的可复现环境指纹。 */
export interface VvEnvironment {
  node: string;
  platform: string;
  arch: string;
  timezone: string | null;
  package: EnvironmentPackage;
  toolVersions: Record<string, string | null>;
  toolVersionProvenance?: Record<string, ToolVersionProvenance>;
  git: EnvironmentGit;
  worktree?: EnvironmentWorktree;
}

/**
 * 本地实时写入、但不参与代码语义的路径。`${CLAUDE_PROJECT_DIR}` 是 agent
 * 工具误建的工作区目录（内含 Open Ontologies 的 SQLite WAL）；把它计入
 * 内容哈希会让证据在运行中自行漂移。
 */
const WORKTREE_EXCLUDES = ["${CLAUDE_PROJECT_DIR}/", ".open-ontologies/"];

const TOOL_NAMES = [
  "@babel/core",
  "@babel/parser",
  "vitest",
  "quickjs-wasi",
] as const;

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * 证据必须绑定运行环境：同一份代码在不同 Node / 工具版本下可能产生不同
 * 输出。这里记录可复现所需的最小环境指纹。
 */
export function collectEnvironment(options: { readonly cwd?: string } = {}) {
  const cwd = options.cwd ?? process.cwd();
  const packageJson = readPackageJson(cwd);
  const toolVersions: Record<string, string | null> = {};
  const toolVersionProvenance: Record<string, ToolVersionProvenance> = {};

  for (const name of TOOL_NAMES) {
    const declared = declaredVersion(packageJson, name);
    const installed = resolveInstalledVersion(cwd, name);

    toolVersions[name] = installed.version;
    toolVersionProvenance[name] = {
      declared,
      resolved: installed.version,
      source: installed.source,
      path: installed.path,
    };
  }

  const environment: VvEnvironment = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? null,
    package: {
      name: stringOrNull(packageJson?.name),
      version: stringOrNull(packageJson?.version),
    },
    toolVersions,
    toolVersionProvenance,
    git: collectGit(cwd),
    worktree: collectWorktree(cwd),
  };

  return environment;
}

/**
 * 工作树内容哈希：tracked + untracked（遵守 .gitignore）文件的路径与
 * 内容摘要。commit 相同但文件被改写时，git.commit 不会变，内容哈希会变。
 */
export function collectWorktree(
  cwd: string = process.cwd(),
  excludedPath: string | null = null
) {
  const listed = spawnGit(cwd, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ]);

  if (listed.failure) {
    return unavailableWorktree(listed.failure);
  }

  if (listed.status !== 0) {
    return unavailableWorktree(
      /not a git repository/i.test(listed.stderr)
        ? "not-a-git-repository"
        : `git-ls-files-failed:${String(listed.status)}`
    );
  }

  const paths = listed.stdout
    .split("\0")
    .filter((entry) => entry && !isExcluded(entry) && entry !== excludedPath)
    .sort();

  const root = path.resolve(cwd);
  let realRoot = root;

  try {
    realRoot = fs.realpathSync(root);
  } catch {
    // Fall back to the lexical root; per-entry realpath checks still apply.
  }

  const issues: EnvironmentWorktreeIssue[] = [];
  const entries = paths.map((relative) =>
    worktreeEntry(relative, root, realRoot, issues)
  );

  const worktree: EnvironmentWorktree = {
    available: true,
    digestVersion: WORKTREE_DIGEST_VERSION,
    hash: hashJson({ version: WORKTREE_DIGEST_VERSION, entries }),
    files: entries.length,
    reason: issues[0]?.reason ?? null,
    ...(issues.length === 0 ? {} : { issues }),
  };

  return worktree;
}

function worktreeEntry(
  relative: string,
  root: string,
  realRoot: string,
  issues: EnvironmentWorktreeIssue[]
) {
  const target = path.resolve(root, relative);

  if (target === root || isPathOutside(root, target)) {
    return issueEntry(relative, "path-escape", issues);
  }

  const parentReason = parentEscapeReason(target, realRoot);

  if (parentReason !== null) {
    return issueEntry(relative, parentReason, issues);
  }

  try {
    const stat = fs.lstatSync(target);

    if (stat.isSymbolicLink()) {
      try {
        const link = fs.readlinkSync(target);
        const entry: WorktreeEntry = {
          path: relative,
          kind: "symlink",
          hash: sha256Bytes(Buffer.from(link, "utf-8")),
        };

        return entry;
      } catch (error) {
        return failedEntry(relative, "readlink", fsErrorCode(error), issues);
      }
    }

    if (!stat.isFile()) {
      return issueEntry(relative, "not-a-file", issues);
    }

    const actualReason = realTargetEscapeReason(target, realRoot);

    if (actualReason !== null) {
      return issueEntry(relative, actualReason, issues);
    }

    let descriptor: number | null = null;

    try {
      descriptor = fs.openSync(
        target,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
      );
      const opened = fs.fstatSync(descriptor);

      if (!opened.isFile()) {
        return issueEntry(relative, "not-a-file", issues);
      }

      const current = fs.lstatSync(target);

      if (
        !current.isFile() ||
        current.dev !== opened.dev ||
        current.ino !== opened.ino
      ) {
        return failedEntry(relative, "read", "changed", issues);
      }

      const resolved = fs.realpathSync(target);

      if (isPathOutside(realRoot, resolved)) {
        return issueEntry(relative, "path-escape", issues);
      }

      const content = fs.readFileSync(descriptor);
      const entry: WorktreeEntry = {
        path: relative,
        kind: "file",
        hash: sha256Bytes(content),
      };

      return entry;
    } catch (error) {
      return failedEntry(relative, "read", fsErrorCode(error), issues);
    } finally {
      if (descriptor !== null) {
        try {
          fs.closeSync(descriptor);
        } catch {
          // Ignore close errors after the digest result has been decided.
        }
      }
    }
  } catch (error) {
    return failedEntry(relative, "lstat", fsErrorCode(error), issues);
  }
}

function parentEscapeReason(target: string, realRoot: string) {
  try {
    const realParent = fs.realpathSync(path.dirname(target));

    if (isPathOutside(realRoot, realParent)) {
      return "symlink-parent-escape";
    }

    return null;
  } catch {
    return "realpath-escape";
  }
}

function realTargetEscapeReason(target: string, realRoot: string) {
  try {
    const realTarget = fs.realpathSync(target);

    return isPathOutside(realRoot, realTarget) ? "path-escape" : null;
  } catch {
    return "realpath-escape";
  }
}

function issueEntry(
  relative: string,
  reason: string,
  issues: EnvironmentWorktreeIssue[]
) {
  issues.push({ path: relative, reason });
  const entry: WorktreeEntry = {
    path: relative,
    kind: "issue",
    hash: null,
    reason,
  };

  return entry;
}

/**
 * 确认 / 验收时的摘要迁移与条目完整性检查：旧版本摘要（例如未记录
 * `digestVersion` 的 v1 manifest）必须整链重新生成，不能只复用哈希。
 */
export function evaluateWorktreeRevalidation(
  recordedWorktree: WorktreeRevalidationSnapshot | null | undefined,
  currentWorktree: WorktreeRevalidationSnapshot | null | undefined
) {
  const problems: WorktreeRevalidationIssue[] = [];

  for (const [stage, worktree] of [
    ["manifest", recordedWorktree],
    ["current", currentWorktree],
  ] as const) {
    if (!worktree) {
      continue;
    }

    const digestVersion: unknown = Reflect.get(worktree, "digestVersion");
    const version = typeof digestVersion === "string" ? digestVersion : null;

    if (version !== WORKTREE_DIGEST_VERSION) {
      problems.push({
        stage,
        field: "digestVersion",
        expected: WORKTREE_DIGEST_VERSION,
        actual: version,
        path: null,
        code: "worktree-digest-version-mismatch",
        reason:
          "worktree digest evidence must use cj-worktree-v2 and regenerate the full evidence chain",
      });
    }

    const issues: unknown = Reflect.get(worktree, "issues");

    if (Array.isArray(issues)) {
      for (const entry of issues) {
        if (typeof entry !== "object" || entry === null) {
          problems.push({
            stage,
            field: "issues",
            expected: null,
            actual: null,
            path: null,
            code: "worktree-entry-issue",
            reason: "worktree entry issue",
          });
          continue;
        }

        const pathValue: unknown = Reflect.get(entry, "path");
        const reasonValue: unknown = Reflect.get(entry, "reason");

        problems.push({
          stage,
          field: "issues",
          expected: null,
          actual: null,
          path: typeof pathValue === "string" ? pathValue : null,
          code: "worktree-entry-issue",
          reason:
            typeof reasonValue === "string"
              ? reasonValue
              : "worktree entry issue",
        });
      }
    }
  }

  return problems;
}

function isPathOutside(root: string, target: string) {
  const relative = path.relative(root, target);

  return (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  );
}

function failedEntry(
  relative: string,
  operation: string,
  errorCode: string,
  issues: EnvironmentWorktreeIssue[]
) {
  return issueEntry(relative, `${operation}:${errorCode}`, issues);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function fsErrorCode(error: unknown) {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code: unknown = Reflect.get(error, "code");

    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }

  return "error";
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

  if (inside.failure) {
    return unavailable(inside.failure);
  }

  if (inside.status !== 0) {
    return unavailable(
      /not a git repository/i.test(inside.stderr)
        ? "not-a-git-repository"
        : `git-rev-parse-failed:${String(inside.status)}`
    );
  }

  if (inside.stdout.trim() !== "true") {
    return unavailable("not-a-git-work-tree");
  }

  const commit = git(cwd, ["rev-parse", "HEAD"]);
  const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const status = git(cwd, ["status", "--porcelain"]);
  const failureReason = firstFailure(commit, branch, status);

  const fingerprint: EnvironmentGit = {
    available: true,
    commit: commit.ok ? commit.value || null : null,
    branch: branch.ok ? branch.value || null : null,
    dirty: status.ok ? status.value.length > 0 : null,
    reason: failureReason ?? (commit.ok && commit.value ? null : "no-commits"),
  };

  return fingerprint;
}

function firstFailure(
  commit: GitTextResult,
  branch: GitTextResult,
  status: GitTextResult
) {
  if (!commit.ok) {
    return commit.reason === "no-commits" ? null : commit.reason;
  }

  if (!branch.ok) {
    return branch.reason;
  }

  if (!status.ok) {
    return status.reason;
  }

  return null;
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

type GitTextResult =
  | { ok: true; value: string }
  | { ok: false; reason: string };

function spawnGit(cwd: string, args: readonly string[]) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf-8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
  });

  return {
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    status: result.status,
    failure: spawnFailure(result.error),
  };
}

function spawnFailure(error: Error | undefined) {
  if (!error) {
    return null;
  }

  const code =
    "code" in error && typeof error.code === "string" ? error.code : "";

  switch (code) {
    case "ENOENT": {
      return "git-command-unavailable";
    }
    case "EACCES": {
      return "git-command-not-executable";
    }
    case "ETIMEDOUT": {
      return "git-command-timeout";
    }
    case "ENOBUFS": {
      return "git-output-truncated";
    }
    default: {
      return code ? `git-command-failed:${code}` : "git-command-failed";
    }
  }
}

function git(cwd: string, args: readonly string[]) {
  const result = spawnGit(cwd, args);

  if (result.failure) {
    const failure: GitTextResult = { ok: false, reason: result.failure };

    return failure;
  }

  if (result.status !== 0) {
    const reason =
      /unknown revision|needed a single revision|bad revision/i.test(
        result.stderr
      )
        ? "no-commits"
        : `git-command-failed:${String(result.status)}`;
    const failure: GitTextResult = { ok: false, reason };

    return failure;
  }

  const success: GitTextResult = { ok: true, value: result.stdout.trim() };

  return success;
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

function declaredVersion(packageJson: JsonRecord | null, name: string) {
  if (!packageJson) {
    return null;
  }

  return (
    stringOrNull(dependenciesOf(packageJson, "devDependencies")[name]) ??
    stringOrNull(dependenciesOf(packageJson, "dependencies")[name]) ??
    null
  );
}

function resolveInstalledVersion(cwd: string, name: string) {
  let directory = path.resolve(cwd);
  const relativePath = path.join(
    "node_modules",
    ...name.split("/"),
    "package.json"
  );

  for (;;) {
    const candidate = path.join(directory, relativePath);

    if (fs.existsSync(candidate)) {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(candidate, "utf-8"));

        if (
          isRecord(parsed) &&
          typeof parsed.version === "string" &&
          parsed.version
        ) {
          return {
            version: parsed.version,
            source: "installed" as const,
            path: normalizePath(path.relative(path.resolve(cwd), candidate)),
          };
        }
      } catch {
        return {
          version: null,
          source: "invalid" as const,
          path: normalizePath(path.relative(path.resolve(cwd), candidate)),
        };
      }

      return {
        version: null,
        source: "invalid" as const,
        path: normalizePath(path.relative(path.resolve(cwd), candidate)),
      };
    }

    const parent = path.dirname(directory);

    if (parent === directory) {
      return { version: null, source: "missing" as const, path: null };
    }

    directory = parent;
  }
}

function normalizePath(value: string) {
  return value.split(path.sep).join("/");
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
