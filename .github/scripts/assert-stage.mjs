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
const { meta: STAGE_META, order: STAGE_ORDER } = JSON.parse(
  fs.readFileSync(
    new URL(
      "../../packages/verification/src/vv/stage-order.json",
      import.meta.url
    ),
    "utf-8"
  )
);
const STAGE_FILES = Object.fromEntries(
  Object.entries(STAGE_META).map(([stage, meta]) => [stage, meta.file])
);
const HASH_PATTERN = /^[0-9a-f]{64}$/u;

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

  const genesis = sha256(
    `cj-vv/v1:${manifest.configHash}:${manifest.corpusHash}:${hashJson(manifest)}`
  );
  let chain = genesis;
  const targetIndex = STAGE_ORDER.indexOf(stage);

  for (const currentStage of STAGE_ORDER.slice(0, targetIndex + 1)) {
    const artifactPath = path.join(runDir, STAGE_FILES[currentStage]);

    if (!fs.existsSync(artifactPath)) {
      fail(`Missing upstream V&V artifact: ${artifactPath}`);
    }

    let artifact;

    try {
      artifact = JSON.parse(fs.readFileSync(artifactPath, "utf-8"));
    } catch (error) {
      fail(`Cannot parse ${artifactPath}: ${error.message}`);
    }

    if (!artifact || typeof artifact !== "object" || Array.isArray(artifact)) {
      fail(`Malformed V&V artifact: ${artifactPath}`);
    }

    const payload = payloadHash(artifact);
    const expectedChain = sha256(`${chain}:${payload}`);
    const evidence = artifact.evidence;

    if (
      !evidence ||
      typeof evidence !== "object" ||
      evidence.schemaVersion !== 1 ||
      evidence.stage !== currentStage ||
      evidence.artifact !== STAGE_FILES[currentStage] ||
      !HASH_PATTERN.test(String(evidence.payloadHash)) ||
      !HASH_PATTERN.test(String(evidence.chainHash))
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
      artifact.meta?.configHash !== manifest.configHash ||
      artifact.meta?.corpusHash !== manifest.corpusHash
    ) {
      fail(`Artifact binding mismatch in ${artifactPath}`);
    }

    chain = expectedChain;
    artifacts.set(currentStage, artifact);
  }

  return artifacts.get(stage) ?? null;
}

const stage = process.argv[2];

if (!Object.hasOwn(STAGE_FILES, stage)) {
  console.error(
    `usage: node .github/scripts/assert-stage.mjs <${Object.keys(STAGE_FILES).join("|")}>`
  );
  process.exit(2);
}

const reportsRoot = path.join(process.cwd(), ".vv", "reports");

if (!fs.existsSync(reportsRoot)) {
  console.error(`No V&V evidence directory found at ${reportsRoot}`);
  process.exit(1);
}

const runIds = fs
  .readdirSync(reportsRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort()
  .reverse();

for (const runId of runIds) {
  const runDir = path.join(reportsRoot, runId);
  const artifactPath = path.join(runDir, STAGE_FILES[stage]);

  if (!fs.existsSync(artifactPath)) {
    continue;
  }

  const artifact = verifyChain(runDir, stage);

  if (!artifact) {
    fail(`Missing ${stage} artifact in verified evidence run ${runId}`);
  }

  const accepted =
    artifact.status === "pass" && artifact.verdict === "ACCEPTED";
  const passed = stage === "accept" ? accepted : artifact.status === "pass";

  const detail =
    stage === "accept"
      ? `status=${artifact.status} verdict=${artifact.verdict}`
      : `status=${artifact.status}`;

  console.log(`[${stage}] ${detail} evidence=${runId}`);

  if (!passed) {
    console.error(
      `[${stage}] gate failed: expected a passing ${stage} artifact`
    );
    process.exit(1);
  }

  process.exit(0);
}

console.error(`No ${stage} artifact found under ${reportsRoot}`);

process.exit(1);
