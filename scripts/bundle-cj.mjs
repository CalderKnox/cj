import crypto from "node:crypto";
import fs from "node:fs";
import {
  chmod,
  cp,
  link,
  lstat,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { build } from "rolldown";

const root = fileURLToPath(new URL("../", import.meta.url));
const packageRoot = path.join(root, "packages/cj");
const compiledRoot = path.join(packageRoot, "dist/tsc");
const outputRoot = path.join(packageRoot, "dist");
const LOCK_PATH = path.join(packageRoot, ".cj-dist-build.lock");
const LOCK_MAX_ATTEMPTS = 6;
const LOCK_RETRY_DELAY_MS = 25;
const LOCK_UNREADABLE_GRACE_MS = 10_000;

const PRIVATE_IMPORT_PATTERNS = [
  /\bfrom\s*["'`]@cj\//,
  /\bimport\s*["'`]@cj\//,
  /\bimport\s*\(\s*["'`]@cj\//,
  /\bexport\s*["'`]@cj\//,
  /\brequire\s*\(\s*["'`]@cj\//,
];

const SHEBANG_PATTERN = /^#![^\r\n]*(?:\r?\n|$)/;

const VERIFICATION_MODULE_PATTERNS = [
  /\bPROOF_OBLIGATIONS\s*=/,
  /\bPINNED_PROBE_IDS\s*=/,
  /\bPINNED_PROBE_SET_HASH\s*=/,
  /\bPROBE_SET_HASH\s*=/,
  /\bprobeSetHashFor\b/,
  /\bvalidateProofObligationMapping\b/,
  /\bproofObligations\b/,
  /\bisolation\.host-globals\b/,
  /verify[\\/]probes[\\/]/,
  /verify[\\/]proof-obligations/,
];

const state = {
  lockToken: null,
  lockOwned: false,
  entryPath: null,
  stageDir: null,
  swapDir: null,
  backupPath: null,
  movedOld: false,
  installedNew: false,
};

/**
 * Remove a leading Node shebang before bundling.
 *
 * @param {string} source - Module source text.
 * @returns {string} Source without its leading shebang line.
 */
export function stripShebang(source) {
  return source.replace(SHEBANG_PATTERN, "");
}

/**
 * Find a private `@cj/*` workspace import in a bundled JavaScript source.
 *
 * @param {string} source - Bundled JavaScript source.
 * @returns {string | null} The matched import expression, or null when clean.
 */
export function findPrivateWorkspaceImport(source) {
  for (const pattern of PRIVATE_IMPORT_PATTERNS) {
    const match = pattern.exec(source);

    if (match) {
      return match[0];
    }
  }

  return null;
}

/**
 * Reject bundled JavaScript modules that still reference private `@cj/*` imports.
 *
 * @param {readonly { file: string; source: string }[]} modules - Bundled modules to scan.
 */
export function assertNoPrivateWorkspaceImports(modules) {
  for (const { file, source } of modules) {
    const match = findPrivateWorkspaceImport(source);

    if (match) {
      throw new Error(
        `${file} leaked a private @cj workspace import (${match})`
      );
    }
  }
}

/**
 * Find verification probe / proof-obligation code in a bundled JavaScript file.
 *
 * @param {string} source - Bundled JavaScript or source-map text.
 * @returns {string | null} The matched marker, or null when clean.
 */
export function findVerificationModuleLeak(source) {
  for (const pattern of VERIFICATION_MODULE_PATTERNS) {
    const match = pattern.exec(source);

    if (match) {
      return match[0];
    }
  }

  return null;
}

/**
 * Reject release bundles that still contain verification probe modules,
 * proof obligations or probe-set hashing code.
 *
 * @param {readonly { file: string; source: string }[]} modules - Bundled modules to scan.
 */
export function assertNoVerificationModules(modules) {
  for (const { file, source } of modules) {
    const match = findVerificationModuleLeak(source);

    if (match) {
      throw new Error(
        `${file} leaked verification probe/proof-obligation module (${match})`
      );
    }
  }
}

async function assertRegularFile(filePath, label) {
  let info;

  try {
    info = await lstat(filePath);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      throw new Error(`missing compiled input ${label}: ${filePath}`, {
        cause: error,
      });
    }

    throw error;
  }

  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(
      `compiled input ${label} is not a regular file: ${filePath}`
    );
  }
}

async function validateInputs() {
  if (
    path.resolve(outputRoot) !== path.join(path.resolve(packageRoot), "dist")
  ) {
    throw new Error(`unexpected bundle output root: ${outputRoot}`);
  }

  const rootInfo = await lstat(compiledRoot).catch((error) => {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return null;
    }

    throw error;
  });

  if (!rootInfo || !rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new Error(`missing compiled output directory: ${compiledRoot}`);
  }

  const cliPath = path.join(compiledRoot, "cli.js");
  const indexPath = path.join(compiledRoot, "index.js");

  await Promise.all([
    assertRegularFile(cliPath, "cli.js"),
    assertRegularFile(indexPath, "index.js"),
  ]);

  const [compiledCli, compiledIndex] = await Promise.all([
    readFile(cliPath, "utf8"),
    readFile(indexPath, "utf8"),
  ]);

  if (!compiledIndex.trim()) {
    throw new Error(`compiled input index.js is empty: ${indexPath}`);
  }

  return { cliPath, indexPath, compiledCli };
}

async function assertOutputRootSafe() {
  const info = await lstat(outputRoot).catch((error) => {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return null;
    }

    throw error;
  });

  if (info && (!info.isDirectory() || info.isSymbolicLink())) {
    throw new Error(
      `refusing to replace non-directory dist path: ${outputRoot}`
    );
  }
}

async function createExclusiveEntry(compiledCli) {
  const stem = `${process.pid}-${crypto.randomUUID()}`;
  const entryPath = path.join(compiledRoot, `.bundle-cli-${stem}.js`);
  const handle = await open(entryPath, "wx", 0o600);

  try {
    await handle.writeFile(stripShebang(compiledCli), "utf8");
  } catch (error) {
    await handle.close().catch(() => null);
    await rm(entryPath, { force: true }).catch(() => null);
    throw error;
  }

  await handle.close();
  state.entryPath = entryPath;

  return entryPath;
}

async function listJavaScriptFiles(directory, skipDirectory = null) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);

    if (entryPath === skipDirectory) {
      continue;
    }

    if (entry.isDirectory()) {
      files.push(...(await listJavaScriptFiles(entryPath)));
    } else if (
      entry.isFile() &&
      (entry.name.endsWith(".js") || entry.name.endsWith(".js.map"))
    ) {
      files.push(entryPath);
    } else if (entry.isSymbolicLink()) {
      throw new Error(`refusing symlink in bundle output: ${entryPath}`);
    }
  }

  return files;
}

async function validateCopiedTree(directory) {
  const entries = await readdir(directory, { withFileTypes: true });

  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    const info = await lstat(entryPath);

    if (info.isSymbolicLink()) {
      throw new Error(
        `refusing symlink in copied compiled output: ${entryPath}`
      );
    }

    if (info.isDirectory()) {
      await validateCopiedTree(entryPath);
      continue;
    }

    if (!info.isFile()) {
      throw new Error(
        `refusing non-regular file in copied compiled output: ${entryPath}`
      );
    }

    if (entry.name.startsWith(".bundle-cli")) {
      throw new Error(
        `refusing temporary bundle entry in copied compiled output: ${entryPath}`
      );
    }
  }
}

