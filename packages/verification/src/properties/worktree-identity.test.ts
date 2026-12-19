import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, it } from "vitest";

import { collectWorktree } from "../vv/harness/environment.js";
import {
  PROPERTY_SEEDS,
  worktreeFileContent,
  worktreeIdentityArbitrary,
} from "./generators.js";
import type { WorktreeIdentityCase } from "./generators.js";
import { propertyRequire, runProperty } from "./harness.js";

function removeEntry(target: string) {
  let stat: fs.Stats;

  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return;
    }

    throw error;
  }

  if (stat.isSymbolicLink() || stat.isFile()) {
    fs.unlinkSync(target);
    return;
  }

  fs.rmSync(target, { recursive: true, force: true });
}

function resetWorkingTree(repo: string) {
  for (const entry of fs.readdirSync(repo)) {
    if (entry === ".git") {
      continue;
    }

    removeEntry(path.join(repo, entry));
  }
}

function collectHash(repo: string, label: string) {
  const worktree = collectWorktree(repo);

  propertyRequire(
    worktree.available === true,
    `${label}: worktree unavailable: ${JSON.stringify(worktree)}`
  );
  propertyRequire(
    typeof worktree.hash === "string",
    `${label}: worktree hash missing: ${JSON.stringify(worktree)}`
  );
  propertyRequire(
    worktree.issues === undefined || worktree.issues.length === 0,
    `${label}: unexpected worktree issues: ${JSON.stringify(worktree.issues)}`
  );
  propertyRequire(
    worktree.files === 1,
    `${label}: expected exactly one worktree entry, got ${JSON.stringify(worktree)}`
  );

  return worktree.hash;
}

function writeEntry(
  repo: string,
  relative: string,
  kind: "file" | "symlink",
  fileContent: string,
  linkText: string
) {
  const target = path.join(repo, relative);

  fs.mkdirSync(path.dirname(target), { recursive: true });

  if (kind === "file") {
    fs.writeFileSync(target, fileContent, "utf8");
  } else {
    fs.symlinkSync(linkText, target);
  }
}

function checkWorktreeIdentityCase(
  repo: string,
  outsidePath: string,
  input: WorktreeIdentityCase
) {
  resetWorkingTree(repo);
  const effectiveLinkText = input.outsideTarget ? outsidePath : input.linkText;
  const fileContent = worktreeFileContent(input, effectiveLinkText);
  const targetPath = path.join(repo, input.pathName);
  const label = JSON.stringify({
    input,
    effectiveLinkText,
    fileContent,
  });

  if (input.outsideTarget) {
    fs.writeFileSync(outsidePath, "outside-v1", "utf8");
  }

  writeEntry(
    repo,
    input.pathName,
    input.initialKind,
    fileContent,
    effectiveLinkText
  );

  const hashA = collectHash(repo, `state A ${label}`);
  const hashARepeat = collectHash(repo, `state A repeat ${label}`);

  propertyRequire(
    hashARepeat === hashA,
    `equivalent recompute drifted for ${label}: ${hashA} != ${hashARepeat}`
  );

  if (input.initialKind === "symlink" && input.outsideTarget) {
    fs.writeFileSync(outsidePath, "outside-v2", "utf8");
    const hashOutsideChanged = collectHash(repo, `state A outside ${label}`);

    propertyRequire(
      hashOutsideChanged === hashA,
      `symlink digest must not follow outside target for ${label}: ${hashA} != ${hashOutsideChanged}`
    );
  }

  removeEntry(targetPath);

  if (input.swapKind) {
    const swappedKind = input.initialKind === "file" ? "symlink" : "file";

    writeEntry(
      repo,
      input.pathName,
      swappedKind,
      fileContent,
      effectiveLinkText
    );
  } else if (input.initialKind === "file") {
    writeEntry(
      repo,
      input.pathName,
      "file",
      `${fileContent}-changed`,
      effectiveLinkText
    );
  } else {
    writeEntry(
      repo,
      input.pathName,
      "symlink",
      fileContent,
      `${effectiveLinkText}-changed`
    );
  }

  const hashB = collectHash(repo, `state B ${label}`);
  const hashBRepeat = collectHash(repo, `state B repeat ${label}`);

  propertyRequire(
    hashBRepeat === hashB,
    `equivalent recompute drifted for state B ${label}: ${hashB} != ${hashBRepeat}`
  );

  if (input.swapKind) {
    propertyRequire(
      hashB !== hashA,
      `entry type swap must change worktree digest for ${label}: both ${hashA}`
    );
  } else {
    propertyRequire(
      hashB !== hashA,
      `file bytes or link text change must change worktree digest for ${label}: both ${hashA}`
    );
  }

  const stateBIsSymlink = input.swapKind
    ? input.initialKind === "file"
    : input.initialKind === "symlink";

  if (stateBIsSymlink && input.outsideTarget) {
    fs.writeFileSync(outsidePath, "outside-v3", "utf8");
    const hashOutsideChanged = collectHash(repo, `state B outside ${label}`);

    propertyRequire(
      hashOutsideChanged === hashB,
      `symlink digest must not follow outside target for ${label}: ${hashB} != ${hashOutsideChanged}`
    );
  }
}

describe("property: worktree identity clarity", () => {
  it("distinguishes entry types, link text and file bytes while keeping recompute stable", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "cj-property-worktree-")
    );
    const repo = path.join(root, "repo");
    const outsidePath = path.join(root, "outside.js");

    try {
      fs.mkdirSync(repo, { recursive: true });
      // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
      execFileSync("git", ["init", "-q"], { cwd: repo });

      await runProperty({
        name: "worktree-identity",
        seed: PROPERTY_SEEDS.worktreeIdentity,
        arbitrary: worktreeIdentityArbitrary,
        sampleTimeoutMs: 3_000,
        totalBudgetMs: 60_000,
        predicate(input) {
          checkWorktreeIdentityCase(repo, outsidePath, input);
        },
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);
});
