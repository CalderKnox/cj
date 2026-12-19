#!/usr/bin/env node

/**
 * Verify dist/artifact-manifest.json and every file it binds before an artifact
 * is uploaded, attested or published.
 *
 * Fail-closed checks: manifest schema/policy, commit/tag/ref/runId bindings,
 * package version, lockfile hash, tarball/SBOM hash+size, toolchain, exact file
 * set (no unbound extras or symlinks) and SHA256SUMS consistency.
 *
 * Exit codes: 0 verified, 1 rejected, 2 usage error.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const COMMIT_PATTERN = /^[0-9a-f]{40}$/u;
const HASH_PATTERN = /^[0-9a-f]{64}$/u;
const RUN_ID_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/u;
const CI_RUN_ID_PATTERN = /^[1-9]\d*$/u;
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const NODE_VERSION_PATTERN = /^v?\d+(?:\.\d+){0,2}(?:[-+][0-9A-Za-z.-]+)?$/u;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u;
const OPEN_ONTOLOGIES_VERSION_PATTERN =
  /^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u;
const ARTIFACT_MODES = new Set(["cd-release-candidate", "release-rebuild"]);

function usage(message) {
  if (message) {
    console.error(message);
  }

  console.error(
    "usage: node .github/scripts/assert-artifact-manifest.mjs --dist <dir> --artifact-mode <cd-release-candidate|release-rebuild> --expected-commit <40-hex> --expected-vv-run-id <runId> --expected-repository <owner/repo> --expected-node-version <version> --expected-pnpm-version <version> --expected-open-ontologies-version <vX.Y.Z> --expected-open-ontologies-sha256 <64-hex> --package-json <file> --lockfile <file> [--expected-tag <tag>] [--expected-ref <ref>] [--expected-ci-run-id <id>]"
  );
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    artifactMode: null,
    dist: "dist",
    expectedCiRunId: null,
    expectedCommit: null,
    expectedNodeVersion: null,
    expectedOpenOntologiesSha256: null,
    expectedOpenOntologiesVersion: null,
    expectedPnpmVersion: null,
    expectedRef: null,
    expectedRepository: null,
    expectedTag: null,
    expectedVvRunId: null,
    lockfile: null,
    packageJson: null,
  };

  const flags = {
    "--artifact-mode": "artifactMode",
    "--dist": "dist",
    "--expected-ci-run-id": "expectedCiRunId",
    "--expected-commit": "expectedCommit",
    "--expected-node-version": "expectedNodeVersion",
    "--expected-open-ontologies-sha256": "expectedOpenOntologiesSha256",
    "--expected-open-ontologies-version": "expectedOpenOntologiesVersion",
    "--expected-pnpm-version": "expectedPnpmVersion",
    "--expected-ref": "expectedRef",
    "--expected-repository": "expectedRepository",
    "--expected-tag": "expectedTag",
    "--expected-vv-run-id": "expectedVvRunId",
    "--lockfile": "lockfile",
    "--package-json": "packageJson",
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
    "--artifact-mode",
    "--expected-commit",
    "--expected-vv-run-id",
    "--expected-repository",
    "--expected-node-version",
    "--expected-pnpm-version",
    "--expected-open-ontologies-version",
    "--expected-open-ontologies-sha256",
    "--package-json",
    "--lockfile",
  ]) {
    if (!options[flags[required]]) {
      usage(`${required} is required`);
    }
  }

  if (!ARTIFACT_MODES.has(options.artifactMode)) {
    usage("--artifact-mode must be cd-release-candidate or release-rebuild");
  }

  if (!COMMIT_PATTERN.test(options.expectedCommit)) {
    usage("--expected-commit must be a 40-character lowercase hex SHA");
  }

  if (!RUN_ID_PATTERN.test(options.expectedVvRunId)) {
    usage("--expected-vv-run-id must be a V&V run id timestamp");
  }

  if (!REPOSITORY_PATTERN.test(options.expectedRepository)) {
    usage("--expected-repository must be owner/repo");
  }

  if (!NODE_VERSION_PATTERN.test(options.expectedNodeVersion)) {
    usage("--expected-node-version must be a Node version like 26 or v26.0.0");
  }

  if (!SEMVER_PATTERN.test(options.expectedPnpmVersion)) {
    usage("--expected-pnpm-version must be a semver version like 12.26.0");
  }

  if (
    !OPEN_ONTOLOGIES_VERSION_PATTERN.test(options.expectedOpenOntologiesVersion)
  ) {
    usage(
      "--expected-open-ontologies-version must be a release tag like v2.1.0"
    );
  }

  if (!HASH_PATTERN.test(options.expectedOpenOntologiesSha256)) {
    usage(
      "--expected-open-ontologies-sha256 must be a 64-character lowercase hex digest"
    );
  }

  if (
    options.expectedCiRunId !== null &&
    !CI_RUN_ID_PATTERN.test(options.expectedCiRunId)
  ) {
    usage("--expected-ci-run-id must be a positive integer");
  }

  if (options.expectedTag === "") {
    options.expectedTag = null;
  }

  return options;
}

function matchesExpectedNodeVersion(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string") {
    return false;
  }

  const normalizedActual = actual.startsWith("v") ? actual.slice(1) : actual;
  const normalizedExpected = expected.startsWith("v")
    ? expected.slice(1)
    : expected;

  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(normalizedActual)) {
    return false;
  }

  return (
    normalizedActual === normalizedExpected ||
    normalizedActual.startsWith(`${normalizedExpected}.`)
  );
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sha256File(file) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(file))
    .digest("hex");
}

function requireFields(condition, message) {
  if (!condition) {
    fail(message);
  }
}

function readJson(file, label) {
  let content;

  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    fail(`Missing ${label}: ${file}`);
  }

  try {
    const parsed = JSON.parse(content);

    if (!isObject(parsed)) {
      fail(`${label} must be a JSON object: ${file}`);
    }

    return parsed;
  } catch (error) {
    if (error instanceof SyntaxError) {
      fail(`Cannot parse ${label} ${file}: ${error.message}`);
    }

    throw error;
  }
}

function parseSums(file, distPath, expectedFiles) {
  let content;

  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    fail(`Missing SHA256SUMS: ${file}`);
  }

  const lines = content
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  const expected = new Set(expectedFiles);
  const seen = new Set();

  for (const line of lines) {
    const hash = line.slice(0, 64);
    const rest = line.slice(64);

    if (
      line.length <= 64 ||
      line[64] !== " " ||
      !HASH_PATTERN.test(hash) ||
      rest.trim().length === 0
    ) {
      fail(`Malformed SHA256SUMS line: ${line}`);
    }

    let name = rest.trim();

    if (name.startsWith("*")) {
      name = name.slice(1);
    }

    while (name.startsWith("./")) {
      name = name.slice(2);
    }

    if (
      !name ||
      /\s/u.test(name) ||
      name.includes("/") ||
      name.includes("\\") ||
      name.includes("..") ||
      !expected.has(name)
    ) {
      fail(`Unexpected SHA256SUMS entry: ${name}`);
    }

    if (seen.has(name)) {
      fail(`Duplicate SHA256SUMS entry: ${name}`);
    }

    seen.add(name);

    const actual = sha256File(path.join(distPath, name));

    if (actual !== hash) {
      fail(`SHA256SUMS hash mismatch for ${name}`);
    }
  }

  for (const name of expected) {
    if (!seen.has(name)) {
      fail(`SHA256SUMS is missing ${name}`);
    }
  }
}

function verify(options) {
  const distPath = path.resolve(options.dist);
  let distStat;

  try {
    distStat = fs.lstatSync(distPath);
  } catch {
    fail(`Missing dist directory: ${distPath}`);
  }

  requireFields(
    !distStat.isSymbolicLink() && distStat.isDirectory(),
    `Dist path is not a regular directory: ${distPath}`
  );

  const manifestPath = path.join(distPath, "artifact-manifest.json");
  const manifest = readJson(manifestPath, "artifact manifest");

  requireFields(
    manifest.schemaVersion === 1,
    "Unsupported artifact manifest schemaVersion"
  );
  requireFields(
    manifest.artifactMode === options.artifactMode,
    `Artifact mode ${String(manifest.artifactMode)} does not match ${options.artifactMode}`
  );
  requireFields(
    manifest.commit === options.expectedCommit,
    `Manifest commit ${String(manifest.commit)} does not match expected ${options.expectedCommit}`
  );
  requireFields(
    typeof manifest.repository === "string" &&
      REPOSITORY_PATTERN.test(manifest.repository),
    "Artifact manifest is missing a valid repository binding"
  );
  requireFields(
    manifest.repository === options.expectedRepository,
    `Manifest repository ${String(manifest.repository)} does not match expected ${options.expectedRepository}`
  );
  requireFields(
    manifest.promotionPolicy === "release-rebuild",
    "Artifact manifest must declare the release-rebuild promotion policy"
  );

  const publishable = options.artifactMode === "release-rebuild";

  requireFields(
    manifest.publishable === publishable,
    `Manifest publishable=${String(manifest.publishable)} does not match artifact mode ${options.artifactMode}`
  );

  if (publishable) {
    requireFields(
      typeof options.expectedTag === "string" && options.expectedTag.length > 0,
      "release-rebuild verification requires --expected-tag"
    );
    requireFields(
      manifest.tag === options.expectedTag,
      `Manifest tag ${String(manifest.tag)} does not match expected ${options.expectedTag}`
    );
    requireFields(
      manifest.ciRunId === null,
      "Release artifact manifest must not bind a CI candidate run"
    );
  } else {
    requireFields(
      manifest.tag === null,
      "CD candidate artifact manifest must not carry a release tag"
    );
    requireFields(
      typeof manifest.ciRunId === "string" &&
        CI_RUN_ID_PATTERN.test(manifest.ciRunId),
      "CD candidate artifact manifest must bind a CI run id"
    );

    if (options.expectedCiRunId !== null) {
      requireFields(
        manifest.ciRunId === options.expectedCiRunId,
        `Manifest CI run ${String(manifest.ciRunId)} does not match expected ${options.expectedCiRunId}`
      );
    }
  }

  if (options.expectedRef !== null) {
    requireFields(
      manifest.ref === options.expectedRef,
      `Manifest ref ${String(manifest.ref)} does not match expected ${options.expectedRef}`
    );
  }

  requireFields(
    typeof manifest.ref === "string" && manifest.ref.length > 0,
    "Artifact manifest is missing its source ref"
  );
  requireFields(
    manifest.vvRunId === options.expectedVvRunId &&
      RUN_ID_PATTERN.test(manifest.vvRunId),
    `Manifest V&V runId ${String(manifest.vvRunId)} does not match expected ${options.expectedVvRunId}`
  );

  const packageJson = readJson(
    path.resolve(options.packageJson),
    "package manifest"
  );
  const packageInfo = manifest.package;

  requireFields(
    isObject(packageInfo),
    "Artifact manifest is missing package binding"
  );
  requireFields(
    packageInfo.name === packageJson.name &&
      packageInfo.version === packageJson.version,
    `Manifest package ${String(packageInfo.name)}@${String(packageInfo.version)} does not match ${String(packageJson.name)}@${String(packageJson.version)}`
  );
  requireFields(
    typeof packageInfo.version === "string" &&
      /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/u.test(
        packageInfo.version
      ),
    "Artifact manifest package version is invalid"
  );

  const lockfilePath = path.resolve(options.lockfile);
  const lockfile = manifest.lockfile;

  requireFields(
    isObject(lockfile),
    "Artifact manifest is missing lockfile binding"
  );
  requireFields(
    lockfile.path === options.lockfile,
    `Manifest lockfile path ${String(lockfile.path)} does not match ${options.lockfile}`
  );
  requireFields(
    HASH_PATTERN.test(String(lockfile.sha256)),
    "Artifact manifest lockfile hash is malformed"
  );
  requireFields(
    fs.existsSync(lockfilePath),
    `Missing lockfile: ${lockfilePath}`
  );
  requireFields(
    sha256File(lockfilePath) === lockfile.sha256,
    "Artifact manifest lockfile hash does not match the working tree"
  );

  const tarball = manifest.tarball;
  const sbom = manifest.sbom;
  const expectedTarballName = `${String(packageInfo.name).replaceAll("/", "-")}-${packageInfo.version}.tgz`;

  requireFields(
    isObject(tarball),
    "Artifact manifest is missing tarball binding"
  );
  requireFields(isObject(sbom), "Artifact manifest is missing SBOM binding");
  requireFields(
    tarball.name === expectedTarballName,
    `Manifest tarball name ${String(tarball.name)} does not match ${expectedTarballName}`
  );
  requireFields(
    sbom.name === "sbom.cdx.json",
    `Manifest SBOM name ${String(sbom.name)} does not match sbom.cdx.json`
  );

  const toolchain = manifest.toolchain;

  requireFields(isObject(toolchain), "Artifact manifest is missing toolchain");
  requireFields(
    typeof toolchain.node === "string" &&
      matchesExpectedNodeVersion(toolchain.node, options.expectedNodeVersion),
    `Artifact manifest toolchain.node ${String(toolchain.node)} does not match expected ${options.expectedNodeVersion}`
  );
  requireFields(
    typeof toolchain.pnpm === "string" &&
      toolchain.pnpm === options.expectedPnpmVersion,
    `Artifact manifest toolchain.pnpm ${String(toolchain.pnpm)} does not match expected ${options.expectedPnpmVersion}`
  );
  requireFields(
    toolchain.platform === process.platform && toolchain.arch === process.arch,
    `Artifact toolchain ${String(toolchain.platform)}/${String(toolchain.arch)} does not match verifier ${process.platform}/${process.arch}`
  );

  if (publishable) {
    requireFields(
      isObject(toolchain.openOntologies) &&
        toolchain.openOntologies.version ===
          options.expectedOpenOntologiesVersion &&
        toolchain.openOntologies.sha256 ===
          options.expectedOpenOntologiesSha256,
      `Release artifact manifest open-ontologies binding ${String(toolchain.openOntologies?.version)}/${String(toolchain.openOntologies?.sha256)} does not match expected ${options.expectedOpenOntologiesVersion}/${options.expectedOpenOntologiesSha256}`
    );
  } else {
    requireFields(
      toolchain.openOntologies === null,
      "CD candidate artifact manifest must not claim an open-ontologies toolchain binding"
    );
  }

  const entries = fs.readdirSync(distPath, { withFileTypes: true });
  const names = [];

  for (const entry of entries) {
    const file = path.join(distPath, entry.name);

    if (entry.isSymbolicLink() || !entry.isFile()) {
      fail(`Dist entry is not a regular file: ${file}`);
    }

    names.push(entry.name);
  }

  const allowed = new Set([
    tarball.name,
    sbom.name,
    "artifact-manifest.json",
    "SHA256SUMS",
  ]);

  for (const name of names) {
    if (!allowed.has(name)) {
      fail(`Unexpected unbound artifact in dist: ${name}`);
    }
  }

  for (const required of [tarball.name, sbom.name, "artifact-manifest.json"]) {
    if (!names.includes(required)) {
      fail(`Missing required artifact in dist: ${required}`);
    }
  }

  for (const [label, binding] of [
    ["tarball", tarball],
    ["SBOM", sbom],
  ]) {
    const file = path.join(distPath, binding.name);
    const stat = fs.lstatSync(file);

    requireFields(
      HASH_PATTERN.test(String(binding.sha256)),
      `Artifact manifest ${label} hash is malformed`
    );
    requireFields(
      binding.bytes === stat.size,
      `Artifact manifest ${label} size ${String(binding.bytes)} does not match ${stat.size}`
    );
    requireFields(
      sha256File(file) === binding.sha256,
      `Artifact manifest ${label} hash does not match ${binding.name}`
    );
  }

  parseSums(path.join(distPath, "SHA256SUMS"), distPath, [
    tarball.name,
    sbom.name,
    "artifact-manifest.json",
  ]);

  console.log(
    `Verified artifact manifest: mode=${options.artifactMode} commit=${options.expectedCommit} vvRunId=${options.expectedVvRunId}`
  );
}

verify(parseArgs(process.argv.slice(2)));
