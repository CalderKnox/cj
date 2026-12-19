#!/usr/bin/env node

/**
 * Fetch the CI workflow run and artifact metadata used by CD provenance checks.
 *
 * The output is a self-contained JSON document consumed by
 * verify-ci-provenance.mjs. Keeping the network call separate from validation
 * lets the validator be tested offline against forged/missing metadata.
 *
 * Environment: GITHUB_TOKEN or GH_TOKEN, GITHUB_REPOSITORY, optional
 * GITHUB_API_URL (defaults to https://api.github.com).
 */

import fs from "node:fs";
import path from "node:path";

const RUN_ID_PATTERN = /^[1-9]\d*$/u;
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const MAX_PAGES = 10;

function usage(message) {
  if (message) {
    console.error(message);
  }

  console.error(
    "usage: node .github/scripts/fetch-ci-provenance.mjs --run-id <id> --out <file>"
  );
  process.exit(2);
}

function parseArgs(argv) {
  const options = { out: null, runId: null };

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];

    if (flag !== "--run-id" && flag !== "--out") {
      usage(`Unknown argument: ${String(flag)}`);
    }

    if (index + 1 >= argv.length) {
      usage(`Missing value for ${flag}`);
    }

    const value = argv[index + 1];

    index += 1;

    if (flag === "--run-id") {
      options.runId = value;
    } else {
      options.out = value;
    }
  }

  if (!options.runId || !RUN_ID_PATTERN.test(options.runId)) {
    usage("--run-id must be a positive integer");
  }

  if (!options.out) {
    usage("--out is required");
  }

  return options;
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function fetchJson(url, token) {
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "cj-ci-provenance",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });

  if (!response.ok) {
    fail(`GitHub API request failed (${response.status}): ${url}`);
  }

  let payload;

  try {
    payload = await response.json();
  } catch (error) {
    fail(`GitHub API returned invalid JSON for ${url}: ${error.message}`);
  }

  if (!isObject(payload)) {
    fail(`GitHub API returned a non-object payload for ${url}`);
  }

  return payload;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
  const repository = process.env.GITHUB_REPOSITORY || "";
  let apiUrl = process.env.GITHUB_API_URL || "https://api.github.com";

  while (apiUrl.endsWith("/")) {
    apiUrl = apiUrl.slice(0, -1);
  }

  if (!token) {
    fail("GITHUB_TOKEN or GH_TOKEN is required to fetch CI provenance");
  }

  if (!REPOSITORY_PATTERN.test(repository)) {
    fail(`Invalid GITHUB_REPOSITORY: ${repository}`);
  }

  const runUrl = `${apiUrl}/repos/${repository}/actions/runs/${options.runId}`;
  const run = await fetchJson(runUrl, token);
  const artifacts = [];
  let totalCount = null;

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const pageUrl = `${apiUrl}/repos/${repository}/actions/runs/${options.runId}/artifacts?per_page=100&page=${page}`;
    const payload = await fetchJson(pageUrl, token);

    if (!Array.isArray(payload.artifacts)) {
      fail(`Malformed artifact list for CI run ${options.runId}`);
    }

    if (Number.isInteger(payload.total_count) && payload.total_count >= 0) {
      totalCount = payload.total_count;
    }

    artifacts.push(...payload.artifacts);

    if (
      payload.artifacts.length < 100 ||
      (totalCount !== null && artifacts.length >= totalCount)
    ) {
      break;
    }
  }

  if (totalCount !== null && artifacts.length < totalCount) {
    fail(
      `Incomplete artifact list for CI run ${options.runId}: got ${artifacts.length} of ${totalCount}`
    );
  }

  const outPath = path.resolve(options.out);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(
    outPath,
    `${JSON.stringify({ artifacts: { artifacts, total_count: totalCount ?? artifacts.length }, run })}\n`,
    { mode: 0o600 }
  );
  console.log(
    `Fetched CI run ${options.runId} and ${artifacts.length} artifact record(s).`
  );
}

await main();
