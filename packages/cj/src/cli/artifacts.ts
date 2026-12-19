import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  fsyncSync,
  lstatSync,
  openSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";

import { errorMessage } from "./write-completion.js";

const MAX_TEMP_BASENAME = 32;

/** 暂存 / 发布产物失败时的目标路径、错误与可选的审计回滚失败。 */
export interface ArtifactFailure {
  path: string;
  error: unknown;
  rollback?: RollbackFailure;
}

/** 审计回滚失败时保留的备份路径与错误。 */
export interface RollbackFailure {
  backupPath: string;
  error: Error;
}

type StageResult =
  | { ok: true; path: string }
  | { ok: false; failure: ArtifactFailure };
let artifactSequence = 0;

function resolvedSiblingTarget(targetPath: string) {
  const absolute = path.resolve(targetPath);
  const base = path.basename(absolute);
  const parent = path.dirname(absolute);

  if (base === "" || base === "." || base === "..") {
    return absolute;
  }

  try {
    return path.join(realpathSync.native(parent), base);
  } catch (error) {
    void error;
    return absolute;
  }
}

function siblingTempPath(targetPath: string, kind: string) {
  const resolved = resolvedSiblingTarget(targetPath);
  const base = path.basename(resolved).slice(0, MAX_TEMP_BASENAME);
  const suffix = `${process.pid}.${(artifactSequence++).toString(36)}.${randomBytes(8).toString("hex")}`;
  return path.join(path.dirname(resolved), `.${base}.${suffix}.${kind}`);
}

/** 忽略不存在的路径，删除临时 / 备份文件且不抛出清理错误。 */
export function removeFileQuietly(filePath: string | null) {
  if (!filePath) {
    return;
  }

  try {
    unlinkSync(filePath);
  } catch (cleanupError) {
    void cleanupError;
  }
}

function errorCode(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Node filesystem errors are untyped values
  error: unknown
) {
  if (error && typeof error === "object") {
    const code = Reflect.get(error, "code");

    if (typeof code === "string") {
      return code;
    }
  }

  return null;
}

/** 事件日志目标必须位于目录中且为不存在的普通文件或可写普通文件。 */
export function canWriteEventLog(filePath: string) {
  let parent;

  try {
    parent = statSync(path.dirname(path.resolve(filePath)));
  } catch (error) {
    void error;
    return false;
  }

  if (!parent.isDirectory()) {
    return false;
  }

  try {
    return statSync(filePath).isFile();
  } catch (error) {
    return errorCode(error) === "ENOENT";
  }
}

function ensureAbsent(filePath: string, label: string) {
  try {
    lstatSync(filePath);
  } catch (statError) {
    if (errorCode(statError) === "ENOENT") {
      return;
    }

    throw statError;
  }
  throw new Error(`${label} destination already exists: ${filePath}`);
}

/** 在目标同目录独占创建一个已刷盘的暂存文件。 */
export function stageArtifact(targetPath: string, contents: string) {
  const stagePath = siblingTempPath(targetPath, "stage");

  try {
    writeStageFile(stagePath, contents, existingTargetMode(targetPath));

    return { ok: true, path: stagePath } satisfies StageResult;
  } catch (error) {
    return {
      ok: false,
      failure: { path: targetPath, error },
    } satisfies StageResult;
  }
}

function existingTargetMode(targetPath: string) {
  try {
    return statSync(targetPath).mode & 0o777;
  } catch (statError) {
    void statError;

    return null;
  }
}

/** 独占创建并刷新暂存文件，保留已有目标文件的权限位。 */
function writeStageFile(
  stagePath: string,
  contents: string,
  mode: number | null
) {
  let handle: number | null = null;
  let created = false;

  try {
    handle = openSync(stagePath, "wx", mode ?? 0o666);
    created = true;
    writeFileSync(handle, contents, "utf8");
    fsyncSync(handle);
    closeSync(handle);
    handle = null;

    if (mode !== null) {
      chmodSync(stagePath, mode);
    }
  } catch (error) {
    if (handle !== null) {
      try {
        closeSync(handle);
      } catch (closeError) {
        void closeError;
      }
    }

    if (created) {
      removeFileQuietly(stagePath);
    }

    throw error;
  }
}