async function validateBundleOutput(stageDir) {
  const cliPath = path.join(stageDir, "cli.js");
  const indexPath = path.join(stageDir, "index.js");

  await Promise.all([
    assertRegularFile(cliPath, "bundled cli.js"),
    assertRegularFile(indexPath, "bundled index.js"),
  ]);

  const cli = await readFile(cliPath, "utf8");

  if (!cli.startsWith("#!/usr/bin/env node\n")) {
    throw new Error("bundled CLI is missing its Node shebang");
  }

  const modules = [];

  for (const file of await listJavaScriptFiles(
    stageDir,
    path.join(stageDir, "tsc")
  )) {
    modules.push({
      file: path.relative(stageDir, file),
      source: await readFile(file, "utf8"),
    });
  }

  assertNoPrivateWorkspaceImports(modules);
  assertNoVerificationModules(modules);
  await chmod(cliPath, 0o755);
}

function retainSwapBackup() {
  return state.movedOld && !state.installedNew;
}

async function cleanupTempArtifacts() {
  if (state.entryPath) {
    await rm(state.entryPath, { force: true }).catch(() => null);
    state.entryPath = null;
  }

  if (state.stageDir) {
    await rm(state.stageDir, { force: true, recursive: true }).catch(
      () => null
    );
    state.stageDir = null;
  }

  if (state.swapDir && !retainSwapBackup()) {
    await rm(state.swapDir, { force: true, recursive: true }).catch(() => null);
    state.swapDir = null;
    state.backupPath = null;
    state.movedOld = false;
  }
}

