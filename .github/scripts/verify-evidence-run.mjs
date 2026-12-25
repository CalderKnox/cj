#!/usr/bin/env node

/**
 * Shared V&V evidence freshness and manifest binding check.
 *
 * Extracted from the reusable CI workflow so the trusted and candidate paths
 * cannot drift. The script uses only Node builtins and never invokes a shell,
 * which keeps it usable from the PATH-reset / absolute-node steps.
 *
 * Modes:
 *   invocation  Bind the single evidence run to the start of this workflow
 *               invocation (run-id timestamp within the invocation window).
 *   clean       Require a fresh run (within the 24h freshness window) on an
 *               independent clean runner that did not execute the producer.
 *
 * Both modes require a complete six-stage evidence chain: the manifest must
 * declare all six stages in order, every declared stage artifact must be
 * present as a regular file, and the cumulative hash chain must cover them.
 *
 * Exit codes: 0 valid (prints the run id), 1 invalid evidence, 2 usage error.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const HASH_PATTERN = /^[0-9a-f]{64}$/u;
const RUN_ID_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/u;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const WORKTREE_DIGEST_VERSION = "cj-worktree-v2";
const STAGE_ORDER = [
  "detect",
  "test",
  "verify",
  "evaluate",
  "confirm",
  "accept",
];
const STAGE_FILES = {
  detect: "01-detect.json",
  test: "02-test.json",
  verify: "03-verify.json",
  evaluate: "04-evaluate.json",
  confirm: "05-confirm.json",
  accept: "06-accept.json",
};
const STAGE_EVIDENCE_KEYS = new Set([
  "schemaVersion",
  "stage",
  "payloadHash",
  "chainHash",
  "artifact",
  "writtenAt",
  "worktreeDigestVersion",
]);
const DEFAULT_SKEW_MS = 60_000;
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function usage(message) {
  if (message) {
    console.error(message);
  }

  console.error(
    "usage: node .github/scripts/verify-evidence-run.mjs --reports-dir <dir> --mode <invocation|clean> [--start-epoch <seconds>] [--expected-commit <40-hex>] [--max-age-seconds <n>] [--skew-seconds <n>]"
  );
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    expectedCommit: null,
    maxAgeMs: DEFAULT_MAX_AGE_MS,
    mode: null,
    reportsDir: null,
    skewMs: DEFAULT_SKEW_MS,
    startEpoch: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];

    if (!flag?.startsWith("--")) {
      usage(`Unexpected argument: ${String(flag)}`);
    }

    if (index + 1 >= argv.length) {
      usage(`Missing value for ${flag}`);
    }

    const value = argv[index + 1];

    index += 1;

    switch (flag) {
      case "--reports-dir": {
        options.reportsDir = value;
        break;
      }
      case "--mode": {
        options.mode = value;
        break;
      }
      case "--start-epoch": {
        options.startEpoch = value;
        break;
      }
      case "--expected-commit": {
        options.expectedCommit = value;
        break;
      }
      case "--max-age-seconds": {
        const seconds = Number(value);

        if (!Number.isFinite(seconds) || seconds <= 0) {
          usage(`Invalid --max-age-seconds: ${value}`);
        }

        options.maxAgeMs = seconds * 1000;
        break;
      }
      case "--skew-seconds": {
        const seconds = Number(value);

        if (!Number.isFinite(seconds) || seconds < 0) {
          usage(`Invalid --skew-seconds: ${value}`);
        }

        options.skewMs = seconds * 1000;
        break;
      }
      default: {
        usage(`Unknown option: ${flag}`);
      }
    }
  }

  if (!options.reportsDir) {
    usage("--reports-dir is required");
  }

  if (options.mode !== "invocation" && options.mode !== "clean") {
    usage("--mode must be invocation or clean");
  }

  if (options.mode === "invocation" && options.startEpoch === null) {
    usage("--start-epoch is required in invocation mode");
  }

  if (
    options.expectedCommit !== null &&
    !/^[0-9a-f]{40}$/u.test(options.expectedCommit)
  ) {
    usage("--expected-commit must be a 40-character lowercase hex SHA");
  }

  return options;
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isSha256(value) {
  return typeof value === "string" && HASH_PATTERN.test(value);
}

function isIsoTimestamp(value) {
  return (
    typeof value === "string" &&
    ISO_TIMESTAMP_PATTERN.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function requireNonEmptyString(record, key, context, prefix = "") {
  const value = record[key];

  if (typeof value !== "string" || value.trim() === "") {
    fail(`${context}: ${prefix}${key} must be a non-empty string`);
  }
}

function validateManifestStages(stages, context) {
  if (!Array.isArray(stages) || stages.length === 0) {
    fail(
      `${context}: stages must be a non-empty unique list of known stages in order`
    );
  }

  let previous = -1;
  const seen = new Set();

  for (const stage of stages) {
    if (typeof stage !== "string" || !STAGE_ORDER.includes(stage)) {
      fail(
        `${context}: stages must be a non-empty unique list of known stages in order`
      );
    }

    if (seen.has(stage)) {
      fail(`${context}: stages contains duplicate stage ${stage}`);
    }

    seen.add(stage);
    const index = STAGE_ORDER.indexOf(stage);

    if (index <= previous) {
      fail(`${context}: stages must follow STAGE_ORDER`);
    }

    previous = index;
  }
}

function validateManifestOptions(options, context) {
  if (!isObject(options)) {
    fail(`${context}: options must be an object`);
  }

  if (typeof options.updateBaseline !== "boolean") {
    fail(`${context}: options.updateBaseline must be a boolean`);
  }

  for (const key of ["baseline", "approver", "note"]) {
    const value = options[key];

    if (value !== null && typeof value !== "string") {
      fail(`${context}: options.${key} must be a string or null`);
    }
  }
}

function validateManifestEnvironment(environment, contentHash, context) {
  if (!isObject(environment)) {
    fail(`${context}: environment must be an object`);
  }

  for (const key of ["node", "platform", "arch"]) {
    if (typeof environment[key] !== "string") {
      fail(`${context}: environment.${key} must be a string`);
    }
  }

  if (
    environment.timezone !== null &&
    typeof environment.timezone !== "string"
  ) {
    fail(`${context}: environment.timezone must be a string or null`);
  }

  const packageInfo = environment.package;

  if (!isObject(packageInfo)) {
    fail(`${context}: environment.package must be an object`);
  }

  for (const key of ["name", "version"]) {
    const value = packageInfo[key];

    if (value !== null && typeof value !== "string") {
      fail(`${context}: environment.package.${key} must be a string or null`);
    }
  }

  if (!isObject(environment.toolVersions)) {
    fail(`${context}: environment.toolVersions must be an object`);
  }

  const git = environment.git;

  if (!isObject(git)) {
    fail(`${context}: environment.git must be an object`);
  }

  if (git.available !== true) {
    fail(`${context}: environment.git.available must be true`);
  }

  if (typeof git.commit !== "string" || git.commit === "") {
    fail(`${context}: environment.git.commit must be a non-empty string`);
  }

  if (git.branch !== null && typeof git.branch !== "string") {
    fail(`${context}: environment.git.branch must be a string or null`);
  }

  if (git.dirty !== null && typeof git.dirty !== "boolean") {
    fail(`${context}: environment.git.dirty must be a boolean or null`);
  }

  if (
    git.reason !== undefined &&
    git.reason !== null &&
    typeof git.reason !== "string"
  ) {
    fail(`${context}: environment.git.reason must be a string or null`);
  }

  const worktree = environment.worktree;

  if (!isObject(worktree)) {
    fail(`${context}: environment.worktree must be an object`);
  }

  if (worktree.available !== true) {
    fail(`${context}: environment.worktree.available must be true`);
  }

  if (worktree.digestVersion !== WORKTREE_DIGEST_VERSION) {
    fail(`Malformed V&V manifest worktree digest version in ${context}`);
  }

  if (!isSha256(worktree.hash)) {
    fail(`${context}: environment.worktree.hash must be a sha256 hex digest`);
  }

  if (worktree.hash !== contentHash) {
    fail(`${context}: environment.worktree.hash must match contentHash`);
  }

  if (
    typeof worktree.files !== "number" ||
    !Number.isInteger(worktree.files) ||
    worktree.files < 0
  ) {
    fail(
      `${context}: environment.worktree.files must be a non-negative integer`
    );
  }

  if (
    worktree.reason !== undefined &&
    worktree.reason !== null &&
    typeof worktree.reason !== "string"
  ) {
    fail(`${context}: environment.worktree.reason must be a string or null`);
  }

  if (worktree.issues !== undefined && !Array.isArray(worktree.issues)) {
    fail(`${context}: environment.worktree.issues must be an array`);
  }
}

function validateManifestCases(cases, context) {
  if (!Array.isArray(cases)) {
    fail(`${context}: cases must be an array`);
  }

  const ids = new Set();

  for (const [index, entry] of cases.entries()) {
    if (!isObject(entry)) {
      fail(`${context}: cases[${index}] must be an object`);
    }

    const prefix = `cases[${index}].`;

    requireNonEmptyString(entry, "id", context, prefix);
    const id = entry.id;

    if (ids.has(id)) {
      fail(`${context}: ${prefix}id must be unique`);
    }

    ids.add(id);
    requireNonEmptyString(entry, "kind", context, prefix);

    if (!isSha256(entry.inputHash)) {
      fail(`${context}: ${prefix}inputHash must be a sha256 hex digest`);
    }

    if (!isSha256(entry.optionsHash)) {
      fail(`${context}: ${prefix}optionsHash must be a sha256 hex digest`);
    }

    if (!isObject(entry.capabilities)) {
      fail(`${context}: ${prefix}capabilities must be an object`);
    }
  }
}

function validateManifestSchema(manifest, runDir) {
  const context = `Invalid V&V manifest schema in ${runDir}`;

  if (manifest.schemaVersion !== 1) {
    fail(`${context}: schemaVersion must be 1`);
  }

  requireNonEmptyString(manifest, "runId", context);
  requireNonEmptyString(manifest, "command", context);
  requireNonEmptyString(manifest, "cwd", context);

  if (
    !isIsoTimestamp(manifest.startedAt) ||
    !isIsoTimestamp(manifest.writtenAt)
  ) {
    fail(`${context}: startedAt and writtenAt must be ISO timestamps`);
  }

  if (
    !isSha256(manifest.configHash) ||
    !isSha256(manifest.corpusHash) ||
    !isSha256(manifest.contentHash)
  ) {
    fail(
      `${context}: configHash, corpusHash and contentHash must be sha256 hex digests`
    );
  }

  if (typeof manifest.strict !== "boolean") {
    fail(`${context}: strict must be a boolean`);
  }

  validateManifestStages(manifest.stages, context);
  validateManifestOptions(manifest.options, context);
  validateManifestEnvironment(
    manifest.environment,
    manifest.contentHash,
    context
  );
  validateManifestCases(manifest.cases, context);
}

function sha256(text) {
  return crypto
    .createHash("sha256")
    .update(String(text), "utf-8")
    .digest("hex");
}

function normalizeJson(value) {
  if (Array.isArray(value)) {
    return value.map((entry) => normalizeJson(entry));
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((key) => value[key] !== undefined)
        .map((key) => [key, normalizeJson(value[key])])
    );
  }

  return value;
}

function hashJson(value) {
  return sha256(JSON.stringify(normalizeJson(value)));
}

function payloadHash(artifact) {
  const entries = Object.entries(artifact).filter(
    ([key]) => key !== "evidence"
  );

  return hashJson(Object.fromEntries(entries));
}

function verifyConfirmChainRecord(artifact, genesis, chain, steps) {
  const record = artifact.chain;

  if (!isObject(record)) {
    fail("Malformed confirm chain record: confirm.chain must be an object");
  }

  if (record.genesis !== genesis) {
    fail("Confirm chain genesis mismatch");
  }

  if (record.chainHash !== chain) {
    fail("Confirm chain head mismatch");
  }

  if (!Array.isArray(record.steps) || record.steps.length !== steps.length) {
    fail("Confirm chain steps do not match the verified upstream prefix");
  }

  for (let index = 0; index < steps.length; index++) {
    const actual = record.steps[index];
    const expected = steps[index];

    if (
      !isObject(actual) ||
      actual.stage !== expected.stage ||
      actual.payloadHash !== expected.payloadHash ||
      actual.chainHash !== expected.chainHash
    ) {
      fail(
        `Confirm chain step mismatch at index ${index}: expected ${expected.stage}`
      );
    }
  }
}

function verifyEvidenceChain(manifest, runDir) {
  const presentStages = [];

  for (const stage of STAGE_ORDER) {
    const artifactPath = path.join(runDir, STAGE_FILES[stage]);
    let stat;

    try {
      stat = fs.lstatSync(artifactPath);
    } catch {
      continue;
    }

    if (stat.isSymbolicLink() || !stat.isFile()) {
      fail(`V&V artifact is not a regular file: ${artifactPath}`);
    }

    presentStages.push(stage);
  }

  if (presentStages.length === 0) {
    fail(`No V&V stage artifacts found in evidence run: ${runDir}`);
  }

  const declaredStages = new Set(manifest.stages);
  const missingRequiredStages = STAGE_ORDER.filter(
    (stage) => !declaredStages.has(stage)
  );

  if (missingRequiredStages.length > 0) {
    fail(
      `V&V manifest stages must declare all six stages in order; missing: ${missingRequiredStages.join(", ")}`
    );
  }

  const genesis = sha256(
    `cj-vv/v1:${manifest.configHash}:${manifest.corpusHash}:${hashJson(manifest)}`
  );
  let chain = genesis;
  const verifiedSteps = [];

  for (const stage of STAGE_ORDER) {
    const artifactPath = path.join(runDir, STAGE_FILES[stage]);
    const isPresent = presentStages.includes(stage);
    const isDeclared = declaredStages.has(stage);

    if (isDeclared && !isPresent) {
      fail(`Missing declared V&V artifact: ${artifactPath}`);
    }

    if (!isDeclared && isPresent) {
      fail(`Undeclared V&V artifact in evidence run: ${artifactPath}`);
    }

    if (!isPresent) {
      continue;
    }

    let artifact;

    try {
      artifact = JSON.parse(fs.readFileSync(artifactPath, "utf-8"));
    } catch (error) {
      fail(`Cannot parse ${artifactPath}: ${error.message}`);
    }

    if (!isObject(artifact)) {
      fail(`Malformed V&V artifact: ${artifactPath}`);
    }

    const payload = payloadHash(artifact);
    const expectedChain = sha256(`${chain}:${payload}`);
    const evidence = artifact.evidence;

    if (!isObject(evidence)) {
      fail(`Malformed evidence metadata in ${artifactPath}`);
    }

    for (const key of Object.keys(evidence)) {
      if (!STAGE_EVIDENCE_KEYS.has(key)) {
        fail(
          `Malformed evidence metadata in ${artifactPath}: unknown field ${key}`
        );
      }
    }

    if (
      evidence.schemaVersion !== 1 ||
      evidence.stage !== stage ||
      evidence.artifact !== STAGE_FILES[stage] ||
      evidence.worktreeDigestVersion !== WORKTREE_DIGEST_VERSION ||
      !isSha256(evidence.payloadHash) ||
      !isSha256(evidence.chainHash) ||
      !isIsoTimestamp(evidence.writtenAt)
    ) {
      fail(`Malformed evidence metadata in ${artifactPath}`);
    }

    if (evidence.payloadHash !== payload) {
      fail(`Payload hash mismatch in ${artifactPath}`);
    }

    if (evidence.chainHash !== expectedChain) {
      fail(`Chain hash mismatch in ${artifactPath}`);
    }

    if (
      !isObject(artifact.meta) ||
      artifact.meta.configHash !== manifest.configHash ||
      artifact.meta.corpusHash !== manifest.corpusHash
    ) {
      fail(`Artifact binding mismatch in ${artifactPath}`);
    }

    if (stage === "confirm") {
      verifyConfirmChainRecord(artifact, genesis, chain, verifiedSteps);
    }

    chain = expectedChain;
    verifiedSteps.push({ stage, payloadHash: payload, chainHash: chain });
  }
}

function listRunEntries(reportsRoot) {
  let stat;

  try {
    stat = fs.lstatSync(reportsRoot);
  } catch {
    return [];
  }

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    fail(
      `V&V evidence reports directory is not a regular directory: ${reportsRoot}`
    );
  }

  return fs
    .readdirSync(reportsRoot, { withFileTypes: true })
    .map((entry) => entry.name)
    .sort();
}

function parseRunId(runId) {
  const match = RUN_ID_PATTERN.exec(runId);

  if (!match) {
    return null;
  }

  const timestamp = Date.parse(
    `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${match[7]}Z`
  );

  if (!Number.isFinite(timestamp)) {
    return null;
  }

  // Reject non-canonical calendar values (for example month 13) that the
  // Date parser would otherwise normalize into a different directory name.
  if (new Date(timestamp).toISOString().replaceAll(/[:.]/gu, "-") !== runId) {
    return null;
  }

  return timestamp;
}

function verify(options) {
  const reportsRoot = path.resolve(options.reportsDir);
  const entries = listRunEntries(reportsRoot);

  if (entries.length !== 1) {
    fail(
      `Expected exactly one V&V evidence run under ${options.reportsDir}, found ${entries.length}.`
    );
  }

  const runId = entries[0];
  const runDir = path.join(reportsRoot, runId);
  const runStat = fs.lstatSync(runDir);

  if (runStat.isSymbolicLink() || !runStat.isDirectory()) {
    fail(`V&V evidence entry is not a regular run directory: ${runDir}`);
  }

  const timestamp = parseRunId(runId);

  if (timestamp === null) {
    fail(`Invalid V&V run id: ${runId}`);
  }

  const now = Date.now();
  const skewMs = options.skewMs;

  if (options.mode === "invocation") {
    const startSeconds = Number(options.startEpoch);
    const start = startSeconds * 1000;

    if (!Number.isFinite(startSeconds) || startSeconds <= 0) {
      fail("Invalid V&V invocation start epoch");
    }

    if (timestamp < start - skewMs || timestamp > now + skewMs) {
      fail(
        `V&V run id ${runId} is not bound to this invocation (start=${Math.floor(start / 1000)}, now=${Math.floor(now / 1000)})`
      );
    }
  } else if (timestamp < now - options.maxAgeMs || timestamp > now + skewMs) {
    fail(
      `V&V run id ${runId} is not fresh for this workflow run (now=${Math.floor(now / 1000)})`
    );
  }

  const manifestPath = path.join(runDir, "run-manifest.json");

  if (!fs.existsSync(manifestPath)) {
    fail(`Missing V&V manifest in ${runDir}`);
  }

  let manifest;

  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    fail(`Cannot parse V&V manifest in ${runDir}: ${error.message}`);
  }

  if (!isObject(manifest)) {
    fail(`Malformed V&V manifest in ${runDir}`);
  }

  if (manifest.runId !== runId) {
    fail(
      `V&V manifest runId ${String(manifest.runId)} does not match directory ${runId}`
    );
  }

  const startedAt = Date.parse(manifest.startedAt);
  const writtenAt = Date.parse(manifest.writtenAt);

  if (
    !isIsoTimestamp(manifest.startedAt) ||
    !isIsoTimestamp(manifest.writtenAt) ||
    !Number.isFinite(startedAt) ||
    !Number.isFinite(writtenAt)
  ) {
    fail("Invalid V&V manifest timestamps");
  }

  if (Math.abs(startedAt - timestamp) > 1000) {
    fail(`V&V manifest startedAt does not match run id ${runId}`);
  }

  if (options.mode === "invocation") {
    const start = Number(options.startEpoch) * 1000;

    if (startedAt < start - skewMs || startedAt > now + skewMs) {
      fail(
        `V&V manifest startedAt is not bound to this invocation (start=${Math.floor(start / 1000)}, now=${Math.floor(now / 1000)})`
      );
    }

    if (writtenAt < startedAt - skewMs || writtenAt > now + skewMs) {
      fail("V&V manifest writtenAt is not bound to this invocation");
    }
  } else {
    if (startedAt < now - options.maxAgeMs || startedAt > now + skewMs) {
      fail("V&V manifest startedAt is not fresh for this workflow run");
    }

    if (writtenAt < startedAt - skewMs || writtenAt > now + skewMs) {
      fail("V&V manifest writtenAt is not plausible");
    }
  }

  if (
    !HASH_PATTERN.test(String(manifest.configHash)) ||
    !HASH_PATTERN.test(String(manifest.corpusHash))
  ) {
    fail(`Malformed V&V manifest hashes in ${runDir}`);
  }

  if (
    !isObject(manifest.environment) ||
    !isObject(manifest.environment.worktree) ||
    manifest.environment.worktree.digestVersion !== WORKTREE_DIGEST_VERSION
  ) {
    fail(`Malformed V&V manifest worktree digest version in ${runDir}`);
  }

  validateManifestSchema(manifest, runDir);
  verifyEvidenceChain(manifest, runDir);

  // Clean-runner verification always requires a clean producer worktree,
  // independent of whether an expected commit anchor was supplied.
  if (options.mode === "clean") {
    const git = manifest.environment?.git;

    if (!isObject(git) || git.dirty !== false) {
      fail("V&V manifest worktree is dirty");
    }
  }

  if (options.expectedCommit !== null) {
    const git = manifest.environment?.git;

    if (!isObject(git)) {
      fail(`Malformed V&V manifest git binding in ${runDir}`);
    }

    if (git.commit !== options.expectedCommit) {
      fail(
        `V&V manifest git commit ${String(git.commit)} does not match expected ${options.expectedCommit}`
      );
    }
  }

  process.stdout.write(`${runId}\n`);
}

verify(parseArgs(process.argv.slice(2)));
