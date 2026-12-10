#!/usr/bin/env node

/**
 * Gate one V&V stage from the evidence produced by the `vv` job.
 *
 * The six stages share a cumulative hash chain, so they cannot be executed in
 * separate processes. The CI runs `pnpm vv` once, uploads `.vv/reports`, and
 * this script turns each stage artifact into its own checkable CI job.
 */

import fs from "node:fs";
import path from "node:path";

// 阶段 artifact 文件名的唯一来源是
// packages/verification/src/vv/stage-order.json；这里直接读取 JSON，避免
// 断言脚本在 Node 兼容版本上依赖 TypeScript 运行时剥离。
const { meta: STAGE_META } = JSON.parse(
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
  const artifactPath = path.join(reportsRoot, runId, STAGE_FILES[stage]);

  if (!fs.existsSync(artifactPath)) {
    continue;
  }

  let artifact;

  try {
    artifact = JSON.parse(fs.readFileSync(artifactPath, "utf-8"));
  } catch (error) {
    console.error(`Cannot parse ${artifactPath}: ${error.message}`);
    process.exit(1);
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
