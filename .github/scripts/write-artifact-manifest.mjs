#!/usr/bin/env node

/**
 * Write dist/artifact-manifest.json binding a release/CD artifact to the exact
 * source commit, tag/ref, package version, lockfile, tarball/SBOM hashes,
 * toolchain and V&V runId.
 *
 * Artifact policy ("release rebuild"):
 *   - cd-release-candidate: non-publishable candidate built from a verified CI
 *     commit on main. Release never promotes it.
 *   - release-rebuild: publishable artifact rebuilt from the tagged commit by
 *     release.yml after re-running V&V.
 *
 * The manifest intentionally has no timestamp so it is deterministic for the
 * same inputs.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const COMMIT_PATTERN = /^[0-9a-f]{40}$/u;
const HASH_PATTERN = /^[0-9a-f]{64}$/u;
const RUN_ID_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/u;
const CI_RUN_ID_PATTERN = /^[1-9]\d*$/u;
const ARTIFACT_MODES = new Set(["cd-release-candidate", "release-rebuild"]);

function usage(message) {
  if (message) {
    console.error(message);
  }

  console.error(
    "usage: node .github/scripts/write-artifact-manifest.mjs --dist <dir> --commit <40-hex> --ref <ref> [--tag <tag>] --package-json <file> --lockfile <file> --vv-run-id <runId> --artifact-mode <cd-release-candidate|release-rebuild> [--ci-run-id <id>] [--root-package-json <file>] [--install-open-ontologies true|false] [--setup-action <file>] [--repository <owner/repo>]"
  );
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    artifactMode: null,
    ciRunId: null,
    commit: null,
    dist: null,
    installOpenOntologies: "false",
    lockfile: null,
    packageJson: null,
    ref: null,
    repository: process.env.GITHUB_REPOSITORY || null,
    rootPackageJson: "package.json",
    setupAction: ".github/actions/setup-environment/action.yml",
    tag: null,
    vvRunId: null,
  };

  const flags = {
    "--artifact-mode": "artifactMode",
    "--ci-run-id": "ciRunId",
    "--commit": "commit",
    "--dist": "dist",
    "--install-open-ontologies": "installOpenOntologies",
    "--lockfile": "lockfile",
    "--package-json": "packageJson",
    "--ref": "ref",
    "--repository": "repository",
    "--root-package-json": "rootPackageJson",
    "--setup-action": "setupAction",
    "--tag": "tag",
    "--vv-run-id": "vvRunId",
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
    "--dist",
    "--commit",
    "--ref",
    "--package-json",
    "--lockfile",
    "--vv-run-id",
    "--artifact-mode",
  ]) {
    if (!options[flags[required]]) {
      usage(`${required} is required`);
    }
  }

  if (!COMMIT_PATTERN.test(options.commit)) {
    usage("--commit must be a 40-character lowercase hex SHA");
  }

  if (!ARTIFACT_MODES.has(options.artifactMode)) {
    usage("--artifact-mode must be cd-release-candidate or release-rebuild");
  }

  if (!RUN_ID_PATTERN.test(options.vvRunId)) {
    usage("--vv-run-id must be a V&V run id timestamp");
  }

  if (options.ciRunId !== null && !CI_RUN_ID_PATTERN.test(options.ciRunId)) {
    usage("--ci-run-id must be a positive integer");
  }

  if (options.tag === "") {
    options.tag = null;
  }

  if (
    options.installOpenOntologies !== "true" &&
    options.installOpenOntologies !== "false"
  ) {
    usage("--install-open-ontologies must be true or false");
  }

  if (
    options.repository !== null &&
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(options.repository)
  ) {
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

function readRegularFile(file, label, hash = false) {
  let stat;

  try {
    stat = fs.lstatSync(file);
  } catch {
    fail(`Missing ${label}: ${file}`);
  }

  if (stat.isSymbolicLink() || !stat.isFile()) {
    fail(`${label} is not a regular file: ${file}`);
  }

  const content = fs.readFileSync(file);

  if (!hash) {
    return content;
  }

  return {
    bytes: content.length,
    sha256: crypto.createHash("sha256").update(content).digest("hex"),
  };
}

function parseJsonFile(file, label) {
  const content = readRegularFile(file, label);

  try {
    const parsed = JSON.parse(content.toString("utf8"));

    if (!isObject(parsed)) {
      fail(`${label} must be a JSON object: ${file}`);
    }

    return parsed;
  } catch (error) {
    if (
      error?.code === "ERR_INVALID_ARG_TYPE" ||
      error instanceof SyntaxError
    ) {
      fail(`Cannot parse ${label} ${file}: ${error.message}`);
    }

    throw error;
  }
}

function readPackage(file) {
  const manifest = parseJsonFile(file, "package manifest");
  const name = manifest.name;
  const version = manifest.version;

  if (typeof name !== "string" || name.length === 0) {
    fail(`Package manifest has no name: ${file}`);
  }

  if (
    typeof version !== "string" ||
    !/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/u.test(version)
  ) {
    fail(`Package manifest has an invalid version: ${file}`);
  }

  return { name, version };
}

function readPnpmVersion(rootManifest) {
  const packageManager = rootManifest.packageManager;

  if (
    typeof packageManager !== "string" ||
    !/^pnpm@[0-9]+\.[0-9]+\.[0-9]+/u.test(packageManager)
  ) {
    fail("Root package.json must declare packageManager pnpm@<version>");
  }

  return packageManager.slice("pnpm@".length);
}

function findActionValue(action, key) {
  const prefix = `${key}:`;

  for (const rawLine of action.split("\n")) {
    const trimmed = rawLine.trim();

    if (trimmed.startsWith(prefix)) {
      let value = trimmed.slice(prefix.length).trim();

      if (
        value.length >= 2 &&
        ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'")))
      ) {
        value = value.slice(1, -1);
      }

      return value || null;
    }
  }

  return null;
}

function readOpenOntologies(setupActionPath, enabled) {
  if (!enabled) {
    return null;
  }

  const action = readRegularFile(setupActionPath, "setup action").toString(
    "utf8"
  );
  const version = findActionValue(action, "OPEN_ONTOLOGIES_VERSION");
  const sha256 = findActionValue(action, "OPEN_ONTOLOGIES_SHA256");

  if (!version || !sha256 || !HASH_PATTERN.test(sha256)) {
    fail(
      `Cannot read the pinned open-ontologies version/checksum from ${setupActionPath}`
    );
  }

  return { sha256, source: setupActionPath, version };
}

function listDist(distPath) {
  let stat;

  try {
    stat = fs.lstatSync(distPath);
  } catch {
    fail(`Missing dist directory: ${distPath}`);
  }

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    fail(`Dist path is not a regular directory: ${distPath}`);
  }

  const entries = fs.readdirSync(distPath, { withFileTypes: true });
  const names = [];

  for (const entry of entries) {
    const file = path.join(distPath, entry.name);

    if (entry.isSymbolicLink()) {
      fail(`Dist entry is a symlink: ${file}`);
    }

    if (!entry.isFile()) {
      fail(`Dist entry is not a regular file: ${file}`);
    }

    names.push(entry.name);
  }

  return names.sort();
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const distPath = path.resolve(options.dist);
  const packageInfo = readPackage(path.resolve(options.packageJson));
  const rootManifest = parseJsonFile(
    path.resolve(options.rootPackageJson),
    "root package manifest"
  );
  const pnpmVersion = readPnpmVersion(rootManifest);
  const lockfileHash = readRegularFile(
    path.resolve(options.lockfile),
    "lockfile",
    true
  );
  const names = listDist(distPath);
  const expectedTarball = `${packageInfo.name.replaceAll("/", "-")}-${packageInfo.version}.tgz`;
  const sbomName = "sbom.cdx.json";

  if (!names.includes(expectedTarball)) {
    fail(
      `Expected tarball ${expectedTarball} in ${distPath}, found: ${names.join(", ") || "(empty)"}`
    );
  }

  if (!names.includes(sbomName)) {
    fail(`Missing SBOM ${sbomName} in ${distPath}`);
  }

  for (const name of names) {
    if (name !== expectedTarball && name !== sbomName) {
      fail(`Unexpected unbound artifact in ${distPath}: ${name}`);
    }
  }

  const tarball = readRegularFile(
    path.join(distPath, expectedTarball),
    "tarball",
    true
  );
  const sbom = readRegularFile(path.join(distPath, sbomName), "SBOM", true);
  const openOntologies = readOpenOntologies(
    path.resolve(options.setupAction),
    options.installOpenOntologies === "true"
  );
  const publishable = options.artifactMode === "release-rebuild";

  if (publishable && (options.tag === null || options.tag === "")) {
    fail("release-rebuild artifacts require --tag");
  }

  if (!publishable && options.tag !== null) {
    fail("cd-release-candidate artifacts must not carry a release tag");
  }

  if (!publishable && options.ciRunId === null) {
    fail("cd-release-candidate artifacts require --ci-run-id");
  }

  if (publishable && options.ciRunId !== null) {
    fail("release-rebuild artifacts must not bind a CD/CI candidate run");
  }

  const manifest = {
    schemaVersion: 1,
    artifactMode: options.artifactMode,
    publishable,
    promotionPolicy: "release-rebuild",
    repository: options.repository,
    commit: options.commit,
    tag: options.tag,
    ref: options.ref,
    package: packageInfo,
    lockfile: {
      path: options.lockfile,
      sha256: lockfileHash.sha256,
      bytes: lockfileHash.bytes,
    },
    tarball: {
      name: expectedTarball,
      sha256: tarball.sha256,
      bytes: tarball.bytes,
    },
    sbom: {
      name: sbomName,
      sha256: sbom.sha256,
      bytes: sbom.bytes,
    },
    vvRunId: options.vvRunId,
    ciRunId: options.ciRunId,
    toolchain: {
      node: process.version,
      pnpm: pnpmVersion,
      platform: process.platform,
      arch: process.arch,
      openOntologies,
    },
  };

  const outPath = path.join(distPath, "artifact-manifest.json");

  fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Wrote ${outPath}`);
}

main();
