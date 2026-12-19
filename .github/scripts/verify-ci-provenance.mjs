#!/usr/bin/env node

/**
 * Verify that a CD package request is bound to a successful CI run on main and
 * to the exact commit being packaged.
 *
 * The validator is intentionally pure: it reads a metadata document produced
 * by fetch-ci-provenance.mjs (or a test fixture) and fails closed on any
 * mismatch. `workflow_dispatch` must supply an explicit SHA and CI run id; it
 * never falls back to the workflow's `github.sha`.
 *
 * Exit codes: 0 verified, 1 rejected, 2 usage error.
 */

import fs from "node:fs";

const COMMIT_PATTERN = /^[0-9a-f]{40}$/u;
const RUN_ID_PATTERN = /^[1-9]\d*$/u;
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const EXPECTED_WORKFLOW_PATH = ".github/workflows/ci.yml";
const EXPECTED_BRANCH = "main";
const EXPECTED_EVENT = "push";
const REQUIRED_ARTIFACT = "vv-evidence-trusted";

function usage(message) {
  if (message) {
    console.error(message);
  }

  console.error(
    "usage: node .github/scripts/verify-ci-provenance.mjs --event <workflow_run|workflow_dispatch> --requested-sha <40-hex> --run-id <id> --main-sha <40-hex> --checkout-sha <40-hex> --metadata <file> [--repository <owner/repo>]"
  );
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    checkoutSha: null,
    event: null,
    mainSha: null,
    metadata: null,
    repository: null,
    requestedSha: null,
    runId: null,
  };

  const flags = {
    "--checkout-sha": "checkoutSha",
    "--event": "event",
    "--main-sha": "mainSha",
    "--metadata": "metadata",
    "--repository": "repository",
    "--requested-sha": "requestedSha",
    "--run-id": "runId",
  };

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const key = flags[flag];

    if (!key) {
      usage(`Unknown argument: ${String(flag)}`);
    }

    if (index + 1 >= argv.length) {
      usage(`Missing value for ${flag}`);
    }

    options[key] = argv[index + 1];
    index += 1;
  }

  for (const required of [
    "--event",
    "--requested-sha",
    "--run-id",
    "--main-sha",
    "--checkout-sha",
    "--metadata",
    "--repository",
  ]) {
    const key = flags[required];

    if (!options[key]) {
      usage(`${required} is required`);
    }
  }

  if (
    options.event !== "workflow_run" &&
    options.event !== "workflow_dispatch"
  ) {
    usage("--event must be workflow_run or workflow_dispatch");
  }

  if (!COMMIT_PATTERN.test(options.requestedSha)) {
    usage("--requested-sha must be a 40-character lowercase hex SHA");
  }

  if (!COMMIT_PATTERN.test(options.mainSha)) {
    usage("--main-sha must be a 40-character lowercase hex SHA");
  }

  if (!COMMIT_PATTERN.test(options.checkoutSha)) {
    usage("--checkout-sha must be a 40-character lowercase hex SHA");
  }

  if (!RUN_ID_PATTERN.test(options.runId)) {
    usage("--run-id must be a positive integer");
  }

  if (!REPOSITORY_PATTERN.test(options.repository)) {
    usage(`Invalid --repository: ${options.repository}`);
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

function verify(options) {
  if (options.requestedSha !== options.mainSha) {
    fail(
      `Requested commit ${options.requestedSha} is not the current main tip ${options.mainSha}; refusing to package an unverified or stale commit.`
    );
  }

  if (options.checkoutSha !== options.requestedSha) {
    fail(
      `Checkout HEAD ${options.checkoutSha} does not match requested commit ${options.requestedSha}.`
    );
  }

  let metadata;

  try {
    metadata = JSON.parse(fs.readFileSync(options.metadata, "utf8"));
  } catch (error) {
    fail(
      `Cannot read CI provenance metadata ${options.metadata}: ${error.message}`
    );
  }

  if (!isObject(metadata)) {
    fail("Malformed CI provenance metadata");
  }

  const run = metadata.run;

  if (!isObject(run)) {
    fail("CI provenance metadata is missing the workflow run object");
  }

  if (String(run.id) !== options.runId) {
    fail(
      `CI run id ${String(run.id)} does not match the requested run id ${options.runId}.`
    );
  }

  if (run.status !== "completed") {
    fail(
      `CI run ${options.runId} is not completed (status=${String(run.status)}).`
    );
  }

  if (run.conclusion !== "success") {
    fail(
      `CI run ${options.runId} did not succeed (conclusion=${String(run.conclusion)}).`
    );
  }

  if (run.event !== EXPECTED_EVENT) {
    fail(
      `CI run ${options.runId} was triggered by ${String(run.event)}, expected ${EXPECTED_EVENT}.`
    );
  }

  if (run.head_branch !== EXPECTED_BRANCH) {
    fail(
      `CI run ${options.runId} tested branch ${String(run.head_branch)}, expected ${EXPECTED_BRANCH}.`
    );
  }

  if (run.head_sha !== options.requestedSha) {
    fail(
      `CI run ${options.runId} tested commit ${String(run.head_sha)}, not requested commit ${options.requestedSha}.`
    );
  }

  if (run.path !== EXPECTED_WORKFLOW_PATH) {
    fail(
      `CI run ${options.runId} belongs to workflow ${String(run.path)}, expected ${EXPECTED_WORKFLOW_PATH}.`
    );
  }

  if (
    !isObject(run.repository) ||
    typeof run.repository.full_name !== "string" ||
    !REPOSITORY_PATTERN.test(run.repository.full_name)
  ) {
    fail(
      `CI run ${options.runId} is missing its repository binding; expected ${options.repository}.`
    );
  }

  if (run.repository.full_name !== options.repository) {
    fail(
      `CI run repository ${String(run.repository.full_name)} does not match ${options.repository}.`
    );
  }

  if (
    !isObject(run.head_repository) ||
    typeof run.head_repository.full_name !== "string" ||
    !REPOSITORY_PATTERN.test(run.head_repository.full_name)
  ) {
    fail(
      `CI run ${options.runId} is missing its head repository binding; expected ${options.repository}.`
    );
  }

  if (run.head_repository.full_name !== options.repository) {
    fail(
      `CI run head repository ${String(run.head_repository.full_name)} does not match ${options.repository}.`
    );
  }

  const artifactContainer = metadata.artifacts;

  if (
    !isObject(artifactContainer) ||
    !Array.isArray(artifactContainer.artifacts)
  ) {
    fail("CI provenance metadata is missing the artifact list");
  }

  const artifact = artifactContainer.artifacts.find(
    (entry) => isObject(entry) && entry.name === REQUIRED_ARTIFACT
  );

  if (!artifact) {
    fail(
      `CI run ${options.runId} has no ${REQUIRED_ARTIFACT} artifact; refusing to package without verified CI evidence.`
    );
  }

  if (artifact.expired !== false) {
    fail(
      `CI evidence artifact ${REQUIRED_ARTIFACT} is expired or missing its expiry status.`
    );
  }

  if (
    !isObject(artifact.workflow_run) ||
    artifact.workflow_run.id === undefined ||
    artifact.workflow_run.id === null ||
    String(artifact.workflow_run.id) !== options.runId
  ) {
    fail(
      `CI evidence artifact ${REQUIRED_ARTIFACT} is not bound to run ${options.runId} (workflow_run.id=${String(artifact.workflow_run?.id)}).`
    );
  }

  console.log(
    `Verified CI provenance: event=${options.event} run=${options.runId} sha=${options.requestedSha} artifact=${REQUIRED_ARTIFACT}`
  );
}

verify(parseArgs(process.argv.slice(2)));
