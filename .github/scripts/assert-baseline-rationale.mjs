#!/usr/bin/env node

/**
 * Require a written reason when a pull request moves a V&V baseline or threshold.
 *
 * usage: node .github/scripts/assert-baseline-rationale.mjs <changed-files> <pr-body>
 *
 *   changed-files  newline-separated repository paths touched by the pull request
 *   pr-body         the pull request description
 *
 * A change is covered when it touches a path under GUARDED. The description must
 * then contain a heading that names baselines or thresholds, followed by enough
 * prose to explain the intentional change. Template comments and unchecked
 * checkboxes do not count.
 *
 * Exit codes: 0 pass, 1 missing rationale, 2 usage error.
 */

import fs from "node:fs";

const GUARDED = [
  /^packages\/verification\/src\/analysis\/loc-budget\.test\.ts$/u,
  /^packages\/verification\/src\/vv\/baselines\//u,
  /^packages\/verification\/src\/vv\/config\.json$/u,
  /^packages\/verification\/src\/vv\/config\.ts$/u,
];
const HEADING = /^#{1,6}\s/u;
const RATIONALE_HEADING = /baseline|threshold|基线|阈值/iu;
const MIN_RATIONALE_CHARS = 40;

function findCommentEnd(body, start) {
  if (body.startsWith(">", start)) {
    return start + 1;
  }

  if (body.startsWith("->", start)) {
    return start + 2;
  }

  const standard = body.indexOf("-->", start);
  const bang = body.indexOf("--!>", start);

  if (standard < 0 && bang < 0) {
    return -1;
  }

  if (standard < 0) {
    return bang + 4;
  }

  if (bang < 0) {
    return standard + 3;
  }

  return standard <= bang ? standard + 3 : bang + 4;
}

function withoutHtmlComments(body) {
  let result = "";
  let index = 0;

  while (index < body.length) {
    const open = body.indexOf("<!--", index);

    if (open < 0) {
      result += body.slice(index);
      break;
    }

    result += body.slice(index, open);

    const close = findCommentEnd(body, open + 4);

    if (close < 0) {
      break;
    }

    index = close;
  }

  return result;
}

function rationaleLength(body) {
  const lines = withoutHtmlComments(body).split("\n");
  const start = lines.findIndex(
    (line) => HEADING.test(line) && RATIONALE_HEADING.test(line)
  );

  if (start < 0) {
    return 0;
  }

  const section = [];

  for (const line of lines.slice(start + 1)) {
    if (HEADING.test(line)) {
      break;
    }

    if (/^\s*-\s*\[\s*\]/u.test(line)) {
      continue;
    }

    section.push(line);
  }

  return section.join("").replaceAll(/\s+/gu, "").length;
}

function main() {
  const [changedFile, bodyFile] = process.argv.slice(2);

  if (!changedFile || !bodyFile) {
    console.error(
      "usage: node .github/scripts/assert-baseline-rationale.mjs <changed-files> <pr-body>"
    );
    process.exit(2);
  }

  const guarded = fs
    .readFileSync(changedFile, "utf-8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => GUARDED.some((pattern) => pattern.test(line)));

  if (guarded.length === 0) {
    console.log("No baseline or threshold files changed.");
    return;
  }

  const length = rationaleLength(fs.readFileSync(bodyFile, "utf-8"));

  if (length < MIN_RATIONALE_CHARS) {
    console.error(
      `This change moves a V&V baseline or threshold:\n${guarded.map((line) => `  - ${line}`).join("\n")}\n\n` +
        `Add a section to the pull request description whose heading names the ` +
        `baseline or threshold (for example "### Baseline change: <what>") and ` +
        `explain which values moved and why the change is intentional. ` +
        `Found ${length} characters of rationale; ${MIN_RATIONALE_CHARS} are required.`
    );
    process.exit(1);
  }
}

main();
