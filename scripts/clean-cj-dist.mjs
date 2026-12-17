import crypto from "node:crypto";
import fs from "node:fs";
import { lstat, mkdtemp, open, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("../packages/cj/", import.meta.url));
const distRoot = path.join(packageRoot, "dist");
const lockPath = path.join(packageRoot, ".cj-dist-build.lock");
const TEMP_PREFIXES = [".cj-dist-stage-", ".cj-dist-swap-", ".cj-dist-trash-"];

const state = {
  lockToken: null,
  lockOwned: false,
  trashDir: null,
};

function readLockOwner() {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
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
      const handle = await open(lockPath, "wx", 0o600);

      try {
        await handle.writeFile(
          JSON.stringify({
            pid: process.pid,
            token,
            script: "clean-cj-dist",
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
          `clean refused: another build is active (pid ${owner.pid})`,
          { cause: error }
        );
      }

      await rm(lockPath, { force: true });
    }
  }

  throw new Error("clean refused: could not acquire dist build lock");
}

async function releaseLock() {
  if (!state.lockOwned) {
    return;
  }

  const owner = readLockOwner();

  if (!owner || owner.token === state.lockToken) {
    await rm(lockPath, { force: true }).catch(() => null);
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
      fs.rmSync(lockPath, { force: true });
    } catch {
      // Lock cleanup is best effort on termination.
    }
  }

  state.lockOwned = false;
  state.lockToken = null;
}

async function removeEntry(entryPath) {
  const info = await lstat(entryPath);
  await rm(entryPath, { force: true, recursive: info.isDirectory() });
}

async function recoverTempArtifacts() {
  let names;

  try {
    names = await readdir(packageRoot);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return;
    }

    throw error;
  }

  for (const name of names) {
    if (!TEMP_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      continue;
    }

    await removeEntry(path.join(packageRoot, name));
  }
}

async function cleanDist() {
  const expectedDist = path.join(path.resolve(packageRoot), "dist");

  if (path.resolve(distRoot) !== expectedDist) {
    throw new Error(`refusing to clean unexpected path: ${distRoot}`);
  }

  const info = await lstat(distRoot).catch((error) => {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return null;
    }

    throw error;
  });

  if (!info) {
    return;
  }

  const trashDir = await mkdtemp(path.join(packageRoot, ".cj-dist-trash-"));

  state.trashDir = trashDir;

  try {
    await rename(distRoot, path.join(trashDir, "dist"));
    await rm(trashDir, { force: true, recursive: true });
    state.trashDir = null;
  } catch (error) {
    if (state.trashDir) {
      await rm(state.trashDir, { force: true, recursive: true }).catch(
        () => null
      );
      state.trashDir = null;
    }

    throw error;
  }
}

function cleanupSync() {
  if (state.trashDir) {
    try {
      fs.rmSync(state.trashDir, { force: true, recursive: true });
    } catch {
      // Cleanup is best effort on termination.
    }
    state.trashDir = null;
  }

  releaseLockSync();
}

async function main() {
  await acquireLock();

  const signalHandlers = new Map();

  const handleSignal = (signal) => {
    cleanupSync();
    process.removeListener(signal, signalHandlers.get(signal));
    signalHandlers.delete(signal);

    try {
      process.kill(process.pid, signal);
    } catch {
      process.exitCode = 1;
    }
  };

  try {
    for (const signal of ["SIGINT", "SIGTERM"]) {
      const handler = () => handleSignal(signal);

      signalHandlers.set(signal, handler);
      process.on(signal, handler);
    }

    await recoverTempArtifacts();
    await cleanDist();
  } finally {
    for (const [signal, handler] of signalHandlers) {
      process.removeListener(signal, handler);
    }

    await releaseLock();
  }
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
