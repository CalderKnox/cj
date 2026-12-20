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
    const rawValue = parseUsesValue(line);

    if (rawValue === null) {
      return;
    }

    const reference = extractReference(rawValue);

    if (!reference) {
      failures.push(
        `${relative}:${index + 1}: uses must reference an action (expected a local path or 40-hex commit SHA)`
      );
      return;
    }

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

// Accept quoted keys, whitespace before the colon and flow mappings so a
// malformed `uses` key cannot hide an unpinned remote action from this guard.
function parseUsesValue(line) {
  let rest = line.trimStart();

  if (rest.startsWith("-")) {
    const afterDash = rest.slice(1);

    if (!/^\s/u.test(afterDash)) {
      return null;
    }

    rest = afterDash.trimStart();
  }

  if (rest.startsWith("{")) {
    rest = rest.slice(1).trimStart();
  }

  if (rest.startsWith('"uses"') || rest.startsWith("'uses'")) {
    rest = rest.slice(6);
  } else if (rest.startsWith("uses")) {
    rest = rest.slice(4);
  } else {
    return null;
  }

  rest = rest.trimStart();

  if (!rest.startsWith(":")) {
    return null;
  }

  return rest.slice(1);
}

function extractReference(rawValue) {
  const value = rawValue.trim();

  if (value === "") {
    return "";
  }

  const quote = value[0];

  if (quote === '"' || quote === "'") {
    const end = value.indexOf(quote, 1);

    return end < 0 ? value.slice(1) : value.slice(1, end);
  }

  const match = /^[^\s#},]+/u.exec(value);

  return match?.[0] ?? "";
}

walk(path.join(root, ".github"));

if (failures.length > 0) {
  console.error("Unpinned GitHub Actions:\n");
  console.error(failures.join("\n"));
  process.exit(1);
}

console.log("All remote GitHub Actions are pinned to commit SHAs.");