function cleanupTempArtifactsSync() {
  if (state.entryPath) {
    try {
      fs.rmSync(state.entryPath, { force: true });
    } catch {
      // Cleanup is best effort on termination.
    }
    state.entryPath = null;
  }

  if (state.movedOld && !state.installedNew && state.backupPath) {
    try {
      fs.renameSync(state.backupPath, outputRoot);
      state.movedOld = false;
    } catch {
      // Leave the backup in place if it cannot be restored synchronously.
    }
  }

  const retainSwap = retainSwapBackup();

  for (const directory of [state.stageDir, state.swapDir]) {
    if (directory && !(directory === state.swapDir && retainSwap)) {
      try {
        fs.rmSync(directory, { force: true, recursive: true });
      } catch {
        // Cleanup is best effort on termination.
      }
    }
  }

  state.stageDir = null;
  state.swapDir = retainSwap ? state.swapDir : null;
  state.backupPath = retainSwap ? state.backupPath : null;
  if (!retainSwap) {
    state.movedOld = false;
  }
}

function parseLockOwner(raw) {
  try {
    const parsed = JSON.parse(raw);

    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.token === "string" &&
      Number.isSafeInteger(parsed.pid)
    ) {
      return parsed;
    }

    return null;
  } catch {
    return null;
  }
}

function readLockOwner() {
  try {
    return parseLockOwner(fs.readFileSync(LOCK_PATH, "utf8"));
  } catch {
    return null;
  }
}

async function readLockSnapshot() {
  try {
    const info = await lstat(LOCK_PATH);
    const raw = await readFile(LOCK_PATH, "utf8");

    return {
      ino: info.ino,
      mtimeMs: info.mtimeMs,
      owner: parseLockOwner(raw),
      raw,
    };
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return null;
    }

    throw error;
  }
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(
      error && typeof error === "object" && error.code === "EPERM"
    );
  }
}

