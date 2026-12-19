import crypto from "node:crypto";
import fs from "node:fs";
import {
  link,
  lstat,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("../packages/cj/", import.meta.url));
const distRoot = path.join(packageRoot, "dist");
const lockPath = path.join(packageRoot, ".cj-dist-build.lock");
const TEMP_PREFIXES = [".cj-dist-stage-", ".cj-dist-swap-", ".cj-dist-trash-"];
const LOCK_MAX_ATTEMPTS = 6;
const LOCK_RETRY_DELAY_MS = 25;
const LOCK_UNREADABLE_GRACE_MS = 10_000;

const state = {
  lockToken: null,
  lockOwned: false,
  trashDir: null,
};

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
    return parseLockOwner(fs.readFileSync(lockPath, "utf8"));
  } catch {
    return null;
  }
}

async function readLockSnapshot() {
  try {
    const info = await lstat(lockPath);
    const raw = await fs.promises.readFile(lockPath, "utf8");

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
  const claimPath = `${lockPath}.reclaim`;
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
      raw = await fs.promises.readFile(claimPath, "utf8");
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
    const currentRaw = await fs.promises
      .readFile(claimPath, "utf8")
      .catch(() => null);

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

  const stalePath = `${lockPath}.stale-${process.pid}-${crypto.randomUUID()}`;
  let linked = false;

  try {
    try {
      // Capture the current lock inode without displacing it; EEXIST/ENOENT
      // fail closed instead of overwriting a concurrently acquired lock.
      await link(lockPath, stalePath);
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
    const raw = await fs.promises.readFile(stalePath, "utf8");

    if (info.ino !== snapshot.ino || raw !== snapshot.raw) {
      return false;
    }

    const current = await lstat(lockPath).catch((error) => {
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
      await unlink(lockPath);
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
      handle = await open(lockPath, "wx", 0o600);
      created = true;
      await handle.writeFile(
        JSON.stringify({
          pid: process.pid,
          token,
          script: "clean-cj-dist",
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
        await rm(lockPath, { force: true }).catch(() => null);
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
        `clean refused: another build is active (pid ${snapshot.owner.pid})`
      );
    }

    if (!snapshot.owner) {
      const age = Date.now() - snapshot.mtimeMs;

      if (age < LOCK_UNREADABLE_GRACE_MS) {
        if (attempt === LOCK_MAX_ATTEMPTS - 1) {
          throw new Error(
            "clean refused: another build is active (unreadable dist build lock)"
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

  throw new Error("clean refused: could not acquire dist build lock");
}

async function releaseLock() {
  if (!state.lockOwned) {
    return;
  }

  const owner = readLockOwner();

  if (owner && owner.token === state.lockToken) {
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

  if (owner && owner.token === state.lockToken) {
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
