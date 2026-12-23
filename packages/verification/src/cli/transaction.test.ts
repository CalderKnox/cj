import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

interface FsFailureState {
  auditPath: string | null;
  failRollbackRename: boolean;
  failRollbackCopy: boolean;
}

const fsState: FsFailureState = vi.hoisted(() => ({
  auditPath: null,
  failRollbackRename: false,
  failRollbackCopy: false,
}));

vi.mock(import("node:fs"), async (importOriginal) => {
  const actual = await importOriginal();
  const actualRenameSync = actual.renameSync;
  const actualCopyFileSync = actual.copyFileSync;

  const isRollbackRename = (
    from: Parameters<typeof actualRenameSync>[0],
    to: Parameters<typeof actualRenameSync>[1]
  ) =>
    fsState.auditPath !== null &&
    typeof from === "string" &&
    from.includes(".backup") &&
    typeof to === "string" &&
    to === fsState.auditPath;

  const isRollbackCopy = (
    source: Parameters<typeof actualCopyFileSync>[0],
    destination: Parameters<typeof actualCopyFileSync>[1]
  ) =>
    fsState.auditPath !== null &&
    typeof source === "string" &&
    source.includes(".backup") &&
    typeof destination === "string" &&
    destination.includes(".restore");

  // SAFETY: the wrapper preserves the real renameSync signature; only
  // rollback rename calls targeting the current audit are intercepted.
  const renameSync = ((
    from: Parameters<typeof actualRenameSync>[0],
    to: Parameters<typeof actualRenameSync>[1]
  ) => {
    if (fsState.failRollbackRename && isRollbackRename(from, to)) {
      throw new Error("EIO: simulated rollback rename failure");
    }

    return actualRenameSync(from, to);
  }) as typeof actualRenameSync;

  // SAFETY: the wrapper preserves the real copyFileSync signature; only
  // rollback copies targeting the current audit are intercepted.
  const copyFileSync = ((
    source: Parameters<typeof actualCopyFileSync>[0],
    destination: Parameters<typeof actualCopyFileSync>[1],
    mode?: Parameters<typeof actualCopyFileSync>[2]
  ) => {
    if (fsState.failRollbackCopy && isRollbackCopy(source, destination)) {
      throw new Error("EIO: simulated rollback copy failure");
    }

    return mode === undefined
      ? actualCopyFileSync(source, destination)
      : actualCopyFileSync(source, destination, mode);
  }) as typeof actualCopyFileSync;

  return {
    ...actual,
    default: actual.default,
    copyFileSync,
    renameSync,
  };
});

import { runCli } from "cj/cli.js";

import { makeIo } from "./fixture-io.js";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-cli-rollback-"));

afterAll(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

function createCase() {
  fsState.failRollbackRename = false;
  fsState.failRollbackCopy = false;
  const caseDirectory = fs.mkdtempSync(path.join(directory, "case-"));
  const inputPath = path.join(caseDirectory, "input.js");
  const auditPath = path.join(caseDirectory, "audit.json");
  const blockedOutput = path.join(caseDirectory, "output-as-directory");

  fs.mkdirSync(blockedOutput);
  fs.writeFileSync(
    inputPath,
    "(function () { var unused; return 13; })();",
    "utf-8"
  );
  fs.writeFileSync(auditPath, "previous-audit", "utf-8");
  fsState.auditPath = auditPath;

  return { auditPath, blockedOutput, caseDirectory, inputPath };
}

describe("verified artifact rollback", () => {
  it("restores the previous audit via copy fallback when rollback rename fails", async () => {
    const { auditPath, blockedOutput, caseDirectory, inputPath } = createCase();
    fsState.failRollbackRename = true;

    const io = makeIo();

    await expect(
      runCli(
        [inputPath, "--rebuild", "-o", blockedOutput, "--audit", auditPath],
        io
      )
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("cannot write");
    expect(fs.readFileSync(auditPath, "utf-8")).toBe("previous-audit");
    expect(
      fs
        .readdirSync(caseDirectory)
        .filter((name) => name.includes(".backup") || name.includes(".stage"))
    ).toEqual([]);
  });

  it("reports the preserved backup when rollback rename and copy both fail", async () => {
    const { auditPath, blockedOutput, caseDirectory, inputPath } = createCase();
    fsState.failRollbackRename = true;
    fsState.failRollbackCopy = true;

    const io = makeIo();

    await expect(
      runCli(
        [inputPath, "--rebuild", "-o", blockedOutput, "--audit", auditPath],
        io
      )
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("cannot write");
    expect(io.stderrText()).toContain("rollback failed");
    expect(io.stderrText()).toContain("previous audit preserved at");

    const backups = fs
      .readdirSync(caseDirectory)
      .filter((name) => name.includes(".backup"));

    expect(backups).toHaveLength(1);

    const backupPath = path.join(caseDirectory, backups[0] ?? "");

    expect(io.stderrText()).toContain(backupPath);
    expect(fs.readFileSync(backupPath, "utf-8")).toBe("previous-audit");
    expect(fs.existsSync(auditPath)).toBe(false);
  });
});
