#!/usr/bin/env node

/**
 * Enforce immutable action pins.
 *
 * Every `uses:` that references a remote action must be a full 40-character
 * commit SHA (a trailing `# vX.Y.Z` comment keeps Dependabot readable).
 * Branch names (`@main`) and version tags (`@v4`) are mutable and can change
 * what the release job executes after a tag has been cut.
 */

import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..", "..");
const failures = [];
const pattern = /^\s*(?:-\s*)?uses:\s*(\S+)/;

function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      walk(full);
      continue;
    }

    if (!/\.ya?ml$/u.test(entry.name)) {
      continue;
    }

    check(full);
  }
}

function check(file) {
  const relative = path.relative(root, file);
  const lines = fs.readFileSync(file, "utf-8").split("\n");

  lines.forEach((line, index) => {
    const match = pattern.exec(line);

    if (!match) {
      return;
    }

    const reference = match[1];

    if (reference.startsWith("./")) {
      return;
    }

    const at = reference.lastIndexOf("@");
    const pin = at === -1 ? "" : reference.slice(at + 1);

    if (!/^[0-9a-f]{40}$/u.test(pin)) {
      failures.push(
        `${relative}:${index + 1}: ${reference} (expected a 40-hex commit SHA)`
      );
    }
  });
}

walk(path.join(root, ".github"));

if (failures.length > 0) {
  console.error("Unpinned GitHub Actions:\n");
  console.error(failures.join("\n"));
  process.exit(1);
}

console.log("All remote GitHub Actions are pinned to commit SHAs.");