async function acquireReclaimClaim() {
  const claimPath = `${LOCK_PATH}.reclaim`;
  const token = crypto.randomUUID();

  for (let attempt = 0; attempt < 2; attempt++) {
    let handle = null;
    let created = false;

    try {
      handle = await open(claimPath, "wx", 0o600);
      created = true;
      await handle.writeFile(
        JSON.stringify({
          pid: process.pid,
          token,
          createdAt: new Date().toISOString(),
        }),
        "utf8"
      );
      await handle.sync();
      await handle.close();
      return { claimPath, token };
    } catch (error) {
      if (handle) {
        await handle.close().catch(() => null);
      }

      if (created) {
        await rm(claimPath, { force: true }).catch(() => null);
      }

      if (!error || typeof error !== "object" || error.code !== "EEXIST") {
        throw error;
      }
    }

    let info = null;
    let owner = null;
    let raw = "";

    try {
      info = await lstat(claimPath);
      raw = await readFile(claimPath, "utf8");
      owner = parseLockOwner(raw);
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      ) {
        continue;
      }

      throw error;
    }

    if (owner && isProcessAlive(owner.pid)) {
      return null;
    }

    if (!owner && Date.now() - info.mtimeMs < LOCK_UNREADABLE_GRACE_MS) {
      return null;
    }

    const current = await lstat(claimPath).catch(() => null);
    const currentRaw = await readFile(claimPath, "utf8").catch(() => null);

    if (!current || current.ino !== info.ino || currentRaw !== raw) {
      return null;
    }

    await rm(claimPath, { force: true }).catch(() => null);
  }

  return null;
}

async function releaseReclaimClaim(claim) {
  try {
    const owner = parseLockOwner(fs.readFileSync(claim.claimPath, "utf8"));

    if (owner && owner.token === claim.token) {
      await rm(claim.claimPath, { force: true }).catch(() => null);
    }
  } catch {
    // Claim cleanup is best effort; a stale claim is reclaimed by age.
  }
}

async function reclaimStaleLock(snapshot) {
  const claim = await acquireReclaimClaim();

  if (!claim) {
    return false;
  }

  const stalePath = `${LOCK_PATH}.stale-${process.pid}-${crypto.randomUUID()}`;
  let linked = false;

  try {
    try {
      // Capture the current lock inode without displacing it; EEXIST/ENOENT
      // fail closed instead of overwriting a concurrently acquired lock.
      await link(LOCK_PATH, stalePath);
      linked = true;
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        (error.code === "ENOENT" ||
          error.code === "ENOTDIR" ||
          error.code === "EEXIST")
      ) {
        return false;
      }

      throw error;
    }

    const info = await lstat(stalePath);
    const raw = await readFile(stalePath, "utf8");

    if (info.ino !== snapshot.ino || raw !== snapshot.raw) {
      return false;
    }

    const current = await lstat(LOCK_PATH).catch((error) => {
      if (
        error &&
        typeof error === "object" &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      ) {
        return null;
      }

      throw error;
    });

    if (!current || current.ino !== snapshot.ino) {
      return false;
    }

    try {
      await unlink(LOCK_PATH);
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      ) {
        return false;
      }

      throw error;
    }

    return true;
  } finally {
    if (linked) {
      await rm(stalePath, { force: true }).catch(() => null);
    }
    await releaseReclaimClaim(claim);
  }
}

async function acquireLock() {
  const token = crypto.randomUUID();

  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt++) {
    let handle = null;
    let created = false;

    try {
      handle = await open(LOCK_PATH, "wx", 0o600);
      created = true;
      await handle.writeFile(
        JSON.stringify({
          pid: process.pid,
          token,
          script: "bundle-cj",
          createdAt: new Date().toISOString(),
        }),
        "utf8"
      );
      await handle.sync();
      await handle.close();
      handle = null;
      state.lockToken = token;
      state.lockOwned = true;
      return token;
    } catch (error) {
      if (handle) {
        await handle.close().catch(() => null);
      }

      if (created) {
        await rm(LOCK_PATH, { force: true }).catch(() => null);
      }

      if (!error || typeof error !== "object" || error.code !== "EEXIST") {
        throw error;
      }
    }

    const snapshot = await readLockSnapshot();

    if (!snapshot) {
      continue;
    }

    if (snapshot.owner && isProcessAlive(snapshot.owner.pid)) {
      throw new Error(
        `bundle build refused: another build is active (pid ${snapshot.owner.pid})`
      );
    }

    if (!snapshot.owner) {
      const age = Date.now() - snapshot.mtimeMs;

      if (age < LOCK_UNREADABLE_GRACE_MS) {
        if (attempt === LOCK_MAX_ATTEMPTS - 1) {
          throw new Error(
            "bundle build refused: another build is active (unreadable dist build lock)"
          );
        }

        await delay(LOCK_RETRY_DELAY_MS);
        continue;
      }
    }

    const reclaimed = await reclaimStaleLock(snapshot);

    if (!reclaimed) {
      await delay(LOCK_RETRY_DELAY_MS);
    }
  }

  throw new Error("bundle build refused: could not acquire dist build lock");
}

