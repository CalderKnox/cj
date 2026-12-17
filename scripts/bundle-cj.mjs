import crypto from "node:crypto";
import fs from "node:fs";
import {
  chmod,
  cp,
  lstat,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { build } from "rolldown";

const root = fileURLToPath(new URL("../", import.meta.url));
const packageRoot = path.join(root, "packages/cj");
const compiledRoot = path.join(packageRoot, "dist/tsc");
const outputRoot = path.join(packageRoot, "dist");
const LOCK_PATH = path.join(packageRoot, ".cj-dist-build.lock");

const PRIVATE_IMPORT_PATTERNS = [
  /\bfrom\s*["'`]@cj\//,
  /\bimport\s*["'`]@cj\//,
  /\bimport\s*\(\s*["'`]@cj\//,
  /\bexport\s*["'`]@cj\//,
  /\brequire\s*\(\s*["'`]@cj\//,
];

const SHEBANG_PATTERN = /^#![^\r\n]*(?:\r?\n|$)/;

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
 * @param {string} source Module source text.
 * @returns {string} Source without its leading shebang line.
 */
export function stripShebang(source) {
  return source.replace(SHEBANG_PATTERN, "");
}

/**
 * Find a private `@cj/*` workspace import in a bundled JavaScript source.
 *
 * @param {string} source Bundled JavaScript source.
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
 * @param {readonly { file: string; source: string }[]} modules Bundled modules to scan.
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

async function listJavaScriptFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      files.push(...(await listJavaScriptFiles(entryPath)));
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      files.push(entryPath);
    } else if (entry.isSymbolicLink()) {
      throw new Error(`refusing symlink in bundle output: ${entryPath}`);
    }
  }

  return files;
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

  for (const file of await listJavaScriptFiles(stageDir)) {
    modules.push({
      file: path.relative(stageDir, file),
      source: await readFile(file, "utf8"),
    });
  }

  assertNoPrivateWorkspaceImports(modules);
  await chmod(cliPath, 0o755);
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

  if (state.swapDir) {
    await rm(state.swapDir, { force: true, recursive: true }).catch(() => null);
    state.swapDir = null;
    state.backupPath = null;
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

  for (const directory of [state.stageDir, state.swapDir]) {
    if (directory && !(directory === state.swapDir && state.movedOld)) {
      try {
        fs.rmSync(directory, { force: true, recursive: true });
      } catch {
        // Cleanup is best effort on termination.
      }
    }
  }

  state.stageDir = null;
  state.swapDir = null;
}

function readLockOwner() {
  try {
    const raw = fs.readFileSync(LOCK_PATH, "utf8");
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

async function acquireLock() {
  const token = crypto.randomUUID();

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(LOCK_PATH, "wx", 0o600);

      try {
        await handle.writeFile(
          JSON.stringify({
            pid: process.pid,
            token,
            script: "bundle-cj",
            createdAt: new Date().toISOString(),
          }),
          "utf8"
        );
      } finally {
        await handle.close();
      }

      state.lockToken = token;
      state.lockOwned = true;
      return token;
    } catch (error) {
      if (!error || typeof error !== "object" || error.code !== "EEXIST") {
        throw error;
      }

      const owner = readLockOwner();

      if (owner && isProcessAlive(owner.pid)) {
        throw new Error(
          `bundle build refused: another build is active (pid ${owner.pid})`,
          { cause: error }
        );
      }

      await rm(LOCK_PATH, { force: true });
    }
  }

  throw new Error("bundle build refused: could not acquire dist build lock");
}

async function releaseLock() {
  if (!state.lockOwned) {
    return;
  }

  const owner = readLockOwner();

  if (!owner || owner.token === state.lockToken) {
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

  if (!owner || owner.token === state.lockToken) {
    try {
      fs.rmSync(LOCK_PATH, { force: true });
    } catch {
      // Lock cleanup is best effort on termination.
    }
  }

  state.lockOwned = false;
  state.lockToken = null;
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

async function buildAndSwap(compiledCli, cliPath, indexPath) {
  await recoverStaleEntries();

  const stageDir = await mkdtemp(path.join(packageRoot, ".cj-dist-stage-"));

  await chmod(stageDir, 0o755);
  state.stageDir = stageDir;

  try {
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
        id === "oxlint" ||
        id === "z3-solver",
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
    await cp(compiledRoot, path.join(stageDir, "tsc"), { recursive: true });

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

    if (hadOutput) {
      await rename(outputRoot, backupPath);
      state.movedOld = true;
    }

    try {
      await rename(stageDir, outputRoot);
      state.installedNew = true;
      state.stageDir = null;
    } catch (error) {
      if (state.movedOld) {
        await rename(backupPath, outputRoot).catch(() => null);
        state.movedOld = false;
      }

      throw error;
    }
  } finally {
    await cleanupTempArtifacts();
  }
}

async function main() {
  const { cliPath, indexPath, compiledCli } = await validateInputs();

  await acquireLock();

  let signalHandlersInstalled = false;
  const signalHandlers = new Map();

  try {
    await assertOutputRootSafe();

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
