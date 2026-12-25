#!/usr/bin/env node

/**
 * Gate one V&V stage from the evidence produced by the `vv` job.
 *
 * The six stages share a cumulative hash chain, so they cannot be executed in
 * separate processes. The CI runs `pnpm vv` once, uploads `.vv/reports`, and
 * this script turns each stage artifact into its own checkable CI job.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// 阶段 artifact 文件名的唯一来源是
// packages/verification/src/vv/stage-order.json；这里直接读取 JSON，避免
// 断言脚本在 Node 兼容版本上依赖 TypeScript 运行时剥离。
function resolveStageOrderPath() {
  const candidates = [
    new URL(
      "../../packages/verification/src/vv/stage-order.json",
      import.meta.url
    ),
    new URL("stage-order.json", import.meta.url),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `Cannot locate stage-order.json relative to ${import.meta.url}`
  );
}

const { meta: STAGE_META, order: STAGE_ORDER } = JSON.parse(
  fs.readFileSync(resolveStageOrderPath(), "utf-8")
);
const STAGE_FILES = Object.fromEntries(
  Object.entries(STAGE_META).map(([stage, meta]) => [stage, meta.file])
);
const HASH_PATTERN = /^[0-9a-f]{64}$/u;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const WORKTREE_DIGEST_VERSION = "cj-worktree-v2";
const STAGE_EVIDENCE_KEYS = new Set([
  "schemaVersion",
  "stage",
  "payloadHash",
  "chainHash",
  "artifact",
  "writtenAt",
  "worktreeDigestVersion",
]);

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

function validateManifestSchema(manifest, manifestPath) {
  const context = `Invalid V&V manifest schema in ${manifestPath}`;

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

function canonicalJson(value) {
  return JSON.stringify(normalizeJson(value));
}

function hashJson(value) {
  return sha256(canonicalJson(value));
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

function fail(message) {
  console.error(message);
  process.exit(1);
}

function verifyChain(runDir, stage) {
  const manifestPath = path.join(runDir, "run-manifest.json");

  if (!fs.existsSync(manifestPath)) {
    fail(`Missing V&V manifest: ${manifestPath}`);
  }

  let manifest;
  const artifacts = new Map();

  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  } catch (error) {
    fail(`Cannot parse ${manifestPath}: ${error.message}`);
  }

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    fail(`Malformed V&V manifest: ${manifestPath}`);
  }

  if (
    typeof manifest.configHash !== "string" ||
    typeof manifest.corpusHash !== "string" ||
    !HASH_PATTERN.test(manifest.configHash) ||
    !HASH_PATTERN.test(manifest.corpusHash)
  ) {
    fail(`Malformed V&V manifest hashes: ${manifestPath}`);
  }

  if (
    !isObject(manifest.environment) ||
    !isObject(manifest.environment.worktree) ||
    manifest.environment.worktree.digestVersion !== WORKTREE_DIGEST_VERSION
  ) {
    fail(`Malformed V&V manifest worktree digest version: ${manifestPath}`);
  }

  validateManifestSchema(manifest, manifestPath);

  const expectedRunId = path.basename(runDir);

  if (manifest.runId !== expectedRunId) {
    fail(
      `V&V manifest runId ${String(manifest.runId)} does not match directory ${expectedRunId}`
    );
  }

  const genesis = sha256(
    `cj-vv/v1:${manifest.configHash}:${manifest.corpusHash}:${hashJson(manifest)}`
  );
  let chain = genesis;
  const verifiedSteps = [];
  const targetIndex = STAGE_ORDER.indexOf(stage);
  const requiredPrefix = STAGE_ORDER.slice(0, targetIndex + 1);

  for (const requiredStage of requiredPrefix) {
    if (!manifest.stages.includes(requiredStage)) {
      fail(
        `V&V manifest stages must declare required upstream stage ${requiredStage} for ${stage}`
      );
    }
  }

  for (const currentStage of requiredPrefix) {
    const artifactPath = path.join(runDir, STAGE_FILES[currentStage]);
    let artifactStat;

    try {
      artifactStat = fs.lstatSync(artifactPath);
    } catch {
      fail(`Missing upstream V&V artifact: ${artifactPath}`);
    }

    if (artifactStat.isSymbolicLink() || !artifactStat.isFile()) {
      fail(`V&V artifact is not a regular file: ${artifactPath}`);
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
      evidence.stage !== currentStage ||
      evidence.artifact !== STAGE_FILES[currentStage] ||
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

    if (currentStage === "confirm") {
      verifyConfirmChainRecord(artifact, genesis, chain, verifiedSteps);
    }

    chain = expectedChain;
    verifiedSteps.push({
      stage: currentStage,
      payloadHash: payload,
      chainHash: chain,
    });
    artifacts.set(currentStage, artifact);
  }

  return artifacts.get(stage) ?? null;
}

function parseArguments(argv) {
  let stage;
  let reportsDir;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];

    if (arg === "--reports-dir") {
      if (reportsDir !== undefined) {
        return null;
      }

      const value = argv[index + 1];

      if (typeof value !== "string" || value.trim() === "") {
        return null;
      }

      reportsDir = value;
      index++;
      continue;
    }

    if (stage !== undefined) {
      return null;
    }

    stage = arg;
  }

  return { stage, reportsDir };
}

const parsedArgs = parseArguments(process.argv.slice(2));
const stage = parsedArgs?.stage;

if (parsedArgs === null || !Object.hasOwn(STAGE_FILES, stage)) {
  console.error(
    `usage: node .github/scripts/assert-stage.mjs <${Object.keys(STAGE_FILES).join("|")}> [--reports-dir <dir>]`
  );
  process.exit(2);
}

const reportsRoot =
  parsedArgs.reportsDir === undefined
    ? path.join(process.cwd(), ".vv", "reports")
    : path.resolve(parsedArgs.reportsDir);

if (!fs.existsSync(reportsRoot)) {
  console.error(`No V&V evidence directory found at ${reportsRoot}`);
  process.exit(1);
}

// Select the same timestamped run for every gate, even if it is incomplete.
const runId = fs
  .readdirSync(reportsRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort()
  .at(-1);

if (!runId) {
  fail(`No V&V evidence run found under ${reportsRoot}`);
}

const artifact = verifyChain(path.join(reportsRoot, runId), stage);

if (!artifact) {
  fail(`Missing ${stage} artifact in verified evidence run ${runId}`);
}

const detail =
  stage === "accept"
    ? `status=${artifact.status} verdict=${artifact.verdict}`
    : `status=${artifact.status}`;

console.log(`[${stage}] ${detail} evidence=${runId}`);

if (
  artifact.status !== "pass" ||
  (stage === "accept" && artifact.verdict !== "ACCEPTED")
) {
  fail(`[${stage}] gate failed: expected a passing ${stage} artifact`);
}