async function releaseLock() {
  if (!state.lockOwned) {
    return;
  }

  const owner = readLockOwner();

  if (owner && owner.token === state.lockToken) {
    await rm(LOCK_PATH, { force: true }).catch(() => null);
  }

  state.lockOwned = false;
  state.lockToken = null;
}

function releaseLockSync() {
  if (!state.lockOwned) {
    return;
  }

  const owner = readLockOwner();

  if (owner && owner.token === state.lockToken) {
    try {
      fs.rmSync(LOCK_PATH, { force: true });
    } catch {
      // Lock cleanup is best effort on termination.
    }
  }

  state.lockOwned = false;
  state.lockToken = null;
}

async function recoverLeftoverPrevious() {
  const names = await readdir(packageRoot).catch(() => []);

  for (const name of names) {
    if (!name.startsWith(".cj-dist-swap-")) {
      continue;
    }

    const swapDir = path.join(packageRoot, name);
    const swapInfo = await lstat(swapDir).catch(() => null);

    if (!swapInfo) {
      continue;
    }

    if (!swapInfo.isDirectory() || swapInfo.isSymbolicLink()) {
      throw new Error(`refusing invalid swap directory ${swapDir}`);
    }

    const previousPath = path.join(swapDir, "previous");
    const missing = (error) =>
      error &&
      typeof error === "object" &&
      (error.code === "ENOENT" || error.code === "ENOTDIR");
    const previousInfo = await lstat(previousPath).catch((error) => {
      if (missing(error)) {
        return null;
      }

      throw error;
    });
    const outputInfo = await lstat(outputRoot).catch((error) => {
      if (missing(error)) {
        return null;
      }

      throw error;
    });

    if (previousInfo) {
      if (!previousInfo.isDirectory() || previousInfo.isSymbolicLink()) {
        throw new Error(
          `refusing to restore invalid previous dist from ${swapDir}`
        );
      }

      if (!outputInfo) {
        await rename(previousPath, outputRoot);
      }
    }

    await rm(swapDir, { force: true, recursive: true }).catch(() => null);
  }
}

async function recoverStaleEntries() {
  let names;

  try {
    names = await readdir(compiledRoot);
  } catch {
    return;
  }

  for (const name of names) {
    if (!name.startsWith(".bundle-cli-")) {
      continue;
    }

    const entryPath = path.join(compiledRoot, name);
    const info = await lstat(entryPath).catch(() => null);

    if (info && (info.isFile() || info.isSymbolicLink())) {
      await rm(entryPath, { force: true }).catch(() => null);
    }
  }
}

/**
 * Atomically install a staged dist directory with rollback on failure.
 *
 * @param {object} options - Swap parameters.
 * @param {string} options.backupPath - Destination for the previous dist.
 * @param {boolean} options.hadOutput - Whether a previous dist exists.
 * @param {string} options.outputRoot - Final dist directory.
 * @param {typeof rename} [options.renameFn] - Rename implementation.
 * @param {string} options.stageDir - Staged dist directory.
 * @param {{ movedOld: boolean, installedNew: boolean }} options.swapState - Mutable swap progress.
 * @returns {Promise<void>} Resolves after the staged dist is installed.
 */