function backupExistingAudit(auditPath: string) {
  let stats;

  try {
    stats = lstatSync(auditPath);
  } catch (statError) {
    if (errorCode(statError) === "ENOENT") {
      return null;
    }
    throw statError;
  }
  if (stats.isDirectory()) {
    return null;
  }

  const backupPath = siblingTempPath(auditPath, "backup");

  ensureAbsent(backupPath, "backup");
  renameSync(auditPath, backupPath);

  return backupPath;
}

function fsyncFile(filePath: string) {
  const handle = openSync(filePath, "r+");
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

function restoreBackup(backupPath: string | null, auditPath: string) {
  if (!backupPath) {
    return null;
  }

  try {
    renameSync(backupPath, auditPath);

    return null;
  } catch (renameError) {
    const backupMode = existingTargetMode(backupPath);
    const restoreStage = siblingTempPath(auditPath, "restore");
    let created = false;

    try {
      ensureAbsent(restoreStage, "restore staging");
      created = true;
      copyFileSync(backupPath, restoreStage);

      if (backupMode !== null) {
        try {
          chmodSync(restoreStage, backupMode);
        } catch (chmodError) {
          void chmodError;
        }
      }
      fsyncFile(restoreStage);
      renameSync(restoreStage, auditPath);
      removeFileQuietly(backupPath);

      return null;
    } catch (copyError) {
      if (created) {
        removeFileQuietly(restoreStage);
      }

      return {
        backupPath,
        error: new Error(
          `rename failed (${errorMessage(renameError)}); copy failed (${errorMessage(copyError)})`,
          { cause: copyError }
        ),
      };
    }
  }
}

/** 原子替换单个产物并在失败时回滚原有审计备份。 */
export function publishStagedArtifact(stagePath: string, targetPath: string) {
  let backup: string | null = null;

  try {
    backup = backupExistingAudit(targetPath);
  } catch (error) {
    removeFileQuietly(stagePath);

    return { path: targetPath, error };
  }
  try {
    renameSync(stagePath, targetPath);
  } catch (error) {
    const rollback = restoreBackup(backup, targetPath);

    removeFileQuietly(stagePath);
    return artifactFailure(targetPath, error, rollback);
  }

  removeFileQuietly(backup);

  return null;
}

function artifactFailure(
  path: string,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- filesystem errors are carried as untrusted causes
  error: unknown,
  rollback: RollbackFailure | null
) {
  return rollback ? { path, error, rollback } : { path, error };
}

function publishStagedArtifacts(
  auditStage: string,
  auditPath: string,
  outputStage: string,
  outputPath: string
) {
  let backup: string | null = null;

  try {
    backup = backupExistingAudit(auditPath);
  } catch (error) {
    removeFileQuietly(auditStage);
    removeFileQuietly(outputStage);

    return { path: auditPath, error };
  }

  try {
    renameSync(auditStage, auditPath);
  } catch (error) {
    const rollback = restoreBackup(backup, auditPath);
    removeFileQuietly(auditStage);
    removeFileQuietly(outputStage);

    return artifactFailure(auditPath, error, rollback);
  }

  try {
    renameSync(outputStage, outputPath);
  } catch (error) {
    removeFileQuietly(auditPath);

    const rollback = restoreBackup(backup, auditPath);

    removeFileQuietly(outputStage);
    return artifactFailure(outputPath, error, rollback);
  }

  removeFileQuietly(backup);

  return null;
}

/** 先暂存审计与输出，再依次发布；输出写失败时回滚审计。 */
export function writeVerifiedArtifacts(
  outputPath: string,
  outputContents: string,
  auditPath: string,
  auditContents: string
) {
  const auditStage = stageArtifact(auditPath, auditContents);
  if (!auditStage.ok) {
    return auditStage.failure;
  }

  const outputStage = stageArtifact(outputPath, outputContents);
  if (!outputStage.ok) {
    removeFileQuietly(auditStage.path);

    return outputStage.failure;
  }

  return publishStagedArtifacts(
    auditStage.path,
    auditPath,
    outputStage.path,
    outputPath
  );
}