export async function swapOutputRoot({
  backupPath,
  hadOutput,
  outputRoot: targetRoot,
  renameFn = rename,
  stageDir,
  swapState,
}) {
  if (hadOutput) {
    await renameFn(targetRoot, backupPath);
    swapState.movedOld = true;
  }

  try {
    await renameFn(stageDir, targetRoot);
    swapState.installedNew = true;
  } catch (error) {
    if (swapState.movedOld) {
      try {
        await renameFn(backupPath, targetRoot);
        swapState.movedOld = false;
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `bundle install failed and previous dist could not be restored; previous dist preserved at ${backupPath}`,
          { cause: rollbackError }
        );
      }
    }

    throw error;
  }
}

async function buildAndSwap(compiledCli, cliPath, indexPath) {
  await recoverStaleEntries();

  const stageDir = await mkdtemp(path.join(packageRoot, ".cj-dist-stage-"));
  const tscDir = path.join(stageDir, "tsc");

  await chmod(stageDir, 0o755);
  state.stageDir = stageDir;

  try {
    await cp(compiledRoot, tscDir, {
      recursive: true,
      filter: (source) =>
        source === compiledRoot ||
        !path.basename(source).startsWith(".bundle-cli"),
    });
    await validateCopiedTree(tscDir);

    const entryPath = await createExclusiveEntry(compiledCli);

    await build({
      input: {
        index: indexPath,
        cli: entryPath,
      },
      platform: "node",
      external: (id) =>
        id.startsWith("node:") ||
        id.startsWith("@babel/") ||
        id === "quickjs-wasi" ||
        id === "oxlint",
      output: {
        dir: stageDir,
        format: "esm",
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
        sourcemap: true,
        banner: (chunk) => (chunk.name === "cli" ? "#!/usr/bin/env node" : ""),
      },
    });

    await validateBundleOutput(stageDir);

    await assertRegularFile(cliPath, "compiled cli.js");

    const swapDir = await mkdtemp(path.join(packageRoot, ".cj-dist-swap-"));
    const backupPath = path.join(swapDir, "previous");

    state.swapDir = swapDir;
    state.backupPath = backupPath;
    state.movedOld = false;
    state.installedNew = false;

    let hadOutput = false;

    try {
      const existing = await lstat(outputRoot);

      if (!existing.isDirectory() || existing.isSymbolicLink()) {
        throw new Error(
          `refusing to replace non-directory dist path: ${outputRoot}`
        );
      }

      hadOutput = true;
    } catch (error) {
      if (!(error && typeof error === "object" && error.code === "ENOENT")) {
        throw error;
      }
    }

    await swapOutputRoot({
      backupPath,
      hadOutput,
      outputRoot,
      stageDir,
      swapState: state,
    });
    state.stageDir = null;
  } finally {
    await cleanupTempArtifacts();
  }
}

async function main() {
  await acquireLock();

  let signalHandlersInstalled = false;
  const signalHandlers = new Map();

  try {
    const handleSignal = (signal) => {
      cleanupTempArtifactsSync();
      releaseLockSync();
      process.removeListener(signal, signalHandlers.get(signal));
      signalHandlers.delete(signal);

      try {
        process.kill(process.pid, signal);
      } catch {
        process.exitCode = 1;
      }
    };

    for (const signal of ["SIGINT", "SIGTERM"]) {
      const handler = () => handleSignal(signal);

      signalHandlers.set(signal, handler);
      process.on(signal, handler);
    }

    signalHandlersInstalled = true;

    await assertOutputRootSafe();
    await recoverLeftoverPrevious();
    const { cliPath, indexPath, compiledCli } = await validateInputs();

    await buildAndSwap(compiledCli, cliPath, indexPath);
  } finally {
    if (signalHandlersInstalled) {
      for (const [signal, handler] of signalHandlers) {
        process.removeListener(signal, handler);
      }
      signalHandlers.clear();
    }

    await cleanupTempArtifacts();
    await releaseLock();
  }
}

function isInvokedDirectly() {
  if (!process.argv[1]) {
    return false;
  }

  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(import.meta.filename)
    );
  } catch {
    return false;
  }
}

if (isInvokedDirectly()) {
  main().catch((error) => {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 1;
  });
}
